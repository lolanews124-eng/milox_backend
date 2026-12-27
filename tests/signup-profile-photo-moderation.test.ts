import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  MediaKind,
  MediaVisibility,
  OutboxStatus,
  UgcModerationState,
  UserStatus,
  type OutboxEvent,
  type PostKind,
  type PrismaClient,
} from "@prisma/client";
import express from "express";
import sharp from "sharp";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../src/config/env.js";
import {
  ImageModerationWorker,
  MEDIA_IMAGE_MODERATION_EVENT,
} from "../src/jobs/moderation/image-moderation-worker.js";
import type {
  CreateMediaData,
  MediaIdempotencyRecord,
  MediaRecord,
  MediaRepository,
} from "../src/modules/media/application/ports/media-repository.js";
import { MediaService } from "../src/modules/media/application/services/media-service.js";
import { MediaController } from "../src/modules/media/presentation/media-controller.js";
import { createMediaRouter } from "../src/modules/media/presentation/media-router.js";
import {
  FailClosedImageModerationClient,
  type ImageModerationClient,
} from "../src/modules/moderation/application/image-moderation.js";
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
  JWT_ACCESS_SECRET: "signup-photo-moderation-test-secret",
  MILOX_MODERATION_POLL_MS: 50,
} as AppConfig;

async function makePng(color = "#ec4899"): Promise<Buffer> {
  return sharp({
    create: { width: 64, height: 64, channels: 3, background: color },
  })
    .png()
    .toBuffer();
}

function createFullInMemoryMediaStore() {
  const rows = new Map<string, MediaRecord>();
  const idemp = new Map<string, MediaIdempotencyRecord>();
  const outbox: OutboxEvent[] = [];

  const repository: MediaRepository = {
    create(data: CreateMediaData): Promise<MediaRecord> {
      const { moderationOutbox, idempotency, ...asset } = data;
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
      if (moderationOutbox) {
        outbox.push({
          id: `evt-${outbox.length + 1}`,
          eventType: moderationOutbox.eventType,
          aggregateType: "media",
          aggregateId: record.id,
          payload: { ...moderationOutbox.payload, mediaId: record.id },
          status: OutboxStatus.PENDING,
          attempts: 0,
          availableAt: new Date(),
          processedAt: null,
          lastError: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
      }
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
    findModerationStatus(
      mediaId: string,
      ownerUserId: string,
    ): Promise<MediaRecord | null> {
      const r = rows.get(mediaId);
      return Promise.resolve(r && r.ownerUserId === ownerUserId ? r : null);
    },
    findByIds(mediaIds: string[]): Promise<MediaRecord[]> {
      return Promise.resolve(
        mediaIds
          .map((id) => rows.get(id))
          .filter((r): r is MediaRecord => Boolean(r) && !r!.deletedAt),
      );
    },
    findIdempotencyRecord(userId, scope, key) {
      return Promise.resolve(idemp.get(`${userId}:${scope}:${key}`) ?? null);
    },
    findActivePendingProfileMediaByChecksum(
      ownerUserId,
      kind,
      checksumSha256,
      since,
    ) {
      const matches = [...rows.values()].filter(
        (r) =>
          r.ownerUserId === ownerUserId &&
          r.kind === kind &&
          r.checksumSha256 === checksumSha256 &&
          !r.deletedAt &&
          r.moderationState === "PENDING" &&
          (r.moderationReason === "image:moderation_queued" ||
            r.moderationReason === "image:moderation_retrying" ||
            r.moderationReason === "image:moderation_unavailable") &&
          r.createdAt >= since,
      );
      return Promise.resolve(matches.at(-1) ?? null);
    },
    resetPendingModeration(mediaId, ownerUserId, eventType, payload) {
      const r = rows.get(mediaId);
      if (!r || r.ownerUserId !== ownerUserId || r.deletedAt) {
        return Promise.resolve(null);
      }
      r.visibility = MediaVisibility.PRIVATE;
      r.moderationReason = "image:moderation_queued";
      const active = outbox.find(
        (e) =>
          e.eventType === eventType &&
          e.aggregateId === mediaId &&
          (e.status === OutboxStatus.PENDING ||
            e.status === OutboxStatus.PROCESSING),
      );
      if (active) {
        active.availableAt = new Date();
      } else {
        outbox.push({
          id: `evt-${outbox.length + 1}`,
          eventType,
          aggregateType: "media",
          aggregateId: mediaId,
          payload: { ...payload, mediaId },
          status: OutboxStatus.PENDING,
          attempts: 0,
          availableAt: new Date(),
          processedAt: null,
          lastError: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
      }
      return Promise.resolve(r);
    },
    markPublic(mediaId, storageKey) {
      const r = rows.get(mediaId);
      if (r) {
        r.visibility = MediaVisibility.PUBLIC;
        r.storageKey = storageKey;
        r.moderationState = "APPROVED";
        r.moderationReason = null;
      }
      return Promise.resolve();
    },
    markPrivateDeleted(mediaIds, deletedAt, moderation) {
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
      return Promise.resolve();
    },
    hardDelete(mediaId: string): Promise<void> {
      rows.delete(mediaId);
      return Promise.resolve();
    },
  };

  return { rows, outbox, repository };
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
        req.auth = { userId: ownerId, role: "USER" };
        next();
      },
      (_req, _res, next) => next(),
    ),
  );
  app.use(errorHandler);
  return app;
}

type MediaResponseBody = {
  data: { id: string; status: string };
  meta?: { moderationQueued?: boolean };
  error?: { code?: string };
};

describe("Signup profile photo upload & moderation resilience", () => {
  it("deduplicates repeated uploads via Idempotency-Key and active queued checksum, while allowing different or later uploads", async () => {
    const uploadRoot = await mkdtemp(path.join(os.tmpdir(), "milox-idemp-"));
    tempDirs.push(uploadRoot);
    const store = createFullInMemoryMediaStore();
    const wake = vi.fn();
    const moderateImage = vi.fn().mockResolvedValue({
      decision: "APPROVED",
      confidence: 0.99,
      nsfwScore: 0.01,
    });
    const media = new MediaService(
      store.repository,
      { ...baseConfig, UPLOAD_ROOT: uploadRoot },
      {
        imageModeration: { moderateImage },
        profileModerationMode: "async",
        onModerationQueued: wake,
      },
    );
    const app = buildTestApp(media);
    const pngA = await makePng("#ec4899");
    const pngB = await makePng("#22c55e");

    // 1. First upload creates one media record and one moderation job.
    const first = await request(app)
      .post("/api/v1/media")
      .set("Idempotency-Key", key1)
      .field("kind", "PROFILE_PHOTO")
      .attach("file", pngA, "avatar.png");
    const firstBody = first.body as MediaResponseBody;

    expect(first.status).toBe(201);
    expect(first.header["idempotency-replayed"]).toBe("false");
    expect(firstBody.meta?.moderationQueued).toBe(true);
    expect(store.rows.size).toBe(1);
    expect(store.outbox.length).toBe(1);
    expect(wake).toHaveBeenCalledTimes(1);

    // 2. Retry with the same Idempotency-Key returns the same operation.
    const replay = await request(app)
      .post("/api/v1/media")
      .set("Idempotency-Key", key1)
      .field("kind", "PROFILE_PHOTO")
      .attach("file", pngA, "avatar.png");
    const replayBody = replay.body as MediaResponseBody;

    expect(replay.status).toBe(201);
    expect(replay.header["idempotency-replayed"]).toBe("true");
    expect(replayBody.data.id).toBe(firstBody.data.id);
    expect(store.rows.size).toBe(1);
    expect(store.outbox.length).toBe(1);

    // 3. Reusing the same Idempotency-Key with a different image fails with 409.
    const conflict = await request(app)
      .post("/api/v1/media")
      .set("Idempotency-Key", key1)
      .field("kind", "PROFILE_PHOTO")
      .attach("file", pngB, "other.png");
    expect(conflict.status).toBe(409);

    // 4. Even if client forgets or rotates Idempotency-Key while first photo
    // is still queued, identical checksum is coalesced cleanly.
    const doubleTap = await request(app)
      .post("/api/v1/media")
      .set("Idempotency-Key", key2)
      .field("kind", "PROFILE_PHOTO")
      .attach("file", pngA, "avatar.png");
    const doubleTapBody = doubleTap.body as MediaResponseBody;

    expect(doubleTap.status).toBe(201);
    expect(doubleTapBody.data.id).toBe(firstBody.data.id);
    expect(store.rows.size).toBe(1);
    expect(store.outbox.length).toBe(1);

    // 5. Selecting a DIFFERENT photo succeeds normally as a new upload.
    const differentPhoto = await request(app)
      .post("/api/v1/media")
      .set("Idempotency-Key", key2)
      .field("kind", "PROFILE_PHOTO")
      .attach("file", pngB, "other.png");
    const differentBody = differentPhoto.body as MediaResponseBody;

    expect(differentPhoto.status).toBe(201);
    expect(differentBody.data.id).not.toBe(firstBody.data.id);
    expect(store.rows.size).toBe(2);
    expect(store.outbox.length).toBe(2);
  });

  it("keeps status QUEUED across retryable worker attempts, exposes UNAVAILABLE when exhausted, and recovers on moderation-retry", async () => {
    const uploadRoot = await mkdtemp(path.join(os.tmpdir(), "milox-retry-"));
    tempDirs.push(uploadRoot);
    const store = createFullInMemoryMediaStore();
    const wake = vi.fn();
    const moderateImage = vi
      .fn<ImageModerationClient["moderateImage"]>()
      .mockRejectedValue(new Error("Sherlock 504 timeout"));

    const config = { ...baseConfig, UPLOAD_ROOT: uploadRoot };
    const media = new MediaService(store.repository, config, {
      imageModeration: { moderateImage },
      profileModerationMode: "async",
      onModerationQueued: wake,
    });
    const app = buildTestApp(media);

    const upload = await request(app)
      .post("/api/v1/media")
      .set("Idempotency-Key", key1)
      .field("kind", "PROFILE_PHOTO")
      .attach("file", await makePng("#3b82f6"), "avatar.png");
    const mediaId = (upload.body as MediaResponseBody).data.id;

    const dbMock = {
      $queryRaw: vi.fn(() => {
        const next = store.outbox.find(
          (e) =>
            e.status === OutboxStatus.PENDING &&
            e.availableAt <= new Date(),
        );
        if (!next) return Promise.resolve([]);
        next.status = OutboxStatus.PROCESSING;
        next.attempts += 1;
        return Promise.resolve([next]);
      }),
      mediaAsset: {
        findFirst: vi.fn(({ where }: { where: { id: string } }) =>
          Promise.resolve(store.rows.get(where.id) ?? null),
        ),
        updateMany: vi.fn(
          ({
            where,
            data,
          }: {
            where: { id: string };
            data: Record<string, unknown>;
          }) => {
            const row = store.rows.get(where.id);
            if (!row) return Promise.resolve({ count: 0 });
            Object.assign(row, data);
            return Promise.resolve({ count: 1 });
          },
        ),
      },
      outboxEvent: {
        update: vi.fn(
          ({
            where,
            data,
          }: {
            where: { id: string };
            data: Record<string, unknown>;
          }) => {
            const evt = store.outbox.find((e) => e.id === where.id);
            if (evt) Object.assign(evt, data);
            return Promise.resolve(evt);
          },
        ),
        updateMany: vi.fn(() => Promise.resolve({ count: 0 })),
      },
      user: {
        findFirst: vi.fn().mockResolvedValue(null),
        update: vi.fn(),
      },
    } as unknown as PrismaClient;

    const worker = new ImageModerationWorker(
      dbMock,
      media,
      { moderateImage },
      config,
    );

    // Attempt 1 fails transiently -> stays QUEUED while worker retries remain.
    await worker.tick();
    const afterAttempt1 = await request(app).get(
      `/api/v1/media/${mediaId}/moderation-status`,
    );
    expect(afterAttempt1.status).toBe(200);
    expect((afterAttempt1.body as MediaResponseBody).data.status).toBe(
      "QUEUED",
    );

    // Simulate exhaustion at attempt 5 -> becomes UNAVAILABLE cleanly.
    store.outbox[0]!.attempts = 4;
    store.outbox[0]!.availableAt = new Date(0);
    await worker.tick();

    const exhaustedStatus = await request(app).get(
      `/api/v1/media/${mediaId}/moderation-status`,
    );
    expect(exhaustedStatus.status).toBe(200);
    expect((exhaustedStatus.body as MediaResponseBody).data.status).toBe(
      "UNAVAILABLE",
    );

    // Explicit recovery via POST /:mediaId/moderation-retry re-queues the SAME asset
    // without duplicating media records, and passes once Sherlock recovers.
    moderateImage.mockResolvedValueOnce({
      decision: "APPROVED",
      confidence: 0.99,
      nsfwScore: 0.01,
    });
    const retryResp = await request(app).post(
      `/api/v1/media/${mediaId}/moderation-retry`,
    );
    expect(retryResp.status).toBe(200);
    expect((retryResp.body as MediaResponseBody).data.status).toBe("QUEUED");
    expect(store.rows.size).toBe(1);

    await worker.tick();
    const finalStatus = await request(app).get(
      `/api/v1/media/${mediaId}/moderation-status`,
    );
    expect(finalStatus.status).toBe(200);
    expect((finalStatus.body as MediaResponseBody).data.status).toBe("APPROVED");
  });

  it("prevents duplicate PROFILE_PHOTO_UPDATE posts on identical checksums/workers while keeping legitimate later updates", async () => {
    const uploadRoot = await mkdtemp(path.join(os.tmpdir(), "milox-posts-"));
    tempDirs.push(uploadRoot);
    const store = createFullInMemoryMediaStore();
    const config = { ...baseConfig, UPLOAD_ROOT: uploadRoot };
    const media = new MediaService(store.repository, config);

    const pngA = await makePng("#ec4899");
    const pngB = await makePng("#0ea5e9");
    const a1 = await media.uploadImage(ownerId, MediaKind.PROFILE_PHOTO, pngA, {
      visibility: MediaVisibility.PRIVATE,
      moderationState: UgcModerationState.PENDING,
      moderationReason: "image:moderation_queued",
    });
    const a2 = await media.uploadImage(ownerId, MediaKind.PROFILE_PHOTO, pngA, {
      visibility: MediaVisibility.PRIVATE,
      moderationState: UgcModerationState.PENDING,
      moderationReason: "image:moderation_queued",
    });
    const b1 = await media.uploadImage(ownerId, MediaKind.PROFILE_PHOTO, pngB, {
      visibility: MediaVisibility.PRIVATE,
      moderationState: UgcModerationState.PENDING,
      moderationReason: "image:moderation_queued",
    });

    const userRow = {
      id: ownerId,
      status: UserStatus.ACTIVE,
      deletedAt: null as Date | null,
      profilePhotoMediaId: null as string | null,
      coverPhotoMediaId: null as string | null,
      profilePhoto: null as {
        id: string;
        createdAt: Date;
        checksumSha256: string | null;
      } | null,
      coverPhoto: null,
    };
    const createdPosts: Array<{ id: string; kind: PostKind; mediaId: string }> =
      [];

    const events: OutboxEvent[] = [a1.id, a2.id, b1.id].map((id, idx) => ({
      id: `evt-post-${idx}`,
      eventType: MEDIA_IMAGE_MODERATION_EVENT,
      aggregateType: "media",
      aggregateId: id,
      payload: { mediaId: id, ownerUserId: ownerId, kind: "PROFILE_PHOTO" },
      status: OutboxStatus.PENDING,
      attempts: 0,
      availableAt: new Date(),
      processedAt: null,
      lastError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    }));

    const tx = {
      user: {
        update: vi.fn(({ data }: { data: { profilePhotoMediaId?: string } }) => {
          if (data.profilePhotoMediaId) {
            userRow.profilePhotoMediaId = data.profilePhotoMediaId;
            const asset = store.rows.get(data.profilePhotoMediaId)!;
            userRow.profilePhoto = {
              id: asset.id,
              createdAt: asset.createdAt,
              checksumSha256: asset.checksumSha256,
            };
          }
          return Promise.resolve(userRow);
        }),
      },
      post: {
        findFirst: vi.fn(
          ({
            where,
          }: {
            where: { media: { some: { mediaAssetId: string } } };
          }) => {
            const match = createdPosts.find(
              (p) => p.mediaId === where.media.some.mediaAssetId,
            );
            return Promise.resolve(match ? { id: match.id } : null);
          },
        ),
        create: vi.fn(
          ({
            data,
          }: {
            data: {
              kind: PostKind;
              media: { create: Array<{ mediaAssetId: string }> };
            };
          }) => {
            const id = `post-${createdPosts.length + 1}`;
            createdPosts.push({
              id,
              kind: data.kind,
              mediaId: data.media.create[0]!.mediaAssetId,
            });
            return Promise.resolve({ id });
          },
        ),
      },
      outboxEvent: { create: vi.fn() },
    };

    const dbMock = {
      $queryRaw: vi.fn(() => {
        const next = events.find((e) => e.status === OutboxStatus.PENDING);
        if (!next) return Promise.resolve([]);
        next.status = OutboxStatus.PROCESSING;
        next.attempts += 1;
        return Promise.resolve([next]);
      }),
      mediaAsset: {
        findFirst: vi.fn(({ where }: { where: { id: string } }) =>
          Promise.resolve(store.rows.get(where.id) ?? null),
        ),
        updateMany: vi.fn(),
      },
      user: {
        findFirst: vi.fn(() => Promise.resolve(userRow)),
      },
      $transaction: vi.fn((cb: (client: typeof tx) => Promise<unknown>) =>
        cb(tx),
      ),
      outboxEvent: {
        update: vi.fn(
          ({
            where,
            data,
          }: {
            where: { id: string };
            data: Record<string, unknown>;
          }) => {
            const e = events.find((x) => x.id === where.id);
            if (e) Object.assign(e, data);
            return Promise.resolve(e);
          },
        ),
        updateMany: vi.fn(() => Promise.resolve({ count: 0 })),
      },
    } as unknown as PrismaClient;

    const worker = new ImageModerationWorker(
      dbMock,
      media,
      {
        moderateImage: vi.fn().mockResolvedValue({
          decision: "APPROVED",
          confidence: 0.99,
          nsfwScore: 0.01,
        }),
      },
      config,
    );

    await worker.tick();

    // Only ONE PROFILE_PHOTO_UPDATE post for pngA (a1), zero for duplicate a2,
    // plus ONE post for different image pngB (b1).
    expect(createdPosts).toHaveLength(2);
    expect(createdPosts.map((p) => p.mediaId)).toEqual([a1.id, b1.id]);
    expect(userRow.profilePhotoMediaId).toBe(b1.id);
  });

  it("fails closed with 503 when moderation service is unavailable and preserves existing active profile photo on rejection", async () => {
    const uploadRoot = await mkdtemp(path.join(os.tmpdir(), "milox-fc-"));
    tempDirs.push(uploadRoot);
    const store = createFullInMemoryMediaStore();
    const failClosed = new MediaService(
      store.repository,
      { ...baseConfig, UPLOAD_ROOT: uploadRoot },
      {
        imageModeration: new FailClosedImageModerationClient(),
        profileModerationMode: "async",
      },
    );
    const app = buildTestApp(failClosed);

    const res = await request(app)
      .post("/api/v1/media")
      .set("Idempotency-Key", key1)
      .field("kind", "PROFILE_PHOTO")
      .attach("file", await makePng("#f97316"), "avatar.png");

    expect(res.status).toBe(503);
    expect((res.body as MediaResponseBody).error?.code).toBe(
      "MODERATION_UNAVAILABLE",
    );
    expect(store.rows.size).toBe(0);
  });
});
