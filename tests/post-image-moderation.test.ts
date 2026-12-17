import { access, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  OutboxStatus,
  MediaVisibility,
  UgcModerationState,
  type OutboxEvent,
  type PrismaClient,
} from "@prisma/client";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../src/config/env.js";
import {
  ImageModerationWorker,
  POST_IMAGE_MODERATION_EVENT,
} from "../src/jobs/moderation/image-moderation-worker.js";
import { FeedCursorCodec } from "../src/modules/feed/application/services/feed-cursor.js";
import type {
  CreateMediaData,
  MediaRecord,
  MediaRepository,
} from "../src/modules/media/application/ports/media-repository.js";
import { MediaService } from "../src/modules/media/application/services/media-service.js";
import {
  FailClosedImageModerationClient,
  ModerationUnavailableError,
  type ImageModerationClient,
} from "../src/modules/moderation/application/image-moderation.js";
import { MiloxModerationClient } from "../src/modules/moderation/infrastructure/milox-moderation-client.js";
import type { PostRepository } from "../src/modules/posts/application/ports/post-repository.js";
import type { PostViewRecord } from "../src/modules/posts/application/post-view.js";
import { PostService } from "../src/modules/posts/application/services/post-service.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    temporaryDirectories.splice(0).map((dir) =>
      rm(dir, { recursive: true, force: true }),
    ),
  );
});

const authorId = "8b4dd0d9-7a0d-4d75-a4ad-cb1ca37924e9";
const baseConfig = {
  API_PUBLIC_URL: "http://localhost:3001",
  JWT_ACCESS_SECRET: "post-image-moderation-secret-32-chars",
  POST_COOLDOWN_SECONDS: 45,
  POST_BURST_LIMIT: 5,
  POST_BURST_WINDOW_SECONDS: 600,
  POST_HOURLY_LIMIT: 20,
  POST_DUPLICATE_WINDOW_SECONDS: 3600,
} as AppConfig;

async function makePng(color = "#3b82f6"): Promise<Buffer> {
  return sharp({
    create: { width: 48, height: 48, channels: 3, background: color },
  })
    .png()
    .toBuffer();
}

function createInMemoryMedia() {
  const rows = new Map<string, MediaRecord>();
  const attached = new Set<string>();
  const repository: MediaRepository = {
    async create(data: CreateMediaData): Promise<MediaRecord> {
      const record: MediaRecord = {
        ...data,
        createdAt: new Date(),
      };
      rows.set(record.id, record);
      return record;
    },
    async findPublicById(mediaId: string): Promise<MediaRecord | null> {
      const r = rows.get(mediaId);
      return r && r.visibility === "PUBLIC" ? r : null;
    },
    async findOwnedById(
      mediaId: string,
      ownerUserId: string,
    ): Promise<MediaRecord | null> {
      const r = rows.get(mediaId);
      return r && r.ownerUserId === ownerUserId ? r : null;
    },
    async findOwnedUnattachedPostImages(
      mediaIds: string[],
      ownerUserId: string,
    ): Promise<MediaRecord[]> {
      return mediaIds
        .map((id) => rows.get(id))
        .filter(
          (r): r is MediaRecord =>
            Boolean(r) &&
            r!.ownerUserId === ownerUserId &&
            r!.kind === "POST_IMAGE" &&
            !attached.has(r!.id),
        );
    },
    async findByIds(mediaIds: string[]): Promise<MediaRecord[]> {
      return mediaIds
        .map((id) => rows.get(id))
        .filter((r): r is MediaRecord => Boolean(r));
    },
    async markPublic(mediaId: string, storageKey: string): Promise<void> {
      const r = rows.get(mediaId);
      if (r) {
        r.visibility = "PUBLIC";
        r.storageKey = storageKey;
      }
    },
    async hardDelete(mediaId: string): Promise<void> {
      rows.delete(mediaId);
    },
  };
  return { rows, attached, repository };
}

function createPostRepositoryMock(): PostRepository {
  return {
    create: vi.fn(async (data) => ({
      replayed: false,
      post: {
        id: "b9e27322-a92d-4b13-8ddc-3849a3b09a5a",
        kind: "STANDARD",
        body: data.body,
        likeCount: 0,
        commentCount: 0,
        shareCount: 0,
        saveCount: 0,
        viewCount: 0,
        trendingScore: 0,
        isHidden: data.isHidden ?? false,
        moderationState: data.moderationState ?? "APPROVED",
        createdAt: new Date(),
        updatedAt: new Date(),
        author: {
          id: authorId,
          username: "alice",
          displayName: "Alice",
          bio: null,
          ageRange: "AGE_25_28",
          gender: "FEMALE",
          country: "IN",
          relationshipGoal: null,
          websiteUrl: null,
          instagramHandle: null,
          isVerifiedBadge: false,
          premiumTier: "FREE",
          isPrivateAccount: false,
          hideAge: false,
          hideCountry: false,
          followerCount: 0,
          followingCount: 0,
          postCount: 1,
          createdAt: new Date(),
          profilePhoto: null,
          coverPhoto: null,
          interests: [],
        },
        media: data.mediaIds.map((id: string, sortOrder: number) => ({
          sortOrder,
          mediaAsset: {
            id,
            kind: "POST_IMAGE",
            mimeType: "image/webp",
            width: 48,
            height: 48,
            blurHash: null,
            createdAt: new Date(),
          },
        })),
        likes: [],
        saves: [],
      } satisfies PostViewRecord,
    })),
    getPostingSpamSnapshot: vi.fn().mockResolvedValue({
      lastCreatedAt: null,
      burstCount: 0,
      hourlyCount: 0,
      hasDuplicateBody: false,
    }),
    createProfileUpdatePost: vi.fn(),
    findVisible: vi.fn(),
    listByUsername: vi.fn(),
    listSaved: vi.fn(),
    listTrendingHashtags: vi.fn(),
    searchHashtags: vi.fn(),
    findHashtag: vi.fn(),
    listByHashtag: vi.fn(),
    update: vi.fn(),
    softDelete: vi.fn(),
    like: vi.fn(),
    unlike: vi.fn(),
    save: vi.fn(),
    unsave: vi.fn(),
    share: vi.fn(),
    recordView: vi.fn(),
    report: vi.fn(),
  };
}

describe("MiloxModerationClient & FailClosed", () => {
  it("fails closed when moderation URL or API key is unconfigured", async () => {
    const client = new FailClosedImageModerationClient();
    await expect(client.moderateImage()).rejects.toBeInstanceOf(
      ModerationUnavailableError,
    );
  });

  it("fails closed on upstream HTTP error or malformed payload", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 502,
        json: async () => ({}),
      }),
    );
    const client = new MiloxModerationClient({
      baseUrl: "http://127.0.0.1:8080",
      apiKey: "test-key",
      timeoutMs: 5000,
      policy: "balanced",
    });

    await expect(
      client.moderateImage({
        bytes: Buffer.from([1, 2, 3]),
        mimeType: "image/webp",
        filename: "test.webp",
      }),
    ).rejects.toBeInstanceOf(ModerationUnavailableError);

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ verdict: "sfw" }),
      }),
    );

    await expect(
      client.moderateImage({
        bytes: Buffer.from([1, 2, 3]),
        mimeType: "image/webp",
        filename: "test.webp",
      }),
    ).rejects.toBeInstanceOf(ModerationUnavailableError);
  });
});

describe("PostService Create Post Image Moderation", () => {
  it("stages POST_IMAGE privately and promotes to public only when APPROVED", async () => {
    const uploadRoot = await mkdtemp(path.join(os.tmpdir(), "milox-post-ok-"));
    temporaryDirectories.push(uploadRoot);
    const config = { ...baseConfig, UPLOAD_ROOT: uploadRoot } as AppConfig;
    const store = createInMemoryMedia();
    const media = new MediaService(store.repository, config);

    const staged = (await media.uploadImage(
      authorId,
      "POST_IMAGE",
      await makePng("#22c55e"),
      { visibility: MediaVisibility.PRIVATE },
    )) as { id: string; url: string | null };

    expect(staged.url).toBeNull();
    await expect(media.resolvePublicMedia(staged.id)).rejects.toMatchObject({
      code: "MEDIA_NOT_FOUND",
      statusCode: 404,
    });

    const imageModeration: ImageModerationClient = {
      moderateImage: vi.fn().mockResolvedValue({
        decision: "APPROVED",
        confidence: 0.99,
        nsfwScore: 0.01,
      }),
    };
    const postRepo = createPostRepositoryMock();
    const service = new PostService(
      postRepo,
      new FeedCursorCodec(baseConfig.JWT_ACCESS_SECRET),
      config,
      { media, imageModeration, moderationMode: "sync" },
    );

    const result = await service.create(authorId, {
      body: "Safe park photo",
      mediaIds: [staged.id],
    });

    expect(result.moderationStatus).toBe("APPROVED");
    expect(postRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        moderationState: UgcModerationState.APPROVED,
        isHidden: false,
      }),
    );
    const resolved = await media.resolvePublicMedia(staged.id);
    expect(resolved.mimeType).toBe("image/webp");
  });

  it("rejects multi-image post if any image is REJECTED and cleans up all uploaded files", async () => {
    const uploadRoot = await mkdtemp(path.join(os.tmpdir(), "milox-post-rej-"));
    temporaryDirectories.push(uploadRoot);
    const config = { ...baseConfig, UPLOAD_ROOT: uploadRoot } as AppConfig;
    const store = createInMemoryMedia();
    const media = new MediaService(store.repository, config);

    const safeAsset = (await media.uploadImage(
      authorId,
      "POST_IMAGE",
      await makePng("#0ea5e9"),
      { visibility: MediaVisibility.PRIVATE },
    )) as { id: string };
    const badAsset = (await media.uploadImage(
      authorId,
      "POST_IMAGE",
      await makePng("#ef4444"),
      { visibility: MediaVisibility.PRIVATE },
    )) as { id: string };

    const safePath = path.resolve(
      uploadRoot,
      store.rows.get(safeAsset.id)!.storageKey,
    );
    const badPath = path.resolve(
      uploadRoot,
      store.rows.get(badAsset.id)!.storageKey,
    );

    const moderateImage = vi
      .fn()
      .mockResolvedValueOnce({
        decision: "APPROVED",
        confidence: 0.99,
        nsfwScore: 0.01,
      })
      .mockResolvedValueOnce({
        decision: "REJECTED",
        confidence: 0.95,
        nsfwScore: 0.95,
      });

    const postRepo = createPostRepositoryMock();
    const service = new PostService(
      postRepo,
      new FeedCursorCodec(baseConfig.JWT_ACCESS_SECRET),
      config,
      { media, imageModeration: { moderateImage }, moderationMode: "sync" },
    );

    await expect(
      service.create(authorId, {
        body: "Multi photo",
        mediaIds: [safeAsset.id, badAsset.id],
      }),
    ).rejects.toMatchObject({
      code: "CONTENT_REJECTED",
      statusCode: 422,
    });

    expect(moderateImage).toHaveBeenCalledTimes(2);
    expect(postRepo.create).not.toHaveBeenCalled();
    expect(store.rows.size).toBe(0);
    await expect(access(safePath)).rejects.toThrow();
    await expect(access(badPath)).rejects.toThrow();
  });

  it("holds post as PENDING and keeps images PRIVATE when MANUAL_REVIEW is returned", async () => {
    const uploadRoot = await mkdtemp(path.join(os.tmpdir(), "milox-post-rev-"));
    temporaryDirectories.push(uploadRoot);
    const config = { ...baseConfig, UPLOAD_ROOT: uploadRoot } as AppConfig;
    const store = createInMemoryMedia();
    const media = new MediaService(store.repository, config);

    const asset = (await media.uploadImage(
      authorId,
      "POST_IMAGE",
      await makePng("#f59e0b"),
      { visibility: MediaVisibility.PRIVATE },
    )) as { id: string };

    const postRepo = createPostRepositoryMock();
    const service = new PostService(
      postRepo,
      new FeedCursorCodec(baseConfig.JWT_ACCESS_SECRET),
      config,
      {
        media,
        moderationMode: "sync",
        imageModeration: {
          moderateImage: vi.fn().mockResolvedValue({
            decision: "MANUAL_REVIEW",
            confidence: 0.41,
            nsfwScore: 0.25,
          }),
        },
      },
    );

    const result = await service.create(authorId, {
      body: "Borderline image",
      mediaIds: [asset.id],
    });

    expect(result.moderationStatus).toBe("PENDING");
    expect(result.warning).toBe("Post submitted for admin review.");
    expect(postRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        moderationState: UgcModerationState.PENDING,
        isHidden: true,
      }),
    );
    await expect(media.resolvePublicMedia(asset.id)).rejects.toMatchObject({
      code: "MEDIA_NOT_FOUND",
      statusCode: 404,
    });
  });

  it("fails closed with 503 and cleans up uploads when moderation service is unavailable", async () => {
    const uploadRoot = await mkdtemp(path.join(os.tmpdir(), "milox-post-err-"));
    temporaryDirectories.push(uploadRoot);
    const config = { ...baseConfig, UPLOAD_ROOT: uploadRoot } as AppConfig;
    const store = createInMemoryMedia();
    const media = new MediaService(store.repository, config);

    const asset = (await media.uploadImage(
      authorId,
      "POST_IMAGE",
      await makePng("#64748b"),
      { visibility: MediaVisibility.PRIVATE },
    )) as { id: string };
    const storedPath = path.resolve(
      uploadRoot,
      store.rows.get(asset.id)!.storageKey,
    );

    const postRepo = createPostRepositoryMock();
    const service = new PostService(
      postRepo,
      new FeedCursorCodec(baseConfig.JWT_ACCESS_SECRET),
      config,
      {
        media,
        moderationMode: "sync",
        imageModeration: new FailClosedImageModerationClient(),
      },
    );

    await expect(
      service.create(authorId, {
        body: "Will not publish without moderation",
        mediaIds: [asset.id],
      }),
    ).rejects.toMatchObject({
      code: "MODERATION_UNAVAILABLE",
      statusCode: 503,
    });

    expect(postRepo.create).not.toHaveBeenCalled();
    expect(store.rows.size).toBe(0);
    await expect(access(storedPath)).rejects.toThrow();
  });

  it("enqueues concurrency-1 background moderation job when mode is async and wakes worker", async () => {
    const uploadRoot = await mkdtemp(path.join(os.tmpdir(), "milox-post-async-"));
    temporaryDirectories.push(uploadRoot);
    const config = { ...baseConfig, UPLOAD_ROOT: uploadRoot } as AppConfig;
    const store = createInMemoryMedia();
    const media = new MediaService(store.repository, config);

    const staged = (await media.uploadImage(
      authorId,
      "POST_IMAGE",
      await makePng("#8b5cf6"),
      { visibility: MediaVisibility.PRIVATE },
    )) as { id: string };

    const wakeSpy = vi.fn();
    const postRepo = createPostRepositoryMock();
    const service = new PostService(
      postRepo,
      new FeedCursorCodec(baseConfig.JWT_ACCESS_SECRET),
      config,
      {
        media,
        moderationMode: "async",
        onModerationQueued: wakeSpy,
        imageModeration: { moderateImage: vi.fn() },
      },
    );

    const res = await service.create(authorId, {
      body: "Async queued photo",
      mediaIds: [staged.id],
    });

    expect(res.moderationStatus).toBe("PENDING");
    expect(res.moderationQueued).toBe(true);
    expect(wakeSpy).toHaveBeenCalledOnce();
    expect(postRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        moderationState: UgcModerationState.PENDING,
        isHidden: true,
        moderationReason: "image:moderation_queued",
        moderationOutbox: expect.objectContaining({
          eventType: POST_IMAGE_MODERATION_EVENT,
        }),
      }),
    );
    await expect(media.resolvePublicMedia(staged.id)).rejects.toMatchObject({
      statusCode: 404,
    });
  });
});

describe("ImageModerationWorker concurrency-1 background queue", () => {
  it("processes jobs strictly sequentially (concurrency = 1) and never runs tiled inference in parallel", async () => {
    const uploadRoot = await mkdtemp(path.join(os.tmpdir(), "milox-worker-"));
    temporaryDirectories.push(uploadRoot);
    const config = {
      ...baseConfig,
      UPLOAD_ROOT: uploadRoot,
      MILOX_MODERATION_POLL_MS: 50,
    } as AppConfig;
    const store = createInMemoryMedia();
    const media = new MediaService(store.repository, config);

    const a1 = (await media.uploadImage(authorId, "POST_IMAGE", await makePng("#10b981"), {
      visibility: MediaVisibility.PRIVATE,
    })) as { id: string };
    const a2 = (await media.uploadImage(authorId, "POST_IMAGE", await makePng("#ef4444"), {
      visibility: MediaVisibility.PRIVATE,
    })) as { id: string };

    const posts = new Map<string, { id: string; authorId: string; moderationState: UgcModerationState; isHidden: boolean; deletedAt: Date | null; moderationReason: string | null }>([
      ["11111111-1111-4111-8111-111111111111", { id: "11111111-1111-4111-8111-111111111111", authorId, moderationState: UgcModerationState.PENDING, isHidden: true, deletedAt: null, moderationReason: "image:moderation_queued" }],
      ["22222222-2222-4222-8222-222222222222", { id: "22222222-2222-4222-8222-222222222222", authorId, moderationState: UgcModerationState.PENDING, isHidden: true, deletedAt: null, moderationReason: "image:moderation_queued" }],
    ]);

    const events: OutboxEvent[] = [
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
        eventType: POST_IMAGE_MODERATION_EVENT,
        aggregateType: "post",
        aggregateId: "11111111-1111-4111-8111-111111111111",
        payload: { postId: "11111111-1111-4111-8111-111111111111", authorId, mediaIds: [a1.id], textPending: false, textReason: null },
        status: OutboxStatus.PENDING,
        attempts: 0,
        availableAt: new Date(),
        processedAt: null,
        lastError: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
        eventType: POST_IMAGE_MODERATION_EVENT,
        aggregateType: "post",
        aggregateId: "22222222-2222-4222-8222-222222222222",
        payload: { postId: "22222222-2222-4222-8222-222222222222", authorId, mediaIds: [a2.id], textPending: false, textReason: null },
        status: OutboxStatus.PENDING,
        attempts: 0,
        availableAt: new Date(),
        processedAt: null,
        lastError: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];

    const dbMock = {
      $queryRaw: vi.fn(async () => {
        const next = events.find((e) => e.status === OutboxStatus.PENDING);
        if (!next) return [];
        next.status = OutboxStatus.PROCESSING;
        next.attempts += 1;
        return [next];
      }),
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(dbMock)),
      post: {
        findFirst: vi.fn(async ({ where }: { where: { id: string } }) => posts.get(where.id) ?? null),
        updateMany: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const p = posts.get(where.id);
          if (!p) return { count: 0 };
          Object.assign(p, data);
          return { count: 1 };
        }),
      },
      user: { updateMany: vi.fn(async () => ({ count: 1 })) },
      outboxEvent: {
        update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const e = events.find((x) => x.id === where.id);
          if (e) Object.assign(e, data);
          return e;
        }),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
    } as unknown as PrismaClient;

    let active = 0;
    let maxActive = 0;
    const moderateImage = vi.fn(async ({ filename }: { filename: string }) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 20));
      active -= 1;
      return filename.startsWith(a1.id)
        ? { decision: "APPROVED" as const, confidence: 0.99, nsfwScore: 0.01 }
        : { decision: "REJECTED" as const, confidence: 0.92, nsfwScore: 0.92 };
    });

    const worker = new ImageModerationWorker(dbMock, media, { moderateImage }, config);
    // Simulate overlapping wakes — worker must serialize them strictly to concurrency 1.
    await Promise.all([worker.tick(), worker.tick()]);

    expect(maxActive).toBe(1);
    expect(moderateImage).toHaveBeenCalledTimes(2);
    expect(posts.get("11111111-1111-4111-8111-111111111111")?.moderationState).toBe("APPROVED");
    expect(posts.get("11111111-1111-4111-8111-111111111111")?.isHidden).toBe(false);
    expect(posts.get("22222222-2222-4222-8222-222222222222")?.moderationState).toBe("REJECTED");
    expect(posts.get("22222222-2222-4222-8222-222222222222")?.isHidden).toBe(true);
    await expect(media.resolvePublicMedia(a1.id)).resolves.toMatchObject({ mimeType: "image/webp" });
    await expect(media.resolvePublicMedia(a2.id)).rejects.toMatchObject({ statusCode: 404 });
  });
});
