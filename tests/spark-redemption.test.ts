import { randomUUID } from "node:crypto";

import express, { type RequestHandler } from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";

import type { AppConfig } from "../src/config/env.js";
import { AdminController } from "../src/modules/admin/presentation/admin-controller.js";
import { createAdminRouter } from "../src/modules/admin/presentation/admin-router.js";
import { getAdminSparkAbuseMonitor } from "../src/modules/admin/application/spark-redemption-admin.js";
import { ttlCacheClear } from "../src/infrastructure/cache/ttl-cache.js";
import { AdminService } from "../src/modules/admin/application/services/admin-service.js";
import type { AdminRepository } from "../src/modules/admin/application/ports/admin-repository.js";
import { createStrikeModule } from "../src/modules/strikes/index.js";
import { AppError } from "../src/shared/errors/app-error.js";
import { errorHandler } from "../src/shared/http/error-handler.js";
import { requestId } from "../src/shared/http/request-id.js";

const config = {
  API_PUBLIC_URL: "https://api.milox.in",
  JWT_ACCESS_SECRET: "spark-redemption-test-secret-0123456789abcd",
} as AppConfig;

const userId = "11111111-1111-4111-8111-111111111111";

function buildApp(
  database: PrismaClient,
  options: { verified?: boolean; auth?: boolean } = {},
) {
  const verified = options.verified ?? true;
  const auth = options.auth ?? true;

  const authenticate: RequestHandler = (req, _res, next) => {
    if (!auth) {
      resUnauthorized(next);
      return;
    }
    req.auth = { userId, role: "USER", emailVerified: verified };
    next();
  };
  const optionalAuthenticate: RequestHandler = (req, _res, next) => {
    if (auth) {
      req.auth = { userId, role: "USER", emailVerified: verified };
    }
    next();
  };
  const requireVerified: RequestHandler = (req, _res, next) => {
    if (!req.auth?.emailVerified) {
      next(
        new AppError("EMAIL_NOT_VERIFIED", "Email verification required", 403),
      );
      return;
    }
    next();
  };

  const mod = createStrikeModule(config, database, {
    authenticate,
    optionalAuthenticate,
    requireVerified,
  });

  const app = express();
  app.use(requestId);
  app.use(express.json());
  app.use("/api/v1/strikes", mod.catalogRouter);
  app.use(errorHandler);
  return app;
}

  function resUnauthorized(next: (err?: unknown) => void) {
    next(new AppError("UNAUTHENTICATED", "Authentication required", 401));
  }

describe("Spark redemption HTTP contract & validation", () => {
  it("rejects empty, duplicate, and invalid Spark kinds arrays on POST /api/v1/strikes/redeem", async () => {
    const db = {} as unknown as PrismaClient;
    const app = buildApp(db);

    const emptyRes = await request(app)
      .post("/api/v1/strikes/redeem")
      .set("Idempotency-Key", randomUUID())
      .send({ kinds: [] });
    expect(emptyRes.status).toBe(400);

    const dupRes = await request(app)
      .post("/api/v1/strikes/redeem")
      .set("Idempotency-Key", randomUUID())
      .send({ kinds: ["FIRE", "FIRE"] });
    expect(dupRes.status).toBe(400);

    const invalidRes = await request(app)
      .post("/api/v1/strikes/redeem")
      .set("Idempotency-Key", randomUUID())
      .send({ kinds: ["GOLD"] });
    expect(invalidRes.status).toBe(400);

    const missingKey = await request(app)
      .post("/api/v1/strikes/redeem")
      .send({ kinds: ["FIRE"] });
    expect(missingKey.status).toBe(400);
  });

  it("requires verified email on POST /api/v1/strikes/redeem", async () => {
    const db = {} as unknown as PrismaClient;
    const app = buildApp(db, { verified: false });

    const res = await request(app)
      .post("/api/v1/strikes/redeem")
      .set("Idempotency-Key", randomUUID())
      .send({ kinds: ["FIRE"] });
    expect(res.status).toBe(403);
  });

  it("enforces suspended/banned recipient exclusion on GET /api/v1/strikes/redeemable", async () => {
    const db = {
      user: {
        findUnique: vi
          .fn()
          .mockResolvedValue({ status: "SUSPENDED", deletedAt: null }),
      },
    } as unknown as PrismaClient;
    const app = buildApp(db);

    const res = await request(app).get("/api/v1/strikes/redeemable");
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("ACCOUNT_NOT_ACTIVE");
  });

  it("returns 100% persisted breakdown across all 5 Spark kinds", async () => {
    const db = {
      user: {
        findUnique: vi
          .fn()
          .mockResolvedValue({ status: "ACTIVE", deletedAt: null }),
      },
      $queryRaw: vi.fn().mockResolvedValue([
        { kind: "FIRE", count: 10, points: 50 },
        { kind: "LOVE", count: 5, points: 50 },
        { kind: "LIGHTNING", count: 1, points: 15 },
        { kind: "DIAMOND", count: 2, points: 50 },
        { kind: "ROYAL", count: 2, points: 80 },
      ]),
      strikeRedemption: {
        aggregate: vi.fn().mockResolvedValue({ _sum: { creditedPoints: 120 } }),
      },
      wallet: {
        findUnique: vi.fn().mockResolvedValue({ balance: 500 }),
      },
    } as unknown as PrismaClient;

    const app = buildApp(db);
    const res = await request(app).get("/api/v1/strikes/redeemable");

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      redeemablePoints: 245,
      redeemableCount: 20,
      lifetimeRedeemedPoints: 120,
      walletBalance: 500,
      breakdown: [
        { kind: "FIRE", label: "Fire", unitPoints: 5, count: 10, points: 50 },
        { kind: "LOVE", label: "Love", unitPoints: 10, count: 5, points: 50 },
        {
          kind: "LIGHTNING",
          label: "Lightning",
          unitPoints: 15,
          count: 1,
          points: 15,
        },
        {
          kind: "DIAMOND",
          label: "Diamond",
          unitPoints: 25,
          count: 2,
          points: 50,
        },
        { kind: "ROYAL", label: "Royal", unitPoints: 40, count: 2, points: 80 },
      ],
    });
  });

  it("enforces rate limit on POST /api/v1/strikes/redeem without crediting on 429", async () => {
    const db = {
      user: {
        findUnique: vi
          .fn()
          .mockResolvedValue({ status: "ACTIVE", deletedAt: null }),
      },
      strikeRedemption: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
      $transaction: vi.fn(async (cb: (tx: unknown) => unknown) => {
        const tx = {
          user: {
            findUnique: vi
              .fn()
              .mockResolvedValue({ status: "ACTIVE", deletedAt: null }),
          },
          strikeRedemption: {
            findUnique: vi.fn().mockResolvedValue(null),
          },
          wallet: {
            findUnique: vi.fn().mockResolvedValue({ userId }),
          },
          $queryRaw: vi.fn().mockResolvedValue([]),
        };
        return cb(tx);
      }),
    } as unknown as PrismaClient;

    const app = buildApp(db);

    for (let i = 0; i < 10; i += 1) {
      const res = await request(app)
        .post("/api/v1/strikes/redeem")
        .set("Idempotency-Key", randomUUID())
        .send({ kinds: ["FIRE"] });
      expect(res.status).toBe(409);
    }

    const limited = await request(app)
      .post("/api/v1/strikes/redeem")
      .set("Idempotency-Key", randomUUID())
      .send({ kinds: ["FIRE"] });
    expect(limited.status).toBe(429);
  });

  it("restricts admin redemption reporting and abuse monitor to authorized admins", async () => {
    ttlCacheClear();
    function buildAdminHarness(role: "USER" | "MODERATOR" | "ADMIN") {
      const db = {
        user: {
          findFirst: vi.fn(
            async (args: { where?: { role?: { in?: string[] } } }) => {
              const allowed = args?.where?.role?.in ?? [];
              if (!allowed.includes(role)) return null;
              return { id: userId };
            },
          ),
        },
        $queryRaw: vi.fn().mockResolvedValue([]),
        walletTransaction: { findMany: vi.fn().mockResolvedValue([]) },
      } as unknown as PrismaClient;

      const repo = {} as AdminRepository;
      const service = new AdminService(repo, "/tmp/uploads", undefined, db);
      const controller = new AdminController(
        service,
        "/tmp/uploads",
        {} as never,
      );
      const auth: RequestHandler = (req, _res, next) => {
        req.auth = { userId, role, emailVerified: true };
        next();
      };
      const app = express();
      app.use(requestId);
      app.use(express.json());
      app.use("/api/v1/admin", createAdminRouter(controller, db, auth));
      app.use(errorHandler);
      return app;
    }

    const userRes = await request(buildAdminHarness("USER")).get(
      "/api/v1/admin/strikes/redemptions",
    );
    expect(userRes.status).toBe(403);

    const modAbuseRes = await request(buildAdminHarness("MODERATOR")).get(
      "/api/v1/admin/strikes/abuse-monitor",
    );
    expect(modAbuseRes.status).toBe(403);

    const adminRedeemRes = await request(buildAdminHarness("ADMIN")).get(
      "/api/v1/admin/strikes/redemptions",
    );
    expect(adminRedeemRes.status).toBe(200);
    expect(adminRedeemRes.body.data).toMatchObject({
      items: [],
      total: 0,
      summary: {
        totalRedemptions: 0,
        totalSparksRedeemed: 0,
        totalPointsCredited: 0,
      },
    });

    const adminAbuseRes = await request(buildAdminHarness("ADMIN")).get(
      "/api/v1/admin/strikes/abuse-monitor",
    );
    expect(adminAbuseRes.status).toBe(200);
    expect(adminAbuseRes.body.data).toMatchObject({
      windowDays: 7,
      highVolumeRecipients: [],
      frequentRedeemers: [],
    });
  });

  it("caches abuse-monitor responses via ttlGetOrSet and maps SQL statement timeouts to 503", async () => {
    ttlCacheClear();
    const qSpy = vi.fn().mockResolvedValue([]);
    const cacheDb = {
      $queryRaw: qSpy,
    } as unknown as PrismaClient;
    const service = new AdminService({} as AdminRepository, "/tmp/uploads", undefined, cacheDb);

    await Promise.all([
      service.getSparkAbuseMonitor(7),
      service.getSparkAbuseMonitor(7),
    ]);
    expect(qSpy).toHaveBeenCalledTimes(1);

    const timeoutDb = {
      $queryRaw: vi.fn().mockRejectedValue(
        Object.assign(new Error("canceling statement due to statement timeout"), {
          code: "57014",
        }),
      ),
    } as unknown as PrismaClient;
    await expect(getAdminSparkAbuseMonitor(timeoutDb, 7)).rejects.toMatchObject({
      code: "ABUSE_MONITOR_TIMEOUT",
      statusCode: 503,
    });
  });
});
