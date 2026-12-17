import { MediaKind, type PrismaClient } from "@prisma/client";

import type {
  CreateMediaData,
  MediaRecord,
  MediaRepository,
} from "../application/ports/media-repository.js";

export class PrismaMediaRepository implements MediaRepository {
  constructor(private readonly database: PrismaClient) {}

  create(data: CreateMediaData): Promise<MediaRecord> {
    return this.database.mediaAsset.create({
      data,
      select: mediaSelect,
    });
  }

  findPublicById(mediaId: string): Promise<MediaRecord | null> {
    return this.database.mediaAsset.findFirst({
      where: {
        id: mediaId,
        visibility: "PUBLIC",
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

  findByIds(mediaIds: string[]): Promise<MediaRecord[]> {
    return this.database.mediaAsset.findMany({
      where: { id: { in: mediaIds }, deletedAt: null },
      select: mediaSelect,
    });
  }

  async markPublic(mediaId: string, storageKey: string): Promise<void> {
    await this.database.mediaAsset.update({
      where: { id: mediaId },
      data: { visibility: "PUBLIC", storageKey },
    });
  }

  async markPrivateDeleted(
    mediaIds: string[],
    deletedAt: Date,
  ): Promise<void> {
    if (mediaIds.length === 0) return;
    await this.database.mediaAsset.updateMany({
      where: { id: { in: mediaIds } },
      data: { visibility: "PRIVATE", deletedAt },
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
  createdAt: true,
} as const;
