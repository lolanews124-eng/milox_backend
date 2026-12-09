import type { Request, Response } from "express";

import { AppError } from "../../../shared/errors/app-error.js";
import type { SupportService } from "../application/support-service.js";
import {
  adminTicketListQuerySchema,
  articleIdParamSchema,
  categoryIdParamSchema,
  createTicketSchema,
  faqArticleCreateSchema,
  faqArticleUpdateSchema,
  faqCategoryCreateSchema,
  faqCategoryUpdateSchema,
  patchTicketSchema,
  ticketIdParamSchema,
  ticketListQuerySchema,
  ticketMessageSchema,
} from "./support-schemas.js";

export class SupportController {
  constructor(private readonly support: SupportService) {}

  getFaq = async (request: Request, response: Response): Promise<void> => {
    const data = await this.support.getPublishedFaq();
    response.status(200).json(success(request, data));
  };

  listMyTickets = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const query = ticketListQuerySchema.parse(request.query);
    const page = await this.support.listMyTickets(requireUser(request), {
      limit: query.limit,
      ...(query.cursor ? { cursor: query.cursor } : {}),
    });
    response.status(200).json(pageSuccess(request, page));
  };

  createTicket = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const input = createTicketSchema.parse(request.body as unknown);
    const ticket = await this.support.createTicket(requireUser(request), input);
    response.status(201).json(success(request, ticket));
  };

  getMyTicket = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const { ticketId } = ticketIdParamSchema.parse(request.params);
    const ticket = await this.support.getMyTicket(
      requireUser(request),
      ticketId,
    );
    response.status(200).json(success(request, ticket));
  };

  addUserMessage = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const { ticketId } = ticketIdParamSchema.parse(request.params);
    const input = ticketMessageSchema.parse(request.body as unknown);
    const message = await this.support.addUserMessage(
      requireUser(request),
      ticketId,
      input.body,
    );
    response.status(201).json(success(request, message));
  };

  adminListFaq = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const data = await this.support.adminListFaq();
    response.status(200).json(success(request, data));
  };

  createFaqCategory = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const input = faqCategoryCreateSchema.parse(request.body as unknown);
    const category = await this.support.createFaqCategory({
      title: input.title,
      ...(input.slug !== undefined ? { slug: input.slug } : {}),
      ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
      ...(input.isPublished !== undefined
        ? { isPublished: input.isPublished }
        : {}),
    });
    response.status(201).json(success(request, category));
  };

  updateFaqCategory = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const { categoryId } = categoryIdParamSchema.parse(request.params);
    const input = faqCategoryUpdateSchema.parse(request.body as unknown);
    const category = await this.support.updateFaqCategory(categoryId, {
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.slug !== undefined ? { slug: input.slug } : {}),
      ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
      ...(input.isPublished !== undefined
        ? { isPublished: input.isPublished }
        : {}),
    });
    response.status(200).json(success(request, category));
  };

  deleteFaqCategory = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const { categoryId } = categoryIdParamSchema.parse(request.params);
    await this.support.deleteFaqCategory(categoryId);
    response.status(204).send();
  };

  createFaqArticle = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const input = faqArticleCreateSchema.parse(request.body as unknown);
    const article = await this.support.createFaqArticle({
      categoryId: input.categoryId,
      title: input.title,
      body: input.body,
      ...(input.slug !== undefined ? { slug: input.slug } : {}),
      ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
      ...(input.isPublished !== undefined
        ? { isPublished: input.isPublished }
        : {}),
    });
    response.status(201).json(success(request, article));
  };

  updateFaqArticle = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const { articleId } = articleIdParamSchema.parse(request.params);
    const input = faqArticleUpdateSchema.parse(request.body as unknown);
    const article = await this.support.updateFaqArticle(articleId, {
      ...(input.categoryId !== undefined
        ? { categoryId: input.categoryId }
        : {}),
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.slug !== undefined ? { slug: input.slug } : {}),
      ...(input.body !== undefined ? { body: input.body } : {}),
      ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
      ...(input.isPublished !== undefined
        ? { isPublished: input.isPublished }
        : {}),
    });
    response.status(200).json(success(request, article));
  };

  deleteFaqArticle = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const { articleId } = articleIdParamSchema.parse(request.params);
    await this.support.deleteFaqArticle(articleId);
    response.status(204).send();
  };

  adminListTickets = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const query = adminTicketListQuerySchema.parse(request.query);
    const page = await this.support.adminListTickets({
      page: query.page,
      pageSize: query.pageSize,
      ...(query.status ? { status: query.status } : {}),
      ...(query.category ? { category: query.category } : {}),
      ...(query.q ? { q: query.q } : {}),
    });
    response.status(200).json({
      success: true,
      data: {
        items: page.items,
        page: page.page,
        pageSize: page.pageSize,
        total: page.total,
        totalPages: page.totalPages,
      },
      meta: { requestId: request.requestId },
    });
  };

  adminGetTicket = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const { ticketId } = ticketIdParamSchema.parse(request.params);
    const ticket = await this.support.adminGetTicket(ticketId);
    response.status(200).json(success(request, ticket));
  };

  addStaffMessage = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const { ticketId } = ticketIdParamSchema.parse(request.params);
    const input = ticketMessageSchema.parse(request.body as unknown);
    const message = await this.support.addStaffMessage(
      requireUser(request),
      ticketId,
      input.body,
    );
    response.status(201).json(success(request, message));
  };

  patchTicket = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const { ticketId } = ticketIdParamSchema.parse(request.params);
    const input = patchTicketSchema.parse(request.body as unknown);
    const ticket = await this.support.patchTicketStatus(ticketId, input.status);
    response.status(200).json(success(request, ticket));
  };
}

function requireUser(request: Request): string {
  if (!request.auth) {
    throw new AppError("UNAUTHENTICATED", "Authentication required", 401);
  }
  return request.auth.userId;
}

function success(request: Request, data: object) {
  return {
    success: true,
    data,
    meta: { requestId: request.requestId },
  };
}

function pageSuccess(
  request: Request,
  page: { items: object[]; nextCursor: string | null; hasMore: boolean },
) {
  return {
    success: true,
    data: { items: page.items },
    meta: {
      requestId: request.requestId,
      pagination: {
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      },
    },
  };
}
