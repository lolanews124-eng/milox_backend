import {
  UnlimitedInterestEntitlementStatus,
  type PaymentGateway,
  type Prisma,
  type PrismaClient,
} from "@prisma/client";

export const UNLIMITED_INTERESTS_1_DAY_PRODUCT_ID =
  "milox_unlimited_interests_1_day";
export const UNLIMITED_INTERESTS_1_DAY_TITLE = "1-Day Unlimited Interests";
export const UNLIMITED_INTERESTS_1_DAY_DESCRIPTION =
  "Send unlimited interests on Milox for 24 hours without spending wallet points.";
export const UNLIMITED_INTERESTS_1_DAY_PRICE_INR_MINOR = 9900;
export const UNLIMITED_INTERESTS_1_DAY_CURRENCY = "INR";
export const UNLIMITED_INTERESTS_1_DAY_DURATION_HOURS = 24;
export const UNLIMITED_INTERESTS_1_DAY_DURATION_MS =
  UNLIMITED_INTERESTS_1_DAY_DURATION_HOURS * 60 * 60 * 1000;

export type UnlimitedInterestEffectiveStatus =
  | "ACTIVE"
  | "EXPIRED"
  | "REVOKED"
  | "NONE";

export interface UnlimitedInterestUserStatus {
  productId: string;
  title: string;
  description: string;
  priceInrMinor: number;
  durationHours: number;
  walletPointsIncluded: 0;
  isActive: boolean;
  status: UnlimitedInterestEffectiveStatus;
  purchasedAt: string | null;
  expiresAt: string | null;
  lastExpiredAt: string | null;
  revokedAt: string | null;
  remainingSeconds: number;
  paymentProvider: PaymentGateway | null;
}

export function resolveEffectiveUnlimitedInterestStatus(
  row: {
    entitlementStatus: UnlimitedInterestEntitlementStatus;
    expiresAt: Date;
    revokedAt: Date | null;
  } | null,
  now = new Date(),
): UnlimitedInterestEffectiveStatus {
  if (!row) return "NONE";
  if (
    row.revokedAt !== null ||
    row.entitlementStatus === UnlimitedInterestEntitlementStatus.REVOKED
  ) {
    return "REVOKED";
  }
  if (
    row.entitlementStatus === UnlimitedInterestEntitlementStatus.EXPIRED ||
    row.expiresAt <= now
  ) {
    return "EXPIRED";
  }
  return "ACTIVE";
}

export async function findActiveUnlimitedInterest(
  client: PrismaClient | Prisma.TransactionClient,
  userId: string,
  now = new Date(),
) {
  const delegate = (client as Partial<PrismaClient>).unlimitedInterestEntitlement;
  if (!delegate || typeof delegate.findFirst !== "function") {
    return null;
  }
  return delegate.findFirst({
    where: {
      userId,
      entitlementStatus: UnlimitedInterestEntitlementStatus.ACTIVE,
      revokedAt: null,
      expiresAt: { gt: now },
    },
    orderBy: [{ expiresAt: "desc" }],
  });
}

export async function getUnlimitedInterestStatus(
  client: PrismaClient | Prisma.TransactionClient,
  userId: string,
  now = new Date(),
): Promise<UnlimitedInterestUserStatus> {
  const active = await findActiveUnlimitedInterest(client, userId, now);
  if (active) {
    const remainingSeconds = Math.max(
      0,
      Math.floor((active.expiresAt.getTime() - now.getTime()) / 1000),
    );
    return {
      productId: UNLIMITED_INTERESTS_1_DAY_PRODUCT_ID,
      title: UNLIMITED_INTERESTS_1_DAY_TITLE,
      description: UNLIMITED_INTERESTS_1_DAY_DESCRIPTION,
      priceInrMinor: UNLIMITED_INTERESTS_1_DAY_PRICE_INR_MINOR,
      durationHours: UNLIMITED_INTERESTS_1_DAY_DURATION_HOURS,
      walletPointsIncluded: 0,
      isActive: true,
      status: "ACTIVE",
      purchasedAt: active.purchasedAt.toISOString(),
      expiresAt: active.expiresAt.toISOString(),
      lastExpiredAt: null,
      revokedAt: null,
      remainingSeconds,
      paymentProvider: active.paymentProvider,
    };
  }

  const delegate = (client as Partial<PrismaClient>).unlimitedInterestEntitlement;
  const latest =
    delegate && typeof delegate.findFirst === "function"
      ? await delegate.findFirst({
          where: { userId },
          orderBy: [{ expiresAt: "desc" }, { createdAt: "desc" }],
        })
      : null;

  const status = resolveEffectiveUnlimitedInterestStatus(latest, now);
  return {
    productId: UNLIMITED_INTERESTS_1_DAY_PRODUCT_ID,
    title: UNLIMITED_INTERESTS_1_DAY_TITLE,
    description: UNLIMITED_INTERESTS_1_DAY_DESCRIPTION,
    priceInrMinor: UNLIMITED_INTERESTS_1_DAY_PRICE_INR_MINOR,
    durationHours: UNLIMITED_INTERESTS_1_DAY_DURATION_HOURS,
    walletPointsIncluded: 0,
    isActive: false,
    status,
    purchasedAt: latest?.purchasedAt.toISOString() ?? null,
    expiresAt: latest?.expiresAt.toISOString() ?? null,
    lastExpiredAt:
      status === "EXPIRED" && latest ? latest.expiresAt.toISOString() : null,
    revokedAt: latest?.revokedAt?.toISOString() ?? null,
    remainingSeconds: 0,
    paymentProvider: latest?.paymentProvider ?? null,
  };
}

/**
 * Grants a 24-hour Unlimited Interests entitlement inside an active DB transaction.
 * Idempotent by checkoutId or googlePlayPurchaseId and never credits wallet points.
 */
export async function grantUnlimitedInterests1DayTx(
  tx: Prisma.TransactionClient,
  params: {
    userId: string;
    paymentProvider: PaymentGateway;
    paymentReference: string;
    amountMinor: number;
    currency: string;
    checkoutId?: string | null;
    googlePlayPurchaseId?: string | null;
    now?: Date;
  },
) {
  if (params.checkoutId) {
    const existing = await tx.unlimitedInterestEntitlement.findUnique({
      where: { checkoutId: params.checkoutId },
    });
    if (existing) {
      return { entitlement: existing, alreadyGranted: true };
    }
  }
  if (params.googlePlayPurchaseId) {
    const existing = await tx.unlimitedInterestEntitlement.findUnique({
      where: { googlePlayPurchaseId: params.googlePlayPurchaseId },
    });
    if (existing) {
      return { entitlement: existing, alreadyGranted: true };
    }
  }

  const purchasedAt = params.now ?? new Date();
  const expiresAt = new Date(
    purchasedAt.getTime() + UNLIMITED_INTERESTS_1_DAY_DURATION_MS,
  );

  // Mark any stale prior ACTIVE rows whose window already elapsed as EXPIRED for clean audit history.
  await tx.unlimitedInterestEntitlement.updateMany({
    where: {
      userId: params.userId,
      entitlementStatus: UnlimitedInterestEntitlementStatus.ACTIVE,
      revokedAt: null,
      expiresAt: { lte: purchasedAt },
    },
    data: {
      entitlementStatus: UnlimitedInterestEntitlementStatus.EXPIRED,
    },
  });

  const created = await tx.unlimitedInterestEntitlement.create({
    data: {
      userId: params.userId,
      productId: UNLIMITED_INTERESTS_1_DAY_PRODUCT_ID,
      paymentProvider: params.paymentProvider,
      paymentReference: params.paymentReference.slice(0, 160),
      paymentStatus: "COMPLETED",
      entitlementStatus: UnlimitedInterestEntitlementStatus.ACTIVE,
      amountMinor: params.amountMinor,
      currency: params.currency.toUpperCase(),
      checkoutId: params.checkoutId ?? null,
      googlePlayPurchaseId: params.googlePlayPurchaseId ?? null,
      purchasedAt,
      expiresAt,
    },
  });

  return { entitlement: created, alreadyGranted: false };
}

export async function revokeUnlimitedInterestsTx(
  tx: Prisma.TransactionClient,
  params: {
    checkoutId?: string | null;
    googlePlayPurchaseId?: string | null;
    reason?: string | null;
    paymentStatus?: string;
    now?: Date;
  },
): Promise<number> {
  if (!params.checkoutId && !params.googlePlayPurchaseId) return 0;
  const now = params.now ?? new Date();
  const where: Prisma.UnlimitedInterestEntitlementWhereInput = params.googlePlayPurchaseId
    ? { googlePlayPurchaseId: params.googlePlayPurchaseId }
    : { checkoutId: params.checkoutId! };

  const result = await tx.unlimitedInterestEntitlement.updateMany({
    where: {
      ...where,
      revokedAt: null,
    },
    data: {
      entitlementStatus: UnlimitedInterestEntitlementStatus.REVOKED,
      paymentStatus: params.paymentStatus ?? "REVOKED",
      revokedAt: now,
      revokedReason: (params.reason ?? "Payment refunded or revoked").slice(0, 255),
    },
  });
  return result.count;
}

export async function listUnlimitedInterestAdminReport(
  database: PrismaClient,
  options: {
    page?: number | undefined;
    limit?: number | undefined;
    q?: string | undefined;
    status?: "ALL" | "ACTIVE" | "EXPIRED" | "REVOKED" | undefined;
    provider?: "ALL" | "GOOGLE_PLAY" | "RAZORPAY" | "PAYPAL" | undefined;
    now?: Date | undefined;
  } = {},
) {
  const now = options.now ?? new Date();
  const page = Math.max(1, options.page ?? 1);
  const limit = Math.min(100, Math.max(1, options.limit ?? 25));
  const q = options.q?.trim() ?? "";
  const statusFilter = options.status ?? "ALL";
  const providerFilter = options.provider ?? "ALL";

  const statusWhere: Prisma.UnlimitedInterestEntitlementWhereInput =
    statusFilter === "ACTIVE"
      ? {
          entitlementStatus: UnlimitedInterestEntitlementStatus.ACTIVE,
          revokedAt: null,
          expiresAt: { gt: now },
        }
      : statusFilter === "EXPIRED"
        ? {
            revokedAt: null,
            entitlementStatus: { not: UnlimitedInterestEntitlementStatus.REVOKED },
            OR: [
              { entitlementStatus: UnlimitedInterestEntitlementStatus.EXPIRED },
              { expiresAt: { lte: now } },
            ],
          }
        : statusFilter === "REVOKED"
          ? {
              OR: [
                { entitlementStatus: UnlimitedInterestEntitlementStatus.REVOKED },
                { revokedAt: { not: null } },
              ],
            }
          : {};

  const providerWhere: Prisma.UnlimitedInterestEntitlementWhereInput =
    providerFilter === "ALL"
      ? {}
      : { paymentProvider: providerFilter };

  const searchWhere: Prisma.UnlimitedInterestEntitlementWhereInput = q
    ? {
        OR: [
          { paymentReference: { contains: q, mode: "insensitive" } },
          { user: { username: { contains: q, mode: "insensitive" } } },
          { user: { displayName: { contains: q, mode: "insensitive" } } },
          { user: { email: { contains: q, mode: "insensitive" } } },
        ],
      }
    : {};

  const where: Prisma.UnlimitedInterestEntitlementWhereInput = {
    ...statusWhere,
    ...providerWhere,
    ...searchWhere,
  };

  const [
    totalPurchases,
    activeEntitlements,
    expiredEntitlements,
    revokedEntitlements,
    revenueRows,
    filteredTotal,
    rows,
  ] = await Promise.all([
    database.unlimitedInterestEntitlement.count(),
    database.unlimitedInterestEntitlement.count({
      where: {
        entitlementStatus: UnlimitedInterestEntitlementStatus.ACTIVE,
        revokedAt: null,
        expiresAt: { gt: now },
      },
    }),
    database.unlimitedInterestEntitlement.count({
      where: {
        revokedAt: null,
        entitlementStatus: { not: UnlimitedInterestEntitlementStatus.REVOKED },
        OR: [
          { entitlementStatus: UnlimitedInterestEntitlementStatus.EXPIRED },
          { expiresAt: { lte: now } },
        ],
      },
    }),
    database.unlimitedInterestEntitlement.count({
      where: {
        OR: [
          { entitlementStatus: UnlimitedInterestEntitlementStatus.REVOKED },
          { revokedAt: { not: null } },
        ],
      },
    }),
    database.unlimitedInterestEntitlement.groupBy({
      by: ["currency", "paymentProvider"],
      where: {
        revokedAt: null,
        entitlementStatus: { not: UnlimitedInterestEntitlementStatus.REVOKED },
      },
      _sum: { amountMinor: true },
      _count: { _all: true },
    }),
    database.unlimitedInterestEntitlement.count({ where }),
    database.unlimitedInterestEntitlement.findMany({
      where,
      orderBy: [{ purchasedAt: "desc" }, { createdAt: "desc" }],
      skip: (page - 1) * limit,
      take: limit,
      include: {
        user: {
          select: {
            id: true,
            username: true,
            displayName: true,
            email: true,
            country: true,
          },
        },
      },
    }),
  ]);

  const byCurrencyMap = new Map<
    string,
    { currency: string; amountMinor: number; count: number }
  >();
  for (const row of revenueRows) {
    const existing = byCurrencyMap.get(row.currency) ?? {
      currency: row.currency,
      amountMinor: 0,
      count: 0,
    };
    existing.amountMinor += row._sum.amountMinor ?? 0;
    existing.count += row._count._all;
    byCurrencyMap.set(row.currency, existing);
  }

  const pages = Math.max(1, Math.ceil(filteredTotal / limit));
  const safePage = Math.min(page, pages);

  return {
    product: {
      productId: UNLIMITED_INTERESTS_1_DAY_PRODUCT_ID,
      title: UNLIMITED_INTERESTS_1_DAY_TITLE,
      priceInrMinor: UNLIMITED_INTERESTS_1_DAY_PRICE_INR_MINOR,
      durationHours: UNLIMITED_INTERESTS_1_DAY_DURATION_HOURS,
      walletPointsIncluded: 0,
    },
    summary: {
      totalPurchases,
      activeEntitlements,
      expiredEntitlements,
      revokedEntitlements,
      revenueByCurrency: Array.from(byCurrencyMap.values()),
      revenueByProvider: revenueRows.map((row) => ({
        provider: row.paymentProvider,
        currency: row.currency,
        amountMinor: row._sum.amountMinor ?? 0,
        count: row._count._all,
      })),
    },
    items: rows.map((row) => {
      const effectiveStatus = resolveEffectiveUnlimitedInterestStatus(row, now);
      return {
        id: row.id,
        userId: row.userId,
        username: row.user.username,
        displayName: row.user.displayName,
        email: row.user.email,
        country: row.user.country,
        productId: row.productId,
        paymentProvider: row.paymentProvider,
        paymentReference: row.paymentReference,
        paymentStatus: row.paymentStatus,
        entitlementStatus: effectiveStatus,
        amountMinor: row.amountMinor,
        currency: row.currency,
        purchasedAt: row.purchasedAt.toISOString(),
        expiresAt: row.expiresAt.toISOString(),
        revokedAt: row.revokedAt?.toISOString() ?? null,
        revokedReason: row.revokedReason,
      };
    }),
    pagination: {
      page: safePage,
      pageSize: limit,
      total: filteredTotal,
      pages,
    },
  };
}
