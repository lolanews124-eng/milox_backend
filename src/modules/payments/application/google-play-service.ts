import { createHash } from "node:crypto";

import {
  GooglePlayProductType,
  GooglePlayPurchaseStatus,
  PaymentGateway,
  PaypalCheckoutKind,
  PremiumBillingCycle,
  SubscriptionStatus,
  WalletTransactionType,
  type Prisma,
  type PrismaClient,
} from "@prisma/client";

import type { AppConfig } from "../../../config/env.js";
import { AppError } from "../../../shared/errors/app-error.js";
import { syncUserPremiumState } from "../../premium/application/entitlements.js";
import type { VerifiedBadgeService } from "../../premium/application/verified-badge-service.js";
import { creditWallet, debitWallet } from "../../rewards/infrastructure/prisma-rewards-repository.js";
import {
  grantUnlimitedInterests1DayTx,
  revokeUnlimitedInterestsTx,
  UNLIMITED_INTERESTS_1_DAY_CURRENCY,
  UNLIMITED_INTERESTS_1_DAY_DURATION_MS,
  UNLIMITED_INTERESTS_1_DAY_PRICE_INR_MINOR,
  UNLIMITED_INTERESTS_1_DAY_PRODUCT_ID,
} from "./unlimited-interests.js";
import type {
  GooglePlayBillingGateway,
  GooglePlayProductPurchase,
  GooglePlaySubscriptionLineItem,
  GooglePlaySubscriptionPurchaseV2,
} from "../infrastructure/google-play-client.js";

export type VerifyGooglePlayInput = {
  productId: string;
  purchaseToken: string;
  packageName: string;
  orderId?: string | undefined;
  basePlanId?: string | undefined;
  kind?:
    | "POINT_PACK"
    | "PREMIUM"
    | "VERIFIED_BADGE"
    | "UNLIMITED_INTERESTS_1_DAY"
    | undefined;
  packId?: string | undefined;
  planId?: string | undefined;
  billingCycle?: PremiumBillingCycle | undefined;
};

type ResolvedCatalogItem =
  | {
      kind: "POINT_PACK";
      productId: string;
      basePlanId: string | null;
      productType: GooglePlayProductType;
      packId: string;
      points: number;
      label: string | null;
      catalogAmountMinor: number;
      catalogCurrency: string;
    }
  | {
      kind: "PREMIUM";
      productId: string;
      basePlanId: string | null;
      productType: GooglePlayProductType;
      planId: string;
      planPriceId: string;
      planName: string;
      includedPoints: number;
      billingCycle: PremiumBillingCycle;
      durationDays: number;
      grantVerifiedBadge: boolean;
      catalogAmountMinor: number;
      catalogCurrency: string;
    }
  | {
      kind: "VERIFIED_BADGE";
      productId: string;
      basePlanId: string | null;
      productType: GooglePlayProductType;
      durationDays: number;
      catalogAmountMinor: number;
      catalogCurrency: string;
    }
  | {
      kind: "UNLIMITED_INTERESTS_1_DAY";
      productId: string;
      basePlanId: string | null;
      productType: GooglePlayProductType;
      catalogAmountMinor: number;
      catalogCurrency: string;
    };

export function hashPurchaseToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function maskPurchaseToken(token: string): string {
  const trimmed = token.trim();
  if (!trimmed) return "";
  if (trimmed.length <= 10) return "••••";
  return `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}`;
}

function parseMicrosPrice(
  price?: { currencyCode?: string | undefined; units?: string | undefined; nanos?: number | undefined } | null,
): { amountMinor: number; currency: string } | null {
  if (!price?.currencyCode) return null;
  const units = Number(price.units ?? 0);
  const nanos = Number(price.nanos ?? 0);
  if (!Number.isFinite(units) || !Number.isFinite(nanos)) return null;
  const major = units + nanos / 1_000_000_000;
  const minor = Math.round(major * 100);
  if (minor <= 0) return null;
  return { amountMinor: minor, currency: price.currencyCode.toUpperCase() };
}

export class GooglePlayService {
  constructor(
    private readonly database: PrismaClient,
    private readonly config: AppConfig,
    private readonly gateway: GooglePlayBillingGateway,
    private readonly verifiedBadge: VerifiedBadgeService,
  ) {}

  getStatus() {
    return this.gateway.getStatus();
  }

  isConfigured(): boolean {
    return this.gateway.isConfigured();
  }

  async verifyAndFulfill(userId: string, input: VerifyGooglePlayInput) {
    if (!this.config.GOOGLE_PLAY_BILLING_ENABLED) {
      throw new AppError(
        "GOOGLE_PLAY_DISABLED",
        "Google Play Billing is currently disabled",
        503,
      );
    }

    const expectedPackage = this.config.GOOGLE_PLAY_PACKAGE_NAME;
    if (input.packageName !== expectedPackage) {
      throw new AppError(
        "GOOGLE_PLAY_PACKAGE_MISMATCH",
        "Package name does not match this app",
        400,
      );
    }

    const tokenHash = hashPurchaseToken(input.purchaseToken);
    const existingByToken = await this.database.googlePlayPurchase.findUnique({
      where: { purchaseTokenHash: tokenHash },
    });
    if (existingByToken && existingByToken.userId !== userId) {
      throw new AppError(
        "GOOGLE_PLAY_TOKEN_ALREADY_CLAIMED",
        "This Google Play purchase is already bound to another account",
        409,
      );
    }
    if (
      existingByToken &&
      (existingByToken.status === GooglePlayPurchaseStatus.VOIDED ||
        existingByToken.status === GooglePlayPurchaseStatus.REVOKED)
    ) {
      throw new AppError(
        "GOOGLE_PLAY_PURCHASE_REVOKED",
        "This Google Play purchase was refunded or revoked",
        409,
      );
    }

    const catalogItem = await this.resolveCatalogItem(input);

    if (
      catalogItem.productType === GooglePlayProductType.CONSUMABLE ||
      catalogItem.productType === GooglePlayProductType.NON_CONSUMABLE
    ) {
      return this.verifyOneTimeProduct(userId, input, tokenHash, catalogItem);
    }
    if (catalogItem.kind !== "PREMIUM") {
      throw new AppError("VALIDATION_ERROR", "Subscription SKU must map to a premium plan", 400);
    }
    return this.verifySubscriptionProduct(userId, input, tokenHash, catalogItem);
  }

  async restorePurchases(
    userId: string,
    purchases: Array<{
      productId: string;
      purchaseToken: string;
      packageName: string;
      orderId?: string | undefined;
      basePlanId?: string | undefined;
    }>,
  ) {
    const results: Array<{
      productId: string;
      status: string;
      fulfilled: boolean;
      error?: string;
    }> = [];
    for (const item of purchases) {
      try {
        const res = await this.verifyAndFulfill(userId, item);
        results.push({
          productId: item.productId,
          status: res.status,
          fulfilled: res.fulfilled,
        });
      } catch (error) {
        results.push({
          productId: item.productId,
          status: "FAILED",
          fulfilled: false,
          error: error instanceof AppError ? error.message : "Could not verify purchase",
        });
      }
    }
    return { items: results };
  }

  async handleRtdn(authHeader: string | undefined, rawBody: string) {
    await this.gateway.verifyPubSubOidcToken(authHeader);

    let envelope: {
      message?: { messageId?: string; data?: string };
    };
    try {
      envelope = JSON.parse(rawBody) as typeof envelope;
    } catch {
      throw new AppError("VALIDATION_ERROR", "Invalid Pub/Sub payload", 400);
    }

    const messageId = envelope.message?.messageId?.trim();
    const encodedData = envelope.message?.data?.trim();
    if (!messageId || !encodedData) {
      throw new AppError("VALIDATION_ERROR", "Missing Pub/Sub message data", 400);
    }

    const alreadyProcessed = await this.database.googlePlayRtdnEvent.findUnique({
      where: { messageId },
      select: { id: true },
    });
    if (alreadyProcessed) {
      return { ok: true, deduplicated: true };
    }

    let notification: {
      packageName?: string;
      eventTimeMillis?: string;
      testNotification?: { version?: string };
      subscriptionNotification?: {
        notificationType?: number;
        purchaseToken?: string;
        subscriptionId?: string;
      };
      oneTimeProductNotification?: {
        notificationType?: number;
        purchaseToken?: string;
        sku?: string;
      };
      voidedPurchaseNotification?: {
        purchaseToken?: string;
        orderId?: string;
        productType?: number;
        refundType?: number;
      };
    };
    try {
      const decoded = Buffer.from(encodedData, "base64").toString("utf8");
      notification = JSON.parse(decoded) as typeof notification;
    } catch {
      throw new AppError("VALIDATION_ERROR", "Malformed RTDN notification data", 400);
    }

    const packageName = notification.packageName?.trim() ?? "";
    if (packageName && packageName !== this.config.GOOGLE_PLAY_PACKAGE_NAME) {
      await this.recordRtdnEvent({
        messageId,
        eventType: "IGNORED_PACKAGE",
        packageName,
        status: "IGNORED",
        rawSummary: { eventTimeMillis: notification.eventTimeMillis ?? null },
      });
      return { ok: true, ignored: true };
    }

    if (notification.testNotification) {
      await this.recordRtdnEvent({
        messageId,
        eventType: "TEST_NOTIFICATION",
        packageName: packageName || this.config.GOOGLE_PLAY_PACKAGE_NAME,
        status: "PROCESSED",
        rawSummary: { version: notification.testNotification.version ?? null },
      });
      return { ok: true, test: true };
    }

    if (notification.voidedPurchaseNotification?.purchaseToken) {
      const token = notification.voidedPurchaseNotification.purchaseToken;
      const tokenHash = hashPurchaseToken(token);
      await this.revokePurchaseByToken(
        token,
        `rtdn:voided:refundType=${notification.voidedPurchaseNotification.refundType ?? "unknown"}`,
        "VOIDED_PURCHASE",
      );
      await this.recordRtdnEvent({
        messageId,
        eventType: "VOIDED_PURCHASE",
        packageName: packageName || this.config.GOOGLE_PLAY_PACKAGE_NAME,
        purchaseTokenHash: tokenHash,
        orderId: notification.voidedPurchaseNotification.orderId ?? null,
        status: "PROCESSED",
      });
      return { ok: true };
    }

    if (notification.subscriptionNotification?.purchaseToken) {
      const subNotif = notification.subscriptionNotification;
      const token = subNotif.purchaseToken!;
      const tokenHash = hashPurchaseToken(token);
      const eventType = `SUBSCRIPTION_${subNotif.notificationType ?? "UNKNOWN"}`;
      await this.processSubscriptionRtdn(
        token,
        subNotif.subscriptionId ?? "",
        subNotif.notificationType ?? 0,
        eventType,
      );
      await this.recordRtdnEvent({
        messageId,
        eventType,
        packageName: packageName || this.config.GOOGLE_PLAY_PACKAGE_NAME,
        productId: subNotif.subscriptionId ?? null,
        purchaseTokenHash: tokenHash,
        status: "PROCESSED",
      });
      return { ok: true };
    }

    if (notification.oneTimeProductNotification?.purchaseToken) {
      const otp = notification.oneTimeProductNotification;
      const token = otp.purchaseToken!;
      const tokenHash = hashPurchaseToken(token);
      const eventType = `ONE_TIME_${otp.notificationType ?? "UNKNOWN"}`;
      // Notification type 2 = ONE_TIME_PRODUCT_CANCELED
      if (otp.notificationType === 2) {
        await this.revokePurchaseByToken(token, "rtdn:one_time_canceled", eventType);
      } else {
        const existing = await this.database.googlePlayPurchase.findUnique({
          where: { purchaseTokenHash: tokenHash },
          select: { userId: true, productId: true },
        });
        if (existing) {
          await this.verifyAndFulfill(existing.userId, {
            productId: otp.sku || existing.productId,
            purchaseToken: token,
            packageName: this.config.GOOGLE_PLAY_PACKAGE_NAME,
          }).catch(() => undefined);
          await this.database.googlePlayPurchase.update({
            where: { purchaseTokenHash: tokenHash },
            data: { lastRtdnType: eventType, lastRtdnAt: new Date() },
          });
        } else {
          await this.fulfillUnknownRtdnPurchase({
            purchaseToken: token,
            productId: otp.sku ?? null,
            subscription: false,
          });
        }
      }
      await this.recordRtdnEvent({
        messageId,
        eventType,
        packageName: packageName || this.config.GOOGLE_PLAY_PACKAGE_NAME,
        productId: otp.sku ?? null,
        purchaseTokenHash: tokenHash,
        status: "PROCESSED",
      });
      return { ok: true };
    }

    await this.recordRtdnEvent({
      messageId,
      eventType: "UNKNOWN",
      packageName: packageName || this.config.GOOGLE_PLAY_PACKAGE_NAME,
      status: "IGNORED",
    });
    return { ok: true };
  }

  async syncVoidedPurchases(lookbackHours = 48): Promise<{ voidedCount: number }> {
    if (!this.gateway.isConfigured()) return { voidedCount: 0 };
    const end = Date.now();
    const start = end - lookbackHours * 3600 * 1000;
    const voided = await this.gateway.listVoidedPurchases(
      this.config.GOOGLE_PLAY_PACKAGE_NAME,
      start,
      end,
    );
    let voidedCount = 0;
    for (const item of voided) {
      if (!item.purchaseToken) continue;
      const changed = await this.revokePurchaseByToken(
        item.purchaseToken,
        `voidedpurchases_sync:reason=${item.voidedReason ?? "unknown"}`,
        "VOIDED_SYNC",
      );
      if (changed) voidedCount += 1;
    }
    return { voidedCount };
  }

  async retryUnacknowledgedPurchases(): Promise<{ retried: number }> {
    if (!this.gateway.isConfigured()) return { retried: 0 };
    const rows = await this.database.googlePlayPurchase.findMany({
      where: {
        fulfilledAt: { not: null },
        status: GooglePlayPurchaseStatus.PURCHASED,
        OR: [
          {
            productType: GooglePlayProductType.CONSUMABLE,
            consumedAt: null,
          },
          {
            productType: { not: GooglePlayProductType.CONSUMABLE },
            acknowledgedAt: null,
          },
        ],
      },
      take: 40,
      orderBy: { updatedAt: "asc" },
    });

    let retried = 0;
    for (const row of rows) {
      try {
        if (row.productType === GooglePlayProductType.CONSUMABLE) {
          await this.consumeOrConfirm(row.packageName, row.productId, row.purchaseToken);
          await this.database.googlePlayPurchase.update({
            where: { id: row.id },
            data: {
              consumedAt: row.consumedAt ?? new Date(),
              acknowledgedAt: row.acknowledgedAt ?? new Date(),
              consumptionState: "CONSUMED",
              acknowledgementState: "ACKNOWLEDGED",
            },
          });
        } else if (row.productType === GooglePlayProductType.SUBSCRIPTION_PREPAID) {
          await this.acknowledgeSubscriptionOrConfirm(
            row.packageName,
            row.productId,
            row.purchaseToken,
          );
          await this.database.googlePlayPurchase.update({
            where: { id: row.id },
            data: {
              acknowledgedAt: new Date(),
              acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
            },
          });
        } else {
          await this.acknowledgeProductOrConfirm(
            row.packageName,
            row.productId,
            row.purchaseToken,
          );
          await this.database.googlePlayPurchase.update({
            where: { id: row.id },
            data: {
              acknowledgedAt: new Date(),
              acknowledgementState: "ACKNOWLEDGED",
            },
          });
        }
        retried += 1;
      } catch {
        // Leave the row for the next worker pass.
      }
    }
    return { retried };
  }

  private async fulfillUnknownRtdnPurchase(input: {
    purchaseToken: string;
    productId: string | null;
    subscription: boolean;
  }): Promise<void> {
    if (!this.gateway.isConfigured()) return;
    try {
      let userId = "";
      let productId = input.productId?.trim() ?? "";
      let basePlanId: string | undefined;
      if (input.subscription) {
        const remote = await this.gateway.getSubscriptionPurchaseV2(
          this.config.GOOGLE_PLAY_PACKAGE_NAME,
          input.purchaseToken,
        );
        userId =
          remote.externalAccountIdentifiers?.obfuscatedExternalAccountId?.trim() ??
          "";
        const line = remote.lineItems?.find((item) =>
          productId ? item.productId === productId : true,
        ) ?? remote.lineItems?.[0];
        productId = productId || line?.productId?.trim() || "";
        basePlanId = line?.offerDetails?.basePlanId?.trim() || undefined;
      } else {
        if (!productId) return;
        const remote = await this.gateway.getProductPurchase(
          this.config.GOOGLE_PLAY_PACKAGE_NAME,
          productId,
          input.purchaseToken,
        );
        userId = remote.obfuscatedExternalAccountId?.trim() ?? "";
      }
      if (!userId || !productId) return;
      const user = await this.database.user.findUnique({
        where: { id: userId },
        select: { id: true },
      });
      if (!user) return;
      await this.verifyAndFulfill(userId, {
        productId,
        purchaseToken: input.purchaseToken,
        packageName: this.config.GOOGLE_PLAY_PACKAGE_NAME,
        ...(basePlanId ? { basePlanId } : {}),
      });
    } catch {
      // Unknown or unbound tokens stay ungranted until the signed-in app verifies.
    }
  }

  private async consumeOrConfirm(
    packageName: string,
    productId: string,
    purchaseToken: string,
  ): Promise<void> {
    try {
      await this.gateway.consumeProductPurchase(packageName, productId, purchaseToken);
    } catch (error) {
      const remote = await this.gateway.getProductPurchase(
        packageName,
        productId,
        purchaseToken,
      );
      if (remote.consumptionState === 1) return;
      throw error;
    }
  }

  private async acknowledgeProductOrConfirm(
    packageName: string,
    productId: string,
    purchaseToken: string,
  ): Promise<void> {
    try {
      await this.gateway.acknowledgeProductPurchase(
        packageName,
        productId,
        purchaseToken,
      );
    } catch (error) {
      const remote = await this.gateway.getProductPurchase(
        packageName,
        productId,
        purchaseToken,
      );
      if (remote.acknowledgementState === 1) return;
      throw error;
    }
  }

  private async acknowledgeSubscriptionOrConfirm(
    packageName: string,
    productId: string,
    purchaseToken: string,
  ): Promise<void> {
    try {
      await this.gateway.acknowledgeSubscriptionPurchase(
        packageName,
        productId,
        purchaseToken,
      );
    } catch (error) {
      const remote = await this.gateway.getSubscriptionPurchaseV2(
        packageName,
        purchaseToken,
      );
      if (remote.acknowledgementState === "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED") {
        return;
      }
      throw error;
    }
  }

  async revokePurchaseByToken(
    purchaseToken: string,
    reason: string,
    rtdnType?: string,
  ): Promise<boolean> {
    const tokenHash = hashPurchaseToken(purchaseToken);
    const existing = await this.database.googlePlayPurchase.findUnique({
      where: { purchaseTokenHash: tokenHash },
    });
    if (!existing) return false;
    if (
      existing.status === GooglePlayPurchaseStatus.VOIDED ||
      existing.status === GooglePlayPurchaseStatus.REVOKED
    ) {
      return false;
    }

    const now = new Date();
    let userNeedsPremiumSync = false;

    await this.database.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM google_play_purchases WHERE id = ${existing.id}::uuid FOR UPDATE
      `;
      const locked = await tx.googlePlayPurchase.findUnique({
        where: { id: existing.id },
      });
      if (
        !locked ||
        locked.status === GooglePlayPurchaseStatus.VOIDED ||
        locked.status === GooglePlayPurchaseStatus.REVOKED
      ) {
        return;
      }

      let clawbackDeducted = 0;
      let clawbackShortfall = 0;

      if (
        locked.kind === PaypalCheckoutKind.POINT_PACK &&
        locked.fulfilledAt &&
        locked.pointsCredited &&
        locked.pointsCredited > 0
      ) {
        const wallet = await tx.wallet.findUnique({
          where: { userId: locked.userId },
          select: { balance: true },
        });
        const available = wallet?.balance ?? 0;
        clawbackDeducted = Math.min(available, locked.pointsCredited);
        clawbackShortfall = Math.max(0, locked.pointsCredited - clawbackDeducted);
        if (clawbackDeducted > 0) {
          await debitWallet(tx, {
            userId: locked.userId,
            amount: clawbackDeducted,
            type: WalletTransactionType.ADMIN_ADJUST,
            idempotencyKey: `gplay-void:${locked.purchaseTokenHash}`,
            referenceType: "google_play_void",
            referenceId: locked.id,
            description: `Google Play refund clawback (${locked.productId})`,
          });
        }
      } else if (locked.kind === PaypalCheckoutKind.PREMIUM) {
        await tx.userSubscription.updateMany({
          where: {
            userId: locked.userId,
            googlePlayPurchaseId: locked.id,
            status: { in: [SubscriptionStatus.ACTIVE, SubscriptionStatus.CANCELLED] },
          },
          data: {
            status: SubscriptionStatus.CANCELLED,
            revokedAt: now,
            endsAt: now,
          },
        });
        userNeedsPremiumSync = true;
      } else if (locked.kind === PaypalCheckoutKind.VERIFIED_BADGE) {
        await this.verifiedBadge.revokeGooglePlayOrder(
          { userId: locked.userId, tokenHash: locked.purchaseTokenHash, reason },
          tx,
        );
        userNeedsPremiumSync = true;
      } else if (locked.kind === PaypalCheckoutKind.UNLIMITED_INTERESTS_1_DAY) {
        await revokeUnlimitedInterestsTx(tx, {
          googlePlayPurchaseId: locked.id,
          reason,
          now,
        });
      }

      const prevMeta =
        locked.auditMetadata && typeof locked.auditMetadata === "object"
          ? (locked.auditMetadata as Record<string, unknown>)
          : {};
      await tx.googlePlayPurchase.update({
        where: { id: locked.id },
        data: {
          status: GooglePlayPurchaseStatus.VOIDED,
          verificationStatus: "VOIDED",
          voidedAt: now,
          voidReason: reason.slice(0, 255),
          ...(rtdnType ? { lastRtdnType: rtdnType, lastRtdnAt: now } : {}),
          auditMetadata: {
            ...prevMeta,
            clawbackDeducted,
            clawbackShortfall,
          },
        },
      });
    });

    if (userNeedsPremiumSync) {
      await syncUserPremiumState(this.database, existing.userId);
    }
    return true;
  }

  private async processSubscriptionRtdn(
    purchaseToken: string,
    subscriptionId: string,
    notificationType: number,
    eventType: string,
  ): Promise<void> {
    const tokenHash = hashPurchaseToken(purchaseToken);
    const existing = await this.database.googlePlayPurchase.findUnique({
      where: { purchaseTokenHash: tokenHash },
    });
    if (!existing) {
      await this.fulfillUnknownRtdnPurchase({
        purchaseToken,
        productId: subscriptionId || null,
        subscription: true,
      });
      return;
    }

    const remote = await this.gateway.getSubscriptionPurchaseV2(
      this.config.GOOGLE_PLAY_PACKAGE_NAME,
      purchaseToken,
    );
    const now = new Date();
    const state = remote.subscriptionState ?? "";
    const lineItem =
      remote.lineItems?.find(
        (li) => li.productId === (subscriptionId || existing.productId),
      ) ?? remote.lineItems?.[0];
    const expiryTime = lineItem?.expiryTime ? new Date(lineItem.expiryTime) : null;

    // 12 = SUBSCRIPTION_REVOKED
    if (notificationType === 12 || state === "SUBSCRIPTION_STATE_REVOKED") {
      await this.revokePurchaseByToken(purchaseToken, `rtdn:${eventType}`, eventType);
      return;
    }

    // 13 = SUBSCRIPTION_EXPIRED, 5 = ON_HOLD, 10 = PAUSED
    if (
      state === "SUBSCRIPTION_STATE_EXPIRED" ||
      state === "SUBSCRIPTION_STATE_ON_HOLD" ||
      state === "SUBSCRIPTION_STATE_PAUSED" ||
      notificationType === 13
    ) {
      await this.database.$transaction(async (tx) => {
        await tx.googlePlayPurchase.update({
          where: { id: existing.id },
          data: {
            status: GooglePlayPurchaseStatus.EXPIRED,
            lastRtdnType: eventType,
            lastRtdnAt: now,
            ...(expiryTime ? { entitlementExpiresAt: expiryTime } : {}),
          },
        });
        await tx.userSubscription.updateMany({
          where: {
            userId: existing.userId,
            googlePlayPurchaseId: existing.id,
            status: SubscriptionStatus.ACTIVE,
          },
          data: {
            status: SubscriptionStatus.EXPIRED,
            ...(expiryTime && expiryTime < now ? { endsAt: expiryTime } : {}),
          },
        });
      });
      await syncUserPremiumState(this.database, existing.userId);
      return;
    }

    // 3 = SUBSCRIPTION_CANCELED: keep prepaid / paid period active until expiryTime!
    if (state === "SUBSCRIPTION_STATE_CANCELED" || notificationType === 3) {
      await this.database.$transaction(async (tx) => {
        await tx.googlePlayPurchase.update({
          where: { id: existing.id },
          data: {
            status: GooglePlayPurchaseStatus.CANCELED,
            lastRtdnType: eventType,
            lastRtdnAt: now,
            ...(expiryTime ? { entitlementExpiresAt: expiryTime } : {}),
          },
        });
        await tx.userSubscription.updateMany({
          where: {
            userId: existing.userId,
            googlePlayPurchaseId: existing.id,
            status: SubscriptionStatus.ACTIVE,
          },
          data: {
            autoRenewing: false,
            cancelledAt: now,
            ...(expiryTime ? { endsAt: expiryTime } : {}),
          },
        });
      });
      // Do NOT downgrade while expiryTime > now
      if (!expiryTime || expiryTime <= now) {
        await syncUserPremiumState(this.database, existing.userId);
      }
      return;
    }

    // Renewal / recovery / restart / purchase / extension
    if (
      state === "SUBSCRIPTION_STATE_ACTIVE" ||
      state === "SUBSCRIPTION_STATE_IN_GRACE_PERIOD"
    ) {
      await this.verifyAndFulfill(existing.userId, {
        productId: lineItem?.productId || existing.productId,
        basePlanId: lineItem?.offerDetails?.basePlanId || existing.basePlanId || undefined,
        purchaseToken,
        packageName: this.config.GOOGLE_PLAY_PACKAGE_NAME,
        orderId: remote.latestOrderId,
      });
      await this.database.googlePlayPurchase.update({
        where: { id: existing.id },
        data: { lastRtdnType: eventType, lastRtdnAt: now },
      });
    }
  }

  private async verifyOneTimeProduct(
    userId: string,
    input: VerifyGooglePlayInput,
    tokenHash: string,
    catalog: Extract<
      ResolvedCatalogItem,
      {
        kind:
          | "POINT_PACK"
          | "VERIFIED_BADGE"
          | "PREMIUM"
          | "UNLIMITED_INTERESTS_1_DAY";
      }
    >,
  ) {
    const remote: GooglePlayProductPurchase = await this.gateway.getProductPurchase(
      input.packageName,
      catalog.productId,
      input.purchaseToken,
    );

    if (
      remote.obfuscatedExternalAccountId &&
      remote.obfuscatedExternalAccountId !== userId
    ) {
      throw new AppError(
        "GOOGLE_PLAY_ACCOUNT_MISMATCH",
        "Purchase account does not match signed-in user",
        403,
      );
    }

    const orderId = remote.orderId || input.orderId || null;
    if (orderId) {
      const ownerConflict = await this.database.googlePlayPurchase.findUnique({
        where: { orderId },
        select: { userId: true },
      });
      if (ownerConflict && ownerConflict.userId !== userId) {
        throw new AppError(
          "GOOGLE_PLAY_TOKEN_ALREADY_CLAIMED",
          "This Google Play order is already bound to another account",
          409,
        );
      }
    }

    // purchaseState: 0 = Purchased, 1 = Canceled, 2 = Pending
    if (remote.purchaseState === 2) {
      await this.upsertPendingPurchase(userId, input, tokenHash, catalog, {
        orderId,
        purchaseStateRaw: 2,
        acknowledgementState: String(remote.acknowledgementState ?? 0),
        consumptionState: String(remote.consumptionState ?? 0),
        obfuscatedAccountId: remote.obfuscatedExternalAccountId ?? null,
      });
      return {
        verified: false,
        fulfilled: false,
        pending: true,
        status: "PENDING",
        provider: "GOOGLE_PLAY",
        productId: catalog.productId,
        kind: catalog.kind,
        orderId,
        message: "Payment is pending confirmation from Google Play.",
      };
    }

    if (remote.purchaseState === 1) {
      await this.markFailedOrCanceled(userId, input, tokenHash, catalog, {
        orderId,
        status: GooglePlayPurchaseStatus.CANCELED,
        purchaseStateRaw: 1,
      });
      throw new AppError(
        "GOOGLE_PLAY_PURCHASE_CANCELLED",
        "This Google Play purchase was cancelled",
        409,
      );
    }

    if (remote.purchaseState !== 0) {
      throw new AppError(
        "GOOGLE_PLAY_PURCHASE_INVALID",
        "Google Play purchase state is not valid",
        409,
      );
    }

    const { record, alreadyFulfilled } = await this.fulfillPurchaseInTx({
      userId,
      token: input.purchaseToken,
      tokenHash,
      packageName: input.packageName,
      orderId,
      obfuscatedAccountId: remote.obfuscatedExternalAccountId ?? null,
      catalog,
      purchaseStateRaw: 0,
      acknowledgementState: remote.acknowledgementState === 1 ? "ACKNOWLEDGED" : "UNACKNOWLEDGED",
      consumptionState: remote.consumptionState === 1 ? "CONSUMED" : "UNCONSUMED",
      amountMinor: catalog.catalogAmountMinor,
      currency: catalog.catalogCurrency,
      entitlementExpiresAt: this.computeEntitlementExpiry(catalog, null),
      auditMetadata: {
        regionCode: remote.regionCode ?? null,
        purchaseType: remote.purchaseType ?? null,
        purchaseTimeMillis: remote.purchaseTimeMillis ?? null,
      },
    });

    if (catalog.productType === GooglePlayProductType.CONSUMABLE) {
      if (!record.consumedAt) {
        await this.consumeOrConfirm(
          input.packageName,
          catalog.productId,
          input.purchaseToken,
        );
        await this.database.googlePlayPurchase.update({
          where: { id: record.id },
          data: {
            consumedAt: new Date(),
            acknowledgedAt: record.acknowledgedAt ?? new Date(),
            consumptionState: "CONSUMED",
            acknowledgementState: "ACKNOWLEDGED",
          },
        });
      }
    } else if (!record.acknowledgedAt && remote.acknowledgementState !== 1) {
      await this.acknowledgeProductOrConfirm(
        input.packageName,
        catalog.productId,
        input.purchaseToken,
      );
      await this.database.googlePlayPurchase.update({
        where: { id: record.id },
        data: {
          acknowledgedAt: new Date(),
          acknowledgementState: "ACKNOWLEDGED",
        },
      });
    }

    return {
      verified: true,
      fulfilled: true,
      alreadyFulfilled,
      pending: false,
      status: "PURCHASED",
      provider: "GOOGLE_PLAY",
      purchaseId: record.id,
      productId: catalog.productId,
      kind: catalog.kind,
      orderId: record.orderId,
      pointsCredited: record.pointsCredited,
      entitlementExpiresAt: record.entitlementExpiresAt?.toISOString() ?? null,
    };
  }

  private async verifySubscriptionProduct(
    userId: string,
    input: VerifyGooglePlayInput,
    tokenHash: string,
    catalog: Extract<ResolvedCatalogItem, { kind: "PREMIUM" }>,
  ) {
    const remote: GooglePlaySubscriptionPurchaseV2 =
      await this.gateway.getSubscriptionPurchaseV2(
        input.packageName,
        input.purchaseToken,
      );

    const extAccountId = remote.externalAccountIdentifiers?.obfuscatedExternalAccountId;
    if (extAccountId && extAccountId !== userId) {
      throw new AppError(
        "GOOGLE_PLAY_ACCOUNT_MISMATCH",
        "Subscription account does not match signed-in user",
        403,
      );
    }

    let resolvedCatalog = catalog;
    if (!input.basePlanId && !input.billingCycle && !input.planId) {
      const inferredBasePlanId = remote.lineItems
        ?.find((li) => li.productId === resolvedCatalog.productId)
        ?.offerDetails?.basePlanId?.trim();
      if (inferredBasePlanId && inferredBasePlanId !== resolvedCatalog.basePlanId) {
        const reResolved = await this.resolveCatalogItem({
          ...input,
          basePlanId: inferredBasePlanId,
        });
        if (reResolved.kind === "PREMIUM") {
          resolvedCatalog = reResolved;
        }
      }
    }

    const matchedLine: GooglePlaySubscriptionLineItem | undefined =
      remote.lineItems?.find((li) => {
        if (li.productId !== resolvedCatalog.productId) return false;
        if (
          resolvedCatalog.basePlanId &&
          li.offerDetails?.basePlanId &&
          li.offerDetails.basePlanId !== resolvedCatalog.basePlanId
        ) {
          return false;
        }
        return true;
      });

    if (!matchedLine) {
      throw new AppError(
        "GOOGLE_PLAY_PRODUCT_MISMATCH",
        "Google Play subscription does not match the requested plan",
        409,
      );
    }

    const orderId = remote.latestOrderId || input.orderId || null;
    if (orderId) {
      const ownerConflict = await this.database.googlePlayPurchase.findUnique({
        where: { orderId },
        select: { userId: true },
      });
      if (ownerConflict && ownerConflict.userId !== userId) {
        throw new AppError(
          "GOOGLE_PLAY_TOKEN_ALREADY_CLAIMED",
          "This Google Play subscription is already bound to another account",
          409,
        );
      }
    }

    const subState = remote.subscriptionState ?? "SUBSCRIPTION_STATE_UNSPECIFIED";
    if (subState === "SUBSCRIPTION_STATE_PENDING") {
      await this.upsertPendingPurchase(userId, input, tokenHash, resolvedCatalog, {
        orderId,
        purchaseStateRaw: 2,
        acknowledgementState: remote.acknowledgementState ?? "PENDING",
        consumptionState: null,
        obfuscatedAccountId: extAccountId ?? null,
      });
      return {
        verified: false,
        fulfilled: false,
        pending: true,
        status: "PENDING",
        provider: "GOOGLE_PLAY",
        productId: resolvedCatalog.productId,
        kind: resolvedCatalog.kind,
        orderId,
        message: "Subscription payment is pending confirmation from Google Play.",
      };
    }

    const expiryTime = matchedLine.expiryTime ? new Date(matchedLine.expiryTime) : null;
    const isActiveState =
      subState === "SUBSCRIPTION_STATE_ACTIVE" ||
      subState === "SUBSCRIPTION_STATE_IN_GRACE_PERIOD" ||
      (subState === "SUBSCRIPTION_STATE_CANCELED" &&
        expiryTime != null &&
        expiryTime > new Date());

    if (!isActiveState) {
      await this.markFailedOrCanceled(userId, input, tokenHash, resolvedCatalog, {
        orderId,
        status:
          subState === "SUBSCRIPTION_STATE_EXPIRED"
            ? GooglePlayPurchaseStatus.EXPIRED
            : GooglePlayPurchaseStatus.CANCELED,
        purchaseStateRaw: 1,
      });
      throw new AppError(
        "GOOGLE_PLAY_SUBSCRIPTION_INACTIVE",
        `Google Play subscription is not active (${subState})`,
        409,
      );
    }

    const parsedPrice = parseMicrosPrice(matchedLine.autoRenewingPlan?.recurringPrice);
    const amountMinor = parsedPrice?.amountMinor ?? resolvedCatalog.catalogAmountMinor;
    const currency = parsedPrice?.currency ?? resolvedCatalog.catalogCurrency;
    const autoRenewing = Boolean(matchedLine.autoRenewingPlan?.autoRenewEnabled);
    const effectiveExpiry = this.computeEntitlementExpiry(resolvedCatalog, expiryTime);

    const { record, alreadyFulfilled } = await this.fulfillPurchaseInTx({
      userId,
      token: input.purchaseToken,
      tokenHash,
      packageName: input.packageName,
      orderId,
      obfuscatedAccountId: extAccountId ?? null,
      catalog: resolvedCatalog,
      purchaseStateRaw: 0,
      acknowledgementState: remote.acknowledgementState ?? "UNACKNOWLEDGED",
      consumptionState: null,
      amountMinor,
      currency,
      entitlementExpiresAt: effectiveExpiry,
      autoRenewing,
      isCanceledState: subState === "SUBSCRIPTION_STATE_CANCELED",
      auditMetadata: {
        regionCode: remote.regionCode ?? null,
        subscriptionState: subState,
        testPurchase: Boolean(remote.testPurchase),
        isPrepaid: Boolean(matchedLine.prepaidPlan),
        basePlanId: matchedLine.offerDetails?.basePlanId ?? resolvedCatalog.basePlanId,
      },
    });

    if (
      !record.acknowledgedAt &&
      remote.acknowledgementState !== "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED"
    ) {
      await this.acknowledgeSubscriptionOrConfirm(
        input.packageName,
        resolvedCatalog.productId,
        input.purchaseToken,
      );
      await this.database.googlePlayPurchase.update({
        where: { id: record.id },
        data: {
          acknowledgedAt: new Date(),
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
        },
      });
    }

    return {
      verified: true,
      fulfilled: true,
      alreadyFulfilled,
      pending: false,
      status: "PURCHASED",
      provider: "GOOGLE_PLAY",
      purchaseId: record.id,
      productId: resolvedCatalog.productId,
      kind: resolvedCatalog.kind,
      orderId: record.orderId,
      pointsCredited: record.pointsCredited,
      entitlementExpiresAt: record.entitlementExpiresAt?.toISOString() ?? null,
    };
  }

  private async fulfillPurchaseInTx(params: {
    userId: string;
    token: string;
    tokenHash: string;
    packageName: string;
    orderId: string | null;
    obfuscatedAccountId: string | null;
    catalog: ResolvedCatalogItem;
    purchaseStateRaw: number;
    acknowledgementState: string;
    consumptionState: string | null;
    amountMinor: number;
    currency: string;
    entitlementExpiresAt: Date | null;
    autoRenewing?: boolean;
    isCanceledState?: boolean;
    auditMetadata: Prisma.InputJsonValue;
  }) {
    const now = new Date();
    let syncPremium = false;

    const result = await this.database.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM google_play_purchases WHERE "purchaseTokenHash" = ${params.tokenHash} FOR UPDATE
      `;
      let purchase = await tx.googlePlayPurchase.findUnique({
        where: { purchaseTokenHash: params.tokenHash },
      });

      if (purchase && purchase.userId !== params.userId) {
        throw new AppError(
          "GOOGLE_PLAY_TOKEN_ALREADY_CLAIMED",
          "This purchase token belongs to another user",
          409,
        );
      }

      if (
        purchase &&
        (purchase.status === GooglePlayPurchaseStatus.VOIDED ||
          purchase.status === GooglePlayPurchaseStatus.REVOKED)
      ) {
        throw new AppError(
          "GOOGLE_PLAY_PURCHASE_REVOKED",
          "This Google Play purchase was refunded or revoked",
          409,
        );
      }

      const wasFulfilledSameExpiry =
        Boolean(purchase?.fulfilledAt) &&
        (params.catalog.kind !== "PREMIUM" ||
          params.catalog.productType === GooglePlayProductType.NON_CONSUMABLE ||
          !params.entitlementExpiresAt ||
          (purchase?.entitlementExpiresAt != null &&
            purchase.entitlementExpiresAt.getTime() >=
              params.entitlementExpiresAt.getTime()));

      if (purchase && wasFulfilledSameExpiry) {
        return { record: purchase, alreadyFulfilled: true };
      }

      if (!purchase) {
        purchase = await tx.googlePlayPurchase.create({
          data: {
            userId: params.userId,
            provider: PaymentGateway.GOOGLE_PLAY,
            kind: PaypalCheckoutKind[params.catalog.kind],
            productId: params.catalog.productId,
            basePlanId: params.catalog.basePlanId,
            productType: params.catalog.productType,
            packageName: params.packageName,
            purchaseToken: params.token,
            purchaseTokenHash: params.tokenHash,
            orderId: params.orderId,
            obfuscatedAccountId: params.obfuscatedAccountId,
            status: GooglePlayPurchaseStatus.PURCHASED,
            verificationStatus: "VERIFIED",
            purchaseStateRaw: params.purchaseStateRaw,
            acknowledgementState: params.acknowledgementState,
            consumptionState: params.consumptionState,
            amountMinor: params.amountMinor,
            currency: params.currency,
            packId: params.catalog.kind === "POINT_PACK" ? params.catalog.packId : null,
            planId: params.catalog.kind === "PREMIUM" ? params.catalog.planId : null,
            planPriceId:
              params.catalog.kind === "PREMIUM" ? params.catalog.planPriceId : null,
            billingCycle:
              params.catalog.kind === "PREMIUM" ? params.catalog.billingCycle : null,
            entitlementExpiresAt: params.entitlementExpiresAt,
            verifiedAt: now,
            auditMetadata: params.auditMetadata,
          },
        });
      }

      let pointsCredited: number | null = purchase.pointsCredited;
      let resolvedEntitlementExpiresAt = params.entitlementExpiresAt;

      if (params.catalog.kind === "POINT_PACK" && !purchase.fulfilledAt) {
        try {
          await creditWallet(tx, {
            userId: params.userId,
            amount: params.catalog.points,
            type: WalletTransactionType.POINT_PURCHASE,
            idempotencyKey: `gplay:${params.tokenHash}`,
            referenceType: "google_play_purchase",
            referenceId: purchase.id,
            description:
              params.catalog.label?.trim() || `${params.catalog.points} Milox Points`,
          });
        } catch (error) {
          const duplicate =
            error instanceof Error &&
            "code" in error &&
            (error as { code?: string }).code === "P2002";
          if (!duplicate) throw error;
        }
        pointsCredited = params.catalog.points;
      } else if (params.catalog.kind === "PREMIUM") {
        syncPremium = true;
        const endsAt =
          params.entitlementExpiresAt ??
          new Date(now.getTime() + params.catalog.durationDays * 86_400_000);

        const existingSub = await tx.userSubscription.findFirst({
          where: {
            userId: params.userId,
            googlePlayPurchaseId: purchase.id,
          },
          orderBy: { createdAt: "desc" },
        });

        if (existingSub) {
          await tx.userSubscription.update({
            where: { id: existingSub.id },
            data: {
              status: SubscriptionStatus.ACTIVE,
              endsAt,
              autoRenewing: params.autoRenewing ?? false,
              externalOrderId: params.orderId,
              cancelledAt: params.isCanceledState ? now : null,
            },
          });
        } else {
          await tx.userSubscription.updateMany({
            where: { userId: params.userId, status: SubscriptionStatus.ACTIVE },
            data: { status: SubscriptionStatus.CANCELLED, cancelledAt: now },
          });
          await tx.userSubscription.create({
            data: {
              userId: params.userId,
              planId: params.catalog.planId,
              planPriceId: params.catalog.planPriceId,
              billingCycle: params.catalog.billingCycle,
              status: SubscriptionStatus.ACTIVE,
              paymentProvider: PaymentGateway.GOOGLE_PLAY,
              googlePlayPurchaseId: purchase.id,
              externalOrderId: params.orderId,
              autoRenewing: params.autoRenewing ?? false,
              startsAt: now,
              endsAt,
              cancelledAt: params.isCanceledState ? now : null,
            },
          });
        }

        if (!purchase.fulfilledAt && params.catalog.includedPoints > 0) {
          try {
            await creditWallet(tx, {
              userId: params.userId,
              amount: params.catalog.includedPoints,
              type: WalletTransactionType.SUBSCRIPTION_POINTS,
              idempotencyKey: `sub-points:gplay:${purchase.id}`,
              referenceType: "subscription_purchase",
              referenceId: purchase.id,
              description: `${params.catalog.planName} (+${params.catalog.includedPoints} Milox Points)`,
            });
          } catch (error) {
            const duplicate =
              error instanceof Error &&
              "code" in error &&
              (error as { code?: string }).code === "P2002";
            if (!duplicate) throw error;
          }
          pointsCredited = params.catalog.includedPoints;
        }

        if (params.catalog.grantVerifiedBadge) {
          await tx.user.update({
            where: { id: params.userId },
            data: {
              isVerifiedBadge: true,
              verifiedBadgeExpiresAt: endsAt,
            },
          });
        }
      } else if (params.catalog.kind === "VERIFIED_BADGE" && !purchase.fulfilledAt) {
        await this.verifiedBadge.completeGooglePlayPurchase(
          {
            userId: params.userId,
            amountCents: params.amountMinor,
            currency: params.currency,
            durationDays: params.catalog.durationDays,
            tokenHash: params.tokenHash,
            orderId: params.orderId,
          },
          tx,
        );
      } else if (
        params.catalog.kind === "UNLIMITED_INTERESTS_1_DAY" &&
        !purchase.fulfilledAt
      ) {
        const granted = await grantUnlimitedInterests1DayTx(tx, {
          userId: params.userId,
          paymentProvider: PaymentGateway.GOOGLE_PLAY,
          paymentReference: params.orderId || params.tokenHash,
          amountMinor: params.amountMinor,
          currency: params.currency,
          googlePlayPurchaseId: purchase.id,
          now,
        });
        resolvedEntitlementExpiresAt = granted.entitlement.expiresAt;
        pointsCredited = 0;
      }

      const updated = await tx.googlePlayPurchase.update({
        where: { id: purchase.id },
        data: {
          orderId: params.orderId ?? purchase.orderId,
          status: GooglePlayPurchaseStatus.PURCHASED,
          verificationStatus: "VERIFIED",
          purchaseStateRaw: params.purchaseStateRaw,
          acknowledgementState: params.acknowledgementState,
          consumptionState: params.consumptionState,
          amountMinor: params.amountMinor,
          currency: params.currency,
          pointsCredited,
          entitlementExpiresAt: resolvedEntitlementExpiresAt,
          verifiedAt: purchase.verifiedAt ?? now,
          fulfilledAt: purchase.fulfilledAt ?? now,
          auditMetadata: params.auditMetadata,
        },
      });

      return { record: updated, alreadyFulfilled: false };
    });

    if (syncPremium) {
      await syncUserPremiumState(this.database, params.userId);
    }
    return result;
  }

  private async upsertPendingPurchase(
    userId: string,
    input: VerifyGooglePlayInput,
    tokenHash: string,
    catalog: ResolvedCatalogItem,
    meta: {
      orderId: string | null;
      purchaseStateRaw: number;
      acknowledgementState: string;
      consumptionState: string | null;
      obfuscatedAccountId: string | null;
    },
  ) {
    await this.database.googlePlayPurchase.upsert({
      where: { purchaseTokenHash: tokenHash },
      create: {
        userId,
        provider: PaymentGateway.GOOGLE_PLAY,
        kind: PaypalCheckoutKind[catalog.kind],
        productId: catalog.productId,
        basePlanId: catalog.basePlanId,
        productType: catalog.productType,
        packageName: input.packageName,
        purchaseToken: input.purchaseToken,
        purchaseTokenHash: tokenHash,
        orderId: meta.orderId,
        obfuscatedAccountId: meta.obfuscatedAccountId,
        status: GooglePlayPurchaseStatus.PENDING,
        verificationStatus: "PENDING",
        purchaseStateRaw: meta.purchaseStateRaw,
        acknowledgementState: meta.acknowledgementState,
        consumptionState: meta.consumptionState,
        amountMinor: catalog.catalogAmountMinor,
        currency: catalog.catalogCurrency,
        packId: catalog.kind === "POINT_PACK" ? catalog.packId : null,
        planId: catalog.kind === "PREMIUM" ? catalog.planId : null,
        planPriceId: catalog.kind === "PREMIUM" ? catalog.planPriceId : null,
        billingCycle: catalog.kind === "PREMIUM" ? catalog.billingCycle : null,
      },
      update: {
        orderId: meta.orderId,
        status: GooglePlayPurchaseStatus.PENDING,
        verificationStatus: "PENDING",
        purchaseStateRaw: meta.purchaseStateRaw,
      },
    });
  }

  private async markFailedOrCanceled(
    userId: string,
    input: VerifyGooglePlayInput,
    tokenHash: string,
    catalog: ResolvedCatalogItem,
    meta: {
      orderId: string | null;
      status: GooglePlayPurchaseStatus;
      purchaseStateRaw: number;
    },
  ) {
    await this.database.googlePlayPurchase.upsert({
      where: { purchaseTokenHash: tokenHash },
      create: {
        userId,
        provider: PaymentGateway.GOOGLE_PLAY,
        kind: PaypalCheckoutKind[catalog.kind],
        productId: catalog.productId,
        basePlanId: catalog.basePlanId,
        productType: catalog.productType,
        packageName: input.packageName,
        purchaseToken: input.purchaseToken,
        purchaseTokenHash: tokenHash,
        orderId: meta.orderId,
        status: meta.status,
        verificationStatus: "REJECTED",
        purchaseStateRaw: meta.purchaseStateRaw,
        amountMinor: catalog.catalogAmountMinor,
        currency: catalog.catalogCurrency,
        packId: catalog.kind === "POINT_PACK" ? catalog.packId : null,
        planId: catalog.kind === "PREMIUM" ? catalog.planId : null,
        planPriceId: catalog.kind === "PREMIUM" ? catalog.planPriceId : null,
        billingCycle: catalog.kind === "PREMIUM" ? catalog.billingCycle : null,
      },
      update: {
        orderId: meta.orderId,
        status: meta.status,
        verificationStatus: "REJECTED",
        purchaseStateRaw: meta.purchaseStateRaw,
      },
    });
  }

  private computeEntitlementExpiry(
    catalog: ResolvedCatalogItem,
    remoteExpiry: Date | null,
  ): Date | null {
    if (catalog.kind === "POINT_PACK") return null;
    if (catalog.kind === "UNLIMITED_INTERESTS_1_DAY") {
      return new Date(Date.now() + UNLIMITED_INTERESTS_1_DAY_DURATION_MS);
    }
    if (remoteExpiry) return remoteExpiry;
    if (catalog.durationDays <= 0) return null;
    return new Date(Date.now() + catalog.durationDays * 86_400_000);
  }

  private async resolveCatalogItem(
    input: VerifyGooglePlayInput,
  ): Promise<ResolvedCatalogItem> {
    if (input.productId === UNLIMITED_INTERESTS_1_DAY_PRODUCT_ID) {
      if (input.kind && input.kind !== "UNLIMITED_INTERESTS_1_DAY") {
        throw new AppError("VALIDATION_ERROR", "Product kind mismatch", 400);
      }
      return {
        kind: "UNLIMITED_INTERESTS_1_DAY",
        productId: UNLIMITED_INTERESTS_1_DAY_PRODUCT_ID,
        basePlanId: null,
        productType: GooglePlayProductType.CONSUMABLE,
        catalogAmountMinor: UNLIMITED_INTERESTS_1_DAY_PRICE_INR_MINOR,
        catalogCurrency: UNLIMITED_INTERESTS_1_DAY_CURRENCY,
      };
    }

    // 1. Check Verified Badge Product
    const badge = await this.verifiedBadge.getOrCreateProduct();
    if (
      badge.googlePlayProductId &&
      badge.googlePlayProductId === input.productId
    ) {
      if (!badge.isActive) {
        throw new AppError(
          "VERIFIED_BADGE_UNAVAILABLE",
          "Verified badge is not active",
          409,
        );
      }
      if (input.kind && input.kind !== "VERIFIED_BADGE") {
        throw new AppError("VALIDATION_ERROR", "Product kind mismatch", 400);
      }
      return {
        kind: "VERIFIED_BADGE",
        productId: badge.googlePlayProductId,
        basePlanId: null,
        productType:
          badge.googlePlayProductType ??
          (badge.durationDays > 0
            ? GooglePlayProductType.CONSUMABLE
            : GooglePlayProductType.NON_CONSUMABLE),
        durationDays: badge.durationDays,
        catalogAmountMinor: badge.priceCents,
        catalogCurrency: badge.currency,
      };
    }

    // 2. Check Premium Plan Prices
    const planPrices = await this.database.premiumPlanPrice.findMany({
      where: {
        isActive: true,
        googlePlayProductId: input.productId,
        plan: { isActive: true },
        ...(input.planId ? { planId: input.planId } : {}),
        ...(input.billingCycle ? { billingCycle: input.billingCycle } : {}),
      },
      include: {
        plan: {
          select: {
            id: true,
            name: true,
            currency: true,
            includedPoints: true,
            grantVerifiedBadge: true,
            unlimitedMessaging: true,
          },
        },
      },
    });
    if (planPrices.length > 0) {
      if (input.kind && input.kind !== "PREMIUM") {
        throw new AppError("VALIDATION_ERROR", "Product kind mismatch", 400);
      }
      const matched =
        (input.basePlanId
          ? planPrices.find((p) => p.googlePlayBasePlanId === input.basePlanId)
          : undefined) ??
        (planPrices.length === 1 ? planPrices[0] : undefined) ??
        planPrices[0];
      if (!matched) {
        throw new AppError("NOT_FOUND", "Premium plan SKU not matched", 404);
      }
      return {
        kind: "PREMIUM",
        productId: input.productId,
        basePlanId: matched.googlePlayBasePlanId ?? null,
        productType:
          matched.googlePlayProductType ??
          (matched.billingCycle === PremiumBillingCycle.ONE_TIME
            ? GooglePlayProductType.NON_CONSUMABLE
            : GooglePlayProductType.SUBSCRIPTION_PREPAID),
        planId: matched.planId,
        planPriceId: matched.id,
        planName: matched.plan.name ?? input.productId,
        includedPoints: matched.plan.includedPoints ?? 0,
        billingCycle: matched.billingCycle,
        durationDays: matched.durationDays,
        grantVerifiedBadge: matched.plan.grantVerifiedBadge,
        catalogAmountMinor: matched.priceCents,
        catalogCurrency: matched.plan.currency,
      };
    }

    // 3. Check Point Purchase Rates (policy-gated by googlePlayEligible)
    const pack = await this.database.pointPurchaseRate.findFirst({
      where: {
        isActive: true,
        googlePlayProductId: input.productId,
        ...(input.packId ? { id: input.packId } : {}),
      },
    });
    if (pack) {
      if (!pack.googlePlayEligible) {
        throw new AppError(
          "GOOGLE_PLAY_PRODUCT_INELIGIBLE",
          "Milox Points packages are excluded from Google Play Billing pending transfer-policy isolation.",
          403,
        );
      }
      if (input.kind && input.kind !== "POINT_PACK") {
        throw new AppError("VALIDATION_ERROR", "Product kind mismatch", 400);
      }
      return {
        kind: "POINT_PACK",
        productId: input.productId,
        basePlanId: null,
        productType: GooglePlayProductType.CONSUMABLE,
        packId: pack.id,
        points: pack.points,
        label: pack.label,
        catalogAmountMinor: pack.amountMinor,
        catalogCurrency: pack.currency,
      };
    }

    throw new AppError(
      "GOOGLE_PLAY_UNKNOWN_PRODUCT",
      `Unknown or inactive Google Play product: ${input.productId}`,
      400,
    );
  }

  private async recordRtdnEvent(input: {
    messageId: string;
    eventType: string;
    packageName: string;
    productId?: string | null;
    purchaseTokenHash?: string | null;
    orderId?: string | null;
    status: string;
    errorMessage?: string | null;
    rawSummary?: Prisma.InputJsonValue;
  }) {
    await this.database.googlePlayRtdnEvent
      .create({
        data: {
          messageId: input.messageId,
          eventType: input.eventType,
          packageName: input.packageName,
          productId: input.productId ?? null,
          purchaseTokenHash: input.purchaseTokenHash ?? null,
          orderId: input.orderId ?? null,
          status: input.status,
          errorMessage: input.errorMessage ?? null,
          ...(input.rawSummary !== undefined ? { rawSummary: input.rawSummary } : {}),
        },
      })
      .catch(() => undefined);
  }
}
