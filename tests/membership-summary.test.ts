import express, { type RequestHandler } from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";

import {
  FREE_ENTITLEMENTS,
  resolveUserMembershipSummary,
  type UserEntitlements,
} from "../src/modules/premium/application/entitlements.js";
import { UserController } from "../src/modules/users/presentation/user-controller.js";
import { createUserRouter } from "../src/modules/users/presentation/user-router.js";
import type { UserService } from "../src/modules/users/application/services/user-service.js";
import { errorHandler } from "../src/shared/http/error-handler.js";
import { requestId } from "../src/shared/http/request-id.js";

describe("resolveUserMembershipSummary", () => {
  it("returns ACTIVE without querying expired rows when entitlements are active", async () => {
    const findFirst = vi.fn();
    const database = { userSubscription: { findFirst } } as unknown as PrismaClient;
    const activeEntitlements: UserEntitlements = {
      ...FREE_ENTITLEMENTS,
      tier: "GOLD",
      planCode: "MILOX_GOLD",
      planName: "Milox Gold",
      expiresAt: "2027-01-01T00:00:00.000Z",
      isPremium: true,
    };

    const summary = await resolveUserMembershipSummary(
      database,
      "user-1",
      activeEntitlements,
    );

    expect(summary).toEqual({
      membershipStatus: "ACTIVE",
      lastExpiredPlanName: null,
      lastExpiredPlanCode: null,
      lastExpiredAt: null,
    });
    expect(findFirst).not.toHaveBeenCalled();
  });

  it("returns EXPIRED with last plan details when user had a prior paid subscription", async () => {
    const endedAt = new Date("2026-11-15T12:00:00.000Z");
    const findFirst = vi.fn().mockResolvedValue({
      endsAt: endedAt,
      plan: { name: "Milox Plus", code: "MILOX_PLUS" },
    });
    const database = { userSubscription: { findFirst } } as unknown as PrismaClient;

    const summary = await resolveUserMembershipSummary(
      database,
      "user-1",
      FREE_ENTITLEMENTS,
    );

    expect(summary).toEqual({
      membershipStatus: "EXPIRED",
      lastExpiredPlanName: "Milox Plus",
      lastExpiredPlanCode: "MILOX_PLUS",
      lastExpiredAt: endedAt.toISOString(),
    });
  });

  it("returns FREE when user has never held a paid subscription", async () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const database = { userSubscription: { findFirst } } as unknown as PrismaClient;

    const summary = await resolveUserMembershipSummary(
      database,
      "user-1",
      FREE_ENTITLEMENTS,
    );

    expect(summary).toEqual({
      membershipStatus: "FREE",
      lastExpiredPlanName: null,
      lastExpiredPlanCode: null,
      lastExpiredAt: null,
    });
  });
});

describe("User entitlement cache headers", () => {
  it("sets Cache-Control: private, no-store on /me and /me/entitlements", async () => {
    const userService = {
      getMe: vi.fn().mockResolvedValue({ id: "u1", isPremium: true }),
      getEntitlements: vi.fn().mockResolvedValue(FREE_ENTITLEMENTS),
    } as unknown as UserService;
    const controller = new UserController(userService);
    const authenticate: RequestHandler = (req, _res, next) => {
      req.auth = { userId: "u1", role: "USER", emailVerified: true };
      next();
    };
    const app = express();
    app.use(requestId);
    app.use(
      "/api/v1/users",
      createUserRouter(controller, {
        authenticate,
        optionalAuthenticate: (_req, _res, next) => next(),
        requireVerified: (_req, _res, next) => next(),
      }),
    );
    app.use(errorHandler);

    const meRes = await request(app).get("/api/v1/users/me");
    expect(meRes.status).toBe(200);
    expect(meRes.headers["cache-control"]).toBe("private, no-store");

    const entRes = await request(app).get("/api/v1/users/me/entitlements");
    expect(entRes.status).toBe(200);
    expect(entRes.headers["cache-control"]).toBe("private, no-store");
  });
});
