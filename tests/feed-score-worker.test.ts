import type { PrismaClient } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../src/config/env.js";
import { FeedScoreWorker } from "../src/jobs/feed/feed-score-worker.js";

describe("FeedScoreWorker", () => {
  it("recomputes active scores and clears ineligible posts", async () => {
    const executeRawUnsafe = vi.fn().mockResolvedValue(1);
    const queryRawUnsafe = vi.fn().mockResolvedValue([
      { id: "a04189bc-c1f2-4da2-bef8-c8289b5ad4a1", score: 1.25 },
    ]);
    const findMany = vi
      .fn()
      .mockResolvedValueOnce([{ id: "a04189bc-c1f2-4da2-bef8-c8289b5ad4a1" }]);
    const database = {
      post: { findMany },
      $queryRawUnsafe: queryRawUnsafe,
      $executeRawUnsafe: executeRawUnsafe,
    } as unknown as PrismaClient;
    const worker = new FeedScoreWorker(database, {
      FEED_SCORE_POLL_MS: 300_000,
    } as AppConfig);

    await worker.tick();

    expect(findMany).toHaveBeenCalled();
    expect(queryRawUnsafe).toHaveBeenCalledTimes(1);
    expect(String(queryRawUnsafe.mock.calls[0]?.[0])).toContain(
      "a04189bc-c1f2-4da2-bef8-c8289b5ad4a1",
    );
    expect(executeRawUnsafe).toHaveBeenCalledTimes(2);
    expect(String(executeRawUnsafe.mock.calls[0]?.[0])).toContain(
      "a04189bc-c1f2-4da2-bef8-c8289b5ad4a1",
    );
  });
});
