import { Prisma, type PrismaClient } from "@prisma/client";

type QueryableClient = PrismaClient | Prisma.TransactionClient;

/**
 * Recomputes stored `replyCount` and `commentCount` for the given posts from
 * globally visible comments/replies so account deletions, suspensions, and
 * moderation updates never leave stale counts.
 */
export async function syncPostCommentCounts(
  client: QueryableClient,
  postIds: readonly string[],
): Promise<void> {
  const uniquePostIds = [...new Set(postIds.filter(Boolean))];
  if (uniquePostIds.length === 0) return;
  if (typeof client.$executeRaw !== "function") return;

  await client.$executeRaw`
    UPDATE "comments" AS parent
    SET "replyCount" = computed.actual_count
    FROM (
      SELECT
        c.id,
        COUNT(r.id)::int AS actual_count
      FROM "comments" c
      LEFT JOIN "comments" r
        ON r."parentId" = c.id
        AND r."depth" = 1
        AND r."deletedAt" IS NULL
        AND r."isHidden" = false
        AND r."moderationState" = 'APPROVED'
        AND EXISTS (
          SELECT 1 FROM "users" ru
          WHERE ru.id = r."authorId"
            AND ru.status = 'ACTIVE'
            AND ru."deletedAt" IS NULL
            AND ru.role = 'USER'
            AND ru."isSystemAccount" = false
        )
      WHERE c."postId" IN (${Prisma.join(uniquePostIds.map((id) => Prisma.sql`${id}::uuid`))})
        AND c."depth" = 0
      GROUP BY c.id
    ) AS computed
    WHERE parent.id = computed.id
      AND parent."replyCount" IS DISTINCT FROM computed.actual_count
  `;

  await client.$executeRaw`
    UPDATE "posts" AS po
    SET "commentCount" = computed.actual_count
    FROM (
      SELECT
        p.id,
        COUNT(c.id)::int AS actual_count
      FROM "posts" p
      LEFT JOIN "comments" c
        ON c."postId" = p.id
        AND c."deletedAt" IS NULL
        AND c."isHidden" = false
        AND c."moderationState" = 'APPROVED'
        AND EXISTS (
          SELECT 1 FROM "users" u
          WHERE u.id = c."authorId"
            AND u.status = 'ACTIVE'
            AND u."deletedAt" IS NULL
            AND u.role = 'USER'
            AND u."isSystemAccount" = false
        )
        AND (
          c."parentId" IS NULL
          OR EXISTS (
            SELECT 1 FROM "comments" par
            JOIN "users" pu ON pu.id = par."authorId"
            WHERE par.id = c."parentId"
              AND par."deletedAt" IS NULL
              AND par."isHidden" = false
              AND par."moderationState" = 'APPROVED'
              AND pu.status = 'ACTIVE'
              AND pu."deletedAt" IS NULL
              AND pu.role = 'USER'
              AND pu."isSystemAccount" = false
          )
        )
      WHERE p.id IN (${Prisma.join(uniquePostIds.map((id) => Prisma.sql`${id}::uuid`))})
      GROUP BY p.id
    ) AS computed
    WHERE po.id = computed.id
      AND po."commentCount" IS DISTINCT FROM computed.actual_count
  `;
}

/**
 * Recomputes `commentCount` / `replyCount` for every post where `userId`
 * authored a comment or authored a parent comment with replies.
 */
export async function syncCommentCountsForUser(
  client: QueryableClient,
  userId: string,
): Promise<void> {
  if (
    typeof client.$queryRaw !== "function" ||
    typeof client.$executeRaw !== "function"
  ) {
    return;
  }

  const rows = await client.$queryRaw<Array<{ postId: string }>>`
    SELECT DISTINCT c."postId"::text AS "postId"
    FROM "comments" c
    LEFT JOIN "comments" par ON par.id = c."parentId"
    WHERE c."authorId" = ${userId}::uuid
       OR par."authorId" = ${userId}::uuid
  `;
  if (rows.length === 0) return;
  await syncPostCommentCounts(
    client,
    rows.map((row) => row.postId),
  );
}
