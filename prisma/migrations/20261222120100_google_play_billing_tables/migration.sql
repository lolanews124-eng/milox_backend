-- Step 2/2: Google Play Billing product mappings, purchase ledger, and RTDN event log.

ALTER TABLE "point_purchase_rates"
  ADD COLUMN IF NOT EXISTS "googlePlayProductId" VARCHAR(128),
  ADD COLUMN IF NOT EXISTS "googlePlayEligible" BOOLEAN NOT NULL DEFAULT false;

CREATE UNIQUE INDEX IF NOT EXISTS "point_purchase_rates_googlePlayProductId_key"
  ON "point_purchase_rates"("googlePlayProductId");

ALTER TABLE "premium_plan_prices"
  ADD COLUMN IF NOT EXISTS "googlePlayProductId" VARCHAR(128),
  ADD COLUMN IF NOT EXISTS "googlePlayBasePlanId" VARCHAR(128),
  ADD COLUMN IF NOT EXISTS "googlePlayProductType" "GooglePlayProductType";

CREATE INDEX IF NOT EXISTS "premium_plan_prices_googlePlayProductId_googlePlayBasePlanId_idx"
  ON "premium_plan_prices"("googlePlayProductId", "googlePlayBasePlanId");

ALTER TABLE "verified_badge_products"
  ADD COLUMN IF NOT EXISTS "googlePlayProductId" VARCHAR(128),
  ADD COLUMN IF NOT EXISTS "googlePlayProductType" "GooglePlayProductType" DEFAULT 'NON_CONSUMABLE';

ALTER TABLE "user_subscriptions"
  ADD COLUMN IF NOT EXISTS "paymentProvider" "PaymentGateway",
  ADD COLUMN IF NOT EXISTS "googlePlayPurchaseId" UUID,
  ADD COLUMN IF NOT EXISTS "externalOrderId" VARCHAR(128),
  ADD COLUMN IF NOT EXISTS "autoRenewing" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "revokedAt" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "user_subscriptions_googlePlayPurchaseId_idx"
  ON "user_subscriptions"("googlePlayPurchaseId");

CREATE TABLE IF NOT EXISTS "google_play_purchases" (
  "id" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "provider" "PaymentGateway" NOT NULL DEFAULT 'GOOGLE_PLAY',
  "kind" "PaypalCheckoutKind" NOT NULL,
  "productId" VARCHAR(128) NOT NULL,
  "basePlanId" VARCHAR(128),
  "productType" "GooglePlayProductType" NOT NULL,
  "packageName" VARCHAR(160) NOT NULL,
  "purchaseToken" TEXT NOT NULL,
  "purchaseTokenHash" CHAR(64) NOT NULL,
  "orderId" VARCHAR(128),
  "obfuscatedAccountId" VARCHAR(128),
  "status" "GooglePlayPurchaseStatus" NOT NULL DEFAULT 'PENDING',
  "verificationStatus" VARCHAR(32) NOT NULL DEFAULT 'PENDING',
  "purchaseStateRaw" INTEGER,
  "acknowledgementState" VARCHAR(48),
  "consumptionState" VARCHAR(48),
  "amountMinor" INTEGER,
  "currency" CHAR(3),
  "pointsCredited" INTEGER,
  "packId" UUID,
  "planId" UUID,
  "planPriceId" UUID,
  "billingCycle" "PremiumBillingCycle",
  "entitlementExpiresAt" TIMESTAMP(3),
  "verifiedAt" TIMESTAMP(3),
  "fulfilledAt" TIMESTAMP(3),
  "acknowledgedAt" TIMESTAMP(3),
  "consumedAt" TIMESTAMP(3),
  "voidedAt" TIMESTAMP(3),
  "voidReason" VARCHAR(255),
  "lastRtdnType" VARCHAR(64),
  "lastRtdnAt" TIMESTAMP(3),
  "auditMetadata" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "google_play_purchases_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "google_play_purchases_purchaseToken_key"
  ON "google_play_purchases"("purchaseToken");
CREATE UNIQUE INDEX IF NOT EXISTS "google_play_purchases_purchaseTokenHash_key"
  ON "google_play_purchases"("purchaseTokenHash");
CREATE UNIQUE INDEX IF NOT EXISTS "google_play_purchases_orderId_key"
  ON "google_play_purchases"("orderId");
CREATE INDEX IF NOT EXISTS "google_play_purchases_userId_createdAt_idx"
  ON "google_play_purchases"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "google_play_purchases_status_createdAt_idx"
  ON "google_play_purchases"("status", "createdAt");
CREATE INDEX IF NOT EXISTS "google_play_purchases_productId_status_idx"
  ON "google_play_purchases"("productId", "status");

ALTER TABLE "google_play_purchases"
  ADD CONSTRAINT "google_play_purchases_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "users"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE IF NOT EXISTS "google_play_rtdn_events" (
  "id" UUID NOT NULL,
  "messageId" VARCHAR(128) NOT NULL,
  "eventType" VARCHAR(64) NOT NULL,
  "packageName" VARCHAR(160) NOT NULL,
  "productId" VARCHAR(128),
  "purchaseTokenHash" CHAR(64),
  "orderId" VARCHAR(128),
  "status" VARCHAR(32) NOT NULL DEFAULT 'PROCESSED',
  "errorMessage" VARCHAR(500),
  "rawSummary" JSONB,
  "processedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "google_play_rtdn_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "google_play_rtdn_events_messageId_key"
  ON "google_play_rtdn_events"("messageId");
CREATE INDEX IF NOT EXISTS "google_play_rtdn_events_purchaseTokenHash_idx"
  ON "google_play_rtdn_events"("purchaseTokenHash");
CREATE INDEX IF NOT EXISTS "google_play_rtdn_events_createdAt_idx"
  ON "google_play_rtdn_events"("createdAt");

-- Seed initial eligible Google Play SKU mappings.
-- Point packs remain excluded (googlePlayEligible = false, googlePlayProductId = NULL)
-- until P2P points transfer policy review is resolved.

UPDATE "verified_badge_products"
SET
  "googlePlayProductId" = 'milox_verified_badge',
  "googlePlayProductType" = CASE
    WHEN "durationDays" > 0 THEN 'CONSUMABLE'::"GooglePlayProductType"
    ELSE 'NON_CONSUMABLE'::"GooglePlayProductType"
  END
WHERE "googlePlayProductId" IS NULL;

UPDATE "premium_plan_prices" pp
SET
  "googlePlayProductId" = CASE pp."billingCycle"
    WHEN 'ONE_TIME' THEN LOWER(p."code") || '_one_time'
    ELSE LOWER(p."code")
  END,
  "googlePlayBasePlanId" = CASE pp."billingCycle"
    WHEN 'MONTHLY' THEN 'monthly'
    WHEN 'YEARLY' THEN 'yearly'
    ELSE NULL
  END,
  "googlePlayProductType" = CASE pp."billingCycle"
    WHEN 'ONE_TIME' THEN 'NON_CONSUMABLE'::"GooglePlayProductType"
    ELSE 'SUBSCRIPTION_PREPAID'::"GooglePlayProductType"
  END
FROM "premium_plans" p
WHERE pp."planId" = p."id"
  AND p."unlimitedMessaging" = false
  AND p."code" IN ('MILOX_PLUS', 'MILOX_GOLD', 'MILOX_ELITE', 'MILOX_CONNECT')
  AND pp."googlePlayProductId" IS NULL;
