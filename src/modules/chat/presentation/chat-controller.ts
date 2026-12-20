import type { Request, Response } from "express";

import { AppError } from "../../../shared/errors/app-error.js";
import { sendDownload } from "../../../shared/http/send-file.js";
import type { ChatService } from "../application/services/chat-service.js";
import {
  addGroupMemberSchema,
  chatMediaParamSchema,
  conversationIdParamSchema,
  conversationPageQuerySchema,
  conversationSettingsSchema,
  createGroupSchema,
  createBroadcastSchema,
  deleteMessageQuerySchema,
  editMessageSchema,
  idempotencyKeySchema,
  markReadSchema,
  memberUserIdParamSchema,
  messageIdParamSchema,
  messagePageQuerySchema,
  resolveAddGroupMemberIds,
  sendMessageSchema,
  startDirectConversationSchema,
} from "./chat-schemas.js";

export class ChatController {
  constructor(private readonly chat: ChatService) {}

  listConversations = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const query = conversationPageQuerySchema.parse(request.query);
    const page = await this.chat.listConversations(requireUser(request), {
      filter: query.filter,
      limit: query.limit,
      ...(query.cursor ? { cursor: query.cursor } : {}),
    });
    response.status(200).json(pageSuccess(request, page));
  };

  getConversation = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const { conversationId } = conversationIdParamSchema.parse(request.params);
    const conversation = await this.chat.getConversation(
      conversationId,
      requireUser(request),
    );
    response.status(200).json(success(request, conversation));
  };

  startDirectConversation = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const { recipientId } = startDirectConversationSchema.parse(
      request.body as unknown,
    );
    const conversation = await this.chat.startDirectConversation(
      requireUser(request),
      recipientId,
    );
    response.status(200).json(success(request, conversation));
  };

  createGroup = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const input = createGroupSchema.parse(request.body as unknown);
    const conversation = await this.chat.createGroup(
      requireUser(request),
      input,
    );
    response.status(201).json(success(request, conversation));
  };

  createBroadcast = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const input = createBroadcastSchema.parse(request.body as unknown);
    const conversation = await this.chat.createBroadcast(
      requireUser(request),
      input,
    );
    response.status(201).json(success(request, conversation));
  };

  listGroupMembers = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const { conversationId } = conversationIdParamSchema.parse(request.params);
    const members = await this.chat.listGroupMembers(
      conversationId,
      requireUser(request),
    );
    response.status(200).json(success(request, { items: members }));
  };

  addGroupMember = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const { conversationId } = conversationIdParamSchema.parse(request.params);
    const input = addGroupMemberSchema.parse(request.body as unknown);
    const userIds = resolveAddGroupMemberIds(input);
    const conversation = await this.chat.addGroupMembers(
      conversationId,
      requireUser(request),
      userIds,
    );
    response.status(200).json(success(request, conversation));
  };

  removeGroupMember = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const { conversationId, userId } = memberUserIdParamSchema.parse(
      request.params,
    );
    const conversation = await this.chat.removeGroupMember(
      conversationId,
      requireUser(request),
      userId,
    );
    response.status(200).json(success(request, conversation));
  };

  leaveConversation = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const { conversationId } = conversationIdParamSchema.parse(request.params);
    await this.chat.leaveConversation(conversationId, requireUser(request));
    response.status(204).send();
  };

  updateSettings = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const { conversationId } = conversationIdParamSchema.parse(request.params);
    const settings = conversationSettingsSchema.parse(request.body as unknown);
    const conversation = await this.chat.updateSettings(
      conversationId,
      requireUser(request),
      settings,
    );
    response.status(200).json(success(request, conversation));
  };

  listMessages = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const { conversationId } = conversationIdParamSchema.parse(request.params);
    const query = messagePageQuerySchema.parse(request.query);
    const page = await this.chat.listMessages(
      conversationId,
      requireUser(request),
      {
        limit: query.limit,
        ...(query.cursor ? { cursor: query.cursor } : {}),
      },
    );
    response.status(200).json(pageSuccess(request, page));
  };

  sendMessage = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const { conversationId } = conversationIdParamSchema.parse(request.params);
    const input = sendMessageSchema.parse(request.body as unknown);
    const idempotencyKey = idempotencyKeySchema.parse(
      request.header("Idempotency-Key"),
    );
    const result = await this.chat.sendMessage(
      conversationId,
      requireUser(request),
      input,
      idempotencyKey,
    );
    response
      .status(201)
      .set("Idempotency-Replayed", String(result.replayed))
      .json(success(request, result.item));
  };

  markRead = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const { conversationId } = conversationIdParamSchema.parse(request.params);
    const { lastReadMessageId } = markReadSchema.parse(
      request.body as unknown,
    );
    await this.chat.markRead(
      conversationId,
      requireUser(request),
      lastReadMessageId,
    );
    response.status(204).send();
  };

  deleteMessage = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const { messageId } = messageIdParamSchema.parse(request.params);
    const { scope } = deleteMessageQuerySchema.parse(request.query);
    await this.chat.deleteMessage(messageId, requireUser(request), scope);
    response.status(204).send();
  };

  editMessage = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const { messageId } = messageIdParamSchema.parse(request.params);
    const { body } = editMessageSchema.parse(request.body as unknown);
    const message = await this.chat.editMessage(
      messageId,
      requireUser(request),
      body,
    );
    response.status(200).json(success(request, message));
  };

  serveMedia = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    const { conversationId, mediaId } = chatMediaParamSchema.parse(
      request.params,
    );
    const media = await this.chat.resolveChatMedia(
      conversationId,
      mediaId,
      requireUser(request),
    );
    response.type(media.mimeType);
    response.set("Cache-Control", "private, max-age=3600");
    if (media.checksum) response.set("ETag", `"${media.checksum}"`);
    const error = await sendDownload(response, media.absolutePath);
    if (error && !response.headersSent && !response.writableEnded && !response.destroyed) {
      throw error;
    }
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
