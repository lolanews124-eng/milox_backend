import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { MediaKind, MediaVisibility, type UgcModerationState } from "@prisma/client";
import { fileTypeFromBuffer } from "file-type";
import sharp from "sharp";

import type { AppConfig } from "../../../../config/env.js";
import { AppError } from "../../../../shared/errors/app-error.js";
import {
  FailClosedImageModerationClient,
  MEDIA_IMAGE_MODERATION_EVENT,
  type ImageModerationClient,
} from "../../../moderation/application/image-moderation.js";
import { MediaIdempotencyRaceError } from "../../infrastructure/prisma-media-repository.js";
import type { MediaRecord, MediaRepository } from "../ports/media-repository.js";

const UPLOAD_IDEMPOTENCY_SCOPE = "media.upload";
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const ACTIVE_PROFILE_DEDUP_WINDOW_MS = 15 * 60 * 1000;

const MAX_VIDEO_BYTES = 10 * 1024 * 1024;

const ALLOWED_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
]);
const ALLOWED_UPLOAD_KINDS = new Set<MediaKind>([
  MediaKind.PROFILE_PHOTO,
  MediaKind.COVER_PHOTO,
  MediaKind.POST_IMAGE,
  MediaKind.CHAT_IMAGE,
  MediaKind.STORY_IMAGE,
]);

/** Kind-wise max edge (px) and target max stored size (bytes). */
const KIND_BUDGETS: Partial<
  Record<MediaKind, { maxEdge: number; maxBytes: number }>
> = {
  [MediaKind.PROFILE_PHOTO]: { maxEdge: 720, maxBytes: 120_000 },
  [MediaKind.COVER_PHOTO]: { maxEdge: 1_440, maxBytes: 220_000 },
  [MediaKind.POST_IMAGE]: { maxEdge: 1_440, maxBytes: 280_000 },
  [MediaKind.STORY_IMAGE]: { maxEdge: 1_080, maxBytes: 220_000 },
  [MediaKind.CHAT_IMAGE]: { maxEdge: 1_080, maxBytes: 200_000 },
};

const QUALITY_STEPS = [80, 68, 56, 44] as const;
const EDGE_FALLBACK_FACTORS = [1, 0.8, 0.64] as const;

export interface MediaServiceDependencies {
  imageModeration?: ImageModerationClient;
  moderationMode?: "async" | "sync";
  profileModerationMode?: "async" | "sync";
  onModerationQueued?: () => void;
}

export interface ModeratedMediaUploadResult {
  asset: {
    id: string;
    kind: MediaKind;
    url: string | null;
    mimeType: string;
    width: number | null;
    height: number | null;
    createdAt: string;
  };
  moderationStatus: "APPROVED" | "PENDING";
  moderationQueued?: boolean;
  warning?: string;
  replayed?: boolean;
}

export class MediaService {
  private readonly imageModeration: ImageModerationClient | undefined;
  private readonly moderationMode: "async" | "sync";
  private readonly profileModerationMode: "async" | "sync";
  private readonly onModerationQueued: (() => void) | undefined;
  private syncModerationChain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly repository: MediaRepository,
    private readonly config: AppConfig,
    dependencies: MediaServiceDependencies = {},
  ) {
    this.imageModeration = dependencies.imageModeration;
    this.moderationMode =
      dependencies.moderationMode ??
      config.MILOX_MODERATION_MODE ??
      "async";
    this.profileModerationMode =
      dependencies.profileModerationMode ??
      dependencies.moderationMode ??
      config.MILOX_PROFILE_MODERATION_MODE ??
      "sync";
    this.onModerationQueued = dependencies.onModerationQueued;
  }

  async uploadImage(
    ownerUserId: string,
    kind: MediaKind,
    input: Buffer,
    options?: {
      visibility?: MediaVisibility;
      moderationState?: UgcModerationState;
      moderationReason?: string | null;
      moderatedAt?: Date | null;
      idempotencyKey?: string;
      preEncoded?: {
        data: Buffer;
        info: { width: number; height: number; size: number };
      };
      moderationOutbox?: {
        eventType: string;
        payload: Record<string, unknown>;
      };
    },
  ): Promise<{
    id: string;
    kind: MediaKind;
    url: string | null;
    mimeType: string;
    width: number | null;
    height: number | null;
    createdAt: string;
    replayed?: boolean;
  }> {
    if (!ALLOWED_UPLOAD_KINDS.has(kind)) {
      throw new AppError(
        "UNSUPPORTED_MEDIA_TYPE",
        "This media kind is not available on this endpoint",
        415,
      );
    }

    const encoded =
      options?.preEncoded ?? (await this.encodeImageForKind(kind, input));
    const checksumSha256 = createHash("sha256")
      .update(encoded.data)
      .digest("hex");
    const requestHash = computeMediaRequestHash(
      ownerUserId,
      kind,
      checksumSha256,
    );

    if (options?.idempotencyKey && this.repository.findIdempotencyRecord) {
      const existing = await this.repository.findIdempotencyRecord(
        ownerUserId,
        UPLOAD_IDEMPOTENCY_SCOPE,
        options.idempotencyKey,
      );
      if (existing) {
        if (existing.requestHash !== requestHash || !existing.resourceId) {
          throw new AppError(
            "IDEMPOTENCY_CONFLICT",
            "Idempotency-Key was already used for a different image",
            409,
          );
        }
        const record =
          (await this.repository.findModerationStatus?.(
            existing.resourceId,
            ownerUserId,
          )) ?? (await this.repository.findOwnedById(existing.resourceId, ownerUserId));
        if (record && !record.deletedAt) {
          return {
            ...presentMediaAsset(record, this.config.API_PUBLIC_URL),
            replayed: true,
          };
        }
      }
    }

    const id = randomUUID();
    const directory = kindDirectory(kind);
    const isChatImage = kind === MediaKind.CHAT_IMAGE;
    const visibility = isChatImage
      ? MediaVisibility.MATCH_ONLY
      : (options?.visibility ?? MediaVisibility.PUBLIC);
    const isPrivate = visibility !== MediaVisibility.PUBLIC;
    const storageKey = `${isPrivate ? "private" : "public"}/${directory}/${id}.webp`;
    const absolutePath = path.resolve(this.config.UPLOAD_ROOT, storageKey);
    const temporaryPath = `${absolutePath}.tmp`;
    await mkdir(path.dirname(absolutePath), { recursive: true });
    await writeFile(temporaryPath, encoded.data, { flag: "wx" });
    await rename(temporaryPath, absolutePath);

    try {
      const record = await this.repository.create({
        id,
        ownerUserId,
        kind,
        visibility,
        storageKey,
        mimeType: "image/webp",
        byteSize: encoded.info.size,
        width: encoded.info.width,
        height: encoded.info.height,
        checksumSha256,
        ...(options?.moderationState !== undefined
          ? { moderationState: options.moderationState }
          : {}),
        ...(options?.moderationReason !== undefined
          ? { moderationReason: options.moderationReason }
          : {}),
        ...(options?.moderatedAt !== undefined
          ? { moderatedAt: options.moderatedAt }
          : {}),
        ...(options?.moderationOutbox
          ? { moderationOutbox: options.moderationOutbox }
          : {}),
        ...(options?.idempotencyKey
          ? {
              idempotency: {
                scope: UPLOAD_IDEMPOTENCY_SCOPE,
                key: options.idempotencyKey,
                requestHash,
                expiresAt: new Date(Date.now() + IDEMPOTENCY_TTL_MS),
              },
            }
          : {}),
      });
      return presentMediaAsset(record, this.config.API_PUBLIC_URL);
    } catch (error: unknown) {
      await unlink(absolutePath).catch(() => undefined);
      if (
        error instanceof MediaIdempotencyRaceError &&
        options?.idempotencyKey &&
        this.repository.findIdempotencyRecord
      ) {
        const winning = await this.repository.findIdempotencyRecord(
          ownerUserId,
          UPLOAD_IDEMPOTENCY_SCOPE,
          options.idempotencyKey,
        );
        if (winning?.resourceId && winning.requestHash === requestHash) {
          const record =
            (await this.repository.findModerationStatus?.(
              winning.resourceId,
              ownerUserId,
            )) ??
            (await this.repository.findOwnedById(
              winning.resourceId,
              ownerUserId,
            ));
          if (record && !record.deletedAt) {
            return {
              ...presentMediaAsset(record, this.config.API_PUBLIC_URL),
              replayed: true,
            };
          }
        }
        throw new AppError(
          "IDEMPOTENCY_CONFLICT",
          "Idempotency-Key was already used for a different image",
          409,
        );
      }
      throw error;
    }
  }

  async uploadModeratedProfileImage(
    ownerUserId: string,
    kind: typeof MediaKind.PROFILE_PHOTO | typeof MediaKind.COVER_PHOTO,
    input: Buffer,
    requestId?: string,
    signal?: AbortSignal,
    idempotencyKey?: string,
  ): Promise<ModeratedMediaUploadResult> {
    const moderator =
      this.imageModeration ?? new FailClosedImageModerationClient();
    if (
      this.profileModerationMode === "async" &&
      moderator instanceof FailClosedImageModerationClient
    ) {
      throw new AppError(
        "MODERATION_UNAVAILABLE",
        "Moderation is temporarily unavailable. Please retry.",
        503,
      );
    }

    const encoded = await this.encodeImageForKind(kind, input);
    const checksumSha256 = createHash("sha256")
      .update(encoded.data)
      .digest("hex");
    const requestHash = computeMediaRequestHash(
      ownerUserId,
      kind,
      checksumSha256,
    );

    if (idempotencyKey && this.repository.findIdempotencyRecord) {
      const existingKey = await this.repository.findIdempotencyRecord(
        ownerUserId,
        UPLOAD_IDEMPOTENCY_SCOPE,
        idempotencyKey,
      );
      if (existingKey) {
        if (existingKey.requestHash !== requestHash || !existingKey.resourceId) {
          throw new AppError(
            "IDEMPOTENCY_CONFLICT",
            "Idempotency-Key was already used for a different image",
            409,
          );
        }
        const existingRecord =
          (await this.repository.findModerationStatus?.(
            existingKey.resourceId,
            ownerUserId,
          )) ??
          (await this.repository.findOwnedById(
            existingKey.resourceId,
            ownerUserId,
          ));
        if (existingRecord) {
          return this.presentReplayedProfileUpload(
            existingRecord,
            ownerUserId,
            kind,
            requestId,
          );
        }
      }
    }

    if (
      this.profileModerationMode === "async" &&
      this.repository.findActivePendingProfileMediaByChecksum
    ) {
      const activePending =
        await this.repository.findActivePendingProfileMediaByChecksum(
          ownerUserId,
          kind,
          checksumSha256,
          new Date(Date.now() - ACTIVE_PROFILE_DEDUP_WINDOW_MS),
        );
      if (activePending) {
        return this.presentReplayedProfileUpload(
          activePending,
          ownerUserId,
          kind,
          requestId,
        );
      }
    }

    if (this.profileModerationMode === "async") {
      const asset = await this.uploadImage(ownerUserId, kind, input, {
        preEncoded: encoded,
        visibility: MediaVisibility.PRIVATE,
        moderationState: "PENDING",
        moderationReason: "image:moderation_queued",
        moderatedAt: new Date(),
        ...(idempotencyKey ? { idempotencyKey } : {}),
        moderationOutbox: {
          eventType: MEDIA_IMAGE_MODERATION_EVENT,
          payload: {
            ownerUserId,
            kind,
            ...(requestId ? { requestId } : {}),
          },
        },
      });
      if (!asset.replayed) {
        this.onModerationQueued?.();
      }
      return {
        asset,
        moderationStatus: "PENDING",
        moderationQueued: true,
        warning: "Checking image...",
        ...(asset.replayed ? { replayed: true } : {}),
      };
    }

    const id = randomUUID();
    const directory = kindDirectory(kind);
    let verdict;
    try {
      verdict = await this.runSerializedSync(() => {
        if (signal?.aborted) {
          throw new Error("Upload aborted by client");
        }
        return moderator.moderateImage({
          bytes: encoded.data,
          mimeType: "image/webp",
          filename: `${id}.webp`,
          requestId,
          signal,
        });
      });
    } catch {
      if (signal?.aborted) {
        throw new AppError("REQUEST_ABORTED", "Upload aborted by client", 499);
      }
      throw new AppError(
        "MODERATION_UNAVAILABLE",
        "Moderation is temporarily unavailable. Please retry.",
        503,
      );
    }

    if (verdict.decision === "REJECTED") {
      throw new AppError(
        "CONTENT_REJECTED",
        "Image rejected because it violates content guidelines.",
        422,
        [
          {
            field: "file",
            issue: `Image violated content guidelines (score=${verdict.nsfwScore.toFixed(2)})`,
          },
        ],
      );
    }

    const isApproved = verdict.decision === "APPROVED";
    const visibility = isApproved
      ? MediaVisibility.PUBLIC
      : MediaVisibility.PRIVATE;
    const storageKey = `${isApproved ? "public" : "private"}/${directory}/${id}.webp`;
    const absolutePath = path.resolve(this.config.UPLOAD_ROOT, storageKey);
    const temporaryPath = `${absolutePath}.tmp`;
    await mkdir(path.dirname(absolutePath), { recursive: true });
    await writeFile(temporaryPath, encoded.data, { flag: "wx" });
    await rename(temporaryPath, absolutePath);

    try {
      const record = await this.repository.create({
        id,
        ownerUserId,
        kind,
        visibility,
        storageKey,
        mimeType: "image/webp",
        byteSize: encoded.info.size,
        width: encoded.info.width,
        height: encoded.info.height,
        checksumSha256,
        moderationState: isApproved ? "APPROVED" : "PENDING",
        moderationReason: isApproved
          ? null
          : `image:manual_review(score=${verdict.nsfwScore.toFixed(2)},conf=${verdict.confidence.toFixed(2)})`,
        moderatedAt: isApproved ? null : new Date(),
        ...(idempotencyKey
          ? {
              idempotency: {
                scope: UPLOAD_IDEMPOTENCY_SCOPE,
                key: idempotencyKey,
                requestHash,
                expiresAt: new Date(Date.now() + IDEMPOTENCY_TTL_MS),
              },
            }
          : {}),
      });
      return {
        asset: presentMediaAsset(record, this.config.API_PUBLIC_URL),
        moderationStatus: isApproved ? "APPROVED" : "PENDING",
        ...(isApproved ? {} : { warning: "Photo submitted for admin review." }),
      };
    } catch (error: unknown) {
      await unlink(absolutePath).catch(() => undefined);
      if (
        error instanceof MediaIdempotencyRaceError &&
        idempotencyKey &&
        this.repository.findIdempotencyRecord
      ) {
        const winning = await this.repository.findIdempotencyRecord(
          ownerUserId,
          UPLOAD_IDEMPOTENCY_SCOPE,
          idempotencyKey,
        );
        if (winning?.resourceId && winning.requestHash === requestHash) {
          const existingRecord =
            (await this.repository.findModerationStatus?.(
              winning.resourceId,
              ownerUserId,
            )) ??
            (await this.repository.findOwnedById(
              winning.resourceId,
              ownerUserId,
            ));
          if (existingRecord) {
            return this.presentReplayedProfileUpload(
              existingRecord,
              ownerUserId,
              kind,
              requestId,
            );
          }
        }
        throw new AppError(
          "IDEMPOTENCY_CONFLICT",
          "Idempotency-Key was already used for a different image",
          409,
        );
      }
      throw error;
    }
  }

  private async presentReplayedProfileUpload(
    record: MediaRecord,
    ownerUserId: string,
    kind: MediaKind,
    requestId?: string,
  ): Promise<ModeratedMediaUploadResult> {
    if (record.moderationState === "REJECTED" || record.deletedAt) {
      throw new AppError(
        "CONTENT_REJECTED",
        "Image rejected because it violates content guidelines.",
        422,
      );
    }
    if (
      record.moderationState === "APPROVED" &&
      record.visibility === MediaVisibility.PUBLIC
    ) {
      return {
        asset: presentMediaAsset(record, this.config.API_PUBLIC_URL),
        moderationStatus: "APPROVED",
        replayed: true,
      };
    }

    if (
      this.profileModerationMode === "async" &&
      record.moderationReason === "image:moderation_unavailable" &&
      this.repository.resetPendingModeration
    ) {
      const updated = await this.repository.resetPendingModeration(
        record.id,
        ownerUserId,
        MEDIA_IMAGE_MODERATION_EVENT,
        {
          ownerUserId,
          kind,
          ...(requestId ? { requestId } : {}),
        },
      );
      this.onModerationQueued?.();
      return {
        asset: presentMediaAsset(updated ?? record, this.config.API_PUBLIC_URL),
        moderationStatus: "PENDING",
        moderationQueued: true,
        warning: "Checking image...",
        replayed: true,
      };
    }

    if (
      record.moderationReason === "image:moderation_queued" ||
      record.moderationReason === "image:moderation_retrying" ||
      record.moderationReason === "image:moderation_unavailable"
    ) {
      return {
        asset: presentMediaAsset(record, this.config.API_PUBLIC_URL),
        moderationStatus: "PENDING",
        moderationQueued: true,
        warning: "Checking image...",
        replayed: true,
      };
    }

    return {
      asset: presentMediaAsset(record, this.config.API_PUBLIC_URL),
      moderationStatus: "PENDING",
      warning: "Photo submitted for admin review.",
      replayed: true,
    };
  }

  async getModerationStatus(
    mediaId: string,
    ownerUserId: string,
  ): Promise<{
    status: "APPROVED" | "QUEUED" | "MANUAL_REVIEW" | "REJECTED" | "UNAVAILABLE";
    asset?: ReturnType<typeof presentMediaAsset>;
    reason?: string;
  }> {
    if (!this.repository.findModerationStatus) {
      throw new AppError("MEDIA_NOT_FOUND", "Media not found", 404);
    }
    const record = await this.repository.findModerationStatus(
      mediaId,
      ownerUserId,
    );
    if (!record) {
      throw new AppError("MEDIA_NOT_FOUND", "Media not found", 404);
    }
    if (
      record.moderationState === "APPROVED" &&
      record.visibility === MediaVisibility.PUBLIC &&
      !record.deletedAt
    ) {
      return {
        status: "APPROVED",
        asset: presentMediaAsset(record, this.config.API_PUBLIC_URL),
      };
    }
    if (record.moderationState === "REJECTED" || record.deletedAt) {
      return {
        status: "REJECTED",
        reason: "Image rejected because it violates content guidelines.",
      };
    }
    if (record.moderationReason === "image:moderation_unavailable") {
      return {
        status: "UNAVAILABLE",
        reason: "Moderation temporarily unavailable; please retry.",
      };
    }
    if (
      record.moderationReason === "image:moderation_queued" ||
      record.moderationReason === "image:moderation_retrying"
    ) {
      return { status: "QUEUED" };
    }
    return {
      status: "MANUAL_REVIEW",
      reason: "Photo submitted for admin review.",
    };
  }

  async retryProfileModeration(
    mediaId: string,
    ownerUserId: string,
    requestId?: string,
  ): Promise<{
    status: "APPROVED" | "QUEUED" | "MANUAL_REVIEW" | "REJECTED" | "UNAVAILABLE";
    asset?: ReturnType<typeof presentMediaAsset>;
    reason?: string;
  }> {
    if (!this.repository.findModerationStatus) {
      throw new AppError("MEDIA_NOT_FOUND", "Media not found", 404);
    }
    const record = await this.repository.findModerationStatus(
      mediaId,
      ownerUserId,
    );
    if (!record) {
      throw new AppError("MEDIA_NOT_FOUND", "Media not found", 404);
    }
    if (
      record.moderationState === "APPROVED" &&
      record.visibility === MediaVisibility.PUBLIC &&
      !record.deletedAt
    ) {
      return {
        status: "APPROVED",
        asset: presentMediaAsset(record, this.config.API_PUBLIC_URL),
      };
    }
    if (record.moderationState === "REJECTED" || record.deletedAt) {
      return {
        status: "REJECTED",
        reason: "Image rejected because it violates content guidelines.",
      };
    }

    const canRetryPending =
      record.moderationReason === null ||
      record.moderationReason === "image:moderation_queued" ||
      record.moderationReason === "image:moderation_retrying" ||
      record.moderationReason === "image:moderation_unavailable";
    if (!canRetryPending) {
      return {
        status: "MANUAL_REVIEW",
        reason: "Photo submitted for admin review.",
      };
    }

    const moderator =
      this.imageModeration ?? new FailClosedImageModerationClient();
    if (moderator instanceof FailClosedImageModerationClient) {
      throw new AppError(
        "MODERATION_UNAVAILABLE",
        "Moderation is temporarily unavailable. Please retry.",
        503,
      );
    }

    if (this.repository.resetPendingModeration) {
      await this.repository.resetPendingModeration(
        record.id,
        ownerUserId,
        MEDIA_IMAGE_MODERATION_EVENT,
        {
          ownerUserId,
          kind: record.kind,
          ...(requestId ? { requestId } : {}),
        },
      );
    }
    this.onModerationQueued?.();
    return { status: "QUEUED" };
  }

  private async encodeImageForKind(
    kind: MediaKind,
    input: Buffer,
  ): Promise<{
    data: Buffer;
    info: { width: number; height: number; size: number };
  }> {
    const detected = await fileTypeFromBuffer(input);
    if (!detected || !ALLOWED_MIME_TYPES.has(detected.mime)) {
      throw new AppError(
        "UNSUPPORTED_MEDIA_TYPE",
        "Only JPEG, PNG, and WebP images are supported",
        415,
      );
    }

    const budget = KIND_BUDGETS[kind];
    if (!budget) {
      throw new AppError(
        "UNSUPPORTED_MEDIA_TYPE",
        "This media kind is not available on this endpoint",
        415,
      );
    }
    try {
      const image = sharp(input, {
        limitInputPixels: 40_000_000,
        failOn: "error",
      });
      const metadata = await image.metadata();
      if (
        !metadata.width ||
        !metadata.height ||
        metadata.width > 12_000 ||
        metadata.height > 12_000
      ) {
        throw new Error("Invalid image dimensions");
      }
      if (
        detected.mime === "image/webp" &&
        (!metadata.orientation || metadata.orientation === 1) &&
        Math.max(metadata.width, metadata.height) <= budget.maxEdge &&
        input.length <= budget.maxBytes
      ) {
        return {
          data: input,
          info: {
            width: metadata.width,
            height: metadata.height,
            size: input.length,
          },
        };
      }
      return await encodeWithinBudget(image, budget.maxEdge, budget.maxBytes);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(
        "UNSUPPORTED_MEDIA_TYPE",
        "The uploaded image is invalid",
        415,
      );
    }
  }

  private runSerializedSync<T>(task: () => Promise<T>): Promise<T> {
    const next = this.syncModerationChain.then(task, task);
    this.syncModerationChain = next.catch(() => undefined);
    return next;
  }

  /**
   * Stores an already-playable MP4 in private storage until manual admin reel
   * approval promotes it to public.
   */
  async uploadReelVideo(
    ownerUserId: string,
    tempPath: string,
  ): Promise<{ id: string; url: string | null; byteSize: number }> {
    const info = await stat(tempPath);
    if (info.size <= 0 || info.size > MAX_VIDEO_BYTES) {
      throw new AppError(
        "PAYLOAD_TOO_LARGE",
        "Video must be 10 MB or smaller",
        413,
      );
    }
    await assertMp4(tempPath);

    const id = randomUUID();
    const storageKey = `private/reels/${id}.mp4`;
    const absolutePath = path.resolve(this.config.UPLOAD_ROOT, storageKey);
    await mkdir(path.dirname(absolutePath), { recursive: true });
    await moveFile(tempPath, absolutePath);

    try {
      const record = await this.repository.create({
        id,
        ownerUserId,
        kind: MediaKind.REEL_VIDEO,
        visibility: MediaVisibility.PRIVATE,
        storageKey,
        mimeType: "video/mp4",
        byteSize: info.size,
        width: null,
        height: null,
        checksumSha256: await sha256File(absolutePath),
      });
      return {
        id: record.id,
        url: null,
        byteSize: record.byteSize,
      };
    } catch (error: unknown) {
      await unlink(absolutePath).catch(() => undefined);
      throw error;
    }
  }

  /** Admin house-ad video. MP4 only, same 10 MB cap as reels. */
  async uploadAdVideo(
    ownerUserId: string,
    input: Buffer,
  ): Promise<{ id: string; url: string; mimeType: string }> {
    if (input.length <= 0 || input.length > MAX_VIDEO_BYTES) {
      throw new AppError(
        "PAYLOAD_TOO_LARGE",
        "Video must be 10 MB or smaller",
        413,
      );
    }
    const id = randomUUID();
    const storageKey = `public/ads/${id}.mp4`;
    const absolutePath = path.resolve(this.config.UPLOAD_ROOT, storageKey);
    const temporaryPath = `${absolutePath}.tmp`;
    await mkdir(path.dirname(absolutePath), { recursive: true });
    await writeFile(temporaryPath, input, { flag: "wx" });
    try {
      await assertMp4(temporaryPath);
      await rename(temporaryPath, absolutePath);
    } catch (error: unknown) {
      await unlink(temporaryPath).catch(() => undefined);
      await unlink(absolutePath).catch(() => undefined);
      throw error;
    }
    try {
      const record = await this.repository.create({
        id,
        ownerUserId,
        kind: MediaKind.OTHER,
        visibility: MediaVisibility.PUBLIC,
        storageKey,
        mimeType: "video/mp4",
        byteSize: input.length,
        width: null,
        height: null,
        checksumSha256: createHash("sha256").update(input).digest("hex"),
      });
      return {
        id: record.id,
        url: publicMediaUrl(this.config.API_PUBLIC_URL, record.id),
        mimeType: record.mimeType,
      };
    } catch (error: unknown) {
      await unlink(absolutePath).catch(() => undefined);
      throw error;
    }
  }

  async discardUpload(mediaId: string, ownerUserId: string): Promise<void> {
    const record = await this.repository.findOwnedById(mediaId, ownerUserId);
    if (!record) return;
    const absolutePath = path.resolve(this.config.UPLOAD_ROOT, record.storageKey);
    await unlink(absolutePath).catch(() => undefined);
    await this.repository.hardDelete(mediaId).catch(() => undefined);
  }

  async readOwnedStoryImageForModeration(
    mediaId: string,
    ownerUserId: string,
  ): Promise<{ id: string; bytes: Buffer; mimeType: string; filename: string }> {
    const records = this.repository.findOwnedUnattachedStoryImages
      ? await this.repository.findOwnedUnattachedStoryImages([mediaId], ownerUserId)
      : (() => {
          return this.repository.findOwnedById(mediaId, ownerUserId).then((r) =>
            r && (r.kind === MediaKind.STORY_IMAGE || r.kind === MediaKind.POST_IMAGE)
              ? [r]
              : [],
          );
        })();
    const resolved = await records;
    const record = resolved[0];
    if (!record) {
      throw new AppError(
        "MEDIA_NOT_OWNED",
        "Story image must be an unused image owned by you",
        403,
      );
    }
    const items = await this.readRecordsBytes([record], "Story image");
    return items[0]!;
  }

  async discardStoryUpload(
    mediaId: string,
    ownerUserId: string,
  ): Promise<void> {
    if (this.repository.findOwnedUnattachedStoryImages) {
      const owned = await this.repository.findOwnedUnattachedStoryImages(
        [mediaId],
        ownerUserId,
      );
      const uploadRoot = path.resolve(this.config.UPLOAD_ROOT);
      for (const record of owned) {
        const absolutePath = path.resolve(uploadRoot, record.storageKey);
        if (absolutePath.startsWith(`${uploadRoot}${path.sep}`)) {
          await unlink(absolutePath).catch(() => undefined);
        }
        await this.repository.hardDelete(record.id).catch(() => undefined);
      }
      return;
    }
    await this.discardUpload(mediaId, ownerUserId);
  }

  async readOwnedPostImagesForModeration(
    mediaIds: string[],
    ownerUserId: string,
  ): Promise<
    Array<{ id: string; bytes: Buffer; mimeType: string; filename: string }>
  > {
    if (mediaIds.length === 0) return [];
    if (!this.repository.findOwnedUnattachedPostImages) {
      throw new AppError(
        "MEDIA_NOT_OWNED",
        "Every image must be an unused post image owned by you",
        403,
      );
    }
    const records = await this.repository.findOwnedUnattachedPostImages(
      mediaIds,
      ownerUserId,
    );
    if (records.length !== mediaIds.length) {
      throw new AppError(
        "MEDIA_NOT_OWNED",
        "Every image must be an unused post image owned by you",
        403,
      );
    }
    const byId = new Map(records.map((record) => [record.id, record]));
    const ordered = mediaIds.map((id) => {
      const record = byId.get(id);
      if (!record) {
        throw new AppError(
          "MEDIA_NOT_OWNED",
          "Every image must be an unused post image owned by you",
          403,
        );
      }
      return record;
    });
    return this.readRecordsBytes(ordered, "Uploaded image");
  }

  private async readRecordsBytes(
    records: MediaRecord[],
    label: string,
  ): Promise<
    Array<{ id: string; bytes: Buffer; mimeType: string; filename: string }>
  > {
    const uploadRoot = path.resolve(this.config.UPLOAD_ROOT);
    const items: Array<{
      id: string;
      bytes: Buffer;
      mimeType: string;
      filename: string;
    }> = [];
    for (const record of records) {
      const absolutePath = path.resolve(uploadRoot, record.storageKey);
      if (!absolutePath.startsWith(`${uploadRoot}${path.sep}`)) {
        throw new AppError("MEDIA_NOT_FOUND", "Media not found", 404);
      }
      let bytes: Buffer;
      try {
        bytes = await readFile(absolutePath);
      } catch {
        throw new AppError(
          "MEDIA_NOT_FOUND",
          `${label} file is missing; please re-upload`,
          404,
        );
      }
      items.push({
        id: record.id,
        bytes,
        mimeType: record.mimeType,
        filename: `${record.id}.webp`,
      });
    }
    return items;
  }

  async promotePostMediaToPublic(mediaIds: string[]): Promise<void> {
    if (
      mediaIds.length === 0 ||
      !this.repository.findByIds ||
      !this.repository.markPublic
    ) {
      return;
    }
    const records = await this.repository.findByIds(mediaIds);
    const uploadRoot = path.resolve(this.config.UPLOAD_ROOT);
    for (const record of records) {
      let nextKey = record.storageKey;
      if (record.storageKey.startsWith("private/")) {
        nextKey = `public/${record.storageKey.slice("private/".length)}`;
        const fromPath = path.resolve(uploadRoot, record.storageKey);
        const toPath = path.resolve(uploadRoot, nextKey);
        if (
          fromPath.startsWith(`${uploadRoot}${path.sep}`) &&
          toPath.startsWith(`${uploadRoot}${path.sep}`)
        ) {
          await mkdir(path.dirname(toPath), { recursive: true });
          await moveFile(fromPath, toPath).catch(() => undefined);
        }
      }
      if (record.visibility !== MediaVisibility.PUBLIC || nextKey !== record.storageKey) {
        await this.repository.markPublic(record.id, nextKey);
      }
    }
  }

  async discardPostUploads(
    mediaIds: string[],
    ownerUserId: string,
  ): Promise<void> {
    if (mediaIds.length === 0) return;
    if (this.repository.findOwnedUnattachedPostImages) {
      const owned = await this.repository.findOwnedUnattachedPostImages(
        mediaIds,
        ownerUserId,
      );
      const uploadRoot = path.resolve(this.config.UPLOAD_ROOT);
      for (const record of owned) {
        const absolutePath = path.resolve(uploadRoot, record.storageKey);
        if (absolutePath.startsWith(`${uploadRoot}${path.sep}`)) {
          await unlink(absolutePath).catch(() => undefined);
        }
        await this.repository.hardDelete(record.id).catch(() => undefined);
      }
      return;
    }
    for (const mediaId of mediaIds) {
      await this.discardUpload(mediaId, ownerUserId);
    }
  }

  async readPostMediaForModeration(
    mediaIds: string[],
  ): Promise<
    Array<{ id: string; bytes: Buffer; mimeType: string; filename: string }>
  > {
    if (mediaIds.length === 0 || !this.repository.findByIds) return [];
    const records = await this.repository.findByIds(mediaIds);
    const byId = new Map(records.map((record) => [record.id, record]));
    const uploadRoot = path.resolve(this.config.UPLOAD_ROOT);
    const items: Array<{
      id: string;
      bytes: Buffer;
      mimeType: string;
      filename: string;
    }> = [];
    for (const id of mediaIds) {
      const record = byId.get(id);
      if (!record) {
        throw new Error(`Post media asset ${id} missing or deleted`);
      }
      const absolutePath = path.resolve(uploadRoot, record.storageKey);
      if (!absolutePath.startsWith(`${uploadRoot}${path.sep}`)) {
        throw new Error(`Post media asset ${id} outside upload root`);
      }
      const bytes = await readFile(absolutePath);
      items.push({
        id: record.id,
        bytes,
        mimeType: record.mimeType,
        filename: `${record.id}.webp`,
      });
    }
    return items;
  }

  async discardRejectedPostMedia(
    mediaIds: string[],
    moderation?: {
      moderationState?: UgcModerationState;
      moderationReason?: string | null;
    },
  ): Promise<void> {
    if (mediaIds.length === 0 || !this.repository.findByIds) return;
    const records = await this.repository.findByIds(mediaIds);
    const uploadRoot = path.resolve(this.config.UPLOAD_ROOT);
    for (const record of records) {
      const absolutePath = path.resolve(uploadRoot, record.storageKey);
      if (absolutePath.startsWith(`${uploadRoot}${path.sep}`)) {
        await unlink(absolutePath).catch(() => undefined);
      }
    }
    if (this.repository.markPrivateDeleted) {
      await this.repository.markPrivateDeleted(mediaIds, new Date(), moderation);
    }
  }

  async resolvePublicMedia(mediaId: string): Promise<{
    absolutePath: string;
    mimeType: string;
    checksum: string | null;
  }> {
    const record = await this.repository.findPublicById(mediaId);
    if (!record) {
      throw new AppError("MEDIA_NOT_FOUND", "Media not found", 404);
    }
    const uploadRoot = path.resolve(this.config.UPLOAD_ROOT);
    const absolutePath = path.resolve(uploadRoot, record.storageKey);
    if (!absolutePath.startsWith(`${uploadRoot}${path.sep}`)) {
      throw new AppError("MEDIA_NOT_FOUND", "Media not found", 404);
    }
    return {
      absolutePath,
      mimeType: record.mimeType,
      checksum: record.checksumSha256,
    };
  }
}

async function encodeWithinBudget(
  image: ReturnType<typeof sharp>,
  maxEdge: number,
  maxBytes: number,
): Promise<{
  data: Buffer;
  info: { width: number; height: number; size: number };
}> {
  let best: {
    data: Buffer;
    info: { width: number; height: number; size: number };
  } | null = null;

  for (const edgeFactor of EDGE_FALLBACK_FACTORS) {
    const edge = Math.max(320, Math.round(maxEdge * edgeFactor));
    for (const quality of QUALITY_STEPS) {
      const result = await image
        .clone()
        .rotate()
        .resize({
          width: edge,
          height: edge,
          fit: "inside",
          withoutEnlargement: true,
        })
        .webp({ quality, effort: 3 })
        .toBuffer({ resolveWithObject: true });

      const candidate = {
        data: result.data,
        info: {
          width: result.info.width,
          height: result.info.height,
          size: result.info.size,
        },
      };

      if (!best || candidate.info.size < best.info.size) {
        best = candidate;
      }
      if (candidate.info.size <= maxBytes) {
        return candidate;
      }
    }
  }

  if (!best) {
    throw new Error("Failed to encode image");
  }
  return best;
}

function presentMediaAsset(record: MediaRecord, apiPublicUrl: string) {
  const isPrivate = record.visibility !== MediaVisibility.PUBLIC;
  return {
    id: record.id,
    kind: record.kind,
    url: isPrivate ? null : publicMediaUrl(apiPublicUrl, record.id),
    mimeType: record.mimeType,
    width: record.width,
    height: record.height,
    createdAt: record.createdAt.toISOString(),
  };
}

function publicMediaUrl(apiPublicUrl: string, mediaId: string): string {
  return `${apiPublicUrl.replace(/\/$/, "")}/api/v1/media/${mediaId}`;
}

function kindDirectory(kind: MediaKind): string {
  switch (kind) {
    case MediaKind.PROFILE_PHOTO:
      return "profiles";
    case MediaKind.COVER_PHOTO:
      return "covers";
    case MediaKind.POST_IMAGE:
      return "posts";
    case MediaKind.STORY_IMAGE:
      return "stories";
    case MediaKind.CHAT_IMAGE:
      return "chat";
    case MediaKind.REEL_VIDEO:
      return "reels";
    default:
      throw new Error(`Unsupported upload media kind: ${kind}`);
  }
}

async function assertMp4(filePath: string): Promise<void> {
  const handle = await open(filePath, "r");
  try {
    const header = Buffer.alloc(16);
    const { bytesRead } = await handle.read(header, 0, 16, 0);
    const brand = bytesRead >= 8 ? header.subarray(4, 8).toString("ascii") : "";
    if (brand !== "ftyp") {
      throw new AppError(
        "UNSUPPORTED_MEDIA_TYPE",
        "Only MP4 videos are supported",
        415,
      );
    }
  } finally {
    await handle.close();
  }
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => {
      hash.update(chunk);
    });
    stream.on("error", reject);
    stream.on("end", () => resolve());
  });
  return hash.digest("hex");
}

async function moveFile(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch {
    await copyFile(from, to);
    await unlink(from).catch(() => undefined);
  }
}

function computeMediaRequestHash(
  ownerUserId: string,
  kind: MediaKind,
  checksumSha256: string,
): string {
  return createHash("sha256")
    .update(`${ownerUserId}:${kind}:${checksumSha256}`)
    .digest("hex");
}
