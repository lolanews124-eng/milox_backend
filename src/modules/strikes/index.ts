import type { PrismaClient } from "@prisma/client";
import type { RequestHandler, Router } from "express";

import { StrikeService } from "./application/strike-service.js";
import { StrikeController } from "./presentation/strike-controller.js";
import { createStrikeRouters } from "./presentation/strike-router.js";

export interface StrikeModule {
  catalogRouter: Router;
  postRouter: Router;
  userRouter: Router;
  service: StrikeService;
}

export function createStrikeModule(
  database: PrismaClient,
  middleware: {
    authenticate: RequestHandler;
    requireVerified: RequestHandler;
  },
): StrikeModule {
  const service = new StrikeService(database);
  const controller = new StrikeController(service);
  const routers = createStrikeRouters(
    controller,
    middleware.authenticate,
    middleware.requireVerified,
  );
  return {
    catalogRouter: routers.catalog,
    postRouter: routers.posts,
    userRouter: routers.users,
    service,
  };
}
