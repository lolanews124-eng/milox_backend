-- Add STRIKE_SEND wallet transaction type in its own migration so PostgreSQL enum value is committed before use.
ALTER TYPE "WalletTransactionType" ADD VALUE IF NOT EXISTS 'STRIKE_SEND';
