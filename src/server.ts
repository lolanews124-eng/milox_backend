import "dotenv/config";

import { createServer } from "node:http";

import { Server } from "socket.io";

import { createApp } from "./app.js";
import { getConfig, createCorsOriginChecker } from "./config/env.js";
import { prisma } from "./infrastructure/prisma/client.js";
import { ensureDefaultInterestTags } from "./infrastructure/interest-tags.js";
import { ensureMiloxOfficialUser } from "./infrastructure/milox-official-user.js";
import { notifyIndexNow } from "./infrastructure/indexnow.js";
import { ensureLaunchBlogPost } from "./infrastructure/launch-blog-post.js";
import { ensureDefaultSupportFaq } from "./modules/support/application/default-faq.js";
import { CallLifecycleWorker } from "./jobs/calls/call-lifecycle-worker.js";
import { ChatOutboxWorker } from "./jobs/chat/chat-outbox-worker.js";
import { EmailWorker } from "./jobs/email/email-worker.js";
import { FeedScoreWorker } from "./jobs/feed/feed-score-worker.js";
import { ImageModerationWorker } from "./jobs/moderation/image-moderation-worker.js";
import { NotificationOutboxWorker } from "./jobs/notifications/notification-outbox-worker.js";
import { GooglePlayVoidedWorker } from "./jobs/payments/google-play-voided-worker.js";
import { SubscriptionExpiryWorker } from "./jobs/premium/subscription-expiry-worker.js";
import { InactiveAccountWorker } from "./jobs/users/inactive-account-worker.js";
import { BotActivityWorker } from "./jobs/bots/bot-activity-worker.js";
import { GooglePlayService } from "./modules/payments/application/google-play-service.js";
import { GooglePlayClient } from "./modules/payments/infrastructure/google-play-client.js";
import { VerifiedBadgeService } from "./modules/premium/application/verified-badge-service.js";
import { CryptoService } from "./modules/auth/application/services/crypto-service.js";
import { createChatService } from "./modules/chat/index.js";
import { CallService } from "./modules/calls/index.js";
import { CommentService } from "./modules/comments/application/services/comment-service.js";
import { PrismaCommentRepository } from "./modules/comments/infrastructure/prisma-comment-repository.js";
import { FeedCursorCodec } from "./modules/feed/application/services/feed-cursor.js";
import { FollowService } from "./modules/follows/application/services/follow-service.js";
import { PrismaFollowRepository } from "./modules/follows/infrastructure/prisma-follow-repository.js";
import { MediaService } from "./modules/media/application/services/media-service.js";
import { PrismaMediaRepository } from "./modules/media/infrastructure/prisma-media-repository.js";
import {
  ModerationGate,
  createGatedImageModerationClient,
  createImageModerationClient,
} from "./modules/moderation/application/image-moderation.js";
import { createOfficialChatModule } from "./modules/official-chat/index.js";
import { PostService } from "./modules/posts/application/services/post-service.js";
import { PrismaPostRepository } from "./modules/posts/infrastructure/prisma-post-repository.js";
import {
  registerChatGateway,
  type ChatClientToServerEvents,
  type ChatServerToClientEvents,
  type ChatSocketData,
} from "./modules/chat/realtime/chat-gateway.js";
import { createNotificationService } from "./modules/notifications/index.js";
import { PrismaPushDeviceRepository } from "./modules/push/infrastructure/prisma-push-device-repository.js";
import { createPushSender } from "./modules/push/application/services/fcm-push-sender.js";

const config = getConfig();
const crypto = new CryptoService(config);
const emailWorker = new EmailWorker(prisma, config);
const feedScoreWorker = new FeedScoreWorker(prisma, config);
const subscriptionExpiryWorker = new SubscriptionExpiryWorker(prisma, config);
const googlePlayVoidedWorker = new GooglePlayVoidedWorker(
  new GooglePlayService(
    prisma,
    config,
    new GooglePlayClient(config),
    new VerifiedBadgeService(prisma),
  ),
  config.GOOGLE_PLAY_VOIDED_SYNC_MS,
);
const inactiveAccountWorker = new InactiveAccountWorker(prisma, config);
const feedCursors = new FeedCursorCodec(
  config.CURSOR_SIGNING_SECRET ?? config.JWT_ACCESS_SECRET,
);
const botActivityWorker = new BotActivityWorker(
  prisma,
  config,
  new PostService(new PrismaPostRepository(prisma), feedCursors, config),
  new CommentService(new PrismaCommentRepository(prisma), feedCursors, config),
  new FollowService(new PrismaFollowRepository(prisma), feedCursors, config),
);
let callLifecycleWorker: CallLifecycleWorker;
const port = config.PORT;
const chatOutboxHooks = {
  wakeChat: () => {},
  wakeNotification: () => {},
  wakeModeration: () => {},
  wakeAll: () => {
    chatOutboxHooks.wakeChat();
    chatOutboxHooks.wakeNotification();
  },
};

let io: Server<
  ChatClientToServerEvents,
  ChatServerToClientEvents,
  Record<never, never>,
  ChatSocketData
>;
let chatOutboxWorker: ChatOutboxWorker;
let imageModerationWorker: ImageModerationWorker;
let notificationOutboxWorker: NotificationOutboxWorker;
let httpServer: ReturnType<typeof createServer>;

async function bootstrap(): Promise<void> {
  const callService = new CallService(prisma, config);
  callLifecycleWorker = new CallLifecycleWorker(callService);
  const officialChat = await createOfficialChatModule(prisma, {
    wakeOutbox: () => chatOutboxHooks.wakeAll(),
  });
  const moderationGate = new ModerationGate();
  const imageModerationClient = createImageModerationClient(config);
  imageModerationWorker = new ImageModerationWorker(
    prisma,
    new MediaService(new PrismaMediaRepository(prisma), config),
    createGatedImageModerationClient(
      imageModerationClient,
      moderationGate,
      "background",
    ),
    config,
  );
  chatOutboxHooks.wakeModeration = () => imageModerationWorker.wake();

  const app = createApp({
    chatOutboxWake: () => chatOutboxHooks.wakeAll(),
    signupOfficialChat: officialChat.signupWriter,
    officialChat: officialChat.service,
    calls: callService,
    imageModeration: imageModerationClient,
    moderationGate,
    moderationWorkerWake: () => chatOutboxHooks.wakeModeration(),
    onEmailSettingsUpdated: () => emailWorker.invalidateCache(),
  });
  httpServer = createServer(app);

  io = new Server(httpServer, {
    cors: {
      origin: createCorsOriginChecker(config),
      credentials: true,
    },
  });
  callService.attachIo(io);
  const chatService = createChatService(config, prisma);
  chatOutboxWorker = new ChatOutboxWorker(
    prisma,
    chatService,
    io,
    config,
    callService,
  );
  chatOutboxHooks.wakeChat = () => chatOutboxWorker.wake();
  chatOutboxHooks.wakeNotification = () => notificationOutboxWorker.wake();
  const notificationService = createNotificationService(config, prisma);
  const pushSender = createPushSender(
    new PrismaPushDeviceRepository(prisma),
    config,
  );
  callService.setIncomingCallHandler((userId, payload) => {
    void pushSender.sendData(userId, {
      type: "INCOMING_CALL",
      callId: payload.callId,
      conversationId: payload.conversationId,
      callerId: payload.callerId,
      actorUsername: payload.callerUsername,
      callerDisplayName: payload.callerDisplayName ?? "",
      callerPhotoUrl: payload.callerPhotoUrl ?? "",
      title: "Incoming video call",
      body: `${payload.callerDisplayName ?? payload.callerUsername} is calling`,
      pointsPerMinute: String(payload.pointsPerMinute),
    });
  });
  notificationOutboxWorker = new NotificationOutboxWorker(
    prisma,
    notificationService,
    io,
    config,
    pushSender,
  );

  io.use((socket, next) => {
    const token: unknown = socket.handshake.auth.token;
    if (typeof token !== "string") {
      next(unauthenticatedSocketError());
      return;
    }
    void crypto
      .verifyAccessToken(token)
      .then((claims) => {
        socket.data.auth = claims;
        next();
      })
      .catch(() => {
        next(unauthenticatedSocketError());
      });
  });
  registerChatGateway(io, chatService, callService);

  try {
    await ensureDefaultInterestTags(prisma);
  } catch (error: unknown) {
    console.error("Could not ensure default interest tags", error);
  }

  try {
    await ensureMiloxOfficialUser(prisma);
  } catch (error: unknown) {
    console.error("Could not ensure Milox Official user", error);
  }

  try {
    const faq = await ensureDefaultSupportFaq(prisma);
    if (faq.created) {
      console.info(
        `Default support FAQ created (${faq.categories} categories, ${faq.articles} articles)`,
      );
    }
  } catch (error: unknown) {
    console.error("Could not ensure default support FAQ", error);
  }

  try {
    const blog = await ensureLaunchBlogPost(prisma);
    console.info(
      `Launch blog post ensured (${blog.slug})${blog.created ? " — created" : " — updated"}`,
    );
    void notifyIndexNow(["/blog", `/blog/${blog.slug}`, "/sitemap.xml"]);
  } catch (error: unknown) {
    console.error("Could not ensure launch blog post", error);
  }

  httpServer.listen(port, () => {
    console.info(`Milox API listening on port ${port}`);
    void emailWorker.start();
    feedScoreWorker.start();
    subscriptionExpiryWorker.start();
    googlePlayVoidedWorker.start();
    inactiveAccountWorker.start();
    callLifecycleWorker.start();
    void chatOutboxWorker.start();
    void notificationOutboxWorker.start();
    void imageModerationWorker.start();
    botActivityWorker.start();
  });
}

void bootstrap().catch((error: unknown) => {
  console.error("Failed to start Milox API", error);
  process.exit(1);
});

async function shutdown(signal: string): Promise<void> {
  console.info(`Received ${signal}; shutting down`);
  emailWorker.stop();
  feedScoreWorker.stop();
  subscriptionExpiryWorker.stop();
  googlePlayVoidedWorker.stop();
  inactiveAccountWorker.stop();
  callLifecycleWorker.stop();
  chatOutboxWorker.stop();
  notificationOutboxWorker.stop();
  imageModerationWorker.stop();
  botActivityWorker.stop();
  await io.close();
  await prisma.$disconnect();
}

process.once("SIGTERM", () => {
  void shutdown("SIGTERM");
});
process.once("SIGINT", () => {
  void shutdown("SIGINT");
});

function unauthenticatedSocketError(): Error {
  const error = new Error("Authentication required") as Error & {
    data?: { code: string };
  };
  error.data = { code: "UNAUTHENTICATED" };
  return error;
}
