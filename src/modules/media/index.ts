import type { PrismaClient } from "@prisma/client";
import type { RequestHandler, Router } from "express";

import type { AppConfig } from "../../config/env.js";
import type { ImageModerationClient } from "../moderation/application/image-moderation.js";
import {
  MediaService,
  type MediaServiceDependencies,
} from "./application/services/media-service.js";
import { PrismaMediaRepository } from "./infrastructure/prisma-media-repository.js";
import { MediaController } from "./presentation/media-controller.js";
import { createMediaRouter } from "./presentation/media-router.js";

export interface MediaModule {
  router: Router;
  service: MediaService;
}

export function createMediaModule(
  config: AppConfig,
  database: PrismaClient,
  authenticate: RequestHandler,
  requireVerified: RequestHandler,
  dependencies?: MediaServiceDependencies & { imageModeration?: ImageModerationClient },
): MediaModule {
  const repository = new PrismaMediaRepository(database);
  const service = new MediaService(repository, config, dependencies);
  const controller = new MediaController(service);
  return {
    router: createMediaRouter(controller, authenticate, requireVerified),
    service,
  };
}
