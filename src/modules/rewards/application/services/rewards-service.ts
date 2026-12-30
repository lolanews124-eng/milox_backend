import type { AppConfig } from "../../../../config/env.js";
import { AppError } from "../../../../shared/errors/app-error.js";
import type { PointTransferRequestStatus, PrismaClient } from "@prisma/client";
import {
  freeInterestsRemaining,
  resolveInterestSendCost,
  resolveUserEntitlements,
} from "../../../premium/application/entitlements.js";
import {
  getUnlimitedInterestStatus,
  type UnlimitedInterestUserStatus,
} from "../../../payments/application/unlimited-interests.js";
import type { RewardsRepository } from "../ports/rewards-repository.js";
import { RewardedAdDailyLimitError } from "../ports/rewards-repository.js";
import { DailyCheckInAlreadyClaimedError } from "../ports/rewards-repository.js";
import { ensureAppEconomyConfig } from "../../../economy/app-economy-config.js";
import {
  awardStreakMilestoneIfNeeded,
  getDailyEngagement,
  recordDailyMission,
  type DailyMissionId,
} from "../daily-engagement.js";
import {
  acceptPointRequest as acceptPeerPointRequest,
  cancelPointRequest as cancelPeerPointRequest,
  createPointRequest as createPeerPointRequest,
  declinePointRequest as declinePeerPointRequest,
  getTransferQuota as getPeerTransferQuota,
  listPointRequests as listPeerPointRequests,
  transferPoints as transferPeerPoints,
} from "../point-transfer.js";

export class RewardsService {
  constructor(
    private readonly repository: RewardsRepository,
    private readonly config: AppConfig,
    private readonly database: PrismaClient,
  ) {}

  async getWallet(userId: string, options: { syncEngagement?: boolean } = {}) {
    const syncEngagement = options.syncEngagement === true;
    const wallet = await this.repository.getWalletSummary(userId);
    if (!wallet) {
      throw new AppError("WALLET_NOT_FOUND", "Milox Points not found", 404);
    }
    const [entitlements, economy, sentToday, dailyCheckIn, unlimitedInterests] =
      await Promise.all([
        resolveUserEntitlements(
          this.database,
          userId,
          this.config.INTEREST_DAILY_LIMIT,
        ),
        ensureAppEconomyConfig(this.database),
        this.database.interest.count({
          where: {
            senderId: userId,
            createdAt: { gte: startOfUtcDay() },
          },
        }),
        this.repository.getDailyCheckInStatus(userId),
        getUnlimitedInterestStatus(this.database, userId),
      ]);

    if (syncEngagement && dailyCheckIn.streakDays >= 7) {
      try {
        await awardStreakMilestoneIfNeeded(
          this.database,
          this.config,
          userId,
          dailyCheckIn.streakDays,
        );
      } catch {
        /* optional */
      }
    }

    const dailyEngagement = await getDailyEngagement(
      this.database,
      this.config,
      userId,
      dailyCheckIn.streakDays,
      { sync: syncEngagement },
    );

    // Only re-read balance after sync path (may have credited missions/badge).
    const balanced =
      syncEngagement
        ? ((await this.repository.getWalletSummary(userId)) ?? wallet)
        : wallet;

    const freeDailyInterestGrants =
      typeof economy.freeDailyInterestGrants === "number"
        ? Math.max(0, Math.min(100, Math.trunc(economy.freeDailyInterestGrants)))
        : this.config.FREE_DAILY_INTEREST_GRANTS;
    const baseInterestCost = balanced.interestSendCost;
    const nextInterestCost = unlimitedInterests.isActive
      ? 0
      : resolveInterestSendCost(
          entitlements,
          baseInterestCost,
          sentToday,
          freeDailyInterestGrants,
        );
    return presentWallet({
      ...balanced,
      videoCallEnabled: economy.videoCallEnabled,
      videoCallPointsPerMinute: economy.videoCallPointsPerMinute,
      interestSendCost: nextInterestCost,
      paidInterestCost: baseInterestCost,
      interestsSentToday: sentToday,
      freeDailyInterestGrants,
      freeInterestsRemaining: freeInterestsRemaining(
        entitlements,
        sentToday,
        freeDailyInterestGrants,
      ),
      dailyInterestLimit: null,
      dailyCheckInAvailable: !dailyCheckIn.claimedToday,
      dailyCheckInStreak: dailyCheckIn.streakDays,
      dailyCheckInPoints: dailyCheckIn.points,
      dailyEngagement,
      unlimitedInterests,
    });
  }

  async getDailyEngagement(userId: string) {
    const status = await this.repository.getDailyCheckInStatus(userId);
    if (status.streakDays >= 7) {
      try {
        await awardStreakMilestoneIfNeeded(
          this.database,
          this.config,
          userId,
          status.streakDays,
        );
      } catch {
        /* optional */
      }
    }
    return getDailyEngagement(
      this.database,
      this.config,
      userId,
      status.streakDays,
      { sync: true },
    );
  }

  recordMission(userId: string, mission: DailyMissionId) {
    return recordDailyMission(this.database, this.config, userId, mission);
  }

  async listTransactions(userId: string, limit: number) {
    const rows = await this.repository.listTransactions(userId, limit);
    return rows.map(presentTransaction);
  }

  async getReferrals(userId: string) {
    const [info, invites] = await Promise.all([
      this.repository.getReferralInfo(userId),
      this.repository.listReferrals(userId, 50),
    ]);
    if (!info) {
      throw new AppError(
        "REFERRAL_NOT_FOUND",
        "Referral profile not found",
        404,
      );
    }
    return {
      ...info,
      invites: invites.map(presentInvite),
    };
  }

  validateReferralCode(code: string) {
    return this.repository.resolveReferrerId(code).then((referrerId) => ({
      valid: Boolean(referrerId),
      code: code.trim().toUpperCase(),
    }));
  }

  claimRewardedAd(userId: string, claimId: string) {
    return this.repository.creditRewardedAd(userId, claimId).catch((error) => {
      if (error instanceof RewardedAdDailyLimitError) {
        throw new AppError(
          "REWARDED_AD_DAILY_LIMIT",
          "Daily rewarded ad limit reached. Try again tomorrow.",
          429,
        );
      }
      throw error;
    });
  }

  async claimDailyCheckIn(userId: string) {
    try {
      const result = await this.repository.claimDailyCheckIn(userId);
      let milestone: { awarded: number; badge: string | null } = {
        awarded: 0,
        badge: null,
      };
      try {
        milestone = await awardStreakMilestoneIfNeeded(
          this.database,
          this.config,
          userId,
          result.streakDays,
        );
      } catch (milestoneError) {
        // Check-in already credited — never fail the claim because the
        // optional streak badge credit hit a transient/enum issue.
        const message =
          milestoneError instanceof Error
            ? milestoneError.message
            : String(milestoneError);
        if (
          !(
            message.includes("STREAK_MILESTONE") ||
            message.includes("invalid input value for enum") ||
            message.includes("DAILY_MISSION")
          )
        ) {
          // Unexpected — still return check-in success; badge can sync later.
        }
      }
      return {
        amount: result.amount,
        checkInAmount: result.amount,
        balance: result.balance + milestone.awarded,
        streakDays: result.streakDays,
        streakBadgeAwarded: milestone.badge,
        streakBadgePoints: milestone.awarded,
      };
    } catch (error) {
      if (error instanceof DailyCheckInAlreadyClaimedError) {
        throw new AppError(
          "DAILY_CHECK_IN_CLAIMED",
          "You already claimed today's check-in. Come back tomorrow!",
          409,
        );
      }
      const message = error instanceof Error ? error.message : String(error);
      if (
        message.includes("DAILY_CHECK_IN") ||
        message.includes("invalid input value for enum")
      ) {
        throw new AppError(
          "DAILY_CHECK_IN_UNAVAILABLE",
          "Daily check-in is temporarily unavailable. Please try again later.",
          503,
        );
      }
      throw error;
    }
  }

  transferPoints(
    fromUserId: string,
    input: {
      toUserId: string;
      amount: number;
      note?: string | null;
      idempotencyKey: string;
    },
  ) {
    return transferPeerPoints(this.database, this.config, {
      fromUserId,
      toUserId: input.toUserId,
      amount: input.amount,
      idempotencyKey: input.idempotencyKey,
      ...(input.note !== undefined ? { note: input.note } : {}),
    });
  }

  createPointRequest(
    requesterId: string,
    input: { toUserId: string; amount: number; note?: string | null },
  ) {
    return createPeerPointRequest(this.database, this.config, {
      requesterId,
      payerId: input.toUserId,
      amount: input.amount,
      ...(input.note !== undefined ? { note: input.note } : {}),
    });
  }

  acceptPointRequest(
    payerId: string,
    input: { requestId: string; idempotencyKey: string },
  ) {
    return acceptPeerPointRequest(this.database, this.config, {
      payerId,
      requestId: input.requestId,
      idempotencyKey: input.idempotencyKey,
    });
  }

  declinePointRequest(payerId: string, requestId: string) {
    return declinePeerPointRequest(this.database, this.config, {
      payerId,
      requestId,
    });
  }

  cancelPointRequest(requesterId: string, requestId: string) {
    return cancelPeerPointRequest(this.database, this.config, {
      requesterId,
      requestId,
    });
  }

  listPointRequests(
    userId: string,
    input: {
      direction: "incoming" | "outgoing";
      status?: PointTransferRequestStatus;
      limit: number;
    },
  ) {
    return listPeerPointRequests(this.database, this.config, {
      userId,
      direction: input.direction,
      limit: input.limit,
      ...(input.status !== undefined ? { status: input.status } : {}),
    });
  }

  getTransferQuota(fromUserId: string, toUserId: string) {
    return getPeerTransferQuota(this.database, { fromUserId, toUserId });
  }

  async listPointPacks() {
    const packs = await this.repository.listActivePointPacks();
    return {
      items: packs.map((pack) => ({
        id: pack.id,
        currency: pack.currency,
        amountMinor: pack.amountMinor,
        points: pack.points,
        label: pack.label,
        sortOrder: pack.sortOrder,
      })),
    };
  }
}

function presentWallet(wallet: {
  balance: number;
  lifetimeEarned: number;
  lifetimeSpent: number;
  interestSendCost: number;
  postRewardPoints: number;
  welcomeBonus: number;
  rewardedAdPoints: number;
  rewardedAdDailyLimit: number;
  videoCallEnabled: boolean;
  videoCallPointsPerMinute: number;
  interestsSentToday: number;
  freeDailyInterestGrants: number;
  freeInterestsRemaining: number;
  dailyInterestLimit: number | null;
  paidInterestCost: number;
  dailyCheckInAvailable: boolean;
  dailyCheckInStreak: number;
  dailyCheckInPoints: number;
  dailyEngagement: Awaited<ReturnType<typeof getDailyEngagement>>;
  unlimitedInterests: UnlimitedInterestUserStatus;
}) {
  return {
    balance: wallet.balance,
    lifetimeEarned: wallet.lifetimeEarned,
    lifetimeSpent: wallet.lifetimeSpent,
    interestSendCost: wallet.interestSendCost,
    interestsSentToday: wallet.interestsSentToday,
    freeDailyInterestGrants: wallet.freeDailyInterestGrants,
    freeInterestsRemaining: wallet.freeInterestsRemaining,
    dailyInterestLimit: wallet.dailyInterestLimit,
    paidInterestCost: wallet.paidInterestCost,
    postRewardPoints: wallet.postRewardPoints,
    welcomeBonus: wallet.welcomeBonus,
    rewardedAdPoints: wallet.rewardedAdPoints,
    rewardedAdDailyLimit: wallet.rewardedAdDailyLimit,
    videoCallEnabled: wallet.videoCallEnabled,
    videoCallPointsPerMinute: wallet.videoCallPointsPerMinute,
    dailyCheckInAvailable: wallet.dailyCheckInAvailable,
    dailyCheckInStreak: wallet.dailyCheckInStreak,
    dailyCheckInPoints: wallet.dailyCheckInPoints,
    dailyEngagement: wallet.dailyEngagement,
    unlimitedInterestsActive: wallet.unlimitedInterests.isActive,
    unlimitedInterestsExpiresAt: wallet.unlimitedInterests.expiresAt,
    unlimitedInterests: wallet.unlimitedInterests,
  };
}

function startOfUtcDay(): Date {
  const now = new Date();
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  );
}

function presentTransaction(row: {
  id: string;
  type: string;
  amount: number;
  balanceAfter: number;
  description: string | null;
  createdAt: Date;
}) {
  return {
    id: row.id,
    type: row.type,
    amount: row.amount,
    balanceAfter: row.balanceAfter,
    description: row.description,
    createdAt: row.createdAt.toISOString(),
  };
}

function presentInvite(row: {
  id: string;
  referredUsername: string;
  referredDisplayName: string | null;
  rewardPoints: number;
  status: string;
  createdAt: Date;
}) {
  return {
    id: row.id,
    referredUsername: row.referredUsername,
    referredDisplayName: row.referredDisplayName,
    rewardPoints: row.rewardPoints,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
  };
}
