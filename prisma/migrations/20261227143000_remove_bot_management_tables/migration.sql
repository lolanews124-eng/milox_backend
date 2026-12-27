-- Drop bot-management tables and enums (user accounts and organic data are preserved).
DROP TABLE IF EXISTS "bot_activity_jobs";
DROP TABLE IF EXISTS "bot_accounts";
DROP TABLE IF EXISTS "bot_candidate_batches";
DROP TABLE IF EXISTS "bot_settings";

DROP TYPE IF EXISTS "BotActivityType";
DROP TYPE IF EXISTS "BotActivityJobStatus";
DROP TYPE IF EXISTS "BotCandidateBatchStatus";
DROP TYPE IF EXISTS "BotAccountStatus";
