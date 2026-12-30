import { z } from "zod";

import { SOCIAL_STRIKE_KINDS } from "../application/strike-catalog.js";

export const sendStrikeSchema = z.object({
  kind: z.enum(SOCIAL_STRIKE_KINDS),
});

export const redeemSparksSchema = z.object({
  kinds: z
    .array(z.enum(SOCIAL_STRIKE_KINDS))
    .min(1, "Select at least one Spark type to redeem")
    .max(SOCIAL_STRIKE_KINDS.length)
    .refine((kinds) => new Set(kinds).size === kinds.length, {
      message: "Spark types must be unique",
    }),
});

export const listStrikeSendersQuerySchema = z.object({
  kind: z.enum(SOCIAL_STRIKE_KINDS),
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const listRedemptionsQuerySchema = z.object({
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const strikeIdempotencyKeySchema = z.uuid();
