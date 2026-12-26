-- Paid social strikes (separate from moderation strikes).
CREATE TYPE "SocialStrikeKind" AS ENUM ('FIRE', 'LOVE', 'LIGHTNING', 'DIAMOND', 'ROYAL');

ALTER TABLE "users"
  ADD COLUMN "strikeCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "strikePeopleCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "fireStrikeCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "loveStrikeCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "lightningStrikeCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "diamondStrikeCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "royalStrikeCount" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "posts"
  ADD COLUMN "strikeCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "strikePeopleCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "fireStrikeCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "loveStrikeCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "lightningStrikeCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "diamondStrikeCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "royalStrikeCount" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "social_strikes" (
  "id" UUID NOT NULL,
  "senderId" UUID NOT NULL,
  "recipientId" UUID NOT NULL,
  "postId" UUID,
  "kind" "SocialStrikeKind" NOT NULL,
  "pointsCharged" INTEGER NOT NULL,
  "idempotencyKey" VARCHAR(64) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "social_strikes_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "social_strikes_senderId_idempotencyKey_key" ON "social_strikes"("senderId", "idempotencyKey");
CREATE INDEX "social_strikes_recipientId_createdAt_idx" ON "social_strikes"("recipientId", "createdAt");
CREATE INDEX "social_strikes_postId_createdAt_idx" ON "social_strikes"("postId", "createdAt");
CREATE INDEX "social_strikes_senderId_createdAt_idx" ON "social_strikes"("senderId", "createdAt");
CREATE INDEX "social_strikes_postId_senderId_idx" ON "social_strikes"("postId", "senderId");
CREATE INDEX "social_strikes_recipientId_senderId_idx" ON "social_strikes"("recipientId", "senderId");

ALTER TABLE "social_strikes"
  ADD CONSTRAINT "social_strikes_senderId_fkey" FOREIGN KEY ("senderId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "social_strikes_recipientId_fkey" FOREIGN KEY ("recipientId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "social_strikes_postId_fkey" FOREIGN KEY ("postId") REFERENCES "posts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "social_strike_post_senders" (
  "postId" UUID NOT NULL,
  "senderId" UUID NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "social_strike_post_senders_pkey" PRIMARY KEY ("postId", "senderId")
);

ALTER TABLE "social_strike_post_senders"
  ADD CONSTRAINT "social_strike_post_senders_postId_fkey" FOREIGN KEY ("postId") REFERENCES "posts"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "social_strike_post_senders_senderId_fkey" FOREIGN KEY ("senderId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "social_strike_recipient_senders" (
  "recipientId" UUID NOT NULL,
  "senderId" UUID NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "social_strike_recipient_senders_pkey" PRIMARY KEY ("recipientId", "senderId")
);

ALTER TABLE "social_strike_recipient_senders"
  ADD CONSTRAINT "social_strike_recipient_senders_recipientId_fkey" FOREIGN KEY ("recipientId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "social_strike_recipient_senders_senderId_fkey" FOREIGN KEY ("senderId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
