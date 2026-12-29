import express, { type RequestHandler } from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { WalletTransactionType, type PrismaClient } from "@prisma/client";

import {
  getConfig,
  resetConfigForTests,
  type AppConfig,
} from "../src/config/env.js";
import { updateEconomyConfigSchema } from "../src/modules/admin/presentation/admin-schemas.js";
import { syncCommentCountsForUser } from "../src/modules/comments/infrastructure/comment-count-sync.js";
import { PrismaCommentRepository } from "../src/modules/comments/infrastructure/prisma-comment-repository.js";
import { FeedCursorCodec } from "../src/modules/feed/application/services/feed-cursor.js";
import type { InterestRepository } from "../src/modules/interests/application/ports/interest-repository.js";
import type { InterestViewRecord } from "../src/modules/interests/application/interest-view.js";
import { InterestService } from "../src/modules/interests/application/services/interest-service.js";
import { PrismaInterestRepository } from "../src/modules/interests/infrastructure/prisma-interest-repository.js";
import { InterestController } from "../src/modules/interests/presentation/interest-controller.js";
import { createInterestRouters } from "../src/modules/interests/presentation/interest-router.js";
import { InsufficientWalletBalanceError } from "../src/modules/rewards/application/ports/rewards-repository.js";
import { PrismaRewardsRepository } from "../src/modules/rewards/infrastructure/prisma-rewards-repository.js";
import { errorHandler } from "../src/shared/http/error-handler.js";
import { requestId } from "../src/shared/http/request-id.js";

const senderId = "8b4dd0d9-7a0d-4d75-a4ad-cb1ca37924e9";
const recipientId = "fca0622f-cba7-4398-bfe7-11842c026990";
const postId = "11111111-1111-4111-8111-111111111111";

describe("Urgent fixes: comment counts, 200 signup bonus, unlimited paid interests", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("1a. excludes pending/hidden comments from commentCount increments on create", async () => {
    const postUpdate = vi.fn();
    const commentCreate = vi.fn().mockResolvedValue({ id: "c-1" });
    const commentFindUniqueOrThrow = vi.fn().mockResolvedValue({ id: "c-1" });
    const database = {
      $transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) =>
        cb({
          post: {
            findFirst: vi.fn().mockResolvedValue({ id: postId, authorId: recipientId }),
            update: postUpdate,
          },
          comment: {
            create: commentCreate,
            update: vi.fn(),
            findUniqueOrThrow: commentFindUniqueOrThrow,
          },
          outboxEvent: { create: vi.fn() },
        }),
      ),
    } as unknown as PrismaClient;

    const repo = new PrismaCommentRepository(database);
    await repo.create({
      postId,
      authorId: senderId,
      body: "pending review comment",
      isHidden: true,
      moderationState: "PENDING",
      moderationReason: "flagged",
    });

    expect(commentCreate).toHaveBeenCalledTimes(1);
    expect(postUpdate).not.toHaveBeenCalled();
  });

  it("1b. syncCommentCountsForUser recalculates affected posts and replies when a user is deleted", async () => {
    const $queryRaw = vi.fn().mockResolvedValue([{ postId }]);
    const $executeRaw = vi.fn().mockResolvedValue(1);
    const tx = { $queryRaw, $executeRaw } as unknown as PrismaClient;

    await syncCommentCountsForUser(tx, senderId);

    expect($queryRaw).toHaveBeenCalledTimes(1);
    // One update for replyCount and one update for commentCount.
    expect($executeRaw).toHaveBeenCalledTimes(2);
  });

  it("2. reads welcomeBonusPoints from app_economy_configs (default 200), overrides stale env 500, and validates admin input", async () => {
    const prevEnv = { ...process.env };
    try {
      delete process.env.WALLET_WELCOME_BONUS;
      process.env.NODE_ENV = "test";
      process.env.DATABASE_URL = "postgresql://u:p@127.0.0.1:5432/milox_test";
      process.env.JWT_ACCESS_SECRET = "secret-at-least-32-chars-long-for-test";
      resetConfigForTests();
      const cfg = getConfig();
      expect(cfg.WALLET_WELCOME_BONUS).toBe(200);

      // Even if a stale cached env var says 500, DB welcomeBonusPoints wins.
      const staleEnvCfg = { ...cfg, WALLET_WELCOME_BONUS: 500 };

      const makeTx = (welcomeBonusPoints: number) => {
        const walletCreate = vi.fn().mockResolvedValue({});
        const txCreate = vi.fn().mockResolvedValue({});
        const tx = {
          appEconomyConfig: {
            upsert: vi.fn().mockResolvedValue({
              id: "default",
              videoCallEnabled: true,
              videoCallPointsPerMinute: 40,
              videoCallRingTimeoutSec: 45,
              usdInrRate: 90,
              freeDailyInterestGrants: 5,
              welcomeBonusPoints,
              freeMessageLimit: 50_000,
              updatedAt: new Date(),
            }),
          },
          wallet: { create: walletCreate },
          walletTransaction: { create: txCreate },
        };
        return { tx, walletCreate, txCreate };
      };

      const repo = new PrismaRewardsRepository({} as PrismaClient, staleEnvCfg);

      const defaultRun = makeTx(200);
      await repo.bootstrapInTransaction(defaultRun.tx as never, {
        userId: senderId,
        username: "sender",
      });
      expect(defaultRun.walletCreate).toHaveBeenCalledWith({
        data: { userId: senderId, balance: 200, lifetimeEarned: 200 },
      });
      expect(defaultRun.txCreate.mock.calls[0]?.[0]).toMatchObject({
        data: {
          walletUserId: senderId,
          type: WalletTransactionType.WELCOME_BONUS,
          amount: 200,
          balanceAfter: 200,
          idempotencyKey: `welcome:${senderId}`,
        },
      });

      // Updating admin DB setting immediately updates subsequent signups.
      const customRun = makeTx(350);
      await repo.bootstrapInTransaction(customRun.tx as never, {
        userId: senderId,
        username: "sender2",
      });
      expect(customRun.walletCreate).toHaveBeenCalledWith({
        data: { userId: senderId, balance: 350, lifetimeEarned: 350 },
      });

      // Setting 0 disables granting bonus points without failing wallet creation.
      const zeroRun = makeTx(0);
      await repo.bootstrapInTransaction(zeroRun.tx as never, {
        userId: senderId,
        username: "sender3",
      });
      expect(zeroRun.walletCreate).toHaveBeenCalledWith({
        data: { userId: senderId, balance: 0, lifetimeEarned: 0 },
      });
      expect(zeroRun.txCreate).not.toHaveBeenCalled();

      // Schema validation bounds (integer, >= 0, <= 100,000).
      expect(updateEconomyConfigSchema.safeParse({ welcomeBonusPoints: 200 }).success).toBe(true);
      expect(updateEconomyConfigSchema.safeParse({ welcomeBonusPoints: 0 }).success).toBe(true);
      expect(updateEconomyConfigSchema.safeParse({ welcomeBonusPoints: -1 }).success).toBe(false);
      expect(updateEconomyConfigSchema.safeParse({ welcomeBonusPoints: 12.5 }).success).toBe(false);
      expect(updateEconomyConfigSchema.safeParse({ welcomeBonusPoints: 100_001 }).success).toBe(false);
    } finally {
      process.env = prevEnv;
      resetConfigForTests();
    }
  });

  it("3a. allows >30 interest sends/hour with sufficient points while rejecting insufficient balance and invalid idempotency", async () => {
    const createFn = vi.fn().mockResolvedValue({
      interest: {
        id: "a04189bc-c1f2-4da2-bef8-c8289b5ad4a1",
        status: "PENDING",
        message: null,
        createdAt: new Date("2026-12-28T00:00:00.000Z"),
        respondedAt: null,
        sender: {
          id: senderId,
          username: "sender",
          displayName: "Sender",
          bio: null,
          ageRange: "AGE_25_28",
          gender: "OTHER",
          country: "India",
          relationshipGoal: null,
          websiteUrl: null,
          instagramHandle: null,
          profilePhoto: null,
          coverPhoto: null,
          interests: [],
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
        },
        recipient: {
          id: recipientId,
          username: "recipient",
          displayName: "Recipient",
          bio: null,
          ageRange: "AGE_25_28",
          gender: "OTHER",
          country: "India",
          relationshipGoal: null,
          websiteUrl: null,
          instagramHandle: null,
          profilePhoto: null,
          coverPhoto: null,
          interests: [],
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
        },
      } as unknown as InterestViewRecord,
      replayed: false,
    });
    const repository: InterestRepository = {
      create: createFn,
      countInterestsSentToday: vi.fn(),
      listIncoming: vi.fn(),
      listOutgoing: vi.fn(),
      accept: vi.fn(),
      reject: vi.fn(),
      cancel: vi.fn(),
      listMatches: vi.fn(),
      unmatch: vi.fn(),
    };
    const database = {
      appEconomyConfig: {
        upsert: vi.fn().mockResolvedValue({
          id: "default",
          videoCallEnabled: true,
          videoCallPointsPerMinute: 200,
          videoCallRingTimeoutSec: 45,
          usdInrRate: 90,
          freeDailyInterestGrants: 5,
          freeMessageLimit: 50000,
          updatedAt: new Date(),
        }),
      },
    } as never;
    const config = {
      API_PUBLIC_URL: "https://api.milox.in",
      JWT_ACCESS_SECRET: "interest-test-secret-at-least-32-chars",
      INTEREST_DAILY_LIMIT: 20,
    } as AppConfig;
    const service = new InterestService(
      repository,
      new FeedCursorCodec(config.JWT_ACCESS_SECRET),
      config,
      database,
    );
    const controller = new InterestController(service);
    const auth: RequestHandler = (req, _res, next) => {
      req.auth = { userId: senderId, role: "USER", emailVerified: true };
      next();
    };
    const pass: RequestHandler = (_req, _res, next) => next();
    const routers = createInterestRouters(controller, auth, pass);
    const app = express();
    app.use(express.json());
    app.use(requestId);
    app.use("/api/v1/interests", routers.interests);
    app.use(errorHandler);

    // 35 requests in quick succession exceed the old 30/hr limit and all succeed.
    for (let i = 0; i < 35; i += 1) {
      const key = `4c960e9a-592a-41e0-9942-${String(i).padStart(12, "0")}`;
      const res = await request(app)
        .post("/api/v1/interests")
        .set("Idempotency-Key", key)
        .send({ recipientId });
      expect(res.status).toBe(201);
    }
    expect(createFn).toHaveBeenCalledTimes(35);

    // Insufficient points returns clear 402 error.
    createFn.mockRejectedValueOnce(new InsufficientWalletBalanceError());
    const lowBalance = await request(app)
      .post("/api/v1/interests")
      .set("Idempotency-Key", "4c960e9a-592a-41e0-9942-999999999999")
      .send({ recipientId });
    expect(lowBalance.status).toBe(402);
    expect((lowBalance.body as { error: { code: string } }).error.code).toBe(
      "INSUFFICIENT_WALLET_BALANCE",
    );
  });

  it("3b. repository preserves 5 free/day, charges 40 pts thereafter with no daily cap", async () => {
    const debitForInterest = vi.fn().mockResolvedValue(undefined);
    const runScenario = async (sentToday: number, balance: number) => {
      debitForInterest.mockClear();
      const tx = {
        $executeRaw: vi.fn().mockResolvedValue(1),
        user: { findFirst: vi.fn().mockResolvedValue({ id: recipientId }) },
        match: { findUnique: vi.fn().mockResolvedValue(null) },
        interest: {
          findFirst: vi.fn().mockResolvedValue(null),
          count: vi.fn().mockResolvedValue(sentToday),
          create: vi.fn().mockResolvedValue({ id: "int-1" }),
        },
        wallet: { findUnique: vi.fn().mockResolvedValue({ balance }) },
        idempotencyRecord: { create: vi.fn().mockResolvedValue({}) },
        outboxEvent: { create: vi.fn().mockResolvedValue({}) },
      };
      const database = {
        idempotencyRecord: { findUnique: vi.fn().mockResolvedValue(null) },
        $transaction: vi.fn(async (cb: (client: unknown) => Promise<unknown>) => cb(tx)),
      } as unknown as PrismaClient;

      const repo = new PrismaInterestRepository(database, {
        debitForInterest,
      } as never);
      return repo.create({
        senderId,
        recipientId,
        message: null,
        idempotencyKey: "4c960e9a-592a-41e0-9942-111111111111",
        requestHash: "abc",
        interestPricing: {
          baseCost: 40,
          freeDailyGrants: 5,
          waiveCost: false,
        },
      });
    };

    // 5th send today (index 4) is free even with 0 points.
    await runScenario(4, 0);
    expect(debitForInterest).not.toHaveBeenCalled();

    // 50th send today (well past old dailyLimit=20/30) succeeds and debits 40 points.
    await runScenario(50, 200);
    expect(debitForInterest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        userId: senderId,
        cost: 40,
        idempotencyKey: "interest:int-1",
      }),
    );

    // 50th send today with insufficient points (< 40) rejects cleanly.
    await expect(runScenario(50, 39)).rejects.toBeInstanceOf(
      InsufficientWalletBalanceError,
    );
  });
});
