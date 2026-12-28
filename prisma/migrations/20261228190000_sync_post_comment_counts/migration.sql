-- Reconcile existing stale comment/reply counts so deleted, suspended,
-- hidden, or pending-moderation authors/comments are excluded cleanly
-- without deleting or altering any comment rows or unrelated post data.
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
  WHERE c."depth" = 0
  GROUP BY c.id
) AS computed
WHERE parent.id = computed.id
  AND parent."replyCount" IS DISTINCT FROM computed.actual_count;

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
  GROUP BY p.id
) AS computed
WHERE po.id = computed.id
  AND po."commentCount" IS DISTINCT FROM computed.actual_count;
