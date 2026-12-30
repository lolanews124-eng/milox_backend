import { z } from "zod";

import { SOCIAL_STRIKE_KINDS } from "../application/strike-catalog.js";

export const sendStrikeSchema = z.object({
  kind: z.enum(SOCIAL_STRIKE_KINDS),
});

export const listStrikeSendersQuerySchema = z.object({
  kind: z.enum(SOCIAL_STRIKE_KINDS),
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const strikeIdempotencyKeySchema = z.uuid();
