import {
  FollowStatus,
  InterestStatus,
  MatchStatus,
  PremiumTier,
  type Gender,
  type Prisma,
  type PrismaClient,
} from "@prisma/client";

import {
  postViewSelect,
  publicAuthorSelect,
  visibleAuthorWhere,
  visibleUserCardWhere,
} from "../../posts/infrastructure/post-query-policy.js";
import { recentPresenceWhere } from "../../../shared/user-visibility.js";
import type { PostAuthorViewRecord } from "../../posts/application/post-view.js";
import type {
  DiscoverPeopleQuery,
  FeedPostRecord,
  FeedQuery,
  FeedRepository,
  OnlinePeopleQueryOptions,
  RankedDiscoverPerson,
  RankedFeedPost,
  ViewerDiscoverRelation,
  ViewerOnlineContext,
} from "../application/ports/feed-repository.js";
import type { FeedCursor } from "../application/services/feed-cursor.js";
import {
  computeSuggestedFeedScore,
  diversifyByAuthor,
  feedRankPoolSize,
  latestFeedCutoff,
  rankedAfterCursor,
  suggestedNewAuthorCutoff,
  trendingFreshCutoff,
} from "../application/services/feed-scoring.js";

export class PrismaFeedRepository implements FeedRepository {
  constructor(private readonly database: PrismaClient) {}

  getLatest(query: FeedQuery): Promise<FeedPostRecord[]> {
    const cursorWhere = chronologicalCursorWhere(query.cursor);
    return this.findPosts(query, {
      additionalPostWhere: {
        createdAt: { gte: latestFeedCutoff() },
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      ...(cursorWhere ? { cursorWhere } : {}),
    });
  }

  async getFollowing(
    query: FeedQuery & { viewerId: string },
  ): Promise<RankedFeedPost[]> {
    const poolLimit = feedRankPoolSize(query.limit);
    const rows = await this.findPosts(
      { ...query, limit: poolLimit },
      {
        additionalAuthorWhere: {
          followers: {
            some: {
              followerId: query.viewerId,
              status: FollowStatus.ACTIVE,
            },
          },
        },
        orderBy: [
          { trendingScore: "desc" },
          { createdAt: "desc" },
          { id: "desc" },
        ],
      },
    );

    const ranked = rows.map((post) => ({
      item: post,
      // Prefer hot posts, but keep recency visible when scores tie / are zero.
      score:
        post.trendingScore +
        Math.min(
          8,
          Math.max(
            0,
            8 -
              (Date.now() - post.createdAt.getTime()) /
                (1000 * 60 * 60 * 24 * 2),
          ),
        ),
      createdAt: post.createdAt,
      id: post.id,
    }));
    ranked.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const byTime = b.createdAt.getTime() - a.createdAt.getTime();
      if (byTime !== 0) return byTime;
      return b.id.localeCompare(a.id);
    });
    const afterCursor = rankedAfterCursor(
      ranked,
      query.cursor?.kind === "ranked" ? query.cursor : undefined,
    );
    const diversified = diversifyByAuthor(
      afterCursor,
      (entry) => entry.item.author.id,
      { limit: query.limit + 1 },
    );
    return diversified.map((entry) => ({
      post: entry.item,
      score: entry.score,
    }));
  }

  async getTrending(query: FeedQuery): Promise<RankedFeedPost[]> {
    const poolLimit = feedRankPoolSize(query.limit);
    const freshCutoff = trendingFreshCutoff();
    const rows = await this.findPosts(
      { ...query, limit: poolLimit },
      {
        additionalPostWhere: {
          OR: [
            { trendingScore: { gt: 0 } },
            { createdAt: { gte: freshCutoff } },
          ],
        },
        orderBy: [
          { trendingScore: "desc" },
          { createdAt: "desc" },
          { id: "desc" },
        ],
      },
    );

    const ranked = rows.map((post) => ({
      item: post,
      score: post.trendingScore,
      createdAt: post.createdAt,
      id: post.id,
    }));
    const afterCursor = rankedAfterCursor(
      ranked,
      query.cursor?.kind === "ranked" ? query.cursor : undefined,
    );
    const diversified = diversifyByAuthor(
      afterCursor,
      (entry) => entry.item.author.id,
      { limit: query.limit + 1 },
    );
    return diversified.map((entry) => ({
      post: entry.item,
      score: entry.score,
    }));
  }

  async getSuggested(
    query: FeedQuery & { viewerId: string },
  ): Promise<RankedFeedPost[]> {
    const poolLimit = feedRankPoolSize(query.limit);
    const viewerId = query.viewerId;

    const [viewer, viewerTagRows, likedAuthorRows] = await Promise.all([
      this.database.user.findUnique({
        where: { id: viewerId },
        select: { country: true },
      }),
      this.database.userInterest.findMany({
        where: { userId: viewerId, tag: { isActive: true } },
        select: { tagId: true, tag: { select: { slug: true } } },
      }),
      this.database.postLike.findMany({
        where: { userId: viewerId },
        orderBy: { createdAt: "desc" },
        take: 250,
        select: { post: { select: { authorId: true } } },
      }),
    ]);

    const viewerTagIds = viewerTagRows.map(({ tagId }) => tagId);
    const viewerInterestSlugs = new Set(
      viewerTagRows.map(({ tag }) => tag.slug.toLowerCase()),
    );
    const affinityAuthorIds = new Set(
      likedAuthorRows.map(({ post }) => post.authorId),
    );
    const newAuthorCutoff = suggestedNewAuthorCutoff();
    const viewerCountry = viewer?.country ?? null;

    const relevanceFilter =
      viewerTagIds.length > 0
        ? {
            OR: [
              {
                interests: {
                  some: {
                    tagId: { in: viewerTagIds },
                    tag: { isActive: true },
                  },
                },
              },
              { createdAt: { gte: newAuthorCutoff } },
              { followerCount: { gte: 25 } },
            ],
          }
        : {
            OR: [
              { createdAt: { gte: newAuthorCutoff } },
              { followerCount: { gte: 10 } },
            ],
          };

    const rows = await this.findPosts(
      { ...query, limit: poolLimit },
      {
        additionalAuthorWhere: {
          id: { not: viewerId },
          isPrivateAccount: false,
          passedByProfiles: {
            none: { viewerId },
          },
          followers: {
            none: {
              followerId: viewerId,
              status: FollowStatus.ACTIVE,
            },
          },
          AND: [relevanceFilter],
        },
        orderBy: [
          { trendingScore: "desc" },
          { createdAt: "desc" },
          { id: "desc" },
        ],
      },
    );

    if (rows.length === 0) return [];

    const postIds = rows.map((post) => post.id);
    const [seenRows, hashtagRows] = await Promise.all([
      this.database.postView.findMany({
        where: { viewerId, postId: { in: postIds } },
        select: { postId: true },
      }),
      this.database.postHashtag.findMany({
        where: { postId: { in: postIds } },
        select: {
          postId: true,
          hashtag: { select: { tag: true } },
        },
      }),
    ]);

    const seenPostIds = new Set(seenRows.map(({ postId }) => postId));
    const hashtagsByPost = new Map<string, string[]>();
    for (const row of hashtagRows) {
      const list = hashtagsByPost.get(row.postId) ?? [];
      list.push(row.hashtag.tag.toLowerCase());
      hashtagsByPost.set(row.postId, list);
    }

    const ranked = rows.map((post) => {
      const authorInterestSlugs = new Set(
        (post.author.interests ?? []).map((entry) =>
          entry.tag.slug.toLowerCase(),
        ),
      );
      const sharedInterestAuthor =
        viewerInterestSlugs.size > 0 &&
        [...viewerInterestSlugs].some((slug) => authorInterestSlugs.has(slug));
      const postTags = hashtagsByPost.get(post.id) ?? [];
      let hashtagInterestOverlap = 0;
      for (const tag of postTags) {
        if (viewerInterestSlugs.has(tag)) hashtagInterestOverlap += 1;
      }

      const score = computeSuggestedFeedScore({
        trendingScore: post.trendingScore,
        sameCountry: Boolean(
          viewerCountry && post.author.country === viewerCountry,
        ),
        sharedInterestAuthor,
        hashtagInterestOverlap,
        affinityAuthor: affinityAuthorIds.has(post.author.id),
        seenByViewer: seenPostIds.has(post.id),
        followerCount: post.author.followerCount ?? 0,
        createdAt: post.createdAt,
      });

      return {
        item: post,
        score,
        createdAt: post.createdAt,
        id: post.id,
      };
    });

    ranked.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const byTime = b.createdAt.getTime() - a.createdAt.getTime();
      if (byTime !== 0) return byTime;
      return b.id.localeCompare(a.id);
    });

    const afterCursor = rankedAfterCursor(
      ranked,
      query.cursor?.kind === "ranked" ? query.cursor : undefined,
    );
    const diversified = diversifyByAuthor(
      afterCursor,
      (entry) => entry.item.author.id,
      { limit: query.limit + 1 },
    );

    return diversified.map((entry) => ({
      post: entry.item,
      score: entry.score,
    }));
  }

  async getDiscoverPeople(
    query: DiscoverPeopleQuery,
  ): Promise<RankedDiscoverPerson[]> {
    const viewerId = query.viewerId;
    const sort = query.sort ?? "relevant";
    const cursor =
      query.cursor?.kind === "discover" &&
      (query.cursor.sort ?? "relevant") === sort
        ? query.cursor
        : undefined;

    const recentlyActiveSince = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const filters: Prisma.UserWhereInput[] = [
      visibleUserCardWhere(viewerId),
      { id: { not: viewerId } },
      { isPrivateAccount: false },
      {
        reportsAgainst: {
          none: { reporterId: viewerId },
        },
      },
      {
        passedByProfiles: {
          none: { viewerId },
        },
      },
      {
        interestsReceived: {
          none: {
            senderId: viewerId,
            status: {
              in: [InterestStatus.PENDING, InterestStatus.ACCEPTED],
            },
          },
        },
      },
      {
        interestsSent: {
          none: {
            recipientId: viewerId,
            status: InterestStatus.PENDING,
          },
        },
      },
      {
        matchesAsUserA: {
          none: {
            userBId: viewerId,
            status: MatchStatus.ACTIVE,
          },
        },
      },
      {
        matchesAsUserB: {
          none: {
            userAId: viewerId,
            status: MatchStatus.ACTIVE,
          },
        },
      },
    ];

    if (query.ageRanges?.length) {
      filters.push({ ageRange: { in: query.ageRanges } });
    }
    if (query.genders?.length) {
      filters.push({ gender: { in: query.genders } });
    }
    if (query.countries?.length) {
      filters.push({ country: { in: query.countries } });
    }
    if (query.relationshipGoals?.length) {
      filters.push({ relationshipGoal: { in: query.relationshipGoals } });
    }
    if (query.interestSlugs?.length) {
      filters.push({
        interests: {
          some: {
            tag: {
              slug: { in: query.interestSlugs },
              isActive: true,
            },
          },
        },
      });
    }
    if (query.verifiedOnly) {
      filters.push({ isVerifiedBadge: true });
    }
    if (query.profileType === "with_photo") {
      filters.push({ profilePhotoMediaId: { not: null } });
    } else if (query.profileType === "premium") {
      filters.push({ premiumTier: { not: PremiumTier.FREE } });
    }
    if (query.onlineStatus === "online") {
      const onlineIds = (query.onlineUserIds ?? []).slice(0, 500);
      if (onlineIds.length === 0) {
        return [];
      }
      filters.push({ id: { in: onlineIds }, hideOnline: false });
    } else if (query.onlineStatus === "recently_active") {
      filters.push({
        hideOnline: false,
        ...recentPresenceWhere(recentlyActiveSince),
      });
    }

    if (cursor) {
      filters.push(discoverKeysetWhere(cursor, sort));
    }

    const rows = await this.database.user.findMany({
      where: { AND: filters },
      orderBy: discoverOrderBy(sort),
      take: query.limit + 1,
      select: {
        ...publicAuthorSelect(),
        discoverBoost: true,
        followers: {
          where: {
            followerId: viewerId,
            status: { in: [FollowStatus.ACTIVE, FollowStatus.PENDING] },
          },
          select: { status: true },
          take: 1,
        },
      },
    });

    return rows.map((row) => {
      const { discoverBoost, ...person } = row;
      return {
        person: person as PostAuthorViewRecord,
        discoverBoost,
        followerCount: person.followerCount ?? 0,
        displayName: person.displayName,
        lastSeenAt: person.lastSeenAt,
      };
    });
  }

  async getViewerGender(viewerId: string): Promise<Gender | null> {
    const user = await this.database.user.findUnique({
      where: { id: viewerId },
      select: { gender: true },
    });
    return user?.gender ?? null;
  }

  async getViewerDiscoverRelations(
    viewerId: string,
    userIds: string[],
  ): Promise<Map<string, ViewerDiscoverRelation>> {
    const relations = new Map<string, ViewerDiscoverRelation>();
    if (userIds.length === 0) return relations;

    const [matches, outgoing, incoming] = await Promise.all([
      this.database.match.findMany({
        where: {
          status: MatchStatus.ACTIVE,
          OR: [
            { userAId: viewerId, userBId: { in: userIds } },
            { userBId: viewerId, userAId: { in: userIds } },
          ],
        },
        select: {
          userAId: true,
          userBId: true,
          conversation: { select: { id: true } },
        },
      }),
      this.database.interest.findMany({
        where: {
          senderId: viewerId,
          recipientId: { in: userIds },
          status: InterestStatus.PENDING,
        },
        select: { recipientId: true },
      }),
      this.database.interest.findMany({
        where: {
          recipientId: viewerId,
          senderId: { in: userIds },
          status: InterestStatus.PENDING,
        },
        select: { senderId: true },
      }),
    ]);

    for (const userId of userIds) {
      relations.set(userId, {
        isMatched: false,
        viewerInterestState: "none",
        conversationId: null,
      });
    }

    for (const row of outgoing) {
      const current = relations.get(row.recipientId);
      if (current && !current.isMatched) {
        current.viewerInterestState = "pending";
      }
    }
    for (const row of incoming) {
      const current = relations.get(row.senderId);
      if (
        current &&
        !current.isMatched &&
        current.viewerInterestState === "none"
      ) {
        current.viewerInterestState = "incoming";
      }
    }
    for (const match of matches) {
      const peerId = match.userAId === viewerId ? match.userBId : match.userAId;
      relations.set(peerId, {
        isMatched: true,
        viewerInterestState: "matched",
        conversationId: match.conversation?.id ?? null,
      });
    }

    return relations;
  }

  async getViewerOnlineContext(viewerId: string): Promise<ViewerOnlineContext> {
    const user = await this.database.user.findUnique({
      where: { id: viewerId },
      select: {
        gender: true,
        interests: {
          where: { tag: { isActive: true } },
          select: { tag: { select: { slug: true, label: true } } },
        },
      },
    });
    const tokens: string[] = [];
    for (const entry of user?.interests ?? []) {
      tokens.push(entry.tag.slug);
      if (entry.tag.label) tokens.push(entry.tag.label);
    }
    return {
      gender: user?.gender ?? null,
      interestSlugs: tokens,
    };
  }

  async getOnlinePeople(
    viewerId: string,
    since: Date,
    alsoOnlineIds: string[],
    options?: OnlinePeopleQueryOptions,
  ): Promise<PostAuthorViewRecord[]> {
    const activity: Prisma.UserWhereInput[] = [recentPresenceWhere(since)];
    if (alsoOnlineIds.length > 0) {
      activity.push({ id: { in: alsoOnlineIds.slice(0, 500) } });
    }
    const whereFilters: Prisma.UserWhereInput[] = [
      visibleUserCardWhere(viewerId),
      { id: { not: viewerId } },
      { hideOnline: false },
      { isPrivateAccount: false },
      {
        reportsAgainst: {
          none: { reporterId: viewerId },
        },
      },
      { OR: activity },
    ];
    if (options?.genders?.length) {
      whereFilters.push({ gender: { in: options.genders } });
    }
    const rows = await this.database.user.findMany({
      where: {
        AND: whereFilters,
      },
      orderBy: [
        { lastSeenAt: { sort: "desc", nulls: "last" } },
        { lastLoginAt: { sort: "desc", nulls: "last" } },
        { id: "desc" },
      ],
      take: 500,
      select: {
        ...publicAuthorSelect(),
        followers: {
          where: {
            followerId: viewerId,
            status: { in: [FollowStatus.ACTIVE, FollowStatus.PENDING] },
          },
          select: { status: true },
          take: 1,
        },
      },
    });
    return rows as PostAuthorViewRecord[];
  }

  async passProfile(viewerId: string, targetId: string): Promise<void> {
    await this.database.profilePass.upsert({
      where: { viewerId_targetId: { viewerId, targetId } },
      create: { viewerId, targetId },
      update: {},
    });
  }

  async getPassedProfileIds(viewerId: string): Promise<string[]> {
    const rows = await this.database.profilePass.findMany({
      where: { viewerId },
      select: { targetId: true },
    });
    return rows.map(({ targetId }) => targetId);
  }

  async userExists(userId: string): Promise<boolean> {
    const user = await this.database.user.findUnique({
      where: { id: userId },
      select: { id: true },
    });
    return Boolean(user);
  }

  private findPosts(
    query: FeedQuery,
    options: {
      additionalAuthorWhere?: Prisma.UserWhereInput;
      additionalPostWhere?: Prisma.PostWhereInput;
      orderBy: Prisma.PostOrderByWithRelationInput[];
      cursorWhere?: Prisma.PostWhereInput;
    },
  ): Promise<FeedPostRecord[]> {
    const authorVisibility = visibleAuthorWhere(query.viewerId);
    const authorWhere: Prisma.UserWhereInput = options.additionalAuthorWhere
      ? { AND: [authorVisibility, options.additionalAuthorWhere] }
      : authorVisibility;

    const postFilters: Prisma.PostWhereInput[] = [
      {
        deletedAt: null,
        isHidden: false,
        moderationState: "APPROVED",
        author: { is: authorWhere },
      },
    ];
    if (options.additionalPostWhere) {
      postFilters.push(options.additionalPostWhere);
    }
    if (options.cursorWhere) {
      postFilters.push(options.cursorWhere);
    }

    return this.database.post.findMany({
      where: { AND: postFilters },
      orderBy: options.orderBy,
      take: query.limit + 1,
      select: postViewSelect(query.viewerId),
    });
  }
}

function chronologicalCursorWhere(
  cursor: FeedCursor | undefined,
): Prisma.PostWhereInput | undefined {
  if (!cursor || cursor.kind !== "chronological") return undefined;
  const createdAt = new Date(cursor.createdAt);
  return {
    OR: [
      { createdAt: { lt: createdAt } },
      { createdAt, id: { lt: cursor.id } },
    ],
  };
}

function discoverOrderBy(
  sort: NonNullable<DiscoverPeopleQuery["sort"]>,
): Prisma.UserOrderByWithRelationInput[] {
  switch (sort) {
    case "recently_active":
      return [
        { lastSeenAt: { sort: "desc", nulls: "last" } },
        { id: "desc" },
      ];
    case "newest":
      return [{ createdAt: "desc" }, { id: "desc" }];
    case "name_asc":
      return [
        { displayName: { sort: "asc", nulls: "last" } },
        { id: "asc" },
      ];
    case "name_desc":
      return [
        { displayName: { sort: "desc", nulls: "last" } },
        { id: "desc" },
      ];
    case "relevant":
    default:
      return [
        { discoverBoost: "desc" },
        { followerCount: "desc" },
        { createdAt: "desc" },
        { id: "desc" },
      ];
  }
}

function discoverKeysetWhere(
  cursor: Extract<FeedCursor, { kind: "discover" }>,
  sort: NonNullable<DiscoverPeopleQuery["sort"]>,
): Prisma.UserWhereInput {
  const createdAt = new Date(cursor.createdAt);
  switch (sort) {
    case "newest":
      return {
        OR: [
          { createdAt: { lt: createdAt } },
          { createdAt, id: { lt: cursor.id } },
        ],
      };
    case "recently_active": {
      if (!cursor.lastSeenAt) {
        return { id: { lt: cursor.id } };
      }
      const lastSeenAt = new Date(cursor.lastSeenAt);
      return {
        OR: [
          { lastSeenAt: { lt: lastSeenAt } },
          { lastSeenAt, id: { lt: cursor.id } },
          { lastSeenAt: null, id: { lt: cursor.id } },
        ],
      };
    }
    case "name_asc": {
      if (cursor.displayName == null) {
        return { displayName: null, id: { gt: cursor.id } };
      }
      return {
        OR: [
          { displayName: { gt: cursor.displayName } },
          {
            displayName: cursor.displayName,
            id: { gt: cursor.id },
          },
          { displayName: null },
        ],
      };
    }
    case "name_desc": {
      if (cursor.displayName == null) {
        return { displayName: null, id: { lt: cursor.id } };
      }
      return {
        OR: [
          { displayName: { lt: cursor.displayName } },
          {
            displayName: cursor.displayName,
            id: { lt: cursor.id },
          },
          { displayName: null },
        ],
      };
    }
    case "relevant":
    default:
      return {
        OR: [
          { discoverBoost: { lt: cursor.discoverBoost } },
          {
            discoverBoost: cursor.discoverBoost,
            followerCount: { lt: cursor.followerCount },
          },
          {
            discoverBoost: cursor.discoverBoost,
            followerCount: cursor.followerCount,
            createdAt: { lt: createdAt },
          },
          {
            discoverBoost: cursor.discoverBoost,
            followerCount: cursor.followerCount,
            createdAt,
            id: { lt: cursor.id },
          },
        ],
      };
  }
}
