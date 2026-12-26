import { z } from "zod";

import { SOCIAL_STRIKE_KINDS } from "../application/strike-catalog.js";

export const sendStrikeSchema = z.object({
  kind: z.enum(SOCIAL_STRIKE_KINDS),
});

export const strikeIdempotencyKeySchema = z.uuid();
