import {
  MatchStatus,
  PointTransferRequestStatus,
  Prisma,
  WalletTransactionType,
  type PrismaClient,
} from "@prisma/client";
import { randomUUID } from "node:crypto";

import type { AppConfig } from "../../../config/env.js";
import { AppError } from "../../../shared/errors/app-error.js";
import { InsufficientWalletBalanceError } from "./ports/rewards-repository.js";
import {
  creditWallet,
  debitWallet,
} from "../infrastructure/prisma-rewards-repository.js";

export const MAX_POINTS_PER_TRANSFER = 100;
export const MAX_TRANSFERS_PER_DAY_SAME_USER = 5;
export const MAX_REQUESTS_PER_DAY_SAME_USER = 5;

const userSelect = {
  id: true,
  username: true,
  displayName: true,
  isVerifiedBadge: true,
  profilePhotoMediaId: true,
} satisfies Prisma.UserSelect;

type Db = PrismaClient | Prisma.TransactionClient;

export async function transferPoints(
  database: PrismaClient,
  config: AppConfig,
  input: {
    fromUserId: string;
    toUserId: string;
    amount: number;
    note?: string | null;
    idempotencyKey: string;
  },
) {
  const amount = Math.trunc(input.amount);
  assertAmount(amount);
  if (input.fromUserId === input.toUserId) {
    throw new AppError(
      "POINTS_TRANSFER_SELF",
      "You cannot send Milox Points to yourself",
      400,
    );
  }

  const note = normalizeNote(input.note);

  try {
    return await database.$transaction(async (tx) => {
      await assertActiveMatch(tx, input.fromUserId, input.toUserId);
      await assertTransferQuota(tx, input.fromUserId, input.toUserId);

      const transfer = await tx.pointTransfer.create({
        data: {
          fromUserId: input.fromUserId,
          toUserId: input.toUserId,
          amount,
          note,
        },
      });

      const fromLabel = await usernameOf(tx, input.toUserId);
      const toLabel = await usernameOf(tx, input.fromUserId);

      await debitWallet(tx, {
        userId: input.fromUserId,
        amount,
        type: WalletTransactionType.POINTS_TRANSFER_OUT,
        idempotencyKey: `points-transfer-out:${input.idempotencyKey}`,
        referenceType: "point_transfer",
        referenceId: transfer.id,
        description: `Sent to @${fromLabel}`,
      });
      await creditWallet(tx, {
        userId: input.toUserId,
        amount,
        type: WalletTransactionType.POINTS_TRANSFER_IN,
        idempotencyKey: `points-transfer-in:${input.idempotencyKey}`,
        referenceType: "point_transfer",
        referenceId: transfer.id,
        description: `Received from @${toLabel}`,
      });

      await tx.outboxEvent.create({
        data: {
          eventType: "points.received",
          aggregateType: "point_transfer",
          aggregateId: transfer.id,
          payload: {
            transferId: transfer.id,
            actorId: input.fromUserId,
            recipientId: input.toUserId,
            amount,
          },
        },
      });

      const [fromWallet, toUser] = await Promise.all([
        tx.wallet.findUnique({
          where: { userId: input.fromUserId },
          select: { balance: true },
        }),
        tx.user.findUnique({
          where: { id: input.toUserId },
          select: userSelect,
        }),
      ]);

      return {
        transfer: presentTransfer(transfer),
        balance: fromWallet?.balance ?? 0,
        peer: presentPeer(toUser, config),
      };
    });
  } catch (error) {
    if (error instanceof InsufficientWalletBalanceError) {
      throw new AppError(
        "INSUFFICIENT_POINTS",
        "Not enough Milox Points to send",
        402,
      );
    }
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      // Idempotent replay — find existing transfer by out ledger key
      const existing = await database.walletTransaction.findUnique({
        where: {
          idempotencyKey: `points-transfer-out:${input.idempotencyKey}`,
        },
        select: { referenceId: true, balanceAfter: true },
      });
      if (existing?.referenceId) {
        const transfer = await database.pointTransfer.findUnique({
          where: { id: existing.referenceId },
        });
        if (transfer) {
          const peer = await database.user.findUnique({
            where: { id: transfer.toUserId },
            select: userSelect,
          });
          return {
            transfer: presentTransfer(transfer),
            balance: existing.balanceAfter,
            peer: presentPeer(peer, config),
            replayed: true as const,
          };
        }
      }
    }
    throw error;
  }
}

export async function createPointRequest(
  database: PrismaClient,
  config: AppConfig,
  input: {
    requesterId: string;
    payerId: string;
    amount: number;
    note?: string | null;
  },
) {
  const amount = Math.trunc(input.amount);
  assertAmount(amount);
  if (input.requesterId === input.payerId) {
    throw new AppError(
      "POINTS_REQUEST_SELF",
      "You cannot request Milox Points from yourself",
      400,
    );
  }

  const note = normalizeNote(input.note);

  return database.$transaction(async (tx) => {
    await assertActiveMatch(tx, input.requesterId, input.payerId);
    await assertRequestQuota(tx, input.requesterId, input.payerId);

    const pending = await tx.pointTransferRequest.findFirst({
      where: {
        requesterId: input.requesterId,
        payerId: input.payerId,
        status: PointTransferRequestStatus.PENDING,
      },
      select: { id: true },
    });
    if (pending) {
      throw new AppError(
        "POINTS_REQUEST_PENDING",
        "You already have a pending request with this match",
        409,
      );
    }

    const created = await tx.pointTransferRequest.create({
      data: {
        requesterId: input.requesterId,
        payerId: input.payerId,
        amount,
        note,
      },
      include: {
        requester: { select: userSelect },
        payer: { select: userSelect },
      },
    });

    await tx.outboxEvent.create({
      data: {
        eventType: "points.requested",
        aggregateType: "point_transfer_request",
        aggregateId: created.id,
        payload: {
          requestId: created.id,
          actorId: input.requesterId,
          recipientId: input.payerId,
          amount,
        },
      },
    });

    return presentRequest(created, config);
  });
}

export async function acceptPointRequest(
  database: PrismaClient,
  config: AppConfig,
  input: {
    requestId: string;
    payerId: string;
    idempotencyKey: string;
  },
) {
  try {
    return await database.$transaction(async (tx) => {
      const request = await tx.pointTransferRequest.findUnique({
        where: { id: input.requestId },
      });
      if (!request || request.payerId !== input.payerId) {
        throw new AppError(
          "POINTS_REQUEST_NOT_FOUND",
          "Points request not found",
          404,
        );
      }
      if (request.status !== PointTransferRequestStatus.PENDING) {
        throw new AppError(
          "POINTS_REQUEST_NOT_PENDING",
          "This points request is no longer pending",
          409,
        );
      }

      await assertActiveMatch(tx, request.payerId, request.requesterId);
      await assertTransferQuota(tx, request.payerId, request.requesterId);

      const updated = await tx.pointTransferRequest.update({
        where: { id: request.id },
        data: {
          status: PointTransferRequestStatus.ACCEPTED,
          respondedAt: new Date(),
        },
      });

      const transfer = await tx.pointTransfer.create({
        data: {
          fromUserId: request.payerId,
          toUserId: request.requesterId,
          amount: request.amount,
          note: request.note,
          requestId: request.id,
        },
      });

      const requesterName = await usernameOf(tx, request.requesterId);
      const payerName = await usernameOf(tx, request.payerId);

      await debitWallet(tx, {
        userId: request.payerId,
        amount: request.amount,
        type: WalletTransactionType.POINTS_TRANSFER_OUT,
        idempotencyKey: `points-request-out:${input.idempotencyKey}`,
        referenceType: "point_transfer",
        referenceId: transfer.id,
        description: `Sent to @${requesterName}`,
      });
      await creditWallet(tx, {
        userId: request.requesterId,
        amount: request.amount,
        type: WalletTransactionType.POINTS_TRANSFER_IN,
        idempotencyKey: `points-request-in:${input.idempotencyKey}`,
        referenceType: "point_transfer",
        referenceId: transfer.id,
        description: `Received from @${payerName}`,
      });

      await tx.outboxEvent.create({
        data: {
          eventType: "points.request_accepted",
          aggregateType: "point_transfer_request",
          aggregateId: request.id,
          payload: {
            requestId: request.id,
            transferId: transfer.id,
            actorId: request.payerId,
            recipientId: request.requesterId,
            amount: request.amount,
          },
        },
      });

      const [wallet, requester, payer] = await Promise.all([
        tx.wallet.findUnique({
          where: { userId: request.payerId },
          select: { balance: true },
        }),
        tx.user.findUnique({
          where: { id: request.requesterId },
          select: userSelect,
        }),
        tx.user.findUnique({
          where: { id: request.payerId },
          select: userSelect,
        }),
      ]);

      return {
        request: presentRequest(
          {
            ...updated,
            requester: requester!,
            payer: payer!,
          },
          config,
        ),
        transfer: presentTransfer(transfer),
        balance: wallet?.balance ?? 0,
      };
    });
  } catch (error) {
    if (error instanceof InsufficientWalletBalanceError) {
      throw new AppError(
        "INSUFFICIENT_POINTS",
        "Not enough Milox Points to fulfill this request",
        402,
      );
    }
    throw error;
  }
}

export async function declinePointRequest(
  database: PrismaClient,
  config: AppConfig,
  input: { requestId: string; payerId: string },
) {
  return database.$transaction(async (tx) => {
    const request = await tx.pointTransferRequest.findUnique({
      where: { id: input.requestId },
      include: {
        requester: { select: userSelect },
        payer: { select: userSelect },
      },
    });
    if (!request || request.payerId !== input.payerId) {
      throw new AppError(
        "POINTS_REQUEST_NOT_FOUND",
        "Points request not found",
        404,
      );
    }
    if (request.status !== PointTransferRequestStatus.PENDING) {
      throw new AppError(
        "POINTS_REQUEST_NOT_PENDING",
        "This points request is no longer pending",
        409,
      );
    }

    const updated = await tx.pointTransferRequest.update({
      where: { id: request.id },
      data: {
        status: PointTransferRequestStatus.DECLINED,
        respondedAt: new Date(),
      },
      include: {
        requester: { select: userSelect },
        payer: { select: userSelect },
      },
    });

    await tx.outboxEvent.create({
      data: {
        eventType: "points.request_declined",
        aggregateType: "point_transfer_request",
        aggregateId: request.id,
        payload: {
          requestId: request.id,
          actorId: request.payerId,
          recipientId: request.requesterId,
          amount: request.amount,
        },
      },
    });

    return presentRequest(updated, config);
  });
}

export async function cancelPointRequest(
  database: PrismaClient,
  config: AppConfig,
  input: { requestId: string; requesterId: string },
) {
  const request = await database.pointTransferRequest.findUnique({
    where: { id: input.requestId },
    include: {
      requester: { select: userSelect },
      payer: { select: userSelect },
    },
  });
  if (!request || request.requesterId !== input.requesterId) {
    throw new AppError(
      "POINTS_REQUEST_NOT_FOUND",
      "Points request not found",
      404,
    );
  }
  if (request.status !== PointTransferRequestStatus.PENDING) {
    throw new AppError(
      "POINTS_REQUEST_NOT_PENDING",
      "This points request is no longer pending",
      409,
    );
  }

  const updated = await database.pointTransferRequest.update({
    where: { id: request.id },
    data: {
      status: PointTransferRequestStatus.CANCELLED,
      respondedAt: new Date(),
    },
    include: {
      requester: { select: userSelect },
      payer: { select: userSelect },
    },
  });

  return presentRequest(updated, config);
}

export async function listPointRequests(
  database: PrismaClient,
  config: AppConfig,
  input: {
    userId: string;
    direction: "incoming" | "outgoing";
    status?: PointTransferRequestStatus;
    limit: number;
  },
) {
  const where: Prisma.PointTransferRequestWhereInput =
    input.direction === "incoming"
      ? { payerId: input.userId }
      : { requesterId: input.userId };
  if (input.status) {
    where.status = input.status;
  }

  const rows = await database.pointTransferRequest.findMany({
    where,
    orderBy: { createdAt: "desc" },
    take: input.limit,
    include: {
      requester: { select: userSelect },
      payer: { select: userSelect },
    },
  });

  return rows.map((row) => presentRequest(row, config));
}

export async function getTransferQuota(
  database: PrismaClient,
  input: { fromUserId: string; toUserId: string },
) {
  const dayStart = startOfUtcDay();
  const [transfersUsed, requestsUsed, matched] = await Promise.all([
    database.pointTransfer.count({
      where: {
        fromUserId: input.fromUserId,
        toUserId: input.toUserId,
        createdAt: { gte: dayStart },
      },
    }),
    database.pointTransferRequest.count({
      where: {
        requesterId: input.fromUserId,
        payerId: input.toUserId,
        createdAt: { gte: dayStart },
      },
    }),
    hasActiveMatch(database, input.fromUserId, input.toUserId),
  ]);

  return {
    matched,
    maxPerTransfer: MAX_POINTS_PER_TRANSFER,
    maxTransfersPerDay: MAX_TRANSFERS_PER_DAY_SAME_USER,
    maxRequestsPerDay: MAX_REQUESTS_PER_DAY_SAME_USER,
    transfersUsedToday: transfersUsed,
    transfersRemainingToday: Math.max(
      0,
      MAX_TRANSFERS_PER_DAY_SAME_USER - transfersUsed,
    ),
    requestsUsedToday: requestsUsed,
    requestsRemainingToday: Math.max(
      0,
      MAX_REQUESTS_PER_DAY_SAME_USER - requestsUsed,
    ),
  };
}

function assertAmount(amount: number): void {
  if (!Number.isFinite(amount) || amount < 1) {
    throw new AppError(
      "VALIDATION_ERROR",
      "Amount must be at least 1 Milox Point",
      400,
    );
  }
  if (amount > MAX_POINTS_PER_TRANSFER) {
    throw new AppError(
      "POINTS_TRANSFER_LIMIT",
      `You can send at most ${MAX_POINTS_PER_TRANSFER} Milox Points at a time`,
      400,
    );
  }
}

async function assertActiveMatch(
  database: Db,
  userA: string,
  userB: string,
): Promise<void> {
  const matched = await hasActiveMatch(database, userA, userB);
  if (!matched) {
    throw new AppError(
      "POINTS_MATCH_REQUIRED",
      "You can only send or request Milox Points with a mutual match",
      403,
    );
  }
}

async function hasActiveMatch(
  database: Db,
  userA: string,
  userB: string,
): Promise<boolean> {
  const match = await database.match.findFirst({
    where: {
      status: MatchStatus.ACTIVE,
      OR: [
        { userAId: userA, userBId: userB },
        { userAId: userB, userBId: userA },
      ],
    },
    select: { id: true },
  });
  return Boolean(match);
}

async function assertTransferQuota(
  database: Db,
  fromUserId: string,
  toUserId: string,
): Promise<void> {
  const used = await database.pointTransfer.count({
    where: {
      fromUserId,
      toUserId,
      createdAt: { gte: startOfUtcDay() },
    },
  });
  if (used >= MAX_TRANSFERS_PER_DAY_SAME_USER) {
    throw new AppError(
      "POINTS_TRANSFER_DAILY_LIMIT",
      `You can send Milox Points to this match at most ${MAX_TRANSFERS_PER_DAY_SAME_USER} times per day`,
      429,
    );
  }
}

async function assertRequestQuota(
  database: Db,
  requesterId: string,
  payerId: string,
): Promise<void> {
  const used = await database.pointTransferRequest.count({
    where: {
      requesterId,
      payerId,
      createdAt: { gte: startOfUtcDay() },
    },
  });
  if (used >= MAX_REQUESTS_PER_DAY_SAME_USER) {
    throw new AppError(
      "POINTS_REQUEST_DAILY_LIMIT",
      `You can request Milox Points from this match at most ${MAX_REQUESTS_PER_DAY_SAME_USER} times per day`,
      429,
    );
  }
}

async function usernameOf(database: Db, userId: string): Promise<string> {
  const user = await database.user.findUnique({
    where: { id: userId },
    select: { username: true },
  });
  return user?.username ?? "user";
}

function normalizeNote(note?: string | null): string | null {
  if (note == null) return null;
  const trimmed = note.trim().slice(0, 140);
  return trimmed.length > 0 ? trimmed : null;
}

function startOfUtcDay(): Date {
  const now = new Date();
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  );
}

function presentTransfer(row: {
  id: string;
  fromUserId: string;
  toUserId: string;
  amount: number;
  note: string | null;
  requestId: string | null;
  createdAt: Date;
}) {
  return {
    id: row.id,
    fromUserId: row.fromUserId,
    toUserId: row.toUserId,
    amount: row.amount,
    note: row.note,
    requestId: row.requestId,
    createdAt: row.createdAt.toISOString(),
  };
}

function presentRequest(
  row: {
    id: string;
    requesterId: string;
    payerId: string;
    amount: number;
    note: string | null;
    status: PointTransferRequestStatus;
    createdAt: Date;
    updatedAt: Date;
    respondedAt: Date | null;
    requester: Prisma.UserGetPayload<{ select: typeof userSelect }>;
    payer: Prisma.UserGetPayload<{ select: typeof userSelect }>;
  },
  config: AppConfig,
) {
  return {
    id: row.id,
    amount: row.amount,
    note: row.note,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    respondedAt: row.respondedAt?.toISOString() ?? null,
    requester: presentPeer(row.requester, config),
    payer: presentPeer(row.payer, config),
  };
}

function presentPeer(
  user:
    | Prisma.UserGetPayload<{ select: typeof userSelect }>
    | null
    | undefined,
  config: AppConfig,
) {
  if (!user) {
    return {
      id: "",
      username: "user",
      displayName: null as string | null,
      isVerifiedBadge: false,
      profilePhotoUrl: null as string | null,
    };
  }
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    isVerifiedBadge: user.isVerifiedBadge,
    profilePhotoUrl: mediaUrl(user.profilePhotoMediaId, config),
  };
}

function mediaUrl(
  mediaId: string | null | undefined,
  config: AppConfig,
): string | null {
  if (!mediaId) return null;
  return `${config.API_PUBLIC_URL.replace(/\/$/, "")}/api/v1/media/${mediaId}`;
}

export function newIdempotencyKey(): string {
  return randomUUID();
}
