import { ageRangeLabel } from "../../../shared/contracts/age-ranges.js";
import type { AgeRange, Gender, RelationshipGoal } from "@prisma/client";

import type { AppConfig } from "../../../config/env.js";
import { isUserOnline } from "../../chat/realtime/presence-registry.js";
import { isAdsEligibleContent } from "../../moderation/application/ugc-moderation.js";
import { presentStrikeTotals } from "../../strikes/application/strike-catalog.js";

export interface PostAuthorViewRecord {
  id: string;
  username: string;
  displayName: string | null;
  bio: string | null;
  bioModerationState?: string | null;
  ageRange: AgeRange;
  gender: Gender;
  country: string;
  relationshipGoal: RelationshipGoal | null;
  websiteUrl: string | null;
  instagramHandle: string | null;
  isVerifiedBadge: boolean;
  premiumTier: import("@prisma/client").PremiumTier;
  isPrivateAccount: boolean;
  hideAge: boolean;
  hideCountry: boolean;
  hideOnline?: boolean;
  lastSeenAt?: Date | null;
  followerCount: number;
  followingCount: number;
  postCount: number;
  createdAt: Date;
  profilePhoto: { id: string } | null;
  coverPhoto: { id: string } | null;
  interests: Array<{ tag: { slug: string; label?: string } }>;
  /** Present only on feed/post queries; the viewer's follow row if any. */
  followers?: Array<{ status: string }>;
}

export interface PostViewRecord {
  id: string;
  kind: string;
  body: string | null;
  likeCount: number;
  commentCount: number;
  shareCount: number;
  saveCount: number;
  viewCount: number;
  strikeCount?: number;
  strikePeopleCount?: number;
  fireStrikeCount?: number;
  loveStrikeCount?: number;
  lightningStrikeCount?: number;
  diamondStrikeCount?: number;
  royalStrikeCount?: number;
  trendingScore: number;
  isHidden?: boolean;
  moderationState?: string;
  createdAt: Date;
  updatedAt: Date;
  author: PostAuthorViewRecord;
  media: Array<{
    sortOrder: number;
    mediaAsset: {
      id: string;
      kind: string;
      mimeType: string;
      width: number | null;
      height: number | null;
      blurHash: string | null;
      createdAt: Date;
    };
  }>;
  likes: Array<{ userId: string }>;
  saves: Array<{ userId: string }>;
}

export function presentPost(post: PostViewRecord, config: AppConfig): object {
  const author = post.author;
  return {
    id: post.id,
    kind: post.kind ?? "STANDARD",
    author: presentPublicAuthor(author, config),
    body: post.body,
    media: post.media.map(({ mediaAsset }) => ({
      id: mediaAsset.id,
      kind: mediaAsset.kind,
      url: mediaUrl(mediaAsset.id, config),
      mimeType: mediaAsset.mimeType,
      width: mediaAsset.width,
      height: mediaAsset.height,
      blurHash: mediaAsset.blurHash,
      createdAt: mediaAsset.createdAt.toISOString(),
    })),
    likeCount: post.likeCount,
    commentCount: post.commentCount,
    shareCount: post.shareCount,
    saveCount: post.saveCount,
    viewCount: post.viewCount,
    ...presentStrikeTotals(post),
    viewerLiked: post.likes.length > 0,
    viewerSaved: post.saves.length > 0,
    /** Server decision: do not render AdSense on ineligible posts. */
    adsEligible: isAdsEligibleContent({
      moderationState: post.moderationState ?? null,
      isHidden: post.isHidden ?? null,
      deletedAt: null,
    }),
    createdAt: post.createdAt.toISOString(),
    updatedAt: post.updatedAt.toISOString(),
  };
}

export function presentPublicAuthor(
  author: PostAuthorViewRecord,
  config: AppConfig,
): object {
  const bioApproved =
    !author.bioModerationState || author.bioModerationState === "APPROVED";
  return {
    id: author.id,
    username: author.username,
    displayName: author.displayName,
    bio: bioApproved ? author.bio : null,
    profilePhotoUrl: mediaUrl(author.profilePhoto?.id, config),
    coverPhotoUrl: mediaUrl(author.coverPhoto?.id, config),
    gender: author.gender,
    ...(!author.hideAge ? { ageRange: ageRangeLabel(author.ageRange) } : {}),
    ...(!author.hideCountry ? { country: author.country } : {}),
    relationshipGoal: author.relationshipGoal,
    websiteUrl: bioApproved ? author.websiteUrl : null,
    instagramHandle: author.instagramHandle,
    interests: author.interests.map(({ tag }) => tag.slug),
    isVerifiedBadge: author.isVerifiedBadge,
    premiumTier: author.premiumTier,
    isPrivateAccount: author.isPrivateAccount,
    ...(!author.hideOnline ? { online: isUserOnline(author.id) } : {}),
    ...(author.followers
      ? { viewerFollowState: viewerFollowStateFromStatus(author.followers[0]?.status) }
      : {}),
    followerCount: author.followerCount,
    followingCount: author.followingCount,
    postCount: author.postCount,
    createdAt: author.createdAt.toISOString(),
  };
}

export function viewerFollowStateFromStatus(
  status: string | undefined,
): "none" | "following" | "requested" {
  if (status === "ACTIVE") return "following";
  if (status === "PENDING") return "requested";
  return "none";
}

function mediaUrl(mediaId: string | undefined, config: AppConfig): string | null {
  if (!mediaId) return null;
  return `${config.API_PUBLIC_URL.replace(/\/$/, "")}/api/v1/media/${mediaId}`;
}
