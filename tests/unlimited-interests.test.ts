import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  GooglePlayProductType,
  PaymentGateway,
  PaypalCheckoutKind,
  PaypalCheckoutStatus,
  UnlimitedInterestEntitlementStatus,
} from "@prisma/client";

import type { AppConfig } from "../src/config/env.js";
import { GooglePlayService } from "../src/modules/payments/application/google-play-service.js";
import { PaypalService } from "../src/modules/payments/application/paypal-service.js";
import { RazorpayService } from "../src/modules/payments/application/razorpay-service.js";
import { CheckoutService } from "../src/modules/payments/application/checkout-service.js";
import {
  UNLIMITED_INTERESTS_1_DAY_DURATION_MS,
  UNLIMITED_INTERESTS_1_DAY_PRICE_INR_MINOR,
  UNLIMITED_INTERESTS_1_DAY_PRODUCT_ID,
} from "../src/modules/payments/application/unlimited-interests.js";
import { resolveInterestSendCost, FREE_ENTITLEMENTS } from "../src/modules/premium/application/entitlements.js";
import { VerifiedBadgeService } from "../src/modules/premium/application/verified-badge-service.js";

function sha256(v: string): string {
  return createHash("sha256").update(v).digest("hex");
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

function createUnitStore() {
  const wallets = new Map([
    ["u-india", { userId: "u-india", balance: 120, lifetimeEarned: 120, lifetimeSpent: 0 }],
    ["u-intl", { userId: "u-intl", balance: 0, lifetimeEarned: 0, lifetimeSpent: 0 }],
  ]);
  const users = new Map([
    ["u-india", { id: "u-india", username: "rahul", country: "India", email: "rahul@example.com" }],
    ["u-intl", { id: "u-intl", username: "alex", country: "United States", email: "alex@example.com" }],
  ]);
  const checkouts = new Map<string, Record<string, unknown>>();
  const gpPurchases = new Map<string, Record<string, unknown>>();
  const gpById = new Map<string, Record<string, unknown>>();
  const gpByOrder = new Map<string, Record<string, unknown>>();
  const entitlements = new Map<string, Record<string, unknown>>();
  const rtdnEvents = new Set<string>();
  let idSeq = 1;

  const db = {
    $queryRaw: vi.fn(async () => []),
    $transaction: vi.fn(async (cb: (tx: typeof db) => Promise<unknown>) => cb(db)),
    appEconomyConfig: {
      findUnique: vi.fn(async () => ({ id: "default", usdInrRate: 85, freeDailyInterestGrants: 5, updatedAt: new Date() })),
      upsert: vi.fn(async () => ({ id: "default", usdInrRate: 85, freeDailyInterestGrants: 5, updatedAt: new Date() })),
    },
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => users.get(where.id) ?? null),
      update: vi.fn(async () => ({})),
    },
    wallet: {
      findUnique: vi.fn(async ({ where }: { where: { userId: string } }) => wallets.get(where.userId) ?? null),
    },
    pointPurchaseRate: {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async () => null),
    },
    premiumPlanPrice: {
      findMany: vi.fn(async () => []),
    },
    verifiedBadgeProduct: {
      findUnique: vi.fn(async () => ({
        id: "00000000-0000-4000-a000-0000000000b1",
        isActive: false,
        title: "Verified badge",
        description: null,
        currency: "INR",
        priceCents: 29900,
        pricePoints: 0,
        durationDays: 0,
        paymentInstructions: null,
        googlePlayProductId: "milox_verified_lifetime",
        googlePlayProductType: GooglePlayProductType.NON_CONSUMABLE,
        updatedAt: new Date(),
      })),
    },
    paypalCheckout: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { ...data, pointsCredited: null, fulfilledAt: null, createdAt: new Date(), updatedAt: new Date() };
        checkouts.set(String(data.id), row);
        return row;
      }),
      findUnique: vi.fn(async ({ where }: { where: { id?: string; paypalOrderId?: string } }) => {
        if (where.id) return checkouts.get(where.id) ?? null;
        if (where.paypalOrderId) {
          return Array.from(checkouts.values()).find((r) => r.paypalOrderId === where.paypalOrderId) ?? null;
        }
        return null;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const existing = checkouts.get(where.id)!;
        const updated = { ...existing, ...data };
        checkouts.set(where.id, updated);
        return updated;
      }),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        let count = 0;
        for (const [k, row] of checkouts) {
          if (
            (!where.userId || row.userId === where.userId) &&
            (!where.kind || row.kind === where.kind) &&
            (!where.status || row.status === where.status)
          ) {
            checkouts.set(k, { ...row, ...data });
            count += 1;
          }
        }
        return { count };
      }),
    },
    googlePlayPurchase: {
      findUnique: vi.fn(async ({ where }: { where: { id?: string; purchaseTokenHash?: string; orderId?: string } }) => {
        if (where.purchaseTokenHash) return gpPurchases.get(where.purchaseTokenHash) ?? null;
        if (where.id) return gpById.get(where.id) ?? null;
        if (where.orderId) return gpByOrder.get(where.orderId) ?? null;
        return null;
      }),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const id = `gp-${idSeq++}`;
        const row = { id, ...data, createdAt: new Date(), updatedAt: new Date(), fulfilledAt: null };
        gpPurchases.set(String(data.purchaseTokenHash), row);
        gpById.set(id, row);
        if (data.orderId) gpByOrder.set(String(data.orderId), row);
        return row;
      }),
      upsert: vi.fn(async ({ where, create, update }: { where: { purchaseTokenHash: string }; create: Record<string, unknown>; update: Record<string, unknown> }) => {
        const prev = gpPurchases.get(where.purchaseTokenHash);
        if (prev) {
          const next = { ...prev, ...update };
          gpPurchases.set(where.purchaseTokenHash, next);
          gpById.set(String(prev.id), next);
          return next;
        }
        const id = `gp-${idSeq++}`;
        const created = { id, ...create, createdAt: new Date(), updatedAt: new Date() };
        gpPurchases.set(where.purchaseTokenHash, created);
        gpById.set(id, created);
        return created;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const prev = gpById.get(where.id)!;
        const next = { ...prev, ...data };
        gpById.set(where.id, next);
        gpPurchases.set(String(prev.purchaseTokenHash), next);
        if (next.orderId) gpByOrder.set(String(next.orderId), next);
        return next;
      }),
    },
    googlePlayRtdnEvent: {
      findUnique: vi.fn(async ({ where }: { where: { messageId: string } }) =>
        rtdnEvents.has(where.messageId) ? { id: where.messageId } : null,
      ),
      create: vi.fn(async ({ data }: { data: { messageId: string } }) => {
        rtdnEvents.add(data.messageId);
        return data;
      }),
    },
    unlimitedInterestEntitlement: {
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        const rows = Array.from(entitlements.values()).filter((row) => {
          if (where.userId && row.userId !== where.userId) return false;
          if (where.entitlementStatus && row.entitlementStatus !== where.entitlementStatus) return false;
          if (where.revokedAt === null && row.revokedAt != null) return false;
          const exp = where.expiresAt as { gt?: Date } | undefined;
          if (exp?.gt && !((row.expiresAt as Date) > exp.gt)) return false;
          return true;
        });
        rows.sort((a, b) => (b.expiresAt as Date).getTime() - (a.expiresAt as Date).getTime());
        return rows[0] ?? null;
      }),
      findUnique: vi.fn(async ({ where }: { where: { checkoutId?: string; googlePlayPurchaseId?: string } }) => {
        return Array.from(entitlements.values()).find(
          (r) =>
            (where.checkoutId && r.checkoutId === where.checkoutId) ||
            (where.googlePlayPurchaseId && r.googlePlayPurchaseId === where.googlePlayPurchaseId),
        ) ?? null;
      }),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const id = `uie-${idSeq++}`;
        const row = { id, revokedAt: null, revokedReason: null, ...data, createdAt: new Date(), updatedAt: new Date() };
        entitlements.set(id, row);
        return row;
      }),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        let count = 0;
        for (const [k, row] of entitlements) {
          const matchesCheckout = where.checkoutId && row.checkoutId === where.checkoutId;
          const matchesGp = where.googlePlayPurchaseId && row.googlePlayPurchaseId === where.googlePlayPurchaseId;
          const matchesUser = where.userId && row.userId === where.userId;
          if (matchesCheckout || matchesGp || matchesUser) {
            if (where.revokedAt === null && row.revokedAt != null) continue;
            const exp = where.expiresAt as { lte?: Date } | undefined;
            if (exp?.lte && !((row.expiresAt as Date) <= exp.lte)) continue;
            entitlements.set(k, { ...row, ...data });
            count += 1;
          }
        }
        return { count };
      }),
    },
  };

  return { db: db as never, wallets, checkouts, gpPurchases, entitlements };
}

describe("1-Day Unlimited Interests unit coverage", () => {
  it("resolves 0 interest cost only when unlimitedInterestsActive is true", () => {
    expect(resolveInterestSendCost(FREE_ENTITLEMENTS, 40, 5, 5, false)).toBe(40);
    expect(resolveInterestSendCost(FREE_ENTITLEMENTS, 40, 5, 5, true)).toBe(0);
    expect(resolveInterestSendCost(FREE_ENTITLEMENTS, 40, 0, 5, true)).toBe(0);
  });

  it("verifies Google Play consumable purchase, sets 24h expiry, consumes SKU, does NOT credit wallet, and is idempotent", async () => {
    const store = createUnitStore();
    const consumeProductPurchase = vi.fn(async () => undefined);
    const gateway = {
      isConfigured: () => true,
      getProductPurchase: vi.fn(async () => ({
        purchaseState: 0,
        acknowledgementState: 0,
        consumptionState: 0,
        orderId: "GPA.UNLIM-1",
        regionCode: "IN",
      })),
      consumeProductPurchase,
      acknowledgeProductPurchase: vi.fn(),
      getSubscriptionPurchaseV2: vi.fn(),
      acknowledgeSubscriptionPurchase: vi.fn(),
      listVoidedPurchases: vi.fn(async () => ({ voidedPurchases: [] })),
      verifyRtdnOidcToken: vi.fn(),
      getStatus: vi.fn(() => ({})),
    };

    const gp = new GooglePlayService(
      store.db,
      makeConfig(),
      gateway as never,
      new VerifiedBadgeService(store.db),
    );

    const verified = await gp.verifyAndFulfill("u-india", {
      productId: UNLIMITED_INTERESTS_1_DAY_PRODUCT_ID,
      purchaseToken: "tok-unlim-24h-1",
      packageName: "com.milox.milox_mobile",
      kind: "UNLIMITED_INTERESTS_1_DAY",
    });

    expect(verified.fulfilled).toBe(true);
    expect(verified.kind).toBe("UNLIMITED_INTERESTS_1_DAY");
    expect(verified.pointsCredited).toBe(0);
    expect(consumeProductPurchase).toHaveBeenCalledTimes(1);
    expect(store.wallets.get("u-india")?.balance).toBe(120);
    expect(store.wallets.get("u-india")?.lifetimeEarned).toBe(120);
    expect(store.entitlements.size).toBe(1);

    const [ent] = Array.from(store.entitlements.values());
    const purchasedAt = ent.purchasedAt as Date;
    const expiresAt = ent.expiresAt as Date;
    expect(expiresAt.getTime() - purchasedAt.getTime()).toBe(
      UNLIMITED_INTERESTS_1_DAY_DURATION_MS,
    );

    // Duplicate replay with same token does NOT extend expiry or create a second row
    const replay = await gp.verifyAndFulfill("u-india", {
      productId: UNLIMITED_INTERESTS_1_DAY_PRODUCT_ID,
      purchaseToken: "tok-unlim-24h-1",
      packageName: "com.milox.milox_mobile",
      kind: "UNLIMITED_INTERESTS_1_DAY",
    });
    expect(replay.alreadyFulfilled).toBe(true);
    expect(store.entitlements.size).toBe(1);
    expect((Array.from(store.entitlements.values())[0].expiresAt as Date).getTime()).toBe(
      expiresAt.getTime(),
    );

    // Google Play voided / refund RTDN revokes entitlement
    const tokenHash = sha256("tok-unlim-24h-1");
    expect(store.gpPurchases.get(tokenHash)).toBeDefined();
    await gp.revokePurchaseByToken("tok-unlim-24h-1", "User refunded", "VOIDED");
    const revoked = Array.from(store.entitlements.values())[0];
    expect(revoked.entitlementStatus).toBe(UnlimitedInterestEntitlementStatus.REVOKED);
    expect(revoked.revokedAt).toBeInstanceOf(Date);
  });

  it("supports Razorpay ₹99 India checkout and PayPal international checkout + webhook refund revocation without crediting wallet", async () => {
    const store = createUnitStore();
    const paypal = new PaypalService(
      store.db,
      makeConfig(),
      {
        requireConfigured: async () => undefined,
        isConfigured: async () => true,
        createOrder: vi.fn(async ({ amountMinor, currency }) => ({
          id: "PAYPAL_UNLIM_1",
          approvalUrl: `https://paypal.test/${amountMinor}/${currency}`,
        })),
        captureOrder: vi.fn(),
        verifyWebhook: vi.fn(async () => true),
      } as never,
      new VerifiedBadgeService(store.db),
    );
    const rzpClient = {
      isConfigured: async () => true,
      runtime: async () => ({ keyId: "rzp_test", keySecret: "sec", webhookSecret: "wh" }),
      requireConfigured: async () => ({ keyId: "rzp_test", keySecret: "sec", webhookSecret: "wh" }),
      createOrder: vi.fn(async ({ amountMinor }) => ({ id: "rzp_ord_unlim", amount: amountMinor })),
      verifyPaymentSignature: vi.fn(() => true),
      verifyWebhookSignature: vi.fn(() => true),
      fetchPayment: vi.fn(async () => ({
        id: "pay_unlim_1",
        order_id: "rzp_ord_unlim",
        status: "captured",
        amount: UNLIMITED_INTERESTS_1_DAY_PRICE_INR_MINOR,
        currency: "INR",
      })),
    };
    const rzp = new RazorpayService(store.db, makeConfig(), rzpClient as never, paypal);
    const checkout = new CheckoutService(store.db, makeConfig(), rzp, paypal);

    // 1. Options show localized ₹99 for India & USD equivalent for US
    const inOpts = await checkout.getOptions("u-india");
    expect(inOpts.unlimitedInterestsPass.amountMinor).toBe(9900);
    expect(inOpts.unlimitedInterestsPass.currency).toBe("INR");
    expect(inOpts.unlimitedInterestsPass.active).toBe(false);

    const usOpts = await checkout.getOptions("u-intl");
    expect(usOpts.unlimitedInterestsPass.currency).toBe("USD");
    expect(usOpts.unlimitedInterestsPass.amountMinor).toBe(Math.round(9900 / 85));

    // 2. India Razorpay checkout + verify
    const createdIn = await checkout.createCheckout("u-india", {
      kind: "UNLIMITED_INTERESTS_1_DAY",
    });
    expect(createdIn.amountMinor).toBe(9900);
    expect(createdIn.currency).toBe("INR");

    await checkout.verifyRazorpayPayment({
      orderId: "rzp_ord_unlim",
      paymentId: "pay_unlim_1",
      signature: "sig_ok",
      userId: "u-india",
    });
    expect(store.entitlements.size).toBe(1);
    expect(store.wallets.get("u-india")?.balance).toBe(120);

    // Active user cannot start overlapping checkout
    await expect(
      checkout.createCheckout("u-india", { kind: "UNLIMITED_INTERESTS_1_DAY" }),
    ).rejects.toMatchObject({
      code: "UNLIMITED_INTERESTS_ALREADY_ACTIVE",
      statusCode: 409,
    });

    // Razorpay refund webhook revokes entitlement
    await checkout.handleRazorpayWebhook(
      JSON.stringify({
        event: "payment.refunded",
        payload: { payment: { entity: { id: "pay_unlim_1", order_id: "rzp_ord_unlim" } } },
      }),
      "wh_sig",
    );
    const revRow = Array.from(store.entitlements.values())[0];
    expect(revRow.entitlementStatus).toBe(UnlimitedInterestEntitlementStatus.REVOKED);

    // 3. International PayPal checkout + fulfill + duplicate idempotency + PayPal refund webhook
    const createdUs = await checkout.createCheckout("u-intl", {
      kind: "UNLIMITED_INTERESTS_1_DAY",
    });
    expect((createdUs as { approvalUrl: string }).approvalUrl).toContain("/USD");
    const checkoutRow = Array.from(store.checkouts.values()).find(
      (c) => c.paypalOrderId === "PAYPAL_UNLIM_1",
    )!;
    expect(checkoutRow.kind).toBe(PaypalCheckoutKind.UNLIMITED_INTERESTS_1_DAY);

    await paypal.fulfillExternalCapture(String(checkoutRow.id), "PP_CAP_UNLIM_1");
    await paypal.fulfillExternalCapture(String(checkoutRow.id), "PP_CAP_UNLIM_1");
    expect(store.entitlements.size).toBe(2);
    expect(store.wallets.get("u-intl")?.balance).toBe(0);

    await paypal.handleWebhook(
      JSON.stringify({
        event_type: "PAYMENT.CAPTURE.REFUNDED",
        resource: {
          id: "PP_CAP_UNLIM_1",
          supplementary_data: { related_ids: { order_id: "PAYPAL_UNLIM_1" } },
        },
      }),
      {
        authAlgo: "SHA256",
        certUrl: "https://paypal.test/cert",
        transmissionId: "tx-1",
        transmissionSig: "sig",
        transmissionTime: new Date().toISOString(),
      },
    );
    const usEnt = Array.from(store.entitlements.values()).find((e) => e.userId === "u-intl")!;
    expect(usEnt.entitlementStatus).toBe(UnlimitedInterestEntitlementStatus.REVOKED);
    expect(PaypalCheckoutStatus.COMPLETED).toBe("COMPLETED");
    expect(PaymentGateway.PAYPAL).toBe("PAYPAL");
  });
});
