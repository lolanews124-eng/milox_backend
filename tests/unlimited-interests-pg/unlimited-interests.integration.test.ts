import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { PaymentGateway, PrismaClient, UnlimitedInterestEntitlementStatus } from "@prisma/client";
import EmbeddedPostgres from "embedded-postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../../src/config/env.js";
import { FeedCursorCodec } from "../../src/modules/feed/application/services/feed-cursor.js";
import { InterestService } from "../../src/modules/interests/application/services/interest-service.js";
import { PrismaInterestRepository } from "../../src/modules/interests/infrastructure/prisma-interest-repository.js";
import { GooglePlayService } from "../../src/modules/payments/application/google-play-service.js";
import { PaypalService } from "../../src/modules/payments/application/paypal-service.js";
import { RazorpayService } from "../../src/modules/payments/application/razorpay-service.js";
import {
  listUnlimitedInterestAdminReport,
  UNLIMITED_INTERESTS_1_DAY_DURATION_MS,
  UNLIMITED_INTERESTS_1_DAY_PRODUCT_ID,
} from "../../src/modules/payments/application/unlimited-interests.js";
import { VerifiedBadgeService } from "../../src/modules/premium/application/verified-badge-service.js";
import { PrismaRewardsRepository } from "../../src/modules/rewards/infrastructure/prisma-rewards-repository.js";
import { RewardsService } from "../../src/modules/rewards/application/services/rewards-service.js";

const PG_PORT = 55441;
const PG_USER = "milox_test";
const PG_PASSWORD = "milox_test_password";
const PG_DB = "milox_unlimited_interests_test";

const TEST_CONFIG = {
  NODE_ENV: "test",
  PORT: 3001,
  PUBLIC_WEB_ORIGIN: "https://milox.in",
  API_PUBLIC_URL: "https://api.milox.in",
  JWT_ACCESS_SECRET: "unlimited-interests-pg-secret-0123456789",
  INTEREST_DAILY_LIMIT: 5,
  FREE_DAILY_INTEREST_GRANTS: 5,
  GOOGLE_PLAY_BILLING_ENABLED: true,
  GOOGLE_PLAY_PACKAGE_NAME: "com.milox.milox_mobile",
  GOOGLE_PLAY_SERVICE_ACCOUNT_PATH: "",
  GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: "",
  GOOGLE_PLAY_RTDN_AUDIENCE: "",
  GOOGLE_PLAY_RTDN_SERVICE_ACCOUNT_EMAIL: "",
  GOOGLE_PLAY_VOIDED_SYNC_MS: 1_800_000,
  RAZORPAY_KEY_ID: "rzp_test",
  RAZORPAY_KEY_SECRET: "rzp_sec",
} as unknown as AppConfig;

describe("1-Day Unlimited Interests PostgreSQL integration & concurrency", () => {
  let pg: EmbeddedPostgres;
  let dataDir = "";
  let database: PrismaClient;
  let interestService: InterestService;
  let rewardsService: RewardsService;
  let paypalService: PaypalService;
  let razorpayService: RazorpayService;
  let googlePlayService: GooglePlayService;

  let senderId = "";
  let intlSenderId = "";
  const recipients: string[] = [];

  beforeAll(async () => {
    dataDir = mkdtempSync(path.join(os.tmpdir(), "milox-unlim-pg-"));
    pg = new EmbeddedPostgres({
      databaseDir: dataDir,
      user: PG_USER,
      password: PG_PASSWORD,
      port: PG_PORT,
      persistent: false,
      initdbFlags: ["--encoding=UTF8", "--locale=C"],
    });
    await pg.initialise();
    await pg.start();
    await pg.createDatabase(PG_DB);

    const dbUrl = `postgresql://${PG_USER}:${PG_PASSWORD}@127.0.0.1:${PG_PORT}/${PG_DB}?schema=public`;
    execSync("npx prisma migrate deploy", {
      cwd: path.resolve(process.cwd()),
      env: { ...process.env, DATABASE_URL: dbUrl },
      stdio: "pipe",
    });

    database = new PrismaClient({ datasources: { db: { url: dbUrl } } });
    await database.$connect();

    await database.appEconomyConfig.upsert({
      where: { id: "default" },
      create: {
        id: "default",
        freeDailyInterestGrants: 5,
        usdInrRate: 85,
      },
      update: {
        freeDailyInterestGrants: 5,
        usdInrRate: 85,
      },
    });

    const rewardsRepo = new PrismaRewardsRepository(database, TEST_CONFIG);
    rewardsService = new RewardsService(rewardsRepo, TEST_CONFIG, database);
    const interestRepo = new PrismaInterestRepository(database, rewardsRepo);
    interestService = new InterestService(
      interestRepo,
      new FeedCursorCodec(TEST_CONFIG.JWT_ACCESS_SECRET),
      TEST_CONFIG,
      database,
    );

    const badgeService = new VerifiedBadgeService(database);
    paypalService = new PaypalService(
      database,
      TEST_CONFIG,
      {
        requireConfigured: async () => undefined,
        isConfigured: async () => true,
        createOrder: vi.fn(async () => ({
          id: `PP_ORD_${randomUUID()}`,
          approvalUrl: "https://paypal.test/approve",
        })),
      } as never,
      badgeService,
    );
    let lastOrderId = "";
    razorpayService = new RazorpayService(
      database,
      TEST_CONFIG,
      {
        isConfigured: async () => true,
        requireConfigured: async () => ({
          keyId: "rzp_test",
          keySecret: "sec",
          webhookSecret: "wh",
        }),
        createOrder: vi.fn(async ({ amountMinor }) => {
          lastOrderId = `rzp_ord_${randomUUID().slice(0, 8)}`;
          return {
            id: lastOrderId,
            amount: amountMinor,
          };
        }),
        verifyPaymentSignature: vi.fn(() => true),
        verifyWebhookSignature: vi.fn(() => true),
        fetchPayment: vi.fn(async (id: string) => ({
          id,
          order_id: lastOrderId,
          status: "captured",
          amount: 9900,
          currency: "INR",
        })),
      } as never,
      paypalService,
    );
    googlePlayService = new GooglePlayService(
      database,
      TEST_CONFIG,
      {
        isConfigured: () => true,
        getProductPurchase: vi.fn(async () => ({
          purchaseState: 0,
          acknowledgementState: 0,
          consumptionState: 0,
          orderId: `GPA.PG.${randomUUID().slice(0, 8)}`,
        })),
        consumeProductPurchase: vi.fn(async () => undefined),
        acknowledgeProductPurchase: vi.fn(async () => undefined),
        listVoidedPurchases: vi.fn(async () => ({ voidedPurchases: [] })),
      } as never,
      badgeService,
    );

    senderId = randomUUID();
    intlSenderId = randomUUID();

    for (const u of [
      { id: senderId, username: "pg_sender_in", country: "India", email: "in@test.milox.in" },
      { id: intlSenderId, username: "pg_sender_us", country: "United States", email: "us@test.milox.in" },
    ]) {
      await database.user.create({
        data: {
          id: u.id,
          username: u.username,
          usernameNormalized: u.username.toLowerCase(),
          email: u.email,
          emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
          country: u.country,
          ageRange: "AGE_25_28",
          gender: "OTHER",
          role: "USER",
          passwordHash: "hash",
          status: "ACTIVE",
        },
      });
      await database.wallet.create({
        data: { userId: u.id, balance: 20, lifetimeEarned: 20, lifetimeSpent: 0 },
      });
    }

    for (let i = 0; i < 20; i += 1) {
      const rid = randomUUID();
      const rname = `pg_recip_${i}`;
      recipients.push(rid);
      await database.user.create({
        data: {
          id: rid,
          username: rname,
          usernameNormalized: rname,
          email: `r${i}@test.milox.in`,
          emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
          country: "India",
          ageRange: "AGE_25_28",
          gender: "OTHER",
          role: "USER",
          passwordHash: "hash",
          status: "ACTIVE",
        },
      });
    }
  }, 120_000);

  afterAll(async () => {
    if (database) await database.$disconnect().catch(() => undefined);
    if (pg) await pg.stop().catch(() => undefined);
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  });

  it("enforces free daily interests, paid fallback, 24h ₹99 pass activation, concurrency, exact expiry, repeat purchase, refund revocation, and admin reporting", async () => {
    // 1. First 5 interests today are free (daily send mission may credit +10 -> 30 pts, still < 40)
    for (let i = 0; i < 5; i += 1) {
      await interestService.create(
        senderId,
        { recipientId: recipients[i]! },
        randomUUID(),
      );
    }
    const afterFiveWallet = await rewardsService.getWallet(senderId);
    const balanceBeforePass = afterFiveWallet.balance;
    expect(balanceBeforePass).toBeLessThan(40);
    expect(afterFiveWallet.freeInterestsRemaining).toBe(0);
    expect(afterFiveWallet.interestSendCost).toBe(40);

    // 2. 6th interest costs 40 points and fails when balance < 40
    await expect(
      interestService.create(senderId, { recipientId: recipients[5]! }, randomUUID()),
    ).rejects.toMatchObject({
      code: "INSUFFICIENT_WALLET_BALANCE",
      statusCode: 402,
    });

    // 3. Pending / failed Razorpay checkout does NOT activate entitlement
    const pendingRzp = await razorpayService.createCheckout(
      senderId,
      { kind: "UNLIMITED_INTERESTS_1_DAY" },
      { country: "India", chargeCurrency: "INR", usdInrRate: 85 },
    );
    expect(pendingRzp.amountMinor).toBe(9900);
    const beforePayStatus = await interestService.getEntitlementStatus(senderId);
    expect(beforePayStatus.isActive).toBe(false);
    expect(beforePayStatus.status).toBe("NONE");

    // 4. Verified Razorpay payment activates exact 24-hour entitlement with 0 wallet points credited
    await razorpayService.verifyAndFulfill({
      orderId: pendingRzp.providerOrderId,
      paymentId: "pay_pg_unlim_1",
      signature: "sig_ok",
      userId: senderId,
    });

    // Replay verification must NOT extend expiry or create a second row
    await paypalService.fulfillExternalCapture(pendingRzp.checkoutId, "pay_pg_unlim_1");

    const activeStatus = await interestService.getEntitlementStatus(senderId);
    expect(activeStatus.isActive).toBe(true);
    expect(activeStatus.status).toBe("ACTIVE");
    expect(activeStatus.effectiveInterestCost).toBe(0);
    const activeRows = await database.unlimitedInterestEntitlement.findMany({
      where: { userId: senderId },
    });
    expect(activeRows).toHaveLength(1);
    const firstEnt = activeRows[0]!;
    expect(firstEnt.expiresAt.getTime() - firstEnt.purchasedAt.getTime()).toBe(
      UNLIMITED_INTERESTS_1_DAY_DURATION_MS,
    );

    // 5. Concurrent interest sends during active entitlement deduct 0 wallet points
    await Promise.all(
      [5, 6, 7, 8, 9].map((idx) =>
        interestService.create(
          senderId,
          { recipientId: recipients[idx]! },
          randomUUID(),
        ),
      ),
    );
    const activeWallet = await rewardsService.getWallet(senderId);
    expect(activeWallet.balance).toBe(balanceBeforePass);
    expect(activeWallet.lifetimeEarned).toBe(balanceBeforePass);
    expect(activeWallet.interestSendCost).toBe(0);
    expect(activeWallet.unlimitedInterestsActive).toBe(true);

    // 6. Exact 24h expiry immediately resumes paid interest pricing without restart/logout
    await database.unlimitedInterestEntitlement.update({
      where: { id: firstEnt.id },
      data: {
        purchasedAt: new Date(Date.now() - UNLIMITED_INTERESTS_1_DAY_DURATION_MS - 60_000),
        expiresAt: new Date(Date.now() - 1_000),
      },
    });

    const expiredStatus = await interestService.getEntitlementStatus(senderId);
    expect(expiredStatus.isActive).toBe(false);
    expect(expiredStatus.status).toBe("EXPIRED");
    expect(expiredStatus.effectiveInterestCost).toBe(40);

    await expect(
      interestService.create(senderId, { recipientId: recipients[10]! }, randomUUID()),
    ).rejects.toMatchObject({
      code: "INSUFFICIENT_WALLET_BALANCE",
      statusCode: 402,
    });

    // With sufficient points after expiry, interest deducts 40 points normally
    await database.wallet.update({
      where: { userId: senderId },
      data: { balance: 100, lifetimeEarned: 100 },
    });
    await interestService.create(
      senderId,
      { recipientId: recipients[10]! },
      randomUUID(),
    );
    const afterPaidWallet = await rewardsService.getWallet(senderId);
    expect(afterPaidWallet.balance).toBe(60);

    // 7. Repeat purchase after expiry via Google Play works and grants fresh 24h pass
    const repeatGp = await googlePlayService.verifyAndFulfill(senderId, {
      productId: UNLIMITED_INTERESTS_1_DAY_PRODUCT_ID,
      purchaseToken: "tok-pg-repeat-1",
      packageName: "com.milox.milox_mobile",
      kind: "UNLIMITED_INTERESTS_1_DAY",
    });
    expect(repeatGp.fulfilled).toBe(true);
    expect(repeatGp.pointsCredited).toBe(0);
    await interestService.create(
      senderId,
      { recipientId: recipients[11]! },
      randomUUID(),
    );
    expect((await rewardsService.getWallet(senderId)).balance).toBe(60);

    // 8. Refund revocation immediately terminates unlimited access
    await googlePlayService.revokePurchaseByToken(
      "tok-pg-repeat-1",
      "Play refund",
      "VOIDED",
    );
    const revokedStatus = await interestService.getEntitlementStatus(senderId);
    expect(revokedStatus.isActive).toBe(false);
    expect(revokedStatus.status).toBe("REVOKED");
    expect(revokedStatus.effectiveInterestCost).toBe(40);

    // 9. International PayPal purchase + Admin report accuracy
    const usCheckout = await paypalService.createCheckout(
      intlSenderId,
      { kind: "UNLIMITED_INTERESTS_1_DAY" },
      { country: "United States", chargeCurrency: "USD", usdInrRate: 85 },
    );
    await paypalService.fulfillExternalCapture(usCheckout.checkoutId, "PP_CAP_PG_1");

    const adminReport = await listUnlimitedInterestAdminReport(database, {
      page: 1,
      limit: 20,
      status: "ALL",
      provider: "ALL",
    });
    expect(adminReport.summary.totalPurchases).toBe(3);
    expect(adminReport.summary.activeEntitlements).toBe(1);
    expect(adminReport.summary.expiredEntitlements).toBe(1);
    expect(adminReport.summary.revokedEntitlements).toBe(1);
    expect(adminReport.summary.revenueByCurrency).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ currency: "INR", amountMinor: 9900, count: 1 }),
        expect.objectContaining({ currency: "USD", amountMinor: Math.round(9900 / 85), count: 1 }),
      ]),
    );
    expect(UnlimitedInterestEntitlementStatus.ACTIVE).toBe("ACTIVE");
    expect(PaymentGateway.RAZORPAY).toBe("RAZORPAY");
  }, 60_000);
});
