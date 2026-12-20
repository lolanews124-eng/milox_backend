import type { AppConfig } from "../../../config/env.js";
import { MiloxModerationClient } from "../infrastructure/milox-moderation-client.js";

export const POST_IMAGE_MODERATION_EVENT = "post.moderate_images";
export const STORY_IMAGE_MODERATION_EVENT = "story.moderate_image";
export const MEDIA_IMAGE_MODERATION_EVENT = "media.moderate_image";

export type ImageModerationDecision =
  | "APPROVED"
  | "REJECTED"
  | "MANUAL_REVIEW";

export interface ImageModerationRequest {
  bytes: Buffer;
  mimeType: string;
  filename: string;
  requestId?: string | undefined;
}

export interface ImageModerationResult {
  decision: ImageModerationDecision;
  verdict?: string | undefined;
  confidence: number;
  nsfwScore: number;
  requestId?: string | undefined;
}

export interface ImageModerationClient {
  moderateImage(input: ImageModerationRequest): Promise<ImageModerationResult>;
}

/**
 * Thrown when the standalone moderation service is unconfigured, unreachable,
 * times out, or returns an unexpected response. Callers must fail closed.
 */
export class ModerationUnavailableError extends Error {
  constructor(message = "Moderation service is temporarily unavailable") {
    super(message);
    this.name = "ModerationUnavailableError";
  }
}

export class FailClosedImageModerationClient implements ImageModerationClient {
  async moderateImage(): Promise<ImageModerationResult> {
    throw new ModerationUnavailableError(
      "Image moderation service is not configured",
    );
  }
}

export function createImageModerationClient(
  config: Pick<
    AppConfig,
    | "MILOX_MODERATION_URL"
    | "MILOX_MODERATION_API_KEY"
    | "MILOX_MODERATION_TIMEOUT_MS"
    | "MILOX_MODERATION_POLICY"
  >,
): ImageModerationClient {
  const baseUrl = config.MILOX_MODERATION_URL?.trim();
  const apiKey = config.MILOX_MODERATION_API_KEY?.trim();
  if (!baseUrl || !apiKey) {
    return new FailClosedImageModerationClient();
  }
  return new MiloxModerationClient({
    baseUrl,
    apiKey,
    timeoutMs: config.MILOX_MODERATION_TIMEOUT_MS ?? 30_000,
    policy: config.MILOX_MODERATION_POLICY ?? "balanced",
  });
}
