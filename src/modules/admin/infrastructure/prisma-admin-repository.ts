import { syncUserPremiumState } from "../../premium/application/entitlements.js";
import {
  AdPlacement,
  AuditActorType,
  CmsPageStatus,
  EmailJobStatus,
  EmailJobType,
  MatchStatus,
  MediaKind,
  MediaVisibility,
  ConversationStatus,
  MessageType,
  OutboxStatus,
  Prisma,
  PremiumBillingCycle,
  ReelReviewStatus,
  ReportStatus,
  SubscriptionStatus,
  UgcModerationState,
  UserRole,
  UserStatus,
  VerifiedBadgeOrderStatus,
  WalletTransactionType,
  type PrismaClient,
} from "@prisma/client";
import { randomUUID } from "node:crypto";

/**
 * Admin writes must not use Serializable — under outbox/feed-score load it
 * hangs, retries, and surfaces as proxy 502 while moderators wait on "Saving…".
 * Status/version checks inside each tx still prevent double-apply.
 */
const ADMIN_WRITE_TX = {
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
  maxWait: 5_000,
  timeout: 15_000,
} as const;

import {
  ensureMobileAppConfig,
  MOBILE_APP_CONFIG_ID,
} from "../../app-release/mobile-app-config.js";
import { syncCommentCountsForUser, syncPostCommentCounts } from "../../comments/infrastructure/comment-count-sync.js";
import {
  PhotoReasonRequiredError,
  removeOwnedPhoto,
} from "../application/remove-user-photo.js";
import {
  loadReportDetail,
  moderateOpenReport,
  warnUserDirectly,
} from "../../moderation/application/report-moderation.js";
import { PrismaUserRepository } from "../../users/infrastructure/prisma-user-repository.js";
import { reelRejectReasonLabel } from "../../reels/application/reel-reject-reasons.js";
import { addDays, istDateKey, istDayRange, startOfIstDay } from "../../../shared/ist-time.js";
import { enqueueReelMentions } from "../../reels/infrastructure/prisma-reel-repository.js";
import {
  ensurePaypalSettings,
  paypalIncomeReport,
  savePaypalSettings,
} from "../../payments/application/paypal-settings.js";
import {
  ensureRazorpaySettings,
  saveRazorpaySettings,
} from "../../payments/application/razorpay-settings.js";
import {
  ensureEmailSettings,
  saveEmailSettings,
} from "../../../jobs/email/email-settings.js";
import { consumerPlatformUserWhere, recentPresenceWhere, stalePresenceWhere } from "../../../shared/user-visibility.js";
import {
  creditWallet,
  debitWallet,
} from "../../rewards/infrastructure/prisma-rewards-repository.js";
import { InsufficientWalletBalanceError } from "../../rewards/application/ports/rewards-repository.js";
import { normalizeReferralCode } from "../../rewards/infrastructure/referral-code.js";

import type {
  AdminAuditLogQuery,
  AdminCommentQuery,
  AdminPage,
  AdminPostQuery,
  AdminReferralQuery,
  AdminStoryQuery,
  AdminReportQuery,
  AdminRepository,
  AdminUserEmailExportQuery,
  AdminUserEmailExportResult,
  AdminUserQuery,
  OffsetPage,
  ChangeStaffRoleData,
  ChangeUserStatusData,
  DeleteUserAccountData,
  CreateInterestTagData,
  CreateAdData,
  AdminAdQuery,
  UpdateAdPlacementConfigData,
  CreateCmsPageData,
  CreateBlogPostData,
  CreatePremiumPlanData,
  CancelSubscriptionData,
  AdminSubscriptionQuery,
  AdminAdjustWalletData,
  AdminWalletTransactionQuery,
  CreatePointPurchaseRateData,
  UpdatePointPurchaseRateData,
  DeleteCommentData,
  DeletePostData,
  DeleteStoryData,
  AdminReelQuery,
  ReviewReelData,
  UpdateReelSettingsData,
  GrantSubscriptionData,
  ResolveReportData,
  SetVerifiedBadgeData,
  SetBroadcastEnabledData,
  UpdateAdData,
  UpdateCmsPageData,
  UpdateBlogPostData,
  AdminBlogQuery,
  UpdateCommentVisibilityData,
  UpdateInterestTagData,
  UpdatePremiumPlanData,
  PremiumPlanPriceInput,
  UpdatePostVisibilityData,
  AdminEmailJobQuery,
  AdminHashtagQuery,
  AdminMatchQuery,
  AdminConversationQuery,
  DeleteAdminMessageData,
  AdminMediaQuery,
  AdminOutboxQuery,
  UpdateMediaData,
  AdminMediaUpdateResult,
  UpdateMobileAppConfigData,
  UpdatePaypalSettingsData,
  UpdateRazorpaySettingsData,
  UpdateEmailSettingsData,
  AdminPaypalIncomeRecord,
} from "../application/ports/admin-repository.js";
import {
  AdminHierarchyError,
  AdminSelfActionError,
  AdminStateConflictError,
} from "../application/ports/admin-repository.js";
import type {
  AdminAuditLogRecord,
  AdminCommentRecord,
  AdminCommentsStatsRecord,
  AdminDashboardRecord,
  AdminInterestTagRecord,
  AdminModerationActionRecord,
  AdminPostRecord,
  AdminPostsStatsRecord,
  AdminStoryRecord,
  AdminStoriesStatsRecord,
  AdminReelRecord,
  AdminPremiumPlanRecord,
  AdminPlanPriceRecord,
  AdminAdRecord,
  AdminAdPlacementConfigRecord,
  AdminAnalyticsRecord,
  AdminCmsPageRecord,
  AdminBlogPostRecord,
  AdminEmailJobRecord,
  AdminHashtagRecord,
  AdminMatchRecord,
  AdminMatchesStatsRecord,
  AdminReferralCodeLookupRecord,
  AdminReferralLeaderboardRecord,
  AdminReferralRecord,
  AdminReferralsStatsRecord,
  AdminConversationsStatsRecord,
  AdminConversationRecord,
  AdminConversationMessageRecord,
  AdminMediaContentRecord,
  AdminMediaRecord,
  AdminOutboxEventRecord,
  AdminSubscriptionRecord,
  AdminReportRecord,
  AdminUserDetailRecord,
  AdminUserRecord,
  AdminUsersStatsRecord,
  AdminVerificationStatsRecord,
  AdminWalletAdjustResultRecord,
  AdminWalletStatsRecord,
  AdminWalletTransactionRecord,
  AdminWalletUserRecord,
  AdminPointPurchaseRateRecord,
} from "../application/admin-view.js";

const adminUserSelect = {
  id: true,
  username: true,
  email: true,
  emailVerifiedAt: true,
  displayName: true,
  role: true,
  status: true,
  isVerifiedBadge: true,
  broadcastEnabled: true,
  country: true,
  profilePhotoMediaId: true,
  lastSeenAt: true,
  followerCount: true,
  followingCount: true,
  postCount: true,
  lastLoginAt: true,
  bannedAt: true,
  banReason: true,
  deletedAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.UserSelect;

const adminReportUserSelect = {
  id: true,
  username: true,
  displayName: true,
  profilePhotoMediaId: true,
} satisfies Prisma.UserSelect;

const adminReportSelect = {
  id: true,
  reporterId: true,
  targetType: true,
  reportedUserId: true,
  postId: true,
  commentId: true,
  messageId: true,
  storyId: true,
  reelId: true,
  reasonCode: true,
  details: true,
  status: true,
  resolvedAt: true,
  resolverNote: true,
  createdAt: true,
  updatedAt: true,
  reporter: { select: adminReportUserSelect },
  reportedUser: { select: adminReportUserSelect },
} satisfies Prisma.ReportSelect;

const postAdminSelect = {
  id: true,
  kind: true,
  body: true,
  likeCount: true,
  commentCount: true,
  shareCount: true,
  isHidden: true,
  moderationState: true,
  deletedAt: true,
  createdAt: true,
  author: {
    select: {
      id: true,
      username: true,
      displayName: true,
      isVerifiedBadge: true,
      profilePhotoMediaId: true,
      coverPhotoMediaId: true,
    },
  },
  media: {
    orderBy: { sortOrder: "asc" },
    take: 4,
    select: {
      mediaAsset: { select: { id: true, mimeType: true } },
    },
  },
  reports: {
    where: {
      status: { in: [ReportStatus.OPEN, ReportStatus.UNDER_REVIEW] },
    },
    select: { status: true },
  },
  _count: { select: { media: true } },
} satisfies Prisma.PostSelect;

const openReportPostFilter: Prisma.PostWhereInput = {
  reports: {
    some: {
      status: { in: [ReportStatus.OPEN, ReportStatus.UNDER_REVIEW] },
    },
  },
};

const openReportCommentFilter: Prisma.CommentWhereInput = {
  reports: {
    some: {
      status: { in: [ReportStatus.OPEN, ReportStatus.UNDER_REVIEW] },
    },
  },
};

const commentAdminSelect = {
  id: true,
  postId: true,
  parentId: true,
  depth: true,
  replyCount: true,
  body: true,
  likeCount: true,
  isHidden: true,
  moderationState: true,
  deletedAt: true,
  createdAt: true,
  author: {
    select: {
      id: true,
      username: true,
      displayName: true,
      isVerifiedBadge: true,
      profilePhotoMediaId: true,
    },
  },
  reports: {
    where: {
      status: { in: [ReportStatus.OPEN, ReportStatus.UNDER_REVIEW] },
    },
    select: { id: true },
  },
} satisfies Prisma.CommentSelect;

const storyAdminSelect = {
  id: true,
  caption: true,
  expiresAt: true,
  deletedAt: true,
  createdAt: true,
  author: {
    select: {
      id: true,
      username: true,
      displayName: true,
      isVerifiedBadge: true,
      profilePhotoMediaId: true,
    },
  },
  mediaAsset: {
    select: {
      id: true,
      mimeType: true,
    },
  },
  _count: { select: { views: true } },
} satisfies Prisma.StorySelect;

const openReportMessageFilter: Prisma.MessageWhereInput = {
  reports: {
    some: {
      status: { in: [ReportStatus.OPEN, ReportStatus.UNDER_REVIEW] },
    },
  },
};

const conversationAdminSelect = {
  id: true,
  status: true,
  matchId: true,
  createdAt: true,
  updatedAt: true,
  members: {
    select: {
      user: {
        select: {
          id: true,
          username: true,
          displayName: true,
          profilePhotoMediaId: true,
        },
      },
    },
  },
  messages: {
    orderBy: { createdAt: "desc" as const },
    take: 1,
    select: {
      body: true,
      type: true,
      createdAt: true,
      deletedForEveryoneAt: true,
    },
  },
  _count: { select: { messages: true } },
} satisfies Prisma.ConversationSelect;

function arrivalCountryWhere(country: string | null): Prisma.UserWhereInput {
  if (!country) return {};
  if (country === "Unknown") {
    return { OR: [{ country: "" }, { country: "Unknown" }] };
  }
  return { country };
}

export class PrismaAdminRepository implements AdminRepository {
  constructor(private readonly database: PrismaClient) {}

  async dashboard(now: Date): Promise<AdminDashboardRecord> {
    const dayStart = startOfIstDay(now);
    // One users scan (COUNT FILTER) + one subscriptions scan + light posts/reports
    // scalars. Skip message/comment COUNTs (pool saturation / admin 502s).
    const rows = await this.database.$queryRaw<
      Array<{
        totalUsers: number;
        dailyActiveUsers: number;
        newUsersToday: number;
        deletedUsers: number;
        totalPosts: number;
        openReports: number;
        premiumUsers: bigint;
        revenueCents: bigint;
      }>
    >`
      SELECT
        u."totalUsers",
        u."dailyActiveUsers",
        u."newUsersToday",
        u."deletedUsers",
        (
          SELECT COUNT(*)::int
          FROM posts
          WHERE "deletedAt" IS NULL
        ) AS "totalPosts",
        (
          SELECT COUNT(*)::int
          FROM reports
          WHERE status IN ('OPEN', 'UNDER_REVIEW')
        ) AS "openReports",
        c."premiumUsers",
        c."revenueCents"
      FROM (
        SELECT
          COUNT(*) FILTER (
            WHERE status <> 'DELETED'
              AND "deletedAt" IS NULL
              AND role = 'USER'
              AND "isSystemAccount" = false
          )::int AS "totalUsers",
          COUNT(*) FILTER (
            WHERE status = 'ACTIVE'
              AND "deletedAt" IS NULL
              AND role = 'USER'
              AND "isSystemAccount" = false
              AND (
                "lastSeenAt" >= ${dayStart}
                OR "lastLoginAt" >= ${dayStart}
              )
          )::int AS "dailyActiveUsers",
          COUNT(*) FILTER (
            WHERE "createdAt" >= ${dayStart}
              AND "deletedAt" IS NULL
              AND role = 'USER'
              AND "isSystemAccount" = false
          )::int AS "newUsersToday",
          COUNT(*) FILTER (
            WHERE "deletedAt" IS NOT NULL
              AND role = 'USER'
              AND "isSystemAccount" = false
          )::int AS "deletedUsers"
        FROM users
      ) u
      CROSS JOIN (
        SELECT
          COUNT(DISTINCT s."userId") FILTER (
            WHERE s.status = 'ACTIVE'
              AND s."startsAt" <= ${now}
              AND s."endsAt" > ${now}
          )::bigint AS "premiumUsers",
          COALESCE(SUM(p."priceCents") FILTER (
            WHERE s.status = 'ACTIVE'
              AND s."startsAt" <= ${now}
              AND s."endsAt" > ${now}
          ), 0)::bigint AS "revenueCents"
        FROM user_subscriptions s
        INNER JOIN premium_plans p ON p.id = s."planId"
      ) c
    `;
    const row = rows[0];
    return {
      totalUsers: Number(row?.totalUsers ?? 0),
      dailyActiveUsers: Number(row?.dailyActiveUsers ?? 0),
      newUsersToday: Number(row?.newUsersToday ?? 0),
      deletedUsers: Number(row?.deletedUsers ?? 0),
      totalPosts: Number(row?.totalPosts ?? 0),
      totalComments: 0,
      totalMessages: 0,
      openReports: Number(row?.openReports ?? 0),
      premiumUsers: Number(row?.premiumUsers ?? 0),
      revenueCents: Number(row?.revenueCents ?? 0),
    };
  }

  async navBadges(): Promise<{
    openReports: number;
    pendingVerification: number;
    openSupportTickets: number;
  }> {
    // pendingVerification used to COUNT almost every active user (isVerifiedBadge
    // false). That saturated the pool on every shell load. Use open verified-badge
    // orders as the real "needs attention" queue instead.
    const [openReports, pendingVerification, openSupportTickets] =
      await Promise.all([
        this.database.report.count({
          where: {
            status: { in: [ReportStatus.OPEN, ReportStatus.UNDER_REVIEW] },
          },
        }),
        this.database.verifiedBadgeOrder.count({
          where: { status: VerifiedBadgeOrderStatus.PENDING },
        }),
        this.database.supportTicket.count({
          where: {
            status: { in: ["OPEN", "WAITING_STAFF"] },
          },
        }),
      ]);
    return { openReports, pendingVerification, openSupportTickets };
  }

  async usersStats(now: Date): Promise<AdminUsersStatsRecord> {
    const dayStart = startOfIstDay(now);
    const onlineSince = new Date(now.getTime() - 15 * 60 * 1000);
    const quietSince = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);

    // Single scan of users + one reports subquery. Metric definitions match the
    // previous multi-COUNT implementation (including suspended = all statuses).
    const rows = await this.database.$queryRaw<
      Array<{
        totalUsers: number;
        verifiedUsers: number;
        onlineNow: number;
        activeToday: number;
        quiet14d: number;
        newUsersToday: number;
        maleUsers: number;
        femaleUsers: number;
        suspendedUsers: number;
        deletedUsers: number;
        reportedUsers: number;
      }>
    >`
      SELECT
        COUNT(*) FILTER (
          WHERE "deletedAt" IS NULL
            AND status <> 'DELETED'
            AND role = 'USER'
            AND "isSystemAccount" = false
        )::int AS "totalUsers",
        COUNT(*) FILTER (
          WHERE "deletedAt" IS NULL
            AND status <> 'DELETED'
            AND role = 'USER'
            AND "isSystemAccount" = false
            AND "isVerifiedBadge" = true
        )::int AS "verifiedUsers",
        COUNT(*) FILTER (
          WHERE "deletedAt" IS NULL
            AND status <> 'DELETED'
            AND role = 'USER'
            AND "isSystemAccount" = false
            AND "lastSeenAt" >= ${onlineSince}
        )::int AS "onlineNow",
        COUNT(*) FILTER (
          WHERE "deletedAt" IS NULL
            AND status <> 'DELETED'
            AND role = 'USER'
            AND "isSystemAccount" = false
            AND (
              "lastSeenAt" >= ${dayStart}
              OR "lastLoginAt" >= ${dayStart}
            )
        )::int AS "activeToday",
        COUNT(*) FILTER (
          WHERE "deletedAt" IS NULL
            AND status = 'ACTIVE'
            AND role = 'USER'
            AND "isSystemAccount" = false
            AND ("lastSeenAt" IS NULL OR "lastSeenAt" < ${quietSince})
            AND ("lastLoginAt" IS NULL OR "lastLoginAt" < ${quietSince})
        )::int AS "quiet14d",
        COUNT(*) FILTER (
          WHERE "deletedAt" IS NULL
            AND status <> 'DELETED'
            AND role = 'USER'
            AND "isSystemAccount" = false
            AND "createdAt" >= ${dayStart}
        )::int AS "newUsersToday",
        COUNT(*) FILTER (
          WHERE "deletedAt" IS NULL
            AND status <> 'DELETED'
            AND role = 'USER'
            AND "isSystemAccount" = false
            AND gender = 'MALE'
        )::int AS "maleUsers",
        COUNT(*) FILTER (
          WHERE "deletedAt" IS NULL
            AND status <> 'DELETED'
            AND role = 'USER'
            AND "isSystemAccount" = false
            AND gender = 'FEMALE'
        )::int AS "femaleUsers",
        COUNT(*) FILTER (
          WHERE status = 'SUSPENDED'
        )::int AS "suspendedUsers",
        COUNT(*) FILTER (
          WHERE "deletedAt" IS NOT NULL
            AND role = 'USER'
            AND "isSystemAccount" = false
        )::int AS "deletedUsers",
        (
          SELECT COUNT(*)::int
          FROM reports
          WHERE status IN ('OPEN', 'UNDER_REVIEW')
            AND "reportedUserId" IS NOT NULL
        ) AS "reportedUsers"
      FROM users
    `;

    const row = rows[0];
    return {
      totalUsers: Number(row?.totalUsers ?? 0),
      verifiedUsers: Number(row?.verifiedUsers ?? 0),
      onlineNow: Number(row?.onlineNow ?? 0),
      activeToday: Number(row?.activeToday ?? 0),
      quiet14d: Number(row?.quiet14d ?? 0),
      newUsersToday: Number(row?.newUsersToday ?? 0),
      maleUsers: Number(row?.maleUsers ?? 0),
      femaleUsers: Number(row?.femaleUsers ?? 0),
      suspendedUsers: Number(row?.suspendedUsers ?? 0),
      reportedUsers: Number(row?.reportedUsers ?? 0),
      deletedUsers: Number(row?.deletedUsers ?? 0),
    };
  }

  async userArrivals(now: Date, days: number): Promise<{
    timezone: "Asia/Kolkata";
    days: number;
    total: number;
    items: Array<{
      date: string;
      count: number;
      firstAt: Date | null;
      lastAt: Date | null;
    }>;
  }> {
    const span = Math.min(90, Math.max(1, days));
    const start = addDays(startOfIstDay(now), -(span - 1));
    const rows = await this.database.$queryRaw<
      Array<{ day: string; count: number; firstAt: Date | null; lastAt: Date | null }>
    >`
      SELECT to_char(("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS day,
             COUNT(*)::int AS count,
             MIN("createdAt") AS "firstAt",
             MAX("createdAt") AS "lastAt"
      FROM users
      WHERE "createdAt" >= ${start}
        AND role::text = 'USER'
        AND "isSystemAccount" = false
      GROUP BY 1
    `;
    const byDay = new Map(
      rows.map((row) => [
        String(row.day).slice(0, 10),
        {
          count: Number(row.count),
          firstAt: row.firstAt,
          lastAt: row.lastAt,
        },
      ]),
    );
    const items = Array.from({ length: span }, (_, index) => {
      const date = istDateKey(addDays(start, span - 1 - index));
      const row = byDay.get(date);
      return {
        date,
        count: row?.count ?? 0,
        firstAt: row?.firstAt ?? null,
        lastAt: row?.lastAt ?? null,
      };
    });
    return {
      timezone: "Asia/Kolkata",
      days: span,
      total: items.reduce((sum, item) => sum + item.count, 0),
      items,
    };
  }

  async userArrivalsOn(
    dateKey: string,
    pageInput: number,
    country?: string,
  ): Promise<{
    date: string;
    timezone: "Asia/Kolkata";
    count: number;
    total: number;
    country: string | null;
    page: number;
    pageSize: number;
    pages: number;
    hours: Array<{ hour: number; count: number }>;
    countries: Array<{ country: string; count: number }>;
    users: Array<{
      id: string;
      username: string;
      displayName: string | null;
      createdAt: Date;
      country: string;
      status: UserStatus;
      deletedAt: Date | null;
    }>;
  } | null> {
    const range = istDayRange(dateKey);
    if (!range) return null;
    const pageSize = 100;
    const dayWhere = {
      createdAt: { gte: range.start, lt: range.end },
      role: UserRole.USER,
      isSystemAccount: false,
    };
    const selectedCountry = country?.trim() || null;
    const where = {
      ...dayWhere,
      ...arrivalCountryWhere(selectedCountry),
    };
    const [total, count, countryRows, hourRows] = await Promise.all([
      this.database.user.count({ where: dayWhere }),
      this.database.user.count({ where }),
      this.database.$queryRaw<Array<{ country: string; count: number }>>`
        SELECT CASE
                 WHEN btrim("country") = '' THEN 'Unknown'
                 ELSE btrim("country")
               END AS country,
               COUNT(*)::int AS count
        FROM users
        WHERE "createdAt" >= ${range.start}
          AND "createdAt" < ${range.end}
          AND role::text = 'USER'
          AND "isSystemAccount" = false
        GROUP BY 1
        ORDER BY count DESC, country ASC
      `,
      this.database.$queryRaw<Array<{ hour: number; count: number }>>`
        SELECT EXTRACT(HOUR FROM ("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')::int AS hour,
               COUNT(*)::int AS count
        FROM users
        WHERE "createdAt" >= ${range.start}
          AND "createdAt" < ${range.end}
          AND role::text = 'USER'
          AND "isSystemAccount" = false
        GROUP BY 1
        ORDER BY 1
      `,
    ]);
    const pages = Math.max(1, Math.ceil(count / pageSize));
    const page = Math.min(Math.max(1, pageInput), pages);
    const users = await this.database.user.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        id: true,
        username: true,
        displayName: true,
        createdAt: true,
        country: true,
        status: true,
        deletedAt: true,
      },
    });
    const hourCounts = new Map(hourRows.map((row) => [Number(row.hour), Number(row.count)]));
    return {
      date: dateKey,
      timezone: "Asia/Kolkata",
      count,
      total,
      country: selectedCountry,
      page,
      pageSize,
      pages,
      hours: Array.from({ length: 24 }, (_, hour) => ({
        hour,
        count: hourCounts.get(hour) ?? 0,
      })),
      countries: countryRows.map((row) => ({
        country: String(row.country),
        count: Number(row.count),
      })),
      users,
    };
  }

  async verificationStats(): Promise<AdminVerificationStatsRecord> {
    const activeWhere = {
      deletedAt: null,
      status: UserStatus.ACTIVE,
      ...consumerPlatformUserWhere(),
    } as const;

    const [totalActive, pendingBadge, verifiedBadge, emailUnverified] = await Promise.all([
      this.database.user.count({ where: activeWhere }),
      this.database.user.count({
        where: { ...activeWhere, isVerifiedBadge: false },
      }),
      this.database.user.count({
        where: { ...activeWhere, isVerifiedBadge: true },
      }),
      this.database.user.count({
        where: { ...activeWhere, emailVerifiedAt: null },
      }),
    ]);

    return {
      totalActive,
      pendingBadge,
      verifiedBadge,
      emailUnverified,
    };
  }

  async listUsers(
    query: AdminUserQuery,
  ): Promise<AdminPage<AdminUserRecord>> {
    const now = Date.now();
    const activityWhere = activityFilterWhere(query.activity, now);
    const where: Prisma.UserWhereInput = {
      AND: [
        consumerPlatformUserWhere(),
        query.status ? { status: query.status } : {},
        query.verified !== undefined ? { isVerifiedBadge: query.verified } : {},
        query.online || query.activity === "online"
          ? { lastSeenAt: { gte: new Date(now - 15 * 60 * 1000) } }
          : {},
        activityWhere,
        query.reported
          ? {
              reportsAgainst: {
                some: {
                  status: { in: [ReportStatus.OPEN, ReportStatus.UNDER_REVIEW] },
                },
              },
            }
          : {},
        query.emailVerified === true
          ? { emailVerifiedAt: { not: null } }
          : query.emailVerified === false
            ? { emailVerifiedAt: null }
            : {},
        query.q
          ? {
              OR: [
                { username: { contains: query.q, mode: "insensitive" } },
                { email: { contains: query.q, mode: "insensitive" } },
                { displayName: { contains: query.q, mode: "insensitive" } },
              ],
            }
          : {},
      ],
    };
    const staleFirst =
      query.activity === "quiet" || query.activity === "dormant";
    const recentFirst =
      query.activity === "online" ||
      query.activity === "today" ||
      query.activity === "week" ||
      Boolean(query.online);
    const orderBy: Prisma.UserOrderByWithRelationInput[] = recentFirst
      ? [{ lastSeenAt: { sort: "desc", nulls: "last" } }, { id: "desc" }]
      : staleFirst
        ? [{ lastSeenAt: { sort: "asc", nulls: "first" } }, { id: "asc" }]
        : [{ createdAt: "desc" }, { id: "desc" }];
    const [items, total] = await this.database.$transaction([
      this.database.user.findMany({
        where,
        orderBy,
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        select: adminUserSelect,
      }),
      this.database.user.count({ where }),
    ]);
    return { items, total };
  }

  async exportUserEmails(
    query: AdminUserEmailExportQuery,
  ): Promise<AdminUserEmailExportResult> {
    const batchSize = 1_000;
    const maxRows = 50_000;
    const cutoff = new Date(
      Date.now() - query.inactiveDays * 24 * 60 * 60 * 1_000,
    );
    const where: Prisma.UserWhereInput = {
      AND: [
        consumerPlatformUserWhere(),
        { status: UserStatus.ACTIVE, deletedAt: null },
        query.emailVerified === true
          ? { emailVerifiedAt: { not: null } }
          : query.emailVerified === false
            ? { emailVerifiedAt: null }
            : {},
        query.audience === "inactive" ? stalePresenceWhere(cutoff) : {},
      ],
    };

    const header = [
      "email",
      "username",
      "displayName",
      "country",
      "status",
      "emailVerified",
      "createdAt",
      "lastSeenAt",
      "lastLoginAt",
      "postCount",
    ];
    const lines = [header.map(csvCell).join(",")];
    let cursor: string | undefined;
    let count = 0;
    let truncated = false;

    while (count < maxRows) {
      const take = Math.min(batchSize, maxRows - count);
      const rows = await this.database.user.findMany({
        where,
        orderBy: { id: "asc" },
        take,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
        select: {
          id: true,
          email: true,
          username: true,
          displayName: true,
          country: true,
          status: true,
          emailVerifiedAt: true,
          createdAt: true,
          lastSeenAt: true,
          lastLoginAt: true,
          postCount: true,
        },
      });
      if (rows.length === 0) break;
      for (const row of rows) {
        lines.push(
          [
            csvCell(row.email),
            csvCell(row.username),
            csvCell(row.displayName),
            csvCell(row.country),
            csvCell(row.status),
            csvCell(row.emailVerifiedAt ? "true" : "false"),
            csvCell(row.createdAt.toISOString()),
            csvCell(row.lastSeenAt?.toISOString() ?? ""),
            csvCell(row.lastLoginAt?.toISOString() ?? ""),
            csvCell(String(row.postCount)),
          ].join(","),
        );
      }
      count += rows.length;
      cursor = rows[rows.length - 1]?.id;
      if (rows.length < take) break;
      if (count >= maxRows) {
        truncated = true;
        break;
      }
    }

    await this.database.auditLog.create({
      data: {
        actorType: AuditActorType.ADMIN,
        actorUserId: query.actorId,
        action: "admin.users.emails_exported",
        resourceType: "user",
        resourceId: query.actorId,
        metadata: {
          count,
          audience: query.audience,
          inactiveDays: query.audience === "inactive" ? query.inactiveDays : null,
          emailVerified: query.emailVerified ?? null,
          truncated,
        } as Prisma.InputJsonValue,
      },
    });

    return {
      csv: `\uFEFF${lines.join("\n")}\n`,
      count,
      truncated,
    };
  }

  async getUserById(userId: string): Promise<AdminUserDetailRecord | null> {
    const user = await this.database.user.findUnique({
      where: { id: userId },
      select: {
        ...adminUserSelect,
        bio: true,
        country: true,
        gender: true,
        ageRange: true,
        isPrivateAccount: true,
        lastSeenAt: true,
      },
    });
    if (!user) return null;
    const [reportsAgainstCount, openReportsAgainstCount] = await Promise.all([
      this.database.report.count({ where: { reportedUserId: userId } }),
      this.database.report.count({
        where: {
          reportedUserId: userId,
          status: { in: [ReportStatus.OPEN, ReportStatus.UNDER_REVIEW] },
        },
      }),
    ]);
    return { ...user, reportsAgainstCount, openReportsAgainstCount };
  }

  async listUserModerationHistory(
    userId: string,
    query: { page: number; pageSize: number },
  ): Promise<AdminPage<AdminModerationActionRecord>> {
    const where = { targetUserId: userId };
    const [items, total] = await this.database.$transaction([
      this.database.moderationAction.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        select: {
          id: true,
          actorId: true,
          actionCode: true,
          note: true,
          createdAt: true,
          actor: { select: { username: true } },
        },
      }),
      this.database.moderationAction.count({ where }),
    ]);
    return {
      items: items.map((item) => ({
        id: item.id,
        actorId: item.actorId,
        actorUsername: item.actor.username,
        actionCode: item.actionCode,
        note: item.note,
        createdAt: item.createdAt,
      })),
      total,
    };
  }

  changeUserStatus(
    data: ChangeUserStatusData,
  ): Promise<AdminUserRecord | null> {
    return this.database.$transaction(
      async (transaction) => {
        const [actor, target] = await Promise.all([
          transaction.user.findFirst({
            where: {
              id: data.actorId,
              status: UserStatus.ACTIVE,
              role: { in: [UserRole.ADMIN, UserRole.SUPER_ADMIN] },
            },
            select: { id: true, role: true },
          }),
          transaction.user.findUnique({
            where: { id: data.targetUserId },
            select: { id: true, role: true, status: true },
          }),
        ]);
        if (!actor) throw new AdminHierarchyError();
        if (!target) return null;
        if (actor.id === target.id) throw new AdminSelfActionError();
        if (roleRank(target.role) >= roleRank(actor.role)) {
          throw new AdminHierarchyError();
        }
        if (
          target.status === UserStatus.PENDING_DELETION ||
          target.status === UserStatus.DELETED
        ) {
          throw new AdminStateConflictError();
        }
        if (target.status === data.status) {
          throw new AdminStateConflictError();
        }

        const now = new Date();
        const actionCode = statusActionCode(data.status);
        const updated = await transaction.user.update({
          where: { id: target.id },
          data: {
            status: data.status,
            // Timestamp for both ban and suspension (admin + inactivity job).
            bannedAt:
              data.status === UserStatus.BANNED ||
              data.status === UserStatus.SUSPENDED
                ? now
                : null,
            banReason:
              data.status === UserStatus.ACTIVE ? null : data.reason,
          },
          select: adminUserSelect,
        });
        if (data.status !== UserStatus.ACTIVE) {
          await transaction.refreshSession.updateMany({
            where: { userId: target.id, revokedAt: null },
            data: { revokedAt: now },
          });
        }
        if (
          data.status === UserStatus.ACTIVE ||
          target.status === UserStatus.ACTIVE
        ) {
          await syncCommentCountsForUser(transaction, target.id);
        }
        await transaction.moderationAction.create({
          data: {
            actorId: actor.id,
            targetUserId: target.id,
            actionCode,
            note: data.reason,
            metadata: {
              previousStatus: target.status,
              newStatus: data.status,
            },
          },
        });
        await transaction.auditLog.create({
          data: {
            actorType: AuditActorType.ADMIN,
            actorUserId: actor.id,
            action: "admin.user.status_changed",
            resourceType: "user",
            resourceId: target.id,
            metadata: {
              previousStatus: target.status,
              newStatus: data.status,
              actionCode,
            },
          },
        });
        return updated;
      },
      ADMIN_WRITE_TX,
    );
  }

  async deleteUserAccount(
    data: DeleteUserAccountData,
  ): Promise<AdminUserRecord | null> {
    const actor = await this.database.user.findFirst({
      where: {
        id: data.actorId,
        status: UserStatus.ACTIVE,
        role: { in: [UserRole.ADMIN, UserRole.SUPER_ADMIN] },
      },
      select: { id: true, role: true },
    });
    if (!actor) throw new AdminHierarchyError();

    const target = await this.database.user.findUnique({
      where: { id: data.targetUserId },
      select: {
        id: true,
        role: true,
        status: true,
        username: true,
        deletedAt: true,
        isSystemAccount: true,
      },
    });
    if (!target) return null;
    if (actor.id === target.id) throw new AdminSelfActionError();
    if (target.isSystemAccount) throw new AdminHierarchyError();
    if (roleRank(target.role) >= roleRank(actor.role)) {
      throw new AdminHierarchyError();
    }
    if (
      target.deletedAt != null ||
      target.status === UserStatus.PENDING_DELETION ||
      target.status === UserStatus.DELETED
    ) {
      throw new AdminStateConflictError();
    }

    const now = new Date();
    // Same wipe pipeline as self-serve delete (posts hidden, sessions revoked, PII cleared).
    const users = new PrismaUserRepository(this.database);
    await users.softDelete(target.id, now);

    await this.database.$transaction(
      async (transaction) => {
        await transaction.moderationAction.create({
          data: {
            actorId: actor.id,
            targetUserId: target.id,
            actionCode: "USER_ACCOUNT_DELETED",
            note: data.reason,
            metadata: {
              previousStatus: target.status,
              newStatus: UserStatus.PENDING_DELETION,
              source: "admin",
            },
          },
        });
        await transaction.auditLog.create({
          data: {
            actorType: AuditActorType.ADMIN,
            actorUserId: actor.id,
            action: "admin.user.account_deleted",
            resourceType: "user",
            resourceId: target.id,
            metadata: {
              previousStatus: target.status,
              newStatus: UserStatus.PENDING_DELETION,
              actionCode: "USER_ACCOUNT_DELETED",
              username: target.username,
            },
          },
        });
      },
      ADMIN_WRITE_TX,
    );

    return this.database.user.findUnique({
      where: { id: target.id },
      select: adminUserSelect,
    });
  }

  async listReports(
    query: AdminReportQuery,
  ): Promise<AdminPage<AdminReportRecord>> {
    const where: Prisma.ReportWhereInput = query.status
      ? { status: query.status }
      : {};
    const [items, total] = await this.database.$transaction([
      this.database.report.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        select: adminReportSelect,
      }),
      this.database.report.count({ where }),
    ]);
    return { items, total };
  }

  resolveReport(
    data: ResolveReportData,
  ): Promise<AdminReportRecord | null> {
    return this.database.$transaction(
      async (transaction) => {
        const actor = await transaction.user.findFirst({
          where: {
            id: data.actorId,
            status: UserStatus.ACTIVE,
            role: {
              in: [
                UserRole.MODERATOR,
                UserRole.ADMIN,
                UserRole.SUPER_ADMIN,
              ],
            },
          },
          select: { id: true },
        });
        if (!actor) throw new AdminHierarchyError();
        const report = await transaction.report.findUnique({
          where: { id: data.reportId },
          select: {
            id: true,
            status: true,
            reportedUserId: true,
          },
        });
        if (!report) return null;
        if (
          report.status !== ReportStatus.OPEN &&
          report.status !== ReportStatus.UNDER_REVIEW
        ) {
          throw new AdminStateConflictError();
        }

        const status =
          data.resolution === "resolved"
            ? ReportStatus.RESOLVED
            : ReportStatus.DISMISSED;
        const actionCode =
          data.actionCode ??
          (status === ReportStatus.RESOLVED
            ? "REPORT_RESOLVED"
            : "REPORT_DISMISSED");
        const updated = await transaction.report.update({
          where: { id: report.id },
          data: {
            status,
            resolvedAt: new Date(),
            resolverNote: data.note,
          },
          select: adminReportSelect,
        });
        await transaction.moderationAction.create({
          data: {
            actorId: actor.id,
            targetUserId: report.reportedUserId,
            reportId: report.id,
            actionCode,
            note: data.note,
            metadata: { resolution: data.resolution },
          },
        });
        await transaction.auditLog.create({
          data: {
            actorType: AuditActorType.ADMIN,
            actorUserId: actor.id,
            action: "admin.report.resolved",
            resourceType: "report",
            resourceId: report.id,
            metadata: { resolution: data.resolution, actionCode },
          },
        });
        return updated;
      },
      ADMIN_WRITE_TX,
    );
  }

  warnUser(data: {
    actorId: string;
    userId: string;
    reasonCode: string;
    note: string | null;
  }): Promise<object | null> {
    return this.database.$transaction(async (transaction) => {
      const actor = await transaction.user.findFirst({
        where: {
          id: data.actorId,
          status: UserStatus.ACTIVE,
          role: {
            in: [UserRole.MODERATOR, UserRole.ADMIN, UserRole.SUPER_ADMIN],
          },
        },
        select: { id: true },
      });
      if (!actor) throw new AdminHierarchyError();
      return warnUserDirectly(transaction, {
        actorId: actor.id,
        userId: data.userId,
        reasonCode: data.reasonCode,
        note: data.note,
      });
    });
  }

  async listUserPhotos(userId: string): Promise<object | null> {
    const user = await this.database.user.findUnique({
      where: { id: userId },
      select: { id: true, profilePhotoMediaId: true, coverPhotoMediaId: true },
    });
    if (!user) return null;
    const photos = await this.database.mediaAsset.findMany({
      where: {
        ownerUserId: userId,
        deletedAt: null,
        kind: { not: MediaKind.CHAT_IMAGE },
        mimeType: { startsWith: "image/" },
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 80,
      select: { id: true, kind: true, mimeType: true, createdAt: true },
    });
    const listed = new Set(photos.map((photo) => photo.id));
    const missingIds = [user.profilePhotoMediaId, user.coverPhotoMediaId].filter(
      (id): id is string => id != null && !listed.has(id),
    );
    const pinned =
      missingIds.length === 0
        ? []
        : await this.database.mediaAsset.findMany({
            where: {
              id: { in: missingIds },
              ownerUserId: userId,
              deletedAt: null,
              kind: { not: MediaKind.CHAT_IMAGE },
            },
            select: { id: true, kind: true, mimeType: true, createdAt: true },
          });
    const items = [...pinned, ...photos];
    return {
      items: items.map((photo) => ({
        id: photo.id,
        kind: photo.kind,
        mimeType: photo.mimeType,
        createdAt: photo.createdAt.toISOString(),
        isCurrentProfile: photo.id === user.profilePhotoMediaId,
        isCurrentCover: photo.id === user.coverPhotoMediaId,
      })),
    };
  }

  removeUserPhoto(data: {
    actorId: string;
    userId: string;
    mediaId: string;
    reason: string;
  }): Promise<object | null> {
    return this.database.$transaction(async (transaction) => {
      const actor = await transaction.user.findFirst({
        where: {
          id: data.actorId,
          status: UserStatus.ACTIVE,
          role: {
            in: [UserRole.MODERATOR, UserRole.ADMIN, UserRole.SUPER_ADMIN],
          },
        },
        select: { id: true },
      });
      if (!actor) throw new AdminHierarchyError();
      const removed = await removeOwnedPhoto(transaction, {
        actorId: actor.id,
        userId: data.userId,
        mediaId: data.mediaId,
        reason: data.reason,
      });
      return removed;
    });
  }

  getReportDetail(reportId: string): Promise<object | null> {
    return loadReportDetail(this.database, reportId);
  }

  moderateReport(data: {
    actorId: string;
    reportId: string;
    action:
      | "DISMISS"
      | "WARN"
      | "REMOVE"
      | "REMOVE_AND_WARN"
      | "RESTRICT"
      | "SUSPEND";
    reasonCode?: string | undefined;
    note: string | null;
    removeProfileMedia?: boolean | undefined;
  }): Promise<object | null> {
    // ReadCommitted: Serializable was aborting / hanging under worker+KPI load
    // (admin "Saving…" → proxy 502). Status check inside still prevents double-apply.
    return this.database.$transaction(
      async (transaction) => {
        const actor = await transaction.user.findFirst({
          where: {
            id: data.actorId,
            status: UserStatus.ACTIVE,
            role: {
              in: [UserRole.MODERATOR, UserRole.ADMIN, UserRole.SUPER_ADMIN],
            },
          },
          select: { id: true },
        });
        if (!actor) throw new AdminHierarchyError();
        return moderateOpenReport(transaction, {
          actorId: actor.id,
          reportId: data.reportId,
          action: data.action,
          reasonCode: data.reasonCode ?? "",
          note: data.note,
          removeProfileMedia: data.removeProfileMedia === true,
        });
      },
      ADMIN_WRITE_TX,
    );
  }

  async listPosts(
    query: AdminPostQuery,
  ): Promise<AdminPage<AdminPostRecord>> {
    const bucket = query.bucket ?? "all";
    const where: Prisma.PostWhereInput = {
      ...(query.q
        ? {
            OR: [
              { body: { contains: query.q, mode: "insensitive" } },
              ...(isUuid(query.q) ? [{ id: query.q }] : []),
              {
                author: {
                  username: { contains: query.q, mode: "insensitive" },
                },
              },
              {
                author: {
                  displayName: { contains: query.q, mode: "insensitive" },
                },
              },
            ],
          }
        : {}),
      ...(query.createdFrom || query.createdTo
        ? {
            createdAt: {
              ...(query.createdFrom ? { gte: query.createdFrom } : {}),
              ...(query.createdTo ? { lte: query.createdTo } : {}),
            },
          }
        : {}),
      ...(query.mediaKind === "text"
        ? { media: { none: {} }, body: { not: null } }
        : query.mediaKind === "image"
          ? {
              media: {
                some: { mediaAsset: { mimeType: { startsWith: "image/" } } },
              },
            }
          : query.mediaKind === "video"
            ? {
                media: {
                  some: { mediaAsset: { mimeType: { startsWith: "video/" } } },
                },
              }
            : query.mediaKind === "audio"
              ? {
                  media: {
                    some: { mediaAsset: { mimeType: { startsWith: "audio/" } } },
                  },
                }
              : {}),
    };

    if (bucket === "removed") {
      where.deletedAt = { not: null };
    } else {
      where.deletedAt = null;
      if (bucket === "reported") {
        Object.assign(where, openReportPostFilter);
      } else if (bucket === "pending") {
        where.OR = [
          { reports: { some: { status: ReportStatus.UNDER_REVIEW } } },
          { moderationState: UgcModerationState.PENDING },
        ];
      } else if (bucket === "hidden") {
        where.isHidden = true;
      } else if (query.hidden !== undefined) {
        where.isHidden = query.hidden;
      }
    }

    if (query.includeDeleted && bucket !== "removed") {
      delete where.deletedAt;
    }

    const [rows, total] = await this.database.$transaction([
      this.database.post.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        select: postAdminSelect,
      }),
      this.database.post.count({ where }),
    ]);
    return {
      items: rows.map((post) => mapAdminPost(post)),
      total,
    };
  }

  async postsStats(): Promise<AdminPostsStatsRecord> {
    const [totalPosts, approvedPosts, reportedPosts, pendingReviewPosts, hiddenPosts, removedPosts] =
      await Promise.all([
        this.database.post.count({ where: { deletedAt: null } }),
        this.database.post.count({
          where: { deletedAt: null, isHidden: false },
        }),
        this.database.post.count({
          where: { deletedAt: null, ...openReportPostFilter },
        }),
        this.database.post.count({
          where: {
            deletedAt: null,
            OR: [
              { reports: { some: { status: ReportStatus.UNDER_REVIEW } } },
              { moderationState: UgcModerationState.PENDING },
            ],
          },
        }),
        this.database.post.count({
          where: { deletedAt: null, isHidden: true },
        }),
        this.database.post.count({ where: { deletedAt: { not: null } } }),
      ]);

    return {
      totalPosts,
      approvedPosts,
      reportedPosts,
      pendingReviewPosts,
      hiddenPosts,
      removedPosts,
    };
  }

  updatePostVisibility(
    data: UpdatePostVisibilityData,
  ): Promise<AdminPostRecord | null> {
    return this.mutatePost(data.actorId, data.postId, async (transaction, post) => {
      if (post.isHidden === data.isHidden) {
        throw new AdminStateConflictError();
      }
      const updated = await transaction.post.update({
        where: { id: post.id },
        data: {
          isHidden: data.isHidden,
          ...(!data.isHidden
            ? {
                moderationState: UgcModerationState.APPROVED,
                moderationReason: null,
                moderatedAt: new Date(),
              }
            : {}),
        },
        select: postAdminSelect,
      });
      if (!data.isHidden) {
        const attachments = await transaction.postMedia.findMany({
          where: { postId: post.id },
          select: { mediaAssetId: true },
        });
        if (attachments.length > 0) {
          await transaction.mediaAsset.updateMany({
            where: { id: { in: attachments.map((a) => a.mediaAssetId) } },
            data: { visibility: MediaVisibility.PUBLIC },
          });
        }
      }
      const actionCode = data.isHidden ? "POST_HIDDEN" : "POST_UNHIDDEN";
      await transaction.moderationAction.create({
        data: {
          actorId: data.actorId,
          targetUserId: post.authorId,
          actionCode,
          note: data.note ?? null,
          metadata: { postId: post.id, isHidden: data.isHidden },
        },
      });
      await transaction.auditLog.create({
        data: {
          actorType: AuditActorType.ADMIN,
          actorUserId: data.actorId,
          action: "admin.post.visibility_changed",
          resourceType: "post",
          resourceId: post.id,
          metadata: { isHidden: data.isHidden, actionCode },
        },
      });
      return mapAdminPost(updated);
    });
  }

  deletePost(data: DeletePostData): Promise<AdminPostRecord | null> {
    return this.mutatePost(data.actorId, data.postId, async (transaction, post) => {
      if (post.deletedAt) throw new AdminStateConflictError();
      const now = new Date();
      const updated = await transaction.post.update({
        where: { id: post.id },
        data: { deletedAt: now, isHidden: true },
        select: postAdminSelect,
      });
      await transaction.moderationAction.create({
        data: {
          actorId: data.actorId,
          targetUserId: post.authorId,
          actionCode: "POST_DELETED",
          note: data.note ?? null,
          metadata: { postId: post.id },
        },
      });
      await transaction.auditLog.create({
        data: {
          actorType: AuditActorType.ADMIN,
          actorUserId: data.actorId,
          action: "admin.post.deleted",
          resourceType: "post",
          resourceId: post.id,
          metadata: { actionCode: "POST_DELETED" },
        },
      });
      if (data.removeProfileMedia && data.reason?.trim()) {
        const owner = await transaction.user.findUnique({
          where: { id: post.authorId },
          select: { profilePhotoMediaId: true, coverPhotoMediaId: true },
        });
        const attachments = await transaction.postMedia.findMany({
          where: { postId: post.id },
          select: { mediaAssetId: true },
        });
        const targets = attachments
          .map((row) => row.mediaAssetId)
          .filter(
            (mediaId) =>
              mediaId === owner?.profilePhotoMediaId ||
              mediaId === owner?.coverPhotoMediaId,
          );
        for (const mediaId of targets) {
          await removeOwnedPhoto(transaction, {
            actorId: data.actorId,
            userId: post.authorId,
            mediaId,
            reason: data.reason.trim(),
            now,
          });
        }
      }
      return mapAdminPost(updated);
    });
  }

  async listStories(
    query: AdminStoryQuery,
  ): Promise<AdminPage<AdminStoryRecord>> {
    const now = new Date();
    const bucket = query.bucket ?? "all";
    const where: Prisma.StoryWhereInput = {
      ...(query.q
        ? {
            OR: [
              { caption: { contains: query.q, mode: "insensitive" } },
              ...(isUuid(query.q) ? [{ id: query.q }] : []),
              {
                author: {
                  username: { contains: query.q, mode: "insensitive" },
                },
              },
              {
                author: {
                  displayName: { contains: query.q, mode: "insensitive" },
                },
              },
            ],
          }
        : {}),
      ...(query.createdFrom || query.createdTo
        ? {
            createdAt: {
              ...(query.createdFrom ? { gte: query.createdFrom } : {}),
              ...(query.createdTo ? { lte: query.createdTo } : {}),
            },
          }
        : {}),
    };

    if (bucket === "removed") {
      where.deletedAt = { not: null };
    } else if (bucket === "active") {
      where.deletedAt = null;
      where.isHidden = false;
      where.moderationState = UgcModerationState.APPROVED;
      where.expiresAt = { gt: now };
    } else if (bucket === "expired") {
      where.deletedAt = null;
      where.expiresAt = { lte: now };
    } else {
      where.deletedAt = null;
    }

    const [rows, total] = await this.database.$transaction([
      this.database.story.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        select: storyAdminSelect,
      }),
      this.database.story.count({ where }),
    ]);
    return {
      items: rows.map((story) => mapAdminStory(story)),
      total,
    };
  }

  async storiesStats(now: Date): Promise<AdminStoriesStatsRecord> {
    const notDeleted = { deletedAt: null };
    // Skip full-table storyView.count — expensive and not needed for queue UI.
    const [totalStories, activeStories, expiredStories, removedStories] =
      await Promise.all([
        this.database.story.count({ where: notDeleted }),
        this.database.story.count({
          where: {
            ...notDeleted,
            isHidden: false,
            moderationState: UgcModerationState.APPROVED,
            expiresAt: { gt: now },
          },
        }),
        this.database.story.count({
          where: { ...notDeleted, expiresAt: { lte: now } },
        }),
        this.database.story.count({ where: { deletedAt: { not: null } } }),
      ]);
    return {
      totalStories,
      activeStories,
      expiredStories,
      removedStories,
      totalViews: 0,
    };
  }

  deleteStory(data: DeleteStoryData): Promise<AdminStoryRecord | null> {
    return this.database.$transaction(
      async (transaction) => {
        const actor = await transaction.user.findFirst({
          where: {
            id: data.actorId,
            status: UserStatus.ACTIVE,
            role: {
              in: [
                UserRole.MODERATOR,
                UserRole.ADMIN,
                UserRole.SUPER_ADMIN,
              ],
            },
          },
          select: { id: true },
        });
        if (!actor) throw new AdminHierarchyError();

        const story = await transaction.story.findUnique({
          where: { id: data.storyId },
          select: {
            id: true,
            authorId: true,
            deletedAt: true,
          },
        });
        if (!story) return null;
        if (story.deletedAt) throw new AdminStateConflictError();

        const updated = await transaction.story.update({
          where: { id: story.id },
          data: { deletedAt: new Date() },
          select: storyAdminSelect,
        });
        await transaction.moderationAction.create({
          data: {
            actorId: data.actorId,
            targetUserId: story.authorId,
            actionCode: "STORY_REMOVED",
            note: data.note ?? null,
            metadata: { storyId: story.id },
          },
        });
        await transaction.auditLog.create({
          data: {
            actorType: AuditActorType.ADMIN,
            actorUserId: data.actorId,
            action: "admin.story.deleted",
            resourceType: "story",
            resourceId: story.id,
            metadata: { actionCode: "STORY_REMOVED" },
          },
        });
        return mapAdminStory(updated);
      },
      ADMIN_WRITE_TX,
    );
  }

  async listComments(
    query: AdminCommentQuery,
  ): Promise<AdminPage<AdminCommentRecord>> {
    const bucket = query.bucket ?? "all";
    const where: Prisma.CommentWhereInput = {
      ...(query.postId ? { postId: query.postId } : {}),
      ...(query.q
        ? {
            OR: [
              { body: { contains: query.q, mode: "insensitive" } },
              ...(isUuid(query.q) ? [{ id: query.q }] : []),
              {
                author: {
                  username: { contains: query.q, mode: "insensitive" },
                },
              },
              {
                author: {
                  displayName: { contains: query.q, mode: "insensitive" },
                },
              },
            ],
          }
        : {}),
      ...(query.createdFrom || query.createdTo
        ? {
            createdAt: {
              ...(query.createdFrom ? { gte: query.createdFrom } : {}),
              ...(query.createdTo ? { lte: query.createdTo } : {}),
            },
          }
        : {}),
    };

    if (bucket === "removed") {
      where.deletedAt = { not: null };
    } else {
      where.deletedAt = null;
      if (bucket === "reported") {
        Object.assign(where, openReportCommentFilter);
      } else if (bucket === "hidden") {
        where.isHidden = true;
      } else if (bucket === "replies") {
        where.depth = { gt: 0 };
      } else if (query.hidden !== undefined) {
        where.isHidden = query.hidden;
      }
    }

    if (query.includeDeleted && bucket !== "removed") {
      delete where.deletedAt;
    }

    const [rows, total] = await this.database.$transaction([
      this.database.comment.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        select: commentAdminSelect,
      }),
      this.database.comment.count({ where }),
    ]);
    return {
      items: rows.map(mapAdminComment),
      total,
    };
  }

  async commentsStats(): Promise<AdminCommentsStatsRecord> {
    const [
      totalComments,
      visibleComments,
      reportedComments,
      hiddenComments,
      removedComments,
      replyComments,
    ] = await Promise.all([
      this.database.comment.count({ where: { deletedAt: null } }),
      this.database.comment.count({
        where: { deletedAt: null, isHidden: false },
      }),
      this.database.comment.count({
        where: { deletedAt: null, ...openReportCommentFilter },
      }),
      this.database.comment.count({
        where: { deletedAt: null, isHidden: true },
      }),
      this.database.comment.count({ where: { deletedAt: { not: null } } }),
      this.database.comment.count({
        where: { deletedAt: null, depth: { gt: 0 } },
      }),
    ]);

    return {
      totalComments,
      visibleComments,
      reportedComments,
      hiddenComments,
      removedComments,
      replyComments,
    };
  }

  updateCommentVisibility(
    data: UpdateCommentVisibilityData,
  ): Promise<AdminCommentRecord | null> {
    return this.mutateComment(data.actorId, data.commentId, async (transaction, comment) => {
      if (comment.isHidden === data.isHidden) {
        throw new AdminStateConflictError();
      }
      const updated = await transaction.comment.update({
        where: { id: comment.id },
        data: { isHidden: data.isHidden },
        select: commentAdminSelect,
      });
      await syncPostCommentCounts(transaction, [comment.postId]);
      const actionCode = data.isHidden ? "COMMENT_HIDDEN" : "COMMENT_UNHIDDEN";
      await transaction.moderationAction.create({
        data: {
          actorId: data.actorId,
          targetUserId: comment.authorId,
          actionCode,
          note: data.note ?? null,
          metadata: { commentId: comment.id, isHidden: data.isHidden },
        },
      });
      await transaction.auditLog.create({
        data: {
          actorType: AuditActorType.ADMIN,
          actorUserId: data.actorId,
          action: "admin.comment.visibility_changed",
          resourceType: "comment",
          resourceId: comment.id,
          metadata: { isHidden: data.isHidden, actionCode },
        },
      });
      return mapAdminComment(updated);
    });
  }

  deleteComment(data: DeleteCommentData): Promise<AdminCommentRecord | null> {
    return this.mutateComment(data.actorId, data.commentId, async (transaction, comment) => {
      if (comment.deletedAt) throw new AdminStateConflictError();
      const now = new Date();
      const updated = await transaction.comment.update({
        where: { id: comment.id },
        data: { deletedAt: now, isHidden: true },
        select: commentAdminSelect,
      });
      await syncPostCommentCounts(transaction, [comment.postId]);
      await transaction.moderationAction.create({
        data: {
          actorId: data.actorId,
          targetUserId: comment.authorId,
          actionCode: "COMMENT_DELETED",
          note: data.note ?? null,
          metadata: { commentId: comment.id },
        },
      });
      await transaction.auditLog.create({
        data: {
          actorType: AuditActorType.ADMIN,
          actorUserId: data.actorId,
          action: "admin.comment.deleted",
          resourceType: "comment",
          resourceId: comment.id,
          metadata: { actionCode: "COMMENT_DELETED" },
        },
      });
      return mapAdminComment(updated);
    });
  }

  async listAuditLogs(
    query: AdminAuditLogQuery,
  ): Promise<AdminPage<AdminAuditLogRecord>> {
    const where: Prisma.AuditLogWhereInput = {
      ...(query.action ? { action: { contains: query.action, mode: "insensitive" } } : {}),
      ...(query.resourceType ? { resourceType: query.resourceType } : {}),
    };
    const [rows, total] = await this.database.$transaction([
      this.database.auditLog.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        select: {
          id: true,
          actorType: true,
          actorUserId: true,
          action: true,
          resourceType: true,
          resourceId: true,
          metadata: true,
          createdAt: true,
          actorUser: { select: { username: true } },
        },
      }),
      this.database.auditLog.count({ where }),
    ]);
    return {
      items: rows.map((row) => ({
        id: row.id,
        actorType: row.actorType,
        actorUserId: row.actorUserId,
        actorUsername: row.actorUser?.username ?? null,
        action: row.action,
        resourceType: row.resourceType,
        resourceId: row.resourceId,
        metadata: row.metadata as Record<string, unknown>,
        createdAt: row.createdAt,
      })),
      total,
    };
  }

  async listStaff(query: { page: number; pageSize: number }): Promise<AdminPage<AdminUserRecord>> {
    const where: Prisma.UserWhereInput = {
      role: { in: [UserRole.MODERATOR, UserRole.ADMIN, UserRole.SUPER_ADMIN] },
    };
    const [items, total] = await this.database.$transaction([
      this.database.user.findMany({
        where,
        orderBy: [{ role: "desc" }, { createdAt: "asc" }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        select: adminUserSelect,
      }),
      this.database.user.count({ where }),
    ]);
    return { items, total };
  }

  changeStaffRole(data: ChangeStaffRoleData): Promise<AdminUserRecord | null> {
    return this.database.$transaction(
      async (transaction) => {
        const actor = await transaction.user.findFirst({
          where: {
            id: data.actorId,
            status: UserStatus.ACTIVE,
            role: UserRole.SUPER_ADMIN,
          },
          select: { id: true, role: true },
        });
        if (!actor) throw new AdminHierarchyError();
        const target = await transaction.user.findUnique({
          where: { id: data.targetUserId },
          select: { id: true, role: true, status: true },
        });
        if (!target) return null;
        if (actor.id === target.id) throw new AdminSelfActionError();
        if (target.role === UserRole.SUPER_ADMIN) {
          throw new AdminHierarchyError();
        }
        if (data.role === UserRole.SUPER_ADMIN) {
          throw new AdminHierarchyError();
        }
        if (target.role === data.role) throw new AdminStateConflictError();

        const updated = await transaction.user.update({
          where: { id: target.id },
          data: { role: data.role },
          select: adminUserSelect,
        });
        await transaction.auditLog.create({
          data: {
            actorType: AuditActorType.ADMIN,
            actorUserId: actor.id,
            action: "admin.staff.role_changed",
            resourceType: "user",
            resourceId: target.id,
            metadata: {
              previousRole: target.role,
              newRole: data.role,
            },
          },
        });
        return updated;
      },
      ADMIN_WRITE_TX,
    );
  }

  setVerifiedBadge(data: SetVerifiedBadgeData): Promise<AdminUserRecord | null> {
    return this.database.$transaction(
      async (transaction) => {
        const actor = await transaction.user.findFirst({
          where: {
            id: data.actorId,
            status: UserStatus.ACTIVE,
            role: { in: [UserRole.ADMIN, UserRole.SUPER_ADMIN] },
          },
          select: { id: true },
        });
        if (!actor) throw new AdminHierarchyError();
        const target = await transaction.user.findUnique({
          where: { id: data.targetUserId },
          select: { id: true, isVerifiedBadge: true, role: true },
        });
        if (!target) return null;
        if (target.isVerifiedBadge === data.isVerifiedBadge) {
          throw new AdminStateConflictError();
        }
        const updated = await transaction.user.update({
          where: { id: target.id },
          data: {
            isVerifiedBadge: data.isVerifiedBadge,
            verifiedBadgeExpiresAt: null,
          },
          select: adminUserSelect,
        });
        await transaction.auditLog.create({
          data: {
            actorType: AuditActorType.ADMIN,
            actorUserId: actor.id,
            action: "admin.user.verified_badge_changed",
            resourceType: "user",
            resourceId: target.id,
            metadata: { isVerifiedBadge: data.isVerifiedBadge },
          },
        });
        return updated;
      },
      ADMIN_WRITE_TX,
    );
  }

  setBroadcastEnabled(
    data: SetBroadcastEnabledData,
  ): Promise<AdminUserRecord | null> {
    return this.database.$transaction(
      async (transaction) => {
        const actor = await transaction.user.findFirst({
          where: {
            id: data.actorId,
            status: UserStatus.ACTIVE,
            role: { in: [UserRole.ADMIN, UserRole.SUPER_ADMIN] },
          },
          select: { id: true },
        });
        if (!actor) throw new AdminHierarchyError();
        const target = await transaction.user.findUnique({
          where: { id: data.targetUserId },
          select: { id: true, broadcastEnabled: true },
        });
        if (!target) return null;
        if (target.broadcastEnabled === data.broadcastEnabled) {
          throw new AdminStateConflictError();
        }
        const updated = await transaction.user.update({
          where: { id: target.id },
          data: { broadcastEnabled: data.broadcastEnabled },
          select: adminUserSelect,
        });
        await transaction.auditLog.create({
          data: {
            actorType: AuditActorType.ADMIN,
            actorUserId: actor.id,
            action: "admin.user.broadcast_changed",
            resourceType: "user",
            resourceId: target.id,
            metadata: { broadcastEnabled: data.broadcastEnabled },
          },
        });
        return updated;
      },
      ADMIN_WRITE_TX,
    );
  }

  async listInterestTags(
    query: { page: number; pageSize: number },
  ): Promise<AdminPage<AdminInterestTagRecord>> {
    const [rows, total] = await this.database.$transaction([
      this.database.interestTag.findMany({
        orderBy: [{ label: "asc" }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        select: {
          id: true,
          slug: true,
          label: true,
          isActive: true,
          createdAt: true,
          updatedAt: true,
          _count: { select: { users: true } },
        },
      }),
      this.database.interestTag.count(),
    ]);
    return {
      items: rows.map((tag) => ({
        id: tag.id,
        slug: tag.slug,
        label: tag.label,
        isActive: tag.isActive,
        userCount: tag._count.users,
        createdAt: tag.createdAt,
        updatedAt: tag.updatedAt,
      })),
      total,
    };
  }

  createInterestTag(data: CreateInterestTagData): Promise<AdminInterestTagRecord> {
    return this.database.$transaction(async (transaction) => {
      const actor = await transaction.user.findFirst({
        where: {
          id: data.actorId,
          status: UserStatus.ACTIVE,
          role: { in: [UserRole.ADMIN, UserRole.SUPER_ADMIN] },
        },
        select: { id: true },
      });
      if (!actor) throw new AdminHierarchyError();
      const created = await transaction.interestTag.create({
        data: { slug: data.slug, label: data.label },
        select: {
          id: true,
          slug: true,
          label: true,
          isActive: true,
          createdAt: true,
          updatedAt: true,
          _count: { select: { users: true } },
        },
      });
      await transaction.auditLog.create({
        data: {
          actorType: AuditActorType.ADMIN,
          actorUserId: actor.id,
          action: "admin.interest_tag.created",
          resourceType: "interest_tag",
          resourceId: created.id,
          metadata: { slug: created.slug },
        },
      });
      return {
        id: created.id,
        slug: created.slug,
        label: created.label,
        isActive: created.isActive,
        userCount: created._count.users,
        createdAt: created.createdAt,
        updatedAt: created.updatedAt,
      };
    });
  }

  updateInterestTag(
    data: UpdateInterestTagData,
  ): Promise<AdminInterestTagRecord | null> {
    return this.database.$transaction(async (transaction) => {
      const actor = await transaction.user.findFirst({
        where: {
          id: data.actorId,
          status: UserStatus.ACTIVE,
          role: { in: [UserRole.ADMIN, UserRole.SUPER_ADMIN] },
        },
        select: { id: true },
      });
      if (!actor) throw new AdminHierarchyError();
      const existing = await transaction.interestTag.findUnique({
        where: { id: data.tagId },
        select: { id: true, label: true, isActive: true },
      });
      if (!existing) return null;
      const updated = await transaction.interestTag.update({
        where: { id: existing.id },
        data: {
          ...(data.label !== undefined ? { label: data.label } : {}),
          ...(data.isActive !== undefined ? { isActive: data.isActive } : {}),
        },
        select: {
          id: true,
          slug: true,
          label: true,
          isActive: true,
          createdAt: true,
          updatedAt: true,
          _count: { select: { users: true } },
        },
      });
      await transaction.auditLog.create({
        data: {
          actorType: AuditActorType.ADMIN,
          actorUserId: actor.id,
          action: "admin.interest_tag.updated",
          resourceType: "interest_tag",
          resourceId: updated.id,
          metadata: {
            ...(data.label !== undefined ? { label: data.label } : {}),
            ...(data.isActive !== undefined ? { isActive: data.isActive } : {}),
          },
        },
      });
      return {
        id: updated.id,
        slug: updated.slug,
        label: updated.label,
        isActive: updated.isActive,
        userCount: updated._count.users,
        createdAt: updated.createdAt,
        updatedAt: updated.updatedAt,
      };
    });
  }

  async listPremiumPlans(
    query: { page: number; pageSize: number; unlimitedMessaging?: boolean },
  ): Promise<AdminPage<AdminPremiumPlanRecord>> {
    const now = new Date();
    const where =
      query.unlimitedMessaging === undefined
        ? {}
        : { unlimitedMessaging: query.unlimitedMessaging };
    const [rows, total] = await this.database.$transaction([
      this.database.premiumPlan.findMany({
        where,
        orderBy: [{ sortOrder: "asc" }, { isActive: "desc" }, { priceCents: "asc" }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        select: premiumPlanSelect(),
      }),
      this.database.premiumPlan.count({ where }),
    ]);
    const planIds = rows.map((plan) => plan.id);
    const subscriberCounts =
      planIds.length > 0
        ? await this.database.userSubscription.groupBy({
            by: ["planId"],
            where: {
              planId: { in: planIds },
              status: SubscriptionStatus.ACTIVE,
              startsAt: { lte: now },
              endsAt: { gt: now },
            },
            _count: { _all: true },
          })
        : [];
    const subscriberCountByPlan = new Map(
      subscriberCounts.map((row) => [row.planId, row._count._all]),
    );
    return {
      items: rows.map((plan) =>
        mapPremiumPlan(plan, subscriberCountByPlan.get(plan.id) ?? 0),
      ),
      total,
    };
  }

  createPremiumPlan(data: CreatePremiumPlanData): Promise<AdminPremiumPlanRecord> {
    return this.database.$transaction(async (transaction) => {
      const actor = await this.requireAdminActor(transaction, data.actorId);
      const prices =
        data.prices ??
        defaultPlanPricesFromMonthly(data.priceCents, data.durationDays);
      const monthly = prices.find((price) => price.billingCycle === "MONTHLY");
      const created = await transaction.premiumPlan.create({
        data: {
          code: data.code,
          name: data.name,
          description: data.description ?? null,
          tier: (data.tier as "PLUS" | "GOLD" | "ELITE" | undefined) ?? "PLUS",
          sortOrder: data.sortOrder ?? 0,
          badgeLabel: data.badgeLabel ?? "Premium",
          priceCents: monthly?.priceCents ?? data.priceCents,
          currency: data.currency,
          durationDays: monthly?.durationDays ?? data.durationDays,
          adsFree: data.adsFree ?? true,
          houseAdsFree: data.houseAdsFree ?? false,
          profileViews: data.profileViews ?? true,
          discoverBoost: data.discoverBoost ?? 1,
          grantVerifiedBadge: data.grantVerifiedBadge ?? false,
          dailyInterestLimit: data.dailyInterestLimit ?? 30,
          interstitialAdsFree: data.interstitialAdsFree ?? true,
          directMessageEnabled: data.directMessageEnabled ?? false,
          includedPoints: data.includedPoints ?? 0,
          unlimitedMessaging: data.unlimitedMessaging ?? false,
        },
        select: { id: true },
      });
      await upsertPlanPrices(transaction, created.id, prices);
      const loaded = await transaction.premiumPlan.findUniqueOrThrow({
        where: { id: created.id },
        select: premiumPlanSelect(),
      });
      await this.writeAudit(transaction, actor.id, "admin.plan.created", "premium_plan", loaded.id, {
        code: loaded.code,
      });
      return mapPremiumPlan(loaded);
    });
  }

  updatePremiumPlan(
    data: UpdatePremiumPlanData,
  ): Promise<AdminPremiumPlanRecord | null> {
    return this.database.$transaction(async (transaction) => {
      const actor = await this.requireAdminActor(transaction, data.actorId);
      const existing = await transaction.premiumPlan.findUnique({
        where: { id: data.planId },
        select: { id: true },
      });
      if (!existing) return null;
      await transaction.premiumPlan.update({
        where: { id: existing.id },
        data: {
          ...(data.name !== undefined ? { name: data.name } : {}),
          ...(data.description !== undefined ? { description: data.description } : {}),
          ...(data.tier !== undefined ? { tier: data.tier as "PLUS" | "GOLD" | "ELITE" } : {}),
          ...(data.sortOrder !== undefined ? { sortOrder: data.sortOrder } : {}),
          ...(data.badgeLabel !== undefined ? { badgeLabel: data.badgeLabel } : {}),
          ...(data.priceCents !== undefined ? { priceCents: data.priceCents } : {}),
          ...(data.durationDays !== undefined ? { durationDays: data.durationDays } : {}),
          ...(data.isActive !== undefined ? { isActive: data.isActive } : {}),
          ...(data.adsFree !== undefined ? { adsFree: data.adsFree } : {}),
          ...(data.houseAdsFree !== undefined ? { houseAdsFree: data.houseAdsFree } : {}),
          ...(data.profileViews !== undefined ? { profileViews: data.profileViews } : {}),
          ...(data.discoverBoost !== undefined ? { discoverBoost: data.discoverBoost } : {}),
          ...(data.grantVerifiedBadge !== undefined ? { grantVerifiedBadge: data.grantVerifiedBadge } : {}),
          ...(data.dailyInterestLimit !== undefined ? { dailyInterestLimit: data.dailyInterestLimit } : {}),
          ...(data.interstitialAdsFree !== undefined ? { interstitialAdsFree: data.interstitialAdsFree } : {}),
          ...(data.directMessageEnabled !== undefined ? { directMessageEnabled: data.directMessageEnabled } : {}),
          ...(data.includedPoints !== undefined ? { includedPoints: data.includedPoints } : {}),
          ...(data.unlimitedMessaging !== undefined ? { unlimitedMessaging: data.unlimitedMessaging } : {}),
        },
      });
      if (data.prices?.length) {
        await upsertPlanPrices(transaction, existing.id, data.prices);
      } else if (
        data.priceCents !== undefined ||
        data.durationDays !== undefined
      ) {
        const current = await transaction.premiumPlan.findUniqueOrThrow({
          where: { id: existing.id },
          select: { priceCents: true, durationDays: true },
        });
        await upsertPlanPrices(
          transaction,
          existing.id,
          defaultPlanPricesFromMonthly(
            data.priceCents ?? current.priceCents,
            data.durationDays ?? current.durationDays,
          ),
        );
      }
      const loaded = await transaction.premiumPlan.findUniqueOrThrow({
        where: { id: existing.id },
        select: premiumPlanSelect(),
      });
      await this.writeAudit(transaction, actor.id, "admin.plan.updated", "premium_plan", loaded.id, {});
      return mapPremiumPlan(loaded);
    });
  }

  async listSubscriptions(
    query: AdminSubscriptionQuery,
  ): Promise<AdminPage<AdminSubscriptionRecord>> {
    const where: Prisma.UserSubscriptionWhereInput = {
      ...(query.status ? { status: query.status as SubscriptionStatus } : {}),
      ...(query.userId ? { userId: query.userId } : {}),
      ...(query.q
        ? {
            OR: [
              ...(isUuid(query.q) ? [{ userId: query.q }, { id: query.q }] : []),
              { user: { username: { contains: query.q, mode: "insensitive" } } },
              { user: { email: { contains: query.q, mode: "insensitive" } } },
              { user: { displayName: { contains: query.q, mode: "insensitive" } } },
              { plan: { name: { contains: query.q, mode: "insensitive" } } },
              { plan: { code: { contains: query.q, mode: "insensitive" } } },
            ],
          }
        : {}),
    };
    const [rows, total] = await this.database.$transaction([
      this.database.userSubscription.findMany({
        where,
        orderBy: [{ createdAt: "desc" }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        select: subscriptionAdminSelect,
      }),
      this.database.userSubscription.count({ where }),
    ]);
    return {
      items: rows.map(mapAdminSubscriptionRecord),
      total,
    };
  }

  grantSubscription(data: GrantSubscriptionData): Promise<AdminSubscriptionRecord> {
    return this.database.$transaction(async (transaction) => {
      const actor = await this.requireAdminActor(transaction, data.actorId);
      const billingCycle = (data.billingCycle ?? "MONTHLY") as PremiumBillingCycle;
      const [user, plan] = await Promise.all([
        transaction.user.findUnique({
          where: { id: data.userId },
          select: { id: true, username: true },
        }),
        transaction.premiumPlan.findFirst({
          where: { id: data.planId, isActive: true },
          select: {
            id: true,
            name: true,
            code: true,
            prices: {
              where: { billingCycle, isActive: true },
              select: { id: true, durationDays: true },
              take: 1,
            },
          },
        }),
      ]);
      if (!user || !plan) throw new AdminStateConflictError();
      const planPrice = plan.prices[0];
      if (!planPrice) throw new AdminStateConflictError();
      const now = new Date();
      const endsAt = new Date(now);
      endsAt.setUTCDate(endsAt.getUTCDate() + planPrice.durationDays);
      await transaction.userSubscription.updateMany({
        where: { userId: user.id, status: SubscriptionStatus.ACTIVE },
        data: { status: SubscriptionStatus.CANCELLED, cancelledAt: now },
      });
      const created = await transaction.userSubscription.create({
        data: {
          userId: user.id,
          planId: plan.id,
          planPriceId: planPrice.id,
          billingCycle,
          status: SubscriptionStatus.ACTIVE,
          startsAt: now,
          endsAt,
        },
        select: subscriptionAdminSelect,
      });
      await this.writeAudit(transaction, actor.id, "admin.subscription.granted", "subscription", created.id, {
        userId: user.id,
        planId: plan.id,
      });
      return mapAdminSubscriptionRecord(created);
    }).then(async (record) => {
      await syncUserPremiumState(this.database, record.userId);
      return record;
    });
  }

  cancelSubscription(
    data: CancelSubscriptionData,
  ): Promise<AdminSubscriptionRecord | null> {
    return this.database.$transaction(async (transaction) => {
      const actor = await this.requireAdminActor(transaction, data.actorId);
      const existing = await transaction.userSubscription.findUnique({
        where: { id: data.subscriptionId },
        select: { id: true, status: true, cancelledAt: true, endsAt: true },
      });
      if (!existing) return null;
      if (existing.status !== SubscriptionStatus.ACTIVE) {
        throw new AdminStateConflictError();
      }
      if (existing.cancelledAt) {
        const row = await transaction.userSubscription.findUniqueOrThrow({
          where: { id: existing.id },
          select: subscriptionAdminSelect,
        });
        return mapAdminSubscriptionRecord(row);
      }
      const updated = await transaction.userSubscription.update({
        where: { id: existing.id },
        data: {
          cancelledAt: new Date(),
        },
        select: subscriptionAdminSelect,
      });
      await this.writeAudit(transaction, actor.id, "admin.subscription.cancelled", "subscription", updated.id, {});
      return mapAdminSubscriptionRecord(updated);
    }).then(async (record) => {
      if (!record) return null;
      await syncUserPremiumState(this.database, record.userId);
      return record;
    });
  }

  async listAds(query: AdminAdQuery): Promise<AdminPage<AdminAdRecord>> {
    const where: Prisma.AdvertisementWhereInput = {
      ...(query.placement
        ? {
            placementLinks: {
              some: { placement: query.placement as AdPlacement },
            },
          }
        : {}),
      ...(query.isActive !== undefined ? { isActive: query.isActive } : {}),
    };
    const [rows, total] = await this.database.$transaction([
      this.database.advertisement.findMany({
        where,
        orderBy: [{ isActive: "desc" }, { priority: "desc" }, { createdAt: "desc" }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        include: adCreativeInclude,
      }),
      this.database.advertisement.count({ where }),
    ]);
    return { items: rows.map(mapAd), total };
  }

  createAd(data: CreateAdData): Promise<AdminAdRecord> {
    return this.database.$transaction(async (transaction) => {
      const actor = await this.requireAdminActor(transaction, data.actorId);
      const creative = resolveAdCreative(data);
      const created = await transaction.advertisement.create({
        data: {
          title: data.title,
          body: data.body ?? null,
          imageUrl: creative.imageUrl,
          targetUrl: data.targetUrl ?? null,
          ctaLabel: data.ctaLabel ?? null,
          format: creative.format,
          placement: creative.placements[0]!,
          priority: data.priority ?? 0,
          insertEvery: data.insertEvery ?? null,
          isActive: data.isActive ?? false,
          startsAt: data.startsAt ?? null,
          endsAt: data.endsAt ?? null,
          placementLinks: {
            create: creative.placements.map((placement) => ({ placement })),
          },
          ...(creative.assets.length
            ? { assets: { create: creative.assets } }
            : {}),
        },
        include: adCreativeInclude,
      });
      await this.writeAudit(transaction, actor.id, "admin.ad.created", "advertisement", created.id, {});
      return mapAd(created);
    });
  }

  updateAd(data: UpdateAdData): Promise<AdminAdRecord | null> {
    return this.database.$transaction(async (transaction) => {
      const actor = await this.requireAdminActor(transaction, data.actorId);
      const existing = await transaction.advertisement.findUnique({
        where: { id: data.adId },
        select: { id: true, imageUrl: true, placement: true, format: true },
      });
      if (!existing) return null;
      const nextPlacements =
        data.placements ??
        (data.placement ? [data.placement] : undefined);
      const nextAssets =
        data.media !== undefined
          ? resolveAdCreative({
              format: data.format ?? existing.format,
              media: data.media,
              ...(data.imageUrl !== undefined ? { imageUrl: data.imageUrl } : {}),
            }).assets
          : data.imageUrl !== undefined && (data.format ?? existing.format) === "IMAGE"
            ? resolveAdCreative({
                format: "IMAGE",
                imageUrl: data.imageUrl,
              }).assets
            : undefined;
      const patch: Prisma.AdvertisementUpdateInput = {};
      if (data.title !== undefined) patch.title = data.title;
      if (data.body !== undefined) patch.body = data.body;
      if (data.targetUrl !== undefined) patch.targetUrl = data.targetUrl;
      if (data.ctaLabel !== undefined) patch.ctaLabel = data.ctaLabel;
      if (data.priority !== undefined) patch.priority = data.priority;
      if (data.insertEvery !== undefined) patch.insertEvery = data.insertEvery;
      if (data.isActive !== undefined) patch.isActive = data.isActive;
      if (data.startsAt !== undefined) patch.startsAt = data.startsAt;
      if (data.endsAt !== undefined) patch.endsAt = data.endsAt;
      if (data.format !== undefined) patch.format = data.format;
      if (nextPlacements) {
        patch.placement = nextPlacements[0] as AdPlacement;
        patch.placementLinks = {
          deleteMany: {},
          create: nextPlacements.map((placement) => ({
            placement: placement as AdPlacement,
          })),
        };
      }
      if (nextAssets) {
        const cover =
          nextAssets.find((item) => item.kind === "IMAGE")?.url ??
          nextAssets.find((item) => item.posterUrl)?.posterUrl ??
          null;
        patch.imageUrl = cover;
        patch.assets = {
          deleteMany: {},
          ...(nextAssets.length ? { create: nextAssets } : {}),
        };
      } else if (data.imageUrl !== undefined) {
        patch.imageUrl = data.imageUrl;
      }
      const updated = await transaction.advertisement.update({
        where: { id: existing.id },
        data: patch,
        include: adCreativeInclude,
      });
      await this.writeAudit(transaction, actor.id, "admin.ad.updated", "advertisement", updated.id, {});
      return mapAd(updated);
    });
  }

  deleteAd(actorId: string, adId: string): Promise<AdminAdRecord | null> {
    return this.database.$transaction(async (transaction) => {
      const actor = await this.requireAdminActor(transaction, actorId);
      const existing = await transaction.advertisement.findUnique({ where: { id: adId } });
      if (!existing) return null;
      await transaction.advertisement.delete({ where: { id: adId } });
      await this.writeAudit(transaction, actor.id, "admin.ad.deleted", "advertisement", adId, {});
      return mapAd(existing);
    });
  }

  async listAdPlacementConfigs(): Promise<AdminAdPlacementConfigRecord[]> {
    const rows = await this.database.adPlacementConfig.findMany({
      orderBy: { placement: "asc" },
    });
    return rows.map(mapAdPlacementConfig);
  }

  updateAdPlacementConfig(
    data: UpdateAdPlacementConfigData,
  ): Promise<AdminAdPlacementConfigRecord | null> {
    return this.database.$transaction(async (transaction) => {
      const actor = await this.requireAdminActor(transaction, data.actorId);
      const existing = await transaction.adPlacementConfig.findUnique({
        where: { placement: data.placement as AdPlacement },
      });
      if (!existing) return null;
      const updated = await transaction.adPlacementConfig.update({
        where: { placement: existing.placement },
        data: {
          ...(data.label !== undefined ? { label: data.label } : {}),
          ...(data.description !== undefined ? { description: data.description } : {}),
          ...(data.isEnabled !== undefined ? { isEnabled: data.isEnabled } : {}),
          ...(data.insertEvery !== undefined ? { insertEvery: data.insertEvery } : {}),
        },
      });
      await this.writeAudit(
        transaction,
        actor.id,
        "admin.ad_placement.updated",
        "ad_placement_config",
        updated.placement,
        {},
      );
      return mapAdPlacementConfig(updated);
    });
  }

  getMobileAppConfig() {
    return ensureMobileAppConfig(this.database);
  }

  updateMobileAppConfig(data: UpdateMobileAppConfigData) {
    return this.database.$transaction(async (transaction) => {
      const actor = await this.requireAdminActor(transaction, data.actorId);
      await ensureMobileAppConfig(transaction);
      const updated = await transaction.mobileAppConfig.update({
        where: { id: MOBILE_APP_CONFIG_ID },
        data: {
          ...(data.latestVersion !== undefined
            ? { latestVersion: data.latestVersion }
            : {}),
          ...(data.androidMinBuild !== undefined
            ? { androidMinBuild: data.androidMinBuild }
            : {}),
          ...(data.iosMinBuild !== undefined
            ? { iosMinBuild: data.iosMinBuild }
            : {}),
          ...(data.forceUpdate !== undefined
            ? { forceUpdate: data.forceUpdate }
            : {}),
          ...(data.androidStoreUrl !== undefined
            ? { androidStoreUrl: data.androidStoreUrl }
            : {}),
          ...(data.iosStoreUrl !== undefined
            ? { iosStoreUrl: data.iosStoreUrl }
            : {}),
          ...(data.title !== undefined ? { title: data.title } : {}),
          ...(data.message !== undefined ? { message: data.message } : {}),
        },
      });
      await this.writeAudit(
        transaction,
        actor.id,
        "admin.mobile_app_config.updated",
        "mobile_app_config",
        updated.id,
        {
          forceUpdate: updated.forceUpdate,
          androidMinBuild: updated.androidMinBuild,
          iosMinBuild: updated.iosMinBuild,
          latestVersion: updated.latestVersion,
        },
      );
      return updated;
    });
  }

  async getReelSettings() {
    const config = await ensureMobileAppConfig(this.database);
    const pendingCount = await this.database.reel.count({
      where: { status: ReelReviewStatus.PENDING, deletedAt: null },
    });
    return { reelsEnabled: config.reelsEnabled, pendingCount };
  }

  updateReelSettings(data: UpdateReelSettingsData) {
    return this.database.$transaction(async (transaction) => {
      const actor = await this.requireAdminActor(transaction, data.actorId);
      await ensureMobileAppConfig(transaction);
      const updated = await transaction.mobileAppConfig.update({
        where: { id: MOBILE_APP_CONFIG_ID },
        data: { reelsEnabled: data.reelsEnabled },
      });
      await this.writeAudit(
        transaction,
        actor.id,
        "admin.reels.settings_updated",
        "mobile_app_config",
        updated.id,
        { reelsEnabled: updated.reelsEnabled },
      );
      const pendingCount = await transaction.reel.count({
        where: { status: ReelReviewStatus.PENDING, deletedAt: null },
      });
      return { reelsEnabled: updated.reelsEnabled, pendingCount };
    });
  }

  async listReels(query: AdminReelQuery) {
    const where = {
      deletedAt: null,
      status: query.status,
    };
    const skip = (query.page - 1) * query.pageSize;
    const [rows, total] = await Promise.all([
      this.database.reel.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip,
        take: query.pageSize,
        select: {
          id: true,
          authorId: true,
          caption: true,
          mediaAssetId: true,
          posterMediaId: true,
          durationMs: true,
          status: true,
          rejectReason: true,
          createdAt: true,
          author: {
            select: { username: true, displayName: true },
          },
        },
      }),
      this.database.reel.count({ where }),
    ]);
    const items: AdminReelRecord[] = rows.map((row) => ({
      id: row.id,
      authorId: row.authorId,
      authorUsername: row.author.username,
      authorDisplayName: row.author.displayName,
      caption: row.caption,
      mediaAssetId: row.mediaAssetId,
      posterMediaId: row.posterMediaId,
      durationMs: row.durationMs,
      status: row.status,
      rejectReason: row.rejectReason,
      createdAt: row.createdAt,
    }));
    return { items, total };
  }

  reviewReel(data: ReviewReelData): Promise<AdminReelRecord | null> {
    return this.database.$transaction(async (transaction) => {
      const actor = await transaction.user.findFirst({
        where: {
          id: data.actorId,
          status: UserStatus.ACTIVE,
          role: {
            in: [UserRole.MODERATOR, UserRole.ADMIN, UserRole.SUPER_ADMIN],
          },
        },
        select: { id: true },
      });
      if (!actor) throw new AdminHierarchyError();
      const existing = await transaction.reel.findFirst({
        where: { id: data.reelId, deletedAt: null },
        select: {
          id: true,
          authorId: true,
          caption: true,
          mediaAssetId: true,
          posterMediaId: true,
          durationMs: true,
          status: true,
          rejectReason: true,
          createdAt: true,
          author: { select: { username: true, displayName: true } },
        },
      });
      if (!existing) return null;
      const reason =
        data.decision === ReelReviewStatus.REJECTED ? data.reason : null;
      const reasonChanged =
        data.decision === ReelReviewStatus.REJECTED &&
        (existing.status !== ReelReviewStatus.REJECTED ||
          existing.rejectReason !== reason);
      const updated = await transaction.reel.update({
        where: { id: existing.id },
        data: {
          status: data.decision,
          reviewedAt: new Date(),
          reviewedById: actor.id,
          rejectReason: reason,
        },
        select: {
          id: true,
          authorId: true,
          caption: true,
          mediaAssetId: true,
          posterMediaId: true,
          durationMs: true,
          status: true,
          rejectReason: true,
          createdAt: true,
          author: { select: { username: true, displayName: true } },
        },
      });
      if (
        data.decision === ReelReviewStatus.APPROVED &&
        existing.status !== ReelReviewStatus.APPROVED
      ) {
        await enqueueReelMentions(
          transaction,
          existing.id,
          existing.authorId,
          existing.caption,
        );
      }
      if (reasonChanged && reason) {
        await transaction.outboxEvent.create({
          data: {
            eventType: "reel.rejected",
            aggregateType: "reel",
            aggregateId: updated.id,
            payload: {
              recipientId: updated.authorId,
              reelId: updated.id,
              reason,
              reasonLabel: reelRejectReasonLabel(reason),
            },
            status: OutboxStatus.PENDING,
          },
        });
      }
      await this.writeAudit(
        transaction,
        actor.id,
        data.decision === ReelReviewStatus.APPROVED
          ? "admin.reel.approved"
          : "admin.reel.rejected",
        "reel",
        updated.id,
        { status: updated.status, reason },
      );
      return {
        id: updated.id,
        authorId: updated.authorId,
        authorUsername: updated.author.username,
        authorDisplayName: updated.author.displayName,
        caption: updated.caption,
        mediaAssetId: updated.mediaAssetId,
        posterMediaId: updated.posterMediaId,
        durationMs: updated.durationMs,
        status: updated.status,
        rejectReason: updated.rejectReason,
        createdAt: updated.createdAt,
      };
    });
  }

  getPaypalSettings() {
    return ensurePaypalSettings(this.database);
  }

  updatePaypalSettings(data: UpdatePaypalSettingsData) {
    return this.database.$transaction(async (transaction) => {
      const actor = await this.requireAdminActor(transaction, data.actorId);
      const updated = await savePaypalSettings(transaction, data.encryptionSecret, {
        clientId: data.clientId,
        clientSecret: data.clientSecret,
        mode: data.mode,
        webhookId: data.webhookId,
        clearSecret: data.clearSecret,
      });
      await this.writeAudit(
        transaction,
        actor.id,
        "admin.paypal_settings.updated",
        "paypal_settings",
        updated.id,
        {
          mode: updated.mode,
          hasClientId: Boolean(updated.clientId),
          hasSecret: Boolean(updated.clientSecret),
          hasWebhookId: Boolean(updated.webhookId),
        },
      );
      return updated;
    });
  }

  getRazorpaySettings() {
    return ensureRazorpaySettings(this.database);
  }

  updateRazorpaySettings(data: UpdateRazorpaySettingsData) {
    return this.database.$transaction(async (transaction) => {
      const actor = await this.requireAdminActor(transaction, data.actorId);
      const updated = await saveRazorpaySettings(
        transaction,
        data.encryptionSecret,
        {
          keyId: data.keyId,
          keySecret: data.keySecret,
          webhookSecret: data.webhookSecret,
          mode: data.mode,
          clearSecret: data.clearSecret,
          clearWebhookSecret: data.clearWebhookSecret,
        },
      );
      await this.writeAudit(
        transaction,
        actor.id,
        "admin.razorpay_settings.updated",
        "razorpay_settings",
        updated.id,
        {
          mode: updated.mode,
          hasKeyId: Boolean(updated.keyId),
          hasSecret: Boolean(updated.keySecret),
          hasWebhookSecret: Boolean(updated.webhookSecret),
        },
      );
      return updated;
    });
  }

  getEmailSettings() {
    return ensureEmailSettings(this.database);
  }

  updateEmailSettings(data: UpdateEmailSettingsData) {
    return this.database.$transaction(async (transaction) => {
      const actor = await this.requireAdminActor(transaction, data.actorId);
      const updated = await saveEmailSettings(
        transaction,
        data.encryptionSecret,
        {
          apiUrl: data.apiUrl,
          apiToken: data.apiToken,
          fromAddress: data.fromAddress,
          fromName: data.fromName,
          bounceAddress: data.bounceAddress,
          agentAlias: data.agentAlias,
          clearToken: data.clearToken,
        },
      );
      await this.writeAudit(
        transaction,
        actor.id,
        "admin.email_settings.updated",
        "email_settings",
        updated.id,
        {
          fromAddress: updated.fromAddress,
          hasToken: Boolean(updated.apiToken),
          agentAlias: updated.agentAlias || null,
        },
      );
      return updated;
    });
  }

  paypalIncomeReport(options?: {
    page?: number;
    limit?: number;
  }): Promise<AdminPaypalIncomeRecord> {
    return paypalIncomeReport(this.database, new Date(), options);
  }

  async listCmsPages(
    query: { page: number; pageSize: number },
  ): Promise<AdminPage<AdminCmsPageRecord>> {
    const [rows, total] = await this.database.$transaction([
      this.database.cmsPage.findMany({
        orderBy: [{ updatedAt: "desc" }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
      this.database.cmsPage.count(),
    ]);
    return { items: rows.map(mapCmsPage), total };
  }

  createCmsPage(data: CreateCmsPageData): Promise<AdminCmsPageRecord> {
    return this.database.$transaction(async (transaction) => {
      const actor = await this.requireAdminActor(transaction, data.actorId);
      const status = (data.status ?? "DRAFT") as CmsPageStatus;
      const created = await transaction.cmsPage.create({
        data: {
          slug: data.slug,
          title: data.title,
          bodyMarkdown: data.bodyMarkdown,
          status,
          publishedAt: status === CmsPageStatus.PUBLISHED ? new Date() : null,
        },
      });
      await this.writeAudit(transaction, actor.id, "admin.cms.created", "cms_page", created.id, {
        slug: created.slug,
      });
      return mapCmsPage(created);
    });
  }

  updateCmsPage(data: UpdateCmsPageData): Promise<AdminCmsPageRecord | null> {
    return this.database.$transaction(async (transaction) => {
      const actor = await this.requireAdminActor(transaction, data.actorId);
      const existing = await transaction.cmsPage.findUnique({
        where: { id: data.pageId },
        select: { id: true, status: true, publishedAt: true },
      });
      if (!existing) return null;
      const nextStatus = data.status as CmsPageStatus | undefined;
      const updated = await transaction.cmsPage.update({
        where: { id: existing.id },
        data: {
          ...(data.title !== undefined ? { title: data.title } : {}),
          ...(data.bodyMarkdown !== undefined ? { bodyMarkdown: data.bodyMarkdown } : {}),
          ...(nextStatus !== undefined
            ? {
                status: nextStatus,
                publishedAt:
                  nextStatus === CmsPageStatus.PUBLISHED
                    ? existing.publishedAt ?? new Date()
                    : existing.publishedAt,
              }
            : {}),
        },
      });
      await this.writeAudit(transaction, actor.id, "admin.cms.updated", "cms_page", updated.id, {});
      return mapCmsPage(updated);
    });
  }

  async listBlogPosts(
    query: AdminBlogQuery,
  ): Promise<AdminPage<AdminBlogPostRecord>> {
    const page = Math.max(query.page, 1);
    const pageSize = Math.min(Math.max(query.pageSize, 1), 100);
    const skip = (page - 1) * pageSize;
    const where =
      query.status !== undefined
        ? { status: query.status as CmsPageStatus }
        : {};
    const [rows, total] = await Promise.all([
      this.database.blogPost.findMany({
        where,
        orderBy: [{ updatedAt: "desc" }],
        skip,
        take: pageSize,
      }),
      this.database.blogPost.count({ where }),
    ]);
    return { items: rows.map(mapBlogPost), total };
  }

  createBlogPost(data: CreateBlogPostData): Promise<AdminBlogPostRecord> {
    return this.database.$transaction(async (transaction) => {
      const actor = await this.requireAdminActor(transaction, data.actorId);
      const status = (data.status ?? "DRAFT") as CmsPageStatus;
      const created = await transaction.blogPost.create({
        data: {
          slug: data.slug,
          title: data.title,
          excerpt: data.excerpt ?? null,
          bodyMarkdown: data.bodyMarkdown,
          coverImageUrl: data.coverImageUrl ?? null,
          metaDescription: data.metaDescription ?? null,
          status,
          publishedAt: status === CmsPageStatus.PUBLISHED ? new Date() : null,
        },
      });
      await this.writeAudit(transaction, actor.id, "admin.blog.created", "blog_post", created.id, {
        slug: created.slug,
      });
      return mapBlogPost(created);
    });
  }

  updateBlogPost(data: UpdateBlogPostData): Promise<AdminBlogPostRecord | null> {
    return this.database.$transaction(async (transaction) => {
      const actor = await this.requireAdminActor(transaction, data.actorId);
      const existing = await transaction.blogPost.findUnique({
        where: { id: data.postId },
        select: { id: true, status: true, publishedAt: true },
      });
      if (!existing) return null;
      const nextStatus = data.status as CmsPageStatus | undefined;
      const updated = await transaction.blogPost.update({
        where: { id: existing.id },
        data: {
          ...(data.slug !== undefined ? { slug: data.slug } : {}),
          ...(data.title !== undefined ? { title: data.title } : {}),
          ...(data.excerpt !== undefined ? { excerpt: data.excerpt } : {}),
          ...(data.bodyMarkdown !== undefined ? { bodyMarkdown: data.bodyMarkdown } : {}),
          ...(data.coverImageUrl !== undefined ? { coverImageUrl: data.coverImageUrl } : {}),
          ...(data.metaDescription !== undefined
            ? { metaDescription: data.metaDescription }
            : {}),
          ...(nextStatus !== undefined
            ? {
                status: nextStatus,
                publishedAt:
                  nextStatus === CmsPageStatus.PUBLISHED
                    ? existing.publishedAt ?? new Date()
                    : existing.publishedAt,
              }
            : {}),
        },
      });
      await this.writeAudit(transaction, actor.id, "admin.blog.updated", "blog_post", updated.id, {});
      return mapBlogPost(updated);
    });
  }

  async listMatches(
    query: AdminMatchQuery,
  ): Promise<AdminPage<AdminMatchRecord>> {
    const where: Prisma.MatchWhereInput = {
      ...(query.status ? { status: query.status as MatchStatus } : {}),
      ...(query.userId
        ? {
            OR: [{ userAId: query.userId }, { userBId: query.userId }],
          }
        : {}),
      ...(query.q
        ? {
            OR: [
              ...(isUuid(query.q) ? [{ id: query.q }] : []),
              { userA: { username: { contains: query.q, mode: "insensitive" } } },
              { userB: { username: { contains: query.q, mode: "insensitive" } } },
              {
                userA: {
                  displayName: { contains: query.q, mode: "insensitive" },
                },
              },
              {
                userB: {
                  displayName: { contains: query.q, mode: "insensitive" },
                },
              },
            ],
          }
        : {}),
    };
    const [rows, total] = await this.database.$transaction([
      this.database.match.findMany({
        where,
        orderBy: [{ matchedAt: "desc" }, { id: "desc" }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        select: {
          id: true,
          status: true,
          matchedAt: true,
          unmatchedAt: true,
          interestId: true,
          createdAt: true,
          userA: {
            select: {
              id: true,
              username: true,
              displayName: true,
              profilePhotoMediaId: true,
            },
          },
          userB: {
            select: {
              id: true,
              username: true,
              displayName: true,
              profilePhotoMediaId: true,
            },
          },
          conversation: { select: { id: true, _count: { select: { messages: true } } } },
        },
      }),
      this.database.match.count({ where }),
    ]);
    return {
      items: rows.map((match) => ({
        id: match.id,
        status: match.status,
        matchedAt: match.matchedAt,
        unmatchedAt: match.unmatchedAt,
        interestId: match.interestId,
        conversationId: match.conversation?.id ?? null,
        userAId: match.userA.id,
        userAUsername: match.userA.username,
        userADisplayName: match.userA.displayName,
        userAProfilePhotoMediaId: match.userA.profilePhotoMediaId,
        userBId: match.userB.id,
        userBUsername: match.userB.username,
        userBDisplayName: match.userB.displayName,
        userBProfilePhotoMediaId: match.userB.profilePhotoMediaId,
        messageCount: match.conversation?._count.messages ?? 0,
        createdAt: match.createdAt,
      })),
      total,
    };
  }

  async matchesStats(now: Date): Promise<AdminMatchesStatsRecord> {
    const dayStart = startOfIstDay(now);
    const [
      totalMatches,
      activeMatches,
      unmatchedMatches,
      withMessages,
      matchedToday,
    ] = await Promise.all([
      this.database.match.count(),
      this.database.match.count({ where: { status: MatchStatus.ACTIVE } }),
      this.database.match.count({ where: { status: MatchStatus.UNMATCHED } }),
      // Approximation: match threads that exist (avoids nested messages EXISTS).
      this.database.conversation.count({
        where: { matchId: { not: null } },
      }),
      this.database.match.count({ where: { matchedAt: { gte: dayStart } } }),
    ]);
    return {
      totalMatches,
      activeMatches,
      unmatchedMatches,
      withMessages,
      matchedToday,
    };
  }

  async referralsStats(now: Date): Promise<AdminReferralsStatsRecord> {
    const dayStart = startOfIstDay(now);
    const weekStart = new Date(dayStart.getTime() - 6 * 24 * 60 * 60 * 1000);
    const monthStart = new Date(dayStart.getTime() - 29 * 24 * 60 * 60 * 1000);
    const trendStart = new Date(dayStart.getTime() - 13 * 24 * 60 * 60 * 1000);

    const [statsRows, trendDays] = await Promise.all([
      this.database.$queryRaw<
        Array<{
          totalReferrals: number;
          referralsToday: number;
          referralsLast7Days: number;
          referralsLast30Days: number;
          activeReferrers: number;
          totalRewardPointsPaid: number;
          rewardPerReferral: number | null;
          referralCodesIssued: number;
          referredSignups: number;
          totalConsumerUsers: number;
        }>
      >`
        SELECT
          (
            SELECT COUNT(*)::int FROM referrals
          ) AS "totalReferrals",
          (
            SELECT COUNT(*)::int FROM referrals
            WHERE "createdAt" >= ${dayStart}
          ) AS "referralsToday",
          (
            SELECT COUNT(*)::int FROM referrals
            WHERE "createdAt" >= ${weekStart}
          ) AS "referralsLast7Days",
          (
            SELECT COUNT(*)::int FROM referrals
            WHERE "createdAt" >= ${monthStart}
          ) AS "referralsLast30Days",
          (
            SELECT COUNT(DISTINCT "referrerUserId")::int FROM referrals
          ) AS "activeReferrers",
          (
            SELECT COALESCE(SUM("rewardPoints"), 0)::int FROM referrals
          ) AS "totalRewardPointsPaid",
          (
            SELECT "rewardPoints" FROM referrals
            ORDER BY "createdAt" DESC
            LIMIT 1
          ) AS "rewardPerReferral",
          (
            SELECT COUNT(*)::int FROM referral_codes
          ) AS "referralCodesIssued",
          (
            SELECT COUNT(*)::int FROM users
            WHERE role = 'USER'
              AND "isSystemAccount" = false
              AND "referredByUserId" IS NOT NULL
          ) AS "referredSignups",
          (
            SELECT COUNT(*)::int FROM users
            WHERE role = 'USER'
              AND "isSystemAccount" = false
          ) AS "totalConsumerUsers"
      `,
      this.database.$queryRaw<Array<{ day: string; count: number }>>`
        SELECT
          to_char(
            ("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
            'YYYY-MM-DD'
          ) AS day,
          COUNT(*)::int AS count
        FROM referrals
        WHERE "createdAt" >= ${trendStart}
        GROUP BY 1
      `,
    ]);

    const stats = statsRows[0];
    const totalReferrals = Number(stats?.totalReferrals ?? 0);
    const referralsToday = Number(stats?.referralsToday ?? 0);
    const referralsLast7Days = Number(stats?.referralsLast7Days ?? 0);
    const referralsLast30Days = Number(stats?.referralsLast30Days ?? 0);
    const activeReferrers = Number(stats?.activeReferrers ?? 0);
    const referralCodesIssued = Number(stats?.referralCodesIssued ?? 0);
    const referredSignups = Number(stats?.referredSignups ?? 0);
    const totalConsumerUsers = Number(stats?.totalConsumerUsers ?? 0);
    const totalRewardPointsPaid = Number(stats?.totalRewardPointsPaid ?? 0);
    const rewardPerReferral = Number(stats?.rewardPerReferral ?? 0);
    const referredSignupShare = totalConsumerUsers
      ? Math.round((referredSignups / totalConsumerUsers) * 1000) / 10
      : 0;

    return {
      totalReferrals,
      referralsToday,
      referralsLast7Days,
      referralsLast30Days,
      activeReferrers,
      referralCodesIssued,
      referredSignupShare,
      totalRewardPointsPaid,
      rewardPerReferral,
      sharingActive: referralsLast7Days > 0,
      referralsTrend: seriesFromCounts(trendStart, 14, trendDays),
    };
  }

  async listReferrals(
    query: AdminReferralQuery,
  ): Promise<AdminPage<AdminReferralRecord>> {
    const where: Prisma.ReferralWhereInput = {
      ...(query.referrerUserId ? { referrerUserId: query.referrerUserId } : {}),
      ...(query.q
        ? {
            OR: [
              {
                referrer: {
                  username: { contains: query.q, mode: "insensitive" },
                },
              },
              {
                referrer: {
                  displayName: { contains: query.q, mode: "insensitive" },
                },
              },
              {
                referred: {
                  username: { contains: query.q, mode: "insensitive" },
                },
              },
              {
                referred: {
                  displayName: { contains: query.q, mode: "insensitive" },
                },
              },
            ],
          }
        : {}),
    };

    const [rows, total] = await this.database.$transaction([
      this.database.referral.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        select: {
          id: true,
          referrerUserId: true,
          referredUserId: true,
          rewardPoints: true,
          status: true,
          createdAt: true,
          referrer: {
            select: { username: true, displayName: true },
          },
          referred: {
            select: { username: true, displayName: true },
          },
        },
      }),
      this.database.referral.count({ where }),
    ]);

    return {
      items: rows.map((row) => ({
        id: row.id,
        referrerUserId: row.referrerUserId,
        referrerUsername: row.referrer.username,
        referrerDisplayName: row.referrer.displayName,
        referredUserId: row.referredUserId,
        referredUsername: row.referred.username,
        referredDisplayName: row.referred.displayName,
        rewardPoints: row.rewardPoints,
        status: row.status,
        createdAt: row.createdAt,
      })),
      total,
    };
  }

  async listReferralLeaderboard(
    query: OffsetPage,
  ): Promise<AdminPage<AdminReferralLeaderboardRecord>> {
    const skip = (query.page - 1) * query.pageSize;
    const take = query.pageSize;
    const [totalRows, rows] = await Promise.all([
      this.database.$queryRaw<Array<{ total: number }>>`
        SELECT COUNT(DISTINCT "referrerUserId")::int AS total
        FROM referrals
      `,
      this.database.$queryRaw<
        Array<{
          userId: string;
          username: string | null;
          displayName: string | null;
          profilePhotoMediaId: string | null;
          referralCode: string | null;
          referralCount: number;
          totalEarned: number;
          lastReferralAt: Date | null;
        }>
      >`
        WITH ranked AS (
          SELECT
            "referrerUserId" AS "userId",
            COUNT(*)::int AS "referralCount",
            COALESCE(SUM("rewardPoints"), 0)::int AS "totalEarned",
            MAX("createdAt") AS "lastReferralAt"
          FROM referrals
          GROUP BY "referrerUserId"
        )
        SELECT
          r."userId",
          u.username,
          u."displayName",
          u."profilePhotoMediaId",
          rc.code AS "referralCode",
          r."referralCount",
          r."totalEarned",
          r."lastReferralAt"
        FROM ranked r
        LEFT JOIN users u ON u.id = r."userId"
        LEFT JOIN referral_codes rc ON rc."userId" = r."userId"
        ORDER BY r."referralCount" DESC, r."userId" ASC
        LIMIT ${take} OFFSET ${skip}
      `,
    ]);

    return {
      total: Number(totalRows[0]?.total ?? 0),
      items: rows.map((row) => ({
        userId: row.userId,
        username: row.username ?? "unknown",
        displayName: row.displayName ?? null,
        profilePhotoMediaId: row.profilePhotoMediaId ?? null,
        referralCode: row.referralCode ?? "—",
        referralCount: Number(row.referralCount),
        totalEarned: Number(row.totalEarned),
        lastReferralAt: row.lastReferralAt,
      })),
    };
  }

  async lookupReferralCode(
    code: string,
  ): Promise<AdminReferralCodeLookupRecord | null> {
    const normalized = normalizeReferralCode(code);
    const row = await this.database.referralCode.findUnique({
      where: { code: normalized },
      select: {
        code: true,
        createdAt: true,
        user: {
          select: {
            id: true,
            username: true,
            displayName: true,
            profilePhotoMediaId: true,
            status: true,
          },
        },
      },
    });
    if (!row) return null;

    const aggregate = await this.database.referral.aggregate({
      where: { referrerUserId: row.user.id },
      _count: { _all: true },
      _sum: { rewardPoints: true },
    });

    return {
      code: row.code,
      userId: row.user.id,
      username: row.user.username,
      displayName: row.user.displayName,
      profilePhotoMediaId: row.user.profilePhotoMediaId,
      userStatus: row.user.status,
      referralCount: aggregate._count._all,
      totalEarned: aggregate._sum.rewardPoints ?? 0,
      codeCreatedAt: row.createdAt,
    };
  }

  async listConversations(
    query: AdminConversationQuery,
  ): Promise<AdminPage<AdminConversationRecord>> {
    const bucket = query.bucket ?? "all";
    const where: Prisma.ConversationWhereInput = {
      ...(query.q
        ? {
            OR: [
              ...(isUuid(query.q) ? [{ id: query.q }, { matchId: query.q }] : []),
              {
                members: {
                  some: {
                    user: {
                      username: { contains: query.q, mode: "insensitive" },
                    },
                  },
                },
              },
              {
                members: {
                  some: {
                    user: {
                      displayName: { contains: query.q, mode: "insensitive" },
                    },
                  },
                },
              },
            ],
          }
        : {}),
    };

    if (bucket === "active") {
      where.status = ConversationStatus.ACTIVE;
    } else if (bucket === "closed") {
      where.status = ConversationStatus.CLOSED;
    } else if (bucket === "reported") {
      where.messages = { some: openReportMessageFilter };
    }

    const [rows, total] = await this.database.$transaction([
      this.database.conversation.findMany({
        where,
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        select: conversationAdminSelect,
      }),
      this.database.conversation.count({ where }),
    ]);

    const reportCounts = await this.openReportCountsByConversation(
      rows.map((row) => row.id),
    );

    return {
      items: rows.map((row) =>
        mapAdminConversation(row, reportCounts.get(row.id) ?? 0),
      ),
      total,
    };
  }

  async conversationsStats(now: Date): Promise<AdminConversationsStatsRecord> {
    const dayStart = startOfIstDay(now);
    // Skip full-table message.COUNT — it was a top cause of admin 502s.
    // messagesToday uses createdAt range (index-friendly); totalMessages omitted.
    const [
      totalConversations,
      activeConversations,
      closedConversations,
      reportedConversations,
      messagesToday,
    ] = await Promise.all([
      this.database.conversation.count(),
      this.database.conversation.count({
        where: { status: ConversationStatus.ACTIVE },
      }),
      this.database.conversation.count({
        where: { status: ConversationStatus.CLOSED },
      }),
      this.database.conversation.count({
        where: { messages: { some: openReportMessageFilter } },
      }),
      this.database.message.count({
        where: { createdAt: { gte: dayStart }, deletedForEveryoneAt: null },
      }),
    ]);
    return {
      totalConversations,
      activeConversations,
      closedConversations,
      reportedConversations,
      totalMessages: 0,
      messagesToday,
    };
  }

  async listConversationMessages(
    conversationId: string,
    query: OffsetPage,
  ): Promise<AdminPage<AdminConversationMessageRecord>> {
    const where: Prisma.MessageWhereInput = { conversationId };
    const [rows, total] = await this.database.$transaction([
      this.database.message.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        select: {
          id: true,
          conversationId: true,
          type: true,
          body: true,
          deletedForEveryoneAt: true,
          createdAt: true,
          sender: { select: { id: true, username: true } },
          mediaAsset: { select: { id: true, mimeType: true } },
          reports: {
            where: {
              status: { in: [ReportStatus.OPEN, ReportStatus.UNDER_REVIEW] },
            },
            select: { id: true },
          },
        },
      }),
      this.database.message.count({ where }),
    ]);
    return {
      items: rows.map((message) => mapAdminConversationMessage(message)),
      total,
    };
  }

  deleteMessageForEveryone(
    data: DeleteAdminMessageData,
  ): Promise<AdminConversationMessageRecord | null> {
    return this.database.$transaction(
      async (transaction) => {
        const actor = await transaction.user.findFirst({
          where: {
            id: data.actorId,
            status: UserStatus.ACTIVE,
            role: {
              in: [
                UserRole.MODERATOR,
                UserRole.ADMIN,
                UserRole.SUPER_ADMIN,
              ],
            },
          },
          select: { id: true },
        });
        if (!actor) throw new AdminHierarchyError();

        const message = await transaction.message.findUnique({
          where: { id: data.messageId },
          select: {
            id: true,
            conversationId: true,
            senderId: true,
            type: true,
            body: true,
            deletedForEveryoneAt: true,
            createdAt: true,
            mediaAssetId: true,
            sender: { select: { id: true, username: true } },
            mediaAsset: { select: { id: true, mimeType: true } },
            reports: {
              where: {
                status: { in: [ReportStatus.OPEN, ReportStatus.UNDER_REVIEW] },
              },
              select: { id: true },
            },
          },
        });
        if (!message) return null;
        if (message.deletedForEveryoneAt) throw new AdminStateConflictError();

        const deletedAt = new Date();
        await transaction.message.update({
          where: { id: message.id },
          data: {
            body: null,
            mediaAssetId: null,
            deletedForEveryoneAt: deletedAt,
          },
        });
        if (message.mediaAssetId) {
          await transaction.mediaAsset.update({
            where: { id: message.mediaAssetId },
            data: { deletedAt },
          });
        }
        await transaction.moderationAction.create({
          data: {
            actorId: data.actorId,
            targetUserId: message.senderId,
            actionCode: "MESSAGE_REMOVED",
            note: data.note ?? null,
            metadata: {
              messageId: message.id,
              conversationId: message.conversationId,
            },
          },
        });
        await transaction.auditLog.create({
          data: {
            actorType: AuditActorType.ADMIN,
            actorUserId: data.actorId,
            action: "admin.message.deleted",
            resourceType: "message",
            resourceId: message.id,
            metadata: {
              actionCode: "MESSAGE_REMOVED",
              conversationId: message.conversationId,
            },
          },
        });
        return mapAdminConversationMessage({
          ...message,
          body: null,
          deletedForEveryoneAt: deletedAt,
          mediaAsset: null,
        });
      },
      ADMIN_WRITE_TX,
    );
  }

  private async openReportCountsByConversation(
    conversationIds: string[],
  ): Promise<Map<string, number>> {
    if (conversationIds.length === 0) return new Map();
    const rows = await this.database.message.findMany({
      where: {
        conversationId: { in: conversationIds },
        reports: {
          some: {
            status: { in: [ReportStatus.OPEN, ReportStatus.UNDER_REVIEW] },
          },
        },
      },
      select: { conversationId: true },
    });
    const counts = new Map<string, number>();
    for (const row of rows) {
      counts.set(row.conversationId, (counts.get(row.conversationId) ?? 0) + 1);
    }
    return counts;
  }

  async listMedia(
    query: AdminMediaQuery,
  ): Promise<AdminPage<AdminMediaRecord>> {
    const where: Prisma.MediaAssetWhereInput = {
      ...(query.includeDeleted ? {} : { deletedAt: null }),
      ...(query.kind ? { kind: query.kind as MediaKind } : {}),
      ...(query.visibility
        ? { visibility: query.visibility as MediaVisibility }
        : {}),
      ...(query.ownerUserId ? { ownerUserId: query.ownerUserId } : {}),
      ...(query.q
        ? {
            owner: {
              username: { contains: query.q, mode: "insensitive" },
            },
          }
        : {}),
    };
    const [rows, total] = await this.database.$transaction([
      this.database.mediaAsset.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        select: {
          id: true,
          kind: true,
          visibility: true,
          mimeType: true,
          byteSize: true,
          width: true,
          height: true,
          ownerUserId: true,
          deletedAt: true,
          createdAt: true,
          owner: { select: { username: true } },
        },
      }),
      this.database.mediaAsset.count({ where }),
    ]);
    return {
      items: rows.map((media) => ({
        id: media.id,
        kind: media.kind,
        visibility: media.visibility,
        mimeType: media.mimeType,
        byteSize: media.byteSize,
        width: media.width,
        height: media.height,
        ownerUserId: media.ownerUserId,
        ownerUsername: media.owner?.username ?? null,
        deletedAt: media.deletedAt,
        createdAt: media.createdAt,
      })),
      total,
    };
  }

  async getMediaContent(
    mediaId: string,
  ): Promise<AdminMediaContentRecord | null> {
    const media = await this.database.mediaAsset.findUnique({
      where: { id: mediaId },
      select: {
        storageKey: true,
        mimeType: true,
        checksumSha256: true,
      },
    });
    if (!media) return null;
    return {
      storageKey: media.storageKey,
      mimeType: media.mimeType,
      checksumSha256: media.checksumSha256,
    };
  }

  updateMedia(data: UpdateMediaData): Promise<AdminMediaUpdateResult | null> {
    return this.database.$transaction(async (transaction) => {
      const actor = await this.requireAdminActor(transaction, data.actorId);
      const existing = await transaction.mediaAsset.findUnique({
        where: { id: data.mediaId },
        select: { id: true, deletedAt: true, storageKey: true },
      });
      if (!existing) return null;
      if (data.deleted && !existing.deletedAt) {
        const asset = await transaction.mediaAsset.findUnique({
          where: { id: existing.id },
          select: { ownerUserId: true, kind: true, mimeType: true },
        });
        const isUserPhoto = Boolean(
          asset?.ownerUserId &&
            asset.kind !== MediaKind.CHAT_IMAGE &&
            asset.mimeType.startsWith("image/"),
        );
        if (isUserPhoto && asset?.ownerUserId) {
          if (!data.reason?.trim()) throw new PhotoReasonRequiredError();
          await removeOwnedPhoto(transaction, {
            actorId: actor.id,
            userId: asset.ownerUserId,
            mediaId: existing.id,
            reason: data.reason.trim(),
          });
        }
      }
      const shouldPurge = Boolean(data.deleted && data.purgeStorage);
      const updated = await transaction.mediaAsset.update({
        where: { id: existing.id },
        data: { deletedAt: data.deleted ? new Date() : null },
        select: {
          id: true,
          kind: true,
          visibility: true,
          mimeType: true,
          byteSize: true,
          width: true,
          height: true,
          ownerUserId: true,
          deletedAt: true,
          createdAt: true,
          storageKey: true,
          owner: { select: { username: true } },
        },
      });
      await this.writeAudit(
        transaction,
        actor.id,
        shouldPurge
          ? "admin.media.purged"
          : data.deleted
            ? "admin.media.deleted"
            : "admin.media.restored",
        "media_asset",
        updated.id,
        shouldPurge ? { storageKey: existing.storageKey } : {},
      );
      return {
        media: {
          id: updated.id,
          kind: updated.kind,
          visibility: updated.visibility,
          mimeType: updated.mimeType,
          byteSize: updated.byteSize,
          width: updated.width,
          height: updated.height,
          ownerUserId: updated.ownerUserId,
          ownerUsername: updated.owner?.username ?? null,
          deletedAt: updated.deletedAt,
          createdAt: updated.createdAt,
        },
        storageKey: shouldPurge ? existing.storageKey : null,
        purgedStorage: shouldPurge,
      };
    });
  }

  async listOutboxEvents(
    query: AdminOutboxQuery,
  ): Promise<AdminPage<AdminOutboxEventRecord>> {
    const where: Prisma.OutboxEventWhereInput = {
      ...(query.status ? { status: query.status as OutboxStatus } : {}),
      ...(query.eventType ? { eventType: query.eventType } : {}),
      ...(query.aggregateType ? { aggregateType: query.aggregateType } : {}),
    };
    const [rows, total] = await this.database.$transaction([
      this.database.outboxEvent.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
      this.database.outboxEvent.count({ where }),
    ]);
    return {
      items: rows.map((event) => ({
        id: event.id,
        eventType: event.eventType,
        aggregateType: event.aggregateType,
        aggregateId: event.aggregateId,
        payload: event.payload as Record<string, unknown>,
        status: event.status,
        attempts: event.attempts,
        availableAt: event.availableAt,
        processedAt: event.processedAt,
        lastError: event.lastError,
        createdAt: event.createdAt,
      })),
      total,
    };
  }

  retryOutboxEvent(
    actorId: string,
    eventId: string,
  ): Promise<AdminOutboxEventRecord | null> {
    return this.database.$transaction(async (transaction) => {
      const actor = await this.requireAdminActor(transaction, actorId);
      const existing = await transaction.outboxEvent.findUnique({
        where: { id: eventId },
      });
      if (!existing) return null;
      if (existing.status === OutboxStatus.PROCESSED) {
        throw new AdminStateConflictError();
      }
      const updated = await transaction.outboxEvent.update({
        where: { id: existing.id },
        data: {
          status: OutboxStatus.PENDING,
          lastError: null,
          availableAt: new Date(),
        },
      });
      await this.writeAudit(
        transaction,
        actor.id,
        "admin.outbox.retried",
        "outbox_event",
        updated.id,
        { eventType: updated.eventType },
      );
      return {
        id: updated.id,
        eventType: updated.eventType,
        aggregateType: updated.aggregateType,
        aggregateId: updated.aggregateId,
        payload: updated.payload as Record<string, unknown>,
        status: updated.status,
        attempts: updated.attempts,
        availableAt: updated.availableAt,
        processedAt: updated.processedAt,
        lastError: updated.lastError,
        createdAt: updated.createdAt,
      };
    });
  }

  async listEmailJobs(
    query: AdminEmailJobQuery,
  ): Promise<AdminPage<AdminEmailJobRecord>> {
    const where: Prisma.EmailJobWhereInput = {
      ...(query.status ? { status: query.status as EmailJobStatus } : {}),
      ...(query.type ? { type: query.type as EmailJobType } : {}),
    };
    const [rows, total] = await this.database.$transaction([
      this.database.emailJob.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
      this.database.emailJob.count({ where }),
    ]);
    return {
      items: rows.map((job) => ({
        id: job.id,
        type: job.type,
        toEmailMasked: maskEmail(job.toEmail),
        payloadSummary: summarizeEmailPayload(job.payload),
        status: job.status,
        attempts: job.attempts,
        availableAt: job.availableAt,
        sentAt: job.sentAt,
        lastError: job.lastError,
        createdAt: job.createdAt,
      })),
      total,
    };
  }

  retryEmailJob(
    actorId: string,
    jobId: string,
  ): Promise<AdminEmailJobRecord | null> {
    return this.database.$transaction(async (transaction) => {
      const actor = await this.requireAdminActor(transaction, actorId);
      const existing = await transaction.emailJob.findUnique({
        where: { id: jobId },
      });
      if (!existing) return null;
      if (existing.status === EmailJobStatus.SENT) {
        throw new AdminStateConflictError();
      }
      const updated = await transaction.emailJob.update({
        where: { id: existing.id },
        data: {
          status: EmailJobStatus.PENDING,
          lastError: null,
          lockedAt: null,
          availableAt: new Date(),
        },
      });
      await this.writeAudit(
        transaction,
        actor.id,
        "admin.email_job.retried",
        "email_job",
        updated.id,
        { type: updated.type },
      );
      return {
        id: updated.id,
        type: updated.type,
        toEmailMasked: maskEmail(updated.toEmail),
        payloadSummary: summarizeEmailPayload(updated.payload),
        status: updated.status,
        attempts: updated.attempts,
        availableAt: updated.availableAt,
        sentAt: updated.sentAt,
        lastError: updated.lastError,
        createdAt: updated.createdAt,
      };
    });
  }

  async listHashtags(
    query: AdminHashtagQuery,
  ): Promise<AdminPage<AdminHashtagRecord>> {
    const where: Prisma.HashtagWhereInput = query.q
      ? { tag: { contains: query.q.toLowerCase(), mode: "insensitive" } }
      : {};
    const [rows, total] = await this.database.$transaction([
      this.database.hashtag.findMany({
        where,
        orderBy: [{ postCount: "desc" }, { lastUsedAt: "desc" }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        select: {
          id: true,
          tag: true,
          postCount: true,
          lastUsedAt: true,
          createdAt: true,
        },
      }),
      this.database.hashtag.count({ where }),
    ]);
    return {
      items: rows.map((tag) => ({
        id: tag.id,
        tag: tag.tag,
        postCount: tag.postCount,
        lastUsedAt: tag.lastUsedAt,
        createdAt: tag.createdAt,
      })),
      total,
    };
  }

  deleteHashtag(
    actorId: string,
    hashtagId: string,
  ): Promise<AdminHashtagRecord | null> {
    return this.database.$transaction(async (transaction) => {
      const actor = await this.requireAdminActor(transaction, actorId);
      const existing = await transaction.hashtag.findUnique({
        where: { id: hashtagId },
        select: {
          id: true,
          tag: true,
          postCount: true,
          lastUsedAt: true,
          createdAt: true,
        },
      });
      if (!existing) return null;
      await transaction.hashtag.delete({ where: { id: existing.id } });
      await this.writeAudit(
        transaction,
        actor.id,
        "admin.hashtag.deleted",
        "hashtag",
        existing.id,
        { tag: existing.tag },
      );
      return {
        id: existing.id,
        tag: existing.tag,
        postCount: existing.postCount,
        lastUsedAt: existing.lastUsedAt,
        createdAt: existing.createdAt,
      };
    });
  }

  async analytics(now: Date): Promise<AdminAnalyticsRecord> {
    const days = 30;
    const start = addDays(startOfIstDay(now), -(days - 1));
    const demographicsWhere = {
      deletedAt: null,
      status: { not: UserStatus.DELETED },
    } as const;

    const [userDays, postDays, reportDays, genderGroups, ageGroups, countryGroups, demographicsTotal] =
      await Promise.all([
      this.database.$queryRaw<Array<{ day: string; count: number }>>`
        SELECT to_char(("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS day,
               COUNT(*)::int AS count
        FROM users
        WHERE "createdAt" >= ${start} AND "deletedAt" IS NULL
        GROUP BY 1
      `,
      this.database.$queryRaw<Array<{ day: string; count: number }>>`
        SELECT to_char(("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS day,
               COUNT(*)::int AS count
        FROM posts
        WHERE "createdAt" >= ${start} AND "deletedAt" IS NULL
        GROUP BY 1
      `,
      this.database.$queryRaw<Array<{ day: string; count: number }>>`
        SELECT to_char(("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS day,
               COUNT(*)::int AS count
        FROM reports
        WHERE "createdAt" >= ${start}
        GROUP BY 1
      `,
      this.database.user.groupBy({
        by: ["gender"],
        where: demographicsWhere,
        _count: { _all: true },
      }),
      this.database.user.groupBy({
        by: ["ageRange"],
        where: demographicsWhere,
        _count: { _all: true },
      }),
      this.database.user.groupBy({
        by: ["country"],
        where: demographicsWhere,
        _count: { _all: true },
        orderBy: { _count: { country: "desc" } },
        take: 20,
      }),
      this.database.user.count({ where: demographicsWhere }),
    ]);

    return {
      userSignups: seriesFromCounts(start, days, userDays),
      postsCreated: seriesFromCounts(start, days, postDays),
      reportsFiled: seriesFromCounts(start, days, reportDays),
      demographics: {
        totalUsers: demographicsTotal,
        gender: buildDemographicBuckets(
          genderGroups.map((row) => ({
            key: row.gender,
            count: row._count._all,
          })),
          demographicsTotal,
          formatGenderLabel,
        ),
        ageRanges: buildDemographicBuckets(
          ageGroups.map((row) => ({
            key: row.ageRange,
            count: row._count._all,
          })),
          demographicsTotal,
          formatAgeRangeLabel,
          ageRangeSortKey,
        ),
        countries: buildDemographicBuckets(
          countryGroups.map((row) => ({
            key: row.country,
            count: row._count._all,
          })),
          demographicsTotal,
          (key) => key.trim() || "Unknown",
        ),
      },
    };
  }

  private async requireAdminActor(
    transaction: Prisma.TransactionClient,
    actorId: string,
  ): Promise<{ id: string }> {
    const actor = await transaction.user.findFirst({
      where: {
        id: actorId,
        status: UserStatus.ACTIVE,
        role: { in: [UserRole.ADMIN, UserRole.SUPER_ADMIN] },
      },
      select: { id: true },
    });
    if (!actor) throw new AdminHierarchyError();
    return actor;
  }

  private async writeAudit(
    transaction: Prisma.TransactionClient,
    actorId: string,
    action: string,
    resourceType: string,
    resourceId: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await transaction.auditLog.create({
      data: {
        actorType: AuditActorType.ADMIN,
        actorUserId: actorId,
        action,
        resourceType,
        resourceId,
        metadata: metadata as Prisma.InputJsonValue,
      },
    });
  }

  private mutateComment<T>(
    actorId: string,
    commentId: string,
    mutate: (
      transaction: Prisma.TransactionClient,
      comment: {
        id: string;
        postId: string;
        authorId: string;
        isHidden: boolean;
        deletedAt: Date | null;
      },
    ) => Promise<T>,
  ): Promise<T | null> {
    return this.database.$transaction(
      async (transaction) => {
        const actor = await transaction.user.findFirst({
          where: {
            id: actorId,
            status: UserStatus.ACTIVE,
            role: {
              in: [UserRole.MODERATOR, UserRole.ADMIN, UserRole.SUPER_ADMIN],
            },
          },
          select: { id: true },
        });
        if (!actor) throw new AdminHierarchyError();
        const comment = await transaction.comment.findUnique({
          where: { id: commentId },
          select: {
            id: true,
            postId: true,
            authorId: true,
            isHidden: true,
            deletedAt: true,
          },
        });
        if (!comment) return null;
        return mutate(transaction, comment);
      },
      ADMIN_WRITE_TX,
    );
  }

  private mutatePost<T>(
    actorId: string,
    postId: string,
    mutate: (
      transaction: Prisma.TransactionClient,
      post: { id: string; authorId: string; isHidden: boolean; deletedAt: Date | null },
    ) => Promise<T>,
  ): Promise<T | null> {
    return this.database.$transaction(
      async (transaction) => {
        const actor = await transaction.user.findFirst({
          where: {
            id: actorId,
            status: UserStatus.ACTIVE,
            role: {
              in: [
                UserRole.MODERATOR,
                UserRole.ADMIN,
                UserRole.SUPER_ADMIN,
              ],
            },
          },
          select: { id: true },
        });
        if (!actor) throw new AdminHierarchyError();
        const post = await transaction.post.findUnique({
          where: { id: postId },
          select: {
            id: true,
            authorId: true,
            isHidden: true,
            deletedAt: true,
          },
        });
        if (!post) return null;
        return mutate(transaction, post);
      },
      ADMIN_WRITE_TX,
    );
  }

  async walletStats(): Promise<AdminWalletStatsRecord> {
    const [aggregate, adminAdjustmentsCount] = await Promise.all([
      this.database.wallet.aggregate({
        _count: { userId: true },
        _sum: { balance: true, lifetimeEarned: true },
      }),
      this.database.walletTransaction.count({
        where: { type: WalletTransactionType.ADMIN_ADJUST },
      }),
    ]);
    return {
      totalWallets: aggregate._count.userId,
      totalBalance: aggregate._sum.balance ?? 0,
      totalLifetimeEarned: aggregate._sum.lifetimeEarned ?? 0,
      adminAdjustmentsCount,
    };
  }

  async getWalletUser(userId: string): Promise<AdminWalletUserRecord | null> {
    const user = await this.database.user.findFirst({
      where: { id: userId, ...consumerPlatformUserWhere },
      select: {
        id: true,
        username: true,
        displayName: true,
        wallet: {
          select: {
            balance: true,
            lifetimeEarned: true,
            lifetimeSpent: true,
          },
        },
      },
    });
    if (!user) return null;
    return {
      userId: user.id,
      username: user.username,
      displayName: user.displayName,
      balance: user.wallet?.balance ?? 0,
      lifetimeEarned: user.wallet?.lifetimeEarned ?? 0,
      lifetimeSpent: user.wallet?.lifetimeSpent ?? 0,
    };
  }

  adjustWallet(data: AdminAdjustWalletData): Promise<AdminWalletAdjustResultRecord> {
    return this.database.$transaction(async (transaction) => {
      const actor = await this.requireAdminActor(transaction, data.actorId);
      const user = await transaction.user.findFirst({
        where: { id: data.userId, ...consumerPlatformUserWhere },
        select: { id: true, username: true },
      });
      if (!user) throw new AdminStateConflictError();

      const existing = await transaction.wallet.findUnique({
        where: { userId: data.userId },
      });
      if (!existing) {
        await transaction.wallet.create({
          data: {
            userId: data.userId,
            balance: 0,
            lifetimeEarned: 0,
            lifetimeSpent: 0,
          },
        });
      }

      const adjustmentId = randomUUID();
      const idempotencyKey = `admin-adjust:${adjustmentId}`;
      const description =
        data.note?.trim() ||
        (data.direction === "credit" ? "Admin credit" : "Admin debit");

      if (data.direction === "credit") {
        await creditWallet(transaction, {
          userId: data.userId,
          amount: data.points,
          type: WalletTransactionType.ADMIN_ADJUST,
          idempotencyKey,
          referenceType: "admin_adjust",
          referenceId: adjustmentId,
          description,
        });
      } else {
        try {
          await debitWallet(transaction, {
            userId: data.userId,
            amount: data.points,
            type: WalletTransactionType.ADMIN_ADJUST,
            idempotencyKey,
            referenceType: "admin_adjust",
            referenceId: adjustmentId,
            description,
          });
        } catch (error) {
          if (error instanceof InsufficientWalletBalanceError) {
            throw error;
          }
          throw error;
        }
      }

      const updated = await transaction.wallet.findUniqueOrThrow({
        where: { userId: data.userId },
        select: { balance: true, lifetimeEarned: true, lifetimeSpent: true },
      });

      await this.writeAudit(
        transaction,
        actor.id,
        "admin.wallet.adjusted",
        "wallet",
        data.userId,
        {
          direction: data.direction,
          points: data.points,
          note: data.note ?? null,
        },
      );

      return {
        userId: user.id,
        username: user.username,
        balance: updated.balance,
        lifetimeEarned: updated.lifetimeEarned,
        lifetimeSpent: updated.lifetimeSpent,
        direction: data.direction,
        points: data.points,
      };
    });
  }

  async listWalletTransactions(
    query: AdminWalletTransactionQuery,
  ): Promise<AdminPage<AdminWalletTransactionRecord>> {
    const where: Prisma.WalletTransactionWhereInput = {
      ...(query.userId ? { walletUserId: query.userId } : {}),
      ...(query.type ? { type: query.type } : {}),
      ...(query.q
        ? {
            OR: [
              ...(isUuid(query.q) ? [{ id: query.q }, { walletUserId: query.q }] : []),
              {
                wallet: {
                  user: {
                    username: { contains: query.q, mode: "insensitive" },
                  },
                },
              },
              {
                wallet: {
                  user: {
                    displayName: { contains: query.q, mode: "insensitive" },
                  },
                },
              },
              { description: { contains: query.q, mode: "insensitive" } },
            ],
          }
        : {}),
    };

    const [rows, total] = await this.database.$transaction([
      this.database.walletTransaction.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        select: {
          id: true,
          walletUserId: true,
          type: true,
          amount: true,
          balanceAfter: true,
          description: true,
          createdAt: true,
          wallet: {
            select: {
              user: { select: { username: true } },
            },
          },
        },
      }),
      this.database.walletTransaction.count({ where }),
    ]);

    return {
      items: rows.map((row) => ({
        id: row.id,
        userId: row.walletUserId,
        username: row.wallet.user.username,
        type: row.type,
        amount: row.amount,
        balanceAfter: row.balanceAfter,
        description: row.description,
        createdAt: row.createdAt,
      })),
      total,
    };
  }

  async listPointPurchaseRates(
    query: OffsetPage,
  ): Promise<AdminPage<AdminPointPurchaseRateRecord>> {
    const [rows, total] = await this.database.$transaction([
      this.database.pointPurchaseRate.findMany({
        orderBy: [{ sortOrder: "asc" }, { createdAt: "desc" }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
      this.database.pointPurchaseRate.count(),
    ]);
    return { items: rows.map(mapPointPurchaseRate), total };
  }

  createPointPurchaseRate(
    data: CreatePointPurchaseRateData,
  ): Promise<AdminPointPurchaseRateRecord> {
    return this.database.$transaction(async (transaction) => {
      const actor = await this.requireAdminActor(transaction, data.actorId);
      const created = await transaction.pointPurchaseRate.create({
        data: {
          currency: data.currency.toUpperCase(),
          amountMinor: data.amountMinor,
          basePoints: data.basePoints,
          bonusPoints: data.bonusPoints,
          points: data.basePoints + data.bonusPoints,
          label: data.label ?? null,
          isActive: data.isActive ?? true,
          sortOrder: data.sortOrder ?? 0,
          googlePlayProductId: data.googlePlayProductId ?? null,
          googlePlayEligible:
            data.googlePlayEligible ?? Boolean(data.googlePlayProductId),
          updatedById: actor.id,
        },
      });
      await this.writeAudit(
        transaction,
        actor.id,
        "admin.point_rate.created",
        "point_purchase_rate",
        created.id,
        {
          currency: created.currency,
          amountMinor: created.amountMinor,
          basePoints: created.basePoints,
          bonusPoints: created.bonusPoints,
          points: created.points,
          googlePlayProductId: created.googlePlayProductId,
        },
      );
      return mapPointPurchaseRate(created);
    });
  }

  updatePointPurchaseRate(
    data: UpdatePointPurchaseRateData,
  ): Promise<AdminPointPurchaseRateRecord | null> {
    return this.database.$transaction(async (transaction) => {
      const actor = await this.requireAdminActor(transaction, data.actorId);
      const existing = await transaction.pointPurchaseRate.findUnique({
        where: { id: data.rateId },
      });
      if (!existing) return null;
      const nextBonus = data.bonusPoints ?? existing.bonusPoints;
      const nextBase =
        data.basePoints !== undefined
          ? data.basePoints
          : data.points !== undefined && data.bonusPoints === undefined
            ? Math.max(1, data.points - nextBonus)
            : existing.basePoints > 0
              ? existing.basePoints
              : existing.points;
      const nextPoints =
        data.basePoints !== undefined || data.bonusPoints !== undefined
          ? nextBase + nextBonus
          : data.points ?? existing.points;
      const nextSku =
        data.googlePlayProductId !== undefined
          ? data.googlePlayProductId
          : existing.googlePlayProductId;
      const nextPlayEligible =
        data.googlePlayEligible !== undefined
          ? data.googlePlayEligible
          : existing.googlePlayEligible;
      const updated = await transaction.pointPurchaseRate.update({
        where: { id: data.rateId },
        data: {
          ...(data.currency !== undefined
            ? { currency: data.currency.toUpperCase() }
            : {}),
          ...(data.amountMinor !== undefined ? { amountMinor: data.amountMinor } : {}),
          basePoints: nextBase,
          bonusPoints: nextBonus,
          points: nextPoints,
          ...(data.label !== undefined ? { label: data.label } : {}),
          ...(data.isActive !== undefined ? { isActive: data.isActive } : {}),
          ...(data.sortOrder !== undefined ? { sortOrder: data.sortOrder } : {}),
          ...(data.googlePlayProductId !== undefined
            ? { googlePlayProductId: nextSku }
            : {}),
          ...(data.googlePlayEligible !== undefined
            ? { googlePlayEligible: nextPlayEligible }
            : {}),
          updatedById: actor.id,
        },
      });
      await this.writeAudit(
        transaction,
        actor.id,
        "admin.point_rate.updated",
        "point_purchase_rate",
        updated.id,
        {
          amountMinor: updated.amountMinor,
          basePoints: updated.basePoints,
          bonusPoints: updated.bonusPoints,
          points: updated.points,
          isActive: updated.isActive,
        },
      );
      return mapPointPurchaseRate(updated);
    });
  }
}

function mapPointPurchaseRate(row: {
  id: string;
  currency: string;
  amountMinor: number;
  basePoints: number;
  bonusPoints: number;
  points: number;
  label: string | null;
  isActive: boolean;
  sortOrder: number;
  googlePlayProductId: string | null;
  googlePlayEligible: boolean;
  updatedById: string | null;
  createdAt: Date;
  updatedAt: Date;
}): AdminPointPurchaseRateRecord {
  const basePoints = row.basePoints > 0 ? row.basePoints : row.points;
  return {
    id: row.id,
    currency: row.currency,
    amountMinor: row.amountMinor,
    basePoints,
    bonusPoints: row.bonusPoints,
    points: row.points,
    label: row.label,
    isActive: row.isActive,
    sortOrder: row.sortOrder,
    googlePlayProductId: row.googlePlayProductId,
    googlePlayEligible: row.googlePlayEligible,
    updatedById: row.updatedById,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function roleRank(role: UserRole): number {
  return {
    [UserRole.USER]: 0,
    [UserRole.MODERATOR]: 1,
    [UserRole.ADMIN]: 2,
    [UserRole.SUPER_ADMIN]: 3,
  }[role];
}

function statusActionCode(status: UserStatus): string {
  return {
    [UserStatus.ACTIVE]: "USER_REACTIVATED",
    [UserStatus.SUSPENDED]: "USER_SUSPENDED",
    [UserStatus.BANNED]: "USER_BANNED",
    [UserStatus.PENDING_DELETION]: "USER_PENDING_DELETION",
    [UserStatus.DELETED]: "USER_DELETED",
  }[status];
}

function truncatePreview(body: string | null): string | null {
  if (!body) return null;
  const trimmed = body.trim();
  if (trimmed.length <= 160) return trimmed;
  return `${trimmed.slice(0, 157)}…`;
}

const subscriptionAdminSelect = {
  id: true,
  userId: true,
  planId: true,
  billingCycle: true,
  status: true,
  startsAt: true,
  endsAt: true,
  cancelledAt: true,
  createdAt: true,
  user: {
    select: {
      username: true,
      displayName: true,
      profilePhotoMediaId: true,
    },
  },
  plan: { select: { name: true, code: true, tier: true } },
} satisfies Prisma.UserSubscriptionSelect;

type SubscriptionAdminRow = Prisma.UserSubscriptionGetPayload<{
  select: typeof subscriptionAdminSelect;
}>;

function mapAdminSubscriptionRecord(row: SubscriptionAdminRow): AdminSubscriptionRecord {
  return {
    id: row.id,
    userId: row.userId,
    username: row.user.username,
    displayName: row.user.displayName,
    profilePhotoMediaId: row.user.profilePhotoMediaId,
    planId: row.planId,
    planName: row.plan.name,
    planCode: row.plan.code,
    planTier: row.plan.tier,
    billingCycle: row.billingCycle,
    status: row.status,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    cancelledAt: row.cancelledAt,
    createdAt: row.createdAt,
  };
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value,
  );
}

function mapAdminPost(
  post: Prisma.PostGetPayload<{ select: typeof postAdminSelect }>,
): AdminPostRecord {
  const hasPendingReview =
    post.moderationState === UgcModerationState.PENDING ||
    post.reports.some((report) => report.status === ReportStatus.UNDER_REVIEW);
  return {
    id: post.id,
    authorId: post.author.id,
    authorUsername: post.author.username,
    authorDisplayName: post.author.displayName,
    authorIsVerifiedBadge: post.author.isVerifiedBadge,
    authorProfilePhotoMediaId: post.author.profilePhotoMediaId,
    authorCoverPhotoMediaId: post.author.coverPhotoMediaId,
    kind: post.kind,
    bodyPreview: truncatePreview(post.body),
    mediaCount: post._count.media,
    mediaPreview: post.media.map((row) => ({
      id: row.mediaAsset.id,
      mimeType: row.mediaAsset.mimeType,
    })),
    likeCount: post.likeCount,
    commentCount: post.commentCount,
    shareCount: post.shareCount,
    hasOpenReport: post.reports.length > 0,
    hasPendingReview,
    isHidden: post.isHidden,
    deletedAt: post.deletedAt,
    createdAt: post.createdAt,
  };
}

function mapAdminConversation(
  row: Prisma.ConversationGetPayload<{ select: typeof conversationAdminSelect }>,
  openReportCount: number,
): AdminConversationRecord {
  const last = row.messages[0];
  return {
    id: row.id,
    status: row.status,
    matchId: row.matchId,
    messageCount: row._count.messages,
    openReportCount,
    lastMessageAt: last?.createdAt ?? null,
    lastMessagePreview: adminMessagePreview(last),
    lastMessageType: last?.type ?? null,
    members: row.members.map((member) => ({
      id: member.user.id,
      username: member.user.username,
      displayName: member.user.displayName,
      profilePhotoMediaId: member.user.profilePhotoMediaId,
    })),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapAdminConversationMessage(message: {
  id: string;
  conversationId: string;
  type: string;
  body: string | null;
  deletedForEveryoneAt: Date | null;
  createdAt: Date;
  sender: { id: string; username: string };
  mediaAsset: { id: string; mimeType: string } | null;
  reports: Array<{ id: string }>;
}): AdminConversationMessageRecord {
  return {
    id: message.id,
    conversationId: message.conversationId,
    senderId: message.sender.id,
    senderUsername: message.sender.username,
    type: message.type,
    bodyPreview: adminMessagePreview({
      body: message.body,
      type: message.type as MessageType,
      deletedForEveryoneAt: message.deletedForEveryoneAt,
    }),
    mediaAssetId: message.mediaAsset?.id ?? null,
    mimeType: message.mediaAsset?.mimeType ?? null,
    hasOpenReport: message.reports.length > 0,
    deletedForEveryoneAt: message.deletedForEveryoneAt,
    createdAt: message.createdAt,
  };
}

function adminMessagePreview(
  message:
    | {
        body: string | null;
        type: MessageType | string;
        deletedForEveryoneAt: Date | null;
      }
    | undefined,
): string | null {
  if (!message) return null;
  if (message.deletedForEveryoneAt) return "[Removed]";
  if (message.type === MessageType.IMAGE || message.type === "IMAGE") {
    return message.body?.trim() ? truncatePreview(message.body) : "[Image]";
  }
  if (message.type === MessageType.SYSTEM || message.type === "SYSTEM") {
    return "[System]";
  }
  return truncatePreview(message.body);
}

function mapAdminStory(
  story: Prisma.StoryGetPayload<{ select: typeof storyAdminSelect }>,
): AdminStoryRecord {
  return {
    id: story.id,
    authorId: story.author.id,
    authorUsername: story.author.username,
    authorDisplayName: story.author.displayName,
    authorIsVerifiedBadge: story.author.isVerifiedBadge,
    authorProfilePhotoMediaId: story.author.profilePhotoMediaId,
    mediaAssetId: story.mediaAsset.id,
    mimeType: story.mediaAsset.mimeType,
    captionPreview: truncatePreview(story.caption),
    viewCount: story._count.views,
    expiresAt: story.expiresAt,
    deletedAt: story.deletedAt,
    createdAt: story.createdAt,
  };
}

function mapAdminComment(
  comment: Prisma.CommentGetPayload<{ select: typeof commentAdminSelect }>,
): AdminCommentRecord {
  return {
    id: comment.id,
    postId: comment.postId,
    parentId: comment.parentId,
    depth: comment.depth,
    replyCount: comment.replyCount,
    authorId: comment.author.id,
    authorUsername: comment.author.username,
    authorDisplayName: comment.author.displayName,
    authorIsVerifiedBadge: comment.author.isVerifiedBadge,
    authorProfilePhotoMediaId: comment.author.profilePhotoMediaId,
    bodyPreview: truncatePreview(comment.body),
    likeCount: comment.likeCount,
    hasOpenReport: comment.reports.length > 0,
    isHidden: comment.isHidden,
    deletedAt: comment.deletedAt,
    createdAt: comment.createdAt,
  };
}

function premiumPlanSelect() {
  return {
    id: true,
    code: true,
    name: true,
    description: true,
    tier: true,
    sortOrder: true,
    badgeLabel: true,
    priceCents: true,
    currency: true,
    durationDays: true,
    adsFree: true,
    houseAdsFree: true,
    profileViews: true,
    discoverBoost: true,
    grantVerifiedBadge: true,
    dailyInterestLimit: true,
    interstitialAdsFree: true,
    directMessageEnabled: true,
    includedPoints: true,
    unlimitedMessaging: true,
    isActive: true,
    createdAt: true,
    updatedAt: true,
    prices: {
      orderBy: { billingCycle: "asc" },
      select: {
        id: true,
        billingCycle: true,
        priceCents: true,
        durationDays: true,
        isActive: true,
      },
    },
    _count: {
      select: {
        subscriptions: { where: { status: SubscriptionStatus.ACTIVE } },
      },
    },
  } as const;
}

function mapPremiumPlan(
  plan: {
    id: string;
    code: string;
    name: string;
    description: string | null;
    tier: string;
    sortOrder: number;
    badgeLabel: string;
    priceCents: number;
    currency: string;
    durationDays: number;
    adsFree: boolean;
    houseAdsFree: boolean;
    profileViews: boolean;
    discoverBoost: number;
    grantVerifiedBadge: boolean;
    dailyInterestLimit: number;
    interstitialAdsFree: boolean;
    directMessageEnabled: boolean;
    includedPoints: number;
    unlimitedMessaging: boolean;
    isActive: boolean;
    createdAt: Date;
    updatedAt: Date;
    prices: AdminPlanPriceRecord[];
    _count: { subscriptions: number };
  },
  subscriberCountOverride?: number,
): AdminPremiumPlanRecord {
  return {
    id: plan.id,
    code: plan.code,
    name: plan.name,
    description: plan.description,
    tier: plan.tier,
    sortOrder: plan.sortOrder,
    badgeLabel: plan.badgeLabel,
    priceCents: plan.priceCents,
    currency: plan.currency,
    durationDays: plan.durationDays,
    adsFree: plan.adsFree,
    houseAdsFree: plan.houseAdsFree,
    profileViews: plan.profileViews,
    discoverBoost: plan.discoverBoost,
    grantVerifiedBadge: plan.grantVerifiedBadge,
    dailyInterestLimit: plan.dailyInterestLimit,
    interstitialAdsFree: plan.interstitialAdsFree,
    directMessageEnabled: plan.directMessageEnabled,
    includedPoints: plan.includedPoints,
    unlimitedMessaging: plan.unlimitedMessaging,
    isActive: plan.isActive,
    prices: plan.prices.map((price) => ({
      id: price.id,
      billingCycle: price.billingCycle,
      priceCents: price.priceCents,
      durationDays: price.durationDays,
      isActive: price.isActive,
    })),
    subscriberCount: subscriberCountOverride ?? plan._count.subscriptions,
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
  };
}

function defaultPlanPricesFromMonthly(
  monthlyCents: number,
  monthlyDays: number,
): PremiumPlanPriceInput[] {
  return [
    {
      billingCycle: "MONTHLY",
      priceCents: monthlyCents,
      durationDays: monthlyDays,
    },
    {
      billingCycle: "YEARLY",
      priceCents: monthlyCents * 10,
      durationDays: 365,
    },
    {
      billingCycle: "ONE_TIME",
      priceCents: monthlyCents * 20,
      durationDays: 3650,
    },
  ];
}

async function upsertPlanPrices(
  transaction: Prisma.TransactionClient,
  planId: string,
  prices: PremiumPlanPriceInput[],
): Promise<void> {
  for (const price of prices) {
    await transaction.premiumPlanPrice.upsert({
      where: {
        planId_billingCycle: {
          planId,
          billingCycle: price.billingCycle as PremiumBillingCycle,
        },
      },
      create: {
        planId,
        billingCycle: price.billingCycle as PremiumBillingCycle,
        priceCents: price.priceCents,
        durationDays: price.durationDays,
        isActive: price.isActive ?? true,
      },
      update: {
        priceCents: price.priceCents,
        durationDays: price.durationDays,
        ...(price.isActive !== undefined ? { isActive: price.isActive } : {}),
      },
    });
  }
  const monthly = prices.find((price) => price.billingCycle === "MONTHLY");
  if (monthly) {
    await transaction.premiumPlan.update({
      where: { id: planId },
      data: {
        priceCents: monthly.priceCents,
        durationDays: monthly.durationDays,
      },
    });
  }
}

const adCreativeInclude = {
  placementLinks: { select: { placement: true } },
  assets: { orderBy: { sortOrder: "asc" as const } },
} satisfies Prisma.AdvertisementInclude;

function resolveAdCreative(data: {
  format?: "IMAGE" | "CAROUSEL" | "VIDEO";
  placement?: string;
  placements?: string[];
  media?: Array<{
    kind: "IMAGE" | "VIDEO";
    url: string;
    posterUrl?: string | null;
    targetUrl?: string | null;
  }>;
  imageUrl?: string | null;
}): {
  format: "IMAGE" | "CAROUSEL" | "VIDEO";
  placements: AdPlacement[];
  imageUrl: string | null;
  assets: Array<{
    kind: "IMAGE" | "VIDEO";
    url: string;
    posterUrl: string | null;
    targetUrl: string | null;
    sortOrder: number;
  }>;
} {
  const placements = (
    data.placements?.length
      ? data.placements
      : data.placement
        ? [data.placement]
        : ["FEED"]
  ) as AdPlacement[];
  const assets = (data.media?.length
    ? data.media
    : data.imageUrl
      ? [{ kind: "IMAGE" as const, url: data.imageUrl }]
      : []
  ).map((item, index) => ({
    kind: item.kind,
    url: item.url,
    posterUrl: item.posterUrl ?? null,
    targetUrl: item.targetUrl ?? null,
    sortOrder: index,
  }));
  const cover =
    assets.find((item) => item.kind === "IMAGE")?.url ??
    assets.find((item) => item.posterUrl)?.posterUrl ??
    data.imageUrl ??
    null;
  return {
    format: data.format ?? (assets.some((item) => item.kind === "VIDEO") ? "VIDEO" : assets.length > 1 ? "CAROUSEL" : "IMAGE"),
    placements,
    imageUrl: cover,
    assets,
  };
}

function mapAd(ad: {
  id: string;
  title: string;
  body: string | null;
  imageUrl: string | null;
  targetUrl: string | null;
  ctaLabel: string | null;
  format?: "IMAGE" | "CAROUSEL" | "VIDEO";
  placement: string;
  priority: number;
  insertEvery: number | null;
  isActive: boolean;
  impressionCount: number;
  clickCount: number;
  startsAt: Date | null;
  endsAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  placementLinks?: Array<{ placement: string }>;
  assets?: Array<{
    kind: string;
    url: string;
    posterUrl: string | null;
    targetUrl: string | null;
  }>;
}): AdminAdRecord {
  const placements = ad.placementLinks?.map((link) => link.placement) ?? [ad.placement];
  return {
    id: ad.id,
    title: ad.title,
    body: ad.body,
    imageUrl: ad.imageUrl,
    targetUrl: ad.targetUrl,
    ctaLabel: ad.ctaLabel,
    format: ad.format ?? "IMAGE",
    placement: placements[0] ?? ad.placement,
    placements,
    media: (ad.assets ?? []).map((asset) => ({
      kind: asset.kind,
      url: asset.url,
      posterUrl: asset.posterUrl,
      targetUrl: asset.targetUrl,
    })),
    priority: ad.priority,
    insertEvery: ad.insertEvery,
    isActive: ad.isActive,
    impressionCount: ad.impressionCount,
    clickCount: ad.clickCount,
    startsAt: ad.startsAt,
    endsAt: ad.endsAt,
    createdAt: ad.createdAt,
    updatedAt: ad.updatedAt,
  };
}

function mapAdPlacementConfig(row: {
  placement: string;
  label: string;
  description: string | null;
  isEnabled: boolean;
  insertEvery: number;
  updatedAt: Date;
}): AdminAdPlacementConfigRecord {
  return {
    placement: row.placement,
    label: row.label,
    description: row.description,
    isEnabled: row.isEnabled,
    insertEvery: row.insertEvery,
    updatedAt: row.updatedAt,
  };
}

function mapCmsPage(page: {
  id: string;
  slug: string;
  title: string;
  bodyMarkdown: string;
  status: string;
  publishedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}): AdminCmsPageRecord {
  return {
    id: page.id,
    slug: page.slug,
    title: page.title,
    bodyMarkdown: page.bodyMarkdown,
    status: page.status,
    publishedAt: page.publishedAt,
    createdAt: page.createdAt,
    updatedAt: page.updatedAt,
  };
}

function mapBlogPost(post: {
  id: string;
  slug: string;
  title: string;
  excerpt: string | null;
  bodyMarkdown: string;
  coverImageUrl: string | null;
  metaDescription: string | null;
  status: string;
  publishedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}): AdminBlogPostRecord {
  return {
    id: post.id,
    slug: post.slug,
    title: post.title,
    excerpt: post.excerpt,
    bodyMarkdown: post.bodyMarkdown,
    coverImageUrl: post.coverImageUrl,
    metaDescription: post.metaDescription,
    status: post.status,
    publishedAt: post.publishedAt,
    createdAt: post.createdAt,
    updatedAt: post.updatedAt,
  };
}

function seriesFromCounts(
  start: Date,
  days: number,
  rows: Array<{ day: string; count: number }>,
): Array<{ date: string; count: number }> {
  const buckets = new Map<string, number>();
  for (let index = 0; index < days; index += 1) {
    buckets.set(istDateKey(addDays(start, index)), 0);
  }
  for (const row of rows) {
    const key = String(row.day).slice(0, 10);
    if (buckets.has(key)) buckets.set(key, Number(row.count));
  }
  return [...buckets.entries()].map(([date, count]) => ({ date, count }));
}

function buildDemographicBuckets(
  rows: Array<{ key: string; count: number }>,
  total: number,
  labelFn: (key: string) => string,
  sortFn?: (a: { key: string; count: number }, b: { key: string; count: number }) => number,
): Array<{ key: string; label: string; count: number; percentage: number }> {
  const sorted = sortFn
    ? [...rows].sort(sortFn)
    : [...rows].sort((a, b) => b.count - a.count);
  return sorted.map((row) => ({
    key: row.key,
    label: labelFn(row.key),
    count: row.count,
    percentage: total ? Math.round((row.count / total) * 1000) / 10 : 0,
  }));
}

function formatGenderLabel(key: string): string {
  const labels: Record<string, string> = {
    MALE: "Male",
    FEMALE: "Female",
    NON_BINARY: "Non-binary",
    OTHER: "Other",
    PREFER_NOT_TO_SAY: "Prefer not to say",
  };
  return labels[key] ?? key;
}

function formatAgeRangeLabel(key: string): string {
  const labels: Record<string, string> = {
    AGE_18_24: "18–24",
    AGE_25_28: "25–28",
    AGE_29_34: "29–34",
    AGE_35_39: "35–39",
    AGE_40_44: "40–44",
    AGE_45_49: "45–49",
    AGE_50_54: "50–54",
    AGE_55_59: "55–59",
    AGE_60_64: "60–64",
    AGE_65_70: "65–70",
  };
  return labels[key] ?? key;
}

function ageRangeSortKey(
  a: { key: string; count: number },
  b: { key: string; count: number },
): number {
  return a.key.localeCompare(b.key);
}

function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  if (!domain || !local) return "***";
  return `${local.slice(0, 1)}***@${domain}`;
}

function summarizeEmailPayload(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return {};
  }
  const record = payload as Record<string, unknown>;
  const summary: Record<string, unknown> = {};
  if (typeof record.userId === "string") {
    summary.userId = record.userId;
  }
  return summary;
}

function csvCell(value: string | null | undefined): string {
  const text = value ?? "";
  if (/[",\n\r]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

function activityFilterWhere(
  activity: AdminUserQuery["activity"],
  nowMs: number,
): Prisma.UserWhereInput {
  if (activity === "today") {
    return recentPresenceWhere(startOfIstDay(new Date(nowMs)));
  }
  if (activity === "week") {
    return recentPresenceWhere(new Date(nowMs - 7 * 24 * 60 * 60 * 1000));
  }
  if (activity === "quiet") {
    return {
      status: UserStatus.ACTIVE,
      deletedAt: null,
      ...stalePresenceWhere(new Date(nowMs - 14 * 24 * 60 * 60 * 1000)),
    };
  }
  if (activity === "dormant") {
    return {
      status: UserStatus.ACTIVE,
      deletedAt: null,
      ...stalePresenceWhere(new Date(nowMs - 30 * 24 * 60 * 60 * 1000)),
    };
  }
  return {};
}
