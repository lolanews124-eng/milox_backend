import { copyFile, mkdir, rename, unlink } from "node:fs/promises";
import path from "node:path";

import {
  MediaKind,
  MediaVisibility,
  OutboxStatus,
  PostKind,
  UgcModerationState,
  UserStatus,
  type PrismaClient,
} from "@prisma/client";

import { AppError } from "../../../shared/errors/app-error.js";
import { syncPostCommentCounts } from "../../comments/infrastructure/comment-count-sync.js";

export async function listPendingUgc(
  database: PrismaClient,
  input: { limit?: number; offset?: number },
) {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
  const offset = Math.max(input.offset ?? 0, 0);
  const pendingFilter = {
    moderationState: UgcModerationState.PENDING,
    deletedAt: null,
    OR: [
      { moderationReason: null },
      { moderationReason: { not: "image:moderation_queued" } },
    ],
  };

  const [
    posts,
    comments,
    bios,
    stories,
    profilePhotos,
    postTotal,
    commentTotal,
    bioTotal,
    storyTotal,
    profilePhotoTotal,
  ] = await Promise.all([
    database.post.findMany({
      where: pendingFilter,
      orderBy: { createdAt: "desc" },
      take: limit,
      skip: offset,
      select: {
        id: true,
        body: true,
        moderationReason: true,
        moderatedAt: true,
        createdAt: true,
        author: { select: { id: true, username: true } },
        media: {
          orderBy: { sortOrder: "asc" },
          take: 4,
          select: {
            mediaAsset: { select: { id: true, mimeType: true } },
          },
        },
      },
    }),
    database.comment.findMany({
      where: pendingFilter,
      orderBy: { createdAt: "desc" },
      take: limit,
      skip: offset,
      select: {
        id: true,
        body: true,
        postId: true,
        moderationReason: true,
        moderatedAt: true,
        createdAt: true,
        author: { select: { id: true, username: true } },
      },
    }),
    database.user.findMany({
      where: {
        bioModerationState: UgcModerationState.PENDING,
        deletedAt: null,
      },
      orderBy: { updatedAt: "desc" },
      take: limit,
      skip: offset,
      select: {
        id: true,
        username: true,
        bio: true,
        websiteUrl: true,
        bioModerationReason: true,
        bioModeratedAt: true,
        updatedAt: true,
      },
    }),
    database.story.findMany({
      where: pendingFilter,
      orderBy: { createdAt: "desc" },
      take: limit,
      skip: offset,
      select: {
        id: true,
        caption: true,
        moderationReason: true,
        moderatedAt: true,
        createdAt: true,
        author: { select: { id: true, username: true } },
        mediaAsset: { select: { id: true, mimeType: true } },
      },
    }),
    database.mediaAsset.findMany({
      where: {
        ...pendingFilter,
        kind: { in: [MediaKind.PROFILE_PHOTO, MediaKind.COVER_PHOTO] },
      },
      orderBy: { createdAt: "desc" },
      take: limit,
      skip: offset,
      select: {
        id: true,
        kind: true,
        mimeType: true,
        moderationReason: true,
        moderatedAt: true,
        createdAt: true,
        owner: { select: { id: true, username: true } },
      },
    }),
    database.post.count({ where: pendingFilter }),
    database.comment.count({ where: pendingFilter }),
    database.user.count({
      where: {
        bioModerationState: UgcModerationState.PENDING,
        deletedAt: null,
      },
    }),
    database.story.count({ where: pendingFilter }),
    database.mediaAsset.count({
      where: {
        ...pendingFilter,
        kind: { in: [MediaKind.PROFILE_PHOTO, MediaKind.COVER_PHOTO] },
      },
    }),
  ]);

  return {
    totals: {
      posts: postTotal,
      comments: commentTotal,
      bios: bioTotal,
      stories: storyTotal,
      profilePhotos: profilePhotoTotal,
    },
    posts: posts.map((post) => ({
      id: post.id,
      body: post.body,
      moderationReason: post.moderationReason,
      moderatedAt: post.moderatedAt,
      createdAt: post.createdAt,
      author: post.author,
      media: post.media.map((row) => ({
        id: row.mediaAsset.id,
        mimeType: row.mediaAsset.mimeType,
      })),
    })),
    comments,
    bios,
    stories: stories.map((story) => ({
      id: story.id,
      caption: story.caption,
      moderationReason: story.moderationReason,
      moderatedAt: story.moderatedAt,
      createdAt: story.createdAt,
      author: story.author,
      media: [{ id: story.mediaAsset.id, mimeType: story.mediaAsset.mimeType }],
    })),
    profilePhotos: profilePhotos.map((asset) => ({
      id: asset.id,
      kind: asset.kind,
      moderationReason: asset.moderationReason,
      moderatedAt: asset.moderatedAt,
      createdAt: asset.createdAt,
      owner: asset.owner,
      media: [{ id: asset.id, mimeType: asset.mimeType }],
    })),
    limit,
    offset,
  };
}

export async function resolveUgcReview(
  database: PrismaClient,
  input: {
    actorUserId: string;
    resourceType: "post" | "comment" | "bio" | "story" | "profile_photo";
    resourceId: string;
    action: "approve" | "reject" | "remove";
  },
  uploadRoot?: string,
) {
  const now = new Date();
  const state =
    input.action === "approve"
      ? UgcModerationState.APPROVED
      : input.action === "reject"
        ? UgcModerationState.REJECTED
        : UgcModerationState.REMOVED;
  const resolvedRoot = uploadRoot ? path.resolve(uploadRoot) : null;

  if (input.resourceType === "post") {
    const postAttachments = await database.postMedia.findMany({
      where: { postId: input.resourceId },
      select: {
        mediaAsset: {
          select: { id: true, storageKey: true, visibility: true },
        },
      },
    });
    const updated = await database.post.updateMany({
      where: { id: input.resourceId, deletedAt: null },
      data: {
        moderationState: state,
        moderatedAt: now,
        isHidden: state !== UgcModerationState.APPROVED,
        ...(input.action === "remove" ? { deletedAt: now } : {}),
        moderationReason:
          input.action === "approve" ? null : `admin:${input.action}`,
      },
    });
    if (updated.count === 0) {
      throw new AppError("NOT_FOUND", "Post not found", 404);
    }

    const assets = postAttachments.map((row) => row.mediaAsset);
    if (input.action === "approve") {
      await promoteMediaAssetsToPublic(database, assets, resolvedRoot, now);
    } else {
      await discardMediaAssets(database, assets, resolvedRoot, state, now);
    }

    await database.auditLog.create({
      data: {
        actorType: "ADMIN",
        actorUserId: input.actorUserId,
        action: `ugc.post.${input.action}`,
        resourceType: "post",
        resourceId: input.resourceId,
        metadata: { state },
      },
    });
    return { ok: true as const, state };
  }

  if (input.resourceType === "story") {
    const story = await database.story.findFirst({
      where: { id: input.resourceId, deletedAt: null },
      select: {
        id: true,
        expiresAt: true,
        mediaAsset: {
          select: { id: true, storageKey: true, visibility: true },
        },
      },
    });
    if (!story) {
      throw new AppError("NOT_FOUND", "Story not found", 404);
    }
    if (input.action === "approve" && story.expiresAt <= now) {
      await database.story.updateMany({
        where: { id: input.resourceId, deletedAt: null },
        data: {
          moderationState: UgcModerationState.REJECTED,
          isHidden: true,
          deletedAt: now,
          moderatedAt: now,
          moderationReason: "story:expired_while_pending",
        },
      });
      await discardMediaAssets(
        database,
        [story.mediaAsset],
        resolvedRoot,
        UgcModerationState.REJECTED,
        now,
        "story:expired_while_pending",
      );
      throw new AppError(
        "STORY_EXPIRED",
        "This story expired while pending review and cannot be published",
        422,
      );
    }
    await database.story.updateMany({
      where: { id: input.resourceId, deletedAt: null },
      data: {
        moderationState: state,
        moderatedAt: now,
        isHidden: state !== UgcModerationState.APPROVED,
        ...(input.action !== "approve" ? { deletedAt: now } : {}),
        moderationReason:
          input.action === "approve" ? null : `admin:${input.action}`,
      },
    });

    if (input.action === "approve") {
      await promoteMediaAssetsToPublic(
        database,
        [story.mediaAsset],
        resolvedRoot,
        now,
      );
    } else {
      await discardMediaAssets(
        database,
        [story.mediaAsset],
        resolvedRoot,
        state,
        now,
      );
    }

    await database.auditLog.create({
      data: {
        actorType: "ADMIN",
        actorUserId: input.actorUserId,
        action: `ugc.story.${input.action}`,
        resourceType: "story",
        resourceId: input.resourceId,
        metadata: { state },
      },
    });
    return { ok: true as const, state };
  }

  if (input.resourceType === "profile_photo") {
    const asset = await database.mediaAsset.findFirst({
      where: {
        id: input.resourceId,
        deletedAt: null,
        kind: { in: [MediaKind.PROFILE_PHOTO, MediaKind.COVER_PHOTO] },
      },
      select: {
        id: true,
        ownerUserId: true,
        kind: true,
        storageKey: true,
        visibility: true,
      },
    });
    if (!asset) {
      throw new AppError("NOT_FOUND", "Photo not found", 404);
    }

    if (input.action === "approve") {
      await promoteMediaAssetsToPublic(database, [asset], resolvedRoot, now);
      if (asset.ownerUserId) {
        const owner = await database.user.findFirst({
          where: {
            id: asset.ownerUserId,
            deletedAt: null,
            status: UserStatus.ACTIVE,
          },
          select: { id: true },
        });
        if (owner) {
          const isProfilePhoto = asset.kind === MediaKind.PROFILE_PHOTO;
          await database.$transaction(async (tx) => {
            await tx.user.update({
              where: { id: owner.id },
              data: isProfilePhoto
                ? { profilePhotoMediaId: asset.id }
                : { coverPhotoMediaId: asset.id },
            });
            const created = await tx.post.create({
              data: {
                authorId: owner.id,
                kind: isProfilePhoto
                  ? PostKind.PROFILE_PHOTO_UPDATE
                  : PostKind.COVER_PHOTO_UPDATE,
                body: null,
                media: { create: [{ mediaAssetId: asset.id, sortOrder: 0 }] },
              },
              select: { id: true },
            });
            await tx.user.update({
              where: { id: owner.id },
              data: { postCount: { increment: 1 } },
            });
            await tx.outboxEvent.create({
              data: {
                eventType: "post.created",
                aggregateType: "post",
                aggregateId: created.id,
                payload: { postId: created.id, authorId: owner.id },
                status: OutboxStatus.PENDING,
              },
            });
          });
        }
      }
    } else {
      await discardMediaAssets(database, [asset], resolvedRoot, state, now, `admin:${input.action}`);
    }

    await database.auditLog.create({
      data: {
        actorType: "ADMIN",
        actorUserId: input.actorUserId,
        action: `ugc.profile_photo.${input.action}`,
        resourceType: "media_asset",
        resourceId: input.resourceId,
        metadata: { state, kind: asset.kind },
      },
    });
    return { ok: true as const, state };
  }

  if (input.resourceType === "comment") {
    const target = await database.comment.findFirst({
      where: { id: input.resourceId, deletedAt: null },
      select: { postId: true },
    });
    if (!target) {
      throw new AppError("NOT_FOUND", "Comment not found", 404);
    }
    await database.$transaction(async (transaction) => {
      await transaction.comment.updateMany({
        where: { id: input.resourceId, deletedAt: null },
        data: {
          moderationState: state,
          moderatedAt: now,
          isHidden: state !== UgcModerationState.APPROVED,
          ...(input.action === "remove" ? { deletedAt: now, isHidden: true } : {}),
          moderationReason:
            input.action === "approve" ? null : `admin:${input.action}`,
        },
      });
      await syncPostCommentCounts(transaction, [target.postId]);
    });
    await database.auditLog.create({
      data: {
        actorType: "ADMIN",
        actorUserId: input.actorUserId,
        action: `ugc.comment.${input.action}`,
        resourceType: "comment",
        resourceId: input.resourceId,
        metadata: { state },
      },
    });
    return { ok: true as const, state };
  }

  const updated = await database.user.updateMany({
    where: { id: input.resourceId, deletedAt: null },
    data: {
      bioModerationState: state,
      bioModeratedAt: now,
      bioModerationReason:
        input.action === "approve" ? null : `admin:${input.action}`,
      ...(input.action === "remove" ? { bio: null, websiteUrl: null } : {}),
    },
  });
  if (updated.count === 0) {
    throw new AppError("NOT_FOUND", "User not found", 404);
  }
  await database.auditLog.create({
    data: {
      actorType: "ADMIN",
      actorUserId: input.actorUserId,
      action: `ugc.bio.${input.action}`,
      resourceType: "user",
      resourceId: input.resourceId,
      metadata: { state },
    },
  });
  return { ok: true as const, state };
}

async function promoteMediaAssetsToPublic(
  database: PrismaClient,
  assets: Array<{ id: string; storageKey: string; visibility: MediaVisibility }>,
  resolvedRoot: string | null,
  now: Date,
): Promise<void> {
  for (const mediaAsset of assets) {
    let nextKey = mediaAsset.storageKey;
    if (resolvedRoot && mediaAsset.storageKey.startsWith("private/")) {
      nextKey = `public/${mediaAsset.storageKey.slice("private/".length)}`;
      const fromPath = path.resolve(resolvedRoot, mediaAsset.storageKey);
      const toPath = path.resolve(resolvedRoot, nextKey);
      if (
        fromPath.startsWith(`${resolvedRoot}${path.sep}`) &&
        toPath.startsWith(`${resolvedRoot}${path.sep}`)
      ) {
        await mkdir(path.dirname(toPath), { recursive: true });
        await moveMediaFile(fromPath, toPath).catch(() => undefined);
      }
    }
    await database.mediaAsset.updateMany({
      where: { id: mediaAsset.id },
      data: {
        visibility: MediaVisibility.PUBLIC,
        storageKey: nextKey,
        moderationState: UgcModerationState.APPROVED,
        moderatedAt: now,
        moderationReason: null,
      },
    });
  }
}

async function discardMediaAssets(
  database: PrismaClient,
  assets: Array<{ id: string; storageKey: string }>,
  resolvedRoot: string | null,
  state: UgcModerationState,
  now: Date,
  reason?: string,
): Promise<void> {
  for (const mediaAsset of assets) {
    await database.mediaAsset.updateMany({
      where: { id: mediaAsset.id },
      data: {
        visibility: MediaVisibility.PRIVATE,
        moderationState: state,
        moderatedAt: now,
        ...(reason ? { moderationReason: reason } : {}),
        deletedAt: now,
      },
    });
    if (resolvedRoot) {
      const targetPath = path.resolve(resolvedRoot, mediaAsset.storageKey);
      if (targetPath.startsWith(`${resolvedRoot}${path.sep}`)) {
        await unlink(targetPath).catch(() => undefined);
      }
    }
  }
}

async function moveMediaFile(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch {
    await copyFile(from, to);
    await unlink(from).catch(() => undefined);
  }
}
