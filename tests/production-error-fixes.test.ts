import { ConversationKind, ConversationMemberRole, ConversationStatus, InterestStatus, MatchStatus, Prisma, UserStatus, type PrismaClient } from "@prisma/client";
import type { NextFunction, Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";

import { PrismaAuthRepository } from "../src/modules/auth/infrastructure/prisma-auth-repository.js";
import { conversationViewSelect } from "../src/modules/chat/infrastructure/chat-query-policy.js";
import { PrismaChatRepository, tryMapConversation } from "../src/modules/chat/infrastructure/prisma-chat-repository.js";
import { PrismaUserRepository } from "../src/modules/users/infrastructure/prisma-user-repository.js";
import { AppError } from "../src/shared/errors/app-error.js";
import { errorHandler } from "../src/shared/http/error-handler.js";
import { runTransactionWithRetry } from "../src/shared/prisma-serializable-transaction.js";

const userId = "8b4dd0d9-7a0d-4d75-a4ad-cb1ca37924e9";
const peerId = "fca0622f-cba7-4398-bfe7-11842c026990";
const conversationId = "26bfa884-e6e4-47a6-a309-bf1ed3ebec5e";

function prismaKnownError(code: string, message: string) {
  return new Prisma.PrismaClientKnownRequestError(message, {
    code,
    clientVersion: "6.12.0",
  });
}

describe("Production error fixes", () => {
  it("excludes global _count hash aggregations from conversationViewSelect", () => {
    const select = conversationViewSelect(userId) as Record<string, unknown>;
    expect(select._count).toBeUndefined();
  });

  it("skips incomplete conversation projections instead of throwing 500s", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const incompleteRow = {
        id: conversationId,
        kind: ConversationKind.MATCH,
        matchId: "match-1",
        title: null,
        updatedAt: new Date(),
        members: [],
        match: null,
        messages: [],
      };
      expect(tryMapConversation(incompleteRow as never, userId)).toBeNull();

      const completeGroupRow = {
        id: conversationId,
        kind: ConversationKind.GROUP,
        matchId: null,
        title: "Weekend",
        updatedAt: new Date(),
        members: [
          {
            userId,
            role: ConversationMemberRole.ADMIN,
            unreadCount: 1,
            isMuted: false,
            isPinned: false,
            isArchived: false,
            user: { id: userId },
          },
        ],
        match: null,
        messages: [],
      };

      const database = {
        conversation: {
          findMany: vi
            .fn()
            .mockResolvedValue([incompleteRow, completeGroupRow]),
          findFirst: vi.fn().mockResolvedValue(null),
        },
        conversationMember: {
          groupBy: vi.fn().mockResolvedValue([
            { conversationId, _count: { _all: 7 } },
          ]),
        },
      } as unknown as PrismaClient;

      const repo = new PrismaChatRepository(database);
      const list = await repo.listConversations({
        userId,
        limit: 20,
        filter: "groups",
      });
      expect(list).toHaveLength(1);
      expect(list[0]?.memberCount).toBe(7);
      expect(list[0]?.title).toBe("Weekend");
      expect(warnSpy).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("retries P2034 and start-contention P2028, but not mid-tx P2028 expiration", async () => {
    const startContention = prismaKnownError(
      "P2028",
      "Transaction API error: Unable to start a transaction in the given time.",
    );
    const expiredTx = prismaKnownError(
      "P2028",
      "Transaction already closed: A query cannot be executed on an expired transaction.",
    );

    const retryTransaction = vi
      .fn()
      .mockRejectedValueOnce(prismaKnownError("P2034", "write conflict"))
      .mockRejectedValueOnce(startContention)
      .mockResolvedValueOnce("ok");
    const retryDb = {
      $transaction: retryTransaction,
    } as unknown as PrismaClient;

    await expect(
      runTransactionWithRetry(retryDb, () => Promise.resolve("ok"), {
        attempts: 4,
      }),
    ).resolves.toBe("ok");
    expect(retryTransaction).toHaveBeenCalledTimes(3);

    const expiredTransaction = vi.fn().mockRejectedValue(expiredTx);
    const expiredDb = {
      $transaction: expiredTransaction,
    } as unknown as PrismaClient;

    await expect(
      runTransactionWithRetry(expiredDb, () => Promise.resolve("ok"), {
        attempts: 4,
      }),
    ).rejects.toBe(expiredTx);
    expect(expiredTransaction).toHaveBeenCalledTimes(1);
  });

  it("does not log post-headers noise when client disconnects before 4xx headers are sent", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const destroy = vi.fn();
      const status = vi.fn().mockReturnThis();
      const json = vi.fn().mockReturnThis();

      const disconnectedRes = {
        headersSent: false,
        writableEnded: false,
        destroyed: true,
        socket: { destroyed: true },
        destroy,
        status,
        json,
      } as unknown as Response;

      errorHandler(
        new AppError("INVALID_TOKEN", "Invalid refresh token", 401),
        {
          requestId: "req-1",
          method: "POST",
          originalUrl: "/api/v1/auth/refresh",
          destroyed: true,
          aborted: true,
        } as unknown as Request,
        disconnectedRes,
        vi.fn() as NextFunction,
      );

      expect(errorSpy).not.toHaveBeenCalled();
      expect(status).not.toHaveBeenCalled();

      // Open response socket with `request.destroyed === true` (after POST body read)
      // MUST still send the JSON error response rather than hanging up.
      const openPostRes = {
        headersSent: false,
        writableEnded: false,
        destroyed: false,
        socket: { destroyed: false },
        destroy,
        status,
        json,
      } as unknown as Response;

      errorHandler(
        new AppError("INVALID_TOKEN", "Invalid refresh token", 401),
        {
          requestId: "req-1b",
          method: "POST",
          originalUrl: "/api/v1/auth/login",
          destroyed: true,
          aborted: false,
        } as unknown as Request,
        openPostRes,
        vi.fn() as NextFunction,
      );

      expect(status).toHaveBeenCalledWith(401);
      expect(destroy).not.toHaveBeenCalled();

      const afterHeadersRes = {
        headersSent: true,
        writableEnded: false,
        destroyed: false,
        destroy,
      } as unknown as Response;

      errorHandler(
        new Error("Stream boom"),
        {
          requestId: "req-2",
          method: "GET",
          originalUrl: "/api/v1/media/x",
          destroyed: false,
          aborted: false,
        } as unknown as Request,
        afterHeadersRes,
        vi.fn() as NextFunction,
      );

      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("makes softDelete idempotent on duplicate deletion calls and closes only 1:1/owned chats", async () => {
    const now = new Date("2026-12-27T06:00:00.000Z");
    const tx = {
      user: {
        updateMany: vi
          .fn()
          .mockResolvedValueOnce({ count: 1 })
          .mockResolvedValueOnce({ count: 0 }),
      },
      userInterest: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
      refreshSession: { updateMany: vi.fn().mockResolvedValue({ count: 2 }) },
      post: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      comment: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      interest: {
        findMany: vi
          .fn()
          .mockResolvedValue([
            { id: "int-1", senderId: userId, recipientId: peerId },
          ]),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      outboxEvent: {
        createMany: vi.fn().mockResolvedValue({ count: 1 }),
        findFirst: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({ id: "evt-1" }),
      },
      notification: { deleteMany: vi.fn().mockResolvedValue({ count: 3 }) },
      match: {
        findMany: vi
          .fn()
          .mockResolvedValue([
            { id: "match-1", conversation: { id: conversationId } },
          ]),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      conversation: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      conversationMember: { updateMany: vi.fn().mockResolvedValue({ count: 2 }) },
      mediaAsset: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    };

    const database = {
      $transaction: vi.fn(async (cb: (t: typeof tx) => Promise<void>) => cb(tx)),
    } as unknown as PrismaClient;

    const repo = new PrismaUserRepository(database);
    await repo.softDelete(userId, now);
    await repo.softDelete(userId, now);

    expect(tx.user.updateMany).toHaveBeenCalledTimes(2);
    expect(tx.outboxEvent.create).toHaveBeenCalledTimes(1);
    expect(tx.interest.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.match.updateMany).toHaveBeenCalledTimes(1);
    const convUpdateCall = tx.conversation.updateMany.mock.calls[0]?.[0] as {
      where: { status: unknown; OR: Array<{ kind?: unknown }> };
    };
    expect(convUpdateCall.where.status).toEqual({
      not: ConversationStatus.CLOSED,
    });
    expect(convUpdateCall.where.OR[0]?.kind).toEqual({
      in: [
        ConversationKind.MATCH,
        ConversationKind.DIRECT,
        ConversationKind.OFFICIAL,
      ],
    });
    const claimCall = tx.user.updateMany.mock.calls[0]?.[0] as {
      where: { id: string; status: UserStatus };
    };
    expect(claimCall.where).toEqual({
      id: userId,
      status: UserStatus.ACTIVE,
    });
    const interestQuery = tx.interest.findMany.mock.calls[0]?.[0] as {
      where: { status: InterestStatus };
      orderBy: { id: string };
    };
    expect(interestQuery.where.status).toBe(InterestStatus.PENDING);
    expect(interestQuery.orderBy).toEqual({ id: "asc" });
    const matchQuery = tx.match.findMany.mock.calls[0]?.[0] as {
      where: { status: MatchStatus };
      orderBy: { id: string };
    };
    expect(matchQuery.where.status).toBe(MatchStatus.ACTIVE);
    expect(matchQuery.orderBy).toEqual({ id: "asc" });
  });

  it("spares refresh family inside 5s same-IP rotation grace window and revokes outside it", async () => {
    const now = Date.now();
    const txWithinGrace = {
      refreshSession: {
        findUnique: vi.fn().mockResolvedValue({
          id: "sess-1",
          userId,
          familyId: "fam-1",
          expiresAt: new Date(now + 60_000),
          revokedAt: new Date(now - 500),
          replacedById: "sess-2",
          reuseDetectedAt: null,
          ipHash: "ip-hash-1",
          user: { id: userId },
        }),
        updateMany: vi.fn(),
      },
    };
    const dbGrace = {
      $transaction: vi.fn((cb: (t: typeof txWithinGrace) => unknown) =>
        Promise.resolve(cb(txWithinGrace)),
      ),
    } as unknown as PrismaClient;

    const repoGrace = new PrismaAuthRepository(dbGrace);
    const graceResult = await repoGrace.rotateRefreshSession({
      currentTokenHash: "old-hash",
      newSessionId: "sess-3",
      newTokenHash: "new-hash",
      newExpiresAt: new Date(now + 60_000),
      ipHash: "ip-hash-1",
    });
    expect(graceResult).toEqual({ status: "invalid" });
    expect(txWithinGrace.refreshSession.updateMany).not.toHaveBeenCalled();

    const txRealReuse = {
      refreshSession: {
        findUnique: vi.fn().mockResolvedValue({
          id: "sess-1",
          userId,
          familyId: "fam-1",
          expiresAt: new Date(now + 60_000),
          revokedAt: new Date(now - 30_000),
          replacedById: "sess-2",
          reuseDetectedAt: null,
          ipHash: "ip-hash-1",
          user: { id: userId },
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const dbReuse = {
      $transaction: vi.fn((cb: (t: typeof txRealReuse) => unknown) =>
        Promise.resolve(cb(txRealReuse)),
      ),
    } as unknown as PrismaClient;

    const repoReuse = new PrismaAuthRepository(dbReuse);
    const reuseResult = await repoReuse.rotateRefreshSession({
      currentTokenHash: "old-hash",
      newSessionId: "sess-3",
      newTokenHash: "new-hash",
      newExpiresAt: new Date(now + 60_000),
      ipHash: "ip-hash-2",
    });
    expect(reuseResult).toEqual({ status: "reused" });
    const revokeCall = txRealReuse.refreshSession.updateMany.mock
      .calls[0]?.[0] as {
      where: { familyId: string; revokedAt: null };
    };
    expect(revokeCall.where).toEqual({ familyId: "fam-1", revokedAt: null });
  });
});
