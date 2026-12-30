import { randomUUID } from "node:crypto";

import {
  Prisma,
  UserStatus,
  WalletTransactionType,
  type PrismaClient,
  type SocialStrikeKind,
} from "@prisma/client";

import { AppError } from "../../../shared/errors/app-error.js";
import type { FeedCursorCodec } from "../../feed/application/services/feed-cursor.js";
import { creditWallet } from "../../rewards/infrastructure/prisma-rewards-repository.js";
import {
  SOCIAL_STRIKE_KINDS,
  SOCIAL_STRIKE_LABELS,
  strikeCost,
} from "./strike-catalog.js";

export interface RedeemableKindBreakdown {
  kind: SocialStrikeKind;
  label: string;
  unitPoints: number;
  count: number;
  points: number;
}

export interface RedeemableSummary {
  redeemablePoints: number;
  redeemableCount: number;
  lifetimeRedeemedPoints: number;
  walletBalance: number;
  breakdown: RedeemableKindBreakdown[];
}

export interface RedeemedKindBreakdown {
  kind: SocialStrikeKind;
  count: number;
  points: number;
}

export interface RedeemSparksResult {
  redemptionId: string;
  redeemedSparkCount: number;
  creditedPoints: number;
  walletBalance: number;
  redeemedBreakdown: RedeemedKindBreakdown[];
  replayed: boolean;
}

export interface SparkRedemptionHistoryItem {
  id: string;
  sparkCount: number;
  grossPoints: number;
  creditedPoints: number;
  redeemedBreakdown: RedeemedKindBreakdown[];
  createdAt: string;
}

export interface SparkRedemptionHistoryPage {
  items: SparkRedemptionHistoryItem[];
  nextCursor: string | null;
  hasMore: boolean;
}

const EXCLUDED_SENDER_STATUSES: readonly UserStatus[] = [
  UserStatus.SUSPENDED,
  UserStatus.BANNED,
];

/**
 * Shared SQL eligibility predicate for `social_strikes s` joined with
 * `users sender` and left-joined with `posts p`.
 *
 * Rules:
 * - Only unredeemed rows (`s."redemptionId" IS NULL`).
 * - Sender cannot currently be SUSPENDED or BANNED.
 * - Post Sparks attached to moderated/rejected/removed/admin-hidden/admin-deleted
 *   posts are excluded; normal author self-deletes (`deletedAt != null`,
 *   `moderationState = APPROVED`, no moderation reason/action) remain eligible.
 * - Blocking a sender after a Spark was paid does NOT revoke earned value.
 * - Historical `pointsCharged` is used directly (no price recalculation).
 */
function eligibleStrikeWhereSql(
  recipientId: string,
  kinds?: readonly SocialStrikeKind[],
): Prisma.Sql {
  const kindFilter =
    kinds && kinds.length > 0
      ? Prisma.sql`AND s."kind"::text = ANY(${[...kinds]}::text[])`
      : Prisma.empty;

  return Prisma.sql`
    s."recipientId" = ${recipientId}::uuid
    AND s."redemptionId" IS NULL
    ${kindFilter}
    AND sender."status"::text NOT IN ('SUSPENDED', 'BANNED')
    AND (
      s."postId" IS NULL
      OR (
        p."id" IS NOT NULL
        AND p."moderationState"::text NOT IN ('REJECTED', 'REMOVED')
        AND NOT (p."isHidden" = true AND p."deletedAt" IS NULL)
        AND NOT (
          p."deletedAt" IS NOT NULL
          AND (
            p."moderationReason" IS NOT NULL
            OR EXISTS (
              SELECT 1
              FROM "moderation_actions" ma
              WHERE ma."targetUserId" = p."authorId"
                AND ma."actionCode" = 'POST_DELETED'
                AND ma."metadata"->>'postId' = p."id"::text
            )
          )
        )
      )
    )
  `;
}

async function assertEligibleRecipient(
  db: PrismaClient | Prisma.TransactionClient,
  userId: string,
): Promise<void> {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { status: true, deletedAt: true },
  });
  if (!user || user.deletedAt != null || user.status !== UserStatus.ACTIVE) {
    throw new AppError(
      "ACCOUNT_NOT_ACTIVE",
      "Only active accounts can redeem Sparks",
      403,
    );
  }
}

export async function getRedeemableSummary(
  database: PrismaClient,
  userId: string,
): Promise<RedeemableSummary> {
  await assertEligibleRecipient(database, userId);

  const whereSql = eligibleStrikeWhereSql(userId);
  const [rows, lifetimeAgg, wallet] = await Promise.all([
    database.$queryRaw<
      Array<{ kind: SocialStrikeKind; count: number; points: number }>
    >`
      SELECT
        s."kind"::text AS "kind",
        COUNT(*)::int AS "count",
        COALESCE(SUM(s."pointsCharged"), 0)::int AS "points"
      FROM "social_strikes" s
      JOIN "users" sender ON sender."id" = s."senderId"
      LEFT JOIN "posts" p ON p."id" = s."postId"
      WHERE ${whereSql}
      GROUP BY s."kind"
    `,
    database.strikeRedemption.aggregate({
      where: { userId },
      _sum: { creditedPoints: true },
    }),
    database.wallet.findUnique({
      where: { userId },
      select: { balance: true },
    }),
  ]);

  const byKind = new Map(rows.map((row) => [row.kind, row]));
  let redeemablePoints = 0;
  let redeemableCount = 0;

  const breakdown: RedeemableKindBreakdown[] = SOCIAL_STRIKE_KINDS.map(
    (kind) => {
      const entry = byKind.get(kind);
      const count = Number(entry?.count ?? 0);
      const points = Number(entry?.points ?? 0);
      redeemableCount += count;
      redeemablePoints += points;
      return {
        kind,
        label: SOCIAL_STRIKE_LABELS[kind],
        unitPoints: strikeCost(kind),
        count,
        points,
      };
    },
  );

  return {
    redeemablePoints,
    redeemableCount,
    lifetimeRedeemedPoints: lifetimeAgg._sum.creditedPoints ?? 0,
    walletBalance: wallet?.balance ?? 0,
    breakdown,
  };
}

export async function redeemSparks(
  database: PrismaClient,
  input: {
    userId: string;
    kinds: readonly SocialStrikeKind[];
    idempotencyKey: string;
  },
): Promise<RedeemSparksResult> {
  const uniqueKinds = SOCIAL_STRIKE_KINDS.filter((kind) =>
    input.kinds.includes(kind),
  );
  if (uniqueKinds.length === 0) {
    throw new AppError(
      "INVALID_STRIKE_KINDS",
      "Select at least one valid Spark type to redeem",
      400,
    );
  }

  const existingBeforeTx = await findExistingRedemption(
    database,
    input.userId,
    input.idempotencyKey,
  );
  if (existingBeforeTx) {
    return presentReplayedRedemption(database, existingBeforeTx);
  }

  try {
    return await database.$transaction(async (tx) => {
      await assertEligibleRecipient(tx, input.userId);

      const replayInTx = await findExistingRedemption(
        tx,
        input.userId,
        input.idempotencyKey,
      );
      if (replayInTx) {
        return presentReplayedRedemption(tx, replayInTx);
      }

      const wallet = await tx.wallet.findUnique({
        where: { userId: input.userId },
        select: { userId: true },
      });
      if (!wallet) {
        throw new AppError("WALLET_NOT_FOUND", "Milox Points not found", 404);
      }

      // Lock ONLY `social_strikes` rows (`FOR UPDATE OF s`) so PostgreSQL allows
      // the LEFT JOIN on `posts` without failing on nullable outer-join sides.
      const whereSql = eligibleStrikeWhereSql(input.userId, uniqueKinds);
      const lockedRows = await tx.$queryRaw<
        Array<{ id: string; kind: SocialStrikeKind; pointsCharged: number }>
      >`
        SELECT
          s."id"::text AS "id",
          s."kind"::text AS "kind",
          s."pointsCharged"::int AS "pointsCharged"
        FROM "social_strikes" s
        JOIN "users" sender ON sender."id" = s."senderId"
        LEFT JOIN "posts" p ON p."id" = s."postId"
        WHERE ${whereSql}
        ORDER BY s."id" ASC
        FOR UPDATE OF s
      `;

      if (lockedRows.length === 0) {
        const replayAfterLock = await findExistingRedemption(
          tx,
          input.userId,
          input.idempotencyKey,
        );
        if (replayAfterLock) {
          return presentReplayedRedemption(tx, replayAfterLock);
        }
        throw new AppError(
          "NO_REDEEMABLE_SPARKS",
          "No eligible unredeemed Sparks are available for the selected types",
          409,
        );
      }

      const totalsByKind = new Map<
        SocialStrikeKind,
        { count: number; points: number }
      >();
      let sparkCount = 0;
      let grossPoints = 0;

      for (const row of lockedRows) {
        const pts = Number(row.pointsCharged);
        if (!Number.isInteger(pts) || pts <= 0) {
          throw new AppError(
            "INVALID_STRIKE_VALUE",
            "Invalid Spark point value encountered",
            500,
          );
        }
        sparkCount += 1;
        grossPoints += pts;
        const acc = totalsByKind.get(row.kind) ?? { count: 0, points: 0 };
        acc.count += 1;
        acc.points += pts;
        totalsByKind.set(row.kind, acc);
      }

      if (sparkCount === 0 || grossPoints <= 0) {
        throw new AppError(
          "NO_REDEEMABLE_SPARKS",
          "No eligible unredeemed Sparks are available for the selected types",
          409,
        );
      }

      // Confirmed product rule: 100% conversion of persisted `pointsCharged`.
      const creditedPoints = grossPoints;
      const redeemedBreakdown: RedeemedKindBreakdown[] = [];
      for (const kind of SOCIAL_STRIKE_KINDS) {
        const acc = totalsByKind.get(kind);
        if (acc && acc.count > 0) {
          redeemedBreakdown.push({
            kind,
            count: acc.count,
            points: acc.points,
          });
        }
      }

      const redemptionId = randomUUID();
      await tx.strikeRedemption.create({
        data: {
          id: redemptionId,
          userId: input.userId,
          sparkCount,
          grossPoints,
          creditedPoints,
          kindBreakdown: redeemedBreakdown as unknown as Prisma.InputJsonValue,
          idempotencyKey: input.idempotencyKey,
        },
      });

      const strikeIds = lockedRows.map((row) => row.id);
      const settled = await tx.socialStrike.updateMany({
        where: {
          id: { in: strikeIds },
          recipientId: input.userId,
          redemptionId: null,
        },
        data: { redemptionId },
      });

      if (settled.count !== strikeIds.length) {
        throw new AppError(
          "REDEMPTION_CONFLICT",
          "Some selected Sparks were already settled. Please try again.",
          409,
        );
      }

      await creditWallet(tx, {
        userId: input.userId,
        amount: creditedPoints,
        type: WalletTransactionType.STRIKE_REDEEM,
        idempotencyKey: `strike-redeem:${input.userId}:${redemptionId}`,
        referenceType: "strike_redemption",
        referenceId: redemptionId,
        description: `Redeemed ${sparkCount} ${sparkCount === 1 ? "Spark" : "Sparks"}`,
      });

      const updatedWallet = await tx.wallet.findUnique({
        where: { userId: input.userId },
        select: { balance: true },
      });
      if (!updatedWallet) {
        throw new AppError("WALLET_NOT_FOUND", "Milox Points not found", 404);
      }

      return {
        redemptionId,
        redeemedSparkCount: sparkCount,
        creditedPoints,
        walletBalance: updatedWallet.balance,
        redeemedBreakdown,
        replayed: false,
      };
    });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      const replay = await findExistingRedemption(
        database,
        input.userId,
        input.idempotencyKey,
      );
      if (replay) {
        return presentReplayedRedemption(database, replay);
      }
    }
    throw error;
  }
}

export async function listRedemptions(
  database: PrismaClient,
  cursors: FeedCursorCodec,
  input: {
    userId: string;
    cursor?: string;
    limit: number;
  },
): Promise<SparkRedemptionHistoryPage> {
  await assertEligibleRecipient(database, input.userId);

  const decodedCursor = input.cursor
    ? cursors.decode(input.cursor)
    : undefined;
  if (decodedCursor && decodedCursor.kind !== "chronological") {
    throw new AppError(
      "INVALID_CURSOR",
      "This cursor cannot be used for Spark redemptions",
      400,
    );
  }

  const cursorWhere: Prisma.StrikeRedemptionWhereInput = decodedCursor
    ? {
        OR: [
          { createdAt: { lt: new Date(decodedCursor.createdAt) } },
          {
            createdAt: new Date(decodedCursor.createdAt),
            id: { lt: decodedCursor.id },
          },
        ],
      }
    : {};

  const rows = await database.strikeRedemption.findMany({
    where: {
      userId: input.userId,
      ...cursorWhere,
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: input.limit + 1,
    select: {
      id: true,
      sparkCount: true,
      grossPoints: true,
      creditedPoints: true,
      kindBreakdown: true,
      createdAt: true,
    },
  });

  const hasMore = rows.length > input.limit;
  const pageRows = rows.slice(0, input.limit);
  const last = pageRows.at(-1);

  return {
    items: pageRows.map((row) => ({
      id: row.id,
      sparkCount: row.sparkCount,
      grossPoints: row.grossPoints,
      creditedPoints: row.creditedPoints,
      redeemedBreakdown: normalizeKindBreakdown(row.kindBreakdown),
      createdAt: row.createdAt.toISOString(),
    })),
    nextCursor:
      hasMore && last
        ? cursors.encode({
            version: 1,
            kind: "chronological",
            id: last.id,
            createdAt: last.createdAt.toISOString(),
          })
        : null,
    hasMore,
  };
}

export function normalizeKindBreakdown(
  raw: unknown,
): RedeemedKindBreakdown[] {
  if (!Array.isArray(raw)) return [];
  const items: RedeemedKindBreakdown[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const kind = obj.kind;
    if (
      typeof kind === "string" &&
      (SOCIAL_STRIKE_KINDS as readonly string[]).includes(kind)
    ) {
      items.push({
        kind: kind as SocialStrikeKind,
        count: Number(obj.count ?? 0),
        points: Number(obj.points ?? 0),
      });
    }
  }
  return items;
}

async function findExistingRedemption(
  db: PrismaClient | Prisma.TransactionClient,
  userId: string,
  idempotencyKey: string,
) {
  return db.strikeRedemption.findUnique({
    where: {
      userId_idempotencyKey: { userId, idempotencyKey },
    },
    select: {
      id: true,
      sparkCount: true,
      creditedPoints: true,
      kindBreakdown: true,
    },
  });
}

async function presentReplayedRedemption(
  db: PrismaClient | Prisma.TransactionClient,
  redemption: {
    id: string;
    sparkCount: number;
    creditedPoints: number;
    kindBreakdown: unknown;
  },
): Promise<RedeemSparksResult> {
  const walletTx = await db.walletTransaction.findFirst({
    where: {
      referenceType: "strike_redemption",
      referenceId: redemption.id,
    },
    select: { balanceAfter: true, wallet: { select: { balance: true } } },
  });
  return {
    redemptionId: redemption.id,
    redeemedSparkCount: redemption.sparkCount,
    creditedPoints: redemption.creditedPoints,
    walletBalance: walletTx?.wallet.balance ?? walletTx?.balanceAfter ?? 0,
    redeemedBreakdown: normalizeKindBreakdown(redemption.kindBreakdown),
    replayed: true,
  };
}

export { EXCLUDED_SENDER_STATUSES };
