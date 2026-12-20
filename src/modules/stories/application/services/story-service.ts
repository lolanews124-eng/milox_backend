import type { AppConfig } from "../../../../config/env.js";
import { prisma } from "../../../../infrastructure/prisma/client.js";
import type { MediaService } from "../../../media/application/services/media-service.js";
import {
  FailClosedImageModerationClient,
  STORY_IMAGE_MODERATION_EVENT,
  type ImageModerationClient,
} from "../../../moderation/application/image-moderation.js";
import { assertCanCreateContent } from "../../../moderation/application/profile-health.js";
import { moderateCaption } from "../../../moderation/application/ugc-moderation.js";
import { UGC_LENGTH_LIMITS } from "../../../moderation/application/ugc-text-normalize.js";
import { AppError } from "../../../../shared/errors/app-error.js";
import { presentPublicAuthor } from "../../../posts/application/post-view.js";
import type {
  StoryRecord,
  StoryRepository,
} from "../ports/story-repository.js";

const STORY_TTL_HOURS = 24;
const MAX_ACTIVE_PER_USER = 20;

export interface CreateStoryResult {
  item: object;
  moderationStatus?: "APPROVED" | "PENDING";
  moderationQueued?: boolean;
  warning?: string;
}

export interface StoryServiceDependencies {
  media?: MediaService;
  imageModeration?: ImageModerationClient;
  moderationMode?: "async" | "sync";
  onModerationQueued?: () => void;
}

export class StoryService {
  private readonly media: MediaService | undefined;
  private readonly imageModeration: ImageModerationClient | undefined;
  private readonly moderationMode: "async" | "sync";
  private readonly onModerationQueued: (() => void) | undefined;
  private syncModerationChain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly repository: StoryRepository,
    private readonly config: AppConfig,
    dependencies: StoryServiceDependencies = {},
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
    input: { mediaId: string; caption?: string | undefined },
    requestId?: string,
  ): Promise<CreateStoryResult> {
    await assertCanCreateContent(prisma, authorId);
    const media = await this.repository.findOwnedMedia(
      input.mediaId,
      authorId,
    );
    if (!media || media.deletedAt) {
      throw new AppError("MEDIA_NOT_FOUND", "Media not found", 404);
    }
    if (media.kind !== "STORY_IMAGE" && media.kind !== "POST_IMAGE") {
      throw new AppError(
        "VALIDATION_ERROR",
        "Only story or post images can be attached to a story",
        422,
      );
    }
    const active = await this.repository.countActiveByAuthor(authorId);
    if (active >= MAX_ACTIVE_PER_USER) {
      if (this.media) {
        await this.media.discardStoryUpload(input.mediaId, authorId);
      }
      throw new AppError(
        "LIMIT_REACHED",
        "You have reached the maximum number of active stories",
        429,
      );
    }
    const caption = input.caption?.trim() || null;
    if (caption) {
      try {
        moderateCaption(caption, UGC_LENGTH_LIMITS.storyCaption);
      } catch (error) {
        if (this.media) {
          await this.media.discardStoryUpload(input.mediaId, authorId);
        }
        throw error;
      }
    }

    let finalState: "APPROVED" | "PENDING" = "APPROVED";
    let finalIsHidden = false;
    let moderationReason: string | null = null;
    let queueImageModeration = false;

    if (this.media || this.imageModeration) {
      if (!this.media) {
        throw new AppError(
          "MODERATION_UNAVAILABLE",
          "Moderation is temporarily unavailable. Please retry.",
          503,
        );
      }
      const image = await this.media.readOwnedStoryImageForModeration(
        input.mediaId,
        authorId,
      );
      const moderator =
        this.imageModeration ?? new FailClosedImageModerationClient();

      if (this.moderationMode === "async") {
        if (moderator instanceof FailClosedImageModerationClient) {
          await this.media.discardStoryUpload(input.mediaId, authorId);
          throw new AppError(
            "MODERATION_UNAVAILABLE",
            "Moderation is temporarily unavailable. Please retry.",
            503,
          );
        }
        queueImageModeration = true;
        finalState = "PENDING";
        finalIsHidden = true;
        moderationReason = "image:moderation_queued";
      } else {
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
          await this.media.discardStoryUpload(input.mediaId, authorId);
          throw new AppError(
            "MODERATION_UNAVAILABLE",
            "Moderation is temporarily unavailable. Please retry.",
            503,
          );
        }

        if (verdict.decision === "REJECTED") {
          await this.media.discardStoryUpload(input.mediaId, authorId);
          throw new AppError(
            "CONTENT_REJECTED",
            "Image rejected because it violates content guidelines.",
            422,
            [
              {
                field: "mediaId",
                issue: `Image violated content guidelines (score=${verdict.nsfwScore.toFixed(2)})`,
              },
            ],
          );
        }

        if (verdict.decision === "MANUAL_REVIEW") {
          finalState = "PENDING";
          finalIsHidden = true;
          moderationReason = `image:manual_review(score=${verdict.nsfwScore.toFixed(2)},conf=${verdict.confidence.toFixed(2)})`;
        }
      }
    }

    const story = await this.repository.create({
      authorId,
      mediaAssetId: input.mediaId,
      caption,
      expiresAt: new Date(Date.now() + STORY_TTL_HOURS * 3600 * 1000),
      isHidden: finalIsHidden,
      moderationState: finalState,
      moderationReason,
      ...(queueImageModeration
        ? {
            moderationOutbox: {
              eventType: STORY_IMAGE_MODERATION_EVENT,
              payload: {
                authorId,
                mediaId: input.mediaId,
                ...(requestId ? { requestId } : {}),
              },
            },
          }
        : {}),
    });

    if (queueImageModeration) {
      this.onModerationQueued?.();
    } else if (finalState === "APPROVED" && this.media) {
      await this.media.promotePostMediaToPublic([input.mediaId]);
    }

    const warning = queueImageModeration
      ? "Checking images..."
      : finalState === "PENDING"
        ? "Story submitted for admin review."
        : undefined;

    return {
      item: this.present(story, authorId),
      moderationStatus: finalState,
      ...(queueImageModeration ? { moderationQueued: true } : {}),
      ...(warning ? { warning } : {}),
    };
  }

  async getModerationStatus(
    storyId: string,
    authorId: string,
  ): Promise<{
    status: "APPROVED" | "QUEUED" | "MANUAL_REVIEW" | "REJECTED" | "UNAVAILABLE";
    item?: object;
    reason?: string;
  }> {
    if (!this.repository.findModerationStatus) {
      throw new AppError("STORY_NOT_FOUND", "Story not found", 404);
    }
    const row = await this.repository.findModerationStatus(storyId, authorId);
    if (!row) {
      throw new AppError("STORY_NOT_FOUND", "Story not found", 404);
    }
    if (
      row.moderationState === "APPROVED" &&
      !row.isHidden &&
      !row.deletedAt
    ) {
      return {
        status: "APPROVED",
        ...(row.story ? { item: this.present(row.story, authorId) } : {}),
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
      reason: "Story submitted for admin review.",
    };
  }

  private runSerializedSync<T>(task: () => Promise<T>): Promise<T> {
    const next = this.syncModerationChain.then(task, task);
    this.syncModerationChain = next.catch(() => undefined);
    return next;
  }

  async getById(storyId: string, viewerId: string): Promise<object> {
    const story = await this.repository.findActiveById(storyId, viewerId);
    if (!story) {
      throw new AppError("STORY_NOT_FOUND", "Story not found", 404);
    }
    return {
      author: presentPublicAuthor(story.author, this.config),
      isSelf: story.authorId === viewerId,
      story: this.present(story, viewerId),
    };
  }

  async feed(viewerId: string): Promise<{ items: object[] }> {
    const stories = await this.repository.listActive(viewerId);

    const groups = new Map<
      string,
      { author: object; isSelf: boolean; stories: object[]; allViewed: boolean }
    >();
    for (const story of stories) {
      let group = groups.get(story.authorId);
      if (!group) {
        group = {
          author: presentPublicAuthor(story.author, this.config),
          isSelf: story.authorId === viewerId,
          stories: [],
          allViewed: true,
        };
        groups.set(story.authorId, group);
      }
      const viewed = story.views.length > 0 || story.authorId === viewerId;
      if (!viewed) group.allViewed = false;
      group.stories.push(this.present(story, viewerId));
    }

    for (const group of groups.values()) {
      group.stories.sort(
        (a, b) =>
          new Date((b as { createdAt: string }).createdAt).getTime() -
          new Date((a as { createdAt: string }).createdAt).getTime(),
      );
    }

    const items = [...groups.values()].sort((a, b) => {
      if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1;
      if (a.allViewed !== b.allViewed) return a.allViewed ? 1 : -1;
      const aLatest = (a.stories[0] as { createdAt?: string } | undefined)
        ?.createdAt;
      const bLatest = (b.stories[0] as { createdAt?: string } | undefined)
        ?.createdAt;
      return (bLatest ?? "").localeCompare(aLatest ?? "");
    });
    return { items };
  }

  async markViewed(storyId: string, viewerId: string): Promise<void> {
    const story = await this.repository.findActiveById(storyId, viewerId);
    if (!story) {
      throw new AppError("STORY_NOT_FOUND", "Story not found", 404);
    }
    if (story.authorId !== viewerId) {
      await this.repository.upsertView(storyId, viewerId);
    }
  }

  async remove(storyId: string, userId: string): Promise<void> {
    const deleted = await this.repository.softDelete(storyId, userId);
    if (!deleted) {
      throw new AppError("STORY_NOT_FOUND", "Story not found", 404);
    }
  }

  private present(story: StoryRecord, viewerId: string): object {
    const isOwn = story.authorId === viewerId;
    return {
      id: story.id,
      caption: story.caption,
      mediaUrl: `${this.config.API_PUBLIC_URL.replace(/\/$/, "")}/api/v1/media/${story.mediaAssetId}`,
      viewed: story.views.length > 0 || isOwn,
      expiresAt: story.expiresAt.toISOString(),
      createdAt: story.createdAt.toISOString(),
      ...(isOwn ? { viewCount: story._count.views } : {}),
    };
  }
}
