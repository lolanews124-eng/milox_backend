-- Non-destructive Spark redemption ledger and social_strikes linkage.
-- Existing social_strikes rows keep redemptionId = NULL (all unredeemed) and
-- existing wallet balances / wallet_transactions remain completely untouched.

CREATE TABLE IF NOT EXISTS "strike_redemptions" (
  "id" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "sparkCount" INTEGER NOT NULL,
  "grossPoints" INTEGER NOT NULL,
  "creditedPoints" INTEGER NOT NULL,
  "kindBreakdown" JSONB NOT NULL,
  "idempotencyKey" VARCHAR(64) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "strike_redemptions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "strike_redemptions_userId_idempotencyKey_key"
  ON "strike_redemptions"("userId", "idempotencyKey");

CREATE INDEX IF NOT EXISTS "strike_redemptions_userId_createdAt_idx"
  ON "strike_redemptions"("userId", "createdAt" DESC);

ALTER TABLE "strike_redemptions"
  ADD CONSTRAINT "strike_redemptions_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "social_strikes"
  ADD COLUMN IF NOT EXISTS "redemptionId" UUID;

CREATE INDEX IF NOT EXISTS "social_strikes_recipientId_redemptionId_kind_createdAt_idx"
  ON "social_strikes"("recipientId", "redemptionId", "kind", "createdAt");

CREATE INDEX IF NOT EXISTS "social_strikes_redemptionId_idx"
  ON "social_strikes"("redemptionId");

-- Partial index for fast unredeemed eligibility queries per recipient and kind.
CREATE INDEX IF NOT EXISTS "social_strikes_unredeemed_recipient_kind_idx"
  ON "social_strikes"("recipientId", "kind", "createdAt")
  WHERE "redemptionId" IS NULL;

ALTER TABLE "social_strikes"
  ADD CONSTRAINT "social_strikes_redemptionId_fkey"
  FOREIGN KEY ("redemptionId") REFERENCES "strike_redemptions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Preserve historical Spark audit rows if a post is hard-deleted (postId is already nullable).
ALTER TABLE "social_strikes"
  DROP CONSTRAINT IF EXISTS "social_strikes_postId_fkey";

ALTER TABLE "social_strikes"
  ADD CONSTRAINT "social_strikes_postId_fkey"
  FOREIGN KEY ("postId") REFERENCES "posts"("id") ON DELETE SET NULL ON UPDATE CASCADE;
