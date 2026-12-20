import {
  MediaKind,
  OutboxStatus,
  UgcModerationState,
  type Prisma,
  type PrismaClient,
} from "@prisma/client";

import type {
  CreateMediaData,
  MediaRecord,
  MediaRepository,
} from "../application/ports/media-repository.js";

export class PrismaMediaRepository implements MediaRepository {
  constructor(private readonly database: PrismaClient) {}

  async create(data: CreateMediaData): Promise<MediaRecord> {
    const { moderationOutbox, ...assetData } = data;
    if (!moderationOutbox) {
      return this.database.mediaAsset.create({
        data: assetData,
        select: mediaSelect,
      });
    }

    return this.database.$transaction(async (transaction) => {
      const created = await transaction.mediaAsset.create({
        data: assetData,
        select: mediaSelect,
      });
      await transaction.outboxEvent.create({
        data: {
          eventType: moderationOutbox.eventType,
          aggregateType: "media",
          aggregateId: created.id,
          payload: {
            ...moderationOutbox.payload,
            mediaId: created.id,
          } satisfies Prisma.InputJsonObject,
          status: OutboxStatus.PENDING,
        },
      });
      return created;
    });
  }

  findPublicById(mediaId: string): Promise<MediaRecord | null> {
    return this.database.mediaAsset.findFirst({
      where: {
        id: mediaId,
        visibility: "PUBLIC",
        moderationState: UgcModerationState.APPROVED,
        deletedAt: null,
      },
      select: mediaSelect,
    });
  }

  findOwnedById(
    mediaId: string,
    ownerUserId: string,
  ): Promise<MediaRecord | null> {
    return this.database.mediaAsset.findFirst({
      where: { id: mediaId, ownerUserId, deletedAt: null },
      select: mediaSelect,
    });
  }

  findModerationStatus(
    mediaId: string,
    ownerUserId: string,
  ): Promise<MediaRecord | null> {
    return this.database.mediaAsset.findFirst({
      where: { id: mediaId, ownerUserId },
      select: mediaSelect,
    });
  }

  findOwnedUnattachedPostImages(
    mediaIds: string[],
    ownerUserId: string,
  ): Promise<MediaRecord[]> {
    return this.database.mediaAsset.findMany({
      where: {
        id: { in: mediaIds },
        ownerUserId,
        kind: MediaKind.POST_IMAGE,
        deletedAt: null,
        postMedia: { none: {} },
      },
      select: mediaSelect,
    });
  }

  findOwnedUnattachedStoryImages(
    mediaIds: string[],
    ownerUserId: string,
  ): Promise<MediaRecord[]> {
    return this.database.mediaAsset.findMany({
      where: {
        id: { in: mediaIds },
        ownerUserId,
        kind: { in: [MediaKind.STORY_IMAGE, MediaKind.POST_IMAGE] },
        deletedAt: null,
        postMedia: { none: {} },
        stories: { none: {} },
        usedAsProfilePhoto: null,
        usedAsCoverPhoto: null,
      },
      select: mediaSelect,
    });
  }

  findByIds(mediaIds: string[]): Promise<MediaRecord[]> {
    return this.database.mediaAsset.findMany({
      where: { id: { in: mediaIds }, deletedAt: null },
      select: mediaSelect,
    });
  }

  async markPublic(mediaId: string, storageKey: string): Promise<void> {
    await this.database.mediaAsset.update({
      where: { id: mediaId },
      data: {
        visibility: "PUBLIC",
        storageKey,
        moderationState: UgcModerationState.APPROVED,
        moderationReason: null,
        moderatedAt: new Date(),
      },
    });
  }

  async markPrivateDeleted(
    mediaIds: string[],
    deletedAt: Date,
    moderation?: {
      moderationState?: UgcModerationState;
      moderationReason?: string | null;
    },
  ): Promise<void> {
    if (mediaIds.length === 0) return;
    await this.database.mediaAsset.updateMany({
      where: { id: { in: mediaIds } },
      data: {
        visibility: "PRIVATE",
        deletedAt,
        ...(moderation?.moderationState
          ? {
              moderationState: moderation.moderationState,
              moderatedAt: deletedAt,
            }
          : {}),
        ...(moderation?.moderationReason !== undefined
          ? { moderationReason: moderation.moderationReason }
          : {}),
      },
    });
  }

  async hardDelete(mediaId: string): Promise<void> {
    await this.database.mediaAsset.delete({ where: { id: mediaId } });
  }
}

const mediaSelect = {
  id: true,
  ownerUserId: true,
  kind: true,
  visibility: true,
  storageKey: true,
  mimeType: true,
  byteSize: true,
  width: true,
  height: true,
  checksumSha256: true,
  moderationState: true,
  moderationReason: true,
  deletedAt: true,
  createdAt: true,
} as const;
