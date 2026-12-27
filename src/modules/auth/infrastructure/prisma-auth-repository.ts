import {
  EmailJobType,
  type Prisma,
  type PrismaClient,
} from "@prisma/client";

import type { SignupOfficialChatWriter } from "../../official-chat/infrastructure/prisma-official-chat-repository.js";
import type {
  AuthRepository,
  AuthUser,
  CreateAccountData,
  CreateRefreshSessionData,
  RotateRefreshSessionData,
  RotateRefreshSessionResult,
} from "../application/ports/auth-repository.js";
import { DuplicateAccountError } from "../application/ports/auth-repository.js";
import { uniqueConstraintFields } from "../../../shared/prisma-unique-constraint.js";
import type { SignupRewardsWriter } from "../../rewards/application/ports/rewards-repository.js";
import { runTransactionWithRetry } from "../../../shared/prisma-serializable-transaction.js";

const authUserSelect = {
  id: true,
  username: true,
  displayName: true,
  email: true,
  passwordHash: true,
  ageRange: true,
  country: true,
  gender: true,
  role: true,
  status: true,
  isVerifiedBadge: true,
  isSystemAccount: true,
  emailVerifiedAt: true,
  createdAt: true,
} satisfies Prisma.UserSelect;

export class PrismaAuthRepository implements AuthRepository {
  constructor(
    private readonly database: PrismaClient,
    private readonly signupRewards?: SignupRewardsWriter,
    private readonly signupOfficialChat?: SignupOfficialChatWriter,
  ) {}

  findUserByEmail(email: string): Promise<AuthUser | null> {
    return this.database.user.findUnique({
      where: { email },
      select: authUserSelect,
    });
  }

  findUserById(userId: string): Promise<AuthUser | null> {
    return this.database.user.findUnique({
      where: { id: userId },
      select: authUserSelect,
    });
  }

  async createAccount(data: CreateAccountData): Promise<AuthUser> {
    try {
      return await this.database.$transaction(async (transaction) => {
        const user = await transaction.user.create({
          data: {
            username: data.username,
            usernameNormalized: data.usernameNormalized,
            usernameChangedAt: new Date(),
            email: data.email,
            passwordHash: data.passwordHash,
            displayName: data.displayName,
            ageRange: data.ageRange,
            country: data.country,
            gender: data.gender,
            ...(data.autoVerifyEmail
              ? { emailVerifiedAt: new Date() }
              : {}),
          },
          select: authUserSelect,
        });

        if (!data.autoVerifyEmail) {
          await transaction.emailVerificationToken.create({
            data: {
              userId: user.id,
              tokenHash: data.verificationTokenHash,
              expiresAt: data.verificationExpiresAt,
            },
          });
          await transaction.emailJob.create({
            data: {
              type: EmailJobType.EMAIL_VERIFICATION,
              toEmail: user.email,
              payload: {
                userId: user.id,
                token: data.verificationToken,
              },
            },
          });
        }

        if (this.signupRewards) {
          await this.signupRewards.bootstrapInTransaction(transaction, {
            userId: user.id,
            username: user.username,
          });
        }

        if (this.signupOfficialChat) {
          try {
            await this.signupOfficialChat.bootstrapWelcomeInTransaction(
              transaction,
              {
                userId: user.id,
                displayName: data.displayName,
              },
            );
          } catch (error: unknown) {
            // Signup must succeed even when official chat schema or welcome setup fails.
            console.error("Signup official chat bootstrap failed", {
              userId: user.id,
              error,
            });
          }
        }

        return user;
      });
    } catch (error: unknown) {
      const fields = uniqueConstraintFields(error);
      if (fields) {
        const emailTaken = fields.some((field) =>
          field.toLowerCase().includes("email"),
        );
        throw new DuplicateAccountError(emailTaken ? "email" : "username");
      }
      throw error;
    }
  }

  async createRefreshSession(data: CreateRefreshSessionData): Promise<void> {
    await this.database.refreshSession.create({ data });
  }

  rotateRefreshSession(
    data: RotateRefreshSessionData,
  ): Promise<RotateRefreshSessionResult> {
    // Read Committed plus a conditional claim. Serializable made every
    // concurrent refresh (app reopen, two devices) abort with P2034.
    return runTransactionWithRetry(
      this.database,
      async (transaction): Promise<RotateRefreshSessionResult> => {
        const current = await transaction.refreshSession.findUnique({
          where: { tokenHash: data.currentTokenHash },
          include: { user: { select: authUserSelect } },
        });

        if (!current || current.expiresAt <= new Date()) {
          return { status: "invalid" };
        }

        const now = new Date();
        if (current.revokedAt) {
          // Concurrent refresh requests from the same client/IP (e.g. multiple
          // 401 retries before client single-flight coalescing is rolled out)
          // hit a token rotated moments earlier. Always reject the old token
          // (401), while sparing the newly minted session family inside a short
          // same-IP grace window.
          const withinConcurrentGrace =
            current.replacedById !== null &&
            current.reuseDetectedAt === null &&
            now.getTime() - current.revokedAt.getTime() <= 5_000 &&
            (!current.ipHash || !data.ipHash || current.ipHash === data.ipHash);

          if (withinConcurrentGrace) {
            return { status: "invalid" };
          }

          await transaction.refreshSession.updateMany({
            where: { familyId: current.familyId, revokedAt: null },
            data: { revokedAt: now, reuseDetectedAt: now },
          });
          return { status: "reused" };
        }

        const claimed = await transaction.refreshSession.updateMany({
          where: {
            id: current.id,
            revokedAt: null,
            expiresAt: { gt: now },
          },
          data: { revokedAt: now },
        });

        // Another request already rotated this token. Do not kill that
        // new session; only a later reuse of the old token does that.
        if (claimed.count !== 1) {
          return { status: "invalid" };
        }

        await transaction.refreshSession.create({
          data: {
            id: data.newSessionId,
            userId: current.userId,
            tokenHash: data.newTokenHash,
            familyId: current.familyId,
            expiresAt: data.newExpiresAt,
            ...(data.userAgent ? { userAgent: data.userAgent } : {}),
            ...(data.ipHash ? { ipHash: data.ipHash } : {}),
          },
        });
        await transaction.refreshSession.update({
          where: { id: current.id },
          data: { replacedById: data.newSessionId },
        });

        return { status: "rotated", user: current.user };
      },
    );
  }

  async revokeRefreshSession(tokenHash: string): Promise<void> {
    await this.database.refreshSession.updateMany({
      where: { tokenHash, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async revokeAllUserSessions(userId: string): Promise<void> {
    await this.database.refreshSession.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  verifyEmail(tokenHash: string, now: Date): Promise<AuthUser | null> {
    return this.database.$transaction(async (transaction) => {
      const token = await transaction.emailVerificationToken.findUnique({
        where: { tokenHash },
        include: { user: { select: authUserSelect } },
      });
      if (!token || token.usedAt || token.expiresAt <= now) return null;

      const claimed = await transaction.emailVerificationToken.updateMany({
        where: { id: token.id, usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now },
      });
      if (claimed.count !== 1) return null;

      return transaction.user.update({
        where: { id: token.userId },
        data: { emailVerifiedAt: now },
        select: authUserSelect,
      });
    });
  }

  async createEmailVerification(
    userId: string,
    email: string,
    tokenHash: string,
    token: string,
    expiresAt: Date,
  ): Promise<void> {
    await this.database.$transaction(async (transaction) => {
      await transaction.emailVerificationToken.updateMany({
        where: { userId, usedAt: null },
        data: { usedAt: new Date() },
      });
      await transaction.emailVerificationToken.create({
        data: { userId, tokenHash, expiresAt },
      });
      await transaction.emailJob.create({
        data: {
          type: EmailJobType.EMAIL_VERIFICATION,
          toEmail: email,
          payload: { userId, token },
        },
      });
    });
  }

  async createPasswordReset(
    userId: string,
    email: string,
    tokenHash: string,
    otp: string,
    expiresAt: Date,
  ): Promise<void> {
    await this.database.$transaction(async (transaction) => {
      await transaction.passwordResetToken.updateMany({
        where: { userId, usedAt: null },
        data: { usedAt: new Date() },
      });
      await transaction.passwordResetToken.create({
        data: { userId, tokenHash, expiresAt },
      });
      await transaction.emailJob.create({
        data: {
          type: EmailJobType.PASSWORD_RESET,
          toEmail: email,
          payload: { userId, otp },
        },
      });
    });
  }

  resetPassword(
    email: string,
    otpHash: string,
    passwordHash: string,
    now: Date,
  ): Promise<boolean> {
    return this.database.$transaction(async (transaction) => {
      const user = await transaction.user.findFirst({
        where: { email: email.toLowerCase() },
        select: { id: true },
      });
      if (!user) return false;

      const token = await transaction.passwordResetToken.findFirst({
        where: {
          userId: user.id,
          tokenHash: otpHash,
          usedAt: null,
          expiresAt: { gt: now },
        },
        orderBy: { createdAt: "desc" },
      });
      if (!token) return false;

      const claimed = await transaction.passwordResetToken.updateMany({
        where: { id: token.id, usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now },
      });
      if (claimed.count !== 1) return false;

      await transaction.user.update({
        where: { id: user.id },
        data: { passwordHash },
      });
      await transaction.refreshSession.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: now },
      });
      return true;
    });
  }

  async updatePassword(userId: string, passwordHash: string): Promise<void> {
    await this.database.user.update({
      where: { id: userId },
      data: { passwordHash },
    });
  }

  async touchLastLoginAt(userId: string, at: Date = new Date()): Promise<void> {
    await this.database.user.update({
      where: { id: userId },
      data: { lastLoginAt: at },
    });
  }
}
