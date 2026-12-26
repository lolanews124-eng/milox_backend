import cors from "cors";
import cookieParser from "cookie-parser";
import express, { type Express } from "express";
import helmet from "helmet";

import type { PrismaClient } from "@prisma/client";

import {
  getConfig,
  createCorsOriginChecker,
  type AppConfig,
} from "./config/env.js";
import { prisma } from "./infrastructure/prisma/client.js";
import { createAdminModule } from "./modules/admin/index.js";
import { createBotsModule } from "./modules/bots/index.js";
import { createEmailMarketingPublicRouter } from "./modules/email-marketing/public-router.js";
import { createAuthModule } from "./modules/auth/index.js";
import type { SignupOfficialChatWriter } from "./modules/official-chat/infrastructure/prisma-official-chat-repository.js";
import type { OfficialChatService } from "./modules/official-chat/application/official-chat-service.js";
import { createBlogModule } from "./modules/blog/index.js";
import { createChatModule } from "./modules/chat/index.js";
import { createCallsModule, type CallService } from "./modules/calls/index.js";
import { createCommentModule } from "./modules/comments/index.js";
import { createFeedModule } from "./modules/feed/index.js";
import { createFollowModule } from "./modules/follows/index.js";
import { createInterestModule } from "./modules/interests/index.js";
import { createMediaModule } from "./modules/media/index.js";
import { createModerationModule } from "./modules/moderation/index.js";
import {
  type ModerationGate,
  createGatedImageModerationClient,
  createImageModerationClient,
  type ImageModerationClient,
} from "./modules/moderation/application/image-moderation.js";
import { createNotificationModule } from "./modules/notifications/index.js";
import { createPushModule } from "./modules/push/index.js";
import { createPaymentsModule } from "./modules/payments/index.js";
import { RazorpayClient } from "./modules/payments/infrastructure/razorpay-client.js";
import { PaypalClient } from "./modules/payments/infrastructure/paypal-client.js";
import { resolveRazorpayCredentials } from "./modules/payments/application/razorpay-settings.js";
import { resolvePaypalCredentials } from "./modules/payments/application/paypal-settings.js";
import { createPostModule } from "./modules/posts/index.js";
import { createStrikeModule } from "./modules/strikes/index.js";
import { createRewardsModule } from "./modules/rewards/index.js";
import { PrismaRewardsRepository } from "./modules/rewards/infrastructure/prisma-rewards-repository.js";
import { createReelModule } from "./modules/reels/index.js";
import { createStoryModule } from "./modules/stories/index.js";
import { createAdsModule } from "./modules/ads/index.js";
import { createAppReleaseRouter } from "./modules/app-release/app-release-router.js";
import { createPremiumModule } from "./modules/premium/index.js";
import { createSupportModule } from "./modules/support/index.js";
import { createUserModule } from "./modules/users/index.js";
import { asyncHandler } from "./shared/http/async-handler.js";
import { errorHandler, notFoundHandler } from "./shared/http/error-handler.js";
import { requestId } from "./shared/http/request-id.js";

export interface AppDependencies {
  config?: AppConfig;
  database?: PrismaClient;
  chatOutboxWake?: () => void;
  signupOfficialChat?: SignupOfficialChatWriter;
  officialChat?: OfficialChatService;
  calls?: CallService;
  imageModeration?: ImageModerationClient;
  moderationGate?: ModerationGate;
  moderationWorkerWake?: () => void;
  onEmailSettingsUpdated?: () => void;
}

export function createApp(dependencies: AppDependencies = {}): Express {
  const config = dependencies.config ?? getConfig();
  const database = dependencies.database ?? prisma;
  const rewardsRepository = new PrismaRewardsRepository(database, config);
  const auth = createAuthModule(
    config,
    database,
    rewardsRepository,
    dependencies.signupOfficialChat,
  );
  const rewards = createRewardsModule(
    config,
    database,
    auth.authenticate,
    rewardsRepository,
  );
  const razorpayClient = new RazorpayClient(() =>
    resolveRazorpayCredentials(database, config),
  );
  const paypalClient = new PaypalClient(() =>
    resolvePaypalCredentials(database, config),
  );
  const payments = createPaymentsModule(
    config,
    database,
    auth.authenticate,
    razorpayClient,
    paypalClient,
  );
  const admin = createAdminModule(
    config,
    database,
    auth.authenticate,
    dependencies.officialChat,
    razorpayClient,
    dependencies.calls,
    dependencies.onEmailSettingsUpdated,
    paypalClient,
    payments.googlePlayClient,
  );
  const bots = createBotsModule(config, database, auth.authenticate);
  const blog = createBlogModule(database);
  const rawImageModeration =
    dependencies.imageModeration ?? createImageModerationClient(config);
  const imageModeration = dependencies.moderationGate
    ? createGatedImageModerationClient(
        rawImageModeration,
        dependencies.moderationGate,
        "high",
      )
    : rawImageModeration;
  const media = createMediaModule(
    config,
    database,
    auth.authenticate,
    auth.requireVerified,
    {
      imageModeration,
      moderationMode: config.MILOX_MODERATION_MODE,
      profileModerationMode: config.MILOX_PROFILE_MODERATION_MODE,
      ...(dependencies.moderationWorkerWake
        ? { onModerationQueued: dependencies.moderationWorkerWake }
        : {}),
    },
  );
  const posts = createPostModule(
    config,
    database,
    {
      authenticate: auth.authenticate,
      optionalAuthenticate: auth.optionalAuthenticate,
      requireVerified: auth.requireVerified,
    },
    rewardsRepository,
    {
      media: media.service,
      imageModeration,
      moderationMode: config.MILOX_MODERATION_MODE,
      ...(dependencies.moderationWorkerWake
        ? { onModerationQueued: dependencies.moderationWorkerWake }
        : {}),
    },
  );
  const users = createUserModule(
    config,
    database,
    auth.service,
    {
      authenticate: auth.authenticate,
      optionalAuthenticate: auth.optionalAuthenticate,
      requireVerified: auth.requireVerified,
    },
    posts.service,
  );
  const strikes = createStrikeModule(database, {
    authenticate: auth.authenticate,
    requireVerified: auth.requireVerified,
  });
  const feed = createFeedModule(
    config,
    database,
    auth.authenticate,
    auth.optionalAuthenticate,
  );
  const ads = createAdsModule(database, auth.optionalAuthenticate);
  const premium = createPremiumModule(
    database,
    auth.optionalAuthenticate,
    auth.authenticate,
  );
  const stories = createStoryModule(
    config,
    database,
    {
      authenticate: auth.authenticate,
      requireVerified: auth.requireVerified,
    },
    {
      media: media.service,
      imageModeration,
      moderationMode: config.MILOX_MODERATION_MODE,
      ...(dependencies.moderationWorkerWake
        ? { onModerationQueued: dependencies.moderationWorkerWake }
        : {}),
    },
  );
  const reels = createReelModule(
    config,
    database,
    {
      authenticate: auth.authenticate,
      optionalAuthenticate: auth.optionalAuthenticate,
      requireVerified: auth.requireVerified,
    },
    media.service,
  );
  const comments = createCommentModule(config, database, {
    authenticate: auth.authenticate,
    optionalAuthenticate: auth.optionalAuthenticate,
    requireVerified: auth.requireVerified,
  });
  const follows = createFollowModule(config, database, {
    authenticate: auth.authenticate,
    optionalAuthenticate: auth.optionalAuthenticate,
    requireVerified: auth.requireVerified,
  });
  const interests = createInterestModule(
    config,
    database,
    {
      authenticate: auth.authenticate,
      requireVerified: auth.requireVerified,
    },
    rewardsRepository,
  );
  const chat = createChatModule(
    config,
    database,
    {
      authenticate: auth.authenticate,
      requireVerified: auth.requireVerified,
    },
    dependencies.chatOutboxWake
      ? { wakeOutbox: dependencies.chatOutboxWake }
      : undefined,
  );
  const calls = createCallsModule(
    config,
    database,
    {
      authenticate: auth.authenticate,
      requireVerified: auth.requireVerified,
    },
    dependencies.calls,
  );
  const notifications = createNotificationModule(
    config,
    database,
    auth.authenticate,
  );
  const push = createPushModule(config, database, auth.authenticate);
  const moderation = createModerationModule(
    config,
    database,
    auth.authenticate,
  );
  const support = createSupportModule(database, auth.authenticate);
  const app = express();

  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use(
    helmet({
      // Media is served from the API origin and embedded by the web/admin
      // apps on other origins; same-origin CORP would block those images.
      crossOriginResourcePolicy: { policy: "cross-origin" },
    }),
  );
  app.use(
    cors({
      origin: createCorsOriginChecker(config),
      credentials: true,
      exposedHeaders: [
        "Content-Disposition",
        "X-Export-Count",
        "X-Export-Truncated",
      ],
    }),
  );
  app.use(
    express.json({
      limit: "1mb",
      verify: (request, _response, buffer) => {
        if (
          request.url?.includes("/payments/razorpay/webhook") ||
          request.url?.includes("/payments/paypal/webhook")
        ) {
          (request as typeof request & { rawBody?: string }).rawBody =
            buffer.toString("utf8");
        }
      },
    }),
  );
  app.use(cookieParser());
  app.use(requestId);

  app.get("/health/live", (_request, response) => {
    response.status(200).json({
      success: true,
      data: { status: "live" },
    });
  });

  app.get(
    "/health/ready",
    asyncHandler(async (request, response) => {
      await database.$queryRaw`SELECT 1`;
      response.status(200).json({
        success: true,
        data: { status: "ready" },
        meta: { requestId: request.requestId },
      });
    }),
  );

  app.get("/health/ice", (_request, response) => {
    const turnUrls = config.TURN_URLS.split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
    const stunUrls = config.STUN_URLS.split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
    const hasTurnSecret = config.TURN_SECRET.trim().length > 0;
    const hasStaticTurn =
      config.TURN_USERNAME.trim().length > 0 &&
      config.TURN_PASSWORD.trim().length > 0;
    const turnConfigured =
      turnUrls.length > 0 && (hasTurnSecret || hasStaticTurn);
    response.status(turnConfigured ? 200 : 503).json({
      success: turnConfigured,
      data: {
        status: turnConfigured ? "ok" : "turn_missing",
        stunCount: stunUrls.length > 0 ? stunUrls.length : 2,
        turnCount: turnUrls.length,
        auth: hasTurnSecret
          ? "rest_secret"
          : hasStaticTurn
            ? "static"
            : "none",
        hint: turnConfigured
          ? "TURN is configured for NAT traversal"
          : "Set TURN_URLS and TURN_SECRET (or TURN_USERNAME/TURN_PASSWORD) before production video calls",
      },
    });
  });

  // Public media lives on the API host; crawlers need an explicit allow so
  // Google Image/Video can fetch cross-domain assets referenced from milox.in.
  app.get("/robots.txt", (_request, response) => {
    response
      .type("text/plain")
      .send(
        [
          "User-agent: *",
          "Allow: /api/v1/media/",
          "Disallow: /api/v1/conversations/",
          "",
          "User-agent: Googlebot",
          "Allow: /api/v1/media/",
          "Disallow: /api/v1/conversations/",
          "",
          "User-agent: Googlebot-Image",
          "Allow: /api/v1/media/",
          "Disallow: /",
          "",
          "User-agent: Googlebot-Video",
          "Allow: /api/v1/media/",
          "Disallow: /",
          "",
        ].join("\n"),
      );
  });

  app.use("/api/v1/auth", auth.router);
  app.use("/api/v1/users", moderation.userBlocksRouter);
  app.use("/api/v1/users", follows.userRouter);
  app.use("/api/v1/users", posts.userPostsRouter);
  app.use("/api/v1/users", reels.userRouter);
  app.use("/api/v1/users", strikes.userRouter);
  app.use("/api/v1/users", users.router);
  app.use("/api/v1/media", media.router);
  app.use("/api/v1/feed", feed.router);
  app.use("/api/v1/ads", ads.router);
  app.use("/api/v1/premium", premium.router);
  app.use("/api/v1/payments", payments.router);
  app.use("/api/v1/posts", comments.postCommentsRouter);
  app.use("/api/v1/posts", strikes.postRouter);
  app.use("/api/v1/posts", posts.router);
  app.use("/api/v1/strikes", strikes.catalogRouter);
  app.use("/api/v1/hashtags", posts.hashtags);
  app.use("/api/v1/comments", comments.router);
  app.use("/api/v1/stories", stories.router);
  app.use("/api/v1/reels", reels.router);
  app.use("/api/v1/follow-requests", follows.router);
  app.use("/api/v1/interests", interests.router);
  app.use("/api/v1/matches", interests.matchesRouter);
  app.use("/api/v1/rewards", rewards.router);
  app.use("/api/v1/conversations", chat.router);
  app.use("/api/v1/messages", chat.messagesRouter);
  app.use("/api/v1/calls", calls.router);
  app.use("/api/v1/notifications", notifications.router);
  app.use("/api/v1/push-devices", push.router);
  app.use("/api/v1/blocks", moderation.blocksRouter);
  app.use("/api/v1/reports", moderation.reportsRouter);
  app.use("/api/v1/support", support.router);
  app.use("/api/v1/app", createAppReleaseRouter(database));
  app.use("/api/v1/admin", admin.router);
  app.use("/api/v1/admin/support", support.adminRouter);
  app.use("/api/v1/admin/bots", bots.router);
  app.use("/api/v1/blog", blog.router);
  app.use("/api/v1/email", createEmailMarketingPublicRouter(config, database));
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
