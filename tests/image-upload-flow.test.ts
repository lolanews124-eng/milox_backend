import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  MediaKind,
  MediaVisibility,
  type PostKind,
  type PrismaClient,
} from "@prisma/client";
import express from "express";
import sharp from "sharp";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../src/config/env.js";
import type {
  CreateMediaData,
  MediaIdempotencyRecord,
  MediaRecord,
  MediaRepository,
} from "../src/modules/media/application/ports/media-repository.js";
import { MediaService } from "../src/modules/media/application/services/media-service.js";
import { MediaController } from "../src/modules/media/presentation/media-controller.js";
import { createMediaRouter } from "../src/modules/media/presentation/media-router.js";
import { FeedCursorCodec } from "../src/modules/feed/application/services/feed-cursor.js";
import type { PostRepository } from "../src/modules/posts/application/ports/post-repository.js";
import { PostService } from "../src/modules/posts/application/services/post-service.js";
import type { StoryRepository } from "../src/modules/stories/application/ports/story-repository.js";
import { StoryService } from "../src/modules/stories/application/services/story-service.js";
import { errorHandler } from "../src/shared/http/error-handler.js";
import { requestId } from "../src/shared/http/request-id.js";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

const ownerId = "8b4dd0d9-7a0d-4d75-a4ad-cb1ca37924e9";
const key1 = "4c960e9a-592a-41e0-9942-2589f5dd0894";
const key2 = "5c960e9a-592a-41e0-9942-2589f5dd0895";

const baseConfig = {
  API_PUBLIC_URL: "http://localhost:3001",
  JWT_ACCESS_SECRET: "image-upload-flow-test-secret-0123456789",
} as AppConfig;

async function makePng(color = "#ec4899"): Promise<Buffer> {
  return sharp({
    create: { width: 64, height: 64, channels: 3, background: color },
  })
    .png()
    .toBuffer();
}

function createInMemoryMediaStore() {
  const rows = new Map<string, MediaRecord>();
  const idemp = new Map<string, MediaIdempotencyRecord>();

  const repository: MediaRepository = {
    create(data: CreateMediaData): Promise<MediaRecord> {
      const { moderationOutbox, idempotency, ...asset } = data;
      void moderationOutbox;
      if (idempotency) {
        const k = `${asset.ownerUserId}:${idempotency.scope}:${idempotency.key}`;
        if (idemp.has(k)) {
          return Promise.reject(new Error("duplicate idempotency key"));
        }
        idemp.set(k, {
          requestHash: idempotency.requestHash,
          resourceId: asset.id,
        });
      }
      const record: MediaRecord = {
        ...asset,
        moderationState: asset.moderationState ?? "APPROVED",
        moderationReason: asset.moderationReason ?? null,
        deletedAt: null,
        createdAt: new Date(),
      };
      rows.set(record.id, record);
      return Promise.resolve(record);
    },
    findPublicById(mediaId: string): Promise<MediaRecord | null> {
      const r = rows.get(mediaId);
      return Promise.resolve(
        r &&
          r.visibility === MediaVisibility.PUBLIC &&
          r.moderationState === "APPROVED" &&
          !r.deletedAt
          ? r
          : null,
      );
    },
    findOwnedById(
      mediaId: string,
      ownerUserId: string,
    ): Promise<MediaRecord | null> {
      const r = rows.get(mediaId);
      return Promise.resolve(
        r && r.ownerUserId === ownerUserId && !r.deletedAt ? r : null,
      );
    },
    findByIds(mediaIds: string[]): Promise<MediaRecord[]> {
      return Promise.resolve(
        mediaIds
          .map((id) => rows.get(id))
          .filter((r): r is MediaRecord => Boolean(r) && !r!.deletedAt),
      );
    },
    findOwnedUnattachedPostImages(
      mediaIds: string[],
      ownerUserId: string,
    ): Promise<MediaRecord[]> {
      return Promise.resolve(
        mediaIds
          .map((id) => rows.get(id))
          .filter(
            (r): r is MediaRecord =>
              Boolean(r) &&
              !r!.deletedAt &&
              r!.ownerUserId === ownerUserId &&
              r!.kind === MediaKind.POST_IMAGE,
          ),
      );
    },
    findOwnedUnattachedStoryImages(
      mediaIds: string[],
      ownerUserId: string,
    ): Promise<MediaRecord[]> {
      return Promise.resolve(
        mediaIds
          .map((id) => rows.get(id))
          .filter(
            (r): r is MediaRecord =>
              Boolean(r) &&
              !r!.deletedAt &&
              r!.ownerUserId === ownerUserId &&
              (r!.kind === MediaKind.STORY_IMAGE ||
                r!.kind === MediaKind.POST_IMAGE),
          ),
      );
    },
    findIdempotencyRecord(userId, scope, key) {
      return Promise.resolve(idemp.get(`${userId}:${scope}:${key}`) ?? null);
    },
    hardDelete(mediaId: string): Promise<void> {
      rows.delete(mediaId);
      return Promise.resolve();
    },
  };

  return { rows, repository };
}

function buildTestApp(service: MediaService) {
  const app = express();
  app.use(requestId);
  app.use(express.json());
  const controller = new MediaController(service);
  app.use(
    "/api/v1/media",
    createMediaRouter(
      controller,
      (req, _res, next) => {
        req.auth = { userId: ownerId, role: "USER", emailVerified: true };
        next();
      },
      (_req, _res, next) => next(),
    ),
  );
  app.use(errorHandler);
  return app;
}

describe("Direct image upload flows (without NSFW moderation)", () => {
  it("uploads profile photos directly as PUBLIC + APPROVED and replays Idempotency-Key without duplicates", async () => {
    const uploadRoot = await mkdtemp(path.join(os.tmpdir(), "milox-upload-"));
    tempDirs.push(uploadRoot);
    const store = createInMemoryMediaStore();
    const media = new MediaService(store.repository, {
      ...baseConfig,
      UPLOAD_ROOT: uploadRoot,
    });
    const app = buildTestApp(media);
    const pngA = await makePng("#ec4899");
    const pngB = await makePng("#22c55e");

    const first = await request(app)
      .post("/api/v1/media")
      .set("Idempotency-Key", key1)
      .field("kind", "PROFILE_PHOTO")
      .attach("file", pngA, "avatar.png");
    const firstBody = first.body as {
      data: { id: string; url: string | null };
      meta: { idempotencyReplayed?: boolean; moderationQueued?: boolean };
    };

    expect(first.status).toBe(201);
    expect(first.header["idempotency-replayed"]).toBe("false");
    expect(firstBody.data.url).toContain(firstBody.data.id);
    expect(firstBody.meta.moderationQueued).toBeUndefined();
    expect(store.rows.get(firstBody.data.id)?.visibility).toBe(
      MediaVisibility.PUBLIC,
    );

    const replay = await request(app)
      .post("/api/v1/media")
      .set("Idempotency-Key", key1)
      .field("kind", "PROFILE_PHOTO")
      .attach("file", pngA, "avatar.png");
    const replayBody = replay.body as { data: { id: string } };
    expect(replay.status).toBe(201);
    expect(replay.header["idempotency-replayed"]).toBe("true");
    expect(replayBody.data.id).toBe(firstBody.data.id);
    expect(store.rows.size).toBe(1);

    const conflict = await request(app)
      .post("/api/v1/media")
      .set("Idempotency-Key", key1)
      .field("kind", "PROFILE_PHOTO")
      .attach("file", pngB, "other.png");
    expect(conflict.status).toBe(409);

    const second = await request(app)
      .post("/api/v1/media")
      .set("Idempotency-Key", key2)
      .field("kind", "POST_IMAGE")
      .attach("file", pngB, "post.png");
    const secondBody = second.body as { data: { id: string; url: string | null } };
    expect(second.status).toBe(201);
    expect(secondBody.data.url).toContain(secondBody.data.id);
    expect(store.rows.get(secondBody.data.id)?.visibility).toBe(
      MediaVisibility.PUBLIC,
    );
  });

  it("publishes posts and stories with images immediately as APPROVED", async () => {
    const uploadRoot = await mkdtemp(path.join(os.tmpdir(), "milox-post-story-"));
    tempDirs.push(uploadRoot);
    const store = createInMemoryMediaStore();
    const config = { ...baseConfig, UPLOAD_ROOT: uploadRoot };
    const media = new MediaService(store.repository, config);

    const postAsset = await media.uploadImage(
      ownerId,
      MediaKind.POST_IMAGE,
      await makePng("#3b82f6"),
    );
    const storyAsset = await media.uploadImage(
      ownerId,
      MediaKind.STORY_IMAGE,
      await makePng("#f97316"),
    );

    const postRepo = {
      getPostingSpamSnapshot: vi.fn().mockResolvedValue({
        lastPostAt: null,
        burstCount: 0,
        hourCount: 0,
        hasDuplicateBody: false,
      }),
      create: vi.fn().mockResolvedValue({
        replayed: false,
        post: {
          id: "post-1",
          kind: "STANDARD" as PostKind,
          authorId: ownerId,
          body: "Hello Milox",
          likeCount: 0,
          commentCount: 0,
          shareCount: 0,
          saveCount: 0,
          viewCount: 0,
          isHidden: false,
          moderationState: "APPROVED",
          createdAt: new Date(),
          updatedAt: new Date(),
          author: {
            id: ownerId,
            username: "tester",
            displayName: "Tester",
            bio: null,
            bioModerationState: "APPROVED",
            websiteUrl: null,
            instagramHandle: null,
            gender: null,
            ageRange: "AGE_18_24",
            hideAge: false,
            country: "India",
            hideCountry: false,
            relationshipGoal: "FRIENDSHIP",
            isVerifiedBadge: false,
            premiumTier: "FREE",
            isPrivateAccount: false,
            hideOnline: false,
            profilePhotoMediaId: null,
            profilePhoto: null,
            coverPhoto: null,
            interests: [],
            followerCount: 0,
            followingCount: 0,
            postCount: 0,
            createdAt: new Date(),
            strikeCount: 0,
            strikePeopleCount: 0,
            topStrikeType: null,
            fireStrikeCount: 0,
            loveStrikeCount: 0,
            lightningStrikeCount: 0,
            diamondStrikeCount: 0,
            royalStrikeCount: 0,
          },
          media: [
            {
              sortOrder: 0,
              mediaAsset: {
                id: postAsset.id,
                kind: MediaKind.POST_IMAGE,
                mimeType: "image/webp",
                width: 64,
                height: 64,
                blurHash: null,
                createdAt: new Date(),
              },
            },
          ],
          likes: [],
          saves: [],
        },
      }),
      createProfileUpdatePost: vi.fn(),
    } as unknown as PostRepository;

    const posts = new PostService(
      postRepo,
      new FeedCursorCodec("cursor-secret-0123456789abcdef0123456789"),
      config,
      { media },
    );

    // Avoid hitting real prisma in assertCanCreateContent / recordDailyMission.
    vi.spyOn(
      await import("../src/infrastructure/prisma/client.js"),
      "prisma",
      "get",
    ).mockReturnValue({
      user: {
        findUnique: vi.fn().mockResolvedValue({
          id: ownerId,
          status: "ACTIVE",
          deletedAt: null,
          restrictedUntil: null,
        }),
      },
      profileWarning: {
        findFirst: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([]),
      },
    } as unknown as PrismaClient);

    const postResult = await posts.create(ownerId, {
      body: "Hello Milox",
      mediaIds: [postAsset.id],
    });
    expect(postResult.moderationStatus).toBe("APPROVED");

    const storyRepo = {
      findOwnedMedia: vi
        .fn()
        .mockResolvedValue(store.rows.get(storyAsset.id) ?? null),
      countActiveByAuthor: vi.fn().mockResolvedValue(0),
      create: vi.fn().mockResolvedValue({
        id: "story-1",
        authorId: ownerId,
        mediaAssetId: storyAsset.id,
        caption: "Hi",
        expiresAt: new Date(Date.now() + 3600_000),
        createdAt: new Date(),
        mediaAsset: {
          id: storyAsset.id,
          mimeType: "image/webp",
          width: 64,
          height: 64,
        },
        author: {
          id: ownerId,
          username: "tester",
          displayName: "Tester",
          isVerifiedBadge: false,
          premiumTier: "FREE",
          profilePhoto: null,
        },
        views: [],
        _count: { views: 0 },
      }),
    } as unknown as StoryRepository;

    const stories = new StoryService(storyRepo, config, { media });
    const storyResult = await stories.create(ownerId, {
      mediaId: storyAsset.id,
      caption: "Hi",
    });
    expect(storyResult.moderationStatus).toBe("APPROVED");
  });
});
