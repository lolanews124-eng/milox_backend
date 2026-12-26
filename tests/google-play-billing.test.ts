import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  GooglePlayProductType,
  GooglePlayPurchaseStatus,
  PaymentGateway,
  PremiumBillingCycle,
  SubscriptionStatus,
  VerifiedBadgeOrderStatus,
} from "@prisma/client";

import type { AppConfig } from "../src/config/env.js";
import { CheckoutService } from "../src/modules/payments/application/checkout-service.js";
import { GooglePlayService } from "../src/modules/payments/application/google-play-service.js";
import { listUnifiedPaymentTransactions } from "../src/modules/payments/application/payment-admin-reports.js";
import type { GooglePlayBillingGateway } from "../src/modules/payments/infrastructure/google-play-client.js";
import { VerifiedBadgeService } from "../src/modules/premium/application/verified-badge-service.js";
import { AppError } from "../src/shared/errors/app-error.js";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    NODE_ENV: "test",
    PORT: 3001,
    PUBLIC_WEB_ORIGIN: "https://milox.in",
    API_PUBLIC_URL: "https://api.milox.in",
    JWT_ACCESS_SECRET: "a".repeat(32),
    GOOGLE_PLAY_BILLING_ENABLED: true,
    GOOGLE_PLAY_PACKAGE_NAME: "com.milox.milox_mobile",
    GOOGLE_PLAY_SERVICE_ACCOUNT_PATH: "",
    GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: "",
    GOOGLE_PLAY_RTDN_AUDIENCE: "https://api.milox.in/api/v1/payments/google-play/rtdn",
    GOOGLE_PLAY_RTDN_SERVICE_ACCOUNT_EMAIL: "pubsub@milox.iam.gserviceaccount.com",
    GOOGLE_PLAY_VOIDED_SYNC_MS: 1_800_000,
    ...overrides,
  } as AppConfig;
}

function createFakeStore() {
  const wallets = new Map<string, { userId: string; balance: number; lifetimeEarned: number; lifetimeSpent: number }>([
    ["user-1", { userId: "user-1", balance: 100, lifetimeEarned: 100, lifetimeSpent: 0 }],
    ["user-2", { userId: "user-2", balance: 100, lifetimeEarned: 100, lifetimeSpent: 0 }],
  ]);
  const walletTx = new Map<string, Record<string, unknown>>();
  const purchases = new Map<string, Record<string, unknown>>();
  const subscriptions: Array<Record<string, unknown>> = [];
  const badgeOrders: Array<Record<string, unknown>> = [];
  const rtdnEvents = new Map<string, Record<string, unknown>>();
  const users = new Map<string, Record<string, unknown>>([
    ["user-1", { id: "user-1", username: "alice", country: "United States", isVerifiedBadge: false, verifiedBadgeExpiresAt: null, premiumTier: "FREE", premiumExpiresAt: null, discoverBoost: 0 }],
    ["user-2", { id: "user-2", username: "bob", country: "India", isVerifiedBadge: false, verifiedBadgeExpiresAt: null, premiumTier: "FREE", premiumExpiresAt: null, discoverBoost: 0 }],
  ]);

  const pointPacks = [
    {
      id: "pack-5000",
      currency: "USD",
      amountMinor: 500,
      points: 5000,
      label: "Starter pack",
      isActive: true,
      sortOrder: 0,
      googlePlayProductId: "milox_points_5000",
      googlePlayEligible: false, // Transferable points excluded initially
    },
    {
      id: "pack-eligible",
      currency: "USD",
      amountMinor: 200,
      points: 1000,
      label: "Eligible pack",
      isActive: true,
      sortOrder: 1,
      googlePlayProductId: "milox_points_1000_nontransfer",
      googlePlayEligible: true,
    },
  ];

  const planPrices = [
    {
      id: "price-plus-monthly",
      planId: "plan-plus",
      billingCycle: PremiumBillingCycle.MONTHLY,
      priceCents: 199,
      durationDays: 30,
      isActive: true,
      googlePlayProductId: "milox_plus",
      googlePlayBasePlanId: "monthly",
      googlePlayProductType: GooglePlayProductType.SUBSCRIPTION_PREPAID,
      plan: {
        id: "plan-plus",
        code: "MILOX_PLUS",
        tier: "PLUS",
        name: "Milox Plus",
        badgeLabel: "Plus",
        durationDays: 30,
        currency: "USD",
        includedPoints: 1000,
        grantVerifiedBadge: false,
        adsFree: true,
        houseAdsFree: false,
        profileViews: true,
        discoverBoost: 1,
        dailyInterestLimit: 30,
        interstitialAdsFree: true,
        directMessageEnabled: false,
        unlimitedMessaging: false,
        isActive: true,
      },
    },
    {
      id: "price-plus-yearly",
      planId: "plan-plus",
      billingCycle: PremiumBillingCycle.YEARLY,
      priceCents: 1990,
      durationDays: 365,
      isActive: true,
      googlePlayProductId: "milox_plus",
      googlePlayBasePlanId: "yearly",
      googlePlayProductType: GooglePlayProductType.SUBSCRIPTION_PREPAID,
      plan: {
        id: "plan-plus",
        code: "MILOX_PLUS",
        tier: "PLUS",
        name: "Milox Plus",
        badgeLabel: "Plus",
        durationDays: 365,
        currency: "USD",
        includedPoints: 1000,
        grantVerifiedBadge: false,
        adsFree: true,
        houseAdsFree: false,
        profileViews: true,
        discoverBoost: 1,
        dailyInterestLimit: 30,
        interstitialAdsFree: true,
        directMessageEnabled: false,
        unlimitedMessaging: false,
        isActive: true,
      },
    },
  ];

  const badgeProduct = {
    id: "00000000-0000-4000-a000-0000000000b1",
    isActive: true,
    title: "Verified badge",
    description: "Blue tick",
    currency: "USD",
    priceCents: 300,
    pricePoints: 0,
    durationDays: 0,
    paymentInstructions: null,
    googlePlayProductId: "milox_verified_badge",
    googlePlayProductType: GooglePlayProductType.NON_CONSUMABLE,
    updatedAt: new Date(),
  };

  let seq = 1;
  const nextUuid = () => `00000000-0000-4000-8000-${String(seq++).padStart(12, "0")}`;

  const db: Record<string, unknown> = {
    $queryRaw: vi.fn(async () => []),
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => users.get(where.id) ?? null),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const u = users.get(where.id) ?? { id: where.id };
        Object.assign(u, data);
        users.set(where.id, u);
        return u;
      }),
    },
    appEconomyConfig: {
      upsert: vi.fn(async () => ({
        id: "default",
        videoCallEnabled: true,
        videoCallPointsPerMinute: 200,
        videoCallRingTimeoutSec: 45,
        usdInrRate: 100,
        freeDailyInterestGrants: 5,
        freeMessageLimit: 50000,
        updatedAt: new Date(),
      })),
    },
    pointPurchaseRate: {
      findMany: vi.fn(async () => pointPacks),
      findFirst: vi.fn(async ({ where }: { where: { googlePlayProductId?: string; id?: string } }) =>
        pointPacks.find(
          (p) =>
            p.isActive &&
            (!where.googlePlayProductId || p.googlePlayProductId === where.googlePlayProductId) &&
            (!where.id || p.id === where.id),
        ) ?? null,
      ),
    },
    premiumPlanPrice: {
      findMany: vi.fn(async ({ where }: { where: { googlePlayProductId?: string } }) =>
        planPrices.filter((p) => p.isActive && p.googlePlayProductId === where.googlePlayProductId),
      ),
    },
    verifiedBadgeProduct: {
      findUnique: vi.fn(async () => badgeProduct),
    },
    verifiedBadgeOrder: {
      findFirst: vi.fn(async ({ where }: { where: { note?: string } }) =>
        badgeOrders.find((o) => o.note === where.note) ?? null,
      ),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: nextUuid(), ...data, createdAt: new Date(), updatedAt: new Date() };
        badgeOrders.push(row);
        return row;
      }),
      updateMany: vi.fn(async ({ where, data }: { where: { userId?: string; note?: string }; data: Record<string, unknown> }) => {
        let count = 0;
        for (const o of badgeOrders) {
          if (o.userId === where.userId && o.note === where.note) {
            Object.assign(o, data);
            count += 1;
          }
        }
        return { count };
      }),
    },
    wallet: {
      findUnique: vi.fn(async ({ where }: { where: { userId: string } }) => wallets.get(where.userId) ?? null),
      update: vi.fn(async ({ where, data }: { where: { userId: string }; data: { balance?: { increment?: number; decrement?: number }; lifetimeEarned?: { increment?: number }; lifetimeSpent?: { increment?: number } } }) => {
        const w = wallets.get(where.userId)!;
        if (data.balance?.increment) w.balance += data.balance.increment;
        if (data.balance?.decrement) w.balance -= data.balance.decrement;
        if (data.lifetimeEarned?.increment) w.lifetimeEarned += data.lifetimeEarned.increment;
        if (data.lifetimeSpent?.increment) w.lifetimeSpent += data.lifetimeSpent.increment;
        return { balance: w.balance };
      }),
    },
    walletTransaction: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const key = String(data.idempotencyKey);
        if (walletTx.has(key)) {
          const err = new Error("Unique constraint") as Error & { code: string };
          err.code = "P2002";
          throw err;
        }
        walletTx.set(key, data);
        return data;
      }),
    },
    googlePlayPurchase: {
      findUnique: vi.fn(async ({ where }: { where: { id?: string; purchaseTokenHash?: string; orderId?: string } }) => {
        for (const row of purchases.values()) {
          if (where.id && row.id === where.id) return row;
          if (where.purchaseTokenHash && row.purchaseTokenHash === where.purchaseTokenHash) return row;
          if (where.orderId && row.orderId === where.orderId) return row;
        }
        return null;
      }),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: nextUuid(), ...data, createdAt: new Date(), updatedAt: new Date() };
        purchases.set(row.id as string, row);
        return row;
      }),
      upsert: vi.fn(async ({ where, create, update }: { where: { purchaseTokenHash: string }; create: Record<string, unknown>; update: Record<string, unknown> }) => {
        for (const row of purchases.values()) {
          if (row.purchaseTokenHash === where.purchaseTokenHash) {
            Object.assign(row, update, { updatedAt: new Date() });
            return row;
          }
        }
        const row = { id: nextUuid(), ...create, createdAt: new Date(), updatedAt: new Date() };
        purchases.set(row.id as string, row);
        return row;
      }),
      update: vi.fn(async ({ where, data }: { where: { id?: string; purchaseTokenHash?: string }; data: Record<string, unknown> }) => {
        for (const row of purchases.values()) {
          if ((where.id && row.id === where.id) || (where.purchaseTokenHash && row.purchaseTokenHash === where.purchaseTokenHash)) {
            Object.assign(row, data, { updatedAt: new Date() });
            return row;
          }
        }
        throw new Error("Not found");
      }),
      count: vi.fn(async () => purchases.size),
      findMany: vi.fn(async () =>
        Array.from(purchases.values()).map((r) => ({
          ...r,
          user: { username: String(users.get(String(r.userId))?.username ?? "user") },
        })),
      ),
    },
    userSubscription: {
      findFirst: vi.fn(async ({ where }: { where: { userId?: string; googlePlayPurchaseId?: string; status?: SubscriptionStatus } }) => {
        const found = subscriptions.find(
          (s) =>
            (!where.userId || s.userId === where.userId) &&
            (!where.googlePlayPurchaseId || s.googlePlayPurchaseId === where.googlePlayPurchaseId) &&
            (!where.status || s.status === where.status),
        );
        if (!found) return null;
        return { ...found, plan: planPrices[0]!.plan };
      }),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: nextUuid(), ...data, createdAt: new Date(), updatedAt: new Date() };
        subscriptions.push(row);
        return row;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = subscriptions.find((s) => s.id === where.id)!;
        Object.assign(row, data);
        return row;
      }),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        let count = 0;
        for (const s of subscriptions) {
          if (s.userId === where.userId && (!where.googlePlayPurchaseId || s.googlePlayPurchaseId === where.googlePlayPurchaseId)) {
            Object.assign(s, data);
            count += 1;
          }
        }
        return { count };
      }),
    },
    googlePlayRtdnEvent: {
      findUnique: vi.fn(async ({ where }: { where: { messageId: string } }) => rtdnEvents.get(where.messageId) ?? null),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        rtdnEvents.set(String(data.messageId), data);
        return data;
      }),
    },
    paypalCheckout: {
      count: vi.fn(async () => 0),
      findMany: vi.fn(async () => []),
    },
  };

  return { db: db as never, wallets, walletTx, purchases, subscriptions, badgeOrders, users };
}

function createMockGateway(overrides: Partial<GooglePlayBillingGateway> = {}): GooglePlayBillingGateway {
  return {
    isConfigured: () => true,
    getStatus: () => ({
      enabled: true,
      configured: true,
      packageName: "com.milox.milox_mobile",
      credentialSource: "file",
      rtdnVerificationConfigured: true,
    }),
    getProductPurchase: vi.fn(async (_pkg, _sku, token) => {
      if (token === "invalid-token-123") {
        throw new AppError("GOOGLE_PLAY_TOKEN_INVALID", "Invalid token", 400);
      }
      if (token === "pending-token-123") {
        return { orderId: "GPA.PENDING", purchaseState: 2, obfuscatedExternalAccountId: "user-1" };
      }
      if (token === "canceled-token-123") {
        return { orderId: "GPA.CANCEL", purchaseState: 1, obfuscatedExternalAccountId: "user-1" };
      }
      return {
        orderId: `GPA.${sha256(token).slice(0, 8)}`,
        purchaseState: 0,
        consumptionState: 0,
        acknowledgementState: 0,
        obfuscatedExternalAccountId: "user-1",
      };
    }),
    acknowledgeProductPurchase: vi.fn(async () => undefined),
    consumeProductPurchase: vi.fn(async () => undefined),
    getSubscriptionPurchaseV2: vi.fn(async (_pkg, token) => {
      const fixedExpiry = new Date(Date.UTC(2030, 0, 1)).toISOString();
      return {
        subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
        latestOrderId: `GPA.SUB.${sha256(token).slice(0, 8)}`,
        acknowledgementState: "ACKNOWLEDGEMENT_STATE_PENDING",
        externalAccountIdentifiers: { obfuscatedExternalAccountId: "user-1" },
        lineItems: [
          {
            productId: "milox_plus",
            expiryTime: fixedExpiry,
            prepaidPlan: {},
            offerDetails: { basePlanId: "monthly" },
          },
        ],
      };
    }),
    acknowledgeSubscriptionPurchase: vi.fn(async () => undefined),
    listVoidedPurchases: vi.fn(async () => []),
    verifyPubSubOidcToken: vi.fn(async (authHeader) => {
      if (!authHeader || !authHeader.startsWith("Bearer valid-oidc")) {
        throw new AppError("GOOGLE_PLAY_RTDN_UNAUTHORIZED", "Invalid token", 401);
      }
      return { email: "pubsub@milox.iam.gserviceaccount.com" };
    }),
    ...overrides,
  };
}

describe("Google Play Billing verification, policy gating, lifecycle & admin visibility", () => {
  it("excludes policy-ineligible transferable point packs from Android Play checkout options & blocks direct verification", async () => {
    const store = createFakeStore();
    const gateway = createMockGateway();
    const config = makeConfig();
    const verifiedBadge = new VerifiedBadgeService(store.db);
    const gpService = new GooglePlayService(store.db, config, gateway, verifiedBadge);

    const checkoutService = new CheckoutService(
      store.db,
      config,
      { isConfigured: async () => true } as never,
      { isConfigured: async () => true } as never,
      gpService,
    );

    const androidOpts = await checkoutService.getOptions("user-1", { platform: "android" });
    expect(androidOpts.gateway).toBe("GOOGLE_PLAY");
    // Transferable point pack must be excluded; eligible-only pack included
    expect(androidOpts.packs.map((p) => p.googlePlayProductId)).toEqual(["milox_points_1000_nontransfer"]);

    const webOpts = await checkoutService.getOptions("user-1");
    expect(webOpts.gateway).toBe("PAYPAL");
    expect(webOpts.packs.length).toBe(2);

    await expect(
      gpService.verifyAndFulfill("user-1", {
        productId: "milox_points_5000",
        purchaseToken: "valid-token-5000",
        packageName: "com.milox.milox_mobile",
      }),
    ).rejects.toThrowError(/excluded from Google Play Billing/i);
  });

  it("credits consumable point packs idempotently, supports repeated purchases, and blocks cross-account reuse", async () => {
    const store = createFakeStore();
    const gateway = createMockGateway();
    const gpService = new GooglePlayService(
      store.db,
      makeConfig(),
      gateway,
      new VerifiedBadgeService(store.db),
    );

    const first = await gpService.verifyAndFulfill("user-1", {
      productId: "milox_points_1000_nontransfer",
      purchaseToken: "tok-repeat-1",
      packageName: "com.milox.milox_mobile",
    });
    expect(first.fulfilled).toBe(true);
    expect(first.pointsCredited).toBe(1000);
    expect(store.wallets.get("user-1")?.balance).toBe(1100);
    expect(gateway.consumeProductPurchase).toHaveBeenCalledTimes(1);

    // Duplicate token replay does not double-credit or re-consume
    const replay = await gpService.verifyAndFulfill("user-1", {
      productId: "milox_points_1000_nontransfer",
      purchaseToken: "tok-repeat-1",
      packageName: "com.milox.milox_mobile",
    });
    expect(replay.alreadyFulfilled).toBe(true);
    expect(store.wallets.get("user-1")?.balance).toBe(1100);
    expect(gateway.consumeProductPurchase).toHaveBeenCalledTimes(1);

    // Same token submitted by another user fails
    await expect(
      gpService.verifyAndFulfill("user-2", {
        productId: "milox_points_1000_nontransfer",
        purchaseToken: "tok-repeat-1",
        packageName: "com.milox.milox_mobile",
      }),
    ).rejects.toThrowError(/already bound to another account/i);

    // Second distinct purchase token credits again cleanly
    const second = await gpService.verifyAndFulfill("user-1", {
      productId: "milox_points_1000_nontransfer",
      purchaseToken: "tok-repeat-2",
      packageName: "com.milox.milox_mobile",
    });
    expect(second.fulfilled).toBe(true);
    expect(store.wallets.get("user-1")?.balance).toBe(2100);
    expect(gateway.consumeProductPurchase).toHaveBeenCalledTimes(2);
  });

  it("handles invalid tokens, unknown products, pending purchases, and cancelled purchases fail-closed", async () => {
    const store = createFakeStore();
    const gateway = createMockGateway();
    const gpService = new GooglePlayService(
      store.db,
      makeConfig(),
      gateway,
      new VerifiedBadgeService(store.db),
    );

    await expect(
      gpService.verifyAndFulfill("user-1", {
        productId: "unknown_sku",
        purchaseToken: "some-token-999",
        packageName: "com.milox.milox_mobile",
      }),
    ).rejects.toThrowError(/Unknown or inactive/i);

    await expect(
      gpService.verifyAndFulfill("user-1", {
        productId: "milox_verified_badge",
        purchaseToken: "invalid-token-123",
        packageName: "com.milox.milox_mobile",
      }),
    ).rejects.toThrowError(/Invalid token/i);

    const pending = await gpService.verifyAndFulfill("user-1", {
      productId: "milox_verified_badge",
      purchaseToken: "pending-token-123",
      packageName: "com.milox.milox_mobile",
    });
    expect(pending.pending).toBe(true);
    expect(pending.fulfilled).toBe(false);
    expect(store.badgeOrders.length).toBe(0);

    await expect(
      gpService.verifyAndFulfill("user-1", {
        productId: "milox_verified_badge",
        purchaseToken: "canceled-token-123",
        packageName: "com.milox.milox_mobile",
      }),
    ).rejects.toThrowError(/cancelled/i);
    expect(store.badgeOrders.length).toBe(0);
  });

  it("grants prepaid premium entitlement, preserves prepaid period on cancel RTDN, and revokes + claws back safely on refund", async () => {
    const store = createFakeStore();
    const gateway = createMockGateway();
    const gpService = new GooglePlayService(
      store.db,
      makeConfig(),
      gateway,
      new VerifiedBadgeService(store.db),
    );

    const sub = await gpService.verifyAndFulfill("user-1", {
      productId: "milox_plus",
      basePlanId: "monthly",
      purchaseToken: "sub-tok-1",
      packageName: "com.milox.milox_mobile",
      kind: "PREMIUM",
    });
    expect(sub.fulfilled).toBe(true);
    expect(sub.pointsCredited).toBe(1000);
    expect(store.wallets.get("user-1")?.balance).toBe(1100);
    expect(store.subscriptions[0]?.status).toBe(SubscriptionStatus.ACTIVE);
    expect(store.subscriptions[0]?.paymentProvider).toBe(PaymentGateway.GOOGLE_PLAY);
    expect(gateway.acknowledgeSubscriptionPurchase).toHaveBeenCalledTimes(1);

    // Re-verifying the same purchase token does NOT double-credit included points
    const subReplay = await gpService.verifyAndFulfill("user-1", {
      productId: "milox_plus",
      basePlanId: "monthly",
      purchaseToken: "sub-tok-1",
      packageName: "com.milox.milox_mobile",
      kind: "PREMIUM",
    });
    expect(subReplay.alreadyFulfilled).toBe(true);
    expect(store.wallets.get("user-1")?.balance).toBe(1100);

    // Reset wallet balance before testing refund clawback below
    store.wallets.get("user-1")!.balance = 100;

    // Unverified webhook rejected
    await expect(
      gpService.handleRtdn(undefined, "{}"),
    ).rejects.toThrowError(/Invalid token/i);

    // Cancel RTDN while prepaid expiryTime is still in the future must NOT revoke access prematurely
    const cancelPayload = JSON.stringify({
      message: {
        messageId: "msg-cancel-1",
        data: Buffer.from(
          JSON.stringify({
            packageName: "com.milox.milox_mobile",
            subscriptionNotification: {
              notificationType: 3, // SUBSCRIPTION_CANCELED
              purchaseToken: "sub-tok-1",
              subscriptionId: "milox_plus",
            },
          }),
        ).toString("base64"),
      },
    });
    const cancelGateway = createMockGateway({
      getSubscriptionPurchaseV2: vi.fn(async () => ({
        subscriptionState: "SUBSCRIPTION_STATE_CANCELED",
        latestOrderId: "GPA.SUB.CANCEL",
        lineItems: [
          {
            productId: "milox_plus",
            expiryTime: new Date(Date.now() + 20 * 86_400_000).toISOString(),
            prepaidPlan: {},
            offerDetails: { basePlanId: "monthly" },
          },
        ],
      })),
    });
    const cancelService = new GooglePlayService(
      store.db,
      makeConfig(),
      cancelGateway,
      new VerifiedBadgeService(store.db),
    );
    await cancelService.handleRtdn("Bearer valid-oidc", cancelPayload);
    expect(store.subscriptions[0]?.status).toBe(SubscriptionStatus.ACTIVE);

    // Refund clawback on points when partial balance spent: never negative
    await gpService.verifyAndFulfill("user-1", {
      productId: "milox_points_1000_nontransfer",
      purchaseToken: "pts-refund-tok",
      packageName: "com.milox.milox_mobile",
    });
    // Simulate user spent most points, leaving 400 in wallet
    store.wallets.get("user-1")!.balance = 400;

    const voidPayload = JSON.stringify({
      message: {
        messageId: "msg-void-1",
        data: Buffer.from(
          JSON.stringify({
            packageName: "com.milox.milox_mobile",
            voidedPurchaseNotification: {
              purchaseToken: "pts-refund-tok",
              orderId: "GPA.VOID",
              productType: 2,
              refundType: 1,
            },
          }),
        ).toString("base64"),
      },
    });
    await gpService.handleRtdn("Bearer valid-oidc", voidPayload);
    expect(store.wallets.get("user-1")?.balance).toBe(0);

    // Re-submitting voided token stays blocked
    await expect(
      gpService.verifyAndFulfill("user-1", {
        productId: "milox_points_1000_nontransfer",
        purchaseToken: "pts-refund-tok",
        packageName: "com.milox.milox_mobile",
      }),
    ).rejects.toThrowError(/refunded or revoked/i);

    // Admin unified transactions masks token & surfaces refund status
    const txPage = await listUnifiedPaymentTransactions(store.db, {
      provider: "GOOGLE_PLAY",
      status: "VOIDED",
    });
    expect(txPage.items.length).toBeGreaterThanOrEqual(1);
    const refunded = txPage.items.find((i) => i.productId === "milox_points_1000_nontransfer");
    expect(refunded?.maskedToken).toBe("pts-re…-tok");
    expect(refunded?.maskedToken).not.toBe("pts-refund-tok");
    expect(refunded?.refundStatus).toContain("voided");
  });

  it("activates verified badge non-consumable purchase cleanly", async () => {
    const store = createFakeStore();
    const gateway = createMockGateway();
    const gpService = new GooglePlayService(
      store.db,
      makeConfig(),
      gateway,
      new VerifiedBadgeService(store.db),
    );

    const res = await gpService.verifyAndFulfill("user-1", {
      productId: "milox_verified_badge",
      purchaseToken: "badge-tok-1",
      packageName: "com.milox.milox_mobile",
      kind: "VERIFIED_BADGE",
    });
    expect(res.fulfilled).toBe(true);
    expect(store.users.get("user-1")?.isVerifiedBadge).toBe(true);
    expect(store.badgeOrders[0]?.status).toBe(VerifiedBadgeOrderStatus.COMPLETED);
    expect(gateway.acknowledgeProductPurchase).toHaveBeenCalledTimes(1);
  });

  it("restores a yearly prepaid subscription cleanly even when basePlanId is omitted", async () => {
    const store = createFakeStore();
    const yearlyExpiry = new Date(Date.now() + 365 * 86_400_000).toISOString();
    const gateway = createMockGateway({
      getSubscriptionPurchaseV2: vi.fn(async () => ({
        subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
        latestOrderId: "GPA.SUB.YEARLY.1",
        acknowledgementState: "ACKNOWLEDGEMENT_STATE_PENDING",
        externalAccountIdentifiers: { obfuscatedExternalAccountId: "user-1" },
        lineItems: [
          {
            productId: "milox_plus",
            expiryTime: yearlyExpiry,
            prepaidPlan: {},
            offerDetails: { basePlanId: "yearly" },
          },
        ],
      })),
    });
    const gpService = new GooglePlayService(
      store.db,
      makeConfig(),
      gateway,
      new VerifiedBadgeService(store.db),
    );

    const restored = await gpService.restorePurchases("user-1", [
      {
        productId: "milox_plus",
        purchaseToken: "sub-yearly-restore-tok",
        packageName: "com.milox.milox_mobile",
      },
    ]);
    expect(restored.items[0]?.fulfilled).toBe(true);
    expect(store.subscriptions[0]?.billingCycle).toBe(PremiumBillingCycle.YEARLY);
    expect(store.subscriptions[0]?.planPriceId).toBe("price-plus-yearly");
    expect(gateway.acknowledgeSubscriptionPurchase).toHaveBeenCalledTimes(1);
  });

  it("fulfills a first-purchase RTDN when the app has not created a local row yet", async () => {
    const store = createFakeStore();
    const gateway = createMockGateway();
    const gpService = new GooglePlayService(
      store.db,
      makeConfig(),
      gateway,
      new VerifiedBadgeService(store.db),
    );

    const payload = JSON.stringify({
      message: {
        messageId: "msg-first-otp-1",
        data: Buffer.from(
          JSON.stringify({
            packageName: "com.milox.milox_mobile",
            oneTimeProductNotification: {
              notificationType: 1,
              purchaseToken: "tok-rtdn-first-1",
              sku: "milox_points_1000_nontransfer",
            },
          }),
        ).toString("base64"),
      },
    });

    await gpService.handleRtdn("Bearer valid-oidc", payload);
    expect(store.wallets.get("user-1")?.balance).toBe(1100);
    expect(gateway.consumeProductPurchase).toHaveBeenCalledTimes(1);
  });
});
