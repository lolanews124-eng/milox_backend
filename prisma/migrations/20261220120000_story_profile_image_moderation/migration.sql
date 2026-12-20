-- AlterTable media_assets
ALTER TABLE "media_assets" ADD COLUMN IF NOT EXISTS "moderationState" "UgcModerationState" NOT NULL DEFAULT 'APPROVED';
ALTER TABLE "media_assets" ADD COLUMN IF NOT EXISTS "moderationReason" VARCHAR(500);
ALTER TABLE "media_assets" ADD COLUMN IF NOT EXISTS "moderatedAt" TIMESTAMP(3);

-- AlterTable stories
ALTER TABLE "stories" ADD COLUMN IF NOT EXISTS "isHidden" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "stories" ADD COLUMN IF NOT EXISTS "moderationState" "UgcModerationState" NOT NULL DEFAULT 'APPROVED';
ALTER TABLE "stories" ADD COLUMN IF NOT EXISTS "moderationReason" VARCHAR(500);
ALTER TABLE "stories" ADD COLUMN IF NOT EXISTS "moderatedAt" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "media_assets_moderationState_createdAt_idx" ON "media_assets"("moderationState", "createdAt");
CREATE INDEX IF NOT EXISTS "stories_moderationState_expiresAt_deletedAt_idx" ON "stories"("moderationState", "expiresAt", "deletedAt");
