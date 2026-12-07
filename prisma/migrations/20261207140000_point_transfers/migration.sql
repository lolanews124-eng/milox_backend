-- Peer Milox Points transfer + request (match-only)

ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'POINTS_RECEIVED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'POINTS_REQUESTED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'POINTS_REQUEST_ACCEPTED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'POINTS_REQUEST_DECLINED';

ALTER TYPE "WalletTransactionType" ADD VALUE IF NOT EXISTS 'POINTS_TRANSFER_OUT';
ALTER TYPE "WalletTransactionType" ADD VALUE IF NOT EXISTS 'POINTS_TRANSFER_IN';

CREATE TYPE "PointTransferRequestStatus" AS ENUM ('PENDING', 'ACCEPTED', 'DECLINED', 'CANCELLED');

CREATE TABLE "point_transfer_requests" (
    "id" UUID NOT NULL,
    "requesterId" UUID NOT NULL,
    "payerId" UUID NOT NULL,
    "amount" INTEGER NOT NULL,
    "note" VARCHAR(140),
    "status" "PointTransferRequestStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "respondedAt" TIMESTAMP(3),

    CONSTRAINT "point_transfer_requests_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "point_transfers" (
    "id" UUID NOT NULL,
    "fromUserId" UUID NOT NULL,
    "toUserId" UUID NOT NULL,
    "amount" INTEGER NOT NULL,
    "note" VARCHAR(140),
    "requestId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "point_transfers_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "point_transfers_requestId_key" ON "point_transfers"("requestId");
CREATE INDEX "point_transfers_fromUserId_toUserId_createdAt_idx" ON "point_transfers"("fromUserId", "toUserId", "createdAt");
CREATE INDEX "point_transfers_toUserId_createdAt_idx" ON "point_transfers"("toUserId", "createdAt");
CREATE INDEX "point_transfer_requests_payerId_status_createdAt_idx" ON "point_transfer_requests"("payerId", "status", "createdAt");
CREATE INDEX "point_transfer_requests_requesterId_status_createdAt_idx" ON "point_transfer_requests"("requesterId", "status", "createdAt");
CREATE INDEX "point_transfer_requests_requesterId_payerId_createdAt_idx" ON "point_transfer_requests"("requesterId", "payerId", "createdAt");

ALTER TABLE "point_transfer_requests" ADD CONSTRAINT "point_transfer_requests_requesterId_fkey" FOREIGN KEY ("requesterId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "point_transfer_requests" ADD CONSTRAINT "point_transfer_requests_payerId_fkey" FOREIGN KEY ("payerId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "point_transfers" ADD CONSTRAINT "point_transfers_fromUserId_fkey" FOREIGN KEY ("fromUserId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "point_transfers" ADD CONSTRAINT "point_transfers_toUserId_fkey" FOREIGN KEY ("toUserId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "point_transfers" ADD CONSTRAINT "point_transfers_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "point_transfer_requests"("id") ON DELETE SET NULL ON UPDATE CASCADE;
