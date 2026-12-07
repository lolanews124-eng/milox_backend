import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";

import { AppError } from "../../../shared/errors/app-error.js";
import type { RewardsService } from "../application/services/rewards-service.js";
import {
  claimRewardedAdSchema,
  idempotencyKeySchema,
  pointRequestBodySchema,
  pointRequestIdParamSchema,
  pointRequestsQuerySchema,
  pointTransferBodySchema,
  transferQuotaQuerySchema,
  walletTransactionsQuerySchema,
} from "./rewards-schemas.js";

export class RewardsController {
  constructor(private readonly rewards: RewardsService) {}

  getWallet = async (request: Request, response: Response): Promise<void> => {
    const userId = requireUserId(request);
    const syncRaw = request.query.syncEngagement;
    const syncEngagement =
      syncRaw === "1" ||
      syncRaw === "true" ||
      (Array.isArray(syncRaw) &&
        (syncRaw[0] === "1" || syncRaw[0] === "true"));
    response.status(200).json({
      success: true,
      data: await this.rewards.getWallet(userId, { syncEngagement }),
      meta: { requestId: request.requestId },
    });
  };

  listTransactions = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const userId = requireUserId(request);
    const query = walletTransactionsQuerySchema.parse(request.query);
    response.status(200).json({
      success: true,
      data: {
        items: await this.rewards.listTransactions(userId, query.limit),
      },
      meta: { requestId: request.requestId },
    });
  };

  claimRewardedAd = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const userId = requireUserId(request);
    const input = claimRewardedAdSchema.parse(request.body);
    const result = await this.rewards.claimRewardedAd(userId, input.claimId);
    response.status(200).json({
      success: true,
      data: result,
      meta: { requestId: request.requestId },
    });
  };

  claimDailyCheckIn = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const userId = requireUserId(request);
    const result = await this.rewards.claimDailyCheckIn(userId);
    response.status(200).json({
      success: true,
      data: result,
      meta: { requestId: request.requestId },
    });
  };

  getDailyEngagement = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const userId = requireUserId(request);
    response.status(200).json({
      success: true,
      data: await this.rewards.getDailyEngagement(userId),
      meta: { requestId: request.requestId },
    });
  };

  listPointPacks = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    requireUserId(request);
    response.status(200).json({
      success: true,
      data: await this.rewards.listPointPacks(),
      meta: { requestId: request.requestId },
    });
  };

  transferPoints = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const userId = requireUserId(request);
    const body = pointTransferBodySchema.parse(request.body);
    const idempotencyKey = parseIdempotencyKey(request);
    const data = await this.rewards.transferPoints(userId, {
      toUserId: body.toUserId,
      amount: body.amount,
      idempotencyKey,
      ...(body.note !== undefined ? { note: body.note } : {}),
    });
    response.status(200).json({
      success: true,
      data,
      meta: { requestId: request.requestId },
    });
  };

  createPointRequest = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const userId = requireUserId(request);
    const body = pointRequestBodySchema.parse(request.body);
    const data = await this.rewards.createPointRequest(userId, {
      toUserId: body.toUserId,
      amount: body.amount,
      ...(body.note !== undefined ? { note: body.note } : {}),
    });
    response.status(201).json({
      success: true,
      data,
      meta: { requestId: request.requestId },
    });
  };

  listPointRequests = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const userId = requireUserId(request);
    const query = pointRequestsQuerySchema.parse(request.query);
    response.status(200).json({
      success: true,
      data: {
        items: await this.rewards.listPointRequests(userId, {
          direction: query.direction,
          limit: query.limit,
          ...(query.status !== undefined ? { status: query.status } : {}),
        }),
      },
      meta: { requestId: request.requestId },
    });
  };

  acceptPointRequest = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const userId = requireUserId(request);
    const { requestId } = pointRequestIdParamSchema.parse(request.params);
    const idempotencyKey = parseIdempotencyKey(request);
    const data = await this.rewards.acceptPointRequest(userId, {
      requestId,
      idempotencyKey,
    });
    response.status(200).json({
      success: true,
      data,
      meta: { requestId: request.requestId },
    });
  };

  declinePointRequest = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const userId = requireUserId(request);
    const { requestId } = pointRequestIdParamSchema.parse(request.params);
    const data = await this.rewards.declinePointRequest(userId, requestId);
    response.status(200).json({
      success: true,
      data,
      meta: { requestId: request.requestId },
    });
  };

  cancelPointRequest = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const userId = requireUserId(request);
    const { requestId } = pointRequestIdParamSchema.parse(request.params);
    const data = await this.rewards.cancelPointRequest(userId, requestId);
    response.status(200).json({
      success: true,
      data,
      meta: { requestId: request.requestId },
    });
  };

  getTransferQuota = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const userId = requireUserId(request);
    const query = transferQuotaQuerySchema.parse(request.query);
    response.status(200).json({
      success: true,
      data: await this.rewards.getTransferQuota(userId, query.userId),
      meta: { requestId: request.requestId },
    });
  };
}

function parseIdempotencyKey(request: Request): string {
  const raw = request.header("Idempotency-Key");
  if (!raw) return randomUUID();
  return idempotencyKeySchema.parse(raw);
}

function requireUserId(request: Request): string {
  if (!request.auth) {
    throw new AppError("UNAUTHENTICATED", "Authentication required", 401);
  }
  return request.auth.userId;
}
