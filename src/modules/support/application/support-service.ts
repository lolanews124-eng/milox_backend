import {
  Prisma,
  SupportMessageSenderType,
  SupportTicketStatus,
  type PrismaClient,
  type SupportTicketCategory,
} from "@prisma/client";

import { AppError } from "../../../shared/errors/app-error.js";
import { ensureDefaultSupportFaq } from "./default-faq.js";

function slugify(input: string): string {
  return input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

function presentMessage(message: {
  id: string;
  ticketId: string;
  senderType: SupportMessageSenderType;
  senderUserId: string | null;
  body: string;
  createdAt: Date;
}) {
  return {
    id: message.id,
    ticketId: message.ticketId,
    senderType: message.senderType,
    senderUserId: message.senderUserId,
    body: message.body,
    createdAt: message.createdAt.toISOString(),
  };
}

function presentTicket(ticket: {
  id: string;
  userId: string;
  category: SupportTicketCategory;
  subject: string;
  status: SupportTicketStatus;
  lastMessageAt: Date;
  faqAcknowledgedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
  user?: {
    id: string;
    username: string;
    displayName: string | null;
    email: string;
  };
  _count?: { messages: number };
}) {
  return {
    id: ticket.id,
    userId: ticket.userId,
    category: ticket.category,
    subject: ticket.subject,
    status: ticket.status,
    lastMessageAt: ticket.lastMessageAt.toISOString(),
    faqAcknowledgedAt: ticket.faqAcknowledgedAt
      ? ticket.faqAcknowledgedAt.toISOString()
      : null,
    createdAt: ticket.createdAt.toISOString(),
    updatedAt: ticket.updatedAt.toISOString(),
    messageCount: ticket._count?.messages,
    user: ticket.user
      ? {
          id: ticket.user.id,
          username: ticket.user.username,
          displayName: ticket.user.displayName,
          email: ticket.user.email,
        }
      : undefined,
  };
}

export class SupportService {
  constructor(private readonly database: PrismaClient) {}

  async publishedFaqRequired(): Promise<boolean> {
    const publishedArticles = await this.database.supportFaqArticle.count({
      where: {
        isPublished: true,
        category: { isPublished: true },
      },
    });
    return publishedArticles > 0;
  }

  async getPublishedFaq() {
    await ensureDefaultSupportFaq(this.database);
    const categories = await this.database.supportFaqCategory.findMany({
      where: { isPublished: true },
      orderBy: [{ sortOrder: "asc" }, { title: "asc" }],
      include: {
        articles: {
          where: { isPublished: true },
          orderBy: [{ sortOrder: "asc" }, { title: "asc" }],
          select: {
            id: true,
            slug: true,
            title: true,
            body: true,
            sortOrder: true,
          },
        },
      },
    });
    const visible = categories.filter((category) => category.articles.length > 0);
    return {
      faqRequired: visible.length > 0,
      categories: visible.map((category) => ({
        id: category.id,
        slug: category.slug,
        title: category.title,
        sortOrder: category.sortOrder,
        articles: category.articles,
      })),
    };
  }

  async listMyTickets(
    userId: string,
    options: { limit: number; cursor?: string },
  ) {
    const take = options.limit + 1;
    let cursorFilter: Prisma.SupportTicketWhereInput = {};
    if (options.cursor) {
      const cursorTicket = await this.database.supportTicket.findFirst({
        where: { id: options.cursor, userId },
        select: { id: true, lastMessageAt: true },
      });
      if (!cursorTicket) {
        throw new AppError("NOT_FOUND", "Ticket cursor not found", 404);
      }
      cursorFilter = {
        OR: [
          { lastMessageAt: { lt: cursorTicket.lastMessageAt } },
          {
            lastMessageAt: cursorTicket.lastMessageAt,
            id: { lt: cursorTicket.id },
          },
        ],
      };
    }

    const rows = await this.database.supportTicket.findMany({
      where: { userId, ...cursorFilter },
      orderBy: [{ lastMessageAt: "desc" }, { id: "desc" }],
      take,
      include: { _count: { select: { messages: true } } },
    });
    const hasMore = rows.length > options.limit;
    const items = hasMore ? rows.slice(0, options.limit) : rows;
    return {
      items: items.map(presentTicket),
      nextCursor: hasMore ? items[items.length - 1]?.id ?? null : null,
      hasMore,
    };
  }

  async createTicket(
    userId: string,
    input: {
      category: SupportTicketCategory;
      subject: string;
      message: string;
      faqAcknowledged?: boolean | undefined;
    },
  ) {
    await ensureDefaultSupportFaq(this.database);
    const faqRequired = await this.publishedFaqRequired();
    if (faqRequired && input.faqAcknowledged !== true) {
      throw new AppError(
        "FAQ_REQUIRED",
        "Please read the FAQ before creating a support ticket",
        400,
      );
    }

    const now = new Date();
    const ticket = await this.database.$transaction(async (tx) => {
      const created = await tx.supportTicket.create({
        data: {
          userId,
          category: input.category,
          subject: input.subject,
          status: SupportTicketStatus.OPEN,
          lastMessageAt: now,
          faqAcknowledgedAt: faqRequired ? now : null,
          messages: {
            create: {
              senderType: SupportMessageSenderType.USER,
              senderUserId: userId,
              body: input.message,
            },
          },
        },
        include: {
          messages: { orderBy: { createdAt: "asc" } },
          _count: { select: { messages: true } },
        },
      });
      return created;
    });

    return {
      ...presentTicket(ticket),
      messages: ticket.messages.map(presentMessage),
    };
  }

  async getMyTicket(userId: string, ticketId: string) {
    const ticket = await this.database.supportTicket.findFirst({
      where: { id: ticketId, userId },
      include: {
        messages: { orderBy: { createdAt: "asc" } },
        _count: { select: { messages: true } },
      },
    });
    if (!ticket) {
      throw new AppError("NOT_FOUND", "Ticket not found", 404);
    }
    return {
      ...presentTicket(ticket),
      messages: ticket.messages.map(presentMessage),
    };
  }

  async addUserMessage(userId: string, ticketId: string, body: string) {
    const ticket = await this.database.supportTicket.findFirst({
      where: { id: ticketId, userId },
    });
    if (!ticket) {
      throw new AppError("NOT_FOUND", "Ticket not found", 404);
    }
    if (ticket.status === SupportTicketStatus.CLOSED) {
      throw new AppError(
        "CONFLICT",
        "This ticket is closed and cannot accept new messages",
        409,
      );
    }

    const now = new Date();
    const message = await this.database.$transaction(async (tx) => {
      const created = await tx.supportTicketMessage.create({
        data: {
          ticketId,
          senderType: SupportMessageSenderType.USER,
          senderUserId: userId,
          body,
        },
      });
      await tx.supportTicket.update({
        where: { id: ticketId },
        data: {
          lastMessageAt: now,
          status:
            ticket.status === SupportTicketStatus.RESOLVED
              ? SupportTicketStatus.WAITING_STAFF
              : SupportTicketStatus.WAITING_STAFF,
        },
      });
      return created;
    });

    return presentMessage(message);
  }

  // ---- Admin FAQ ----

  async adminListFaq() {
    await ensureDefaultSupportFaq(this.database);
    const categories = await this.database.supportFaqCategory.findMany({
      orderBy: [{ sortOrder: "asc" }, { title: "asc" }],
      include: {
        articles: {
          orderBy: [{ sortOrder: "asc" }, { title: "asc" }],
        },
      },
    });
    return {
      categories: categories.map((category) => ({
        id: category.id,
        slug: category.slug,
        title: category.title,
        sortOrder: category.sortOrder,
        isPublished: category.isPublished,
        createdAt: category.createdAt.toISOString(),
        updatedAt: category.updatedAt.toISOString(),
        articles: category.articles.map((article) => ({
          id: article.id,
          categoryId: article.categoryId,
          slug: article.slug,
          title: article.title,
          body: article.body,
          sortOrder: article.sortOrder,
          isPublished: article.isPublished,
          createdAt: article.createdAt.toISOString(),
          updatedAt: article.updatedAt.toISOString(),
        })),
      })),
    };
  }

  async createFaqCategory(input: {
    title: string;
    slug?: string;
    sortOrder?: number;
    isPublished?: boolean;
  }) {
    const slug = input.slug?.trim() || slugify(input.title);
    if (!slug) {
      throw new AppError("VALIDATION_ERROR", "A valid slug is required", 400);
    }
    try {
      const created = await this.database.supportFaqCategory.create({
        data: {
          title: input.title,
          slug,
          sortOrder: input.sortOrder ?? 0,
          isPublished: input.isPublished ?? false,
        },
      });
      return {
        id: created.id,
        slug: created.slug,
        title: created.title,
        sortOrder: created.sortOrder,
        isPublished: created.isPublished,
        createdAt: created.createdAt.toISOString(),
        updatedAt: created.updatedAt.toISOString(),
        articles: [],
      };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        throw new AppError("CONFLICT", "FAQ category slug already exists", 409);
      }
      throw error;
    }
  }

  async updateFaqCategory(
    categoryId: string,
    input: {
      title?: string;
      slug?: string;
      sortOrder?: number;
      isPublished?: boolean;
    },
  ) {
    const existing = await this.database.supportFaqCategory.findUnique({
      where: { id: categoryId },
    });
    if (!existing) {
      throw new AppError("NOT_FOUND", "FAQ category not found", 404);
    }
    try {
      const updated = await this.database.supportFaqCategory.update({
        where: { id: categoryId },
        data: {
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.slug !== undefined ? { slug: input.slug } : {}),
          ...(input.sortOrder !== undefined
            ? { sortOrder: input.sortOrder }
            : {}),
          ...(input.isPublished !== undefined
            ? { isPublished: input.isPublished }
            : {}),
        },
      });
      return {
        id: updated.id,
        slug: updated.slug,
        title: updated.title,
        sortOrder: updated.sortOrder,
        isPublished: updated.isPublished,
        createdAt: updated.createdAt.toISOString(),
        updatedAt: updated.updatedAt.toISOString(),
      };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        throw new AppError("CONFLICT", "FAQ category slug already exists", 409);
      }
      throw error;
    }
  }

  async deleteFaqCategory(categoryId: string) {
    const existing = await this.database.supportFaqCategory.findUnique({
      where: { id: categoryId },
    });
    if (!existing) {
      throw new AppError("NOT_FOUND", "FAQ category not found", 404);
    }
    await this.database.supportFaqCategory.delete({ where: { id: categoryId } });
  }

  async createFaqArticle(input: {
    categoryId: string;
    title: string;
    slug?: string;
    body: string;
    sortOrder?: number;
    isPublished?: boolean;
  }) {
    const category = await this.database.supportFaqCategory.findUnique({
      where: { id: input.categoryId },
    });
    if (!category) {
      throw new AppError("NOT_FOUND", "FAQ category not found", 404);
    }
    const slug = input.slug?.trim() || slugify(input.title);
    if (!slug) {
      throw new AppError("VALIDATION_ERROR", "A valid slug is required", 400);
    }
    try {
      const created = await this.database.supportFaqArticle.create({
        data: {
          categoryId: input.categoryId,
          title: input.title,
          slug,
          body: input.body,
          sortOrder: input.sortOrder ?? 0,
          isPublished: input.isPublished ?? false,
        },
      });
      return {
        id: created.id,
        categoryId: created.categoryId,
        slug: created.slug,
        title: created.title,
        body: created.body,
        sortOrder: created.sortOrder,
        isPublished: created.isPublished,
        createdAt: created.createdAt.toISOString(),
        updatedAt: created.updatedAt.toISOString(),
      };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        throw new AppError("CONFLICT", "FAQ article slug already exists", 409);
      }
      throw error;
    }
  }

  async updateFaqArticle(
    articleId: string,
    input: {
      categoryId?: string;
      title?: string;
      slug?: string;
      body?: string;
      sortOrder?: number;
      isPublished?: boolean;
    },
  ) {
    const existing = await this.database.supportFaqArticle.findUnique({
      where: { id: articleId },
    });
    if (!existing) {
      throw new AppError("NOT_FOUND", "FAQ article not found", 404);
    }
    if (input.categoryId) {
      const category = await this.database.supportFaqCategory.findUnique({
        where: { id: input.categoryId },
      });
      if (!category) {
        throw new AppError("NOT_FOUND", "FAQ category not found", 404);
      }
    }
    try {
      const updated = await this.database.supportFaqArticle.update({
        where: { id: articleId },
        data: {
          ...(input.categoryId !== undefined
            ? { categoryId: input.categoryId }
            : {}),
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.slug !== undefined ? { slug: input.slug } : {}),
          ...(input.body !== undefined ? { body: input.body } : {}),
          ...(input.sortOrder !== undefined
            ? { sortOrder: input.sortOrder }
            : {}),
          ...(input.isPublished !== undefined
            ? { isPublished: input.isPublished }
            : {}),
        },
      });
      return {
        id: updated.id,
        categoryId: updated.categoryId,
        slug: updated.slug,
        title: updated.title,
        body: updated.body,
        sortOrder: updated.sortOrder,
        isPublished: updated.isPublished,
        createdAt: updated.createdAt.toISOString(),
        updatedAt: updated.updatedAt.toISOString(),
      };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        throw new AppError("CONFLICT", "FAQ article slug already exists", 409);
      }
      throw error;
    }
  }

  async deleteFaqArticle(articleId: string) {
    const existing = await this.database.supportFaqArticle.findUnique({
      where: { id: articleId },
    });
    if (!existing) {
      throw new AppError("NOT_FOUND", "FAQ article not found", 404);
    }
    await this.database.supportFaqArticle.delete({ where: { id: articleId } });
  }

  // ---- Admin tickets ----

  async adminListTickets(options: {
    status?: SupportTicketStatus;
    category?: SupportTicketCategory;
    q?: string;
    page: number;
    pageSize: number;
  }) {
    const where: Prisma.SupportTicketWhereInput = {
      ...(options.status ? { status: options.status } : {}),
      ...(options.category ? { category: options.category } : {}),
      ...(options.q
        ? {
            OR: [
              { subject: { contains: options.q, mode: "insensitive" } },
              {
                user: {
                  OR: [
                    {
                      username: {
                        contains: options.q,
                        mode: "insensitive",
                      },
                    },
                    {
                      email: { contains: options.q, mode: "insensitive" },
                    },
                    {
                      displayName: {
                        contains: options.q,
                        mode: "insensitive",
                      },
                    },
                  ],
                },
              },
            ],
          }
        : {}),
    };

    const [total, rows] = await Promise.all([
      this.database.supportTicket.count({ where }),
      this.database.supportTicket.findMany({
        where,
        orderBy: [{ lastMessageAt: "desc" }, { id: "desc" }],
        skip: (options.page - 1) * options.pageSize,
        take: options.pageSize,
        include: {
          user: {
            select: {
              id: true,
              username: true,
              displayName: true,
              email: true,
            },
          },
          _count: { select: { messages: true } },
        },
      }),
    ]);

    return {
      items: rows.map(presentTicket),
      page: options.page,
      pageSize: options.pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / options.pageSize)),
    };
  }

  async adminGetTicket(ticketId: string) {
    const ticket = await this.database.supportTicket.findUnique({
      where: { id: ticketId },
      include: {
        user: {
          select: {
            id: true,
            username: true,
            displayName: true,
            email: true,
          },
        },
        messages: { orderBy: { createdAt: "asc" } },
        _count: { select: { messages: true } },
      },
    });
    if (!ticket) {
      throw new AppError("NOT_FOUND", "Ticket not found", 404);
    }
    return {
      ...presentTicket(ticket),
      messages: ticket.messages.map(presentMessage),
    };
  }

  async addStaffMessage(staffUserId: string, ticketId: string, body: string) {
    const ticket = await this.database.supportTicket.findUnique({
      where: { id: ticketId },
    });
    if (!ticket) {
      throw new AppError("NOT_FOUND", "Ticket not found", 404);
    }
    if (ticket.status === SupportTicketStatus.CLOSED) {
      throw new AppError(
        "CONFLICT",
        "This ticket is closed and cannot accept new messages",
        409,
      );
    }

    const now = new Date();
    const message = await this.database.$transaction(async (tx) => {
      const created = await tx.supportTicketMessage.create({
        data: {
          ticketId,
          senderType: SupportMessageSenderType.STAFF,
          senderUserId: staffUserId,
          body,
        },
      });
      await tx.supportTicket.update({
        where: { id: ticketId },
        data: {
          lastMessageAt: now,
          status: SupportTicketStatus.WAITING_USER,
        },
      });
      await tx.outboxEvent.create({
        data: {
          eventType: "support.reply",
          aggregateType: "support_ticket",
          aggregateId: ticketId,
          payload: {
            ticketId,
            recipientId: ticket.userId,
            actorId: staffUserId,
            subject: ticket.subject,
            previewText: body.slice(0, 140),
          },
        },
      });
      return created;
    });

    return presentMessage(message);
  }

  async patchTicketStatus(
    ticketId: string,
    status: SupportTicketStatus,
  ) {
    const ticket = await this.database.supportTicket.findUnique({
      where: { id: ticketId },
    });
    if (!ticket) {
      throw new AppError("NOT_FOUND", "Ticket not found", 404);
    }
    const updated = await this.database.supportTicket.update({
      where: { id: ticketId },
      data: { status },
      include: {
        user: {
          select: {
            id: true,
            username: true,
            displayName: true,
            email: true,
          },
        },
        _count: { select: { messages: true } },
      },
    });
    return presentTicket(updated);
  }

  countOpenQueue(): Promise<number> {
    return this.database.supportTicket.count({
      where: {
        status: {
          in: [SupportTicketStatus.OPEN, SupportTicketStatus.WAITING_STAFF],
        },
      },
    });
  }
}
