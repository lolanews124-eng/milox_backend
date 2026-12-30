import {
  PaymentGateway,
  PaypalCheckoutKind,
  PaypalCheckoutStatus,
  PremiumBillingCycle,
  SubscriptionStatus,
  VerifiedBadgeOrderStatus,
  VerifiedBadgePaymentMethod,
  WalletTransactionType,
  type PrismaClient,
} from "@prisma/client";
import { randomUUID } from "node:crypto";

import type { AppConfig } from "../../../config/env.js";
import { AppError } from "../../../shared/errors/app-error.js";
import { syncUserPremiumState } from "../../premium/application/entitlements.js";
import type { VerifiedBadgeService } from "../../premium/application/verified-badge-service.js";
import {
  findActiveUnlimitedInterest,
  grantUnlimitedInterests1DayTx,
  revokeUnlimitedInterestsTx,
  UNLIMITED_INTERESTS_1_DAY_CURRENCY,
  UNLIMITED_INTERESTS_1_DAY_PRICE_INR_MINOR,
  UNLIMITED_INTERESTS_1_DAY_TITLE,
} from "./unlimited-interests.js";
import { creditWallet } from "../../rewards/infrastructure/prisma-rewards-repository.js";
import {
  paypalPaymentMatchesCheckout,
} from "./paypal-capture.js";
import {
  convertAmountMinor,
  normalizeMoneyCurrency,
  resolvePlanCycleMoney,
  type MoneyCurrency,
} from "./payment-money.js";
import { PaypalClient } from "../infrastructure/paypal-client.js";

export const createPaypalOrderSchemaKind = [
  "POINT_PACK",
  "PREMIUM",
  "VERIFIED_BADGE",
  "UNLIMITED_INTERESTS_1_DAY",
] as const;

export class PaypalService {
  constructor(
    private readonly database: PrismaClient,
    private readonly config: AppConfig,
    private readonly paypal: PaypalClient,
    private readonly verifiedBadge: VerifiedBadgeService,
  ) {}

  async createCheckout(
    userId: string,
    input:
      | { kind: "POINT_PACK"; packId: string }
      | { kind: "PREMIUM"; planId: string; billingCycle: PremiumBillingCycle }
      | { kind: "VERIFIED_BADGE" }
      | { kind: "UNLIMITED_INTERESTS_1_DAY" },
    options?: {
      country?: string | null;
      chargeCurrency?: "INR" | "USD";
      usdInrRate?: number;
      paypalFunding?: "PAYPAL" | "CARD";
    },
  ) {
    await this.paypal.requireConfigured();
    const prepared = await this.prepare(userId, input, {
      chargeCurrency: options?.chargeCurrency,
      usdInrRate: options?.usdInrRate,
    });
    const checkoutId = randomUUID();
    const returnUrl = `${this.config.PUBLIC_WEB_ORIGIN.replace(/\/+$/, "")}/checkout/paypal`;
    const created = await this.paypal.createOrder({
      amountMinor: prepared.amountMinor,
      currency: prepared.currency,
      description: prepared.description,
      customId: checkoutId,
      returnUrl: `${returnUrl}?kind=${prepared.kind.toLowerCase()}`,
      cancelUrl: `${returnUrl}?cancelled=1&kind=${prepared.kind.toLowerCase()}`,
      landingPage:
        options?.paypalFunding === "CARD"
          ? "BILLING"
          : options?.paypalFunding === "PAYPAL"
            ? "LOGIN"
            : "NO_PREFERENCE",
    });

    await this.database.paypalCheckout.create({
      data: {
        id: checkoutId,
        userId,
        kind: prepared.kind,
        status: PaypalCheckoutStatus.CREATED,
        gateway: PaymentGateway.PAYPAL,
        paypalOrderId: created.id,
        amountMinor: prepared.amountMinor,
        currency: prepared.currency,
        description: prepared.description,
        country: options?.country ?? null,
        packId: prepared.packId,
        planId: prepared.planId,
        planPriceId: prepared.planPriceId,
        billingCycle: prepared.billingCycle,
      },
    });

    return {
      checkoutId,
      gateway: "PAYPAL" as const,
      paypalOrderId: created.id,
      providerOrderId: created.id,
      approvalUrl: created.approvalUrl,
      kind: prepared.kind,
      currency: prepared.currency,
      amountMinor: prepared.amountMinor,
      amount: prepared.amountMinor,
      description: prepared.description,
      name: "Milox",
    };
  }

  async isConfigured(): Promise<boolean> {
    return this.paypal.isConfigured();
  }

  async captureByPaypalOrderId(paypalOrderId: string) {
    const checkout = await this.database.paypalCheckout.findUnique({
      where: { paypalOrderId },
    });
    if (!checkout) {
      throw new AppError("NOT_FOUND", "PayPal checkout not found", 404);
    }
    if (checkout.status === PaypalCheckoutStatus.COMPLETED) {
      return this.present(checkout);
    }

    try {
      const paid = await this.paypal.capturePaidOrder(paypalOrderId);
      if (!paid.paid || !paid.captureId) {
        await this.database.paypalCheckout.update({
          where: { id: checkout.id },
          data: {
            status: PaypalCheckoutStatus.FAILED,
            failureReason: "PayPal payment not completed",
          },
        });
        throw new AppError(
          "PAYPAL_NOT_COMPLETED",
          "PayPal payment is not completed yet",
          409,
        );
      }
      if (!paypalPaymentMatchesCheckout(paid, checkout)) {
        await this.database.paypalCheckout.update({
          where: { id: checkout.id },
          data: {
            status: PaypalCheckoutStatus.FAILED,
            failureReason: "Amount/currency mismatch",
          },
        });
        throw new AppError(
          "PAYPAL_AMOUNT_MISMATCH",
          "PayPal payment does not match this order",
          409,
        );
      }
      const updated = await this.fulfill(checkout.id, paid.captureId);
      return this.present(updated);
    } catch (error) {
      if (error instanceof AppError) throw error;
      await this.database.paypalCheckout.update({
        where: { id: checkout.id },
        data: {
          status: PaypalCheckoutStatus.FAILED,
          failureReason: error instanceof Error ? error.message.slice(0, 480) : "Capture failed",
        },
      });
      throw error;
    }
  }

  /** Shared product prep for Razorpay (and other gateways). */
  prepareCheckout(
    userId: string,
    input:
      | { kind: "POINT_PACK"; packId: string }
      | { kind: "PREMIUM"; planId: string; billingCycle: PremiumBillingCycle }
      | { kind: "VERIFIED_BADGE" }
      | { kind: "UNLIMITED_INTERESTS_1_DAY" },
    money?: {
      chargeCurrency?: "INR" | "USD" | undefined;
      usdInrRate?: number | undefined;
    },
  ) {
    return this.prepare(userId, input, money);
  }

  /** Shared fulfill path for Razorpay (and other gateways). */
  async fulfillExternalCapture(checkoutId: string, captureId: string) {
    const updated = await this.fulfill(checkoutId, captureId);
    return this.present(updated);
  }

  async handleWebhook(rawBody: string, headers: {
    authAlgo: string;
    certUrl: string;
    transmissionId: string;
    transmissionSig: string;
    transmissionTime: string;
  }): Promise<{ ok: boolean }> {
    const verified = await this.paypal.verifyWebhook(headers, rawBody);
    if (!verified) {
      throw new AppError("PAYPAL_WEBHOOK_INVALID", "Invalid PayPal webhook", 400);
    }
    const event = JSON.parse(rawBody) as {
      event_type?: string;
      resource?: {
        id?: string;
        supplementary_data?: { related_ids?: { order_id?: string } };
      };
    };
    const orderId =
      event.event_type === "PAYMENT.CAPTURE.COMPLETED" ||
      event.event_type === "PAYMENT.CAPTURE.REFUNDED" ||
      event.event_type === "PAYMENT.CAPTURE.REVERSED"
        ? event.resource?.supplementary_data?.related_ids?.order_id
        : event.resource?.id;
    if (
      orderId &&
      (event.event_type === "CHECKOUT.ORDER.APPROVED" ||
        event.event_type === "PAYMENT.CAPTURE.COMPLETED")
    ) {
      await this.captureByPaypalOrderId(orderId).catch((error) => {
        if (error instanceof AppError && error.code === "NOT_FOUND") return;
        if (error instanceof AppError && error.code === "PAYPAL_NOT_COMPLETED") return;
        throw error;
      });
    } else if (
      event.event_type === "PAYMENT.CAPTURE.REFUNDED" ||
      event.event_type === "PAYMENT.CAPTURE.REVERSED"
    ) {
      if (orderId) {
        await this.revokeCheckoutByOrderId(orderId, `PayPal ${event.event_type}`);
      } else if (event.resource?.id) {
        await this.revokeCheckoutByCaptureId(
          event.resource.id,
          `PayPal ${event.event_type}`,
        );
      }
    }
    return { ok: true };
  }

  async revokeCheckoutByOrderId(orderId: string, reason: string): Promise<void> {
    const checkout = await this.database.paypalCheckout.findUnique({
      where: { paypalOrderId: orderId },
      select: { id: true, kind: true },
    });
    if (!checkout) return;
    await this.database.$transaction(async (tx) => {
      if (checkout.kind === PaypalCheckoutKind.UNLIMITED_INTERESTS_1_DAY) {
        await revokeUnlimitedInterestsTx(tx, {
          checkoutId: checkout.id,
          reason,
        });
      }
    });
  }

  async revokeCheckoutByCaptureId(captureId: string, reason: string): Promise<void> {
    const checkout = await this.database.paypalCheckout.findUnique({
      where: { paypalCaptureId: captureId },
      select: { id: true, kind: true },
    });
    if (!checkout) return;
    await this.database.$transaction(async (tx) => {
      if (checkout.kind === PaypalCheckoutKind.UNLIMITED_INTERESTS_1_DAY) {
        await revokeUnlimitedInterestsTx(tx, {
          checkoutId: checkout.id,
          reason,
        });
      }
    });
  }

  private async prepare(
    userId: string,
    input:
      | { kind: "POINT_PACK"; packId: string }
      | { kind: "PREMIUM"; planId: string; billingCycle: PremiumBillingCycle }
      | { kind: "VERIFIED_BADGE" }
      | { kind: "UNLIMITED_INTERESTS_1_DAY" },
    money?: {
      chargeCurrency?: MoneyCurrency | undefined;
      usdInrRate?: number | undefined;
    },
  ) {
    const chargeAs = money?.chargeCurrency
      ? normalizeMoneyCurrency(money.chargeCurrency)
      : null;
    const rate = money?.usdInrRate;

    const toCharge = (amountMinor: number, baseCurrency: string) => {
      if (!chargeAs || rate == null) {
        return {
          amountMinor,
          currency: normalizeMoneyCurrency(baseCurrency),
        };
      }
      return {
        amountMinor: convertAmountMinor(
          amountMinor,
          baseCurrency,
          chargeAs,
          rate,
        ),
        currency: chargeAs,
      };
    };

    if (input.kind === "POINT_PACK") {
      const pack = await this.database.pointPurchaseRate.findFirst({
        where: { id: input.packId, isActive: true },
      });
      if (!pack || pack.amountMinor <= 0) {
        throw new AppError("NOT_FOUND", "Point pack not found", 404);
      }
      const charged = toCharge(pack.amountMinor, pack.currency);
      return {
        kind: PaypalCheckoutKind.POINT_PACK,
        amountMinor: charged.amountMinor,
        currency: charged.currency,
        description: pack.label?.trim() || `${pack.points} Milox Points`,
        packId: pack.id,
        planId: null as string | null,
        planPriceId: null as string | null,
        billingCycle: null as PremiumBillingCycle | null,
      };
    }

    if (input.kind === "PREMIUM") {
      const plan = await this.database.premiumPlan.findFirst({
        where: { id: input.planId, isActive: true },
        include: {
          prices: {
            where: { billingCycle: input.billingCycle, isActive: true },
            take: 1,
          },
        },
      });
      const price = plan?.prices[0];
      if (!plan || !price || price.priceCents <= 0) {
        throw new AppError("NOT_FOUND", "Premium plan not available", 404);
      }
      const charged = resolvePlanCycleMoney({
        planCode: plan.code,
        billingCycle: input.billingCycle,
        amountMinor: price.priceCents,
        baseCurrency: plan.currency,
        chargeCurrency: chargeAs,
        usdInrRate: rate ?? 85,
      });
      return {
        kind: PaypalCheckoutKind.PREMIUM,
        amountMinor: charged.amountMinor,
        currency: charged.currency,
        description: `${plan.name} (${input.billingCycle.toLowerCase()})`,
        packId: null,
        planId: plan.id,
        planPriceId: price.id,
        billingCycle: input.billingCycle,
      };
    }

    if (input.kind === "UNLIMITED_INTERESTS_1_DAY") {
      const existingActive = await findActiveUnlimitedInterest(
        this.database,
        userId,
      );
      if (existingActive) {
        throw new AppError(
          "UNLIMITED_INTERESTS_ALREADY_ACTIVE",
          "You already have an active 1-Day Unlimited Interests pass.",
          409,
        );
      }
      await this.database.paypalCheckout.updateMany({
        where: {
          userId,
          kind: PaypalCheckoutKind.UNLIMITED_INTERESTS_1_DAY,
          status: PaypalCheckoutStatus.CREATED,
        },
        data: {
          status: PaypalCheckoutStatus.CANCELLED,
          failureReason: "Replaced by a new 1-Day Unlimited Interests checkout",
        },
      });
      const charged = toCharge(
        UNLIMITED_INTERESTS_1_DAY_PRICE_INR_MINOR,
        UNLIMITED_INTERESTS_1_DAY_CURRENCY,
      );
      return {
        kind: PaypalCheckoutKind.UNLIMITED_INTERESTS_1_DAY,
        amountMinor: charged.amountMinor,
        currency: charged.currency,
        description: UNLIMITED_INTERESTS_1_DAY_TITLE,
        packId: null,
        planId: null,
        planPriceId: null,
        billingCycle: null,
      };
    }

    const product = await this.verifiedBadge.getOrCreateProduct();
    if (!product.isActive || product.priceCents <= 0) {
      throw new AppError(
        "VERIFIED_BADGE_UNAVAILABLE",
        "Verified badge checkout is not available",
        409,
      );
    }
    const pending = await this.database.verifiedBadgeOrder.findFirst({
      where: { userId, status: VerifiedBadgeOrderStatus.PENDING },
      select: { id: true },
    });
    if (pending) {
      throw new AppError(
        "VERIFIED_BADGE_PENDING",
        "You already have a pending verified badge request",
        409,
      );
    }
    await this.verifiedBadge.assertNotLifetimeVerified(userId);
    await this.database.paypalCheckout.updateMany({
      where: {
        userId,
        kind: PaypalCheckoutKind.VERIFIED_BADGE,
        status: PaypalCheckoutStatus.CREATED,
      },
      data: {
        status: PaypalCheckoutStatus.CANCELLED,
        failureReason: "Replaced by a new verified badge checkout",
      },
    });
    const charged = toCharge(product.priceCents, product.currency);
    return {
      kind: PaypalCheckoutKind.VERIFIED_BADGE,
      amountMinor: charged.amountMinor,
      currency: charged.currency,
      description: product.title,
      packId: null,
      planId: null,
      planPriceId: null,
      billingCycle: null,
    };
  }

  private async fulfill(checkoutId: string, captureId: string) {
    const updated = await this.database.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM paypal_checkouts WHERE id = ${checkoutId}::uuid FOR UPDATE
      `;
      const checkout = await tx.paypalCheckout.findUnique({
        where: { id: checkoutId },
      });
      if (!checkout) {
        throw new AppError("NOT_FOUND", "PayPal checkout not found", 404);
      }
      if (checkout.status === PaypalCheckoutStatus.COMPLETED) {
        return checkout;
      }

      let pointsCredited: number | null = checkout.pointsCredited ?? null;

      if (checkout.kind === PaypalCheckoutKind.POINT_PACK && checkout.packId) {
        const pack = await tx.pointPurchaseRate.findUnique({
          where: { id: checkout.packId },
        });
        if (!pack) {
          throw new AppError("NOT_FOUND", "Point pack not found", 404);
        }
        try {
          await creditWallet(tx, {
            userId: checkout.userId,
            amount: pack.points,
            type: WalletTransactionType.POINT_PURCHASE,
            idempotencyKey: `checkout:${checkout.id}`,
            referenceType: "payment_checkout",
            referenceId: checkout.id,
            description: pack.label ?? `${pack.points} Milox Points`,
          });
        } catch (error) {
          const duplicate =
            error instanceof Error &&
            "code" in error &&
            (error as { code?: string }).code === "P2002";
          if (!duplicate) throw error;
        }
        pointsCredited = pack.points;
      } else if (
        checkout.kind === PaypalCheckoutKind.PREMIUM &&
        checkout.planId &&
        checkout.planPriceId &&
        checkout.billingCycle
      ) {
        const plan = await tx.premiumPlan.findUnique({
          where: { id: checkout.planId },
          include: {
            prices: { where: { id: checkout.planPriceId }, take: 1 },
          },
        });
        const planPrice = plan?.prices[0];
        if (!plan || !planPrice) {
          throw new AppError("NOT_FOUND", "Premium plan not found", 404);
        }
        const now = new Date();
        const endsAt = new Date(now);
        endsAt.setUTCDate(endsAt.getUTCDate() + planPrice.durationDays);
        await tx.userSubscription.updateMany({
          where: { userId: checkout.userId, status: SubscriptionStatus.ACTIVE },
          data: { status: SubscriptionStatus.CANCELLED, cancelledAt: now },
        });
        await tx.userSubscription.create({
          data: {
            userId: checkout.userId,
            planId: plan.id,
            planPriceId: planPrice.id,
            billingCycle: checkout.billingCycle ?? PremiumBillingCycle.MONTHLY,
            status: SubscriptionStatus.ACTIVE,
            startsAt: now,
            endsAt,
          },
        });
        if (plan.includedPoints > 0) {
          try {
            await creditWallet(tx, {
              userId: checkout.userId,
              amount: plan.includedPoints,
              type: WalletTransactionType.SUBSCRIPTION_POINTS,
              idempotencyKey: `sub-points:checkout:${checkout.id}`,
              referenceType: "subscription_checkout",
              referenceId: checkout.id,
              description: `${plan.name} (+${plan.includedPoints} Milox Points)`,
            });
          } catch (error) {
            const duplicate =
              error instanceof Error &&
              "code" in error &&
              (error as { code?: string }).code === "P2002";
            if (!duplicate) throw error;
          }
          pointsCredited = plan.includedPoints;
        }
        if (plan.grantVerifiedBadge) {
          await tx.user.update({
            where: { id: checkout.userId },
            data: {
              isVerifiedBadge: true,
              verifiedBadgeExpiresAt: plan.durationDays > 0 ? endsAt : null,
            },
          });
        }
      } else if (checkout.kind === PaypalCheckoutKind.VERIFIED_BADGE) {
        const product = await this.verifiedBadge.getOrCreateProduct();
        await this.verifiedBadge.completePaypalPurchase(
          {
            userId: checkout.userId,
            amountCents: checkout.amountMinor,
            currency: checkout.currency,
            durationDays: product.durationDays,
            checkoutId: checkout.id,
            paymentMethod:
              checkout.gateway === PaymentGateway.RAZORPAY
                ? VerifiedBadgePaymentMethod.RAZORPAY
                : VerifiedBadgePaymentMethod.PAYPAL,
          },
          tx,
        );
      } else if (checkout.kind === PaypalCheckoutKind.UNLIMITED_INTERESTS_1_DAY) {
        const granted = await grantUnlimitedInterests1DayTx(tx, {
          userId: checkout.userId,
          paymentProvider: checkout.gateway,
          paymentReference: captureId || checkout.paypalOrderId,
          amountMinor: checkout.amountMinor,
          currency: checkout.currency,
          checkoutId: checkout.id,
        });
        pointsCredited = 0;
        void granted;
      } else {
        throw new AppError("PAYPAL_ERROR", "Checkout is missing product details", 500);
      }

      return tx.paypalCheckout.update({
        where: { id: checkout.id },
        data: {
          status: PaypalCheckoutStatus.COMPLETED,
          paypalCaptureId: captureId,
          pointsCredited,
          fulfilledAt: new Date(),
        },
      });
    });

    if (updated.kind === PaypalCheckoutKind.PREMIUM) {
      await syncUserPremiumState(this.database, updated.userId);
    }
    return updated;
  }

  private present(checkout: {
    id: string;
    kind: PaypalCheckoutKind;
    status: PaypalCheckoutStatus;
    paypalOrderId: string;
  }) {
    return {
      checkoutId: checkout.id,
      kind: checkout.kind,
      status: checkout.status,
      paypalOrderId: checkout.paypalOrderId,
      providerOrderId: checkout.paypalOrderId,
    };
  }
}
