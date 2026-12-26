import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  GooglePlayProductType,
  PaymentGateway,
  PaypalCheckoutKind,
  PaypalCheckoutStatus,
  PremiumBillingCycle,
  SubscriptionStatus,
  VerifiedBadgeOrderStatus,
  WalletTransactionType,
} from "@prisma/client";

import type { AppConfig } from "../src/config/env.js";
import { InterestService } from "../src/modules/interests/application/services/interest-service.js";
import { CheckoutService } from "../src/modules/payments/application/checkout-service.js";
import { GooglePlayService } from "../src/modules/payments/application/google-play-service.js";
import { PaypalService } from "../src/modules/payments/application/paypal-service.js";
import { resolvePlanCycleMoney } from "../src/modules/payments/application/payment-money.js";
import { RazorpayService } from "../src/modules/payments/application/razorpay-service.js";
import { SubscriptionExpiryWorker } from "../src/jobs/premium/subscription-expiry-worker.js";
import type { GooglePlayBillingGateway } from "../src/modules/payments/infrastructure/google-play-client.js";
import { VerifiedBadgeService } from "../src/modules/premium/application/verified-badge-service.js";
import { PremiumController } from "../src/modules/premium/presentation/premium-controller.js";
import { AppError } from "../src/shared/errors/app-error.js";
import { FeedCursorCodec } from "../src/modules/feed/application/services/feed-cursor.js";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function makeConfig(): AppConfig {
  return {
    NODE_ENV: "test",
    PORT: 3001,
    PUBLIC_WEB_ORIGIN: "https://milox.in",
    API_PUBLIC_URL: "https://api.milox.in",
    JWT_ACCESS_SECRET: "a".repeat(32),
    INTEREST_DAILY_LIMIT: 5,
    GOOGLE_PLAY_BILLING_ENABLED: true,
    GOOGLE_PLAY_PACKAGE_NAME: "com.milox.milox_mobile",
    GOOGLE_PLAY_SERVICE_ACCOUNT_PATH: "",
    GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: "",
    GOOGLE_PLAY_RTDN_AUDIENCE: "https://api.milox.in/api/v1/payments/google-play/rtdn",
    GOOGLE_PLAY_RTDN_SERVICE_ACCOUNT_EMAIL: "pubsub@milox.iam.gserviceaccount.com",
    GOOGLE_PLAY_VOIDED_SYNC_MS: 1_800_000,
    RAZORPAY_KEY_ID: "rzp_test_123",
    RAZORPAY_KEY_SECRET: "secret_123",
  } as unknown as AppConfig;
}

function createStore() {
  const wallets = new Map<
    string,
    { userId: string; balance: number; lifetimeEarned: number; lifetimeSpent: number }
  >([
    ["u-india", { userId: "u-india", balance: 0, lifetimeEarned: 0, lifetimeSpent: 0 }],
    ["u-intl", { userId: "u-intl", balance: 0, lifetimeEarned: 0, lifetimeSpent: 0 }],
  ]);
  const walletTransactions: Array<Record<string, unknown>> = [];
  const walletTxKeys = new Set<string>();
  const users = new Map<string, Record<string, unknown>>([
    [
      "u-india",
      {
        id: "u-india",
        username: "rahul",
        country: "India",
        email: "rahul@example.com",
        isVerifiedBadge: false,
        verifiedBadgeExpiresAt: null,
        premiumTier: "FREE",
        premiumExpiresAt: null,
        discoverBoost: 0,
      },
    ],
    [
      "u-intl",
      {
        id: "u-intl",
        username: "alex",
        country: "United States",
        email: "alex@example.com",
        isVerifiedBadge: false,
        verifiedBadgeExpiresAt: null,
        premiumTier: "FREE",
        premiumExpiresAt: null,
        discoverBoost: 0,
      },
    ],
  ]);

  const plans = [
    {
      id: "plan-plus",
      code: "MILOX_PLUS",
      tier: "PLUS",
      name: "Milox Plus",
      badgeLabel: "Plus",
      priceCents: 199,
      currency: "USD",
      durationDays: 30,
      includedPoints: 1000,
      adsFree: true,
      houseAdsFree: false,
      profileViews: true,
      discoverBoost: 1,
      grantVerifiedBadge: false,
      dailyInterestLimit: 0,
      interstitialAdsFree: true,
      directMessageEnabled: false,
      unlimitedMessaging: false,
      isActive: true,
      prices: [
        {
          id: "pp-plus-m",
          planId: "plan-plus",
          billingCycle: PremiumBillingCycle.MONTHLY,
          priceCents: 199,
          durationDays: 30,
          isActive: true,
          googlePlayProductId: "milox_plus",
          googlePlayBasePlanId: "monthly",
          googlePlayProductType: GooglePlayProductType.SUBSCRIPTION_PREPAID,
        },
        {
          id: "pp-plus-y",
          planId: "plan-plus",
          billingCycle: PremiumBillingCycle.YEARLY,
          priceCents: 1990,
          durationDays: 365,
          isActive: true,
          googlePlayProductId: "milox_plus",
          googlePlayBasePlanId: "yearly",
          googlePlayProductType: GooglePlayProductType.SUBSCRIPTION_PREPAID,
        },
        {
          id: "pp-plus-ot",
          planId: "plan-plus",
          billingCycle: PremiumBillingCycle.ONE_TIME,
          priceCents: 7990,
          durationDays: 3650,
          isActive: true,
          googlePlayProductId: "milox_plus_one_time",
          googlePlayBasePlanId: null,
          googlePlayProductType: GooglePlayProductType.NON_CONSUMABLE,
        },
      ],
    },
    {
      id: "plan-connect",
      code: "MILOX_CONNECT",
      tier: "ELITE",
      name: "Milox Connect",
      badgeLabel: "Connect",
      priceCents: 1999,
      currency: "USD",
      durationDays: 30,
      includedPoints: 10000,
      adsFree: true,
      houseAdsFree: true,
      profileViews: true,
      discoverBoost: 3,
      grantVerifiedBadge: true,
      dailyInterestLimit: 0,
      interstitialAdsFree: true,
      directMessageEnabled: true,
      unlimitedMessaging: false,
      isActive: true,
      prices: [
        {
          id: "pp-conn-y",
          planId: "plan-connect",
          billingCycle: PremiumBillingCycle.YEARLY,
          priceCents: 19999,
          durationDays: 365,
          isActive: true,
          googlePlayProductId: "milox_connect",
          googlePlayBasePlanId: "yearly",
          googlePlayProductType: GooglePlayProductType.SUBSCRIPTION_PREPAID,
        },
      ],
    },
  ];

  const packs = [
    {
      id: "pack-99",
      currency: "INR",
      amountMinor: 9900,
      basePoints: 1000,
      bonusPoints: 0,
      points: 1000,
      label: "Starter Pack",
      isActive: true,
      sortOrder: 1,
      googlePlayProductId: "milox_points_99",
      googlePlayEligible: true,
    },
    {
      id: "pack-250",
      currency: "INR",
      amountMinor: 25000,
      basePoints: 2500,
      bonusPoints: 500,
      points: 3000,
      label: "Milox Growth Pack",
      isActive: true,
      sortOrder: 1,
      googlePlayProductId: "milox_points_250",
      googlePlayEligible: true,
    },
    {
      id: "pack-500",
      currency: "INR",
      amountMinor: 50000,
      basePoints: 5000,
      bonusPoints: 1000,
      points: 6000,
      label: "Popular Pack",
      isActive: true,
      sortOrder: 2,
      googlePlayProductId: "milox_points_500",
      googlePlayEligible: true,
    },
    {
      id: "pack-1000",
      currency: "INR",
      amountMinor: 100000,
      basePoints: 10000,
      bonusPoints: 2000,
      points: 12000,
      label: "Value Pack",
      isActive: true,
      sortOrder: 3,
      googlePlayProductId: "milox_points_1000",
      googlePlayEligible: true,
    },
  ];

  const badgeProduct = {
    id: "00000000-0000-4000-a000-0000000000b1",
    isActive: true,
    title: "Verified badge",
    description: "Lifetime verified tick",
    currency: "INR",
    priceCents: 29900,
    pricePoints: 0,
    durationDays: 0,
    paymentInstructions: null,
    googlePlayProductId: "milox_verified_lifetime",
    googlePlayProductType: GooglePlayProductType.NON_CONSUMABLE,
    updatedAt: new Date(),
  };

  const subscriptions: Array<Record<string, unknown>> = [];
  const purchases = new Map<string, Record<string, unknown>>();
  const rtdnEvents = new Map<string, Record<string, unknown>>();
  const checkouts = new Map<string, Record<string, unknown>>();
  const badgeOrders: Array<Record<string, unknown>> = [];
  let seq = 1;
  const nextId = () => `00000000-0000-4000-9000-${String(seq++).padStart(12, "0")}`;

  const db: Record<string, unknown> = {
    $queryRaw: vi.fn(async () => []),
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
    appEconomyConfig: {
      upsert: vi.fn(async () => ({
        id: "default",
        usdInrRate: 100,
        freeDailyInterestGrants: 5,
        videoCallEnabled: true,
        videoCallPointsPerMinute: 200,
        videoCallRingTimeoutSec: 45,
        freeMessageLimit: 50000,
        updatedAt: new Date(),
      })),
    },
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => users.get(where.id) ?? null),
      findMany: vi.fn(async () => []),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const u = users.get(where.id)!;
        Object.assign(u, data);
        return u;
      }),
    },
    wallet: {
      findUnique: vi.fn(async ({ where }: { where: { userId: string } }) => wallets.get(where.userId) ?? null),
      update: vi.fn(async ({ where, data }: { where: { userId: string }; data: { balance?: { increment?: number }; lifetimeEarned?: { increment?: number } } }) => {
        const w = wallets.get(where.userId)!;
        if (data.balance?.increment) w.balance += data.balance.increment;
        if (data.lifetimeEarned?.increment) w.lifetimeEarned += data.lifetimeEarned.increment;
        return { balance: w.balance };
      }),
    },
    walletTransaction: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const key = String(data.idempotencyKey);
        if (walletTxKeys.has(key)) {
          const err = new Error("Unique constraint") as Error & { code: string };
          err.code = "P2002";
          throw err;
        }
        walletTxKeys.add(key);
        walletTransactions.push(data);
        return data;
      }),
    },
    pointPurchaseRate: {
      findMany: vi.fn(async () => packs.filter((p) => p.isActive)),
      findFirst: vi.fn(async ({ where }: { where: { googlePlayProductId?: string; id?: string } }) =>
        packs.find(
          (p) =>
            p.isActive &&
            (!where.googlePlayProductId || p.googlePlayProductId === where.googlePlayProductId) &&
            (!where.id || p.id === where.id),
        ) ?? null,
      ),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        packs.find((p) => p.id === where.id) ?? null,
      ),
    },
    premiumPlan: {
      findMany: vi.fn(async () => plans.filter((p) => p.isActive)),
      findFirst: vi.fn(
        async ({
          where,
          include,
        }: {
          where: { id: string };
          include?: { prices?: { where?: { billingCycle?: string; isActive?: boolean } } };
        }) => {
          const plan = plans.find((p) => p.id === where.id && p.isActive);
          if (!plan) return null;
          const cycleFilter = include?.prices?.where?.billingCycle;
          const filteredPrices = cycleFilter
            ? plan.prices.filter((pr) => pr.billingCycle === cycleFilter)
            : plan.prices;
          return { ...plan, prices: filteredPrices };
        },
      ),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        plans.find((p) => p.id === where.id) ?? null,
      ),
    },
    premiumPlanPrice: {
      findMany: vi.fn(async ({ where }: { where: { googlePlayProductId?: string } }) => {
        const out: Array<Record<string, unknown>> = [];
        for (const p of plans) {
          for (const pr of p.prices) {
            if (pr.isActive && pr.googlePlayProductId === where.googlePlayProductId) {
              out.push({ ...pr, plan: p });
            }
          }
        }
        return out;
      }),
    },
    verifiedBadgeProduct: {
      findUnique: vi.fn(async () => badgeProduct),
    },
    verifiedBadgeOrder: {
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        return (
          badgeOrders.find((o) => {
            if (where.note && o.note !== where.note) return false;
            if (where.userId && o.userId !== where.userId) return false;
            if (where.status && o.status !== where.status) return false;
            if ("badgeExpiresAt" in where && o.badgeExpiresAt !== where.badgeExpiresAt) return false;
            return true;
          }) ?? null
        );
      }),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: nextId(), ...data, createdAt: new Date(), updatedAt: new Date() };
        badgeOrders.push(row);
        return row;
      }),
    },
    auditLog: {
      findFirst: vi.fn(async () => null),
    },
    userSubscription: {
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        const found = subscriptions.find(
          (s) =>
            (!where.userId || s.userId === where.userId) &&
            (!where.googlePlayPurchaseId || s.googlePlayPurchaseId === where.googlePlayPurchaseId) &&
            (!where.status || s.status === where.status) &&
            (!(where.endsAt as { gt?: Date } | undefined)?.gt ||
              (s.endsAt instanceof Date && s.endsAt > (where.endsAt as { gt: Date }).gt)),
        );
        if (!found) return null;
        const plan = plans.find((p) => p.id === found.planId)!;
        return { ...found, plan };
      }),
      findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        const lte = (where.endsAt as { lte?: Date } | undefined)?.lte;
        return subscriptions.filter(
          (s) =>
            (!where.status || s.status === where.status) &&
            (!lte || (s.endsAt instanceof Date && s.endsAt <= lte)),
        );
      }),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: nextId(), ...data, createdAt: new Date(), updatedAt: new Date() };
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
        const ids = (where.id as { in?: string[] } | undefined)?.in;
        for (const s of subscriptions) {
          const matchesId = !ids || ids.includes(String(s.id));
          const matchesUser = !where.userId || s.userId === where.userId;
          const matchesGp = !where.googlePlayPurchaseId || s.googlePlayPurchaseId === where.googlePlayPurchaseId;
          if (matchesId && matchesUser && matchesGp) {
            Object.assign(s, data);
            count += 1;
          }
        }
        return { count };
      }),
    },
    googlePlayPurchase: {
      findUnique: vi.fn(async ({ where }: { where: { id?: string; purchaseTokenHash?: string } }) => {
        for (const r of purchases.values()) {
          if ((where.id && r.id === where.id) || (where.purchaseTokenHash && r.purchaseTokenHash === where.purchaseTokenHash)) {
            return r;
          }
        }
        return null;
      }),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: nextId(), ...data, createdAt: new Date(), updatedAt: new Date() };
        purchases.set(String(row.id), row);
        return row;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = purchases.get(where.id)!;
        Object.assign(row, data);
        return row;
      }),
      upsert: vi.fn(async ({ where, create, update }: { where: { purchaseTokenHash: string }; create: Record<string, unknown>; update: Record<string, unknown> }) => {
        for (const r of purchases.values()) {
          if (r.purchaseTokenHash === where.purchaseTokenHash) {
            Object.assign(r, update);
            return r;
          }
        }
        const row = { id: nextId(), ...create, createdAt: new Date(), updatedAt: new Date() };
        purchases.set(String(row.id), row);
        return row;
      }),
    },
    googlePlayRtdnEvent: {
      findUnique: vi.fn(async ({ where }: { where: { messageId: string } }) =>
        rtdnEvents.get(where.messageId) ?? null,
      ),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        rtdnEvents.set(String(data.messageId), data);
        return data;
      }),
    },
    paypalCheckout: {
      findUnique: vi.fn(async ({ where }: { where: { id?: string; paypalOrderId?: string } }) => {
        if (where.id) return checkouts.get(where.id) ?? null;
        if (where.paypalOrderId) {
          for (const row of checkouts.values()) {
            if (row.paypalOrderId === where.paypalOrderId) return row;
          }
        }
        return null;
      }),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: String(data.id ?? nextId()), ...data, createdAt: new Date(), updatedAt: new Date() };
        checkouts.set(String(row.id), row);
        return row;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = checkouts.get(where.id)!;
        Object.assign(row, data);
        return row;
      }),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
  };

  return { db: db as never, wallets, walletTransactions, users, plans, packs, subscriptions, purchases, checkouts, badgeOrders };
}

function createGateway(): GooglePlayBillingGateway {
  return {
    isConfigured: () => true,
    getStatus: () => ({
      enabled: true,
      configured: true,
      packageName: "com.milox.milox_mobile",
      credentialSource: "file",
      rtdnVerificationConfigured: true,
    }),
    getProductPurchase: vi.fn(async (_pkg, _sku, token) => ({
      orderId: `GPA.${sha256(token).slice(0, 8)}`,
      purchaseState: token.includes("pending") ? 2 : token.includes("cancel") ? 1 : 0,
      consumptionState: 0,
      acknowledgementState: 0,
      obfuscatedExternalAccountId: "u-india",
    })),
    acknowledgeProductPurchase: vi.fn(async () => undefined),
    consumeProductPurchase: vi.fn(async () => undefined),
    getSubscriptionPurchaseV2: vi.fn(async (_pkg, token) => {
      if (token.includes("pending")) {
        return { subscriptionState: "SUBSCRIPTION_STATE_PENDING", latestOrderId: "GPA.PEND", lineItems: [] };
      }
      const isConnect = token.includes("connect");
      return {
        subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
        latestOrderId: `GPA.${sha256(token).slice(0, 8)}`,
        acknowledgementState: "ACKNOWLEDGEMENT_STATE_PENDING",
        externalAccountIdentifiers: { obfuscatedExternalAccountId: "u-india" },
        lineItems: [
          {
            productId: isConnect ? "milox_connect" : "milox_plus",
            expiryTime: new Date(Date.now() + 365 * 86_400_000).toISOString(),
            prepaidPlan: {},
            offerDetails: { basePlanId: isConnect || token.includes("yearly") ? "yearly" : "monthly" },
          },
        ],
      };
    }),
    acknowledgeSubscriptionPurchase: vi.fn(async () => undefined),
    listVoidedPurchases: vi.fn(async () => []),
    verifyPubSubOidcToken: vi.fn(async () => ({ email: "pubsub@milox.iam.gserviceaccount.com" })),
  };
}

describe("Milox monetization, interest rules, recharge packs & lifetime verified badge", () => {
  it("never waives interest point cost for premium users after free daily grants and never blocks via plan cap", async () => {
    const store = createStore();
    store.subscriptions.push({
      id: "sub-1",
      userId: "u-india",
      planId: "plan-connect",
      status: SubscriptionStatus.ACTIVE,
      startsAt: new Date(Date.now() - 1000),
      endsAt: new Date(Date.now() + 86_400_000),
    });
    const repo = {
      create: vi.fn(async () => ({
        replayed: false,
        interest: {
          id: "int-1",
          status: "PENDING",
          message: null,
          createdAt: new Date(),
          respondedAt: null,
          sender: {
            id: "u-india",
            username: "rahul",
            displayName: "Rahul",
            bio: null,
            ageRange: "AGE_25_28" as const,
            gender: "MAN" as const,
            country: "India",
            relationshipGoal: null,
            websiteUrl: null,
            instagramHandle: null,
            isVerifiedBadge: false,
            premiumTier: "FREE" as const,
            isPrivateAccount: false,
            hideAge: false,
            hideCountry: false,
            hideOnline: false,
            lastSeenAt: null,
            followerCount: 0,
            followingCount: 0,
            postCount: 0,
            createdAt: new Date("2026-01-01T00:00:00.000Z"),
            profilePhoto: null,
            coverPhoto: null,
            interests: [],
          },
          recipient: {
            id: "u-intl",
            username: "alex",
            displayName: "Alex",
            bio: null,
            ageRange: "AGE_25_28" as const,
            gender: "WOMAN" as const,
            country: "United States",
            relationshipGoal: null,
            websiteUrl: null,
            instagramHandle: null,
            isVerifiedBadge: false,
            premiumTier: "FREE" as const,
            isPrivateAccount: false,
            hideAge: false,
            hideCountry: false,
            hideOnline: false,
            lastSeenAt: null,
            followerCount: 0,
            followingCount: 0,
            postCount: 0,
            createdAt: new Date("2026-01-01T00:00:00.000Z"),
            profilePhoto: null,
            coverPhoto: null,
            interests: [],
          },
        },
      })),
    };
    const svc = new InterestService(
      repo as never,
      new FeedCursorCodec("a".repeat(32)),
      makeConfig(),
      store.db,
    );
    await svc.create("u-india", { recipientId: "u-intl" }, "idem-1");
    expect(repo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        dailyLimit: 9999,
        interestPricing: { baseCost: 40, freeDailyGrants: 5, waiveCost: false },
      }),
    );
  });

  it("credits Connect Yearly (10,000 pts) once via Google Play and never double-credits on restore", async () => {
    const store = createStore();
    const gp = new GooglePlayService(store.db, makeConfig(), createGateway(), new VerifiedBadgeService(store.db));

    const verified = await gp.verifyAndFulfill("u-india", {
      productId: "milox_connect",
      basePlanId: "yearly",
      purchaseToken: "tok-connect-yearly-1",
      packageName: "com.milox.milox_mobile",
    });
    expect(verified.fulfilled).toBe(true);
    expect(verified.pointsCredited).toBe(10000);
    expect(store.wallets.get("u-india")?.balance).toBe(10000);
    expect(store.walletTransactions[0]?.type).toBe(WalletTransactionType.SUBSCRIPTION_POINTS);

    const restored = await gp.restorePurchases("u-india", [
      {
        productId: "milox_connect",
        basePlanId: "yearly",
        purchaseToken: "tok-connect-yearly-1",
        packageName: "com.milox.milox_mobile",
      },
    ]);
    expect(restored.items[0]?.fulfilled).toBe(true);
    expect(store.wallets.get("u-india")?.balance).toBe(10000);
    expect(store.walletTransactions.length).toBe(1);
  });

  it("keeps credited points intact after subscription expiration / revocation", async () => {
    const store = createStore();
    const gp = new GooglePlayService(store.db, makeConfig(), createGateway(), new VerifiedBadgeService(store.db));

    await gp.verifyAndFulfill("u-india", {
      productId: "milox_plus",
      basePlanId: "monthly",
      purchaseToken: "tok-plus-expire-1",
      packageName: "com.milox.milox_mobile",
    });
    expect(store.wallets.get("u-india")?.balance).toBe(1000);

    await gp.handleRtdn(
      "Bearer valid",
      JSON.stringify({
        message: {
          messageId: "msg-exp-1",
          data: Buffer.from(
            JSON.stringify({
              packageName: "com.milox.milox_mobile",
              subscriptionNotification: {
                notificationType: 13, // EXPIRED
                purchaseToken: "tok-plus-expire-1",
                subscriptionId: "milox_plus",
              },
            }),
          ).toString("base64"),
        },
      }),
    );
    // Wallet balance remains untouched!
    expect(store.wallets.get("u-india")?.balance).toBe(1000);
  });

  it("credits recharge packs with base + bonus points for ₹99 (1,000), ₹500 (6,000), and ₹1,000 (12,000) via Play & Web", async () => {
    const store = createStore();
    const gp = new GooglePlayService(store.db, makeConfig(), createGateway(), new VerifiedBadgeService(store.db));

    await gp.verifyAndFulfill("u-india", {
      productId: "milox_points_99",
      purchaseToken: "tok-p99",
      packageName: "com.milox.milox_mobile",
    });
    await gp.verifyAndFulfill("u-india", {
      productId: "milox_points_500",
      purchaseToken: "tok-p500",
      packageName: "com.milox.milox_mobile",
    });
    await gp.verifyAndFulfill("u-india", {
      productId: "milox_points_1000",
      purchaseToken: "tok-p1000",
      packageName: "com.milox.milox_mobile",
    });
    expect(store.wallets.get("u-india")?.balance).toBe(1000 + 6000 + 12000);

    // Website PayPal/Razorpay path: Android uses GOOGLE_PLAY only, Website India uses RAZORPAY and Intl uses PAYPAL
    const checkout = new CheckoutService(
      store.db,
      makeConfig(),
      { isConfigured: async () => true } as never,
      { isConfigured: async () => true } as never,
      gp,
    );
    const androidOpts = await checkout.getOptions("u-india", { platform: "android" });
    expect(androidOpts.gateway).toBe("GOOGLE_PLAY");
    expect(androidOpts.packs.map((p) => p.points)).toEqual([1000, 3000, 6000, 12000]);

    const indiaWebOpts = await checkout.getOptions("u-india");
    expect(indiaWebOpts.gateway).toBe("RAZORPAY");
    expect(indiaWebOpts.packs.map((p) => ({ basePoints: p.basePoints, bonusPoints: p.bonusPoints, points: p.points }))).toEqual([
      { basePoints: 1000, bonusPoints: 0, points: 1000 },
      { basePoints: 2500, bonusPoints: 500, points: 3000 },
      { basePoints: 5000, bonusPoints: 1000, points: 6000 },
      { basePoints: 10000, bonusPoints: 2000, points: 12000 },
    ]);

    const intlWebOpts = await checkout.getOptions("u-intl");
    expect(intlWebOpts.gateway).toBe("PAYPAL");
    expect(intlWebOpts.packs.map((p) => p.amountMinor)).toEqual([99, 250, 500, 1000]);
  });

  it("verifies and credits Milox Growth Pack (₹250 -> 2,500 + 500 = 3,000 pts) idempotently across Play and Website without altering other packs", async () => {
    const store = createStore();
    const gp = new GooglePlayService(store.db, makeConfig(), createGateway(), new VerifiedBadgeService(store.db));

    // Pending or cancelled Growth Pack purchases must never credit points
    const pendingRes = await gp.verifyAndFulfill("u-india", {
      productId: "milox_points_250",
      purchaseToken: "tok-growth-pending",
      packageName: "com.milox.milox_mobile",
      kind: "POINT_PACK",
    });
    expect(pendingRes.pending).toBe(true);
    expect(pendingRes.fulfilled).toBe(false);
    expect(store.wallets.get("u-india")?.balance).toBe(0);

    await expect(
      gp.verifyAndFulfill("u-india", {
        productId: "milox_points_250",
        purchaseToken: "tok-growth-cancel",
        packageName: "com.milox.milox_mobile",
        kind: "POINT_PACK",
      }),
    ).rejects.toThrowError(/cancelled/i);
    expect(store.wallets.get("u-india")?.balance).toBe(0);

    // Valid Google Play verification credits 3,000 pts once
    const playOk = await gp.verifyAndFulfill("u-india", {
      productId: "milox_points_250",
      purchaseToken: "tok-growth-ok-1",
      packageName: "com.milox.milox_mobile",
      kind: "POINT_PACK",
      packId: "pack-250",
    });
    expect(playOk.fulfilled).toBe(true);
    expect(playOk.pointsCredited).toBe(3000);
    expect(store.wallets.get("u-india")?.balance).toBe(3000);

    // Duplicate verification & restorePurchases must NOT credit twice
    const replay = await gp.verifyAndFulfill("u-india", {
      productId: "milox_points_250",
      purchaseToken: "tok-growth-ok-1",
      packageName: "com.milox.milox_mobile",
      kind: "POINT_PACK",
    });
    expect(replay.alreadyFulfilled).toBe(true);
    await gp.restorePurchases("u-india", [
      {
        productId: "milox_points_250",
        purchaseToken: "tok-growth-ok-1",
        packageName: "com.milox.milox_mobile",
      },
    ]);
    expect(store.wallets.get("u-india")?.balance).toBe(3000);

    // Website Razorpay / PayPal capture credits 3,000 pts once and prevents duplicate capture
    const paypalSvc = new PaypalService(
      store.db,
      makeConfig(),
      {
        requireConfigured: async () => undefined,
        createOrder: vi.fn(async () => ({
          id: "WEB_GROWTH_250",
          approvalUrl: "https://paypal.test/approve-growth",
        })),
      } as never,
      new VerifiedBadgeService(store.db),
    );
    const created = await paypalSvc.createCheckout(
      "u-india",
      { kind: "POINT_PACK", packId: "pack-250" },
      { chargeCurrency: "INR", usdInrRate: 100 },
    );
    expect(created.amountMinor).toBe(25000);
    await paypalSvc.fulfillExternalCapture(created.checkoutId, "RZP_CAP_250");
    expect(store.wallets.get("u-india")?.balance).toBe(6000);

    await paypalSvc.fulfillExternalCapture(created.checkoutId, "RZP_CAP_250");
    expect(store.wallets.get("u-india")?.balance).toBe(6000);
  });

  it("grants lifetime ₹299 verified badge once and rejects duplicate purchases", async () => {
    const store = createStore();
    const badgeSvc = new VerifiedBadgeService(store.db);
    const gp = new GooglePlayService(store.db, makeConfig(), createGateway(), badgeSvc);

    const first = await gp.verifyAndFulfill("u-india", {
      productId: "milox_verified_lifetime",
      purchaseToken: "tok-badge-lifetime-1",
      packageName: "com.milox.milox_mobile",
      kind: "VERIFIED_BADGE",
    });
    expect(first.fulfilled).toBe(true);
    expect(store.users.get("u-india")?.isVerifiedBadge).toBe(true);
    expect(store.users.get("u-india")?.verifiedBadgeExpiresAt).toBeNull();

    // A second paid Play token must still acknowledge so Google does not refund,
    // without granting a second lifetime badge.
    const second = await gp.verifyAndFulfill("u-india", {
      productId: "milox_verified_lifetime",
      purchaseToken: "tok-badge-lifetime-2",
      packageName: "com.milox.milox_mobile",
      kind: "VERIFIED_BADGE",
    });
    expect(second.fulfilled).toBe(true);
    expect(store.users.get("u-india")?.isVerifiedBadge).toBe(true);

    // Website checkout preparation must also reject duplicate purchase
    const paypalSvc = new PaypalService(
      store.db,
      makeConfig(),
      { requireConfigured: async () => undefined, createOrder: vi.fn() } as never,
      badgeSvc,
    );
    await expect(
      paypalSvc.prepareCheckout("u-india", { kind: "VERIFIED_BADGE" }),
    ).rejects.toMatchObject({ code: "VERIFIED_BADGE_ALREADY_OWNED", statusCode: 409 });
  });

  it("credits subscription includedPoints once on website Razorpay/PayPal capture", async () => {
    const store = createStore();
    const paypalSvc = new PaypalService(
      store.db,
      makeConfig(),
      {
        requireConfigured: async () => undefined,
        createOrder: vi.fn(async () => ({
          id: "PAYPAL_ORD_1",
          approvalUrl: "https://paypal.test/approve",
        })),
      } as never,
      new VerifiedBadgeService(store.db),
    );
    const created = await paypalSvc.createCheckout(
      "u-intl",
      { kind: "PREMIUM", planId: "plan-plus", billingCycle: PremiumBillingCycle.MONTHLY },
      { chargeCurrency: "USD", usdInrRate: 100 },
    );
    const completed = await paypalSvc.fulfillExternalCapture(created.checkoutId, "PAYPAL_CAP_1");
    expect(completed.status).toBe(PaypalCheckoutStatus.COMPLETED);
    expect(store.wallets.get("u-intl")?.balance).toBe(1000);

    // Replaying capture does NOT double-credit
    await paypalSvc.fulfillExternalCapture(created.checkoutId, "PAYPAL_CAP_1");
    expect(store.wallets.get("u-intl")?.balance).toBe(1000);
  });

  it("validates Razorpay signature/amount/status and credits once across verify and duplicate webhooks", async () => {
    const store = createStore();
    const paypalSvc = new PaypalService(
      store.db,
      makeConfig(),
      { requireConfigured: async () => undefined } as never,
      new VerifiedBadgeService(store.db),
    );
    const mockRzpClient = {
      isConfigured: async () => true,
      runtime: async () => ({ keyId: "rzp_test", keySecret: "sec", webhookSecret: "whsec" }),
      requireConfigured: async () => ({ keyId: "rzp_test", keySecret: "sec", webhookSecret: "whsec" }),
      createOrder: vi.fn(async ({ amountMinor }: { amountMinor: number }) => ({
        id: "order_growth_250",
        amount: amountMinor,
      })),
      verifyPaymentSignature: vi.fn(({ signature }: { signature: string }) => signature === "valid_sig"),
      verifyWebhookSignature: vi.fn((_body: string, sig: string) => sig === "valid_wh_sig"),
      fetchPayment: vi.fn(async (paymentId: string) =>
        paymentId === "pay_mismatch"
          ? { id: paymentId, order_id: "order_growth_250", status: "captured", amount: 9900, currency: "INR" }
          : { id: paymentId, order_id: "order_growth_250", status: "captured", amount: 25000, currency: "INR" },
      ),
    };
    const rzp = new RazorpayService(store.db, makeConfig(), mockRzpClient as never, paypalSvc);

    const created = await rzp.createCheckout(
      "u-india",
      { kind: "POINT_PACK", packId: "pack-250" },
      { country: "India", chargeCurrency: "INR", usdInrRate: 100 },
    );
    expect(created.amountMinor).toBe(25000);

    // Invalid signature rejected fail-closed without crediting
    await expect(
      rzp.verifyAndFulfill({
        orderId: "order_growth_250",
        paymentId: "pay_ok",
        signature: "bad_sig",
        userId: "u-india",
      }),
    ).rejects.toMatchObject({ code: "RAZORPAY_SIGNATURE_INVALID", statusCode: 400 });
    expect(store.wallets.get("u-india")?.balance).toBe(0);

    // Amount mismatch rejected fail-closed without crediting
    await expect(
      rzp.verifyAndFulfill({
        orderId: "order_growth_250",
        paymentId: "pay_mismatch",
        signature: "valid_sig",
        userId: "u-india",
      }),
    ).rejects.toMatchObject({ code: "RAZORPAY_AMOUNT_MISMATCH", statusCode: 409 });
    expect(store.wallets.get("u-india")?.balance).toBe(0);

    // Valid verify credits 3,000 points once
    await rzp.verifyAndFulfill({
      orderId: "order_growth_250",
      paymentId: "pay_ok",
      signature: "valid_sig",
      userId: "u-india",
    });
    expect(store.wallets.get("u-india")?.balance).toBe(3000);

    // Duplicate client verify & duplicate webhook never double-credit
    await rzp.verifyAndFulfill({
      orderId: "order_growth_250",
      paymentId: "pay_ok",
      signature: "valid_sig",
      userId: "u-india",
    });
    await rzp.handleWebhook(
      JSON.stringify({
        event: "payment.captured",
        payload: { payment: { entity: { id: "pay_ok", order_id: "order_growth_250", status: "captured" } } },
      }),
      "valid_wh_sig",
    );
    expect(store.wallets.get("u-india")?.balance).toBe(3000);
  });

  it("revokes expired subscription entitlement via expiry worker while keeping credited wallet points", async () => {
    const store = createStore();
    const gp = new GooglePlayService(store.db, makeConfig(), createGateway(), new VerifiedBadgeService(store.db));
    await gp.verifyAndFulfill("u-india", {
      productId: "milox_connect",
      basePlanId: "yearly",
      purchaseToken: "tok-connect-expire-test",
      packageName: "com.milox.milox_mobile",
    });
    expect(store.wallets.get("u-india")?.balance).toBe(10000);
    expect(store.users.get("u-india")?.isVerifiedBadge).toBe(true);

    // Fast-forward subscription expiry (and matching badge expiry) in store and run expiry worker
    const expiredAt = new Date(Date.now() - 60_000);
    store.subscriptions[0]!.endsAt = expiredAt;
    store.users.get("u-india")!.verifiedBadgeExpiresAt = expiredAt;
    const worker = new SubscriptionExpiryWorker(store.db, { SUBSCRIPTION_EXPIRY_POLL_MS: 60_000 } as AppConfig);
    await worker.tick();

    expect(store.subscriptions[0]?.status).toBe(SubscriptionStatus.EXPIRED);
    expect(store.users.get("u-india")?.premiumTier).toBe("FREE");
    expect(store.users.get("u-india")?.isVerifiedBadge).toBe(false);
    // Credited subscription points MUST NOT be removed on expiry!
    expect(store.wallets.get("u-india")?.balance).toBe(10000);
  });

  it("aligns India website yearly subscription prices with Google Play (₹2k/₹4k/₹6k/₹20k) while preserving monthly & international USD pricing", async () => {
    const cases = [
      { code: "MILOX_PLUS", mUsd: 199, mInr: 19900, yUsd: 1990, yInr: 200000 },
      { code: "MILOX_GOLD", mUsd: 399, mInr: 39900, yUsd: 3990, yInr: 400000 },
      { code: "MILOX_ELITE", mUsd: 599, mInr: 59900, yUsd: 5990, yInr: 600000 },
      { code: "MILOX_CONNECT", mUsd: 1999, mInr: 199900, yUsd: 19999, yInr: 2000000 },
    ];
    for (const c of cases) {
      expect(
        resolvePlanCycleMoney({
          planCode: c.code,
          billingCycle: "MONTHLY",
          amountMinor: c.mUsd,
          baseCurrency: "USD",
          chargeCurrency: "INR",
          usdInrRate: 100,
        }),
      ).toEqual({ amountMinor: c.mInr, currency: "INR" });
      expect(
        resolvePlanCycleMoney({
          planCode: c.code,
          billingCycle: "YEARLY",
          amountMinor: c.yUsd,
          baseCurrency: "USD",
          chargeCurrency: "INR",
          usdInrRate: 100,
        }),
      ).toEqual({ amountMinor: c.yInr, currency: "INR" });
      expect(
        resolvePlanCycleMoney({
          planCode: c.code,
          billingCycle: "YEARLY",
          amountMinor: c.yUsd,
          baseCurrency: "USD",
          chargeCurrency: "USD",
          usdInrRate: 100,
        }),
      ).toEqual({ amountMinor: c.yUsd, currency: "USD" });
    }

    // Also verify custom admin price edits are NOT overridden and still convert normally
    expect(
      resolvePlanCycleMoney({
        planCode: "MILOX_PLUS",
        billingCycle: "YEARLY",
        amountMinor: 2500,
        baseCurrency: "USD",
        chargeCurrency: "INR",
        usdInrRate: 100,
      }),
    ).toEqual({ amountMinor: 250000, currency: "INR" });

    // Verify checkout preparation charges ₹2,000 for MILOX_PLUS YEARLY in India and $19.90 internationally
    const store = createStore();
    const paypalSvc = new PaypalService(
      store.db,
      makeConfig(),
      { requireConfigured: async () => undefined } as never,
      new VerifiedBadgeService(store.db),
    );
    const inYearly = await paypalSvc.prepareCheckout(
      "u-india",
      { kind: "PREMIUM", planId: "plan-plus", billingCycle: PremiumBillingCycle.YEARLY },
      { chargeCurrency: "INR", usdInrRate: 100 },
    );
    expect(inYearly).toMatchObject({ amountMinor: 200000, currency: "INR" });

    const intlYearly = await paypalSvc.prepareCheckout(
      "u-intl",
      { kind: "PREMIUM", planId: "plan-plus", billingCycle: PremiumBillingCycle.YEARLY },
      { chargeCurrency: "USD", usdInrRate: 100 },
    );
    expect(intlYearly).toMatchObject({ amountMinor: 1990, currency: "USD" });

    // Also verify PremiumController.listPlans returns exact INR yearly overrides for Indian users and USD for international users
    const ctrl = new PremiumController(store.db, new VerifiedBadgeService(store.db));
    let inResBody: { data: { items: Array<{ code: string; currency: string; prices: Array<{ billingCycle: string; priceCents: number }> }> } } | undefined;
    await ctrl.listPlans(
      { auth: { userId: "u-india" } } as never,
      { status: () => ({ json: (b: typeof inResBody) => { inResBody = b; } }) } as never,
    );
    const inPlus = inResBody?.data.items.find((p) => p.code === "MILOX_PLUS");
    const inConnect = inResBody?.data.items.find((p) => p.code === "MILOX_CONNECT");
    expect(inPlus?.prices.find((pr) => pr.billingCycle === "MONTHLY")?.priceCents).toBe(19900);
    expect(inPlus?.prices.find((pr) => pr.billingCycle === "YEARLY")?.priceCents).toBe(200000);
    expect(inConnect?.prices.find((pr) => pr.billingCycle === "YEARLY")?.priceCents).toBe(2000000);

    let intlResBody: typeof inResBody;
    await ctrl.listPlans(
      { auth: { userId: "u-intl" } } as never,
      { status: () => ({ json: (b: typeof intlResBody) => { intlResBody = b; } }) } as never,
    );
    const intlPlus = intlResBody?.data.items.find((p) => p.code === "MILOX_PLUS");
    const intlConnect = intlResBody?.data.items.find((p) => p.code === "MILOX_CONNECT");
    expect(intlPlus?.prices.find((pr) => pr.billingCycle === "YEARLY")?.priceCents).toBe(1990);
    expect(intlConnect?.prices.find((pr) => pr.billingCycle === "YEARLY")?.priceCents).toBe(19999);
  });

  it("verifies and restores 3650-day ONE_TIME (NON_CONSUMABLE) plan without shifting expiry or double-crediting points", async () => {
    const store = createStore();
    const gateway = createGateway();
    const gp = new GooglePlayService(store.db, makeConfig(), gateway, new VerifiedBadgeService(store.db));

    const first = await gp.verifyAndFulfill("u-india", {
      productId: "milox_plus_one_time",
      purchaseToken: "tok-plus-3650-1",
      packageName: "com.milox.milox_mobile",
      kind: "PREMIUM",
      planId: "plan-plus",
      billingCycle: PremiumBillingCycle.ONE_TIME,
    });
    expect(first.fulfilled).toBe(true);
    expect(first.pointsCredited).toBe(1000);
    expect(store.wallets.get("u-india")?.balance).toBe(1000);

    const createdSub = store.subscriptions[0]!;
    const originalEndsAt = (createdSub.endsAt as Date).getTime();
    const expectedMinMs = Date.now() + 3649 * 86_400_000;
    expect(originalEndsAt).toBeGreaterThan(expectedMinMs);

    // Simulate restore purchases called later (even if purchase.entitlementExpiresAt < new now+3650d)
    const purchaseRow = Array.from(store.purchases.values())[0]!;
    purchaseRow.entitlementExpiresAt = new Date(originalEndsAt - 5 * 86_400_000);
    const restored = await gp.restorePurchases("u-india", [
      {
        productId: "milox_plus_one_time",
        purchaseToken: "tok-plus-3650-1",
        packageName: "com.milox.milox_mobile",
      },
    ]);
    expect(restored.items[0]?.fulfilled).toBe(true);
    expect(store.wallets.get("u-india")?.balance).toBe(1000);
    // Subscription endsAt must NOT shift forward on restore
    expect((store.subscriptions[0]!.endsAt as Date).getTime()).toBe(originalEndsAt);
  });
});
