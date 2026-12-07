import { Router, type RequestHandler } from "express";

import { asyncHandler } from "../../../shared/http/async-handler.js";
import { createRateLimit } from "../../../shared/http/rate-limit.js";
import type { RewardsController } from "./rewards-controller.js";

export function createRewardsRouter(
  controller: RewardsController,
  authenticate: RequestHandler,
): Router {
  const router = Router();
  const rewardedAdLimit = createRateLimit(30, 10 * 60 * 1000);

  router.get("/wallet", authenticate, asyncHandler(controller.getWallet));
  router.post(
    "/wallet/rewarded-ad",
    authenticate,
    rewardedAdLimit,
    asyncHandler(controller.claimRewardedAd),
  );
  router.post(
    "/wallet/daily-check-in",
    authenticate,
    createRateLimit(10, 10 * 60 * 1000),
    asyncHandler(controller.claimDailyCheckIn),
  );
  router.get(
    "/daily-engagement",
    authenticate,
    asyncHandler(controller.getDailyEngagement),
  );
  router.get(
    "/wallet/transactions",
    authenticate,
    asyncHandler(controller.listTransactions),
  );
  router.post(
    "/wallet/transfer",
    authenticate,
    createRateLimit(30, 10 * 60 * 1000),
    asyncHandler(controller.transferPoints),
  );
  router.get(
    "/wallet/transfer-quota",
    authenticate,
    asyncHandler(controller.getTransferQuota),
  );
  router.get(
    "/wallet/point-requests",
    authenticate,
    asyncHandler(controller.listPointRequests),
  );
  router.post(
    "/wallet/point-requests",
    authenticate,
    createRateLimit(30, 10 * 60 * 1000),
    asyncHandler(controller.createPointRequest),
  );
  router.post(
    "/wallet/point-requests/:requestId/accept",
    authenticate,
    createRateLimit(30, 10 * 60 * 1000),
    asyncHandler(controller.acceptPointRequest),
  );
  router.post(
    "/wallet/point-requests/:requestId/decline",
    authenticate,
    createRateLimit(30, 10 * 60 * 1000),
    asyncHandler(controller.declinePointRequest),
  );
  router.post(
    "/wallet/point-requests/:requestId/cancel",
    authenticate,
    createRateLimit(30, 10 * 60 * 1000),
    asyncHandler(controller.cancelPointRequest),
  );
  router.get("/point-packs", authenticate, asyncHandler(controller.listPointPacks));

  return router;
}
