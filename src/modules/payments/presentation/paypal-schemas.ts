import { z } from "zod";

const paypalFundingSchema = z.enum(["PAYPAL", "CARD"]).optional();

export const createPaypalCheckoutSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("POINT_PACK"),
      packId: z.uuid(),
      paypalFunding: paypalFundingSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("PREMIUM"),
      planId: z.uuid(),
      billingCycle: z.enum(["MONTHLY", "YEARLY", "ONE_TIME"]),
      paypalFunding: paypalFundingSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("VERIFIED_BADGE"),
      paypalFunding: paypalFundingSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("UNLIMITED_INTERESTS_1_DAY"),
      paypalFunding: paypalFundingSchema,
    })
    .strict(),
]);

export const verifyRazorpaySchema = z
  .object({
    razorpay_order_id: z.string().trim().min(1).max(64).optional(),
    razorpay_payment_id: z.string().trim().min(1).max(64).optional(),
    razorpay_signature: z.string().trim().min(1).max(256).optional(),
    providerOrderId: z.string().trim().min(1).max(64).optional(),
    paymentId: z.string().trim().min(1).max(64).optional(),
    signature: z.string().trim().min(1).max(256).optional(),
  })
  .strict()
  .transform((value) => {
    const orderId = value.razorpay_order_id || value.providerOrderId || "";
    const paymentId = value.razorpay_payment_id || value.paymentId || "";
    const signature = value.razorpay_signature || value.signature || "";
    return { orderId, paymentId, signature };
  })
  .refine((value) => Boolean(value.orderId && value.paymentId && value.signature), {
    message: "razorpay_order_id, razorpay_payment_id and razorpay_signature required",
  });

export const capturePaypalSchema = z
  .object({
    paypalOrderId: z.string().trim().min(1).max(64).optional(),
    providerOrderId: z.string().trim().min(1).max(64).optional(),
    token: z.string().trim().min(1).max(64).optional(),
  })
  .strict()
  .refine(
    (value) =>
      Boolean(value.paypalOrderId || value.providerOrderId || value.token),
    { message: "paypalOrderId required" },
  );

export const checkoutOptionsQuerySchema = z.object({
  platform: z.enum(["android", "web"]).optional(),
});

export const verifyGooglePlaySchema = z
  .object({
    productId: z.string().trim().min(1).max(128),
    purchaseToken: z.string().trim().min(8).max(4096),
    packageName: z.string().trim().min(3).max(160),
    orderId: z.string().trim().min(1).max(128).optional(),
    basePlanId: z.string().trim().min(1).max(128).optional(),
    kind: z
      .enum([
        "POINT_PACK",
        "PREMIUM",
        "VERIFIED_BADGE",
        "UNLIMITED_INTERESTS_1_DAY",
      ])
      .optional(),
    packId: z.uuid().optional(),
    planId: z.uuid().optional(),
    billingCycle: z.enum(["MONTHLY", "YEARLY", "ONE_TIME"]).optional(),
  })
  .strict();

export const restoreGooglePlaySchema = z
  .object({
    purchases: z
      .array(
        z
          .object({
            productId: z.string().trim().min(1).max(128),
            purchaseToken: z.string().trim().min(8).max(4096),
            packageName: z.string().trim().min(3).max(160),
            orderId: z.string().trim().min(1).max(128).optional(),
            basePlanId: z.string().trim().min(1).max(128).optional(),
          })
          .strict(),
      )
      .max(50),
  })
  .strict();

export const markCheckoutSchema = z
  .object({
    paypalOrderId: z.string().trim().min(1).max(64).optional(),
    providerOrderId: z.string().trim().min(1).max(64).optional(),
    razorpay_order_id: z.string().trim().min(1).max(64).optional(),
  })
  .strict()
  .refine(
    (value) =>
      Boolean(value.paypalOrderId || value.providerOrderId || value.razorpay_order_id),
    { message: "providerOrderId required" },
  );
