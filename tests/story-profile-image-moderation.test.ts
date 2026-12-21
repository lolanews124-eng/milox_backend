import { access, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  MediaKind,
  MediaVisibility,
  OutboxStatus,
  UgcModerationState,
  type OutboxEvent,
  type PrismaClient,
} from "@prisma/client";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../src/config/env.js";
import {
  ImageModerationWorker,
  MEDIA_IMAGE_MODERATION_EVENT,
  STORY_IMAGE_MODERATION_EVENT,
} from "../src/jobs/moderation/image-moderation-worker.js";
import type {
  CreateMediaData,
  MediaRecord,
  MediaRepository,
} from "../src/modules/media/application/ports/media-repository.js";
import { MediaService } from "../src/modules/media/application/services/media-service.js";
import {
  FailClosedImageModerationClient,
  type ImageModerationClient,
} from "../src/modules/moderation/application/image-moderation.js";
import type {
  StoryRecord,
  StoryRepository,
} from "../src/modules/stories/application/ports/story-repository.js";
import { StoryService } from "../src/modules/stories/application/services/story-service.js";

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
  JWT_ACCESS_SECRET: "story-profile-image-moderation-secret",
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
  const repository: MediaRepository = {
    async create(data: CreateMediaData): Promise<MediaRecord> {
      const record: MediaRecord = {
        ...data,
        moderationState: data.moderationState ?? "APPROVED",
        moderationReason: data.moderationReason ?? null,
        deletedAt: null,
        createdAt: new Date(),
      };
      rows.set(record.id, record);
      return record;
    },
    async findPublicById(mediaId: string): Promise<MediaRecord | null> {
      const r = rows.get(mediaId);
      return r &&
        r.visibility === MediaVisibility.PUBLIC &&
        r.moderationState === "APPROVED" &&
        !r.deletedAt
        ? r
        : null;
    },
    async findOwnedById(
      mediaId: string,
      ownerUserId: string,
    ): Promise<MediaRecord | null> {
      const r = rows.get(mediaId);
      return r && r.ownerUserId === ownerUserId && !r.deletedAt ? r : null;
    },
    async findModerationStatus(
      mediaId: string,
      ownerUserId: string,
    ): Promise<MediaRecord | null> {
      const r = rows.get(mediaId);
      return r && r.ownerUserId === ownerUserId ? r : null;
    },
    async findOwnedUnattachedStoryImages(
      mediaIds: string[],
      ownerUserId: string,
    ): Promise<MediaRecord[]> {
      return mediaIds
        .map((id) => rows.get(id))
        .filter(
          (r): r is MediaRecord =>
            Boolean(r) &&
            r!.ownerUserId === ownerUserId &&
            !r!.deletedAt &&
            (r!.kind === MediaKind.STORY_IMAGE ||
              r!.kind === MediaKind.POST_IMAGE),
        );
    },
    async findByIds(mediaIds: string[]): Promise<MediaRecord[]> {
      return mediaIds
        .map((id) => rows.get(id))
        .filter((r): r is MediaRecord => Boolean(r) && !r!.deletedAt);
    },
    async markPublic(mediaId: string, storageKey: string): Promise<void> {
      const r = rows.get(mediaId);
      if (r) {
        r.visibility = MediaVisibility.PUBLIC;
        r.storageKey = storageKey;
        r.moderationState = "APPROVED";
        r.moderationReason = null;
      }
    },
    async markPrivateDeleted(
      mediaIds: string[],
      deletedAt: Date,
      moderation,
    ): Promise<void> {
      for (const id of mediaIds) {
        const r = rows.get(id);
        if (r) {
          r.visibility = MediaVisibility.PRIVATE;
          r.deletedAt = deletedAt;
          if (moderation?.moderationState) {
            r.moderationState = moderation.moderationState;
          }
          if (moderation?.moderationReason !== undefined) {
            r.moderationReason = moderation.moderationReason;
          }
        }
      }
    },
    async hardDelete(mediaId: string): Promise<void> {
      rows.delete(mediaId);
    },
  };
  return { rows, repository };
}

function createStoryRepoMock(mediaRows: Map<string, MediaRecord>): StoryRepository {
  return {
    findOwnedMedia: vi.fn(async (mediaId: string, ownerUserId: string) => {
      const r = mediaRows.get(mediaId);
      return r && r.ownerUserId === ownerUserId && !r.deletedAt
        ? { id: r.id, kind: r.kind, deletedAt: null }
        : null;
    }),
    countActiveByAuthor: vi.fn(async () => 0),
    create: vi.fn(async (data) => ({
      id: "9a3ef1e0-1111-4111-8111-111111111111",
      authorId: data.authorId,
      mediaAssetId: data.mediaAssetId,
      caption: data.caption,
      expiresAt: data.expiresAt,
      createdAt: new Date(),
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
        postCount: 0,
        createdAt: new Date(),
        profilePhoto: null,
        coverPhoto: null,
        interests: [],
      },
      views: [],
      _count: { views: 0 },
    } satisfies StoryRecord)),
    listActive: vi.fn(async () => []),
    findActiveById: vi.fn(async () => null),
    upsertView: vi.fn(),
    softDelete: vi.fn(),
  };
}

describe("StoryService image moderation", () => {
  it("keeps STORY_IMAGE private before moderation and promotes when APPROVED", async () => {
    const uploadRoot = await mkdtemp(path.join(os.tmpdir(), "milox-story-ok-"));
    temporaryDirectories.push(uploadRoot);
    const config = { ...baseConfig, UPLOAD_ROOT: uploadRoot } as AppConfig;
    const store = createInMemoryMedia();
    const media = new MediaService(store.repository, config);

    const staged = (await media.uploadImage(
      authorId,
      "STORY_IMAGE",
      await makePng("#22c55e"),
      { visibility: MediaVisibility.PRIVATE },
    )) as { id: string; url: string | null };
    expect(staged.url).toBeNull();
    await expect(media.resolvePublicMedia(staged.id)).rejects.toMatchObject({
      statusCode: 404,
    });

    const repo = createStoryRepoMock(store.rows);
    const stories = new StoryService(repo, config, {
      media,
      moderationMode: "sync",
      imageModeration: {
        moderateImage: vi.fn().mockResolvedValue({
          decision: "APPROVED",
          confidence: 0.99,
          nsfwScore: 0.01,
        }),
      },
    });

    const result = await stories.create(authorId, { mediaId: staged.id });
    expect(result.moderationStatus).toBe("APPROVED");
    expect(repo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        isHidden: false,
        moderationState: UgcModerationState.APPROVED,
      }),
    );
    await expect(media.resolvePublicMedia(staged.id)).resolves.toMatchObject({
      mimeType: "image/webp",
    });
  });

  it("rejects explicit STORY_IMAGE and deletes uploaded file cleanly", async () => {
    const uploadRoot = await mkdtemp(path.join(os.tmpdir(), "milox-story-rej-"));
    temporaryDirectories.push(uploadRoot);
    const config = { ...baseConfig, UPLOAD_ROOT: uploadRoot } as AppConfig;
    const store = createInMemoryMedia();
    const media = new MediaService(store.repository, config);

    const staged = (await media.uploadImage(
      authorId,
      "STORY_IMAGE",
      await makePng("#ef4444"),
      { visibility: MediaVisibility.PRIVATE },
    )) as { id: string };
    const storedPath = path.resolve(
      uploadRoot,
      store.rows.get(staged.id)!.storageKey,
    );

    const repo = createStoryRepoMock(store.rows);
    const stories = new StoryService(repo, config, {
      media,
      moderationMode: "sync",
      imageModeration: {
        moderateImage: vi.fn().mockResolvedValue({
          decision: "REJECTED",
          confidence: 0.95,
          nsfwScore: 0.95,
        }),
      },
    });

    await expect(
      stories.create(authorId, { mediaId: staged.id }),
    ).rejects.toMatchObject({
      code: "CONTENT_REJECTED",
      statusCode: 422,
    });
    expect(repo.create).not.toHaveBeenCalled();
    expect(store.rows.size).toBe(0);
    await expect(access(storedPath)).rejects.toThrow();
  });

  it("fails closed when moderation is unavailable and deletes story upload", async () => {
    const uploadRoot = await mkdtemp(path.join(os.tmpdir(), "milox-story-err-"));
    temporaryDirectories.push(uploadRoot);
    const config = { ...baseConfig, UPLOAD_ROOT: uploadRoot } as AppConfig;
    const store = createInMemoryMedia();
    const media = new MediaService(store.repository, config);

    const staged = (await media.uploadImage(
      authorId,
      "STORY_IMAGE",
      await makePng("#64748b"),
      { visibility: MediaVisibility.PRIVATE },
    )) as { id: string };
    const storedPath = path.resolve(
      uploadRoot,
      store.rows.get(staged.id)!.storageKey,
    );

    const repo = createStoryRepoMock(store.rows);
    const stories = new StoryService(repo, config, {
      media,
      moderationMode: "sync",
      imageModeration: new FailClosedImageModerationClient(),
    });

    await expect(
      stories.create(authorId, { mediaId: staged.id }),
    ).rejects.toMatchObject({
      code: "MODERATION_UNAVAILABLE",
      statusCode: 503,
    });
    expect(repo.create).not.toHaveBeenCalled();
    await expect(access(storedPath)).rejects.toThrow();
  });

  it("queues story image moderation in async mode and wakes worker", async () => {
    const uploadRoot = await mkdtemp(path.join(os.tmpdir(), "milox-story-async-"));
    temporaryDirectories.push(uploadRoot);
    const config = { ...baseConfig, UPLOAD_ROOT: uploadRoot } as AppConfig;
    const store = createInMemoryMedia();
    const media = new MediaService(store.repository, config);
    const staged = (await media.uploadImage(
      authorId,
      "STORY_IMAGE",
      await makePng("#8b5cf6"),
      { visibility: MediaVisibility.PRIVATE },
    )) as { id: string };

    const wake = vi.fn();
    const repo = createStoryRepoMock(store.rows);
    const stories = new StoryService(repo, config, {
      media,
      moderationMode: "async",
      onModerationQueued: wake,
      imageModeration: { moderateImage: vi.fn() },
    });

    const result = await stories.create(authorId, { mediaId: staged.id });
    expect(result.moderationQueued).toBe(true);
    expect(result.moderationStatus).toBe("PENDING");
    expect(wake).toHaveBeenCalledOnce();
    expect(repo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        isHidden: true,
        moderationState: UgcModerationState.PENDING,
        moderationReason: "image:moderation_queued",
        moderationOutbox: expect.objectContaining({
          eventType: STORY_IMAGE_MODERATION_EVENT,
        }),
      }),
    );
  });
});

describe("Profile & Cover photo moderation", () => {
  it("stages profile photo privately in async mode and returns QUEUED until worker approves", async () => {
    const uploadRoot = await mkdtemp(path.join(os.tmpdir(), "milox-prof-async-"));
    temporaryDirectories.push(uploadRoot);
    const config = { ...baseConfig, UPLOAD_ROOT: uploadRoot } as AppConfig;
    const store = createInMemoryMedia();
    const wake = vi.fn();
    const media = new MediaService(store.repository, config, {
      moderationMode: "async",
      onModerationQueued: wake,
      imageModeration: { moderateImage: vi.fn() },
    });

    const res = await media.uploadModeratedProfileImage(
      authorId,
      MediaKind.PROFILE_PHOTO,
      await makePng("#0ea5e9"),
    );

    expect(res.moderationQueued).toBe(true);
    expect(res.asset.url).toBeNull();
    expect(wake).toHaveBeenCalledOnce();
    const status = await media.getModerationStatus(res.asset.id, authorId);
    expect(status.status).toBe("QUEUED");
    await expect(media.resolvePublicMedia(res.asset.id)).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it("fails closed if moderation is unconfigured for profile photo", async () => {
    const uploadRoot = await mkdtemp(path.join(os.tmpdir(), "milox-prof-err-"));
    temporaryDirectories.push(uploadRoot);
    const config = { ...baseConfig, UPLOAD_ROOT: uploadRoot } as AppConfig;
    const store = createInMemoryMedia();
    const media = new MediaService(store.repository, config, {
      moderationMode: "async",
      imageModeration: new FailClosedImageModerationClient(),
    });

    await expect(
      media.uploadModeratedProfileImage(
        authorId,
        MediaKind.COVER_PHOTO,
        await makePng("#334155"),
      ),
    ).rejects.toMatchObject({
      code: "MODERATION_UNAVAILABLE",
      statusCode: 503,
    });
    expect(store.rows.size).toBe(0);
  });

  it("rejects explicit profile photo in sync mode without saving asset", async () => {
    const uploadRoot = await mkdtemp(path.join(os.tmpdir(), "milox-prof-rej-"));
    temporaryDirectories.push(uploadRoot);
    const config = { ...baseConfig, UPLOAD_ROOT: uploadRoot } as AppConfig;
    const store = createInMemoryMedia();
    const media = new MediaService(store.repository, config, {
      moderationMode: "sync",
      imageModeration: {
        moderateImage: vi.fn().mockResolvedValue({
          decision: "REJECTED",
          confidence: 0.98,
          nsfwScore: 0.98,
        }),
      },
    });

    await expect(
      media.uploadModeratedProfileImage(
        authorId,
        MediaKind.PROFILE_PHOTO,
        await makePng("#ef4444"),
      ),
    ).rejects.toMatchObject({
      code: "CONTENT_REJECTED",
      statusCode: 422,
    });
    expect(store.rows.size).toBe(0);
  });
});

describe("ImageModerationWorker handles stories and profile media sequentially", () => {
  it("approves story and rejects profile photo sequentially", async () => {
    const uploadRoot = await mkdtemp(path.join(os.tmpdir(), "milox-worker-sp-"));
    temporaryDirectories.push(uploadRoot);
    const config = {
      ...baseConfig,
      UPLOAD_ROOT: uploadRoot,
      MILOX_MODERATION_POLL_MS: 50,
    } as AppConfig;
    const store = createInMemoryMedia();
    const media = new MediaService(store.repository, config);

    const storyAsset = (await media.uploadImage(
      authorId,
      "STORY_IMAGE",
      await makePng("#10b981"),
      { visibility: MediaVisibility.PRIVATE, moderationState: "PENDING" },
    )) as { id: string };
    const profileAsset = (await media.uploadImage(
      authorId,
      "PROFILE_PHOTO",
      await makePng("#ef4444"),
      { visibility: MediaVisibility.PRIVATE, moderationState: "PENDING" },
    )) as { id: string };

    const storyId = "33333333-3333-4333-8333-333333333333";
    const storiesMap = new Map<
      string,
      {
        id: string;
        moderationState: UgcModerationState;
        isHidden: boolean;
        deletedAt: Date | null;
        moderationReason: string | null;
      }
    >([
      [
        storyId,
        {
          id: storyId,
          moderationState: UgcModerationState.PENDING,
          isHidden: true,
          deletedAt: null,
          moderationReason: "image:moderation_queued",
        },
      ],
    ]);

    const events: OutboxEvent[] = [
      {
        id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1",
        eventType: STORY_IMAGE_MODERATION_EVENT,
        aggregateType: "story",
        aggregateId: storyId,
        payload: { storyId, authorId, mediaId: storyAsset.id },
        status: OutboxStatus.PENDING,
        attempts: 0,
        availableAt: new Date(),
        processedAt: null,
        lastError: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2",
        eventType: MEDIA_IMAGE_MODERATION_EVENT,
        aggregateType: "media",
        aggregateId: profileAsset.id,
        payload: {
          mediaId: profileAsset.id,
          ownerUserId: authorId,
          kind: "PROFILE_PHOTO",
        },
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
      story: {
        findFirst: vi.fn(async ({ where }: { where: { id: string } }) => storiesMap.get(where.id) ?? null),
        updateMany: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const s = storiesMap.get(where.id);
          if (!s) return { count: 0 };
          Object.assign(s, data);
          return { count: 1 };
        }),
      },
      mediaAsset: {
        findFirst: vi.fn(async ({ where }: { where: { id: string } }) => store.rows.get(where.id) ?? null),
        updateMany: vi.fn(),
      },
      outboxEvent: {
        update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const e = events.find((x) => x.id === where.id);
          if (e) Object.assign(e, data);
          return e;
        }),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
    } as unknown as PrismaClient;

    const moderateImage: ImageModerationClient["moderateImage"] = vi.fn(
      async ({ filename }) =>
        filename.startsWith(storyAsset.id)
          ? { decision: "APPROVED" as const, confidence: 0.99, nsfwScore: 0.01 }
          : { decision: "REJECTED" as const, confidence: 0.94, nsfwScore: 0.94 },
    );

    const worker = new ImageModerationWorker(dbMock, media, { moderateImage }, config);
    await worker.tick();

    expect(storiesMap.get(storyId)?.moderationState).toBe("APPROVED");
    expect(storiesMap.get(storyId)?.isHidden).toBe(false);
    await expect(media.resolvePublicMedia(storyAsset.id)).resolves.toMatchObject({
      mimeType: "image/webp",
    });

    const profileStatus = await media.getModerationStatus(
      profileAsset.id,
      authorId,
    );
    expect(profileStatus.status).toBe("REJECTED");
    await expect(
      media.resolvePublicMedia(profileAsset.id),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it("does not publish a story that expired while pending and auto-applies approved profile photo", async () => {
    const uploadRoot = await mkdtemp(path.join(os.tmpdir(), "milox-worker-async-"));
    temporaryDirectories.push(uploadRoot);
    const config = {
      ...baseConfig,
      UPLOAD_ROOT: uploadRoot,
      MILOX_MODERATION_POLL_MS: 50,
    } as AppConfig;
    const store = createInMemoryMedia();
    const media = new MediaService(store.repository, config);

    const expiredStoryAsset = (await media.uploadImage(
      authorId,
      "STORY_IMAGE",
      await makePng("#22c55e"),
      {
        visibility: MediaVisibility.PRIVATE,
        moderationState: "PENDING",
        moderationReason: "image:moderation_queued",
      },
    )) as { id: string };
    const approvedAvatarAsset = (await media.uploadImage(
      authorId,
      "PROFILE_PHOTO",
      await makePng("#0ea5e9"),
      {
        visibility: MediaVisibility.PRIVATE,
        moderationState: "PENDING",
        moderationReason: "image:moderation_queued",
      },
    )) as { id: string };

    const expiredStoryId = "44444444-4444-4444-8444-444444444444";
    const storiesMap = new Map<
      string,
      {
        id: string;
        expiresAt: Date;
        moderationState: UgcModerationState;
        isHidden: boolean;
        deletedAt: Date | null;
        moderationReason: string | null;
      }
    >([
      [
        expiredStoryId,
        {
          id: expiredStoryId,
          expiresAt: new Date(Date.now() - 60_000),
          moderationState: UgcModerationState.PENDING,
          isHidden: true,
          deletedAt: null,
          moderationReason: "image:moderation_queued",
        },
      ],
    ]);

    const userRow = {
      id: authorId,
      profilePhotoMediaId: null as string | null,
      coverPhotoMediaId: null as string | null,
      profilePhoto: null as { id: string; createdAt: Date } | null,
      coverPhoto: null as { id: string; createdAt: Date } | null,
    };
    const notifications: unknown[] = [];

    const events: OutboxEvent[] = [
      {
        id: "cccccccc-cccc-4ccc-8ccc-ccccccccccc1",
        eventType: STORY_IMAGE_MODERATION_EVENT,
        aggregateType: "story",
        aggregateId: expiredStoryId,
        payload: { storyId: expiredStoryId, authorId, mediaId: expiredStoryAsset.id },
        status: OutboxStatus.PENDING,
        attempts: 0,
        availableAt: new Date(),
        processedAt: null,
        lastError: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: "cccccccc-cccc-4ccc-8ccc-ccccccccccc2",
        eventType: MEDIA_IMAGE_MODERATION_EVENT,
        aggregateType: "media",
        aggregateId: approvedAvatarAsset.id,
        payload: {
          mediaId: approvedAvatarAsset.id,
          ownerUserId: authorId,
          kind: "PROFILE_PHOTO",
        },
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
      story: {
        findFirst: vi.fn(async ({ where }: { where: { id: string } }) => storiesMap.get(where.id) ?? null),
        updateMany: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const s = storiesMap.get(where.id);
          if (!s) return { count: 0 };
          Object.assign(s, data);
          return { count: 1 };
        }),
      },
      mediaAsset: {
        findFirst: vi.fn(async ({ where }: { where: { id: string } }) => store.rows.get(where.id) ?? null),
        updateMany: vi.fn(),
      },
      user: {
        findFirst: vi.fn(async ({ where }: { where: { id: string } }) => (where.id === authorId ? userRow : null)),
        update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          Object.assign(userRow, data);
          return userRow;
        }),
      },
      notification: {
        create: vi.fn(async ({ data }: { data: unknown }) => {
          notifications.push(data);
          return data;
        }),
      },
      outboxEvent: {
        update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const e = events.find((x) => x.id === where.id);
          if (e) Object.assign(e, data);
          return e;
        }),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
    } as unknown as PrismaClient;

    const moderateImage: ImageModerationClient["moderateImage"] = vi.fn().mockResolvedValue({
      decision: "APPROVED",
      confidence: 0.99,
      nsfwScore: 0.01,
    });

    const worker = new ImageModerationWorker(dbMock, media, { moderateImage }, config);
    await worker.tick();

    // Expired story must never become public or approved; media stays discarded.
    expect(storiesMap.get(expiredStoryId)?.isHidden).toBe(true);
    expect(storiesMap.get(expiredStoryId)?.moderationReason).toBe("story:expired_while_pending");
    await expect(media.resolvePublicMedia(expiredStoryAsset.id)).rejects.toMatchObject({ statusCode: 404 });

    // Background profile photo approval auto-attaches user.profilePhotoMediaId and notifies owner.
    expect(userRow.profilePhotoMediaId).toBe(approvedAvatarAsset.id);
    await expect(media.resolvePublicMedia(approvedAvatarAsset.id)).resolves.toMatchObject({
      mimeType: "image/webp",
    });
    expect(notifications.length).toBe(1);
  });
});
