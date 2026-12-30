import type { Request, Response } from "express";
import { PremiumBillingCycle } from "@prisma/client";

import { AppError } from "../../../shared/errors/app-error.js";
import type { CheckoutService } from "../application/checkout-service.js";
import type { GooglePlayService } from "../application/google-play-service.js";
import {
  capturePaypalSchema,
  checkoutOptionsQuerySchema,
  createPaypalCheckoutSchema,
  markCheckoutSchema,
  restoreGooglePlaySchema,
  verifyGooglePlaySchema,
  verifyRazorpaySchema,
} from "./paypal-schemas.js";

export class PaypalController {
  constructor(
    private readonly checkout: CheckoutService,
    private readonly googlePlay?: GooglePlayService,
  ) {}

  getOptions = async (request: Request, response: Response): Promise<void> => {
    const userId = request.auth?.userId;
    if (!userId) {
      throw new AppError("UNAUTHENTICATED", "Authentication required", 401);
    }
    const query = checkoutOptionsQuerySchema.parse(request.query);
    const data = await this.checkout.getOptions(userId, {
      platform: query.platform,
    });
    response.status(200).json({
      success: true,
      data,
      meta: { requestId: request.requestId },
    });
  };

  createCheckout = async (request: Request, response: Response): Promise<void> => {
    const userId = request.auth?.userId;
    if (!userId) {
      throw new AppError("UNAUTHENTICATED", "Authentication required", 401);
    }
    const input = createPaypalCheckoutSchema.parse(request.body as unknown);
    const data =
      input.kind === "POINT_PACK"
        ? await this.checkout.createCheckout(userId, {
            kind: "POINT_PACK",
            packId: input.packId,
            ...(input.paypalFunding ? { paypalFunding: input.paypalFunding } : {}),
          })
        : input.kind === "PREMIUM"
          ? await this.checkout.createCheckout(userId, {
              kind: "PREMIUM",
              planId: input.planId,
              billingCycle: input.billingCycle as PremiumBillingCycle,
              ...(input.paypalFunding ? { paypalFunding: input.paypalFunding } : {}),
            })
          : input.kind === "UNLIMITED_INTERESTS_1_DAY"
            ? await this.checkout.createCheckout(userId, {
                kind: "UNLIMITED_INTERESTS_1_DAY",
                ...(input.paypalFunding ? { paypalFunding: input.paypalFunding } : {}),
              })
            : await this.checkout.createCheckout(userId, {
                kind: "VERIFIED_BADGE",
                ...(input.paypalFunding ? { paypalFunding: input.paypalFunding } : {}),
              });
    response.status(200).json({
      success: true,
      data,
      meta: { requestId: request.requestId },
    });
  };

  verifyRazorpay = async (request: Request, response: Response): Promise<void> => {
    const userId = request.auth?.userId;
    const input = verifyRazorpaySchema.parse(request.body as unknown);
    const data = await this.checkout.verifyRazorpayPayment({
      orderId: input.orderId,
      paymentId: input.paymentId,
      signature: input.signature,
      ...(userId ? { userId } : {}),
    });
    response.status(200).json({
      success: true,
      data,
      meta: { requestId: request.requestId },
    });
  };

  capturePaypal = async (request: Request, response: Response): Promise<void> => {
    const userId = request.auth?.userId;
    const input = capturePaypalSchema.parse(request.body as unknown);
    const orderId = input.paypalOrderId || input.providerOrderId || input.token;
    if (!orderId) {
      throw new AppError("VALIDATION_ERROR", "PayPal order id required", 400);
    }
    const data = await this.checkout.captureProviderOrder(orderId, userId);
    response.status(200).json({
      success: true,
      data,
      meta: { requestId: request.requestId },
    });
  };

  markCancelled = async (request: Request, response: Response): Promise<void> => {
    const userId = request.auth?.userId;
    const input = markCheckoutSchema.parse(request.body as unknown);
    const orderId =
      input.paypalOrderId || input.providerOrderId || input.razorpay_order_id;
    if (!orderId) {
      throw new AppError("VALIDATION_ERROR", "Order id required", 400);
    }
    const data = await this.checkout.markCancelled(orderId, userId);
    response.status(200).json({
      success: true,
      data,
      meta: { requestId: request.requestId },
    });
  };

  razorpayWebhook = async (request: Request, response: Response): Promise<void> => {
    const raw =
      (request as Request & { rawBody?: string }).rawBody ??
      (typeof request.body === "string"
        ? request.body
        : Buffer.isBuffer(request.body)
          ? request.body.toString("utf8")
          : JSON.stringify(request.body ?? {}));
    const signature = String(request.header("x-razorpay-signature") ?? "");
    await this.checkout.handleRazorpayWebhook(raw, signature);
    response.status(200).json({ success: true });
  };

  paypalWebhook = async (request: Request, response: Response): Promise<void> => {
    const raw =
      (request as Request & { rawBody?: string }).rawBody ??
      (typeof request.body === "string"
        ? request.body
        : Buffer.isBuffer(request.body)
          ? request.body.toString("utf8")
          : JSON.stringify(request.body ?? {}));
    await this.checkout.handlePaypalWebhook(raw, {
      authAlgo: String(request.header("paypal-auth-algo") ?? ""),
      certUrl: String(request.header("paypal-cert-url") ?? ""),
      transmissionId: String(request.header("paypal-transmission-id") ?? ""),
      transmissionSig: String(request.header("paypal-transmission-sig") ?? ""),
      transmissionTime: String(request.header("paypal-transmission-time") ?? ""),
    });
    response.status(200).json({ success: true });
  };

  verifyGooglePlay = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const userId = request.auth?.userId;
    if (!userId) {
      throw new AppError("UNAUTHENTICATED", "Authentication required", 401);
    }
    if (!this.googlePlay) {
      throw new AppError(
        "GOOGLE_PLAY_NOT_CONFIGURED",
        "Google Play Billing is not enabled",
        503,
      );
    }
    const input = verifyGooglePlaySchema.parse(request.body as unknown);
    const data = await this.googlePlay.verifyAndFulfill(userId, {
      productId: input.productId,
      purchaseToken: input.purchaseToken,
      packageName: input.packageName,
      ...(input.orderId ? { orderId: input.orderId } : {}),
      ...(input.basePlanId ? { basePlanId: input.basePlanId } : {}),
      ...(input.kind ? { kind: input.kind } : {}),
      ...(input.packId ? { packId: input.packId } : {}),
      ...(input.planId ? { planId: input.planId } : {}),
      ...(input.billingCycle
        ? { billingCycle: input.billingCycle }
        : {}),
    });
    response.status(data.pending ? 202 : 200).json({
      success: true,
      data,
      meta: { requestId: request.requestId },
    });
  };

  restoreGooglePlay = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const userId = request.auth?.userId;
    if (!userId) {
      throw new AppError("UNAUTHENTICATED", "Authentication required", 401);
    }
    if (!this.googlePlay) {
      throw new AppError(
        "GOOGLE_PLAY_NOT_CONFIGURED",
        "Google Play Billing is not enabled",
        503,
      );
    }
    const input = restoreGooglePlaySchema.parse(request.body as unknown);
    const data = await this.googlePlay.restorePurchases(
      userId,
      input.purchases.map((item) => ({
        productId: item.productId,
        purchaseToken: item.purchaseToken,
        packageName: item.packageName,
        ...(item.orderId ? { orderId: item.orderId } : {}),
        ...(item.basePlanId ? { basePlanId: item.basePlanId } : {}),
      })),
    );
    response.status(200).json({
      success: true,
      data,
      meta: { requestId: request.requestId },
    });
  };

  googlePlayRtdn = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    if (!this.googlePlay) {
      throw new AppError(
        "GOOGLE_PLAY_NOT_CONFIGURED",
        "Google Play Billing is not enabled",
        503,
      );
    }
    const raw =
      (request as Request & { rawBody?: string }).rawBody ??
      (typeof request.body === "string"
        ? request.body
        : Buffer.isBuffer(request.body)
          ? request.body.toString("utf8")
          : JSON.stringify(request.body ?? {}));
    const result = await this.googlePlay.handleRtdn(
      request.header("authorization"),
      raw,
    );
    response.status(200).json({ success: true, data: result });
  };
}
