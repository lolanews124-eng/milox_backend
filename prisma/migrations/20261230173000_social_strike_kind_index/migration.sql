-- Speed up per-Spark-type sender queries and pagination by recipientId and kind.
CREATE INDEX IF NOT EXISTS "social_strikes_recipientId_kind_createdAt_idx"
  ON "social_strikes" ("recipientId", "kind", "createdAt");

CREATE INDEX IF NOT EXISTS "social_strikes_recipientId_kind_senderId_idx"
  ON "social_strikes" ("recipientId", "kind", "senderId");
