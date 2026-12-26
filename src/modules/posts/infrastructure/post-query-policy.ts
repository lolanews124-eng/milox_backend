import {
  FollowStatus,
  UserStatus,
  type Prisma,
} from "@prisma/client";

import { consumerPlatformUserWhere } from "../../../shared/user-visibility.js";

export function visibleAuthorWhere(
  viewerId?: string,
): Prisma.UserWhereInput {
  const visibleCard = visibleUserCardWhere(viewerId);
  if (!viewerId) return { ...visibleCard, isPrivateAccount: false };

  return {
    ...visibleCard,
    OR: [
      { id: viewerId },
      { isPrivateAccount: false },
      {
        followers: {
          some: { followerId: viewerId, status: FollowStatus.ACTIVE },
        },
      },
    ],
  };
}

export function visibleUserCardWhere(
  viewerId?: string,
): Prisma.UserWhereInput {
  const base: Prisma.UserWhereInput = {
    status: UserStatus.ACTIVE,
    deletedAt: null,
    ...consumerPlatformUserWhere(),
  };
  if (!viewerId) return base;
  return {
    ...base,
    blocksInitiated: { none: { blockedId: viewerId } },
    blocksReceived: { none: { blockerId: viewerId } },
  };
}

export function visiblePostWhere(
  postId: string,
  viewerId?: string,
): Prisma.PostWhereInput {
  return {
    id: postId,
    ...visiblePostContentWhere(viewerId),
  };
}

export function visiblePostContentWhere(
  viewerId?: string,
): Prisma.PostWhereInput {
  // Public: only approved, non-hidden posts.
  // Authors may still see their own pending/held posts (not other users').
  const visibility: Prisma.PostWhereInput = viewerId
    ? {
        OR: [
          {
            isHidden: false,
            moderationState: "APPROVED",
          },
          { authorId: viewerId },
        ],
      }
    : {
        isHidden: false,
        moderationState: "APPROVED",
      };
  return {
    deletedAt: null,
    ...visibility,
    author: { is: visibleAuthorWhere(viewerId) },
  };
}

export function postViewSelect(viewerId?: string) {
  return {
    id: true,
    kind: true,
    body: true,
    likeCount: true,
    commentCount: true,
    shareCount: true,
    saveCount: true,
    viewCount: true,
    strikeCount: true,
    strikePeopleCount: true,
    fireStrikeCount: true,
    loveStrikeCount: true,
    lightningStrikeCount: true,
    diamondStrikeCount: true,
    royalStrikeCount: true,
    trendingScore: true,
    isHidden: true,
    moderationState: true,
    createdAt: true,
    updatedAt: true,
    author: {
      select: {
        ...publicAuthorSelect(),
        // Lets the client render a Follow button with the correct state.
        followers: viewerId
          ? {
              where: { followerId: viewerId },
              select: { status: true },
              take: 1,
            }
          : { select: { status: true }, take: 0 },
      },
    },
    media: {
      where: { mediaAsset: { deletedAt: null } },
      orderBy: { sortOrder: "asc" as const },
      select: {
        sortOrder: true,
        mediaAsset: {
          select: {
            id: true,
            kind: true,
            mimeType: true,
            width: true,
            height: true,
            blurHash: true,
            createdAt: true,
          },
        },
      },
    },
    likes: viewerId
      ? {
          where: { userId: viewerId },
          select: { userId: true },
          take: 1,
        }
      : {
          select: { userId: true },
          take: 0,
        },
    saves: viewerId
      ? {
          where: { userId: viewerId },
          select: { userId: true },
          take: 1,
        }
      : {
          select: { userId: true },
          take: 0,
        },
  } satisfies Prisma.PostSelect;
}

export function publicAuthorSelect() {
  return {
    id: true,
    username: true,
    displayName: true,
    bio: true,
    bioModerationState: true,
    ageRange: true,
    gender: true,
    country: true,
    relationshipGoal: true,
    websiteUrl: true,
    instagramHandle: true,
    isVerifiedBadge: true,
    premiumTier: true,
    isPrivateAccount: true,
    hideAge: true,
    hideCountry: true,
    hideOnline: true,
    lastSeenAt: true,
    followerCount: true,
    followingCount: true,
    postCount: true,
    createdAt: true,
    profilePhoto: { select: { id: true } },
    coverPhoto: { select: { id: true } },
    interests: {
      select: { tag: { select: { slug: true, label: true } } },
    },
  } satisfies Prisma.UserSelect;
}
