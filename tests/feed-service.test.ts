import { describe, expect, it, vi } from "vitest";

import {
  markUserOffline,
  markUserOnline,
} from "../src/modules/chat/realtime/presence-registry.js";
import type { PostAuthorViewRecord } from "../src/modules/posts/application/post-view.js";
import type { AppConfig } from "../src/config/env.js";
import type {
  FeedPostRecord,
  FeedRepository,
} from "../src/modules/feed/application/ports/feed-repository.js";
import { FeedCursorCodec } from "../src/modules/feed/application/services/feed-cursor.js";
import {
  FeedService,
  normalizeOnlineInterestToken,
  preferredOnlineGenderForViewer,
} from "../src/modules/feed/application/services/feed-service.js";
import { PrismaFeedRepository } from "../src/modules/feed/infrastructure/prisma-feed-repository.js";

const config = {
  API_PUBLIC_URL: "http://localhost:3001",
  JWT_ACCESS_SECRET: "feed-cursor-secret-at-least-32-bytes",
} as AppConfig;

describe("FeedCursorCodec", () => {
  it("round-trips a signed cursor and rejects tampering", () => {
    const codec = new FeedCursorCodec(config.JWT_ACCESS_SECRET);
    const cursor = codec.encode({
      version: 1,
      kind: "chronological",
      id: "b9e27322-a92d-4b13-8ddc-3849a3b09a5a",
      createdAt: "2026-07-17T00:00:00.000Z",
    });

    expect(codec.decode(cursor)).toMatchObject({ kind: "chronological" });
    expect(() => codec.decode(`${cursor}x`)).toThrowError(
      expect.objectContaining({ code: "INVALID_CURSOR" }),
    );
  });
});

describe("FeedService", () => {
  it("returns limit items, viewer state, and a signed next cursor", async () => {
    const repository = createRepository();
    vi.mocked(repository.getLatest).mockResolvedValue([
      postFixture(1),
      postFixture(2),
      postFixture(3),
    ]);
    const codec = new FeedCursorCodec(config.JWT_ACCESS_SECRET);
    const service = new FeedService(repository, codec, config);

    const page = await service.getPage("latest", { limit: 2 });

    expect(page.items).toHaveLength(2);
    expect(page.hasMore).toBe(true);
    expect(page.items[0]).toMatchObject({
      viewerLiked: true,
      viewerSaved: false,
      author: {
        username: "author_1",
        profilePhotoUrl:
          "http://localhost:3001/api/v1/media/a04189bc-c1f2-4da2-bef8-c8289b5ad4a1",
      },
    });
    expect(page.items[0]).not.toHaveProperty("author.email");
    expect(page.nextCursor).toEqual(expect.any(String));
    expect(codec.decode(page.nextCursor!)).toMatchObject({
      kind: "chronological",
      id: postFixture(2).id,
    });
  });

  it("omits hidden author age and country", async () => {
    const repository = createRepository();
    vi.mocked(repository.getTrending).mockResolvedValue([
      {
        post: postFixture(1, { hideAge: true, hideCountry: true }),
        score: 10,
      },
    ]);
    const service = new FeedService(
      repository,
      new FeedCursorCodec(config.JWT_ACCESS_SECRET),
      config,
    );

    const page = await service.getPage("trending", { limit: 20 });
    const author = (page.items[0] as { author: Record<string, unknown> }).author;
    expect(author).not.toHaveProperty("ageRange");
    expect(author).not.toHaveProperty("country");
  });

  it("requires authentication for following feed", async () => {
    const repository = createRepository();
    const service = new FeedService(
      repository,
      new FeedCursorCodec(config.JWT_ACCESS_SECRET),
      config,
    );

    await expect(
      service.getPage("following", { limit: 20 }),
    ).rejects.toMatchObject({ code: "UNAUTHENTICATED", statusCode: 401 });
    expect(repository.getFollowing).not.toHaveBeenCalled();
  });

  it("maps viewer gender to preferred online target gender symmetrically", () => {
    expect(preferredOnlineGenderForViewer("MALE")).toBe("FEMALE");
    expect(preferredOnlineGenderForViewer("FEMALE")).toBe("MALE");
    expect(preferredOnlineGenderForViewer("NON_BINARY")).toBeNull();
    expect(preferredOnlineGenderForViewer("OTHER")).toBeNull();
    expect(preferredOnlineGenderForViewer("PREFER_NOT_TO_SAY")).toBeNull();
    expect(preferredOnlineGenderForViewer(null)).toBeNull();
  });

  it("for a MALE viewer shows currently online FEMALE users first (shared interests + recency), then recently online FEMALE users", async () => {
    const repository = createRepository();
    repository.getViewerOnlineContext = vi.fn().mockResolvedValue({
      gender: "MALE",
      interestSlugs: ["Travel", "LIVE_MUSIC"],
    });

    const viewerId = "00000000-0000-4000-8000-000000000001";
    const onlineLowInterestId = "00000000-0000-4000-8000-000000000010";
    const onlineSharedInterestOlderId = "00000000-0000-4000-8000-000000000011";
    const onlineSharedInterestNewerId = "00000000-0000-4000-8000-000000000012";
    const onlineNoInterestId = "00000000-0000-4000-8000-000000000013";
    const recentHighInterestNewerId = "00000000-0000-4000-8000-000000000014";
    const recentOlderId = "00000000-0000-4000-8000-000000000015";
    const onlineMaleId = "00000000-0000-4000-8000-000000000020";
    const hiddenOnlineFemaleId = "00000000-0000-4000-8000-000000000021";
    const privateFemaleId = "00000000-0000-4000-8000-000000000022";

    expect(normalizeOnlineInterestToken("Live Music")).toBe("livemusic");

    markUserOnline(onlineLowInterestId);
    markUserOnline(onlineSharedInterestOlderId);
    markUserOnline(onlineSharedInterestNewerId);
    markUserOnline(onlineNoInterestId);
    markUserOnline(onlineMaleId);

    try {
      vi.mocked(repository.getOnlinePeople).mockResolvedValue([
        personFixture(recentOlderId, {
          gender: "FEMALE",
          lastSeenAt: new Date("2026-07-17T08:00:00.000Z"),
          interests: [{ tag: { slug: "travel" } }],
        }),
        personFixture(onlineMaleId, {
          gender: "MALE",
          lastSeenAt: new Date("2026-07-17T12:00:00.000Z"),
          interests: [{ tag: { slug: "travel" } }, { tag: { slug: "live_music" } }],
        }),
        personFixture(recentHighInterestNewerId, {
          gender: "FEMALE",
          lastSeenAt: new Date("2026-07-17T12:30:00.000Z"),
          interests: [{ tag: { slug: "travel" } }, { tag: { slug: "live-music" } }],
        }),
        personFixture(hiddenOnlineFemaleId, {
          gender: "FEMALE",
          hideOnline: true,
          lastSeenAt: new Date("2026-07-17T12:30:00.000Z"),
        }),
        personFixture(privateFemaleId, {
          gender: "FEMALE",
          isPrivateAccount: true,
          lastSeenAt: new Date("2026-07-17T12:30:00.000Z"),
        }),
        personFixture(onlineNoInterestId, {
          gender: "FEMALE",
          lastSeenAt: new Date("2026-07-17T11:55:00.000Z"),
          interests: [],
        }),
        personFixture(onlineLowInterestId, {
          gender: "FEMALE",
          lastSeenAt: new Date("2026-07-17T12:00:00.000Z"),
          interests: [{ tag: { slug: "live-music" } }],
        }),
        personFixture(onlineSharedInterestOlderId, {
          gender: "FEMALE",
          lastSeenAt: new Date("2026-07-17T09:00:00.000Z"),
          interests: [{ tag: { slug: "travel" } }, { tag: { slug: "live_music" } }],
        }),
        personFixture(onlineSharedInterestNewerId, {
          gender: "FEMALE",
          lastSeenAt: new Date("2026-07-17T10:30:00.000Z"),
          interests: [{ tag: { slug: "travel" } }, { tag: { slug: "live music" } }],
        }),
        personFixture(viewerId, { gender: "FEMALE" }),
      ]);

      const service = new FeedService(
        repository,
        new FeedCursorCodec(config.JWT_ACCESS_SECRET),
        config,
      );
      const items = (await service.listOnlinePeople(viewerId)) as Array<{
        id: string;
        online?: boolean;
      }>;

      expect(items.map((u) => u.id)).toEqual([
        onlineSharedInterestNewerId, // 2 shared interests, newer activity
        onlineSharedInterestOlderId, // 2 shared interests, older activity
        onlineLowInterestId, // 1 shared interest
        onlineNoInterestId, // 0 shared interests, still online (beats recent w/ 2 interests!)
        recentHighInterestNewerId, // recently online, newest lastSeenAt
        recentOlderId, // recently online, older lastSeenAt
      ]);
      expect(items[0]?.online).toBe(true);
      expect(items[0]).toMatchObject({
        isMatched: false,
        viewerInterestState: "none",
      });
      expect(repository.getOnlinePeople).toHaveBeenCalledWith(
        viewerId,
        expect.any(Date),
        expect.arrayContaining([onlineSharedInterestNewerId]),
        { genders: ["FEMALE"] },
      );
    } finally {
      markUserOffline(onlineLowInterestId);
      markUserOffline(onlineSharedInterestOlderId);
      markUserOffline(onlineSharedInterestNewerId);
      markUserOffline(onlineNoInterestId);
      markUserOffline(onlineMaleId);
    }
  });

  it("for a FEMALE viewer shows currently online MALE users first, then recently online MALE users by lastSeenAt desc", async () => {
    const repository = createRepository();
    repository.getViewerOnlineContext = vi.fn().mockResolvedValue({
      gender: "FEMALE",
      interestSlugs: ["fitness"],
    });

    const viewerId = "00000000-0000-4000-8000-000000000101";
    const onlineMaleId = "00000000-0000-4000-8000-000000000110";
    const recentMaleId = "00000000-0000-4000-8000-000000000111";
    const femaleId = "00000000-0000-4000-8000-000000000120";

    markUserOnline(onlineMaleId);
    try {
      vi.mocked(repository.getOnlinePeople).mockResolvedValue([
        personFixture(femaleId, {
          gender: "FEMALE",
          lastSeenAt: new Date("2026-07-17T12:00:00.000Z"),
        }),
        personFixture(recentMaleId, {
          gender: "MALE",
          lastSeenAt: new Date("2026-07-17T11:00:00.000Z"),
        }),
        personFixture(onlineMaleId, {
          gender: "MALE",
          lastSeenAt: new Date("2026-07-17T10:00:00.000Z"),
        }),
      ]);

      const service = new FeedService(
        repository,
        new FeedCursorCodec(config.JWT_ACCESS_SECRET),
        config,
      );
      const items = (await service.listOnlinePeople(viewerId)) as Array<{
        id: string;
      }>;
      expect(items.map((u) => u.id)).toEqual([onlineMaleId, recentMaleId]);
    } finally {
      markUserOffline(onlineMaleId);
    }
  });

  it("keeps neutral ordering without assuming gender for NON_BINARY / unspecified viewers and uses shared interests as tie-breaker in recent group", async () => {
    const repository = createRepository();
    repository.getViewerOnlineContext = vi.fn().mockResolvedValue({
      gender: "NON_BINARY",
      interestSlugs: ["music"],
    });

    const viewerId = "00000000-0000-4000-8000-000000000201";
    const maleId = "00000000-0000-4000-8000-000000000210";
    const femaleId = "00000000-0000-4000-8000-000000000211";
    const sharedInterestSameTsId = "00000000-0000-4000-8000-000000000212";

    vi.mocked(repository.getOnlinePeople).mockResolvedValue([
      personFixture(maleId, {
        gender: "MALE",
        lastSeenAt: new Date("2026-07-17T11:00:00.000Z"),
        interests: [],
      }),
      personFixture(sharedInterestSameTsId, {
        gender: "OTHER",
        lastSeenAt: new Date("2026-07-17T11:00:00.000Z"),
        interests: [{ tag: { slug: "music" } }],
      }),
      personFixture(femaleId, {
        gender: "FEMALE",
        lastSeenAt: new Date("2026-07-17T09:00:00.000Z"),
      }),
    ]);

    const service = new FeedService(
      repository,
      new FeedCursorCodec(config.JWT_ACCESS_SECRET),
      config,
    );
    const neutral = (await service.listOnlinePeople(viewerId)) as Array<{
      id: string;
    }>;
    expect(neutral.map((u) => u.id)).toEqual([
      sharedInterestSameTsId,
      maleId,
      femaleId,
    ]);
    expect(repository.getOnlinePeople).toHaveBeenCalledWith(
      viewerId,
      expect.any(Date),
      expect.any(Array),
      undefined,
    );

    repository.getViewerOnlineContext = vi.fn().mockResolvedValue({
      gender: null,
      interestSlugs: [],
    });
    const unspecified = (await service.listOnlinePeople(viewerId)) as Array<{
      id: string;
    }>;
    expect(unspecified).toHaveLength(3);
  });

  it("paginates online candidates cleanly without skipping currently online users or duplicating across pages", async () => {
    const repository = createRepository();
    repository.getViewerOnlineContext = vi.fn().mockResolvedValue({
      gender: "MALE",
      interestSlugs: ["travel"],
    });

    const viewerId = "00000000-0000-4000-8000-000000000401";
    const o1 = "00000000-0000-4000-8000-000000000411";
    const o2 = "00000000-0000-4000-8000-000000000412";
    const r1 = "00000000-0000-4000-8000-000000000413";
    const r2 = "00000000-0000-4000-8000-000000000414";

    markUserOnline(o1);
    markUserOnline(o2);

    try {
      vi.mocked(repository.getOnlinePeople).mockResolvedValue([
        personFixture(r2, {
          gender: "FEMALE",
          lastSeenAt: new Date("2026-07-17T08:00:00.000Z"),
        }),
        personFixture(r1, {
          gender: "FEMALE",
          lastSeenAt: new Date("2026-07-17T12:00:00.000Z"),
        }),
        personFixture(o2, {
          gender: "FEMALE",
          lastSeenAt: new Date("2026-07-17T10:00:00.000Z"),
          interests: [],
        }),
        personFixture(o1, {
          gender: "FEMALE",
          lastSeenAt: new Date("2026-07-17T09:00:00.000Z"),
          interests: [{ tag: { slug: "travel" } }],
        }),
      ]);

      const service = new FeedService(
        repository,
        new FeedCursorCodec(config.JWT_ACCESS_SECRET),
        config,
      );

      const page1 = await service.getOnlinePeoplePage({ viewerId, limit: 1 });
      expect((page1.items as Array<{ id: string }>).map((u) => u.id)).toEqual([
        o1,
      ]);
      expect(page1.hasMore).toBe(true);
      expect(page1.nextCursor).toEqual(expect.any(String));

      const page2 = await service.getOnlinePeoplePage({
        viewerId,
        limit: 2,
        cursor: page1.nextCursor!,
      });
      expect((page2.items as Array<{ id: string }>).map((u) => u.id)).toEqual([
        o2,
        r1,
      ]);
      expect(page2.hasMore).toBe(true);

      const page3 = await service.getOnlinePeoplePage({
        viewerId,
        limit: 2,
        cursor: page2.nextCursor!,
      });
      expect((page3.items as Array<{ id: string }>).map((u) => u.id)).toEqual([
        r2,
      ]);
      expect(page3.hasMore).toBe(false);
      expect(page3.nextCursor).toBeNull();
    } finally {
      markUserOffline(o1);
      markUserOffline(o2);
    }
  });

  it("enforces blocked, reported, private, and hidden-online exclusions in PrismaFeedRepository.getOnlinePeople", async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const repo = new PrismaFeedRepository({
      user: { findMany },
    } as never);

    await repo.getOnlinePeople(
      "00000000-0000-4000-8000-000000000501",
      new Date("2026-07-17T00:00:00.000Z"),
      [],
      { genders: ["FEMALE"] },
    );

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          AND: expect.arrayContaining([
            expect.objectContaining({
              status: "ACTIVE",
              deletedAt: null,
              blocksInitiated: {
                none: { blockedId: "00000000-0000-4000-8000-000000000501" },
              },
              blocksReceived: {
                none: { blockerId: "00000000-0000-4000-8000-000000000501" },
              },
            }),
            { id: { not: "00000000-0000-4000-8000-000000000501" } },
            { hideOnline: false },
            { isPrivateAccount: false },
            {
              reportsAgainst: {
                none: { reporterId: "00000000-0000-4000-8000-000000000501" },
              },
            },
            { gender: { in: ["FEMALE"] } },
          ]),
        },
      }),
    );
  });

  it("falls back to wider recent window when 1h online pool is empty and deduplicates profiles", async () => {
    const repository = createRepository();
    repository.getViewerGender = vi.fn().mockResolvedValue("MALE");

    const viewerId = "00000000-0000-4000-8000-000000000301";
    const recentFemaleId = "00000000-0000-4000-8000-000000000310";

    vi.mocked(repository.getOnlinePeople)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        personFixture(recentFemaleId, {
          gender: "FEMALE",
          lastSeenAt: new Date("2026-07-15T10:00:00.000Z"),
        }),
        personFixture(recentFemaleId, {
          gender: "FEMALE",
          lastSeenAt: new Date("2026-07-15T10:00:00.000Z"),
        }),
      ]);

    const service = new FeedService(
      repository,
      new FeedCursorCodec(config.JWT_ACCESS_SECRET),
      config,
    );
    const items = (await service.listOnlinePeople(viewerId)) as Array<{
      id: string;
    }>;
    expect(repository.getOnlinePeople).toHaveBeenCalledTimes(2);
    expect(items.map((u) => u.id)).toEqual([recentFemaleId]);
  });

  it("includes viewer match and pending-interest state on online profiles", async () => {
    const repository = createRepository();
    const viewerId = "00000000-0000-4000-8000-000000000201";
    const matchedId = "00000000-0000-4000-8000-000000000202";
    repository.getViewerGender = vi.fn().mockResolvedValue("MALE");
    markUserOnline(matchedId);
    vi.mocked(repository.getOnlinePeople).mockResolvedValue([
      personFixture(matchedId, {
        gender: "FEMALE",
        lastSeenAt: new Date(),
        followers: [{ status: "ACTIVE" }],
      }),
    ]);
    repository.getViewerDiscoverRelations = vi.fn().mockResolvedValue(
      new Map([
        [
          matchedId,
          {
            isMatched: true,
            viewerInterestState: "matched",
            conversationId: "00000000-0000-4000-8000-000000000299",
          },
        ],
      ]),
    );

    const service = new FeedService(
      repository,
      new FeedCursorCodec(config.JWT_ACCESS_SECRET),
      config,
    );
    const page = await service.getOnlinePeoplePage({ viewerId, limit: 20 });
    expect(page.items[0]).toMatchObject({
      id: matchedId,
      viewerFollowState: "following",
      isMatched: true,
      viewerInterestState: "matched",
      matchConversationId: "00000000-0000-4000-8000-000000000299",
    });
    markUserOffline(matchedId);
  });
});

function personFixture(
  id: string,
  overrides: Partial<PostAuthorViewRecord> = {},
): PostAuthorViewRecord {
  return {
    id,
    username: `user_${id.slice(-4)}`,
    displayName: `User ${id.slice(-4)}`,
    bio: null,
    ageRange: "AGE_25_28",
    gender: "FEMALE",
    country: "India",
    relationshipGoal: null,
    websiteUrl: null,
    instagramHandle: null,
    isVerifiedBadge: false,
    premiumTier: "FREE",
    isPrivateAccount: false,
    hideAge: false,
    hideCountry: false,
    hideOnline: false,
    lastSeenAt: null,
    followerCount: 0,
    followingCount: 0,
    postCount: 0,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    profilePhoto: null,
    coverPhoto: null,
    interests: [],
    ...overrides,
  };
}

function createRepository(): FeedRepository {
  return {
    getLatest: vi.fn(),
    getFollowing: vi.fn(),
    getTrending: vi.fn(),
    getSuggested: vi.fn(),
    getDiscoverPeople: vi.fn(),
    getOnlinePeople: vi.fn(),
    passProfile: vi.fn(),
    getPassedProfileIds: vi.fn(),
    userExists: vi.fn(),
  };
}

function postFixture(
  sequence: number,
  authorOverrides: Partial<FeedPostRecord["author"]> = {},
): FeedPostRecord {
  const id = `00000000-0000-4000-8000-${sequence.toString().padStart(12, "0")}`;
  return {
    id,
    kind: "THOUGHT",
    body: `Post ${sequence}`,
    likeCount: 1,
    commentCount: 2,
    shareCount: 3,
    saveCount: 4,
    viewCount: 0,
    trendingScore: 10 - sequence,
    createdAt: new Date(`2026-07-${17 - sequence}T00:00:00.000Z`),
    updatedAt: new Date(`2026-07-${17 - sequence}T00:00:00.000Z`),
    author: {
      id: "c9725831-5a9b-451f-bb79-2c5bd5d651d3",
      username: `author_${sequence}`,
      displayName: null,
      bio: null,
      ageRange: "AGE_25_28",
      gender: "OTHER",
      country: "India",
      relationshipGoal: null,
      websiteUrl: null,
      instagramHandle: null,
      isVerifiedBadge: false,
      premiumTier: "FREE",
      isPrivateAccount: false,
      hideAge: false,
      hideCountry: false,
      hideOnline: false,
      lastSeenAt: null,
      followerCount: 0,
      followingCount: 0,
      postCount: 1,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      profilePhoto: {
        id: "a04189bc-c1f2-4da2-bef8-c8289b5ad4a1",
      },
      coverPhoto: null,
      interests: [],
      ...authorOverrides,
    },
    media: [],
    likes: [{ userId: "viewer-id" }],
    saves: [],
  };
}
