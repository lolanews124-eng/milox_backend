-- Non-destructive migration for:
-- 1) Subscription includedPoints + updated tier defaults & descriptions (no "unlimited interests" claims)
-- 2) Recharge packages basePoints / bonusPoints + default ₹99, ₹500, ₹1,000 Google Play-eligible packs
-- 3) Verified badge lifetime product (₹299 / durationDays = 0 / milox_verified_lifetime)
-- 4) Checkout pointsCredited tracking column

ALTER TABLE "premium_plans"
  ADD COLUMN IF NOT EXISTS "includedPoints" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "point_purchase_rates"
  ADD COLUMN IF NOT EXISTS "basePoints" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "bonusPoints" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "paypal_checkouts"
  ADD COLUMN IF NOT EXISTS "pointsCredited" INTEGER;

-- Backfill basePoints for any existing point_purchase_rates rows without losing history
UPDATE "point_purchase_rates"
SET "basePoints" = "points",
    "bonusPoints" = 0
WHERE "basePoints" = 0 AND "points" > 0;

-- Update subscription plan includedPoints and clean descriptions (remove "unlimited interests" claims)
UPDATE "premium_plans"
SET "includedPoints" = 1000,
    "priceCents" = 199,
    "currency" = 'USD',
    "dailyInterestLimit" = 0
WHERE "code" = 'MILOX_PLUS';

UPDATE "premium_plans"
SET "includedPoints" = 2000,
    "priceCents" = 399,
    "currency" = 'USD',
    "dailyInterestLimit" = 0
WHERE "code" = 'MILOX_GOLD';

UPDATE "premium_plans"
SET "includedPoints" = 3000,
    "priceCents" = 599,
    "currency" = 'USD',
    "dailyInterestLimit" = 0,
    "description" = 'Maximum visibility, verified badge, and priority discovery.'
WHERE "code" = 'MILOX_ELITE';

UPDATE "premium_plans"
SET "includedPoints" = 10000,
    "priceCents" = 1999,
    "currency" = 'USD',
    "dailyInterestLimit" = 0,
    "description" = 'Everything in Milox — direct messages, verified badge, max discover boost, and fully ad-free.'
WHERE "code" = 'MILOX_CONNECT';

-- Deactivate legacy seed point packs that lack Google Play SKUs (preserved for FK/ledger audit)
UPDATE "point_purchase_rates"
SET "isActive" = false,
    "googlePlayEligible" = false
WHERE "googlePlayProductId" IS NULL;

-- Upsert canonical recharge packages (₹99 -> 1,000, ₹500 -> 5,000 + 1,000 bonus = 6,000, ₹1,000 -> 10,000 + 2,000 bonus = 12,000)
INSERT INTO "point_purchase_rates" (
  "id", "currency", "amountMinor", "basePoints", "bonusPoints", "points", "label",
  "isActive", "sortOrder", "googlePlayProductId", "googlePlayEligible", "createdAt", "updatedAt"
)
VALUES
  (
    '10000000-0000-4000-a000-000000000099'::uuid,
    'INR', 9900, 1000, 0, 1000, 'Starter Pack', true, 1, 'milox_points_99', true, NOW(), NOW()
  ),
  (
    '10000000-0000-4000-a000-000000000500'::uuid,
    'INR', 50000, 5000, 1000, 6000, 'Popular Pack', true, 2, 'milox_points_500', true, NOW(), NOW()
  ),
  (
    '10000000-0000-4000-a000-000000001000'::uuid,
    'INR', 100000, 10000, 2000, 12000, 'Value Pack', true, 3, 'milox_points_1000', true, NOW(), NOW()
  )
ON CONFLICT ("googlePlayProductId") DO UPDATE SET
  "currency" = EXCLUDED."currency",
  "amountMinor" = EXCLUDED."amountMinor",
  "basePoints" = EXCLUDED."basePoints",
  "bonusPoints" = EXCLUDED."bonusPoints",
  "points" = EXCLUDED."points",
  "label" = EXCLUDED."label",
  "isActive" = EXCLUDED."isActive",
  "sortOrder" = EXCLUDED."sortOrder",
  "googlePlayEligible" = EXCLUDED."googlePlayEligible",
  "updatedAt" = NOW();

-- Update standalone verified badge product to Lifetime (durationDays = 0) at ₹299
UPDATE "verified_badge_products"
SET "currency" = 'INR',
    "priceCents" = 29900,
    "durationDays" = 0,
    "googlePlayProductId" = 'milox_verified_lifetime',
    "googlePlayProductType" = 'NON_CONSUMABLE',
    "updatedAt" = NOW()
WHERE "id" = '00000000-0000-4000-a000-0000000000b1'::uuid;
