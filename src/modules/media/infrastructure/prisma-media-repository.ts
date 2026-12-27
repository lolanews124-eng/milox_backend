import {
  MediaKind,
  MediaVisibility,
  OutboxStatus,
  UgcModerationState,
  type Prisma,
  type PrismaClient,
} from "@prisma/client";

import { uniqueConstraintFields } from "../../../shared/prisma-unique-constraint.js";
import type {
  CreateMediaData,
  MediaIdempotencyRecord,
  MediaRecord,
  MediaRepository,
} from "../application/ports/media-repository.js";

export class MediaIdempotencyRaceError extends Error {
  constructor() {
    super("Concurrent idempotent media upload race");
    this.name = "MediaIdempotencyRaceError";
  }
}

export class PrismaMediaRepository implements MediaRepository {
  constructor(private readonly database: PrismaClient) {}

  async create(data: CreateMediaData): Promise<MediaRecord> {
    const { moderationOutbox, idempotency, ...assetData } = data;
    if (!moderationOutbox && !idempotency) {
      return this.database.mediaAsset.create({
        data: assetData,
        select: mediaSelect,
      });
    }

    try {
      return await this.database.$transaction(async (transaction) => {
        const created = await transaction.mediaAsset.create({
          data: assetData,
          select: mediaSelect,
        });
        if (moderationOutbox) {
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
        }
        if (idempotency) {
          await transaction.idempotencyRecord.create({
            data: {
              userId: data.ownerUserId,
              scope: idempotency.scope,
              key: idempotency.key,
              requestHash: idempotency.requestHash,
              resourceType: "media",
              resourceId: created.id,
              expiresAt: idempotency.expiresAt,
            },
          });
        }
        return created;
      });
    } catch (error: unknown) {
      if (idempotency && uniqueConstraintFields(error)) {
        throw new MediaIdempotencyRaceError();
      }
      throw error;
    }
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

  async findIdempotencyRecord(
    userId: string,
    scope: string,
    key: string,
  ): Promise<MediaIdempotencyRecord | null> {
    const row = await this.database.idempotencyRecord.findUnique({
      where: { userId_scope_key: { userId, scope, key } },
      select: { requestHash: true, resourceId: true },
    });
    return row ?? null;
  }

  findActivePendingProfileMediaByChecksum(
    ownerUserId: string,
    kind: MediaKind,
    checksumSha256: string,
    since: Date,
  ): Promise<MediaRecord | null> {
    return this.database.mediaAsset.findFirst({
      where: {
        ownerUserId,
        kind,
        checksumSha256,
        deletedAt: null,
        moderationState: UgcModerationState.PENDING,
        moderationReason: {
          in: [
            "image:moderation_queued",
            "image:moderation_retrying",
            "image:moderation_unavailable",
          ],
        },
        createdAt: { gte: since },
      },
      orderBy: { createdAt: "desc" },
      select: mediaSelect,
    });
  }

  async resetPendingModeration(
    mediaId: string,
    ownerUserId: string,
    eventType: string,
    payload: Record<string, unknown>,
  ): Promise<MediaRecord | null> {
    return this.database.$transaction(async (transaction) => {
      const existing = await transaction.mediaAsset.findFirst({
        where: {
          id: mediaId,
          ownerUserId,
          deletedAt: null,
          moderationState: UgcModerationState.PENDING,
        },
        select: mediaSelect,
      });
      if (!existing) return null;

      const now = new Date();
      const updated = await transaction.mediaAsset.update({
        where: { id: existing.id },
        data: {
          visibility: MediaVisibility.PRIVATE,
          moderationReason: "image:moderation_queued",
          moderatedAt: now,
        },
        select: mediaSelect,
      });

      const activeEvent = await transaction.outboxEvent.findFirst({
        where: {
          eventType,
          aggregateType: "media",
          aggregateId: existing.id,
          status: { in: [OutboxStatus.PENDING, OutboxStatus.PROCESSING] },
        },
        orderBy: { createdAt: "desc" },
        select: { id: true, status: true },
      });

      if (activeEvent) {
        if (activeEvent.status === OutboxStatus.PENDING) {
          await transaction.outboxEvent.update({
            where: { id: activeEvent.id },
            data: { availableAt: now },
          });
        }
      } else {
        await transaction.outboxEvent.create({
          data: {
            eventType,
            aggregateType: "media",
            aggregateId: existing.id,
            payload: {
              ...payload,
              mediaId: existing.id,
            } satisfies Prisma.InputJsonObject,
            status: OutboxStatus.PENDING,
            availableAt: now,
          },
        });
      }

      return updated;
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
