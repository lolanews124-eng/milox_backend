-- Add editable New User Welcome Bonus column to app_economy_configs (default 200)
-- without modifying any existing user wallets or historical wallet transactions.
ALTER TABLE "app_economy_configs"
  ADD COLUMN IF NOT EXISTS "welcomeBonusPoints" INTEGER NOT NULL DEFAULT 200;

INSERT INTO "app_economy_configs" ("id", "welcomeBonusPoints", "updatedAt")
VALUES ('default', 200, NOW())
ON CONFLICT ("id") DO UPDATE
  SET "welcomeBonusPoints" = 200,
      "updatedAt" = NOW();
