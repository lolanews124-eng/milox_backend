import { ageRangeSchema, countrySchema } from "../../../shared/contracts/profile-fields.js";
import { z } from "zod";

import { feedQuerySchema } from "./feed-query.js";

const genderSchema = z.enum([
  "MALE",
  "FEMALE",
  "NON_BINARY",
  "OTHER",
  "PREFER_NOT_TO_SAY",
]);

const relationshipGoalSchema = z.enum([
  "FRIENDSHIP",
  "DATING",
  "LONG_TERM",
  "MARRIAGE",
  "CASUAL",
  "UNSURE",
]);

const discoverSortSchema = z.enum([
  "relevant",
  "recently_active",
  "newest",
  "name_asc",
  "name_desc",
]);

const onlineStatusSchema = z.enum(["online", "recently_active"]);

const profileTypeSchema = z.enum(["with_photo", "premium"]);

function repeatedQueryParam<T extends z.ZodType>(schema: T) {
  return z.preprocess((value) => {
    if (value === undefined || value === null || value === "") return undefined;
    const items = Array.isArray(value)
      ? value.flatMap((entry) => String(entry).split(","))
      : String(value).split(",");
    const normalized = items.map((entry) => entry.trim()).filter(Boolean);
    return normalized.length > 0 ? normalized : undefined;
  }, z.array(schema).optional());
}

function optionalBoolQuery() {
  return z.preprocess((value) => {
    if (value === undefined || value === null || value === "") return undefined;
    if (typeof value === "boolean") return value;
    const raw = String(value).trim().toLowerCase();
    if (raw === "1" || raw === "true" || raw === "yes") return true;
    if (raw === "0" || raw === "false" || raw === "no") return false;
    return undefined;
  }, z.boolean().optional());
}

export const discoverQuerySchema = feedQuerySchema.extend({
  ageRange: repeatedQueryParam(ageRangeSchema),
  gender: repeatedQueryParam(genderSchema),
  country: repeatedQueryParam(countrySchema),
  relationshipGoal: repeatedQueryParam(relationshipGoalSchema),
  interest: repeatedQueryParam(z.string().min(1).max(64)),
  sort: discoverSortSchema.optional().default("relevant"),
  onlineStatus: onlineStatusSchema.optional(),
  profileType: profileTypeSchema.optional(),
  verifiedOnly: optionalBoolQuery(),
});

export const onlinePeopleQuerySchema = z.object({
  gender: repeatedQueryParam(genderSchema),
});

export type DiscoverQuery = z.infer<typeof discoverQuerySchema>;
