-- Non-destructive addition of Milox Growth Pack (₹250 -> 2,500 base + 500 bonus = 3,000 total points)
-- Preserves all existing packages, subscriptions, and user wallet balances.
INSERT INTO "point_purchase_rates" (
  "id", "currency", "amountMinor", "basePoints", "bonusPoints", "points", "label",
  "isActive", "sortOrder", "googlePlayProductId", "googlePlayEligible", "createdAt", "updatedAt"
)
VALUES (
  '10000000-0000-4000-a000-000000000250'::uuid,
  'INR', 25000, 2500, 500, 3000, 'Milox Growth Pack', true, 1, 'milox_points_250', true, NOW(), NOW()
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
