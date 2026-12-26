import type { AgeRange, Gender, RelationshipGoal } from "@prisma/client";

import type { PostAuthorViewRecord } from "../../../posts/application/post-view.js";
import type { PostViewRecord } from "../../../posts/application/post-view.js";
import type { FeedCursor } from "../services/feed-cursor.js";

export type FeedPostRecord = PostViewRecord;

export type DiscoverSort =
  | "relevant"
  | "recently_active"
  | "newest"
  | "name_asc"
  | "name_desc";

export type DiscoverOnlineStatus = "online" | "recently_active";
export type DiscoverProfileType = "with_photo" | "premium";

export interface FeedQuery {
  viewerId?: string;
  limit: number;
  cursor?: FeedCursor;
}

export interface DiscoverPeopleQuery extends FeedQuery {
  viewerId: string;
  ageRanges?: AgeRange[];
  genders?: Gender[];
  countries?: string[];
  relationshipGoals?: RelationshipGoal[];
  interestSlugs?: string[];
  sort?: DiscoverSort;
  onlineStatus?: DiscoverOnlineStatus;
  onlineUserIds?: string[];
  profileType?: DiscoverProfileType;
  verifiedOnly?: boolean;
}

export interface RankedFeedPost {
  post: FeedPostRecord;
  /** Viewer-specific or diversified rank score used for cursors. */
  score: number;
}

export interface RankedDiscoverPerson {
  person: PostAuthorViewRecord;
  /** Sort keys for keyset pagination across every eligible profile. */
  discoverBoost: number;
  followerCount: number;
  displayName?: string | null;
  lastSeenAt?: Date | null;
}

export interface OnlinePeopleQueryOptions {
  genders?: Gender[];
}

export interface ViewerOnlineContext {
  gender: Gender | null;
  interestSlugs: string[];
}

export type ViewerInterestState = "none" | "pending" | "incoming" | "matched";

export interface ViewerDiscoverRelation {
  isMatched: boolean;
  viewerInterestState: ViewerInterestState;
  conversationId: string | null;
}

export interface FeedRepository {
  getLatest(query: FeedQuery): Promise<FeedPostRecord[]>;
  getFollowing(
    query: FeedQuery & { viewerId: string },
  ): Promise<RankedFeedPost[]>;
  getTrending(query: FeedQuery): Promise<RankedFeedPost[]>;
  getSuggested(
    query: FeedQuery & { viewerId: string },
  ): Promise<RankedFeedPost[]>;
  getDiscoverPeople(
    query: DiscoverPeopleQuery,
  ): Promise<RankedDiscoverPerson[]>;
  getOnlinePeople(
    viewerId: string,
    since: Date,
    alsoOnlineIds: string[],
    options?: OnlinePeopleQueryOptions,
  ): Promise<PostAuthorViewRecord[]>;
  getViewerGender?(viewerId: string): Promise<Gender | null>;
  getViewerOnlineContext?(viewerId: string): Promise<ViewerOnlineContext>;
  getViewerDiscoverRelations?(
    viewerId: string,
    userIds: string[],
  ): Promise<Map<string, ViewerDiscoverRelation>>;
  passProfile(viewerId: string, targetId: string): Promise<void>;
  getPassedProfileIds(viewerId: string): Promise<string[]>;
  userExists(userId: string): Promise<boolean>;
}
