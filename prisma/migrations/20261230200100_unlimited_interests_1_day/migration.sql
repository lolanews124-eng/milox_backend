DO $$
BEGIN
  CREATE TYPE "UnlimitedInterestEntitlementStatus" AS ENUM ('ACTIVE', 'EXPIRED', 'REVOKED');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "unlimited_interest_entitlements" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "userId" UUID NOT NULL,
  "productId" VARCHAR(128) NOT NULL DEFAULT 'milox_unlimited_interests_1_day',
  "paymentProvider" "PaymentGateway" NOT NULL,
  "paymentReference" VARCHAR(160) NOT NULL,
  "paymentStatus" VARCHAR(32) NOT NULL DEFAULT 'COMPLETED',
  "entitlementStatus" "UnlimitedInterestEntitlementStatus" NOT NULL DEFAULT 'ACTIVE',
  "amountMinor" INTEGER NOT NULL,
  "currency" VARCHAR(8) NOT NULL DEFAULT 'INR',
  "checkoutId" UUID,
  "googlePlayPurchaseId" UUID,
  "purchasedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "revokedAt" TIMESTAMP(3),
  "revokedReason" VARCHAR(255),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "unlimited_interest_entitlements_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "unlimited_interest_entitlements_checkoutId_key"
  ON "unlimited_interest_entitlements"("checkoutId");

CREATE UNIQUE INDEX IF NOT EXISTS "unlimited_interest_entitlements_googlePlayPurchaseId_key"
  ON "unlimited_interest_entitlements"("googlePlayPurchaseId");

CREATE INDEX IF NOT EXISTS "unlimited_interest_entitlements_userId_entitlementStatus_expiresAt_idx"
  ON "unlimited_interest_entitlements"("userId", "entitlementStatus", "expiresAt");

CREATE INDEX IF NOT EXISTS "unlimited_interest_entitlements_entitlementStatus_expiresAt_idx"
  ON "unlimited_interest_entitlements"("entitlementStatus", "expiresAt");

CREATE INDEX IF NOT EXISTS "unlimited_interest_entitlements_purchasedAt_idx"
  ON "unlimited_interest_entitlements"("purchasedAt");

DO $$
BEGIN
  ALTER TABLE "unlimited_interest_entitlements"
    ADD CONSTRAINT "unlimited_interest_entitlements_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE "unlimited_interest_entitlements"
    ADD CONSTRAINT "unlimited_interest_entitlements_checkoutId_fkey"
    FOREIGN KEY ("checkoutId") REFERENCES "paypal_checkouts"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE "unlimited_interest_entitlements"
    ADD CONSTRAINT "unlimited_interest_entitlements_googlePlayPurchaseId_fkey"
    FOREIGN KEY ("googlePlayPurchaseId") REFERENCES "google_play_purchases"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
