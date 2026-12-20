import {
  MediaKind,
  OutboxStatus,
  UgcModerationState,
  type Prisma,
  type PrismaClient,
} from "@prisma/client";

import {
  publicAuthorSelect,
  visibleAuthorWhere,
} from "../../posts/infrastructure/post-query-policy.js";
import type {
  StoryMediaRecord,
  StoryModerationStatusRecord,
  StoryRecord,
  StoryRepository,
} from "../application/ports/story-repository.js";

const MAX_ACTIVE_STORIES = 200;

export class PrismaStoryRepository implements StoryRepository {
  constructor(private readonly database: PrismaClient) {}

  async findOwnedMedia(
    mediaId: string,
    ownerUserId: string,
  ): Promise<StoryMediaRecord | null> {
    return this.database.mediaAsset.findFirst({
      where: {
        id: mediaId,
        ownerUserId,
        deletedAt: null,
        kind: { in: [MediaKind.STORY_IMAGE, MediaKind.POST_IMAGE] },
        postMedia: { none: {} },
        stories: { none: {} },
        usedAsProfilePhoto: null,
        usedAsCoverPhoto: null,
      },
      select: { id: true, kind: true, deletedAt: true },
    });
  }

  async countActiveByAuthor(authorId: string): Promise<number> {
    return this.database.story.count({
      where: {
        authorId,
        deletedAt: null,
        expiresAt: { gt: new Date() },
      },
    });
  }

  async create(data: {
    authorId: string;
    mediaAssetId: string;
    caption: string | null;
    expiresAt: Date;
    isHidden?: boolean;
    moderationState?: UgcModerationState;
    moderationReason?: string | null;
    moderationOutbox?: {
      eventType: string;
      payload: Record<string, unknown>;
    };
  }): Promise<StoryRecord> {
    return this.database.$transaction(async (transaction) => {
      const created = await transaction.story.create({
        data: {
          authorId: data.authorId,
          mediaAssetId: data.mediaAssetId,
          caption: data.caption,
          expiresAt: data.expiresAt,
          isHidden: data.isHidden === true,
          moderationState: data.moderationState ?? UgcModerationState.APPROVED,
          moderationReason: data.moderationReason ?? null,
          moderatedAt:
            data.moderationState &&
            data.moderationState !== UgcModerationState.APPROVED
              ? new Date()
              : null,
        },
        select: this.storySelect(data.authorId),
      });

      if (data.moderationOutbox) {
        await transaction.outboxEvent.create({
          data: {
            eventType: data.moderationOutbox.eventType,
            aggregateType: "story",
            aggregateId: created.id,
            payload: {
              ...data.moderationOutbox.payload,
              storyId: created.id,
            } satisfies Prisma.InputJsonObject,
            status: OutboxStatus.PENDING,
          },
        });
      }

      return created;
    });
  }

  async listActive(viewerId: string): Promise<StoryRecord[]> {
    return this.database.story.findMany({
      where: {
        deletedAt: null,
        isHidden: false,
        moderationState: UgcModerationState.APPROVED,
        expiresAt: { gt: new Date() },
        author: { is: visibleAuthorWhere(viewerId) },
      },
      orderBy: { createdAt: "desc" },
      take: MAX_ACTIVE_STORIES,
      select: this.storySelect(viewerId),
    });
  }

  async findActiveById(
    storyId: string,
    viewerId: string,
  ): Promise<StoryRecord | null> {
    return this.database.story.findFirst({
      where: {
        id: storyId,
        deletedAt: null,
        isHidden: false,
        moderationState: UgcModerationState.APPROVED,
        expiresAt: { gt: new Date() },
        author: { is: visibleAuthorWhere(viewerId) },
      },
      select: this.storySelect(viewerId),
    });
  }

  async findModerationStatus(
    storyId: string,
    authorId: string,
  ): Promise<StoryModerationStatusRecord | null> {
    const row = await this.database.story.findFirst({
      where: { id: storyId, authorId },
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
      row.moderationState === UgcModerationState.APPROVED &&
      !row.isHidden &&
      row.deletedAt === null
    ) {
      const story = await this.database.story.findUnique({
        where: { id: storyId },
        select: this.storySelect(authorId),
      });
      return { ...row, story };
    }
    return row;
  }

  async upsertView(storyId: string, viewerId: string): Promise<void> {
    await this.database.storyView.upsert({
      where: { storyId_viewerId: { storyId, viewerId } },
      create: { storyId, viewerId },
      update: {},
    });
  }

  async softDelete(storyId: string, authorId: string): Promise<boolean> {
    const result = await this.database.story.updateMany({
      where: { id: storyId, authorId, deletedAt: null },
      data: { deletedAt: new Date() },
    });
    return result.count > 0;
  }

  private storySelect(viewerId: string) {
    return {
      id: true,
      authorId: true,
      mediaAssetId: true,
      caption: true,
      expiresAt: true,
      createdAt: true,
      author: { select: publicAuthorSelect() },
      views: {
        where: { viewerId },
        select: { viewerId: true },
        take: 1,
      },
      _count: { select: { views: true } },
    } as const;
  }
}
