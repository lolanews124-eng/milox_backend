import {
  SupportTicketCategory,
  SupportTicketStatus,
} from "@prisma/client";
import { z } from "zod";

export const ticketIdParamSchema = z.object({
  ticketId: z.uuid(),
});

export const categoryIdParamSchema = z.object({
  categoryId: z.uuid(),
});

export const articleIdParamSchema = z.object({
  articleId: z.uuid(),
});

export const createTicketSchema = z
  .object({
    category: z.nativeEnum(SupportTicketCategory),
    subject: z.string().trim().min(3).max(200),
    message: z.string().trim().min(1).max(5_000),
    faqAcknowledged: z.boolean().optional(),
  })
  .strict();

export const ticketMessageSchema = z
  .object({
    body: z.string().trim().min(1).max(5_000),
  })
  .strict();

export const ticketListQuerySchema = z.object({
  cursor: z.string().min(1).max(2_048).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const adminTicketListQuerySchema = z.object({
  status: z.nativeEnum(SupportTicketStatus).optional(),
  category: z.nativeEnum(SupportTicketCategory).optional(),
  q: z.string().trim().min(1).max(120).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(25),
});

export const patchTicketSchema = z
  .object({
    status: z.enum([
      SupportTicketStatus.WAITING_USER,
      SupportTicketStatus.WAITING_STAFF,
      SupportTicketStatus.RESOLVED,
      SupportTicketStatus.CLOSED,
      SupportTicketStatus.OPEN,
    ]),
  })
  .strict();

export const faqCategoryCreateSchema = z
  .object({
    title: z.string().trim().min(1).max(120),
    slug: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
      .optional(),
    sortOrder: z.number().int().min(0).max(10_000).optional(),
    isPublished: z.boolean().optional(),
  })
  .strict();

export const faqCategoryUpdateSchema = z
  .object({
    title: z.string().trim().min(1).max(120).optional(),
    slug: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
      .optional(),
    sortOrder: z.number().int().min(0).max(10_000).optional(),
    isPublished: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: "At least one field is required",
  });

export const faqArticleCreateSchema = z
  .object({
    categoryId: z.uuid(),
    title: z.string().trim().min(1).max(200),
    slug: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
      .optional(),
    body: z.string().trim().min(1).max(50_000),
    sortOrder: z.number().int().min(0).max(10_000).optional(),
    isPublished: z.boolean().optional(),
  })
  .strict();

export const faqArticleUpdateSchema = z
  .object({
    categoryId: z.uuid().optional(),
    title: z.string().trim().min(1).max(200).optional(),
    slug: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
      .optional(),
    body: z.string().trim().min(1).max(50_000).optional(),
    sortOrder: z.number().int().min(0).max(10_000).optional(),
    isPublished: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: "At least one field is required",
  });
