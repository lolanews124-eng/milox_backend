import {
  ModerationUnavailableError,
  type ImageModerationClient,
  type ImageModerationDecision,
  type ImageModerationRequest,
  type ImageModerationResult,
} from "../application/image-moderation.js";

const VALID_DECISIONS = new Set<ImageModerationDecision>([
  "APPROVED",
  "REJECTED",
  "MANUAL_REVIEW",
]);

export interface MiloxModerationClientOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
  policy: "strict" | "balanced" | "lenient";
}

/**
 * Server-side HTTP client for the standalone milox_moderation Go gateway.
 * Fails closed (throws ModerationUnavailableError) on any transport, timeout,
 * authentication, HTTP error, or malformed response.
 */
export class MiloxModerationClient implements ImageModerationClient {
  private readonly endpointUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly policy: "strict" | "balanced" | "lenient";

  constructor(options: MiloxModerationClientOptions) {
    this.endpointUrl = `${options.baseUrl.replace(/\/+$/, "")}/api/v1/moderate/image`;
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs;
    this.policy = options.policy;
  }

  async moderateImage(
    input: ImageModerationRequest,
  ): Promise<ImageModerationResult> {
    if (!this.apiKey || input.bytes.length === 0) {
      throw new ModerationUnavailableError(
        "Missing image payload or moderation credentials",
      );
    }

    const form = new FormData();
    const copy = new Uint8Array(input.bytes.byteLength);
    copy.set(input.bytes);
    form.append("file", new Blob([copy], { type: input.mimeType }), input.filename);
    form.append("policy", this.policy);

    let response: Response;
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = input.signal
      ? AbortSignal.any([timeoutSignal, input.signal])
      : timeoutSignal;
    try {
      response = await fetch(this.endpointUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          ...(input.requestId ? { "X-Request-ID": input.requestId } : {}),
        },
        body: form,
        signal,
      });
    } catch {
      throw new ModerationUnavailableError(
        "Image moderation request failed or timed out",
      );
    }

    if (!response.ok) {
      throw new ModerationUnavailableError(
        `Image moderation returned status ${response.status}`,
      );
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new ModerationUnavailableError(
        "Image moderation returned invalid JSON",
      );
    }

    return parseModerationResponse(payload);
  }
}

function parseModerationResponse(payload: unknown): ImageModerationResult {
  if (!payload || typeof payload !== "object") {
    throw new ModerationUnavailableError(
      "Image moderation returned an empty response",
    );
  }

  const record = payload as Record<string, unknown>;
  const decision = record.decision;
  if (
    typeof decision !== "string" ||
    !VALID_DECISIONS.has(decision as ImageModerationDecision)
  ) {
    throw new ModerationUnavailableError(
      "Image moderation returned an unrecognized decision",
    );
  }

  const confidence = record.confidence;
  const nsfwScore = record.nsfwScore;
  if (
    typeof confidence !== "number" ||
    !Number.isFinite(confidence) ||
    typeof nsfwScore !== "number" ||
    !Number.isFinite(nsfwScore)
  ) {
    throw new ModerationUnavailableError(
      "Image moderation response is missing confidence scores",
    );
  }

  return {
    decision: decision as ImageModerationDecision,
    ...(typeof record.verdict === "string" ? { verdict: record.verdict } : {}),
    confidence,
    nsfwScore,
    ...(typeof record.requestId === "string"
      ? { requestId: record.requestId }
      : {}),
  };
}
