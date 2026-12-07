import { PointTransferRequestStatus } from "@prisma/client";
import { z } from "zod";

export const referralCodeParamSchema = z.object({
  code: z
    .string()
    .trim()
    .min(4)
    .max(16)
    .regex(/^[a-zA-Z0-9]+$/),
});

export const walletTransactionsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

export const claimRewardedAdSchema = z.object({
  claimId: z.uuid(),
});

export const idempotencyKeySchema = z.uuid();

export const pointTransferBodySchema = z.object({
  toUserId: z.uuid(),
  amount: z.coerce.number().int().min(1).max(100),
  note: z.string().trim().max(140).optional().nullable(),
});

export const pointRequestBodySchema = z.object({
  toUserId: z.uuid(),
  amount: z.coerce.number().int().min(1).max(100),
  note: z.string().trim().max(140).optional().nullable(),
});

export const pointRequestIdParamSchema = z.object({
  requestId: z.uuid(),
});

export const pointRequestsQuerySchema = z.object({
  direction: z.enum(["incoming", "outgoing"]).default("incoming"),
  status: z.nativeEnum(PointTransferRequestStatus).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const transferQuotaQuerySchema = z.object({
  userId: z.uuid(),
});
