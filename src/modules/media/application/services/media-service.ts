import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, open, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { MediaKind, MediaVisibility, type UgcModerationState } from "@prisma/client";
import { fileTypeFromBuffer } from "file-type";
import sharp from "sharp";

import type { AppConfig } from "../../../../config/env.js";
import { AppError } from "../../../../shared/errors/app-error.js";
import { MediaIdempotencyRaceError } from "../../infrastructure/prisma-media-repository.js";
import type { MediaRecord, MediaRepository } from "../ports/media-repository.js";

const UPLOAD_IDEMPOTENCY_SCOPE = "media.upload";
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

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

export class MediaService {
  constructor(
    private readonly repository: MediaRepository,
    private readonly config: AppConfig,
  ) {}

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
        const record = await this.repository.findOwnedById(
          existing.resourceId,
          ownerUserId,
        );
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
          const record = await this.repository.findOwnedById(
            winning.resourceId,
            ownerUserId,
          );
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

  async assertOwnedUnattachedStoryImage(
    mediaId: string,
    ownerUserId: string,
  ): Promise<void> {
    const records = this.repository.findOwnedUnattachedStoryImages
      ? await this.repository.findOwnedUnattachedStoryImages([mediaId], ownerUserId)
      : await this.repository.findOwnedById(mediaId, ownerUserId).then((r) =>
          r && (r.kind === MediaKind.STORY_IMAGE || r.kind === MediaKind.POST_IMAGE)
            ? [r]
            : [],
        );
    if (!records[0]) {
      throw new AppError(
        "MEDIA_NOT_OWNED",
        "Story image must be an unused image owned by you",
        403,
      );
    }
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

  async assertOwnedUnattachedPostImages(
    mediaIds: string[],
    ownerUserId: string,
  ): Promise<void> {
    if (mediaIds.length === 0) return;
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
