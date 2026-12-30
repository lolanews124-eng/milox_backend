import { Router, type RequestHandler } from "express";

import { asyncHandler } from "../../../shared/http/async-handler.js";
import {
  authenticatedRateLimitKey,
  createRateLimit,
} from "../../../shared/http/rate-limit.js";
import type { StrikeController } from "./strike-controller.js";

export interface StrikeRouters {
  catalog: Router;
  posts: Router;
  users: Router;
}

export function createStrikeRouters(
  controller: StrikeController,
  authenticate: RequestHandler,
  optionalAuthenticate: RequestHandler,
  requireVerified: RequestHandler,
): StrikeRouters {
  const catalog = Router();
  const posts = Router();
  const users = Router();
  const strikeLimit = createRateLimit(40, 10 * 60 * 1000, {
    keyGenerator: authenticatedRateLimitKey,
  });
  const verifiedWrite = [authenticate, requireVerified, strikeLimit];

  catalog.get("/", (request, response) => {
    controller.catalog(request, response);
  });

  posts.post(
    "/:postId/strikes",
    ...verifiedWrite,
    asyncHandler(controller.sendToPost),
  );
  users.get(
    "/:username/strikes/senders",
    optionalAuthenticate,
    asyncHandler(controller.listProfileSenders),
  );
  users.post(
    "/:username/strikes",
    ...verifiedWrite,
    asyncHandler(controller.sendToProfile),
  );

  return { catalog, posts, users };
}
