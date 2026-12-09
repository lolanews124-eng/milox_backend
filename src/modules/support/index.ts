import type { PrismaClient } from "@prisma/client";
import type { RequestHandler, Router } from "express";

import { SupportService } from "./application/support-service.js";
import { SupportController } from "./presentation/support-controller.js";
import {
  createSupportAdminRouter,
  createSupportRouter,
} from "./presentation/support-router.js";

export interface SupportModule {
  router: Router;
  adminRouter: Router;
  service: SupportService;
}

export function createSupportModule(
  database: PrismaClient,
  authenticate: RequestHandler,
): SupportModule {
  const service = new SupportService(database);
  const controller = new SupportController(service);
  return {
    router: createSupportRouter(controller, authenticate),
    adminRouter: createSupportAdminRouter(controller, database, authenticate),
    service,
  };
}
