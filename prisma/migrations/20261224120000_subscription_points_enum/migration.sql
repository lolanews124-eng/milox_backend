-- Add SUBSCRIPTION_POINTS wallet transaction type in its own migration so PostgreSQL enum value is committed before use.
ALTER TYPE "WalletTransactionType" ADD VALUE IF NOT EXISTS 'SUBSCRIPTION_POINTS';
