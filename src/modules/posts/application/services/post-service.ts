import { createHash } from "node:crypto";

import type { AppConfig } from "../../../../config/env.js";
import { AppError } from "../../../../shared/errors/app-error.js";
import { MILOX_OFFICIAL_USERNAME } from "../../../official-chat/official-chat-config.js";
import type {
  PostRepository,
  ReportRecord,
} from "../ports/post-repository.js";
import {
  IdempotencyConflictError,
  PostActionConflictError,
  PostMediaOwnershipError,
} from "../ports/post-repository.js";
import { presentPost } from "../post-view.js";
import type { ProfileUpdatePostWriter } from "../profile-update-post-writer.js";
import type { FeedCursorCodec } from "../../../feed/application/services/feed-cursor.js";
import {
  assertPostingAllowed,
  normalizePostBodyForDuplicateCheck,
  postSpamLimitsFromConfig,
} from "./post-spam-guard.js";
import { prisma } from "../../../../infrastructure/prisma/client.js";
import { POST_IMAGE_MODERATION_EVENT } from "../../../../jobs/moderation/image-moderation-worker.js";
import type { MediaService } from "../../../media/application/services/media-service.js";
import {
  FailClosedImageModerationClient,
  ModerationUnavailableError,
  type ImageModerationClient,
} from "../../../moderation/application/image-moderation.js";
import { assertCanCreateContent } from "../../../moderation/application/profile-health.js";
import { moderatePostBody } from "../../../moderation/application/ugc-moderation.js";
import { recordDailyMission } from "../../../rewards/application/daily-engagement.js";

export interface PostPage {
  items: object[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface CreatePostResult {
  item: object;
  replayed: boolean;
  moderationStatus?: "APPROVED" | "PENDING";
  moderationQueued?: boolean;
  warning?: string;
}

export interface PostServiceDependencies {
  media?: MediaService;
  imageModeration?: ImageModerationClient;
  moderationMode?: "async" | "sync";
  onModerationQueued?: () => void;
}

export class PostService implements ProfileUpdatePostWriter {
  private readonly media: MediaService | undefined;
  private readonly imageModeration: ImageModerationClient | undefined;
  private readonly moderationMode: "async" | "sync";
  private readonly onModerationQueued: (() => void) | undefined;
  private syncModerationChain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly repository: PostRepository,
    private readonly cursors: FeedCursorCodec,
    private readonly config: AppConfig,
    dependencies: PostServiceDependencies = {},
  ) {
    this.media = dependencies.media;
    this.imageModeration = dependencies.imageModeration;
    this.moderationMode =
      dependencies.moderationMode ??
      config.MILOX_MODERATION_MODE ??
      "async";
    this.onModerationQueued = dependencies.onModerationQueued;
  }

  async create(
    authorId: string,
    input: { body?: string | undefined; mediaIds: string[] },
    idempotencyKey?: string,
    requestId?: string,
  ): Promise<CreatePostResult> {
    await assertCanCreateContent(prisma, authorId);
    const body = normalizeBody(input.body);
    if (!body && input.mediaIds.length === 0) {
      throw new AppError(
        "VALIDATION_ERROR",
        "A post requires text or at least one image",
        400,
      );
    }
    const mediaIds = [...new Set(input.mediaIds)];
    if (mediaIds.length !== input.mediaIds.length) {
      throw new AppError(
        "VALIDATION_ERROR",
        "Media IDs must be unique",
        400,
      );
    }

    const spamLimits = postSpamLimitsFromConfig(this.config);
    const now = new Date();
    const duplicateBody = normalizePostBodyForDuplicateCheck(body);
    const snapshot = await this.repository.getPostingSpamSnapshot(authorId, {
      burstSince: new Date(now.getTime() - spamLimits.burstWindowMs),
      hourSince: new Date(now.getTime() - 60 * 60 * 1000),
      duplicateSince: new Date(now.getTime() - spamLimits.duplicateWindowMs),
      normalizedBody: duplicateBody,
    });
    const spamCheck = assertPostingAllowed(snapshot, {
      cooldownSeconds: spamLimits.cooldownSeconds,
      burstLimit: spamLimits.burstLimit,
      hourlyLimit: spamLimits.hourlyLimit,
      duplicateBlocked: snapshot.hasDuplicateBody,
    });
    if (!spamCheck.ok) {
      throw new AppError(
        spamCheck.code,
        spamCheck.message,
        spamCheck.statusCode,
        spamCheck.details ?? [],
      );
    }

    const requestHash = idempotencyKey
      ? hashRequest({ body, mediaIds })
      : undefined;

    if (idempotencyKey && requestHash && this.repository.findReplay) {
      try {
        const replayed = await this.repository.findReplay({
          authorId,
          idempotencyKey,
          requestHash,
        });
        if (replayed) {
          return {
            item: presentPost(replayed.post, this.config),
            replayed: true,
          };
        }
      } catch (error) {
        if (error instanceof IdempotencyConflictError) {
          throw new AppError(
            "IDEMPOTENCY_CONFLICT",
            "This idempotency key was used with a different request",
            409,
          );
        }
        throw error;
      }
    }

    let textModeration: ReturnType<typeof moderatePostBody>;
    try {
      textModeration = moderatePostBody(body);
    } catch (error) {
      if (mediaIds.length > 0 && this.media) {
        await this.media.discardPostUploads(mediaIds, authorId);
      }
      throw error;
    }

    let imagePendingReason: string | null = null;
    let queueImageModeration = false;
    if (mediaIds.length > 0 && (this.media || this.imageModeration)) {
      if (!this.media) {
        throw new AppError(
          "MODERATION_UNAVAILABLE",
          "Moderation is temporarily unavailable. Please retry.",
          503,
        );
      }

      const images = await this.media.readOwnedPostImagesForModeration(
        mediaIds,
        authorId,
      );
      const moderator =
        this.imageModeration ?? new FailClosedImageModerationClient();

      if (this.moderationMode === "async") {
        // Fail fast if moderation credentials are completely unconfigured.
        if (moderator instanceof FailClosedImageModerationClient) {
          await this.media.discardPostUploads(mediaIds, authorId);
          throw new AppError(
            "MODERATION_UNAVAILABLE",
            "Moderation is temporarily unavailable. Please retry.",
            503,
          );
        }
        queueImageModeration = true;
      } else {
        const reviewReasons: string[] = [];
        for (const image of images) {
          let verdict;
          try {
            verdict = await this.runSerializedSync(() =>
              moderator.moderateImage({
                bytes: image.bytes,
                mimeType: image.mimeType,
                filename: image.filename,
                requestId,
              }),
            );
          } catch {
            await this.media.discardPostUploads(mediaIds, authorId);
            throw new AppError(
              "MODERATION_UNAVAILABLE",
              "Moderation is temporarily unavailable. Please retry.",
              503,
            );
          }

          if (verdict.decision === "REJECTED") {
            await this.media.discardPostUploads(mediaIds, authorId);
            throw new AppError(
              "CONTENT_REJECTED",
              "Image rejected because it violates content guidelines.",
              422,
              [
                {
                  field: "mediaIds",
                  issue: `Image violated content guidelines (score=${verdict.nsfwScore.toFixed(2)})`,
                },
              ],
            );
          }

          if (verdict.decision === "MANUAL_REVIEW") {
            reviewReasons.push(
              `image:manual_review(score=${verdict.nsfwScore.toFixed(2)},conf=${verdict.confidence.toFixed(2)})`,
            );
          }
        }

        if (reviewReasons.length > 0) {
          imagePendingReason = reviewReasons.join("; ").slice(0, 500);
        }
      }
    }

    const finalState =
      queueImageModeration ||
      textModeration.state === "PENDING" ||
      imagePendingReason
        ? "PENDING"
        : "APPROVED";
    const finalIsHidden = finalState !== "APPROVED";
    const combinedReason = queueImageModeration
      ? "image:moderation_queued"
      : [textModeration.reason, imagePendingReason].filter(Boolean).join("; ") ||
        null;

    try {
      const created = await this.repository.create({
        authorId,
        body,
        mediaIds,
        isHidden: finalIsHidden,
        moderationState: finalState,
        moderationReason: combinedReason ? combinedReason.slice(0, 500) : null,
        ...(queueImageModeration
          ? {
              moderationOutbox: {
                eventType: POST_IMAGE_MODERATION_EVENT,
                payload: {
                  authorId,
                  mediaIds,
                  textPending: textModeration.state === "PENDING",
                  textReason: textModeration.reason,
                  ...(requestId ? { requestId } : {}),
                },
              },
            }
          : {}),
        ...(idempotencyKey && requestHash
          ? {
              idempotencyKey,
              requestHash,
            }
          : {}),
      });
      if (queueImageModeration && !created.replayed) {
        this.onModerationQueued?.();
      }
      if (finalState === "APPROVED" && mediaIds.length > 0 && this.media) {
        await this.media.promotePostMediaToPublic(mediaIds);
      }
      if (!created.replayed) {
        void recordDailyMission(prisma, this.config, authorId, "POST").catch(
          () => undefined,
        );
      }
      const moderationWarning = queueImageModeration
        ? "Checking images..."
        : finalState === "PENDING"
          ? (imagePendingReason
              ? "Post submitted for admin review."
              : (textModeration.evaluation.publicReason ??
                "Post submitted for admin review."))
          : null;
      const warning = spamCheck.warning ?? moderationWarning;
      const result: CreatePostResult = {
        item: presentPost(created.post, this.config),
        replayed: created.replayed,
        moderationStatus: finalState,
        ...(queueImageModeration ? { moderationQueued: true } : {}),
      };
      if (warning) result.warning = warning;
      return result;
    } catch (error) {
      if (error instanceof PostMediaOwnershipError) {
        throw new AppError(
          "MEDIA_NOT_OWNED",
          "Every image must be an unused post image owned by you",
          403,
        );
      }
      if (error instanceof IdempotencyConflictError) {
        throw new AppError(
          "IDEMPOTENCY_CONFLICT",
          "This idempotency key was used with a different request",
          409,
        );
      }
      throw error;
    }
  }

  async createProfilePhotoUpdatePost(
    authorId: string,
    mediaAssetId: string,
  ): Promise<void> {
    await assertCanCreateContent(prisma, authorId);
    await this.repository.createProfileUpdatePost({
      authorId,
      kind: "PROFILE_PHOTO_UPDATE",
      mediaAssetId,
    });
  }

  async createCoverPhotoUpdatePost(
    authorId: string,
    mediaAssetId: string,
  ): Promise<void> {
    await assertCanCreateContent(prisma, authorId);
    await this.repository.createProfileUpdatePost({
      authorId,
      kind: "COVER_PHOTO_UPDATE",
      mediaAssetId,
    });
  }

  async get(postId: string, viewerId?: string): Promise<object> {
    const post = await this.repository.findVisible(postId, viewerId);
    if (!post) throw postNotFound();
    return presentPost(post, this.config);
  }

  async listByUsername(
    username: string,
    options: { viewerId?: string; cursor?: string; limit: number },
  ): Promise<PostPage> {
    const normalized = username.trim().replace(/^@/, "").toLowerCase();
    if (normalized === MILOX_OFFICIAL_USERNAME) {
      return { items: [], nextCursor: null, hasMore: false };
    }

    const cursor = options.cursor
      ? this.cursors.decode(options.cursor)
      : undefined;
    if (cursor && cursor.kind !== "chronological") {
      throw new AppError(
        "INVALID_CURSOR",
        "This cursor cannot be used for user posts",
        400,
      );
    }
    const rows = await this.repository.listByUsername({
      username,
      limit: options.limit,
      ...(options.viewerId ? { viewerId: options.viewerId } : {}),
      ...(cursor
        ? {
            before: {
              id: cursor.id,
              createdAt: new Date(cursor.createdAt),
            },
          }
        : {}),
    });
    if (!rows) throw new AppError("NOT_FOUND", "User not found", 404);

    const hasMore = rows.length > options.limit;
    const pageRows = rows.slice(0, options.limit);
    const last = pageRows.at(-1);
    return {
      items: pageRows.map((post) => presentPost(post, this.config)),
      nextCursor:
        hasMore && last
          ? this.cursors.encode({
              version: 1,
              kind: "chronological",
              id: last.id,
              createdAt: last.createdAt.toISOString(),
            })
          : null,
      hasMore,
    };
  }

  async listSaved(
    viewerId: string,
    options: { cursor?: string; limit: number },
  ): Promise<PostPage> {
    const cursor = options.cursor
      ? this.cursors.decode(options.cursor)
      : undefined;
    if (cursor && cursor.kind !== "chronological") {
      throw new AppError(
        "INVALID_CURSOR",
        "This cursor cannot be used for saved posts",
        400,
      );
    }
    const rows = await this.repository.listSaved({
      viewerId,
      limit: options.limit,
      ...(cursor
        ? {
            before: {
              id: cursor.id,
              createdAt: new Date(cursor.createdAt),
            },
          }
        : {}),
    });

    const hasMore = rows.length > options.limit;
    const pageRows = rows.slice(0, options.limit);
    const last = pageRows.at(-1);
    return {
      items: pageRows.map((row) => presentPost(row.post, this.config)),
      nextCursor:
        hasMore && last
          ? this.cursors.encode({
              version: 1,
              kind: "chronological",
              id: last.post.id,
              createdAt: last.savedAt.toISOString(),
            })
          : null,
      hasMore,
    };
  }

  async listTrendingHashtags(
    limit: number,
  ): Promise<{ tag: string; postCount: number; reelCount: number }[]> {
    return this.repository.listTrendingHashtags(limit);
  }

  async searchHashtags(
    term: string,
    limit: number,
  ): Promise<{ tag: string; postCount: number; reelCount: number }[]> {
    return this.repository.searchHashtags(term.trim().replace(/^#/, ""), limit);
  }

  async getHashtag(
    tag: string,
  ): Promise<{ tag: string; postCount: number; reelCount: number }> {
    const record = await this.repository.findHashtag(tag.toLowerCase());
    return record ?? { tag: tag.toLowerCase(), postCount: 0, reelCount: 0 };
  }

  async listByHashtag(
    tag: string,
    options: { viewerId?: string; cursor?: string; limit: number },
  ): Promise<PostPage> {
    const cursor = options.cursor
      ? this.cursors.decode(options.cursor)
      : undefined;
    if (cursor && cursor.kind !== "chronological") {
      throw new AppError(
        "INVALID_CURSOR",
        "This cursor cannot be used for hashtag posts",
        400,
      );
    }
    const rows = await this.repository.listByHashtag({
      tag: tag.toLowerCase(),
      limit: options.limit,
      ...(options.viewerId ? { viewerId: options.viewerId } : {}),
      ...(cursor
        ? {
            before: {
              id: cursor.id,
              createdAt: new Date(cursor.createdAt),
            },
          }
        : {}),
    });

    const hasMore = rows.length > options.limit;
    const pageRows = rows.slice(0, options.limit);
    const last = pageRows.at(-1);
    return {
      items: pageRows.map((post) => presentPost(post, this.config)),
      nextCursor:
        hasMore && last
          ? this.cursors.encode({
              version: 1,
              kind: "chronological",
              id: last.id,
              createdAt: last.createdAt.toISOString(),
            })
          : null,
      hasMore,
    };
  }

  async update(
    postId: string,
    authorId: string,
    input: { body: string | null },
  ): Promise<object> {
    const current = await this.repository.findVisible(postId, authorId);
    if (!current || current.author.id !== authorId) throw postNotFound();
    const body = normalizeBody(input.body ?? undefined);
    if (!body && current.media.length === 0) {
      throw new AppError(
        "VALIDATION_ERROR",
        "A post requires text or at least one image",
        400,
      );
    }
    const moderation = moderatePostBody(body);
    const updated = await this.repository.update(postId, authorId, body, {
      moderationState: moderation.state,
      moderationReason: moderation.reason,
      isHidden: moderation.isHidden,
    });
    if (!updated) throw postNotFound();
    return presentPost(updated, this.config);
  }

  async delete(postId: string, authorId: string): Promise<void> {
    if (!(await this.repository.softDelete(postId, authorId))) {
      throw postNotFound();
    }
  }

  like(postId: string, userId: string): Promise<object> {
    return this.mutate(postId, userId, "like");
  }

  unlike(postId: string, userId: string): Promise<object> {
    return this.mutate(postId, userId, "unlike");
  }

  save(postId: string, userId: string): Promise<object> {
    return this.mutate(postId, userId, "save");
  }

  unsave(postId: string, userId: string): Promise<object> {
    return this.mutate(postId, userId, "unsave");
  }

  share(postId: string, userId: string): Promise<object> {
    return this.mutate(postId, userId, "share");
  }

  async markViewed(postId: string, viewerId: string): Promise<object> {
    const result = await this.repository.recordView(postId, viewerId);
    if (!result) throw postNotFound();
    return { viewCount: result.viewCount };
  }

  async report(
    postId: string,
    reporterId: string,
    input: { reasonCode: string; details?: string | undefined },
  ): Promise<object> {
    const visible = await this.repository.findVisible(postId, reporterId);
    if (!visible) throw postNotFound();
    if (visible.author.id === reporterId) {
      throw new AppError("FORBIDDEN", "You cannot report your own post", 403);
    }
    try {
      const report = await this.repository.report(
        postId,
        reporterId,
        input.reasonCode,
        input.details,
      );
      if (!report) throw postNotFound();
      return mapReport(report);
    } catch (error) {
      if (
        error instanceof PostActionConflictError &&
        error.message === "already_reported"
      ) {
        throw new AppError(
          "ALREADY_REPORTED",
          "You already have an open report for this post",
          409,
        );
      }
      throw error;
    }
  }

  async getModerationStatus(
    postId: string,
    authorId: string,
  ): Promise<{
    status: "APPROVED" | "QUEUED" | "MANUAL_REVIEW" | "REJECTED" | "UNAVAILABLE";
    item?: object;
    reason?: string;
  }> {
    if (!this.repository.findModerationStatus) {
      throw postNotFound();
    }
    const row = await this.repository.findModerationStatus(postId, authorId);
    if (!row) throw postNotFound();

    if (row.moderationState === "APPROVED" && !row.isHidden && !row.deletedAt) {
      return {
        status: "APPROVED",
        ...(row.post ? { item: presentPost(row.post, this.config) } : {}),
      };
    }
    if (row.moderationState === "REJECTED") {
      return {
        status: "REJECTED",
        reason: "Image rejected because it violates content guidelines.",
      };
    }
    if (
      row.moderationState === "PENDING" &&
      row.moderationReason === "image:moderation_unavailable"
    ) {
      return {
        status: "UNAVAILABLE",
        reason: "Moderation temporarily unavailable; please retry.",
      };
    }
    if (
      row.moderationState === "PENDING" &&
      row.moderationReason === "image:moderation_queued"
    ) {
      return { status: "QUEUED" };
    }
    return {
      status: "MANUAL_REVIEW",
      reason: "Post submitted for admin review.",
    };
  }

  private runSerializedSync<T>(task: () => Promise<T>): Promise<T> {
    const next = this.syncModerationChain.then(task, task);
    this.syncModerationChain = next.catch(() => undefined);
    return next;
  }

  private async mutate(
    postId: string,
    userId: string,
    action: "like" | "unlike" | "save" | "unsave" | "share",
  ): Promise<object> {
    try {
      const post = await this.repository[action](postId, userId);
      if (!post) throw postNotFound();
      return presentPost(post, this.config);
    } catch (error) {
      if (error instanceof PostActionConflictError) {
        const codeByReason: Record<string, string> = {
          already_liked: "ALREADY_LIKED",
          not_liked: "NOT_LIKED",
          already_saved: "ALREADY_SAVED",
          not_saved: "NOT_SAVED",
        };
        throw new AppError(
          codeByReason[error.message] ?? "CONFLICT",
          "The post action conflicts with its current state",
          409,
        );
      }
      throw error;
    }
  }
}

function normalizeBody(body: string | undefined): string | null {
  const normalized = body?.trim();
  return normalized ? normalized : null;
}

function hashRequest(value: object): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function mapReport(report: ReportRecord): object {
  return {
    id: report.id,
    status: report.status,
    createdAt: report.createdAt.toISOString(),
  };
}

function postNotFound(): AppError {
  return new AppError("POST_NOT_FOUND", "Post not found", 404);
}
