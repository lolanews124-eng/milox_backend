import express, { type RequestHandler } from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { PrismaClient, SocialStrikeKind } from "@prisma/client";

import type { AppConfig } from "../src/config/env.js";
import { createStrikeModule } from "../src/modules/strikes/index.js";
import { errorHandler } from "../src/shared/http/error-handler.js";
import { requestId } from "../src/shared/http/request-id.js";

const config = {
  API_PUBLIC_URL: "https://api.milox.in",
  JWT_ACCESS_SECRET: "strike-senders-test-secret-0123456789abcdef",
} as AppConfig;

const targetId = "11111111-1111-4111-8111-111111111111";
const viewerId = "22222222-2222-4222-8222-222222222222";
const sender1Id = "33333333-3333-4333-8333-333333333333";
const sender2Id = "44444444-4444-4444-8444-444444444444";

function makeAuthorRow(id: string, username: string, followStatus?: string) {
  return {
    id,
    username,
    displayName: username.toUpperCase(),
    bio: null,
    bioModerationState: "APPROVED",
    ageRange: "AGE_25_28",
    gender: "OTHER",
    country: "India",
    relationshipGoal: "DATING",
    websiteUrl: null,
    instagramHandle: null,
    isVerifiedBadge: true,
    premiumTier: "FREE",
    isPrivateAccount: false,
    hideAge: false,
    hideCountry: false,
    hideOnline: false,
    lastSeenAt: null,
    followerCount: 10,
    followingCount: 5,
    postCount: 2,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    profilePhoto: { id: "media-avatar-1" },
    coverPhoto: null,
    interests: [{ tag: { slug: "music", label: "Music" } }],
    followers: followStatus ? [{ status: followStatus }] : [],
  };
}

function buildTestApp(database: PrismaClient, viewer?: string) {
  const pass: RequestHandler = (_req, _res, next) => next();
  const optionalAuth: RequestHandler = (req, _res, next) => {
    if (viewer) {
      req.auth = { userId: viewer, role: "USER", emailVerified: true };
    }
    next();
  };
  const mod = createStrikeModule(config, database, {
    authenticate: pass,
    optionalAuthenticate: optionalAuth,
    requireVerified: pass,
  });
  const app = express();
  app.use(requestId);
  app.use(express.json());
  app.use("/api/v1/users", mod.userRouter);
  app.use(errorHandler);
  return app;
}

describe("GET /api/v1/users/:username/strikes/senders", () => {
  it("supports all five Spark kinds, preserves repeat sender counts, and cursor-paginates", async () => {
    const t1 = new Date("2026-12-30T10:00:00.000Z");
    const t2 = new Date("2026-12-30T09:00:00.000Z");

    const $queryRaw = vi
      .fn()
      // Page 1 (limit=1 -> returns 2 rows for hasMore=true)
      .mockResolvedValueOnce([
        { senderId: sender1Id, sparkCount: 3, lastSentAt: t1 },
        { senderId: sender2Id, sparkCount: 1, lastSentAt: t2 },
      ])
      // Page 2
      .mockResolvedValueOnce([
        { senderId: sender2Id, sparkCount: 1, lastSentAt: t2 },
      ])
      // Empty Spark kind check
      .mockResolvedValueOnce([]);

    const database = {
      user: {
        findFirst: vi.fn().mockResolvedValue({ id: targetId }),
        findMany: vi
          .fn()
          .mockResolvedValueOnce([makeAuthorRow(sender1Id, "alice", "ACTIVE")])
          .mockResolvedValueOnce([makeAuthorRow(sender2Id, "bob")]),
      },
      $queryRaw,
    } as unknown as PrismaClient;

    const app = buildTestApp(database, viewerId);

    // 1. Page 1 for FIRE
    const page1 = await request(app).get(
      "/api/v1/users/starlord/strikes/senders?kind=FIRE&limit=1",
    );
    expect(page1.status).toBe(200);
    expect(page1.body).toMatchObject({
      success: true,
      data: {
        items: [
          {
            id: sender1Id,
            username: "alice",
            sparkCount: 3,
            lastSentAt: t1.toISOString(),
            viewerFollowState: "following",
          },
        ],
      },
      meta: {
        pagination: {
          hasMore: true,
        },
      },
    });
    const cursor = (page1.body as { meta: { pagination: { nextCursor: string } } })
      .meta.pagination.nextCursor;
    expect(typeof cursor).toBe("string");

    // 2. Page 2 using cursor
    const page2 = await request(app).get(
      `/api/v1/users/starlord/strikes/senders?kind=LOVE&limit=1&cursor=${encodeURIComponent(cursor)}`,
    );
    expect(page2.status).toBe(200);
    expect(page2.body).toMatchObject({
      data: {
        items: [
          {
            id: sender2Id,
            username: "bob",
            sparkCount: 1,
            viewerFollowState: "none",
          },
        ],
      },
      meta: { pagination: { nextCursor: null, hasMore: false } },
    });

    // 3. All 5 kinds accepted + empty page works
    for (const kind of ["LIGHTNING", "DIAMOND", "ROYAL"] satisfies SocialStrikeKind[]) {
      $queryRaw.mockResolvedValueOnce([]);
      const res = await request(app).get(
        `/api/v1/users/starlord/strikes/senders?kind=${kind}`,
      );
      expect(res.status).toBe(200);
      expect((res.body as { data: { items: unknown[] } }).data.items).toEqual([]);
    }
  });

  it("rejects invalid kind and invalid cursor with 400", async () => {
    const database = {
      user: { findFirst: vi.fn().mockResolvedValue({ id: targetId }) },
    } as unknown as PrismaClient;
    const app = buildTestApp(database, viewerId);

    const invalidKind = await request(app).get(
      "/api/v1/users/starlord/strikes/senders?kind=UNKNOWN",
    );
    expect(invalidKind.status).toBe(400);

    const invalidCursor = await request(app).get(
      "/api/v1/users/starlord/strikes/senders?kind=ROYAL&cursor=not-a-valid-cursor",
    );
    expect(invalidCursor.status).toBe(400);
    expect(
      (invalidCursor.body as { error: { code: string } }).error.code,
    ).toBe("INVALID_CURSOR");
  });

  it("enforces deleted (410) and private/blocked/suspended (404) profile visibility", async () => {
    const database = {
      user: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ status: "PENDING_DELETION", deletedAt: new Date() })
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null),
      },
    } as unknown as PrismaClient;
    const app = buildTestApp(database, viewerId);

    const deletedRes = await request(app).get(
      "/api/v1/users/deleted_user/strikes/senders?kind=FIRE",
    );
    expect(deletedRes.status).toBe(410);

    const hiddenRes = await request(app).get(
      "/api/v1/users/private_or_blocked/strikes/senders?kind=FIRE",
    );
    expect(hiddenRes.status).toBe(404);
  });
});
