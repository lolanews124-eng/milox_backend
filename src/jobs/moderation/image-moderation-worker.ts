import {
  MediaVisibility,
  OutboxStatus,
  UgcModerationState,
  type OutboxEvent,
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
            // Prioritize posts and stories over older media-only backfill events.
            event =
              (await claimNextOutboxEvent(
                this.database,
                INTERACTIVE_UGC_MODERATION_EVENTS,
              )) ??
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
      post.moderationState !== UgcModerationState.PENDING &&
      post.moderationReason !== "image:moderation_queued" &&
      post.moderationReason !== "image:moderation_unavailable"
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
        where: { id: payload.postId, deletedAt: null },
        data: {
          moderationState: UgcModerationState.PENDING,
          isHidden: true,
          moderatedAt: new Date(),
          moderationReason: combinedReason || "image:manual_review",
        },
      });
      return;
    }

    await this.media.promotePostMediaToPublic(payload.mediaIds);
    await this.database.post.updateMany({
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
  }

  private async processStoryEvent(event: OutboxEvent): Promise<void> {
    const payload = storyPayloadSchema.parse(event.payload);
    const story = await this.database.story.findFirst({
      where: { id: payload.storyId, deletedAt: null },
      select: {
        id: true,
        moderationState: true,
        moderationReason: true,
      },
    });
    if (!story) return;
    if (
      story.moderationState !== UgcModerationState.PENDING &&
      story.moderationReason !== "image:moderation_queued" &&
      story.moderationReason !== "image:moderation_unavailable"
    ) {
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
      return;
    }

    if (verdict.decision === "MANUAL_REVIEW") {
      await this.database.story.updateMany({
        where: { id: payload.storyId, deletedAt: null },
        data: {
          moderationState: UgcModerationState.PENDING,
          isHidden: true,
          moderatedAt: new Date(),
          moderationReason: `image:manual_review(score=${verdict.nsfwScore.toFixed(2)},conf=${verdict.confidence.toFixed(2)})`,
        },
      });
      return;
    }

    await this.media.promotePostMediaToPublic([payload.mediaId]);
    await this.database.story.updateMany({
      where: {
        id: payload.storyId,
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
  }

  private async processMediaEvent(event: OutboxEvent): Promise<void> {
    const payload = mediaPayloadSchema.parse(event.payload);
    const asset = await this.database.mediaAsset.findFirst({
      where: { id: payload.mediaId, deletedAt: null },
      select: {
        id: true,
        moderationState: true,
        moderationReason: true,
      },
    });
    if (!asset) return;
    if (
      asset.moderationState !== UgcModerationState.PENDING &&
      asset.moderationReason !== "image:moderation_queued" &&
      asset.moderationReason !== "image:moderation_unavailable"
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

    if (verdict.decision === "REJECTED") {
      await this.media.discardRejectedPostMedia([payload.mediaId], {
        moderationState: UgcModerationState.REJECTED,
        moderationReason: `image:rejected(score=${verdict.nsfwScore.toFixed(2)})`,
      });
      return;
    }

    if (verdict.decision === "MANUAL_REVIEW") {
      await this.database.mediaAsset.updateMany({
        where: { id: payload.mediaId, deletedAt: null },
        data: {
          visibility: MediaVisibility.PRIVATE,
          moderationState: UgcModerationState.PENDING,
          moderatedAt: new Date(),
          moderationReason: `image:manual_review(score=${verdict.nsfwScore.toFixed(2)},conf=${verdict.confidence.toFixed(2)})`,
        },
      });
      return;
    }

    await this.media.promotePostMediaToPublic([payload.mediaId]);
  }

  private async failOrRetry(event: OutboxEvent, error: unknown): Promise<void> {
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
            moderationReason: "image:moderation_unavailable",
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
            moderationReason: "image:moderation_unavailable",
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
            moderationReason: "image:moderation_unavailable",
            moderatedAt: new Date(),
          },
        });
      }
    }

    const message =
      error instanceof ModerationUnavailableError || error instanceof Error
        ? error.message.slice(0, 900)
        : "Unknown moderation error";
    const exhaust = event.attempts >= MAX_ATTEMPTS;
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
