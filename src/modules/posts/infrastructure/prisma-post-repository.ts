import {
  MediaKind,
  OutboxStatus,
  PostKind,
  Prisma,
  ReportStatus,
  ReportTargetType,
  UserStatus,
  type PrismaClient,
} from "@prisma/client";

import type {
  CreatePostData,
  CreateProfileUpdatePostData,
  CreatedPost,
  HashtagPageQuery,
  HashtagRecord,
  PostModerationStatusRecord,
  PostPageQuery,
  PostRepository,
  PostSpamSnapshotQuery,
  ReportRecord,
  SavedPageQuery,
  SavedPostRecord,
} from "../application/ports/post-repository.js";
import {
  IdempotencyConflictError,
  PostActionConflictError,
  PostMediaOwnershipError,
} from "../application/ports/post-repository.js";
import type { PostViewRecord } from "../application/post-view.js";
import { runTransactionWithRetry } from "../../../shared/prisma-serializable-transaction.js";
import type { RewardsRepository } from "../../rewards/application/ports/rewards-repository.js";
import { extractHashtags } from "../../../shared/hashtags.js";
import { extractMentions } from "../../../shared/mentions.js";
import { normalizePostBodyForDuplicateCheck } from "../application/services/post-spam-guard.js";
import {
  postViewSelect,
  visibleAuthorWhere,
  visiblePostWhere,
} from "./post-query-policy.js";

const CREATE_SCOPE = "posts.create";

export class PrismaPostRepository implements PostRepository {
  constructor(
    private readonly database: PrismaClient,
    private readonly rewards?: RewardsRepository,
  ) {}

  async create(data: CreatePostData): Promise<CreatedPost> {
    const replay = await this.findReplay(data);
    if (replay) return replay;

    try {
      const post = await this.database.$transaction(async (transaction) => {
        if (data.mediaIds.length > 0) {
          const media = await transaction.mediaAsset.findMany({
            where: {
              id: { in: data.mediaIds },
              ownerUserId: data.authorId,
              kind: MediaKind.POST_IMAGE,
              deletedAt: null,
              postMedia: { none: {} },
            },
            select: { id: true },
          });
          if (media.length !== data.mediaIds.length) {
            throw new PostMediaOwnershipError();
          }
        }

        const created = await transaction.post.create({
          data: {
            authorId: data.authorId,
            body: data.body,
            isHidden: data.isHidden === true,
            moderationState: data.moderationState ?? "APPROVED",
            moderationReason: data.moderationReason ?? null,
            moderatedAt:
              data.moderationState && data.moderationState !== "APPROVED"
                ? new Date()
                : null,
            ...(data.mediaIds.length > 0
              ? {
                  media: {
                    create: data.mediaIds.map((mediaAssetId, sortOrder) => ({
                      mediaAssetId,
                      sortOrder,
                    })),
                  },
                }
              : {}),
          },
          select: { id: true },
        });

        await syncPostHashtags(transaction, created.id, data.body);
        await enqueuePostMentionNotifications(
          transaction,
          created.id,
          data.authorId,
          data.body,
        );

        await transaction.user.update({
          where: { id: data.authorId },
          data: { postCount: { increment: 1 } },
        });
        await transaction.outboxEvent.create({
          data: {
            eventType: "post.created",
            aggregateType: "post",
            aggregateId: created.id,
            payload: { postId: created.id, authorId: data.authorId },
            status: OutboxStatus.PENDING,
          },
        });

        if (data.moderationOutbox) {
          await transaction.outboxEvent.create({
            data: {
              eventType: data.moderationOutbox.eventType,
              aggregateType: "post",
              aggregateId: created.id,
              payload: {
                ...data.moderationOutbox.payload,
                postId: created.id,
              },
              status: OutboxStatus.PENDING,
            },
          });
        }

        if (data.idempotencyKey && data.requestHash) {
          await transaction.idempotencyRecord.create({
            data: {
              userId: data.authorId,
              scope: CREATE_SCOPE,
              key: data.idempotencyKey,
              requestHash: data.requestHash,
              resourceType: "post",
              resourceId: created.id,
              expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
            },
          });
        }

        if (this.rewards) {
          await this.rewards.creditForPost(transaction, {
            userId: data.authorId,
            postId: created.id,
          });
        }

        return transaction.post.findUniqueOrThrow({
          where: { id: created.id },
          select: postViewSelect(data.authorId),
        });
      });
      return { post, replayed: false };
    } catch (error) {
      if (
        data.idempotencyKey &&
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        const concurrentReplay = await this.findReplay(data);
        if (concurrentReplay) return concurrentReplay;
      }
      throw error;
    }
  }

  async getPostingSpamSnapshot(
    authorId: string,
    query: PostSpamSnapshotQuery,
  ) {
    const baseWhere = {
      authorId,
      kind: PostKind.STANDARD,
      deletedAt: null,
    } satisfies Prisma.PostWhereInput;

    const [last, burstCount, hourlyCount, duplicate] = await Promise.all([
      this.database.post.findFirst({
        where: baseWhere,
        orderBy: { createdAt: "desc" },
        select: { createdAt: true },
      }),
      this.database.post.count({
        where: { ...baseWhere, createdAt: { gte: query.burstSince } },
      }),
      this.database.post.count({
        where: { ...baseWhere, createdAt: { gte: query.hourSince } },
      }),
      query.normalizedBody
        ? this.database.post
            .findMany({
              where: {
                ...baseWhere,
                createdAt: { gte: query.duplicateSince },
                body: { not: null },
              },
              select: { body: true },
              take: 40,
            })
            .then((posts) =>
              posts.some(
                (post) =>
                  normalizePostBodyForDuplicateCheck(post.body) ===
                  query.normalizedBody,
              ),
            )
        : Promise.resolve(false),
    ]);

    return {
      lastCreatedAt: last?.createdAt ?? null,
      burstCount,
      hourlyCount,
      hasDuplicateBody: duplicate,
    };
  }

  async createProfileUpdatePost(
    data: CreateProfileUpdatePostData,
  ): Promise<void> {
    const expectedMediaKind =
      data.kind === PostKind.PROFILE_PHOTO_UPDATE
        ? MediaKind.PROFILE_PHOTO
        : MediaKind.COVER_PHOTO;

    await this.database.$transaction(async (transaction) => {
      const media = await transaction.mediaAsset.findFirst({
        where: {
          id: data.mediaAssetId,
          ownerUserId: data.authorId,
          kind: expectedMediaKind,
          visibility: "PUBLIC",
          moderationState: "APPROVED",
          deletedAt: null,
        },
        select: { id: true, checksumSha256: true },
      });
      if (!media) return;

      const existingPostForMedia = await transaction.post.findFirst({
        where: {
          authorId: data.authorId,
          kind: data.kind,
          deletedAt: null,
          media: { some: { mediaAssetId: data.mediaAssetId } },
        },
        select: { id: true },
      });
      if (existingPostForMedia) return;

      const created = await transaction.post.create({
        data: {
          authorId: data.authorId,
          kind: data.kind,
          body: null,
          media: {
            create: [{ mediaAssetId: data.mediaAssetId, sortOrder: 0 }],
          },
        },
        select: { id: true },
      });

      await transaction.user.update({
        where: { id: data.authorId },
        data: { postCount: { increment: 1 } },
      });

      await transaction.outboxEvent.create({
        data: {
          eventType: "post.created",
          aggregateType: "post",
          aggregateId: created.id,
          payload: { postId: created.id, authorId: data.authorId },
          status: OutboxStatus.PENDING,
        },
      });
    });
  }

  findVisible(
    postId: string,
    viewerId?: string,
  ): Promise<PostViewRecord | null> {
    return this.database.post.findFirst({
      where: {
        ...visiblePostWhere(postId, viewerId),
      },
      select: postViewSelect(viewerId),
    });
  }

  async findModerationStatus(
    postId: string,
    authorId: string,
  ): Promise<PostModerationStatusRecord | null> {
    const row = await this.database.post.findFirst({
      where: { id: postId, authorId },
      select: {
        id: true,
        moderationState: true,
        isHidden: true,
        moderationReason: true,
        deletedAt: true,
      },
    });
    if (!row) return null;
    if (
      row.moderationState === "APPROVED" &&
      !row.isHidden &&
      row.deletedAt === null
    ) {
      const post = await this.database.post.findUnique({
        where: { id: postId },
        select: postViewSelect(authorId),
      });
      return { ...row, post };
    }
    return row;
  }

  async listByUsername(
    query: PostPageQuery,
  ): Promise<PostViewRecord[] | null> {
    const usernameNormalized = query.username.toLowerCase();
    const baseUser = await this.database.user.findFirst({
      where: {
        usernameNormalized,
        status: UserStatus.ACTIVE,
        deletedAt: null,
      },
      select: { id: true },
    });
    if (!baseUser) return null;

    const author = await this.database.user.findFirst({
      where: {
        id: baseUser.id,
        ...visibleAuthorWhere(query.viewerId),
      },
      select: { id: true },
    });
    if (!author) return [];

    return this.database.post.findMany({
      where: {
        authorId: author.id,
        deletedAt: null,
        isHidden: false,
        moderationState: "APPROVED",
        ...(query.before
          ? {
              OR: [
                { createdAt: { lt: query.before.createdAt } },
                {
                  createdAt: query.before.createdAt,
                  id: { lt: query.before.id },
                },
              ],
            }
          : {}),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: query.limit + 1,
      select: postViewSelect(query.viewerId),
    });
  }

  async listSaved(query: SavedPageQuery): Promise<SavedPostRecord[]> {
    const rows = await this.database.postSave.findMany({
      where: {
        userId: query.viewerId,
        post: {
          deletedAt: null,
          isHidden: false,
          moderationState: "APPROVED",
          author: { is: visibleAuthorWhere(query.viewerId) },
        },
        ...(query.before
          ? {
              OR: [
                { createdAt: { lt: query.before.createdAt } },
                {
                  createdAt: query.before.createdAt,
                  postId: { lt: query.before.id },
                },
              ],
            }
          : {}),
      },
      orderBy: [{ createdAt: "desc" }, { postId: "desc" }],
      take: query.limit + 1,
      select: {
        createdAt: true,
        post: { select: postViewSelect(query.viewerId) },
      },
    });
    return rows.map((row) => ({ post: row.post, savedAt: row.createdAt }));
  }

  async listTrendingHashtags(limit: number): Promise<HashtagRecord[]> {
    const rows = await this.database.hashtag.findMany({
      where: { OR: [{ postCount: { gt: 0 } }, { reelCount: { gt: 0 } }] },
      orderBy: [{ postCount: "desc" }, { reelCount: "desc" }, { lastUsedAt: "desc" }],
      take: limit,
      select: { tag: true, postCount: true, reelCount: true },
    });
    return rows;
  }

  async searchHashtags(
    term: string,
    limit: number,
  ): Promise<HashtagRecord[]> {
    const rows = await this.database.hashtag.findMany({
      where: {
        OR: [{ postCount: { gt: 0 } }, { reelCount: { gt: 0 } }],
        tag: { contains: term.toLowerCase() },
      },
      orderBy: [{ postCount: "desc" }, { reelCount: "desc" }, { lastUsedAt: "desc" }],
      take: limit,
      select: { tag: true, postCount: true, reelCount: true },
    });
    return rows;
  }

  findHashtag(tag: string): Promise<HashtagRecord | null> {
    return this.database.hashtag.findUnique({
      where: { tag },
      select: { tag: true, postCount: true, reelCount: true },
    });
  }

  async listByHashtag(query: HashtagPageQuery): Promise<PostViewRecord[]> {
    return this.database.post.findMany({
      where: {
        deletedAt: null,
        isHidden: false,
        moderationState: "APPROVED",
        hashtags: { some: { hashtag: { tag: query.tag } } },
        author: { is: visibleAuthorWhere(query.viewerId) },
        ...(query.before
          ? {
              OR: [
                { createdAt: { lt: query.before.createdAt } },
                {
                  createdAt: query.before.createdAt,
                  id: { lt: query.before.id },
                },
              ],
            }
          : {}),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: query.limit + 1,
      select: postViewSelect(query.viewerId),
    });
  }

  async update(
    postId: string,
    authorId: string,
    body: string | null,
    moderation?: {
      moderationState: "APPROVED" | "PENDING" | "REJECTED" | "REMOVED";
      moderationReason: string | null;
      isHidden: boolean;
    },
  ): Promise<PostViewRecord | null> {
    return this.database.$transaction(async (transaction) => {
      const result = await transaction.post.updateMany({
        where: {
          id: postId,
          authorId,
          deletedAt: null,
          // Author may edit their own pending (held) posts.
          OR: [{ isHidden: false }, { moderationState: "PENDING" }],
        },
        data: {
          body,
          ...(moderation
            ? {
                isHidden: moderation.isHidden,
                moderationState: moderation.moderationState,
                moderationReason: moderation.moderationReason,
                moderatedAt: new Date(),
              }
            : {}),
        },
      });
      if (result.count === 0) return null;
      await syncPostHashtags(transaction, postId, body);
      return transaction.post.findUnique({
        where: { id: postId },
        select: postViewSelect(authorId),
      });
    });
  }

  async softDelete(postId: string, authorId: string): Promise<boolean> {
    return this.database.$transaction(async (transaction) => {
      const post = await transaction.post.findFirst({
        where: { id: postId, authorId, deletedAt: null },
        select: {
          id: true,
          media: { select: { mediaAssetId: true } },
        },
      });
      if (!post) return false;

      const deletedAt = new Date();
      await transaction.post.update({
        where: { id: post.id },
        data: { deletedAt, isHidden: true },
      });
      await syncPostHashtags(transaction, post.id, null);
      if (post.media.length > 0) {
        await transaction.mediaAsset.updateMany({
          where: {
            id: { in: post.media.map(({ mediaAssetId }) => mediaAssetId) },
            ownerUserId: authorId,
          },
          data: { deletedAt },
        });
      }
      await transaction.user.updateMany({
        where: { id: authorId, postCount: { gt: 0 } },
        data: { postCount: { decrement: 1 } },
      });
      await transaction.outboxEvent.create({
        data: {
          eventType: "post.deleted",
          aggregateType: "post",
          aggregateId: post.id,
          payload: { postId: post.id, authorId },
        },
      });
      return true;
    });
  }

  like(postId: string, userId: string): Promise<PostViewRecord | null> {
    return this.addPostRelation(postId, userId, "like");
  }

  unlike(postId: string, userId: string): Promise<PostViewRecord | null> {
    return this.removePostRelation(postId, userId, "like");
  }

  save(postId: string, userId: string): Promise<PostViewRecord | null> {
    return this.addPostRelation(postId, userId, "save");
  }

  unsave(postId: string, userId: string): Promise<PostViewRecord | null> {
    return this.removePostRelation(postId, userId, "save");
  }

  async share(
    postId: string,
    userId: string,
  ): Promise<PostViewRecord | null> {
    const post = await this.findVisiblePostForAction(postId, userId);
    if (!post) return null;

    await runTransactionWithRetry(this.database, async (transaction) => {
      await transaction.postShare.create({
        data: { postId, userId },
      });
      await transaction.post.update({
        where: { id: postId },
        data: { shareCount: { increment: 1 } },
      });
      if (post.authorId !== userId) {
        await transaction.outboxEvent.create({
          data: {
            eventType: "post.shared",
            aggregateType: "post",
            aggregateId: postId,
            payload: {
              postId,
              actorId: userId,
              recipientId: post.authorId,
            },
          },
        });
      }
    });
    return this.loadPostView(postId, userId);
  }

  async recordView(
    postId: string,
    viewerId: string,
  ): Promise<{ viewCount: number } | null> {
    // Visibility (privacy / blocks / deleted / moderation) stays outside the
    // write path so expensive author EXISTS checks do not hold a write
    // transaction open. Unique-view + conditional viewCount increment is a
    // single atomic SQL statement so concurrent duplicates cannot double-count.
    const post = await this.database.post.findFirst({
      where: {
        ...visiblePostWhere(postId, viewerId),
      },
      select: { authorId: true, viewCount: true },
    });
    if (!post) return null;

    if (post.authorId === viewerId) {
      return { viewCount: post.viewCount };
    }

    const rows = await this.database.$queryRaw<Array<{ viewCount: number }>>`
      WITH inserted AS (
        INSERT INTO post_views ("postId", "viewerId")
        VALUES (${postId}::uuid, ${viewerId}::uuid)
        ON CONFLICT ("postId", "viewerId") DO NOTHING
        RETURNING "postId"
      ),
      updated AS (
        UPDATE posts AS p
        SET
          "viewCount" = p."viewCount" + 1,
          "updatedAt" = CURRENT_TIMESTAMP
        FROM inserted AS i
        WHERE p.id = i."postId"
        RETURNING p."viewCount"
      )
      SELECT COALESCE(
        (SELECT u."viewCount" FROM updated AS u),
        (SELECT p."viewCount" FROM posts AS p WHERE p.id = ${postId}::uuid)
      ) AS "viewCount"
    `;

    const viewCount = rows[0]?.viewCount;
    if (viewCount == null) return null;
    return { viewCount };
  }

  async report(
    postId: string,
    reporterId: string,
    reasonCode: string,
    details?: string,
  ): Promise<ReportRecord | null> {
    try {
      return await this.database.$transaction(async (transaction) => {
        const post = await findVisibleForAction(
          transaction,
          postId,
          reporterId,
        );
        if (!post) return null;
        const existing = await transaction.report.findFirst({
          where: {
            reporterId,
            postId,
            targetType: ReportTargetType.POST,
            status: { in: [ReportStatus.OPEN, ReportStatus.UNDER_REVIEW] },
          },
          select: { id: true },
        });
        if (existing) throw new PostActionConflictError("already_reported");

        const report = await transaction.report.create({
          data: {
            reporterId,
            reportedUserId: post.authorId,
            postId,
            targetType: ReportTargetType.POST,
            reasonCode,
            ...(details ? { details } : {}),
          },
          select: { id: true, status: true, createdAt: true },
        });

        return report;
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        throw new PostActionConflictError("already_reported");
      }
      throw error;
    }
  }

  async findReplay(
    data: Pick<CreatePostData, "authorId" | "idempotencyKey" | "requestHash">,
  ): Promise<CreatedPost | null> {
    if (!data.idempotencyKey || !data.requestHash) return null;
    const record = await this.database.idempotencyRecord.findUnique({
      where: {
        userId_scope_key: {
          userId: data.authorId,
          scope: CREATE_SCOPE,
          key: data.idempotencyKey,
        },
      },
      select: { requestHash: true, resourceId: true },
    });
    if (!record) return null;
    if (record.requestHash !== data.requestHash) {
      throw new IdempotencyConflictError();
    }
    if (!record.resourceId) throw new IdempotencyConflictError();
    const post = await this.database.post.findUnique({
      where: { id: record.resourceId },
      select: postViewSelect(data.authorId),
    });
    if (!post) throw new IdempotencyConflictError();
    return { post, replayed: true };
  }

  private async addPostRelation(
    postId: string,
    userId: string,
    relation: "like" | "save",
  ): Promise<PostViewRecord | null> {
    // Visibility stays outside the write so privacy EXISTS checks cannot hold
    // a posts row lock while feed-score batches are updating trendingScore.
    const post = await this.findVisiblePostForAction(postId, userId);
    if (!post) return null;

    try {
      await runTransactionWithRetry(this.database, async (transaction) => {
        if (relation === "like") {
          await transaction.postLike.create({ data: { postId, userId } });
          // likeCount is total engagement (human + automated). Organic-only
          // popularity stays in feed trendingScore (excludes isAutomatedAccount).
          await transaction.post.update({
            where: { id: postId },
            data: { likeCount: { increment: 1 } },
          });
          if (post.authorId !== userId) {
            await transaction.outboxEvent.create({
              data: {
                eventType: "post.liked",
                aggregateType: "post",
                aggregateId: postId,
                payload: {
                  postId,
                  actorId: userId,
                  recipientId: post.authorId,
                },
              },
            });
          }
        } else {
          await transaction.postSave.create({ data: { postId, userId } });
          await transaction.post.update({
            where: { id: postId },
            data: { saveCount: { increment: 1 } },
          });
        }
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        throw new PostActionConflictError(`already_${relation}d`);
      }
      throw error;
    }
    return this.loadPostView(postId, userId);
  }

  private async removePostRelation(
    postId: string,
    userId: string,
    relation: "like" | "save",
  ): Promise<PostViewRecord | null> {
    const post = await this.findVisiblePostForAction(postId, userId);
    if (!post) return null;
    await runTransactionWithRetry(this.database, async (transaction) => {
      const removed =
        relation === "like"
          ? await transaction.postLike.deleteMany({
              where: { postId, userId },
            })
          : await transaction.postSave.deleteMany({
              where: { postId, userId },
            });
      if (removed.count === 0) {
        throw new PostActionConflictError(`not_${relation}d`);
      }
      if (relation === "like") {
        await transaction.post.updateMany({
          where: { id: postId, likeCount: { gt: 0 } },
          data: { likeCount: { decrement: 1 } },
        });
      } else {
        await transaction.post.updateMany({
          where: { id: postId, saveCount: { gt: 0 } },
          data: { saveCount: { decrement: 1 } },
        });
      }
    });
    return this.loadPostView(postId, userId);
  }

  private findVisiblePostForAction(
    postId: string,
    userId: string,
  ): Promise<{ authorId: string } | null> {
    return this.database.post.findFirst({
      where: visiblePostWhere(postId, userId),
      select: { authorId: true },
    });
  }

  private loadPostView(
    postId: string,
    userId: string,
  ): Promise<PostViewRecord | null> {
    return this.database.post.findUnique({
      where: { id: postId },
      select: postViewSelect(userId),
    });
  }
}

type Transaction = Prisma.TransactionClient;

/** Reconciles a post's hashtag links and counters with its current body. */
export async function syncPostHashtags(
  transaction: Transaction,
  postId: string,
  body: string | null | undefined,
): Promise<void> {
  const nextTags = extractHashtags(body);
  const existing = await transaction.postHashtag.findMany({
    where: { postId },
    select: { hashtagId: true, hashtag: { select: { tag: true } } },
  });
  const existingTags = new Set(existing.map((link) => link.hashtag.tag));
  const now = new Date();

  const removed = existing.filter(
    (link) => !nextTags.includes(link.hashtag.tag),
  );
  if (removed.length > 0) {
    await transaction.postHashtag.deleteMany({
      where: { postId, hashtagId: { in: removed.map((r) => r.hashtagId) } },
    });
    await transaction.hashtag.updateMany({
      where: {
        id: { in: removed.map((r) => r.hashtagId) },
        postCount: { gt: 0 },
      },
      data: { postCount: { decrement: 1 } },
    });
  }

  for (const tag of nextTags) {
    if (existingTags.has(tag)) continue;
    const hashtag = await transaction.hashtag.upsert({
      where: { tag },
      create: { tag, postCount: 1, lastUsedAt: now },
      update: { postCount: { increment: 1 }, lastUsedAt: now },
      select: { id: true },
    });
    await transaction.postHashtag.create({
      data: { postId, hashtagId: hashtag.id },
    });
  }
}

/**
 * Creates one outbox event per @mentioned user so they get a POST_MENTION
 * notification. Skips self-mentions and blocked relationships.
 */
export async function enqueuePostMentionNotifications(
  transaction: Transaction,
  postId: string,
  authorId: string,
  body: string | null | undefined,
): Promise<void> {
  const usernames = extractMentions(body);
  if (usernames.length === 0) return;

  const users = await transaction.user.findMany({
    where: {
      usernameNormalized: { in: usernames },
      status: "ACTIVE",
      deletedAt: null,
    },
    select: { id: true, usernameNormalized: true },
  });
  if (users.length === 0) return;

  const candidateIds = users
    .map((user) => user.id)
    .filter((id) => id !== authorId);
  if (candidateIds.length === 0) return;

  const blocks = await transaction.block.findMany({
    where: {
      OR: [
        { blockerId: authorId, blockedId: { in: candidateIds } },
        { blockerId: { in: candidateIds }, blockedId: authorId },
      ],
    },
    select: { blockerId: true, blockedId: true },
  });
  const blocked = new Set<string>();
  for (const block of blocks) {
    if (block.blockerId === authorId) blocked.add(block.blockedId);
    if (block.blockedId === authorId) blocked.add(block.blockerId);
  }

  const recipientIds = candidateIds.filter((id) => !blocked.has(id));
  if (recipientIds.length === 0) return;

  await transaction.outboxEvent.createMany({
    data: recipientIds.map((recipientId) => ({
      eventType: "post.mentioned",
      aggregateType: "post",
      aggregateId: postId,
      payload: {
        postId,
        actorId: authorId,
        recipientId,
      },
      status: OutboxStatus.PENDING,
    })),
  });
}

function findVisibleForAction(
  transaction: Transaction,
  postId: string,
  viewerId: string,
): Promise<{ authorId: string } | null> {
  return transaction.post.findFirst({
    where: {
      ...visiblePostWhere(postId, viewerId),
    },
    select: { authorId: true },
  });
}
