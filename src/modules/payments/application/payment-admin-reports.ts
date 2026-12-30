import {
  GooglePlayPurchaseStatus,
  PaymentGateway,
  PaypalCheckoutStatus,
  type Prisma,
  type PrismaClient,
} from "@prisma/client";

import { maskPurchaseToken } from "./google-play-service.js";

export type AdminTransactionProviderFilter =
  | "ALL"
  | "GOOGLE_PLAY"
  | "RAZORPAY"
  | "PAYPAL";

export type AdminTransactionStatusFilter =
  | "ALL"
  | "PENDING"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED"
  | "EXPIRED"
  | "VOIDED"
  | "REVOKED";

export interface AdminUnifiedTransactionRecord {
  id: string;
  provider: "GOOGLE_PLAY" | "RAZORPAY" | "PAYPAL";
  kind: string;
  orderId: string | null;
  productId: string | null;
  userId: string;
  username: string;
  amountMinor: number | null;
  currency: string | null;
  purchaseStatus: string;
  verificationStatus: string;
  refundStatus: string;
  maskedToken: string | null;
  pointsCredited: number | null;
  entitlementExpiresAt: string | null;
  country: string | null;
  description: string | null;
  createdAt: string;
  verifiedAt: string | null;
  paidAt: string | null;
}

function mapCheckoutStatusToNormalized(status: PaypalCheckoutStatus): string {
  switch (status) {
    case PaypalCheckoutStatus.CREATED:
      return "PENDING";
    case PaypalCheckoutStatus.COMPLETED:
      return "COMPLETED";
    case PaypalCheckoutStatus.FAILED:
      return "FAILED";
    case PaypalCheckoutStatus.CANCELLED:
      return "CANCELLED";
  }
}

function mapGooglePlayStatusToNormalized(status: GooglePlayPurchaseStatus): string {
  switch (status) {
    case GooglePlayPurchaseStatus.PURCHASED:
      return "COMPLETED";
    case GooglePlayPurchaseStatus.CANCELED:
      return "CANCELLED";
    default:
      return status;
  }
}

function checkoutProductId(row: {
  kind: string;
  packId: string | null;
  planId: string | null;
  billingCycle: string | null;
}): string {
  if (row.kind === "POINT_PACK") return row.packId ?? "POINT_PACK";
  if (row.kind === "PREMIUM") {
    return `${row.planId ?? "PREMIUM"}${row.billingCycle ? `:${row.billingCycle}` : ""}`;
  }
  if (row.kind === "UNLIMITED_INTERESTS_1_DAY") {
    return "milox_unlimited_interests_1_day";
  }
  return "VERIFIED_BADGE";
}

export async function listUnifiedPaymentTransactions(
  database: PrismaClient,
  options: {
    provider?: AdminTransactionProviderFilter | undefined;
    status?: AdminTransactionStatusFilter | undefined;
    q?: string | undefined;
    page?: number | undefined;
    limit?: number | undefined;
  } = {},
) {
  const provider = options.provider ?? "ALL";
  const status = options.status ?? "ALL";
  const page = Math.max(1, options.page ?? 1);
  const limit = Math.min(200, Math.max(1, options.limit ?? 50));
  const q = options.q?.trim() || "";

  const includeGooglePlay = provider === "ALL" || provider === "GOOGLE_PLAY";
  const includeCheckouts = provider !== "GOOGLE_PLAY";

  const gpStatuses: GooglePlayPurchaseStatus[] | null = (() => {
    switch (status) {
      case "ALL":
        return null;
      case "PENDING":
        return [GooglePlayPurchaseStatus.PENDING];
      case "COMPLETED":
        return [GooglePlayPurchaseStatus.PURCHASED];
      case "CANCELLED":
        return [GooglePlayPurchaseStatus.CANCELED];
      case "EXPIRED":
        return [GooglePlayPurchaseStatus.EXPIRED];
      case "VOIDED":
        return [GooglePlayPurchaseStatus.VOIDED];
      case "REVOKED":
        return [GooglePlayPurchaseStatus.REVOKED];
      case "FAILED":
        return [];
    }
  })();

  const checkoutStatuses: PaypalCheckoutStatus[] | null = (() => {
    switch (status) {
      case "ALL":
        return null;
      case "PENDING":
        return [PaypalCheckoutStatus.CREATED];
      case "COMPLETED":
        return [PaypalCheckoutStatus.COMPLETED];
      case "FAILED":
        return [PaypalCheckoutStatus.FAILED];
      case "CANCELLED":
        return [PaypalCheckoutStatus.CANCELLED];
      case "EXPIRED":
      case "VOIDED":
      case "REVOKED":
        return [];
    }
  })();

  const gpWhere: Prisma.GooglePlayPurchaseWhereInput = {
    ...(gpStatuses ? { status: { in: gpStatuses } } : {}),
    ...(q
      ? {
          OR: [
            { orderId: { contains: q, mode: "insensitive" } },
            { productId: { contains: q, mode: "insensitive" } },
            { user: { username: { contains: q, mode: "insensitive" } } },
          ],
        }
      : {}),
  };

  const checkoutGatewayFilter: PaymentGateway[] =
    provider === "RAZORPAY"
      ? [PaymentGateway.RAZORPAY]
      : provider === "PAYPAL"
        ? [PaymentGateway.PAYPAL]
        : [PaymentGateway.RAZORPAY, PaymentGateway.PAYPAL];

  const checkoutWhere: Prisma.PaypalCheckoutWhereInput = {
    gateway: { in: checkoutGatewayFilter },
    ...(checkoutStatuses ? { status: { in: checkoutStatuses } } : {}),
    ...(q
      ? {
          OR: [
            { paypalOrderId: { contains: q, mode: "insensitive" } },
            { paypalCaptureId: { contains: q, mode: "insensitive" } },
            { description: { contains: q, mode: "insensitive" } },
            { user: { username: { contains: q, mode: "insensitive" } } },
          ],
        }
      : {}),
  };

  const fetchWindow = page * limit;

  const [gpTotal, gpRows, checkoutTotal, checkoutRows] = await Promise.all([
    includeGooglePlay && (!gpStatuses || gpStatuses.length > 0)
      ? database.googlePlayPurchase.count({ where: gpWhere })
      : Promise.resolve(0),
    includeGooglePlay && (!gpStatuses || gpStatuses.length > 0)
      ? database.googlePlayPurchase.findMany({
          where: gpWhere,
          orderBy: { createdAt: "desc" },
          take: fetchWindow,
          select: {
            id: true,
            kind: true,
            productId: true,
            basePlanId: true,
            orderId: true,
            purchaseToken: true,
            userId: true,
            amountMinor: true,
            currency: true,
            status: true,
            verificationStatus: true,
            pointsCredited: true,
            entitlementExpiresAt: true,
            voidedAt: true,
            voidReason: true,
            verifiedAt: true,
            fulfilledAt: true,
            createdAt: true,
            user: { select: { username: true } },
          },
        })
      : Promise.resolve([]),
    includeCheckouts && (!checkoutStatuses || checkoutStatuses.length > 0)
      ? database.paypalCheckout.count({ where: checkoutWhere })
      : Promise.resolve(0),
    includeCheckouts && (!checkoutStatuses || checkoutStatuses.length > 0)
      ? database.paypalCheckout.findMany({
          where: checkoutWhere,
          orderBy: { createdAt: "desc" },
          take: fetchWindow,
          select: {
            id: true,
            kind: true,
            gateway: true,
            paypalOrderId: true,
            packId: true,
            planId: true,
            billingCycle: true,
            userId: true,
            amountMinor: true,
            currency: true,
            status: true,
            country: true,
            description: true,
            pointsCredited: true,
            failureReason: true,
            fulfilledAt: true,
            createdAt: true,
            user: { select: { username: true } },
          },
        })
      : Promise.resolve([]),
  ]);

  const combined: AdminUnifiedTransactionRecord[] = [
    ...gpRows.map((row) => ({
      id: row.id,
      provider: "GOOGLE_PLAY" as const,
      kind: row.kind,
      orderId: row.orderId,
      productId: row.basePlanId ? `${row.productId}:${row.basePlanId}` : row.productId,
      userId: row.userId,
      username: row.user.username,
      amountMinor: row.amountMinor,
      currency: row.currency,
      purchaseStatus: mapGooglePlayStatusToNormalized(row.status),
      verificationStatus: row.verificationStatus,
      refundStatus: row.voidedAt
        ? row.voidReason || "VOIDED"
        : row.status === GooglePlayPurchaseStatus.REVOKED
          ? "REVOKED"
          : "NONE",
      maskedToken: maskPurchaseToken(row.purchaseToken),
      pointsCredited: row.pointsCredited,
      entitlementExpiresAt: row.entitlementExpiresAt?.toISOString() ?? null,
      country: null,
      description: row.productId,
      createdAt: row.createdAt.toISOString(),
      verifiedAt: row.verifiedAt?.toISOString() ?? null,
      paidAt: row.fulfilledAt?.toISOString() ?? null,
    })),
    ...checkoutRows.map((row) => ({
      id: row.id,
      provider:
        row.gateway === PaymentGateway.RAZORPAY
          ? ("RAZORPAY" as const)
          : ("PAYPAL" as const),
      kind: row.kind,
      orderId: row.paypalOrderId,
      productId: checkoutProductId(row),
      userId: row.userId,
      username: row.user.username,
      amountMinor: row.amountMinor,
      currency: row.currency,
      purchaseStatus: mapCheckoutStatusToNormalized(row.status),
      verificationStatus:
        row.status === PaypalCheckoutStatus.COMPLETED
          ? "VERIFIED"
          : row.status === PaypalCheckoutStatus.FAILED
            ? "FAILED"
            : "PENDING",
      refundStatus: "NONE",
      maskedToken: null,
      pointsCredited: row.pointsCredited,
      entitlementExpiresAt: null,
      country: row.country,
      description: row.description,
      createdAt: row.createdAt.toISOString(),
      verifiedAt: row.fulfilledAt?.toISOString() ?? null,
      paidAt: row.fulfilledAt?.toISOString() ?? null,
    })),
  ].sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  const total = gpTotal + checkoutTotal;
  const pages = Math.max(1, Math.ceil(total / limit));
  const safePage = Math.min(page, pages);
  const start = (safePage - 1) * limit;
  const items = combined.slice(start, start + limit);

  return {
    items,
    pagination: {
      page: safePage,
      pageSize: limit,
      total,
      pages,
    },
  };
}
