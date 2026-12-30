import {
  FollowStatus,
  Prisma,
  UserRole,
  UserStatus,
  type PrismaClient,
  type SocialStrikeKind,
} from "@prisma/client";

import { getConfig, type AppConfig } from "../../../config/env.js";
import { AppError } from "../../../shared/errors/app-error.js";
import { FeedCursorCodec } from "../../feed/application/services/feed-cursor.js";
import { debitWallet } from "../../rewards/infrastructure/prisma-rewards-repository.js";
import { InsufficientWalletBalanceError } from "../../rewards/application/ports/rewards-repository.js";
import { MILOX_OFFICIAL_USERNAME } from "../../official-chat/official-chat-config.js";
import { presentPublicAuthor } from "../../posts/application/post-view.js";
import {
  publicAuthorSelect,
  visibleAuthorWhere,
  visiblePostWhere,
} from "../../posts/infrastructure/post-query-policy.js";
import {
  getRedeemableSummary,
  listRedemptions as listUserSparkRedemptions,
  redeemSparks as executeSparkRedemption,
  type RedeemSparksResult,
  type RedeemableSummary,
  type SparkRedemptionHistoryPage,
} from "./spark-redemption.js";
import {
  presentStrikeTotals,
  SOCIAL_STRIKE_LABELS,
  strikeCost,
  strikeCountField,
} from "./strike-catalog.js";

const strikeTotalsSelect = {
  strikeCount: true,
  strikePeopleCount: true,
  fireStrikeCount: true,
  loveStrikeCount: true,
  lightningStrikeCount: true,
  diamondStrikeCount: true,
  royalStrikeCount: true,
} as const;

export interface SendStrikeResult {
  strike: {
    id: string;
    kind: SocialStrikeKind;
    pointsCharged: number;
  };
  walletBalance: number;
  replayed: boolean;
  post: ReturnType<typeof presentStrikeTotals> | null;
  profile: ReturnType<typeof presentStrikeTotals>;
}

export interface StrikeSendersPage {
  items: object[];
  nextCursor: string | null;
  hasMore: boolean;
}

export class StrikeService {
  private readonly cursors: FeedCursorCodec;
  private readonly appConfig: AppConfig;

  constructor(
    private readonly database: PrismaClient,
    config?: AppConfig,
  ) {
    this.appConfig = config ?? getConfig();
    this.cursors = new FeedCursorCodec(this.appConfig.JWT_ACCESS_SECRET);
  }

  async getRedeemableSummary(userId: string): Promise<RedeemableSummary> {
    return getRedeemableSummary(this.database, userId);
  }

  async redeemSparks(input: {
    userId: string;
    kinds: readonly SocialStrikeKind[];
    idempotencyKey: string;
  }): Promise<RedeemSparksResult> {
    return executeSparkRedemption(this.database, input);
  }

  async listRedemptions(input: {
    userId: string;
    cursor?: string;
    limit: number;
  }): Promise<SparkRedemptionHistoryPage> {
    return listUserSparkRedemptions(this.database, this.cursors, input);
  }

  async listProfileSenders(input: {
    username: string;
    kind: SocialStrikeKind;
    viewerId?: string;
    cursor?: string;
    limit: number;
  }): Promise<StrikeSendersPage> {
    const decodedCursor = input.cursor
      ? this.cursors.decode(input.cursor)
      : undefined;
    if (decodedCursor && decodedCursor.kind !== "chronological") {
      throw new AppError(
        "INVALID_CURSOR",
        "This cursor cannot be used for strike senders",
        400,
      );
    }

    const usernameNormalized = input.username.replace(/^@/, "").toLowerCase();
    const target = await this.database.user.findFirst({
      where: {
        usernameNormalized,
        OR: [
          visibleAuthorWhere(input.viewerId),
          ...(usernameNormalized === MILOX_OFFICIAL_USERNAME
            ? [
                {
                  isSystemAccount: true,
                  status: UserStatus.ACTIVE,
                  deletedAt: null,
                  ...(input.viewerId
                    ? {
                        blocksInitiated: { none: { blockedId: input.viewerId } },
                        blocksReceived: { none: { blockerId: input.viewerId } },
                      }
                    : {}),
                },
              ]
            : []),
        ],
      },
      select: { id: true },
    });

    if (!target) {
      const account = await this.database.user.findFirst({
        where: { usernameNormalized },
        select: { status: true, deletedAt: true },
      });
      if (
        account &&
        (account.deletedAt != null ||
          account.status === UserStatus.PENDING_DELETION ||
          account.status === UserStatus.DELETED)
      ) {
        throw new AppError("PROFILE_DELETED", "This profile is deleted", 410);
      }
      throw new AppError("NOT_FOUND", "User not found", 404);
    }

    const cursorHaving = decodedCursor
      ? Prisma.sql`HAVING (
          MAX(s."createdAt") < ${new Date(decodedCursor.createdAt)}
          OR (
            MAX(s."createdAt") = ${new Date(decodedCursor.createdAt)}
            AND s."senderId" < ${decodedCursor.id}::uuid
          )
        )`
      : Prisma.empty;
    const blockFilter = input.viewerId
      ? Prisma.sql`AND NOT EXISTS (
          SELECT 1 FROM "blocks" b
          WHERE (b."blockerId" = ${input.viewerId}::uuid AND b."blockedId" = u."id")
             OR (b."blockerId" = u."id" AND b."blockedId" = ${input.viewerId}::uuid)
        )`
      : Prisma.empty;

    const rows = await this.database.$queryRaw<
      Array<{
        senderId: string;
        sparkCount: number;
        lastSentAt: Date;
      }>
    >`
      SELECT
        s."senderId"::text AS "senderId",
        COUNT(*)::int AS "sparkCount",
        MAX(s."createdAt") AS "lastSentAt"
      FROM "social_strikes" s
      JOIN "users" u ON u."id" = s."senderId"
      WHERE s."recipientId" = ${target.id}::uuid
        AND s."kind" = ${input.kind}::"SocialStrikeKind"
        AND u."status" = 'ACTIVE'
        AND u."deletedAt" IS NULL
        AND u."role" = 'USER'
        AND u."isSystemAccount" = false
        ${blockFilter}
      GROUP BY s."senderId"
      ${cursorHaving}
      ORDER BY MAX(s."createdAt") DESC, s."senderId" DESC
      LIMIT ${input.limit + 1}
    `;

    const hasMore = rows.length > input.limit;
    const pageRows = rows.slice(0, input.limit);
    if (pageRows.length === 0) {
      return { items: [], nextCursor: null, hasMore: false };
    }

    const senderIds = pageRows.map((row) => row.senderId);
    const users = await this.database.user.findMany({
      where: { id: { in: senderIds } },
      select: {
        ...publicAuthorSelect(),
        followers: input.viewerId
          ? {
              where: {
                followerId: input.viewerId,
                status: { in: [FollowStatus.ACTIVE, FollowStatus.PENDING] },
              },
              select: { status: true },
              take: 1,
            }
          : { select: { status: true }, take: 0 },
      },
    });
    const usersById = new Map(users.map((entry) => [entry.id, entry]));

    const items: object[] = [];
    for (const row of pageRows) {
      const sender = usersById.get(row.senderId);
      if (!sender) continue;
      items.push({
        ...presentPublicAuthor(sender, this.appConfig),
        sparkCount: Number(row.sparkCount),
        lastSentAt: row.lastSentAt.toISOString(),
      });
    }

    const last = pageRows.at(-1);
    return {
      items,
      nextCursor:
        hasMore && last
          ? this.cursors.encode({
              version: 1,
              kind: "chronological",
              id: last.senderId,
              createdAt: last.lastSentAt.toISOString(),
            })
          : null,
      hasMore,
    };
  }

  async sendToPost(input: {
    senderId: string;
    postId: string;
    kind: SocialStrikeKind;
    idempotencyKey: string;
  }): Promise<SendStrikeResult> {
    const replay = await this.findReplay(input.senderId, input.idempotencyKey);
    if (replay) {
      this.assertReplayMatches(replay, {
        kind: input.kind,
        postId: input.postId,
      });
      return this.presentExisting(replay, true);
    }

    const post = await this.database.post.findFirst({
      where: visiblePostWhere(input.postId, input.senderId),
      select: { id: true, authorId: true },
    });
    if (!post) {
      throw new AppError("NOT_FOUND", "Post not found", 404);
    }
    if (post.authorId === input.senderId) {
      throw new AppError(
        "CANNOT_STRIKE_SELF",
        "You cannot send a Spark to yourself",
        400,
      );
    }
    await this.assertNotBlocked(input.senderId, post.authorId);

    return this.commitStrike({
      senderId: input.senderId,
      recipientId: post.authorId,
      postId: post.id,
      kind: input.kind,
      idempotencyKey: input.idempotencyKey,
    });
  }

  async sendToProfile(input: {
    senderId: string;
    username: string;
    kind: SocialStrikeKind;
    idempotencyKey: string;
  }): Promise<SendStrikeResult> {
    const usernameNormalized = input.username.replace(/^@/, "").toLowerCase();
    const replay = await this.findReplay(input.senderId, input.idempotencyKey);
    if (replay) {
      this.assertReplayMatches(replay, { kind: input.kind, postId: null });
      const intended = await this.database.user.findFirst({
        where: { usernameNormalized },
        select: { id: true },
      });
      if (intended && intended.id !== replay.recipientId) {
        throw new AppError(
          "IDEMPOTENCY_CONFLICT",
          "This idempotency key was used with different input",
          409,
        );
      }
      return this.presentExisting(replay, true);
    }

    const recipient = await this.database.user.findFirst({
      where: {
        usernameNormalized,
        status: UserStatus.ACTIVE,
        deletedAt: null,
        OR: [
          { role: UserRole.USER },
          {
            isSystemAccount: true,
            usernameNormalized: MILOX_OFFICIAL_USERNAME,
          },
        ],
      },
      select: { id: true },
    });
    if (!recipient) {
      throw new AppError("NOT_FOUND", "User not found", 404);
    }
    if (recipient.id === input.senderId) {
      throw new AppError(
        "CANNOT_STRIKE_SELF",
        "You cannot send a Spark to yourself",
        400,
      );
    }
    await this.assertNotBlocked(input.senderId, recipient.id);

    return this.commitStrike({
      senderId: input.senderId,
      recipientId: recipient.id,
      postId: null,
      kind: input.kind,
      idempotencyKey: input.idempotencyKey,
    });
  }

  private async commitStrike(input: {
    senderId: string;
    recipientId: string;
    postId: string | null;
    kind: SocialStrikeKind;
    idempotencyKey: string;
  }): Promise<SendStrikeResult> {
    const cost = strikeCost(input.kind);
    const countField = strikeCountField(input.kind);

    try {
      const created = await this.database.$transaction(async (tx) => {
        const strike = await tx.socialStrike.create({
          data: {
            senderId: input.senderId,
            recipientId: input.recipientId,
            postId: input.postId,
            kind: input.kind,
            pointsCharged: cost,
            idempotencyKey: input.idempotencyKey,
          },
        });

        await debitWallet(tx, {
          userId: input.senderId,
          amount: cost,
          type: "STRIKE_SEND",
          idempotencyKey: `strike:${input.senderId}:${input.idempotencyKey}`,
          referenceType: "strike",
          referenceId: strike.id,
          description: `${SOCIAL_STRIKE_LABELS[input.kind]} Spark sent`,
        });

        if (input.postId) {
          const firstOnPost = await this.claimPostSender(
            tx,
            input.postId,
            input.senderId,
          );
          await tx.post.update({
            where: { id: input.postId },
            data: {
              strikeCount: { increment: 1 },
              [countField]: { increment: 1 },
              ...(firstOnPost ? { strikePeopleCount: { increment: 1 } } : {}),
            },
          });
        }

        const firstOnRecipient = await this.claimRecipientSender(
          tx,
          input.recipientId,
          input.senderId,
        );
        await tx.user.update({
          where: { id: input.recipientId },
          data: {
            strikeCount: { increment: 1 },
            [countField]: { increment: 1 },
            ...(firstOnRecipient ? { strikePeopleCount: { increment: 1 } } : {}),
          },
        });

        const wallet = await tx.wallet.findUnique({
          where: { userId: input.senderId },
          select: { balance: true },
        });
        const postTotals = input.postId
          ? await tx.post.findUnique({
              where: { id: input.postId },
              select: strikeTotalsSelect,
            })
          : null;
        const profileTotals = await tx.user.findUnique({
          where: { id: input.recipientId },
          select: strikeTotalsSelect,
        });
        if (!profileTotals) {
          throw new AppError("NOT_FOUND", "User not found", 404);
        }

        await tx.outboxEvent.create({
          data: {
            eventType: "strike.received",
            aggregateType: input.postId ? "post" : "user",
            aggregateId: input.postId ?? input.recipientId,
            payload: {
              actorId: input.senderId,
              recipientId: input.recipientId,
              strikeId: strike.id,
              strikeKind: input.kind,
              ...(input.postId ? { postId: input.postId } : {}),
            },
          },
        });

        return {
          strike,
          walletBalance: wallet?.balance ?? 0,
          postTotals,
          profileTotals,
        };
      });

      return {
        strike: {
          id: created.strike.id,
          kind: created.strike.kind,
          pointsCharged: created.strike.pointsCharged,
        },
        walletBalance: created.walletBalance,
        replayed: false,
        post: created.postTotals ? presentStrikeTotals(created.postTotals) : null,
        profile: presentStrikeTotals(created.profileTotals),
      };
    } catch (error) {
      if (error instanceof InsufficientWalletBalanceError) {
        throw new AppError(
          "INSUFFICIENT_WALLET_BALANCE",
          "Not enough Milox Points to send this Spark",
          402,
        );
      }
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        const replay = await this.findReplay(
          input.senderId,
          input.idempotencyKey,
        );
        if (replay) {
          this.assertReplayMatches(replay, {
            kind: input.kind,
            postId: input.postId,
            recipientId: input.recipientId,
          });
          return this.presentExisting(replay, true);
        }
      }
      throw error;
    }
  }

  private async claimPostSender(
    tx: Prisma.TransactionClient,
    postId: string,
    senderId: string,
  ): Promise<boolean> {
    const created = await tx.socialStrikePostSender.createMany({
      data: [{ postId, senderId }],
      skipDuplicates: true,
    });
    return created.count === 1;
  }

  private async claimRecipientSender(
    tx: Prisma.TransactionClient,
    recipientId: string,
    senderId: string,
  ): Promise<boolean> {
    const created = await tx.socialStrikeRecipientSender.createMany({
      data: [{ recipientId, senderId }],
      skipDuplicates: true,
    });
    return created.count === 1;
  }

  private async findReplay(senderId: string, idempotencyKey: string) {
    return this.database.socialStrike.findUnique({
      where: {
        senderId_idempotencyKey: { senderId, idempotencyKey },
      },
    });
  }

  private assertReplayMatches(
    replay: {
      kind: SocialStrikeKind;
      postId: string | null;
      recipientId: string;
    },
    expected: {
      kind: SocialStrikeKind;
      postId: string | null;
      recipientId?: string;
    },
  ): void {
    if (
      replay.kind !== expected.kind ||
      replay.postId !== expected.postId ||
      (expected.recipientId != null &&
        replay.recipientId !== expected.recipientId)
    ) {
      throw new AppError(
        "IDEMPOTENCY_CONFLICT",
        "This idempotency key was used with different input",
        409,
      );
    }
  }

  private async presentExisting(
    replay: {
      id: string;
      kind: SocialStrikeKind;
      pointsCharged: number;
      senderId: string;
      recipientId: string;
      postId: string | null;
    },
    replayed: boolean,
  ): Promise<SendStrikeResult> {
    const [wallet, postTotals, profileTotals] = await Promise.all([
      this.database.wallet.findUnique({
        where: { userId: replay.senderId },
        select: { balance: true },
      }),
      replay.postId
        ? this.database.post.findUnique({
            where: { id: replay.postId },
            select: strikeTotalsSelect,
          })
        : Promise.resolve(null),
      this.database.user.findUnique({
        where: { id: replay.recipientId },
        select: strikeTotalsSelect,
      }),
    ]);
    if (!profileTotals) {
      throw new AppError("NOT_FOUND", "User not found", 404);
    }
    return {
      strike: {
        id: replay.id,
        kind: replay.kind,
        pointsCharged: replay.pointsCharged,
      },
      walletBalance: wallet?.balance ?? 0,
      replayed,
      post: postTotals ? presentStrikeTotals(postTotals) : null,
      profile: presentStrikeTotals(profileTotals),
    };
  }

  private async assertNotBlocked(
    senderId: string,
    recipientId: string,
  ): Promise<void> {
    const block = await this.database.block.findFirst({
      where: {
        OR: [
          { blockerId: senderId, blockedId: recipientId },
          { blockerId: recipientId, blockedId: senderId },
        ],
      },
      select: { blockerId: true },
    });
    if (block) {
      throw new AppError("NOT_FOUND", "User not found", 404);
    }
  }
}
