-- Step 1/2: add GOOGLE_PLAY enum values and Google Play lifecycle enums.
-- PostgreSQL cannot reference newly added enum values in the same transaction.

ALTER TYPE "PaymentGateway" ADD VALUE IF NOT EXISTS 'GOOGLE_PLAY';
ALTER TYPE "VerifiedBadgePaymentMethod" ADD VALUE IF NOT EXISTS 'GOOGLE_PLAY';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'GooglePlayProductType') THEN
    CREATE TYPE "GooglePlayProductType" AS ENUM (
      'CONSUMABLE',
      'NON_CONSUMABLE',
      'SUBSCRIPTION_PREPAID',
      'SUBSCRIPTION_AUTO_RENEWING'
    );
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'GooglePlayPurchaseStatus') THEN
    CREATE TYPE "GooglePlayPurchaseStatus" AS ENUM (
      'PENDING',
      'PURCHASED',
      'CANCELED',
      'EXPIRED',
      'VOIDED',
      'REVOKED'
    );
  END IF;
END $$;
