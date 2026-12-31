import { Prisma, type PrismaClient, type SocialStrikeKind } from "@prisma/client";

import { AppError } from "../../../shared/errors/app-error.js";
import { normalizeKindBreakdown } from "../../strikes/application/spark-redemption.js";

export interface AdminSparkRedemptionsQuery {
  q?: string;
  userId?: string;
  kind?: SocialStrikeKind;
  minPoints?: number;
  maxPoints?: number;
  from?: Date;
  to?: Date;
  page: number;
  pageSize: number;
}

export async function listAdminSparkRedemptions(
  database: PrismaClient,
  query: AdminSparkRedemptionsQuery,
) {
  const offset = (query.page - 1) * query.pageSize;
  const conditions: Prisma.Sql[] = [];

  if (query.userId) {
    conditions.push(Prisma.sql`r."userId" = ${query.userId}::uuid`);
  }
  if (query.minPoints != null) {
    conditions.push(Prisma.sql`r."creditedPoints" >= ${query.minPoints}`);
  }
  if (query.maxPoints != null) {
    conditions.push(Prisma.sql`r."creditedPoints" <= ${query.maxPoints}`);
  }
  if (query.from) {
    conditions.push(Prisma.sql`r."createdAt" >= ${query.from}`);
  }
  if (query.to) {
    conditions.push(Prisma.sql`r."createdAt" <= ${query.to}`);
  }
  if (query.kind) {
    const kindMatch = JSON.stringify([{ kind: query.kind }]);
    conditions.push(Prisma.sql`r."kindBreakdown"::jsonb @> ${kindMatch}::jsonb`);
  }
  if (query.q) {
    const trimmed = query.q.trim();
    if (trimmed) {
      const pattern = `%${trimmed}%`;
      if (isUuid(trimmed)) {
        conditions.push(
          Prisma.sql`(r."id" = ${trimmed}::uuid OR r."userId" = ${trimmed}::uuid OR u."username" ILIKE ${pattern} OR COALESCE(u."displayName", '') ILIKE ${pattern})`,
        );
      } else {
        conditions.push(
          Prisma.sql`(u."username" ILIKE ${pattern} OR COALESCE(u."displayName", '') ILIKE ${pattern})`,
        );
      }
    }
  }

  const whereSql =
    conditions.length > 0
      ? Prisma.sql`WHERE ${Prisma.join(conditions, " AND ")}`
      : Prisma.empty;

  const [rows, summaryRows] = await Promise.all([
    database.$queryRaw<
      Array<{
        id: string;
        userId: string;
        username: string;
        displayName: string | null;
        userStatus: string;
        sparkCount: number;
        grossPoints: number;
        creditedPoints: number;
        kindBreakdown: unknown;
        createdAt: Date;
      }>
    >`
      SELECT
        r."id"::text AS "id",
        r."userId"::text AS "userId",
        u."username" AS "username",
        u."displayName" AS "displayName",
        u."status"::text AS "userStatus",
        r."sparkCount"::int AS "sparkCount",
        r."grossPoints"::int AS "grossPoints",
        r."creditedPoints"::int AS "creditedPoints",
        r."kindBreakdown" AS "kindBreakdown",
        r."createdAt" AS "createdAt"
      FROM "strike_redemptions" r
      JOIN "users" u ON u."id" = r."userId"
      ${whereSql}
      ORDER BY r."createdAt" DESC, r."id" DESC
      LIMIT ${query.pageSize}
      OFFSET ${offset}
    `,
    database.$queryRaw<
      Array<{
        total: number;
        totalSparksRedeemed: number;
        totalPointsCredited: number;
      }>
    >`
      SELECT
        COUNT(*)::int AS "total",
        COALESCE(SUM(r."sparkCount"), 0)::int AS "totalSparksRedeemed",
        COALESCE(SUM(r."creditedPoints"), 0)::int AS "totalPointsCredited"
      FROM "strike_redemptions" r
      JOIN "users" u ON u."id" = r."userId"
      ${whereSql}
    `,
  ]);

  const redemptionIds = rows.map((row) => row.id);
  const walletTransactions =
    redemptionIds.length > 0
      ? await database.walletTransaction.findMany({
          where: {
            referenceType: "strike_redemption",
            referenceId: { in: redemptionIds },
          },
          select: {
            id: true,
            referenceId: true,
            amount: true,
            balanceAfter: true,
            createdAt: true,
          },
        })
      : [];

  const txByRedemptionId = new Map(
    walletTransactions
      .filter((tx) => tx.referenceId != null)
      .map((tx) => [tx.referenceId!, tx]),
  );

  const summaryRow = summaryRows[0];
  const total = Number(summaryRow?.total ?? 0);

  return {
    items: rows.map((row) => {
      const tx = txByRedemptionId.get(row.id) ?? null;
      return {
        id: row.id,
        userId: row.userId,
        username: row.username,
        displayName: row.displayName,
        userStatus: row.userStatus,
        sparkCount: Number(row.sparkCount),
        grossPoints: Number(row.grossPoints),
        creditedPoints: Number(row.creditedPoints),
        redeemedBreakdown: normalizeKindBreakdown(row.kindBreakdown),
        createdAt: row.createdAt.toISOString(),
        walletTransaction: tx
          ? {
              id: tx.id,
              amount: tx.amount,
              balanceAfter: tx.balanceAfter,
              createdAt: tx.createdAt.toISOString(),
            }
          : null,
      };
    }),
    total,
    page: query.page,
    pageSize: query.pageSize,
    totalPages: Math.ceil(total / query.pageSize),
    summary: {
      totalRedemptions: total,
      totalSparksRedeemed: Number(summaryRow?.totalSparksRedeemed ?? 0),
      totalPointsCredited: Number(summaryRow?.totalPointsCredited ?? 0),
    },
  };
}

const ABUSE_MONITOR_STATEMENT_TIMEOUT_MS = 8_000;

async function runMonitorReadOnly<T>(
  database: PrismaClient,
  fn: (client: Pick<PrismaClient, "$queryRaw">) => Promise<T>,
): Promise<T> {
  if (typeof database.$transaction !== "function") {
    return fn(database);
  }
  return database.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
      await tx.$executeRawUnsafe(
        `SET LOCAL statement_timeout = '${ABUSE_MONITOR_STATEMENT_TIMEOUT_MS}'`,
      );
      return fn(tx);
    },
    {
      maxWait: 5_000,
      timeout: ABUSE_MONITOR_STATEMENT_TIMEOUT_MS + 2_000,
    },
  );
}

function isQueryTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const msg = error.message.toLowerCase();
  const code = (error as { code?: unknown }).code;
  return (
    code === "57014" ||
    code === "P2024" ||
    msg.includes("statement timeout") ||
    msg.includes("canceling statement") ||
    msg.includes("timed out")
  );
}

export async function getAdminSparkAbuseMonitor(
  database: PrismaClient,
  windowDays = 7,
) {
  const safeDays = Math.max(1, Math.min(90, Math.trunc(windowDays)));
  const now = new Date();
  const windowStart = new Date(now.getTime() - safeDays * 86_400_000);
  const last24h = new Date(now.getTime() - 86_400_000);

  let queryResult: {
    recipientRows: Array<{
      userId: string;
      username: string;
      displayName: string | null;
      userStatus: string;
      userCreatedAt: Date;
      redemptions24h: number;
      redemptionsWindow: number;
      redeemedPointsWindow: number;
      totalRedeemedPoints: number;
      lastRedeemedAt: Date;
    }>;
    concentrationRows: Array<{
      recipientId: string;
      sparksReceivedWindow: number;
      pointsReceivedWindow: number;
      distinctSendersWindow: number;
      newSenderCount: number;
      newSenderPoints: number;
      excludedBadSenders: number;
    }>;
    topSenderRows: Array<{
      recipientId: string;
      senderId: string;
      senderUsername: string;
      senderStatus: string;
      senderCreatedAt: Date;
      sparkCount: number;
      points: number;
      isNewAccount: boolean;
    }>;
    sharedIpRows: Array<{
      recipientId: string;
      sharedIpSenders: number;
    }>;
  };

  try {
    queryResult = await runMonitorReadOnly(database, async (tx) => {
      const recipientRows = await tx.$queryRaw<
        Array<{
          userId: string;
          username: string;
          displayName: string | null;
          userStatus: string;
          userCreatedAt: Date;
          redemptions24h: number;
          redemptionsWindow: number;
          redeemedPointsWindow: number;
          totalRedeemedPoints: number;
          lastRedeemedAt: Date;
        }>
      >`
        WITH aggregated AS (
          SELECT
            r."userId",
            COUNT(*) FILTER (WHERE r."createdAt" >= ${last24h})::int AS "redemptions24h",
            COUNT(*) FILTER (WHERE r."createdAt" >= ${windowStart})::int AS "redemptionsWindow",
            COALESCE(SUM(r."creditedPoints") FILTER (WHERE r."createdAt" >= ${windowStart}), 0)::int AS "redeemedPointsWindow",
            COALESCE(SUM(r."creditedPoints"), 0)::int AS "totalRedeemedPoints",
            MAX(r."createdAt") AS "lastRedeemedAt"
          FROM "strike_redemptions" r
          GROUP BY r."userId"
          ORDER BY
            COALESCE(SUM(r."creditedPoints") FILTER (WHERE r."createdAt" >= ${windowStart}), 0) DESC,
            COUNT(*) FILTER (WHERE r."createdAt" >= ${last24h}) DESC,
            COALESCE(SUM(r."creditedPoints"), 0) DESC
          LIMIT 25
        )
        SELECT
          a."userId"::text AS "userId",
          u."username" AS "username",
          u."displayName" AS "displayName",
          u."status"::text AS "userStatus",
          u."createdAt" AS "userCreatedAt",
          a."redemptions24h",
          a."redemptionsWindow",
          a."redeemedPointsWindow",
          a."totalRedeemedPoints",
          a."lastRedeemedAt"
        FROM aggregated a
        JOIN "users" u ON u."id" = a."userId"
        ORDER BY
          a."redeemedPointsWindow" DESC,
          a."redemptions24h" DESC,
          a."totalRedeemedPoints" DESC
      `;

      if (recipientRows.length === 0) {
        return {
          recipientRows,
          concentrationRows: [],
          topSenderRows: [],
          sharedIpRows: [],
        };
      }

      const recipientIds = recipientRows.map((row) => row.userId);

      // Run sequentially inside the single read-only transaction to hold only 1 pool connection.
      const concentrationRows = await tx.$queryRaw<
        Array<{
          recipientId: string;
          sparksReceivedWindow: number;
          pointsReceivedWindow: number;
          distinctSendersWindow: number;
          newSenderCount: number;
          newSenderPoints: number;
          excludedBadSenders: number;
        }>
      >`
        SELECT
          s."recipientId"::text AS "recipientId",
          COUNT(*)::int AS "sparksReceivedWindow",
          COALESCE(SUM(s."pointsCharged"), 0)::int AS "pointsReceivedWindow",
          COUNT(DISTINCT s."senderId")::int AS "distinctSendersWindow",
          COUNT(DISTINCT s."senderId") FILTER (
            WHERE sender."createdAt" >= s."createdAt" - INTERVAL '7 days'
          )::int AS "newSenderCount",
          COALESCE(SUM(s."pointsCharged") FILTER (
            WHERE sender."createdAt" >= s."createdAt" - INTERVAL '7 days'
          ), 0)::int AS "newSenderPoints",
          COUNT(DISTINCT s."senderId") FILTER (
            WHERE sender."status"::text IN ('SUSPENDED', 'BANNED')
          )::int AS "excludedBadSenders"
        FROM "social_strikes" s
        JOIN "users" sender ON sender."id" = s."senderId"
        WHERE s."recipientId" = ANY(${recipientIds}::uuid[])
          AND s."createdAt" >= ${windowStart}
        GROUP BY s."recipientId"
      `;

      const topSenderRows = await tx.$queryRaw<
        Array<{
          recipientId: string;
          senderId: string;
          senderUsername: string;
          senderStatus: string;
          senderCreatedAt: Date;
          sparkCount: number;
          points: number;
          isNewAccount: boolean;
        }>
      >`
        SELECT
          "recipientId",
          "senderId",
          "senderUsername",
          "senderStatus",
          "senderCreatedAt",
          "sparkCount",
          "points",
          "isNewAccount"
        FROM (
          SELECT
            s."recipientId"::text AS "recipientId",
            s."senderId"::text AS "senderId",
            sender."username" AS "senderUsername",
            sender."status"::text AS "senderStatus",
            sender."createdAt" AS "senderCreatedAt",
            COUNT(*)::int AS "sparkCount",
            COALESCE(SUM(s."pointsCharged"), 0)::int AS "points",
            BOOL_OR(sender."createdAt" >= s."createdAt" - INTERVAL '7 days') AS "isNewAccount",
            ROW_NUMBER() OVER (
              PARTITION BY s."recipientId"
              ORDER BY COALESCE(SUM(s."pointsCharged"), 0) DESC, COUNT(*) DESC
            ) AS "rn"
          FROM "social_strikes" s
          JOIN "users" sender ON sender."id" = s."senderId"
          WHERE s."recipientId" = ANY(${recipientIds}::uuid[])
            AND s."createdAt" >= ${windowStart}
          GROUP BY s."recipientId", s."senderId", sender."username", sender."status", sender."createdAt"
        ) ranked
        WHERE "rn" <= 5
        ORDER BY "recipientId", "points" DESC
      `;

      // Bounded lateral scan uses refresh_sessions_userId_revokedAt_idx cleanly instead of full-table joins.
      const sharedIpRows = await tx.$queryRaw<
        Array<{
          recipientId: string;
          sharedIpSenders: number;
        }>
      >`
        WITH pairs AS MATERIALIZED (
          SELECT DISTINCT s."recipientId", s."senderId"
          FROM "social_strikes" s
          WHERE s."recipientId" = ANY(${recipientIds}::uuid[])
            AND s."createdAt" >= ${windowStart}
        ),
        senders AS MATERIALIZED (
          SELECT DISTINCT "senderId" FROM pairs
        ),
        sender_ips AS MATERIALIZED (
          SELECT DISTINCT rs."userId", rs."ipHash"
          FROM senders sn
          CROSS JOIN LATERAL (
            (
              SELECT rs1."userId", rs1."ipHash"
              FROM "refresh_sessions" rs1
              WHERE rs1."userId" = sn."senderId"
                AND rs1."revokedAt" IS NULL
                AND rs1."ipHash" IS NOT NULL
              LIMIT 50
            )
            UNION ALL
            (
              SELECT rs2."userId", rs2."ipHash"
              FROM "refresh_sessions" rs2
              WHERE rs2."userId" = sn."senderId"
                AND rs2."revokedAt" >= ${windowStart}
                AND rs2."ipHash" IS NOT NULL
              ORDER BY rs2."revokedAt" DESC
              LIMIT 50
            )
          ) rs
        ),
        pair_ips AS (
          SELECT p."recipientId", p."senderId", si."ipHash"
          FROM pairs p
          JOIN sender_ips si ON si."userId" = p."senderId"
        ),
        shared_ips AS (
          SELECT "recipientId", "ipHash"
          FROM pair_ips
          GROUP BY "recipientId", "ipHash"
          HAVING COUNT(*) >= 2
        )
        SELECT
          pi."recipientId"::text AS "recipientId",
          COUNT(DISTINCT pi."senderId")::int AS "sharedIpSenders"
        FROM pair_ips pi
        JOIN shared_ips sh ON sh."recipientId" = pi."recipientId" AND sh."ipHash" = pi."ipHash"
        GROUP BY pi."recipientId"
      `;

      return {
        recipientRows,
        concentrationRows,
        topSenderRows,
        sharedIpRows,
      };
    });
  } catch (error) {
    if (isQueryTimeoutError(error)) {
      throw new AppError(
        "ABUSE_MONITOR_TIMEOUT",
        "Spark abuse monitor timed out while computing signals. Retry in a few seconds.",
        503,
      );
    }
    throw error;
  }

  const { recipientRows, concentrationRows, topSenderRows, sharedIpRows } =
    queryResult;

  if (recipientRows.length === 0) {
    return {
      windowDays: safeDays,
      generatedAt: now.toISOString(),
      highVolumeRecipients: [],
      frequentRedeemers: [],
      policyNotes: [
        "Free welcome bonus points and purchased points share a single wallet balance without separate point-lot provenance.",
        "Redemption automatically excludes Sparks from currently SUSPENDED or BANNED senders and moderated/removed/admin-hidden posts.",
      ],
    };
  }

  const concentrationByUser = new Map(
    concentrationRows.map((row) => [row.recipientId, row]),
  );
  const sharedIpByUser = new Map(
    sharedIpRows.map((row) => [row.recipientId, Number(row.sharedIpSenders)]),
  );
  const topSendersByUser = new Map<
    string,
    Array<{
      senderId: string;
      senderUsername: string;
      senderStatus: string;
      senderCreatedAt: string;
      sparkCount: number;
      points: number;
      isNewAccount: boolean;
    }>
  >();

  for (const row of topSenderRows) {
    const list = topSendersByUser.get(row.recipientId) ?? [];
    list.push({
      senderId: row.senderId,
      senderUsername: row.senderUsername,
      senderStatus: row.senderStatus,
      senderCreatedAt: row.senderCreatedAt.toISOString(),
      sparkCount: Number(row.sparkCount),
      points: Number(row.points),
      isNewAccount: Boolean(row.isNewAccount),
    });
    topSendersByUser.set(row.recipientId, list);
  }

  const enriched = recipientRows.map((row) => {
    const conc = concentrationByUser.get(row.userId);
    const pointsReceivedWindow = Number(conc?.pointsReceivedWindow ?? 0);
    const newSenderPoints = Number(conc?.newSenderPoints ?? 0);
    const topSenders = topSendersByUser.get(row.userId) ?? [];
    const primarySender = topSenders[0] ?? null;
    const newSenderSharePct =
      pointsReceivedWindow > 0
        ? Math.round((newSenderPoints / pointsReceivedWindow) * 100)
        : 0;
    const topSenderSharePct =
      pointsReceivedWindow > 0 && primarySender
        ? Math.round((primarySender.points / pointsReceivedWindow) * 100)
        : 0;
    const sharedIpSenders = sharedIpByUser.get(row.userId) ?? 0;
    const excludedBadSenders = Number(conc?.excludedBadSenders ?? 0);
    const redemptions24h = Number(row.redemptions24h);
    const redeemedPointsWindow = Number(row.redeemedPointsWindow);

    const riskFlags: string[] = [];
    if (redeemedPointsWindow >= 500) riskFlags.push("HIGH_VOLUME");
    if (redemptions24h >= 3) riskFlags.push("HIGH_FREQUENCY_24H");
    if (newSenderSharePct >= 50 && newSenderPoints >= 100) {
      riskFlags.push("NEW_SENDER_CONCENTRATION");
    }
    if (
      topSenderSharePct >= 70 &&
      (conc?.distinctSendersWindow ?? 0) >= 1 &&
      pointsReceivedWindow >= 150
    ) {
      riskFlags.push("SINGLE_SENDER_CONCENTRATION");
    }
    if (sharedIpSenders >= 2) riskFlags.push("SHARED_IP_SENDERS");
    if (excludedBadSenders > 0) riskFlags.push("EXCLUDED_BAD_SENDERS");

    return {
      userId: row.userId,
      username: row.username,
      displayName: row.displayName,
      userStatus: row.userStatus,
      userCreatedAt: row.userCreatedAt.toISOString(),
      redemptions24h,
      redemptionsWindow: Number(row.redemptionsWindow),
      redeemedPointsWindow,
      totalRedeemedPoints: Number(row.totalRedeemedPoints),
      lastRedeemedAt: row.lastRedeemedAt.toISOString(),
      sparksReceivedWindow: Number(conc?.sparksReceivedWindow ?? 0),
      pointsReceivedWindow,
      distinctSendersWindow: Number(conc?.distinctSendersWindow ?? 0),
      newSenderCount: Number(conc?.newSenderCount ?? 0),
      newSenderPoints,
      newSenderSharePct,
      topSenderSharePct,
      sharedIpSenders,
      excludedBadSenders,
      riskFlags,
      topSenders,
    };
  });

  const frequentRedeemers = [...enriched]
    .filter((entry) => entry.redemptions24h > 0 || entry.redemptionsWindow >= 3)
    .sort(
      (a, b) =>
        b.redemptions24h - a.redemptions24h ||
        b.redemptionsWindow - a.redemptionsWindow ||
        b.redeemedPointsWindow - a.redeemedPointsWindow,
    )
    .slice(0, 15);

  return {
    windowDays: safeDays,
    generatedAt: now.toISOString(),
    highVolumeRecipients: enriched,
    frequentRedeemers,
    policyNotes: [
      "Free welcome bonus points and purchased points share a single wallet balance without separate point-lot provenance.",
      "Redemption automatically excludes Sparks from currently SUSPENDED or BANNED senders and moderated/removed/admin-hidden posts.",
    ],
  };
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value,
  );
}
