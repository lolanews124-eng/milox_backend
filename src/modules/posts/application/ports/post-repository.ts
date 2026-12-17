import type { Prisma, ReportStatus, PostKind } from "@prisma/client";

import type { PostViewRecord } from "../post-view.js";

export interface CreatePostData {
  authorId: string;
  body: string | null;
  mediaIds: string[];
  idempotencyKey?: string;
  requestHash?: string;
  /** Server-side keyword/image moderation — never accept from client. */
  moderationState?: "APPROVED" | "PENDING" | "REJECTED" | "REMOVED";
  moderationReason?: string | null;
  isHidden?: boolean;
  moderationOutbox?: {
    eventType: string;
    payload: Record<string, unknown>;
  };
}

export interface PostModerationStatusRecord {
  id: string;
  moderationState: "APPROVED" | "PENDING" | "REJECTED" | "REMOVED";
  isHidden: boolean;
  moderationReason: string | null;
  deletedAt: Date | null;
  post?: PostViewRecord | null;
}

export interface PostPageQuery {
  username: string;
  viewerId?: string;
  limit: number;
  before?: { id: string; createdAt: Date };
}

export interface SavedPageQuery {
  viewerId: string;
  limit: number;
  before?: { id: string; createdAt: Date };
}

export interface SavedPostRecord {
  post: PostViewRecord;
  savedAt: Date;
}

export interface HashtagRecord {
  tag: string;
  postCount: number;
  reelCount: number;
}

export interface HashtagPageQuery {
  tag: string;
  viewerId?: string;
  limit: number;
  before?: { id: string; createdAt: Date };
}

export interface CreatedPost {
  post: PostViewRecord;
  replayed: boolean;
}

export interface ReportRecord {
  id: string;
  status: ReportStatus;
  createdAt: Date;
}

export interface CreateProfileUpdatePostData {
  authorId: string;
  kind: Extract<PostKind, "PROFILE_PHOTO_UPDATE" | "COVER_PHOTO_UPDATE">;
  mediaAssetId: string;
}

export interface PostRepository {
  create(data: CreatePostData): Promise<CreatedPost>;
  findReplay?(
    data: Pick<CreatePostData, "authorId" | "idempotencyKey" | "requestHash">,
  ): Promise<CreatedPost | null>;
  getPostingSpamSnapshot(
    authorId: string,
    query: PostSpamSnapshotQuery,
  ): Promise<PostSpamSnapshot>;
  createProfileUpdatePost(data: CreateProfileUpdatePostData): Promise<void>;
  findVisible(postId: string, viewerId?: string): Promise<PostViewRecord | null>;
  findModerationStatus?(
    postId: string,
    authorId: string,
  ): Promise<PostModerationStatusRecord | null>;
  listByUsername(query: PostPageQuery): Promise<PostViewRecord[] | null>;
  listSaved(query: SavedPageQuery): Promise<SavedPostRecord[]>;
  listTrendingHashtags(limit: number): Promise<HashtagRecord[]>;
  searchHashtags(term: string, limit: number): Promise<HashtagRecord[]>;
  findHashtag(tag: string): Promise<HashtagRecord | null>;
  listByHashtag(query: HashtagPageQuery): Promise<PostViewRecord[]>;
  update(
    postId: string,
    authorId: string,
    body: string | null,
    moderation?: {
      moderationState: "APPROVED" | "PENDING" | "REJECTED" | "REMOVED";
      moderationReason: string | null;
      isHidden: boolean;
    },
  ): Promise<PostViewRecord | null>;
  softDelete(postId: string, authorId: string): Promise<boolean>;
  like(postId: string, userId: string): Promise<PostViewRecord | null>;
  unlike(postId: string, userId: string): Promise<PostViewRecord | null>;
  save(postId: string, userId: string): Promise<PostViewRecord | null>;
  unsave(postId: string, userId: string): Promise<PostViewRecord | null>;
  share(postId: string, userId: string): Promise<PostViewRecord | null>;
  recordView(
    postId: string,
    viewerId: string,
  ): Promise<{ viewCount: number } | null>;
  report(
    postId: string,
    reporterId: string,
    reasonCode: string,
    details?: string,
  ): Promise<ReportRecord | null>;
}

export class PostMediaOwnershipError extends Error {}
export class IdempotencyConflictError extends Error {}
export class PostActionConflictError extends Error {}
export class PostCooldownError extends Error {
  constructor(public readonly retryAfterSeconds: number) {
    super("cooldown");
  }
}
export class PostBurstLimitError extends Error {}
export class PostHourlyLimitError extends Error {}
export class PostDuplicateError extends Error {}

export interface PostSpamSnapshot {
  lastCreatedAt: Date | null;
  burstCount: number;
  hourlyCount: number;
  hasDuplicateBody: boolean;
}

export interface PostSpamSnapshotQuery {
  burstSince: Date;
  hourSince: Date;
  duplicateSince: Date;
  normalizedBody: string | null;
}
