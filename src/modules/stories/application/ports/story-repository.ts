import type { UgcModerationState } from "@prisma/client";

import type { PostAuthorViewRecord } from "../../../posts/application/post-view.js";

export interface StoryMediaRecord {
  id: string;
  kind: string;
  deletedAt: Date | null;
}

export interface StoryRecord {
  id: string;
  authorId: string;
  mediaAssetId: string;
  caption: string | null;
  expiresAt: Date;
  createdAt: Date;
  author: PostAuthorViewRecord;
  views: Array<{ viewerId: string }>;
  _count: { views: number };
}

export interface StoryModerationStatusRecord {
  id: string;
  moderationState: UgcModerationState;
  isHidden: boolean;
  moderationReason: string | null;
  deletedAt: Date | null;
  story?: StoryRecord | null;
}

export interface StoryRepository {
  findOwnedMedia(
    mediaId: string,
    ownerUserId: string,
  ): Promise<StoryMediaRecord | null>;
  countActiveByAuthor(authorId: string): Promise<number>;
  create(data: {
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
  }): Promise<StoryRecord>;
  listActive(viewerId: string): Promise<StoryRecord[]>;
  findActiveById(
    storyId: string,
    viewerId: string,
  ): Promise<StoryRecord | null>;
  findModerationStatus?(
    storyId: string,
    authorId: string,
  ): Promise<StoryModerationStatusRecord | null>;
  upsertView(storyId: string, viewerId: string): Promise<void>;
  softDelete(storyId: string, authorId: string): Promise<boolean>;
}
