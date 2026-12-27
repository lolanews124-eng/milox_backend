import { MediaKind, MediaVisibility } from "@prisma/client";
import type { Request, Response } from "express";
import { z } from "zod";

import { AppError } from "../../../shared/errors/app-error.js";
import { sendDownload } from "../../../shared/http/send-file.js";
import type { MediaService } from "../application/services/media-service.js";

const mediaUploadSchema = z.object({
  kind: z.enum([
    "PROFILE_PHOTO",
    "COVER_PHOTO",
    "POST_IMAGE",
    "STORY_IMAGE",
    "CHAT_IMAGE",
  ]),
});
const mediaParamsSchema = z.object({ mediaId: z.string().uuid() });
const idempotencyKeySchema = z.string().uuid();

export class MediaController {
  constructor(private readonly media: MediaService) {}

  getPublic = async (request: Request, response: Response): Promise<void> => {
    const { mediaId } = mediaParamsSchema.parse(request.params);
    const media = await this.media.resolvePublicMedia(mediaId);
    response.type(media.mimeType);
    response.setHeader("Cache-Control", "public, max-age=3600");
    // Inline so Google Image/Video can index; attachment would block crawlers.
    response.setHeader("Content-Disposition", "inline");
    response.setHeader("X-Robots-Tag", "index, max-image-preview:large");
    if (media.checksum) response.setHeader("ETag", `"${media.checksum}"`);
    const error = await sendDownload(response, media.absolutePath);
    if (error && !response.headersSent && !response.writableEnded && !response.destroyed) {
      throw new AppError("MEDIA_NOT_FOUND", "Media not found", 404);
    }
  };

  moderationStatus = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    if (!request.auth) {
      throw new AppError("UNAUTHENTICATED", "Authentication required", 401);
    }
    const { mediaId } = mediaParamsSchema.parse(request.params);
    const status = await this.media.getModerationStatus(
      mediaId,
      request.auth.userId,
    );
    response.status(200).json({
      success: true,
      data: status,
      meta: { requestId: request.requestId },
    });
  };

  retryModeration = async (
    request: Request,
    response: Response,
  ): Promise<void> => {
    if (!request.auth) {
      throw new AppError("UNAUTHENTICATED", "Authentication required", 401);
    }
    const { mediaId } = mediaParamsSchema.parse(request.params);
    const status = await this.media.retryProfileModeration(
      mediaId,
      request.auth.userId,
      request.requestId,
    );
    response.status(200).json({
      success: true,
      data: status,
      meta: { requestId: request.requestId },
    });
  };

  upload = async (request: Request, response: Response): Promise<void> => {
    if (!request.auth) {
      throw new AppError("UNAUTHENTICATED", "Authentication required", 401);
    }
    if (!request.file) {
      throw new AppError("VALIDATION_ERROR", "Image file is required", 400, [
        { field: "file", issue: "required" },
      ]);
    }
    const { kind } = mediaUploadSchema.parse(request.body as unknown);
    const rawIdempotencyKey = request.header("idempotency-key")?.trim();
    const idempotencyKey = rawIdempotencyKey
      ? idempotencyKeySchema.parse(rawIdempotencyKey)
      : undefined;

    if (kind === MediaKind.PROFILE_PHOTO || kind === MediaKind.COVER_PHOTO) {
      const abortController = new AbortController();
      const onClose = () => {
        if (!response.writableFinished) {
          abortController.abort();
        }
      };
      response.once("close", onClose);
      try {
        const result = await this.media.uploadModeratedProfileImage(
          request.auth.userId,
          kind,
          request.file.buffer,
          request.requestId,
          abortController.signal,
          idempotencyKey,
        );
        if (response.destroyed || response.writableEnded) {
          return;
        }
        if (idempotencyKey) {
          response.setHeader(
            "Idempotency-Replayed",
            String(Boolean(result.replayed)),
          );
        }
        response.status(201).json({
          success: true,
          data: result.asset,
          meta: {
            requestId: request.requestId,
            moderationStatus: result.moderationStatus,
            ...(result.moderationQueued ? { moderationQueued: true } : {}),
            ...(result.warning ? { warning: result.warning } : {}),
            ...(idempotencyKey
              ? { idempotencyReplayed: Boolean(result.replayed) }
              : {}),
          },
        });
        return;
      } finally {
        response.off("close", onClose);
      }
    }

    const asset = await this.media.uploadImage(
      request.auth.userId,
      kind,
      request.file.buffer,
      {
        ...(kind === "POST_IMAGE" || kind === "STORY_IMAGE"
          ? { visibility: MediaVisibility.PRIVATE }
          : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
      },
    );
    if (idempotencyKey) {
      response.setHeader(
        "Idempotency-Replayed",
        String(Boolean(asset.replayed)),
      );
    }
    response.status(201).json({
      success: true,
      data: asset,
      meta: {
        requestId: request.requestId,
        ...(idempotencyKey
          ? { idempotencyReplayed: Boolean(asset.replayed) }
          : {}),
      },
    });
  };
}
