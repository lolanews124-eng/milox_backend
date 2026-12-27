import {
  MediaKind,
  MediaVisibility,
  OutboxStatus,
  PostKind,
  UgcModerationState,
  UserStatus,
  type OutboxEvent,
  type Prisma,
  type PrismaClient,
} from "@prisma/client";
import { z } from "zod";

import type { AppConfig } from "../../config/env.js";
import type { MediaService } from "../../modules/media/application/services/media-service.js";
import {
  MEDIA_IMAGE_MODERATION_EVENT,
  ModerationUnavailableError,
  POST_IMAGE_MODERATION_EVENT,
  STORY_IMAGE_MODERATION_EVENT,
  type ImageModerationClient,
} from "../../modules/moderation/application/image-moderation.js";
import { claimNextOutboxEvent } from "../../shared/claim-outbox-event.js";
import { nextOutboxPollDelay, OUTBOX_STALE_RECOVERY_MS } from "../outbox-poll.js";

export {
  MEDIA_IMAGE_MODERATION_EVENT,
  POST_IMAGE_MODERATION_EVENT,
  STORY_IMAGE_MODERATION_EVENT,
};

const INTERACTIVE_UGC_MODERATION_EVENTS = [
  POST_IMAGE_MODERATION_EVENT,
  STORY_IMAGE_MODERATION_EVENT,
];
const BACKGROUND_MEDIA_MODERATION_EVENTS = [MEDIA_IMAGE_MODERATION_EVENT];
const IDLE_CAP_MS = 10_000;
const MAX_ATTEMPTS = 5;

const payloadSchema = z.object({
  postId: z.uuid(),
  authorId: z.uuid(),
  mediaIds: z.array(z.uuid()).min(1).max(10),
  textPending: z.boolean().default(false),
  textReason: z.string().nullable().default(null),
  requestId: z.string().optional(),
});

const storyPayloadSchema = z.object({
  storyId: z.uuid(),
  authorId: z.uuid(),
  mediaId: z.uuid(),
  requestId: z.string().optional(),
});

const mediaPayloadSchema = z.object({
  mediaId: z.uuid(),
  ownerUserId: z.uuid(),
  kind: z.string(),
  requestId: z.string().optional(),
});

/**
 * Concurrency-1 PostgreSQL-backed outbox worker for post image moderation.
 * Ensures at most one image moderation inference runs at a time so CPU-only
 * hosts never thrash or time out running multiple tiled jobs simultaneously.
 */
export class ImageModerationWorker {
  private timer: NodeJS.Timeout | undefined;
  private recoveryTimer: NodeJS.Timeout | undefined;
  private running = false;
  private started = false;
  private pendingWake = false;
  private emptyStreak = 0;

  constructor(
    private readonly database: PrismaClient,
    private readonly media: MediaService,
    private readonly imageModeration: ImageModerationClient,
    private readonly config: Pick<AppConfig, "MILOX_MODERATION_POLL_MS">,
  ) {}

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    try {
      await this.recoverStaleEvents();
    } catch (error: unknown) {
      console.warn(
        "Image moderation outbox stale recovery deferred",
        error instanceof Error ? error.message : error,
      );
    }
    this.recoveryTimer = setInterval(() => {
      void this.recoverStaleEvents().catch((error: unknown) => {
        console.warn(
          "Image moderation outbox stale recovery failed",
          error instanceof Error ? error.message : error,
        );
      });
    }, OUTBOX_STALE_RECOVERY_MS);
    this.recoveryTimer.unref();
    this.arm(0);
  }

  stop(): void {
    this.started = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.recoveryTimer) clearInterval(this.recoveryTimer);
    this.recoveryTimer = undefined;
  }

  wake(): void {
    this.emptyStreak = 0;
    if (this.running) {
      this.pendingWake = true;
      return;
    }
    if (!this.started) {
      void this.tick().catch((error: unknown) => {
        console.warn(
          "Image moderation worker wake deferred",
          error instanceof Error ? error.message : error,
        );
      });
      return;
    }
    this.arm(0);
  }

  async tick(): Promise<void> {
    if (this.running) {
      this.pendingWake = true;
      return;
    }
    this.running = true;
    let processed = 0;
    let deferred = false;
    try {
      do {
        this.pendingWake = false;
        processed = 0;
        deferred = false;
        for (let index = 0; index < 50; index += 1) {
          let event: OutboxEvent | null;
          try {
            // Prioritize posts and stories, then fresh live media uploads
            // (attempts = 0) before older backlog/retries so interactive
            // signup photos are never starved behind hours-old backlogs.
            event =
              (await claimNextOutboxEvent(
                this.database,
                INTERACTIVE_UGC_MODERATION_EVENTS,
              )) ??
              (await claimNextFreshMediaModerationEvent(this.database)) ??
              (await claimNextOutboxEvent(
                this.database,
                BACKGROUND_MEDIA_MODERATION_EVENTS,
              ));
          } catch (error) {
            console.warn(
              "Image moderation outbox claim deferred",
              error instanceof Error ? error.message : error,
            );
            deferred = true;
            break;
          }
          if (!event) break;
          processed += 1;
          try {
            await this.processEvent(event);
            await this.database.outboxEvent.update({
              where: { id: event.id },
              data: {
                status: OutboxStatus.PROCESSED,
                processedAt: new Date(),
                lastError: null,
              },
            });
          } catch (error) {
            await this.failOrRetry(event, error);
          }
        }
      } while (this.pendingWake && !deferred);
    } finally {
      this.running = false;
      const wakeNow = this.pendingWake;
      this.pendingWake = false;
      const pollMs = this.config.MILOX_MODERATION_POLL_MS || 2_000;
      if (!this.started) {
        if (wakeNow && !deferred) {
          void this.tick().catch((error: unknown) => {
            console.warn(
              "Image moderation worker tick deferred",
              error instanceof Error ? error.message : error,
            );
          });
        }
      } else if (!deferred && wakeNow) {
        this.emptyStreak = 0;
        this.arm(0);
      } else if (processed > 0) {
        this.emptyStreak = 0;
        this.arm(pollMs);
      } else {
        this.emptyStreak += 1;
        this.arm(nextOutboxPollDelay(pollMs, this.emptyStreak, IDLE_CAP_MS));
      }
    }
  }

  async processEvent(event: OutboxEvent): Promise<void> {
    if (event.eventType === STORY_IMAGE_MODERATION_EVENT) {
      await this.processStoryEvent(event);
      return;
    }
    if (event.eventType === MEDIA_IMAGE_MODERATION_EVENT) {
      await this.processMediaEvent(event);
      return;
    }
    await this.processPostEvent(event);
  }

  private async processPostEvent(event: OutboxEvent): Promise<void> {
    const payload = payloadSchema.parse(event.payload);
    const post = await this.database.post.findFirst({
      where: { id: payload.postId, deletedAt: null },
      select: {
        id: true,
        authorId: true,
        moderationState: true,
        moderationReason: true,
      },
    });
    if (!post) return;
    // Respect admin override if already resolved manually while in queue.
    if (
      !isQueuedOrUnavailablePending(
        post.moderationState,
        post.moderationReason,
      )
    ) {
      return;
    }

    const images = await this.media.readPostMediaForModeration(payload.mediaIds);
    const reviewReasons: string[] = [];

    for (const image of images) {
      const verdict = await this.imageModeration.moderateImage({
        bytes: image.bytes,
        mimeType: image.mimeType,
        filename: image.filename,
        requestId: payload.requestId,
      });

      if (verdict.decision === "REJECTED") {
        const now = new Date();
        await this.database.$transaction(async (tx) => {
          const updated = await tx.post.updateMany({
            where: { id: payload.postId, deletedAt: null },
            data: {
              moderationState: UgcModerationState.REJECTED,
              isHidden: true,
              deletedAt: now,
              moderatedAt: now,
              moderationReason: `image:rejected(score=${verdict.nsfwScore.toFixed(2)})`,
            },
          });
          if (updated.count > 0) {
            await tx.user.updateMany({
              where: { id: payload.authorId, postCount: { gt: 0 } },
              data: { postCount: { decrement: 1 } },
            });
          }
        });
        await this.media.discardRejectedPostMedia(payload.mediaIds, {
          moderationState: UgcModerationState.REJECTED,
          moderationReason: `image:rejected(score=${verdict.nsfwScore.toFixed(2)})`,
        });
        await this.recordModerationNotification({
          sourceEventId: event.id,
          recipientId: payload.authorId,
          code: "MODERATION_REJECTED",
          targetType: "post",
          targetId: payload.postId,
          title: "Post image not approved",
          message:
            "Your post image violated content guidelines and could not be published.",
        });
        return;
      }

      if (verdict.decision === "MANUAL_REVIEW") {
        reviewReasons.push(
          `image:manual_review(score=${verdict.nsfwScore.toFixed(2)},conf=${verdict.confidence.toFixed(2)})`,
        );
      }
    }

    if (reviewReasons.length > 0 || payload.textPending) {
      const combinedReason = [payload.textReason, ...reviewReasons]
        .filter(Boolean)
        .join("; ")
        .slice(0, 500);
      await this.database.post.updateMany({
        where: {
          id: payload.postId,
          deletedAt: null,
          moderationState: UgcModerationState.PENDING,
        },
        data: {
          moderationState: UgcModerationState.PENDING,
          isHidden: true,
          moderatedAt: new Date(),
          moderationReason: combinedReason || "image:manual_review",
        },
      });
      await this.recordModerationNotification({
        sourceEventId: event.id,
        recipientId: payload.authorId,
        code: "MODERATION_MANUAL_REVIEW",
        targetType: "post",
        targetId: payload.postId,
        title: "Post under review",
        message:
          "Your post was submitted for admin review and remains private until approved.",
      });
      return;
    }

    // Re-check post state right after inference so admin actions mid-flight are never overwritten.
    const currentPost = await this.database.post.findFirst({
      where: { id: payload.postId, deletedAt: null },
      select: { moderationState: true, moderationReason: true },
    });
    if (
      !currentPost ||
      !isQueuedOrUnavailablePending(
        currentPost.moderationState,
        currentPost.moderationReason,
      )
    ) {
      return;
    }

    await this.media.promotePostMediaToPublic(payload.mediaIds);
    const updated = await this.database.post.updateMany({
      where: {
        id: payload.postId,
        deletedAt: null,
        moderationState: UgcModerationState.PENDING,
      },
      data: {
        moderationState: UgcModerationState.APPROVED,
        isHidden: false,
        moderatedAt: new Date(),
        moderationReason: null,
      },
    });
    if (updated.count === 0) {
      // Admin rejected or removed the post right before promotion completed; roll back public visibility.
      await this.media.discardRejectedPostMedia(payload.mediaIds);
    }
  }

  private async processStoryEvent(event: OutboxEvent): Promise<void> {
    const payload = storyPayloadSchema.parse(event.payload);
    const story = await this.database.story.findFirst({
      where: { id: payload.storyId, deletedAt: null },
      select: {
        id: true,
        expiresAt: true,
        moderationState: true,
        moderationReason: true,
      },
    });
    if (!story) return;
    if (
      !isQueuedOrUnavailablePending(
        story.moderationState,
        story.moderationReason,
      )
    ) {
      return;
    }
    const nowBefore = new Date();
    if (story.expiresAt != null && story.expiresAt <= nowBefore) {
      await this.expirePendingStory(payload.storyId, payload.mediaId, nowBefore);
      return;
    }

    const images = await this.media.readPostMediaForModeration([payload.mediaId]);
    const image = images[0];
    if (!image) {
      throw new Error(`Story media asset ${payload.mediaId} missing`);
    }

    const verdict = await this.imageModeration.moderateImage({
      bytes: image.bytes,
      mimeType: image.mimeType,
      filename: image.filename,
      requestId: payload.requestId,
    });

    if (verdict.decision === "REJECTED") {
      const now = new Date();
      const reason = `image:rejected(score=${verdict.nsfwScore.toFixed(2)})`;
      await this.database.story.updateMany({
        where: { id: payload.storyId, deletedAt: null },
        data: {
          moderationState: UgcModerationState.REJECTED,
          isHidden: true,
          deletedAt: now,
          moderatedAt: now,
          moderationReason: reason,
        },
      });
      await this.media.discardRejectedPostMedia([payload.mediaId], {
        moderationState: UgcModerationState.REJECTED,
        moderationReason: reason,
      });
      await this.recordModerationNotification({
        sourceEventId: event.id,
        recipientId: payload.authorId,
        code: "MODERATION_REJECTED",
        targetType: "story",
        targetId: payload.storyId,
        title: "Story image not approved",
        message:
          "Your story image violated content guidelines and was not published.",
      });
      return;
    }

    const currentStory = await this.database.story.findFirst({
      where: { id: payload.storyId, deletedAt: null },
      select: {
        expiresAt: true,
        moderationState: true,
        moderationReason: true,
      },
    });
    if (
      !currentStory ||
      !isQueuedOrUnavailablePending(
        currentStory.moderationState,
        currentStory.moderationReason,
      )
    ) {
      return;
    }
    const nowAfter = new Date();
    if (currentStory.expiresAt != null && currentStory.expiresAt <= nowAfter) {
      await this.expirePendingStory(payload.storyId, payload.mediaId, nowAfter);
      return;
    }

    if (verdict.decision === "MANUAL_REVIEW") {
      await this.database.story.updateMany({
        where: {
          id: payload.storyId,
          deletedAt: null,
          moderationState: UgcModerationState.PENDING,
        },
        data: {
          moderationState: UgcModerationState.PENDING,
          isHidden: true,
          moderatedAt: nowAfter,
          moderationReason: `image:manual_review(score=${verdict.nsfwScore.toFixed(2)},conf=${verdict.confidence.toFixed(2)})`,
        },
      });
      await this.recordModerationNotification({
        sourceEventId: event.id,
        recipientId: payload.authorId,
        code: "MODERATION_MANUAL_REVIEW",
        targetType: "story",
        targetId: payload.storyId,
        title: "Story under review",
        message:
          "Your story was submitted for admin review and remains private until approved.",
      });
      return;
    }

    await this.media.promotePostMediaToPublic([payload.mediaId]);
    const updated = await this.database.story.updateMany({
      where: {
        id: payload.storyId,
        deletedAt: null,
        moderationState: UgcModerationState.PENDING,
      },
      data: {
        moderationState: UgcModerationState.APPROVED,
        isHidden: false,
        moderatedAt: nowAfter,
        moderationReason: null,
      },
    });
    if (updated.count === 0) {
      await this.media.discardRejectedPostMedia([payload.mediaId]);
    }
  }

  private async processMediaEvent(event: OutboxEvent): Promise<void> {
    const payload = mediaPayloadSchema.parse(event.payload);
    const asset = await this.database.mediaAsset.findFirst({
      where: { id: payload.mediaId, deletedAt: null },
      select: {
        id: true,
        ownerUserId: true,
        kind: true,
        createdAt: true,
        moderationState: true,
        moderationReason: true,
      },
    });
    if (!asset) return;
    if (
      !isQueuedOrUnavailablePending(
        asset.moderationState,
        asset.moderationReason,
      )
    ) {
      return;
    }

    const images = await this.media.readPostMediaForModeration([payload.mediaId]);
    const image = images[0];
    if (!image) {
      throw new Error(`Media asset ${payload.mediaId} missing`);
    }

    const verdict = await this.imageModeration.moderateImage({
      bytes: image.bytes,
      mimeType: image.mimeType,
      filename: image.filename,
      requestId: payload.requestId,
    });

    const kind = asset.kind ?? payload.kind;
    const isProfileOrCover =
      kind === MediaKind.PROFILE_PHOTO || kind === MediaKind.COVER_PHOTO;
    const photoLabel =
      kind === MediaKind.COVER_PHOTO ? "cover photo" : "profile photo";

    if (verdict.decision === "REJECTED") {
      await this.media.discardRejectedPostMedia([payload.mediaId], {
        moderationState: UgcModerationState.REJECTED,
        moderationReason: `image:rejected(score=${verdict.nsfwScore.toFixed(2)})`,
      });
      await this.recordModerationNotification({
        sourceEventId: event.id,
        recipientId: payload.ownerUserId,
        code: "MODERATION_REJECTED",
        targetType: kind === MediaKind.COVER_PHOTO ? "cover_photo" : "profile_photo",
        targetId: payload.mediaId,
        title: "Photo not approved",
        message: `Your new ${photoLabel} violated content guidelines and was not applied.`,
      });
      return;
    }

    const currentAsset = await this.database.mediaAsset.findFirst({
      where: { id: payload.mediaId, deletedAt: null },
      select: {
        id: true,
        ownerUserId: true,
        kind: true,
        checksumSha256: true,
        createdAt: true,
        moderationState: true,
        moderationReason: true,
      },
    });
    if (
      !currentAsset ||
      !isQueuedOrUnavailablePending(
        currentAsset.moderationState,
        currentAsset.moderationReason,
      )
    ) {
      return;
    }

    if (verdict.decision === "MANUAL_REVIEW") {
      await this.database.mediaAsset.updateMany({
        where: {
          id: payload.mediaId,
          deletedAt: null,
          moderationState: UgcModerationState.PENDING,
        },
        data: {
          visibility: MediaVisibility.PRIVATE,
          moderationState: UgcModerationState.PENDING,
          moderatedAt: new Date(),
          moderationReason: `image:manual_review(score=${verdict.nsfwScore.toFixed(2)},conf=${verdict.confidence.toFixed(2)})`,
        },
      });
      await this.recordModerationNotification({
        sourceEventId: event.id,
        recipientId: payload.ownerUserId,
        code: "MODERATION_MANUAL_REVIEW",
        targetType: kind === MediaKind.COVER_PHOTO ? "cover_photo" : "profile_photo",
        targetId: payload.mediaId,
        title: "Photo under review",
        message: `Your new ${photoLabel} was submitted for admin review and remains private until approved.`,
      });
      return;
    }

    await this.media.promotePostMediaToPublic([payload.mediaId]);

    if (isProfileOrCover) {
      await this.applyApprovedProfileOrCoverPhoto({
        mediaId: payload.mediaId,
        ownerUserId: currentAsset.ownerUserId ?? payload.ownerUserId,
        kind:
          kind === MediaKind.COVER_PHOTO
            ? MediaKind.COVER_PHOTO
            : MediaKind.PROFILE_PHOTO,
        assetCreatedAt: currentAsset.createdAt ?? new Date(0),
        checksumSha256: currentAsset.checksumSha256 ?? null,
      });
      await this.recordModerationNotification({
        sourceEventId: event.id,
        recipientId: payload.ownerUserId,
        code: "MODERATION_APPROVED",
        targetType: kind === MediaKind.COVER_PHOTO ? "cover_photo" : "profile_photo",
        targetId: payload.mediaId,
        title: "Photo updated",
        message: `Your new ${photoLabel} passed review and is now live.`,
      });
    }
  }

  private async expirePendingStory(
    storyId: string,
    mediaId: string,
    now: Date,
  ): Promise<void> {
    const reason = "story:expired_while_pending";
    await this.database.story.updateMany({
      where: {
        id: storyId,
        deletedAt: null,
        moderationState: UgcModerationState.PENDING,
      },
      data: {
        moderationState: UgcModerationState.REJECTED,
        isHidden: true,
        deletedAt: now,
        moderatedAt: now,
        moderationReason: reason,
      },
    });
    await this.media.discardRejectedPostMedia([mediaId], {
      moderationState: UgcModerationState.REJECTED,
      moderationReason: reason,
    });
  }

  private async applyApprovedProfileOrCoverPhoto(input: {
    mediaId: string;
    ownerUserId: string;
    kind: typeof MediaKind.PROFILE_PHOTO | typeof MediaKind.COVER_PHOTO;
    assetCreatedAt: Date;
    checksumSha256: string | null;
  }): Promise<void> {
    const userDelegate = (this.database as unknown as { user?: PrismaClient["user"] }).user;
    if (!userDelegate || typeof userDelegate.findFirst !== "function") {
      return;
    }
    const isProfilePhoto = input.kind === MediaKind.PROFILE_PHOTO;
    const owner = await userDelegate.findFirst({
      where: {
        id: input.ownerUserId,
        deletedAt: null,
        status: UserStatus.ACTIVE,
      },
      select: {
        id: true,
        profilePhoto: {
          select: { id: true, createdAt: true, checksumSha256: true },
        },
        coverPhoto: {
          select: { id: true, createdAt: true, checksumSha256: true },
        },
      },
    });
    if (!owner) return;

    const currentPhoto = isProfilePhoto ? owner.profilePhoto : owner.coverPhoto;
    // Never let an older queued upload overwrite a newer already-active photo.
    if (
      currentPhoto &&
      currentPhoto.id !== input.mediaId &&
      currentPhoto.createdAt > input.assetCreatedAt
    ) {
      return;
    }

    const sameChecksumAsCurrent =
      Boolean(currentPhoto?.checksumSha256) &&
      Boolean(input.checksumSha256) &&
      currentPhoto?.checksumSha256 === input.checksumSha256;
    const postKind = isProfilePhoto
      ? PostKind.PROFILE_PHOTO_UPDATE
      : PostKind.COVER_PHOTO_UPDATE;

    if (typeof this.database.$transaction === "function") {
      await this.database.$transaction(async (tx) => {
        await tx.user.update({
          where: { id: owner.id },
          data: isProfilePhoto
            ? { profilePhotoMediaId: input.mediaId }
            : { coverPhotoMediaId: input.mediaId },
        });
        if (currentPhoto?.id !== input.mediaId && !sameChecksumAsCurrent) {
          const existingPost =
            typeof tx.post?.findFirst === "function"
              ? await tx.post.findFirst({
                  where: {
                    authorId: owner.id,
                    kind: postKind,
                    deletedAt: null,
                    media: { some: { mediaAssetId: input.mediaId } },
                  },
                  select: { id: true },
                })
              : null;
          if (!existingPost) {
            const created = await tx.post.create({
              data: {
                authorId: owner.id,
                kind: postKind,
                body: null,
                media: {
                  create: [{ mediaAssetId: input.mediaId, sortOrder: 0 }],
                },
              },
              select: { id: true },
            });
            await tx.user.update({
              where: { id: owner.id },
              data: { postCount: { increment: 1 } },
            });
            await tx.outboxEvent.create({
              data: {
                eventType: "post.created",
                aggregateType: "post",
                aggregateId: created.id,
                payload: { postId: created.id, authorId: owner.id },
                status: OutboxStatus.PENDING,
              },
            });
          }
        }
      });
      return;
    }

    await userDelegate.update({
      where: { id: owner.id },
      data: isProfilePhoto
        ? { profilePhotoMediaId: input.mediaId }
        : { coverPhotoMediaId: input.mediaId },
    });
  }

  private async recordModerationNotification(input: {
    sourceEventId: string;
    recipientId: string;
    code: "MODERATION_REJECTED" | "MODERATION_MANUAL_REVIEW" | "MODERATION_APPROVED";
    targetType: "post" | "story" | "profile_photo" | "cover_photo";
    targetId: string;
    title: string;
    message: string;
  }): Promise<void> {
    const notificationDelegate = (
      this.database as unknown as { notification?: PrismaClient["notification"] }
    ).notification;
    if (
      !notificationDelegate ||
      typeof notificationDelegate.create !== "function"
    ) {
      return;
    }
    try {
      await notificationDelegate.create({
        data: {
          sourceEventId: input.sourceEventId,
          recipientId: input.recipientId,
          actorId: null,
          type: "SYSTEM",
          payload: {
            code: input.code,
            targetType: input.targetType,
            targetId: input.targetId,
            title: input.title,
            message: input.message,
          } satisfies Prisma.InputJsonObject,
        },
      });
    } catch {
      // Idempotent duplicate sourceEventId or optional notification delivery must never fail moderation.
    }
  }

  private async failOrRetry(event: OutboxEvent, error: unknown): Promise<void> {
    const exhaust = event.attempts >= MAX_ATTEMPTS;
    const pendingReason = exhaust
      ? "image:moderation_unavailable"
      : "image:moderation_retrying";

    if (event.eventType === STORY_IMAGE_MODERATION_EVENT) {
      const storyPayload = storyPayloadSchema.safeParse(event.payload);
      if (storyPayload.success) {
        await this.database.story.updateMany({
          where: {
            id: storyPayload.data.storyId,
            deletedAt: null,
            moderationState: UgcModerationState.PENDING,
          },
          data: {
            isHidden: true,
            moderationReason: pendingReason,
            moderatedAt: new Date(),
          },
        });
      }
    } else if (event.eventType === MEDIA_IMAGE_MODERATION_EVENT) {
      const mediaPayload = mediaPayloadSchema.safeParse(event.payload);
      if (mediaPayload.success) {
        await this.database.mediaAsset.updateMany({
          where: {
            id: mediaPayload.data.mediaId,
            deletedAt: null,
            moderationState: UgcModerationState.PENDING,
          },
          data: {
            visibility: MediaVisibility.PRIVATE,
            moderationReason: pendingReason,
            moderatedAt: new Date(),
          },
        });
      }
    } else {
      const payload = payloadSchema.safeParse(event.payload);
      if (payload.success) {
        await this.database.post.updateMany({
          where: {
            id: payload.data.postId,
            deletedAt: null,
            moderationState: UgcModerationState.PENDING,
          },
          data: {
            isHidden: true,
            moderationReason: pendingReason,
            moderatedAt: new Date(),
          },
        });
      }
    }

    const message =
      error instanceof ModerationUnavailableError || error instanceof Error
        ? error.message.slice(0, 900)
        : "Unknown moderation error";
    const delayMs = Math.min(10_000 * 2 ** Math.max(event.attempts - 1, 0), 120_000);
    await this.database.outboxEvent.update({
      where: { id: event.id },
      data: {
        status: exhaust ? OutboxStatus.FAILED : OutboxStatus.PENDING,
        availableAt: new Date(Date.now() + delayMs),
        lastError: message,
      },
    });
  }

  private async recoverStaleEvents(): Promise<void> {
    const staleBefore = new Date(Date.now() - OUTBOX_STALE_RECOVERY_MS);
    await this.database.outboxEvent.updateMany({
      where: {
        status: OutboxStatus.PROCESSING,
        eventType: {
          in: [
            ...INTERACTIVE_UGC_MODERATION_EVENTS,
            ...BACKGROUND_MEDIA_MODERATION_EVENTS,
          ],
        },
        updatedAt: { lt: staleBefore },
      },
      data: {
        status: OutboxStatus.PENDING,
        availableAt: new Date(),
      },
    });
  }

  private arm(delayMs: number): void {
    if (this.timer) clearTimeout(this.timer);
    if (!this.started) return;
    this.timer = setTimeout(() => {
      void this.tick().catch((error: unknown) => {
        console.warn(
          "Image moderation worker tick deferred",
          error instanceof Error ? error.message : error,
        );
      });
    }, delayMs);
    this.timer.unref();
  }
}

function isQueuedOrUnavailablePending(
  moderationState: UgcModerationState,
  moderationReason: string | null | undefined,
): boolean {
  return (
    moderationState === UgcModerationState.PENDING &&
    (moderationReason === null ||
      moderationReason === undefined ||
      moderationReason === "image:moderation_queued" ||
      moderationReason === "image:moderation_retrying" ||
      moderationReason === "image:moderation_unavailable")
  );
}

async function claimNextFreshMediaModerationEvent(
  database: PrismaClient,
): Promise<OutboxEvent | null> {
  if (typeof database.$queryRaw !== "function") return null;
  const rows = await database.$queryRaw<OutboxEvent[]>`
    UPDATE "outbox_events" AS o
    SET
      status = 'PROCESSING'::"OutboxStatus",
      attempts = o.attempts + 1,
      "updatedAt" = NOW()
    WHERE o.id = (
      SELECT e.id
      FROM "outbox_events" AS e
      WHERE e.status = 'PENDING'::"OutboxStatus"
        AND e."availableAt" <= NOW()
        AND e."eventType" = ${MEDIA_IMAGE_MODERATION_EVENT}
        AND e.attempts = 0
      ORDER BY e."createdAt" DESC
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    RETURNING
      o.id,
      o."eventType",
      o."aggregateType",
      o."aggregateId",
      o.payload,
      o.status,
      o.attempts,
      o."availableAt",
      o."processedAt",
      o."lastError",
      o."createdAt",
      o."updatedAt"
  `;
  return rows[0] ?? null;
}
