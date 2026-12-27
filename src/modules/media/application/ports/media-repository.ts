import type {
  MediaKind,
  MediaVisibility,
  UgcModerationState,
} from "@prisma/client";

export interface CreateMediaData {
  id: string;
  ownerUserId: string;
  kind: MediaKind;
  visibility: MediaVisibility;
  storageKey: string;
  mimeType: string;
  byteSize: number;
  width: number | null;
  height: number | null;
  checksumSha256: string;
  moderationState?: UgcModerationState;
  moderationReason?: string | null;
  moderatedAt?: Date | null;
  moderationOutbox?: {
    eventType: string;
    payload: Record<string, unknown>;
  };
  idempotency?: {
    scope: string;
    key: string;
    requestHash: string;
    expiresAt: Date;
  };
}

export interface MediaIdempotencyRecord {
  requestHash: string;
  resourceId: string | null;
}

export interface MediaRecord {
  id: string;
  ownerUserId: string | null;
  kind: MediaKind;
  visibility: MediaVisibility;
  storageKey: string;
  mimeType: string;
  byteSize: number;
  width: number | null;
  height: number | null;
  checksumSha256: string | null;
  moderationState?: UgcModerationState;
  moderationReason?: string | null;
  deletedAt?: Date | null;
  createdAt: Date;
}

export interface MediaRepository {
  create(data: CreateMediaData): Promise<MediaRecord>;
  findPublicById(mediaId: string): Promise<MediaRecord | null>;
  findOwnedById(mediaId: string, ownerUserId: string): Promise<MediaRecord | null>;
  findModerationStatus?(
    mediaId: string,
    ownerUserId: string,
  ): Promise<MediaRecord | null>;
  findIdempotencyRecord?(
    userId: string,
    scope: string,
    key: string,
  ): Promise<MediaIdempotencyRecord | null>;
  findActivePendingProfileMediaByChecksum?(
    ownerUserId: string,
    kind: MediaKind,
    checksumSha256: string,
    since: Date,
  ): Promise<MediaRecord | null>;
  resetPendingModeration?(
    mediaId: string,
    ownerUserId: string,
    eventType: string,
    payload: Record<string, unknown>,
  ): Promise<MediaRecord | null>;
  findOwnedUnattachedPostImages?(
    mediaIds: string[],
    ownerUserId: string,
  ): Promise<MediaRecord[]>;
  findOwnedUnattachedStoryImages?(
    mediaIds: string[],
    ownerUserId: string,
  ): Promise<MediaRecord[]>;
  findByIds?(mediaIds: string[]): Promise<MediaRecord[]>;
  markPublic?(mediaId: string, storageKey: string): Promise<void>;
  markPrivateDeleted?(
    mediaIds: string[],
    deletedAt: Date,
    moderation?: {
      moderationState?: UgcModerationState;
      moderationReason?: string | null;
    },
  ): Promise<void>;
  hardDelete(mediaId: string): Promise<void>;
}
