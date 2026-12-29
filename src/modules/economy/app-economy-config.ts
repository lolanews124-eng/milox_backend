import type { AppEconomyConfig, Prisma, PrismaClient } from "@prisma/client";

import { DEFAULT_USD_INR_RATE } from "../payments/application/payment-money.js";

export const APP_ECONOMY_CONFIG_ID = "default";

/** Fallback when DB row is missing / not migrated yet. */
export const DEFAULT_FREE_DAILY_INTEREST_GRANTS = 5;

/** Default and upper bound for New User Welcome Bonus. */
export const DEFAULT_WELCOME_BONUS_POINTS = 200;
export const MAX_WELCOME_BONUS_POINTS = 100_000;

/** Lifetime free outbound chat messages before messaging plan is required. */
export const DEFAULT_FREE_MESSAGE_LIMIT = 50;

/** Messaging is free platform-wide; limit config is retained for legacy admin data only. */
export const MESSAGING_IS_FREE = true;

export type EconomyConfigView = {
  videoCallEnabled: boolean;
  videoCallPointsPerMinute: number;
  videoCallRingTimeoutSec: number;
  /** INR per 1 USD — converts one admin price as INR (India) or USD (international). */
  usdInrRate: number;
  /**
   * Free-tier users: how many interests they can send per UTC day at 0 points.
   * 0 = no free interests (everyone pays points after premium waiver rules).
   */
  freeDailyInterestGrants: number;
  /** Points credited to a new user's wallet on signup. */
  welcomeBonusPoints: number;
  /**
   * Lifetime free outbound TEXT/IMAGE chat messages before unlimited-messaging
   * plan is required. Admin-managed; do not surface remaining count to clients
   * until the limit is hit.
   */
  freeMessageLimit: number;
  updatedAt: string;
};

export function presentEconomyConfig(config: AppEconomyConfig): EconomyConfigView {
  const grants =
    typeof config.freeDailyInterestGrants === "number" &&
    Number.isFinite(config.freeDailyInterestGrants)
      ? Math.max(0, Math.min(100, Math.trunc(config.freeDailyInterestGrants)))
      : DEFAULT_FREE_DAILY_INTEREST_GRANTS;
  const welcomeBonusPoints =
    typeof config.welcomeBonusPoints === "number" &&
    Number.isFinite(config.welcomeBonusPoints)
      ? Math.max(
          0,
          Math.min(
            MAX_WELCOME_BONUS_POINTS,
            Math.trunc(config.welcomeBonusPoints),
          ),
        )
      : DEFAULT_WELCOME_BONUS_POINTS;
  const freeMessageLimit =
    typeof config.freeMessageLimit === "number" &&
    Number.isFinite(config.freeMessageLimit)
      ? Math.max(0, Math.min(100_000, Math.trunc(config.freeMessageLimit)))
      : DEFAULT_FREE_MESSAGE_LIMIT;
  return {
    videoCallEnabled: config.videoCallEnabled,
    videoCallPointsPerMinute: config.videoCallPointsPerMinute,
    videoCallRingTimeoutSec: config.videoCallRingTimeoutSec,
    usdInrRate:
      typeof config.usdInrRate === "number" && config.usdInrRate > 0
        ? config.usdInrRate
        : DEFAULT_USD_INR_RATE,
    freeDailyInterestGrants: grants,
    welcomeBonusPoints,
    freeMessageLimit,
    updatedAt: config.updatedAt.toISOString(),
  };
}

export async function ensureAppEconomyConfig(
  database: PrismaClient | Prisma.TransactionClient,
): Promise<AppEconomyConfig> {
  return database.appEconomyConfig.upsert({
    where: { id: APP_ECONOMY_CONFIG_ID },
    create: { id: APP_ECONOMY_CONFIG_ID },
    update: {},
  });
}

export async function getUsdInrRate(
  database: PrismaClient | Prisma.TransactionClient,
): Promise<number> {
  const row = await ensureAppEconomyConfig(database);
  return presentEconomyConfig(row).usdInrRate;
}

export async function getFreeDailyInterestGrants(
  database: PrismaClient | Prisma.TransactionClient,
): Promise<number> {
  const row = await ensureAppEconomyConfig(database);
  return presentEconomyConfig(row).freeDailyInterestGrants;
}

export async function getWelcomeBonusPoints(
  database: PrismaClient | Prisma.TransactionClient,
  fallback = DEFAULT_WELCOME_BONUS_POINTS,
): Promise<number> {
  const maybeClient = database as {
    appEconomyConfig?: { upsert?: unknown };
  };
  if (typeof maybeClient?.appEconomyConfig?.upsert !== "function") {
    return Math.max(0, Math.min(MAX_WELCOME_BONUS_POINTS, Math.trunc(fallback)));
  }
  const row = await ensureAppEconomyConfig(database);
  return presentEconomyConfig(row).welcomeBonusPoints;
}

export async function getFreeMessageLimit(
  database: PrismaClient | Prisma.TransactionClient,
): Promise<number> {
  const row = await ensureAppEconomyConfig(database);
  return presentEconomyConfig(row).freeMessageLimit;
}

export async function updateAppEconomyConfig(
  database: PrismaClient,
  data: {
    videoCallEnabled?: boolean;
    videoCallPointsPerMinute?: number;
    videoCallRingTimeoutSec?: number;
    usdInrRate?: number;
    freeDailyInterestGrants?: number;
    welcomeBonusPoints?: number;
    freeMessageLimit?: number;
  },
): Promise<AppEconomyConfig> {
  await ensureAppEconomyConfig(database);
  return database.appEconomyConfig.update({
    where: { id: APP_ECONOMY_CONFIG_ID },
    data: {
      ...(data.videoCallEnabled !== undefined
        ? { videoCallEnabled: data.videoCallEnabled }
        : {}),
      ...(data.videoCallPointsPerMinute !== undefined
        ? { videoCallPointsPerMinute: data.videoCallPointsPerMinute }
        : {}),
      ...(data.videoCallRingTimeoutSec !== undefined
        ? { videoCallRingTimeoutSec: data.videoCallRingTimeoutSec }
        : {}),
      ...(data.usdInrRate !== undefined ? { usdInrRate: data.usdInrRate } : {}),
      ...(data.freeDailyInterestGrants !== undefined
        ? {
            freeDailyInterestGrants: Math.max(
              0,
              Math.min(100, Math.trunc(data.freeDailyInterestGrants)),
            ),
          }
        : {}),
      ...(data.welcomeBonusPoints !== undefined
        ? {
            welcomeBonusPoints: Math.max(
              0,
              Math.min(
                MAX_WELCOME_BONUS_POINTS,
                Math.trunc(data.welcomeBonusPoints),
              ),
            ),
          }
        : {}),
      ...(data.freeMessageLimit !== undefined
        ? {
            freeMessageLimit: Math.max(
              0,
              Math.min(100_000, Math.trunc(data.freeMessageLimit)),
            ),
          }
        : {}),
    },
  });
}
