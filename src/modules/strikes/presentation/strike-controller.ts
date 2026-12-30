import type { Request, Response } from "express";

import { AppError } from "../../../shared/errors/app-error.js";
import { presentStrikeCatalog } from "../application/strike-catalog.js";
import type { StrikeService } from "../application/strike-service.js";
import {
  listStrikeSendersQuerySchema,
  sendStrikeSchema,
  strikeIdempotencyKeySchema,
} from "./strike-schemas.js";
import { postIdParamSchema, usernameParamSchema } from "../../posts/presentation/post-schemas.js";

export class StrikeController {
  constructor(private readonly strikes: StrikeService) {}

  catalog = (_request: Request, response: Response): void => {
    response.status(200).json({
      success: true,
      data: { items: presentStrikeCatalog() },
      meta: { requestId: _request.requestId },
    });
  };

  sendToPost = async (request: Request, response: Response): Promise<void> => {
    const { postId } = postIdParamSchema.parse(request.params);
    const { kind } = sendStrikeSchema.parse(request.body as unknown);
    const idempotencyKey = strikeIdempotencyKeySchema.parse(
      request.header("Idempotency-Key"),
    );
    const result = await this.strikes.sendToPost({
      senderId: requireUser(request),
      postId,
      kind,
      idempotencyKey,
    });
    response
      .status(result.replayed ? 200 : 201)
      .set("Idempotency-Replayed", String(result.replayed))
      .json(success(request, result));
  };

  sendToProfile = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const { username } = usernameParamSchema.parse(request.params);
    const { kind } = sendStrikeSchema.parse(request.body as unknown);
    const idempotencyKey = strikeIdempotencyKeySchema.parse(
      request.header("Idempotency-Key"),
    );
    const result = await this.strikes.sendToProfile({
      senderId: requireUser(request),
      username,
      kind,
      idempotencyKey,
    });
    response
      .status(result.replayed ? 200 : 201)
      .set("Idempotency-Replayed", String(result.replayed))
      .json(success(request, result));
  };

  listProfileSenders = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const { username } = usernameParamSchema.parse(request.params);
    const query = listStrikeSendersQuerySchema.parse(request.query);
    const page = await this.strikes.listProfileSenders({
      username,
      kind: query.kind,
      limit: query.limit,
      ...(query.cursor ? { cursor: query.cursor } : {}),
      ...(request.auth ? { viewerId: request.auth.userId } : {}),
    });
    response.status(200).json({
      success: true,
      data: { items: page.items },
      meta: {
        pagination: {
          nextCursor: page.nextCursor,
          hasMore: page.hasMore,
        },
        requestId: request.requestId,
      },
    });
  };
}

function requireUser(request: Request): string {
  if (!request.auth) {
    throw new AppError("UNAUTHENTICATED", "Authentication required", 401);
  }
  return request.auth.userId;
}

function success(request: Request, data: object) {
  return {
    success: true,
    data,
    meta: { requestId: request.requestId },
  };
}
