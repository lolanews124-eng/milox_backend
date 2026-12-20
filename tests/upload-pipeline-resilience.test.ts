import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { MediaKind, MediaVisibility, type PrismaClient } from "@prisma/client";
import express, { type RequestHandler } from "express";
import sharp from "sharp";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../src/config/env.js";
import { EmailWorker } from "../src/jobs/email/email-worker.js";
import type {
  CreateMediaData,
  MediaRecord,
  MediaRepository,
} from "../src/modules/media/application/ports/media-repository.js";
import { MediaService } from "../src/modules/media/application/services/media-service.js";
import { MediaController } from "../src/modules/media/presentation/media-controller.js";
import { createMediaRouter } from "../src/modules/media/presentation/media-router.js";
import {
  FailClosedImageModerationClient,
  ModerationGate,
  createGatedImageModerationClient,
  type ImageModerationClient,
} from "../src/modules/moderation/application/image-moderation.js";
import { errorHandler } from "../src/shared/http/error-handler.js";
import { sendDownload } from "../src/shared/http/send-file.js";

const tempDirs: string[] = [];
const ownerId = "11111111-1111-4111-8111-111111111111";

interface MediaUploadResponseBody {
  data: {
    id: string;
    url: string | null;
  };
  meta?: {
    moderationStatus?: string;
  };
}

interface ErrorResponseBody {
  error: {
    code: string;
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeImage(
  format: "jpeg" | "png" | "webp",
  options: { appendTrailingBytes?: boolean } = {},
): Promise<Buffer> {
  const image = sharp({
    create: { width: 64, height: 64, channels: 3, background: "#4f46e5" },
  });
  const buf = await (format === "jpeg"
    ? image.jpeg()
    : format === "png"
      ? image.png()
      : image.webp()
  ).toBuffer();
  if (options.appendTrailingBytes && format === "jpeg") {
    return Buffer.concat([buf, Buffer.from([0x00, 0xff, 0x00, 0xde, 0xad])]);
  }
  return buf;
}

function createMemoryMediaStore() {
  const rows = new Map<string, MediaRecord>();
  const repository: MediaRepository = {
    create(data: CreateMediaData): Promise<MediaRecord> {
      const record: MediaRecord = {
        ...data,
        moderationState: data.moderationState ?? "APPROVED",
        moderationReason: data.moderationReason ?? null,
        deletedAt: null,
        createdAt: new Date(),
      };
      rows.set(record.id, record);
      return Promise.resolve(record);
    },
    findPublicById(mediaId: string): Promise<MediaRecord | null> {
      const record = rows.get(mediaId);
      if (
        !record ||
        record.visibility !== MediaVisibility.PUBLIC ||
        record.moderationState !== "APPROVED" ||
        record.deletedAt
      ) {
        return Promise.resolve(null);
      }
      return Promise.resolve(record);
    },
    findOwnedById(
      mediaId: string,
      ownerUserId: string,
    ): Promise<MediaRecord | null> {
      const record = rows.get(mediaId);
      return Promise.resolve(
        record && record.ownerUserId === ownerUserId && !record.deletedAt
          ? record
          : null,
      );
    },
    findModerationStatus(
      mediaId: string,
      ownerUserId: string,
    ): Promise<MediaRecord | null> {
      const record = rows.get(mediaId);
      return Promise.resolve(
        record && record.ownerUserId === ownerUserId ? record : null,
      );
    },
    findByIds(mediaIds: string[]): Promise<MediaRecord[]> {
      return Promise.resolve(
        mediaIds
          .map((id) => rows.get(id))
          .filter((r): r is MediaRecord => Boolean(r) && !r!.deletedAt),
      );
    },
    markPublic(mediaId: string, storageKey: string): Promise<void> {
      const record = rows.get(mediaId);
      if (record) {
        record.visibility = MediaVisibility.PUBLIC;
        record.storageKey = storageKey;
        record.moderationState = "APPROVED";
        record.moderationReason = null;
      }
      return Promise.resolve();
    },
    hardDelete(mediaId: string): Promise<void> {
      rows.delete(mediaId);
      return Promise.resolve();
    },
  };
  return { rows, repository };
}

function createMediaTestApp(
  uploadRoot: string,
  imageModeration: ImageModerationClient,
  options: { profileModerationMode?: "sync" | "async" } = {},
) {
  const store = createMemoryMediaStore();
  const config = {
    UPLOAD_ROOT: uploadRoot,
    API_PUBLIC_URL: "http://localhost:3001",
    MILOX_MODERATION_MODE: "async",
    MILOX_PROFILE_MODERATION_MODE: options.profileModerationMode ?? "sync",
  } as AppConfig;
  const service = new MediaService(store.repository, config, {
    imageModeration,
    moderationMode: "async",
    profileModerationMode: options.profileModerationMode ?? "sync",
  });
  const controller = new MediaController(service);
  const authMiddleware: RequestHandler = (req, _res, next) => {
    req.auth = { userId: ownerId, role: "USER", emailVerified: true };
    next();
  };
  const pass: RequestHandler = (_req, _res, next) => next();

  const app = express();
  app.use("/api/v1/media", createMediaRouter(controller, authMiddleware, pass));
  app.use(errorHandler);
  return { app, service, store };
}

describe("Upload and media serving resilience", () => {
  it("uploads JPEG (with trailing EXIF/EOF noise), PNG, and WebP and serves approved media", async () => {
    const uploadRoot = await mkdtemp(path.join(os.tmpdir(), "milox-up-fmt-"));
    tempDirs.push(uploadRoot);
    const moderateImage = vi.fn().mockResolvedValue({
      decision: "APPROVED",
      confidence: 0.99,
      nsfwScore: 0.01,
    });
    const { app, service } = createMediaTestApp(uploadRoot, { moderateImage });

    // Profile photo JPEG with trailing garbage bytes (previously rejected by failOn: "warning")
    const noisyJpeg = await makeImage("jpeg", { appendTrailingBytes: true });
    const profRes = await request(app)
      .post("/api/v1/media")
      .field("kind", MediaKind.PROFILE_PHOTO)
      .attach("file", noisyJpeg, "photo.jpg");
    expect(profRes.status).toBe(201);
    const profBody = profRes.body as MediaUploadResponseBody;
    expect(profBody.data.url).toMatch(/\/api\/v1\/media\//);
    expect(profBody.meta?.moderationStatus).toBe("APPROVED");

    // Approved profile photo is immediately retrievable
    const fetchProf = await request(app).get(
      `/api/v1/media/${profBody.data.id}`,
    );
    expect(fetchProf.status).toBe(200);
    expect(fetchProf.headers["content-type"]).toMatch(/image\/webp/);
    expect(Buffer.isBuffer(fetchProf.body)).toBe(true);
    expect((fetchProf.body as Buffer).length).toBeGreaterThan(0);

    // Cover photo PNG -> inline approved -> retrievable
    const coverRes = await request(app)
      .post("/api/v1/media")
      .field("kind", MediaKind.COVER_PHOTO)
      .attach("file", await makeImage("png"), "cover.png");
    expect(coverRes.status).toBe(201);
    const coverBody = coverRes.body as MediaUploadResponseBody;
    expect(coverBody.data.url).toMatch(/\/api\/v1\/media\//);
    const fetchCover = await request(app).get(
      `/api/v1/media/${coverBody.data.id}`,
    );
    expect(fetchCover.status).toBe(200);

    // Multi-image post uploads (PNG + WebP + JPEG) stay PRIVATE (404) until promoted
    const postIds: string[] = [];
    for (const fmt of ["jpeg", "png", "webp"] as const) {
      const res = await request(app)
        .post("/api/v1/media")
        .field("kind", MediaKind.POST_IMAGE)
        .attach("file", await makeImage(fmt), `img.${fmt}`);
      expect(res.status).toBe(201);
      const body = res.body as MediaUploadResponseBody;
      expect(body.data.url).toBeNull();
      postIds.push(body.data.id);
      const hidden = await request(app).get(`/api/v1/media/${body.data.id}`);
      expect(hidden.status).toBe(404);
    }

    // Story upload stays PRIVATE (404) until promoted, then 200
    const storyRes = await request(app)
      .post("/api/v1/media")
      .field("kind", MediaKind.STORY_IMAGE)
      .attach("file", await makeImage("webp"), "story.webp");
    expect(storyRes.status).toBe(201);
    const storyBody = storyRes.body as MediaUploadResponseBody;
    expect(storyBody.data.url).toBeNull();
    expect(
      (await request(app).get(`/api/v1/media/${storyBody.data.id}`)).status,
    ).toBe(404);

    // Promote post + story assets and verify immediate retrieval
    await service.promotePostMediaToPublic([...postIds, storyBody.data.id]);
    for (const id of [...postIds, storyBody.data.id]) {
      const ok = await request(app).get(`/api/v1/media/${id}`);
      expect(ok.status).toBe(200);
      expect(ok.headers["content-type"]).toMatch(/image\/webp/);
    }
  });

  it("keeps rejected and manual-review profile photos private and fails closed", async () => {
    const uploadRoot = await mkdtemp(path.join(os.tmpdir(), "milox-up-mod-"));
    tempDirs.push(uploadRoot);
    const png = await makeImage("png");

    // MANUAL_REVIEW -> 201 PRIVATE, GET returns 404
    const reviewApp = createMediaTestApp(uploadRoot, {
      moderateImage: vi.fn().mockResolvedValue({
        decision: "MANUAL_REVIEW",
        confidence: 0.4,
        nsfwScore: 0.4,
      }),
    });
    const reviewRes = await request(reviewApp.app)
      .post("/api/v1/media")
      .field("kind", MediaKind.PROFILE_PHOTO)
      .attach("file", png, "review.png");
    expect(reviewRes.status).toBe(201);
    const reviewBody = reviewRes.body as MediaUploadResponseBody;
    expect(reviewBody.data.url).toBeNull();
    expect(reviewBody.meta?.moderationStatus).toBe("PENDING");
    expect(
      (await request(reviewApp.app).get(`/api/v1/media/${reviewBody.data.id}`))
        .status,
    ).toBe(404);

    // REJECTED -> 422 CONTENT_REJECTED, nothing public
    const rejectedApp = createMediaTestApp(uploadRoot, {
      moderateImage: vi.fn().mockResolvedValue({
        decision: "REJECTED",
        confidence: 0.99,
        nsfwScore: 0.99,
      }),
    });
    const rejectedRes = await request(rejectedApp.app)
      .post("/api/v1/media")
      .field("kind", MediaKind.PROFILE_PHOTO)
      .attach("file", png, "bad.png");
    expect(rejectedRes.status).toBe(422);
    expect((rejectedRes.body as ErrorResponseBody).error.code).toBe(
      "CONTENT_REJECTED",
    );
    expect(rejectedApp.store.rows.size).toBe(0);

    // Fail-closed -> 503 MODERATION_UNAVAILABLE
    const downApp = createMediaTestApp(
      uploadRoot,
      new FailClosedImageModerationClient(),
    );
    const downRes = await request(downApp.app)
      .post("/api/v1/media")
      .field("kind", MediaKind.PROFILE_PHOTO)
      .attach("file", png, "down.png");
    expect(downRes.status).toBe(503);
    expect((downRes.body as ErrorResponseBody).error.code).toBe(
      "MODERATION_UNAVAILABLE",
    );
    expect(downApp.store.rows.size).toBe(0);
  });

  it("handles client disconnects cleanly during media download without second response or crash", async () => {
    const uploadRoot = await mkdtemp(path.join(os.tmpdir(), "milox-dl-abort-"));
    tempDirs.push(uploadRoot);
    const { app } = createMediaTestApp(uploadRoot, {
      moderateImage: vi.fn().mockResolvedValue({
        decision: "APPROVED",
        confidence: 0.99,
        nsfwScore: 0.01,
      }),
    });

    const upload = await request(app)
      .post("/api/v1/media")
      .field("kind", MediaKind.PROFILE_PHOTO)
      .attach("file", await makeImage("png"), "p.png");
    const mediaId = (upload.body as MediaUploadResponseBody).data.id;

    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    try {
      // Simulate real TCP client aborting immediately on response headers
      await new Promise<void>((resolve) => {
        const req = http.get(
          `http://127.0.0.1:${port}/api/v1/media/${mediaId}`,
          (res) => {
            expect(res.statusCode).toBe(200);
            req.destroy();
            setTimeout(resolve, 40);
          },
        );
        req.on("error", () => {
          setTimeout(resolve, 20);
        });
      });

      // Normal client disconnect must not trigger unhandled error or spam error logs
      expect(consoleErrorSpy).not.toHaveBeenCalled();

      // Genuine post-header stream error IS logged and does not throw
      const fakeResponse = {
        headersSent: true,
        destroyed: false,
        writableEnded: false,
        destroy: vi.fn(),
        sendFile: vi.fn((_path: string, cb: (err?: Error) => void) => {
          cb(Object.assign(new Error("EIO disk failure"), { code: "EIO" }));
        }),
      };
      const result = await sendDownload(
        fakeResponse as unknown as express.Response,
        "/tmp/fake.webp",
      );
      expect(result).toBeNull();
      expect(fakeResponse.destroy).toHaveBeenCalledOnce();
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        "File response failed after headers were sent",
        expect.objectContaining({ code: "EIO", message: "EIO disk failure" }),
      );

      // Genuine pre-header missing file STILL returns error so caller serves 404
      const missingRes = {
        headersSent: false,
        destroyed: false,
        writableEnded: false,
        sendFile: vi.fn((_path: string, cb: (err?: Error) => void) => {
          cb(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
        }),
      };
      const missingErr = await sendDownload(
        missingRes as unknown as express.Response,
        "/tmp/missing.webp",
      );
      expect(missingErr).toMatchObject({ code: "ENOENT" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("recovers cleanly in EmailWorker when DB throws P2028 instead of crashing process", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mockDb = {
      appSetting: {
        findMany: vi.fn().mockResolvedValue([
          { key: "email.provider", value: "zeptomail" },
          { key: "email.zeptomail.api_token", value: "tok" },
          { key: "email.from_address", value: "hi@milox.in" },
        ]),
      },
      $queryRaw: vi
        .fn()
        .mockRejectedValue(
          new Error(
            "PrismaClientKnownRequestError P2028: Unable to start a transaction in the given time.",
          ),
        ),
      emailJob: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
    } as unknown as PrismaClient;

    const worker = new EmailWorker(mockDb, {
      EMAIL_WORKER_POLL_MS: 5_000,
      JWT_ACCESS_SECRET: "test-secret-0123456789012345678901",
      WEB_ORIGIN: "https://milox.in",
    } as AppConfig);

    await expect(worker.tick()).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalled();
  });

  it("ModerationGate serializes inferences and prioritizes interactive high requests over background queue", async () => {
    const gate = new ModerationGate();
    const order: string[] = [];

    let releaseFirst!: () => void;
    const firstLock = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const p1 = gate.run("background", async () => {
      order.push("bg-1-start");
      await firstLock;
      order.push("bg-1-end");
    });

    const bg2 = gate.run("background", () => {
      order.push("bg-2");
      return Promise.resolve();
    });

    const highClient = createGatedImageModerationClient(
      {
        moderateImage: () => {
          order.push("high-profile");
          return Promise.resolve({
            decision: "APPROVED",
            confidence: 0.99,
            nsfwScore: 0.01,
          });
        },
      },
      gate,
      "high",
    );
    const highPromise = highClient.moderateImage({
      bytes: Buffer.from([1]),
      mimeType: "image/webp",
      filename: "p.webp",
    });

    releaseFirst();
    await Promise.all([p1, bg2, highPromise]);

    expect(order).toEqual(["bg-1-start", "bg-1-end", "high-profile", "bg-2"]);
  });

  it("drops aborted waiters from ModerationGate without invoking moderation", async () => {
    const gate = new ModerationGate();
    let releaseFirst!: () => void;
    const firstLock = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const active = gate.run("background", () => firstLock);

    const ac = new AbortController();
    const skippedFn = vi.fn(() => Promise.resolve("never"));
    const abortedWaiter = gate.run("high", skippedFn, ac.signal);
    ac.abort();

    await expect(abortedWaiter).rejects.toMatchObject({ name: "AbortError" });
    releaseFirst();
    await active;
    expect(skippedFn).not.toHaveBeenCalled();
  });
});
