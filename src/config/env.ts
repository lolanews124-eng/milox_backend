import { z } from "zod";

const envSchema = z
  .object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3001),
  DATABASE_URL: z.string().min(1),
  WEB_ORIGIN: z.string().url(),
  /** Public website URL used in shareable links (referrals, emails). */
  PUBLIC_WEB_ORIGIN: z.string().url().default("https://milox.in"),
  ADMIN_ORIGIN: z.string().url(),
  /** Milox bots manager UI (local default port 3003). */
  BOTS_ORIGIN: z.string().url().default("http://localhost:3003"),
  /**
   * Deployment identity for bot safeguards.
   * local/test allow mutations; staging/production require BOTS_ALLOW_MUTATIONS.
   */
  MILOX_ENV: z
    .enum(["local", "test", "staging", "production"])
    .default("local"),
  /** When true, bot workers may start. Default false — never auto-enable. */
  BOTS_WORKER_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  /**
   * Explicit allow for bot-mutating APIs outside local/test.
   * Never set on production without operator approval.
   */
  BOTS_ALLOW_MUTATIONS: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  /**
   * Target eligibility for planner/executor.
   * - disabled (default): no automatic targeting
   * - test_fixtures_only: local/test E2E — [[MILLOX_BOTS_TEST_FIXTURE]] only
   * - fresh_public: local/test — recent eligible public posts / active users
   * Staging/production always resolve to disabled.
   */
  BOTS_TARGET_POLICY: z
    .enum(["disabled", "test_fixtures_only", "fresh_public"])
    .default("disabled"),
  /** Comma-separated extra browser origins allowed by CORS (e.g. production domains). */
  CORS_ORIGINS: z
    .string()
    .default("")
    .transform((value) =>
      value
        .split(",")
        .map((origin) => origin.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.string().url())),
  API_PUBLIC_URL: z.string().url().default("http://localhost:3001"),
  UPLOAD_ROOT: z.string().default("../../uploads"),
  JWT_ACCESS_SECRET: z.string().min(32),
  CURSOR_SIGNING_SECRET: z.string().min(32).optional(),
  JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().positive().default(900),
  JWT_ISSUER: z.string().default("milox-api"),
  JWT_AUDIENCE: z.string().default("milox-clients"),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().max(90).default(30),
  EMAIL_VERIFICATION_TTL_HOURS: z.coerce
    .number()
    .int()
    .positive()
    .default(24),
  /** When true, signup marks email verified immediately (local/dev flows). */
  AUTO_VERIFY_EMAIL: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  PASSWORD_RESET_TTL_MINUTES: z.coerce
    .number()
    .int()
    .positive()
    .default(15),
  EMAIL_WORKER_POLL_MS: z.coerce.number().int().positive().default(5_000),
    FEED_SCORE_POLL_MS: z.coerce.number().int().positive().default(300_000),
    SUBSCRIPTION_EXPIRY_POLL_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(300_000),
  /**
   * When true, API process runs the inactive-account suspension worker.
   * Prefer an external cron calling `npm run users:suspend-inactive:apply`
   * in production; leave false until explicitly enabled.
   */
  INACTIVE_ACCOUNT_WORKER_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  /** Days without qualifying activity before automatic SUSPENDED. */
  INACTIVE_ACCOUNT_DAYS: z.coerce
    .number()
    .int()
    .positive()
    .max(365)
    .default(14),
  /** Poll interval for in-process inactive-account worker (default 24h). */
  INACTIVE_ACCOUNT_POLL_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(86_400_000),
    INTEREST_DAILY_LIMIT: z.coerce.number().int().positive().max(500).default(30),
    /** Free-tier users send this many interests per day at no point cost (env fallback). */
    FREE_DAILY_INTEREST_GRANTS: z.coerce
      .number()
      .int()
      .nonnegative()
      .max(100)
      .default(10),
    WALLET_WELCOME_BONUS: z.coerce.number().int().nonnegative().default(500),
    REFERRAL_REWARD_POINTS: z.coerce.number().int().nonnegative().default(100),
    POST_REWARD_POINTS: z.coerce.number().int().nonnegative().default(5),
    /** Minimum seconds between standard posts from the same user. */
    POST_COOLDOWN_SECONDS: z.coerce.number().int().positive().max(600).default(45),
    /** Max standard posts allowed inside the burst window. */
    POST_BURST_LIMIT: z.coerce.number().int().positive().max(20).default(3),
    POST_BURST_WINDOW_SECONDS: z.coerce
      .number()
      .int()
      .positive()
      .max(3600)
      .default(600),
    /** Max standard posts per rolling hour (service-level; router limit is a backstop). */
    POST_HOURLY_LIMIT: z.coerce.number().int().positive().max(60).default(12),
    /** Block reposting the same text within this window (seconds). */
    POST_DUPLICATE_WINDOW_SECONDS: z.coerce
      .number()
      .int()
      .positive()
      .max(86400)
      .default(3600),
    INTEREST_SEND_COST: z.coerce
      .number()
      .int()
      .nonnegative()
      .default(40)
      .transform((value) => (value === 10 ? 40 : value)),
    REWARDED_AD_POINTS: z.coerce.number().int().positive().max(500).default(20),
    REWARDED_AD_DAILY_LIMIT: z.coerce.number().int().positive().max(50).default(10),
    /** Points awarded once per calendar day (see DAILY_CHECK_IN_TIMEZONE). */
    DAILY_CHECK_IN_POINTS: z.coerce.number().int().positive().max(200).default(25),
    /** IANA timezone for daily check-in day boundaries (India-first default). */
    DAILY_CHECK_IN_TIMEZONE: z.string().min(1).default("Asia/Kolkata"),
    PAYPAL_CLIENT_ID: z.string().default(""),
    PAYPAL_CLIENT_SECRET: z.string().default(""),
    PAYPAL_MODE: z.enum(["sandbox", "live"]).default("sandbox"),
    PAYPAL_WEBHOOK_ID: z.string().default(""),
    // Default 500ms — 100ms hammered Postgres while admin was loading.
    CHAT_OUTBOX_POLL_MS: z.coerce.number().int().positive().default(500),
    NOTIFICATION_OUTBOX_POLL_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(500),
    /** Path to Firebase service account JSON for FCM push notifications. */
    GOOGLE_APPLICATION_CREDENTIALS: z.string().default(""),
    /** Comma-separated STUN URLs (optional; Google STUN used when empty). */
    STUN_URLS: z.string().default(""),
    /** Comma-separated TURN URLs for coturn (e.g. turn:turn.example.com:3478). */
    TURN_URLS: z.string().default(""),
    /** coturn static-auth-secret for time-limited TURN REST credentials. */
    TURN_SECRET: z.string().default(""),
    /** Fallback static TURN username when TURN_SECRET is empty. */
    TURN_USERNAME: z.string().default(""),
    /** Fallback static TURN password when TURN_SECRET is empty. */
    TURN_PASSWORD: z.string().default(""),
    /** TURN credential lifetime in seconds (REST auth). */
    TURN_CREDENTIAL_TTL_SEC: z.coerce
      .number()
      .int()
      .positive()
      .default(86_400),
    /** Standalone milox_moderation service base URL & API key (fail-closed if unset). */
    MILOX_MODERATION_URL: z.string().url().optional(),
    MILOX_MODERATION_API_KEY: z.string().min(1).optional(),
    MILOX_MODERATION_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .max(120_000)
      .default(30_000),
    MILOX_MODERATION_POLICY: z
      .enum(["strict", "balanced", "lenient"])
      .default("balanced"),
    /** async = concurrency-1 PostgreSQL background queue (recommended for VPS); sync = inline check. */
    MILOX_MODERATION_MODE: z.enum(["async", "sync"]).default("async"),
    /** Profile/cover photos default to async background moderation so uploads return immediately. */
    MILOX_PROFILE_MODERATION_MODE: z.enum(["async", "sync"]).default("async"),
    MILOX_MODERATION_POLL_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(2_000),
    /** Google Play Billing (Android) — Developer API verification & Pub/Sub RTDN. */
    GOOGLE_PLAY_BILLING_ENABLED: z
      .enum(["true", "false"])
      .default("true")
      .transform((value) => value === "true"),
    GOOGLE_PLAY_PACKAGE_NAME: z
      .string()
      .trim()
      .min(1)
      .default("com.milox.milox_mobile"),
    GOOGLE_PLAY_SERVICE_ACCOUNT_PATH: z.string().default(""),
    GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: z.string().default(""),
    GOOGLE_PLAY_RTDN_AUDIENCE: z.string().default(""),
    GOOGLE_PLAY_RTDN_SERVICE_ACCOUNT_EMAIL: z.string().default(""),
    GOOGLE_PLAY_VOIDED_SYNC_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(1_800_000),
  })
  .superRefine((environment, context) => {
    if (
      environment.NODE_ENV === "production" &&
      !environment.CURSOR_SIGNING_SECRET
    ) {
      context.addIssue({
        code: "custom",
        path: ["CURSOR_SIGNING_SECRET"],
        message: "A dedicated cursor signing secret is required in production",
      });
    }
    if (
      (environment.BOTS_TARGET_POLICY === "test_fixtures_only" ||
        environment.BOTS_TARGET_POLICY === "fresh_public") &&
      (environment.MILOX_ENV === "production" ||
        environment.MILOX_ENV === "staging")
    ) {
      context.addIssue({
        code: "custom",
        path: ["BOTS_TARGET_POLICY"],
        message:
          "BOTS_TARGET_POLICY targeting modes are not allowed for staging/production (use disabled)",
      });
    }
  });

export type AppConfig = z.infer<typeof envSchema>;

let cachedConfig: AppConfig | undefined;

export function getConfig(): AppConfig {
  cachedConfig ??= envSchema.parse(process.env);
  return cachedConfig;
}

export function resetConfigForTests(): void {
  cachedConfig = undefined;
}

/**
 * Always allowed in production (custom domain + Vercel staff consoles).
 * Also set ADMIN_ORIGIN / BOTS_ORIGIN on the server when those are the canonical hosts.
 */
const DEFAULT_EXTRA_CORS_ORIGINS = [
  "https://admin.milox.in",
  "https://milox-admin.vercel.app",
  "https://milox-bots-manage.vercel.app",
] as const;

function normalizeOrigin(origin: string): string {
  return origin.replace(/\/+$/, "");
}

export function getAllowedOrigins(config: AppConfig): string[] {
  const merged = [
    config.WEB_ORIGIN,
    config.ADMIN_ORIGIN,
    config.BOTS_ORIGIN,
    ...config.CORS_ORIGINS,
    ...DEFAULT_EXTRA_CORS_ORIGINS,
  ];
  return [...new Set(merged.map(normalizeOrigin))];
}

/** Vercel preview deploys use unique subdomains (e.g. milox-admin-git-main.vercel.app). */
const VERCEL_STAFF_CONSOLE_ORIGIN =
  /^https:\/\/milox-(?:admin|bots-manage)[a-z0-9-]*\.vercel\.app$/i;

export function isAllowedCorsOrigin(
  config: AppConfig,
  origin: string | undefined,
): boolean {
  if (!origin) return true;
  const normalized = normalizeOrigin(origin);
  if (getAllowedOrigins(config).includes(normalized)) return true;
  return VERCEL_STAFF_CONSOLE_ORIGIN.test(normalized);
}

export function createCorsOriginChecker(config: AppConfig) {
  return (
    origin: string | undefined,
    callback: (error: Error | null, allow?: boolean) => void,
  ) => {
    // Important: pass `false`, never `new Error(...)`. Throwing here makes
    // Express return INTERNAL_ERROR 500 and breaks admin login from unknown
    // or misconfigured Origins (e.g. custom admin domain before allowlisting).
    callback(null, isAllowedCorsOrigin(config, origin));
  };
}
