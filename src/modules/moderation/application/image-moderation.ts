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
  signal?: AbortSignal | undefined;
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
 * Coordinates image moderation requests so at most one inference hits
 * milox_moderation at a time on CPU-limited hosts, while letting interactive
 * uploads (`high`) jump ahead of background queue items (`background`).
 */
export class ModerationGate {
  private active = false;
  private readonly highWaiters: Array<() => void> = [];
  private readonly backgroundWaiters: Array<() => void> = [];

  async run<T>(
    priority: "high" | "background",
    task: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) {
      throw new DOMException("Moderation wait aborted", "AbortError");
    }
    await this.acquire(priority, signal);
    try {
      return await task();
    } finally {
      this.release();
    }
  }

  private acquire(
    priority: "high" | "background",
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.active) {
      this.active = true;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const queue =
        priority === "high" ? this.highWaiters : this.backgroundWaiters;
      const entry = () => {
        if (signal && onAbort) {
          signal.removeEventListener("abort", onAbort);
        }
        resolve();
      };
      const onAbort = signal
        ? () => {
            const index = queue.indexOf(entry);
            if (index >= 0) queue.splice(index, 1);
            reject(new DOMException("Moderation wait aborted", "AbortError"));
          }
        : undefined;
      if (signal && onAbort) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      queue.push(entry);
    });
  }

  private release(): void {
    const next = this.highWaiters.shift() ?? this.backgroundWaiters.shift();
    if (next) {
      next();
      return;
    }
    this.active = false;
  }
}

export function createGatedImageModerationClient(
  client: ImageModerationClient,
  gate: ModerationGate,
  priority: "high" | "background",
): ImageModerationClient {
  if (client instanceof FailClosedImageModerationClient) {
    return client;
  }
  return {
    moderateImage(input: ImageModerationRequest): Promise<ImageModerationResult> {
      return gate.run(priority, () => client.moderateImage(input), input.signal);
    },
  };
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
  moderateImage(): Promise<ImageModerationResult> {
    return Promise.reject(
      new ModerationUnavailableError("Image moderation service is not configured"),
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
