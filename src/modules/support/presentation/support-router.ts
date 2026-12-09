import { UserRole, type PrismaClient } from "@prisma/client";
import { Router, type RequestHandler } from "express";

import { asyncHandler } from "../../../shared/http/async-handler.js";
import {
  authenticatedRateLimitKey,
  createRateLimit,
} from "../../../shared/http/rate-limit.js";
import { requireCurrentRole } from "../../admin/presentation/admin-authorization.js";
import type { SupportController } from "./support-controller.js";

export function createSupportRouter(
  controller: SupportController,
  authenticate: RequestHandler,
): Router {
  const router = Router();
  const readLimit = createRateLimit(120, 60_000, {
    keyGenerator: authenticatedRateLimitKey,
  });
  const mutationLimit = createRateLimit(30, 60_000, {
    keyGenerator: authenticatedRateLimitKey,
  });

  router.get("/faq", authenticate, readLimit, asyncHandler(controller.getFaq));
  router.get(
    "/tickets",
    authenticate,
    readLimit,
    asyncHandler(controller.listMyTickets),
  );
  router.post(
    "/tickets",
    authenticate,
    mutationLimit,
    asyncHandler(controller.createTicket),
  );
  router.get(
    "/tickets/:ticketId",
    authenticate,
    readLimit,
    asyncHandler(controller.getMyTicket),
  );
  router.post(
    "/tickets/:ticketId/messages",
    authenticate,
    mutationLimit,
    asyncHandler(controller.addUserMessage),
  );

  return router;
}

export function createSupportAdminRouter(
  controller: SupportController,
  database: PrismaClient,
  authenticate: RequestHandler,
): Router {
  const router = Router();
  const staff = requireCurrentRole(database, [
    UserRole.MODERATOR,
    UserRole.ADMIN,
    UserRole.SUPER_ADMIN,
  ]);
  const adminOnly = requireCurrentRole(database, [
    UserRole.ADMIN,
    UserRole.SUPER_ADMIN,
  ]);
  const readLimit = createRateLimit(240, 60_000, {
    keyGenerator: authenticatedRateLimitKey,
  });
  const mutationLimit = createRateLimit(60, 60_000, {
    keyGenerator: authenticatedRateLimitKey,
  });

  router.use(authenticate);

  router.get(
    "/faq",
    readLimit,
    adminOnly,
    asyncHandler(controller.adminListFaq),
  );
  router.post(
    "/faq/categories",
    mutationLimit,
    adminOnly,
    asyncHandler(controller.createFaqCategory),
  );
  router.patch(
    "/faq/categories/:categoryId",
    mutationLimit,
    adminOnly,
    asyncHandler(controller.updateFaqCategory),
  );
  router.delete(
    "/faq/categories/:categoryId",
    mutationLimit,
    adminOnly,
    asyncHandler(controller.deleteFaqCategory),
  );
  router.post(
    "/faq/articles",
    mutationLimit,
    adminOnly,
    asyncHandler(controller.createFaqArticle),
  );
  router.patch(
    "/faq/articles/:articleId",
    mutationLimit,
    adminOnly,
    asyncHandler(controller.updateFaqArticle),
  );
  router.delete(
    "/faq/articles/:articleId",
    mutationLimit,
    adminOnly,
    asyncHandler(controller.deleteFaqArticle),
  );

  router.get(
    "/tickets",
    readLimit,
    staff,
    asyncHandler(controller.adminListTickets),
  );
  router.get(
    "/tickets/:ticketId",
    readLimit,
    staff,
    asyncHandler(controller.adminGetTicket),
  );
  router.post(
    "/tickets/:ticketId/messages",
    mutationLimit,
    staff,
    asyncHandler(controller.addStaffMessage),
  );
  router.patch(
    "/tickets/:ticketId",
    mutationLimit,
    staff,
    asyncHandler(controller.patchTicket),
  );

  return router;
}
