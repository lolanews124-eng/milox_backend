import type { PrismaClient } from "@prisma/client";

import type { AppConfig } from "../../config/env.js";
import {
  FEED_TRENDING_WINDOW_DAYS,
  FEED_FOLLOWER_BOOST_CAP,
  FEED_FOLLOWER_BOOST_REF,
} from "../../modules/feed/application/services/feed-scoring.js";

/**
 * Recomputes posts.trendingScore used by Trending + Suggested + Following-hot.
 *
 * Viral signals (likes/comments/followers exclude automated accounts so bots
 * cannot inflate public popularity rankings). Displayed denormalized counts on
 * posts/users may include bots; trendingScore stays organic-only:
 * - organic likes, organic comments×2.5, shares×3, saves×2.5, soft views
 * - velocity (engagement density while young)
 * - engagement-rate boost / low-rate high-view penalty
 * - organic author follower boost (capped)
 * - light quality boost (caption or media)
 * - time decay
 */

const SCORE_BATCH_SIZE = 40;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Organic-only signals — bots must not move trendingScore. */
const ORGANIC_LIKES = `COALESCE(likes.organic_likes, 0)`;
const ORGANIC_COMMENTS = `COALESCE(comments.organic_comments, 0)`;
const ORGANIC_FOLLOWERS = `COALESCE(followers.organic_followers, 0)`;

function sqlUuidList(ids: string[]): string {
  for (const id of ids) {
    if (!UUID_RE.test(id)) {
      throw new Error("Feed score batch contained a non-UUID post id");
    }
  }
  return ids.map((id) => `'${id}'`).join(", ");
}

function sqlScoreValues(
  rows: Array<{ id: string; score: number | string }>,
): string {
  return rows
    .map((row) => {
      if (!UUID_RE.test(row.id)) {
        throw new Error("Feed score batch contained a non-UUID post id");
      }
      const score = Number(row.score);
      if (!Number.isFinite(score)) {
        throw new Error("Feed score batch contained a non-finite score");
      }
      return `('${row.id}'::uuid, ${score}::double precision)`;
    })
    .join(", ");
}

export class FeedScoreWorker {
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(
    private readonly database: PrismaClient,
    private readonly config: AppConfig,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch(() => undefined);
    }, this.config.FEED_SCORE_POLL_MS);
    this.timer.unref();
    // Delay first heavy UPDATE so boot/admin traffic is not competing with it.
    const warm = setTimeout(() => {
      void this.tick().catch(() => undefined);
    }, Math.min(60_000, this.config.FEED_SCORE_POLL_MS));
    warm.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const cutoff = new Date(
        Date.now() - FEED_TRENDING_WINDOW_DAYS * 24 * 60 * 60 * 1000,
      );
      let cursor: string | undefined;
      for (;;) {
        const batch = await this.database.post.findMany({
          where: {
            deletedAt: null,
            isHidden: false,
            createdAt: { gte: cutoff },
          },
          select: { id: true },
          orderBy: { id: "asc" },
          take: SCORE_BATCH_SIZE,
          ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
        });
        if (batch.length === 0) break;
        await this.recomputeBatch(batch.map((row) => row.id));
        cursor = batch[batch.length - 1]?.id;
        if (!cursor || batch.length < SCORE_BATCH_SIZE) break;
      }
      await this.database.$executeRawUnsafe(
        `
        UPDATE posts
        SET "trendingScore" = 0
        WHERE "trendingScore" <> 0
          AND (
            "deletedAt" IS NOT NULL
            OR "isHidden" = TRUE
            OR "createdAt" < NOW() - INTERVAL '${FEED_TRENDING_WINDOW_DAYS} days'
          )
        `,
      );
    } finally {
      this.running = false;
    }
  }

  private async recomputeBatch(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    // Score in a read first so like/save/comment writes are not blocked for
    // the whole aggregation. The following UPDATE only assigns the numbers.
    const scored = await this.database.$queryRawUnsafe<
      Array<{ id: string; score: number | string }>
    >(
      `
        SELECT
          p.id,
          GREATEST(
          (
            (
              ${ORGANIC_LIKES}
              + (${ORGANIC_COMMENTS} * 2.5)
              + (p."shareCount" * 3.0)
              + (p."saveCount" * 2.5)
              + LEAST(LN(p."viewCount" + 1.0) * 8.0, p."viewCount" * 0.08)
            )
            * (
              CASE
                WHEN (
                  (
                    ${ORGANIC_LIKES}
                    + (${ORGANIC_COMMENTS} * 2.5)
                    + (p."shareCount" * 3.0)
                    + (p."saveCount" * 2.5)
                  ) / (
                    (EXTRACT(EPOCH FROM (NOW() - p."createdAt")) / 3600.0) + 2.0
                  )
                ) >= 8.0
                  AND p."createdAt" >= NOW() - INTERVAL '6 hours'
                  THEN 1.28
                WHEN (
                  (
                    ${ORGANIC_LIKES}
                    + (${ORGANIC_COMMENTS} * 2.5)
                    + (p."shareCount" * 3.0)
                    + (p."saveCount" * 2.5)
                  ) / (
                    (EXTRACT(EPOCH FROM (NOW() - p."createdAt")) / 3600.0) + 2.0
                  )
                ) >= 3.0
                  AND p."createdAt" >= NOW() - INTERVAL '24 hours'
                  THEN 1.14
                ELSE 1.0
              END
            )
            * (
              CASE
                WHEN p."viewCount" >= 100
                  AND p."createdAt" >= NOW() - INTERVAL '24 hours'
                  THEN 1.22
                WHEN p."viewCount" >= 50
                  AND p."createdAt" >= NOW() - INTERVAL '12 hours'
                  THEN 1.14
                WHEN p."viewCount" >= 20
                  AND p."createdAt" >= NOW() - INTERVAL '6 hours'
                  THEN 1.08
                ELSE 1.0
              END
            )
            * (
              CASE
                WHEN p."viewCount" >= 10
                  AND (
                    (${ORGANIC_LIKES} + (${ORGANIC_COMMENTS} * 2.5))
                    / GREATEST(p."viewCount", 1)::float
                  ) >= 0.08
                  THEN 1.15
                WHEN p."viewCount" >= 80
                  AND (
                    (${ORGANIC_LIKES} + (${ORGANIC_COMMENTS} * 2.5))
                    / GREATEST(p."viewCount", 1)::float
                  ) < 0.02
                  THEN 0.55
                WHEN p."viewCount" >= 40
                  AND (
                    (${ORGANIC_LIKES} + (${ORGANIC_COMMENTS} * 2.5))
                    / GREATEST(p."viewCount", 1)::float
                  ) < 0.03
                  THEN 0.75
                ELSE 1.0
              END
            )
            * (
              CASE
                WHEN EXISTS (
                  SELECT 1 FROM post_media pm WHERE pm."postId" = p.id
                )
                  OR COALESCE(LENGTH(TRIM(p.body)), 0) >= 24
                  THEN 1.06
                WHEN COALESCE(LENGTH(TRIM(p.body)), 0) = 0
                  AND NOT EXISTS (
                    SELECT 1 FROM post_media pm WHERE pm."postId" = p.id
                  )
                  THEN 0.9
                ELSE 1.0
              END
            )
            * (
              1.0 + ${FEED_FOLLOWER_BOOST_CAP} * LEAST(
                LN(GREATEST(${ORGANIC_FOLLOWERS}, 0) + 1.0)
                  / LN(${FEED_FOLLOWER_BOOST_REF} + 1.0),
                1.0
              )
            )
          ) / POWER(
              (EXTRACT(EPOCH FROM (NOW() - p."createdAt")) / 3600.0) + 2.0,
              1.32
            ),
          CASE
            WHEN p."createdAt" >= NOW() - INTERVAL '12 hours'
              THEN 0.35 * (
                1.0 + ${FEED_FOLLOWER_BOOST_CAP} * 0.5 * LEAST(
                  LN(GREATEST(${ORGANIC_FOLLOWERS}, 0) + 1.0)
                    / LN(${FEED_FOLLOWER_BOOST_REF} + 1.0),
                  1.0
                )
              )
            WHEN p."createdAt" >= NOW() - INTERVAL '48 hours'
              THEN 0.15 * (
                1.0 + ${FEED_FOLLOWER_BOOST_CAP} * 0.5 * LEAST(
                  LN(GREATEST(${ORGANIC_FOLLOWERS}, 0) + 1.0)
                    / LN(${FEED_FOLLOWER_BOOST_REF} + 1.0),
                  1.0
                )
              )
            ELSE 0
          END
        ) AS score
        FROM posts AS p
        INNER JOIN users AS u ON u.id = p."authorId"
        LEFT JOIN LATERAL (
          SELECT COUNT(*)::float AS organic_likes
          FROM post_likes pl
          INNER JOIN users bu ON bu.id = pl."userId"
          WHERE pl."postId" = p.id AND bu."isAutomatedAccount" = false
        ) likes ON TRUE
        LEFT JOIN LATERAL (
          SELECT COUNT(*)::float AS organic_comments
          FROM comments c
          INNER JOIN users cu ON cu.id = c."authorId"
          WHERE c."postId" = p.id
            AND c."deletedAt" IS NULL
            AND cu."isAutomatedAccount" = false
        ) comments ON TRUE
        LEFT JOIN LATERAL (
          SELECT COUNT(*)::float AS organic_followers
          FROM follows f
          INNER JOIN users fu ON fu.id = f."followerId"
          WHERE f."followeeId" = u.id
            AND f.status = 'ACTIVE'
            AND fu."isAutomatedAccount" = false
        ) followers ON TRUE
        WHERE p."deletedAt" IS NULL
          AND p."isHidden" = FALSE
          AND p.id IN (${sqlUuidList(ids)})
        `,
    );
    if (scored.length === 0) return;
    await this.database.$executeRawUnsafe(
      `
        UPDATE posts AS p
        SET "trendingScore" = v.score
        FROM (VALUES ${sqlScoreValues(scored)}) AS v(id, score)
        WHERE p.id = v.id
          AND p."deletedAt" IS NULL
          AND p."isHidden" = FALSE
        `,
    );
  }
}
