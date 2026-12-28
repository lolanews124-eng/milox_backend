import {
  ConversationKind,
  ConversationStatus,
  InterestStatus,
  MatchStatus,
  MediaKind,
  Prisma,
  UserStatus,
  type PrismaClient,
} from "@prisma/client";

import { runTransactionWithRetry } from "../../../shared/prisma-serializable-transaction.js";

import { uniqueConstraintFields } from "../../../shared/prisma-unique-constraint.js";
import {
  DuplicateUsernameError,
  InvalidProfileReferenceError,
} from "../application/ports/user-repository.js";
import type {
  PrivacySettings,
  UpdateProfileData,
  UserProfileRecord,
  UserRepository,
  UserSearchQuery,
  ViewerRelation,
} from "../application/ports/user-repository.js";
import type { PostAuthorViewRecord } from "../../posts/application/post-view.js";
import {
  publicAuthorSelect,
  visibleUserCardWhere,
} from "../../posts/infrastructure/post-query-policy.js";
import { syncCommentCountsForUser } from "../../comments/infrastructure/comment-count-sync.js";
import { readPremiumStatus } from "./prisma-profile-view-repository.js";

const profileSelect = {
  id: true,
  username: true,
  usernameNormalized: true,
  usernameChangedAt: true,
  email: true,
  emailVerifiedAt: true,
  ageRange: true,
  gender: true,
  role: true,
  status: true,
  displayName: true,
  bio: true,
  bioModerationState: true,
  bioModerationReason: true,
  country: true,
  relationshipGoal: true,
  websiteUrl: true,
  instagramHandle: true,
  isVerifiedBadge: true,
  broadcastEnabled: true,
  premiumTier: true,
  premiumExpiresAt: true,
  isSystemAccount: true,
  isPrivateAccount: true,
  hideAge: true,
  hideCountry: true,
  hideLastSeen: true,
  hideOnline: true,
  followerCount: true,
  followingCount: true,
  postCount: true,
  strikeCount: true,
  strikePeopleCount: true,
  fireStrikeCount: true,
  loveStrikeCount: true,
  lightningStrikeCount: true,
  diamondStrikeCount: true,
  royalStrikeCount: true,
  lastSeenAt: true,
  createdAt: true,
  profilePhoto: { select: { id: true } },
  coverPhoto: { select: { id: true } },
  interests: {
    select: { tag: { select: { slug: true, label: true } } },
    orderBy: { tag: { label: "asc" } },
  },
  wallet: { select: { balance: true } },
} satisfies Prisma.UserSelect;

export class PrismaUserRepository implements UserRepository {
  constructor(private readonly database: PrismaClient) {}

  findById(userId: string): Promise<UserProfileRecord | null> {
    return this.database.user.findUnique({
      where: { id: userId },
      select: profileSelect,
    });
  }

  findByUsername(
    usernameNormalized: string,
  ): Promise<UserProfileRecord | null> {
    return this.database.user.findFirst({
      where: {
        usernameNormalized,
        status: UserStatus.ACTIVE,
        deletedAt: null,
      },
      select: profileSelect,
    });
  }

  findAccountStateByUsername(usernameNormalized: string) {
    return this.database.user.findFirst({
      where: { usernameNormalized },
      select: {
        id: true,
        username: true,
        status: true,
        deletedAt: true,
        role: true,
        isSystemAccount: true,
      },
    });
  }

  async searchUsers(
    query: UserSearchQuery,
  ): Promise<PostAuthorViewRecord[]> {
    const term = query.term.trim();
    const normalized = term.toLowerCase();
    const rows = await this.database.user.findMany({
      where: {
        AND: [
          visibleUserCardWhere(query.viewerId),
          ...(query.viewerId ? [{ id: { not: query.viewerId } }] : []),
          {
            OR: [
              { usernameNormalized: { contains: normalized } },
              {
                displayName: {
                  contains: term,
                  mode: "insensitive",
                },
              },
            ],
          },
          ...(query.before
            ? [
                {
                  OR: [
                    { followerCount: { lt: query.before.followerCount } },
                    {
                      followerCount: query.before.followerCount,
                      id: { lt: query.before.id },
                    },
                  ],
                },
              ]
            : []),
        ],
      },
      orderBy: [{ followerCount: "desc" }, { id: "desc" }],
      take: query.limit,
      select: {
        ...publicAuthorSelect(),
        ...(query.viewerId
          ? {
              followers: {
                where: {
                  followerId: query.viewerId,
                  status: { in: ["ACTIVE", "PENDING"] },
                },
                select: { status: true },
                take: 1,
              },
            }
          : {}),
      },
    });
    return rows as PostAuthorViewRecord[];
  }

  async getViewerRelation(
    profileUserId: string,
    viewerUserId?: string,
  ): Promise<ViewerRelation> {
    if (!viewerUserId) return emptyRelation(false);
    if (viewerUserId === profileUserId) return emptyRelation(true);

    const [
      following,
      followedBy,
      block,
      pendingInterest,
      incomingPendingInterest,
      match,
    ] = await this.database.$transaction([
        this.database.follow.findUnique({
          where: {
            followerId_followeeId: {
              followerId: viewerUserId,
              followeeId: profileUserId,
            },
          },
          select: { status: true },
        }),
        this.database.follow.findUnique({
          where: {
            followerId_followeeId: {
              followerId: profileUserId,
              followeeId: viewerUserId,
            },
          },
          select: { status: true },
        }),
        this.database.block.findFirst({
          where: {
            OR: [
              { blockerId: viewerUserId, blockedId: profileUserId },
              { blockerId: profileUserId, blockedId: viewerUserId },
            ],
          },
          select: { id: true },
        }),
        this.database.interest.findFirst({
          where: {
            senderId: viewerUserId,
            recipientId: profileUserId,
            status: InterestStatus.PENDING,
          },
          select: { id: true },
        }),
        this.database.interest.findFirst({
          where: {
            senderId: profileUserId,
            recipientId: viewerUserId,
            status: InterestStatus.PENDING,
            sender: { is: visibleUserCardWhere(viewerUserId) },
          },
          select: { id: true },
        }),
        this.database.match.findFirst({
          where: {
            status: MatchStatus.ACTIVE,
            OR: [
              { userAId: viewerUserId, userBId: profileUserId },
              { userAId: profileUserId, userBId: viewerUserId },
            ],
          },
          select: { id: true },
        }),
      ]);

    return {
      isSelf: false,
      isFollowing: following?.status === "ACTIVE",
      followRequested: following?.status === "PENDING",
      isFollowedBy: followedBy?.status === "ACTIVE",
      isBlocked: Boolean(block),
      hasPendingInterest: Boolean(pendingInterest),
      hasIncomingPendingInterest: Boolean(incomingPendingInterest),
      isMatched: Boolean(match),
    };
  }

  async getPremiumStatus(
    userId: string,
  ): Promise<{ isPremium: boolean; premiumExpiresAt: Date | null }> {
    return readPremiumStatus(this.database, userId);
  }

  async updateProfile(
    userId: string,
    data: UpdateProfileData,
  ): Promise<UserProfileRecord> {
    try {
      return await this.database.$transaction(async (transaction) => {
        if (
          data.username !== undefined &&
          (data.usernameNormalized === undefined ||
            data.usernameChangedAt === undefined)
        ) {
          throw new Error("Normalized username metadata is required");
        }
        if (data.interestSlugs) {
          const count = await transaction.interestTag.count({
            where: { slug: { in: data.interestSlugs }, isActive: true },
          });
          if (count !== data.interestSlugs.length) {
            throw new InvalidProfileReferenceError("interestSlugs");
          }
        }

        await validateMedia(
          transaction,
          userId,
          data.profilePhotoMediaId,
          MediaKind.PROFILE_PHOTO,
          "profilePhotoMediaId",
        );
        await validateMedia(
          transaction,
          userId,
          data.coverPhotoMediaId,
          MediaKind.COVER_PHOTO,
          "coverPhotoMediaId",
        );

        return transaction.user.update({
          where: { id: userId },
          data: {
            ...(data.username !== undefined &&
            data.usernameNormalized !== undefined &&
            data.usernameChangedAt !== undefined
              ? {
                  username: data.username,
                  usernameNormalized: data.usernameNormalized,
                  usernameChangedAt: data.usernameChangedAt,
                }
              : {}),
            ...(data.displayName !== undefined
              ? { displayName: data.displayName }
              : {}),
            ...(data.bio !== undefined ? { bio: data.bio } : {}),
            ...(data.bioModerationState !== undefined
              ? {
                  bioModerationState: data.bioModerationState,
                  bioModerationReason: data.bioModerationReason ?? null,
                  bioModeratedAt: data.bioModeratedAt ?? new Date(),
                }
              : {}),
            ...(data.ageRange !== undefined ? { ageRange: data.ageRange } : {}),
            ...(data.country !== undefined ? { country: data.country } : {}),
            ...(data.relationshipGoal !== undefined
              ? { relationshipGoal: data.relationshipGoal }
              : {}),
            ...(data.websiteUrl !== undefined
              ? { websiteUrl: data.websiteUrl }
              : {}),
            ...(data.instagramHandle !== undefined
              ? { instagramHandle: data.instagramHandle }
              : {}),
            ...(data.profilePhotoMediaId !== undefined
              ? {
                  profilePhoto:
                    data.profilePhotoMediaId === null
                      ? { disconnect: true }
                      : { connect: { id: data.profilePhotoMediaId } },
                }
              : {}),
            ...(data.coverPhotoMediaId !== undefined
              ? {
                  coverPhoto:
                    data.coverPhotoMediaId === null
                      ? { disconnect: true }
                      : { connect: { id: data.coverPhotoMediaId } },
                }
              : {}),
            ...(data.interestSlugs !== undefined
              ? {
                  interests: {
                    deleteMany: {},
                    create: data.interestSlugs.map((slug) => ({
                      tag: { connect: { slug } },
                    })),
                  },
                }
              : {}),
          },
          select: profileSelect,
        });
      });
    } catch (error: unknown) {
      if (uniqueConstraintFields(error)) {
        throw new DuplicateUsernameError();
      }
      throw error;
    }
  }

  updatePrivacy(
    userId: string,
    settings: PrivacySettings,
  ): Promise<UserProfileRecord> {
    return this.database.user.update({
      where: { id: userId },
      data: {
        ...(settings.isPrivateAccount !== undefined
          ? { isPrivateAccount: settings.isPrivateAccount }
          : {}),
        ...(settings.hideAge !== undefined
          ? { hideAge: settings.hideAge }
          : {}),
        ...(settings.hideCountry !== undefined
          ? { hideCountry: settings.hideCountry }
          : {}),
        ...(settings.hideLastSeen !== undefined
          ? { hideLastSeen: settings.hideLastSeen }
          : {}),
        ...(settings.hideOnline !== undefined
          ? { hideOnline: settings.hideOnline }
          : {}),
      },
      select: profileSelect,
    });
  }

  async softDelete(userId: string, now: Date): Promise<void> {
    await runTransactionWithRetry(
      this.database,
      async (transaction) => {
        // Claim active -> pending deletion once so duplicate delete requests
        // cannot contend or emit duplicate outbox events.
        const claimed = await transaction.user.updateMany({
          where: { id: userId, status: UserStatus.ACTIVE },
          data: {
            status: UserStatus.PENDING_DELETION,
            deletedAt: now,
            displayName: null,
            bio: null,
            relationshipGoal: null,
            websiteUrl: null,
            instagramHandle: null,
            profilePhotoMediaId: null,
            coverPhotoMediaId: null,
          },
        });
        if (claimed.count === 0) return;

        await transaction.userInterest.deleteMany({ where: { userId } });
        await transaction.refreshSession.updateMany({
          where: { userId, revokedAt: null },
          data: { revokedAt: now },
        });
        await transaction.post.updateMany({
          where: { authorId: userId, deletedAt: null, isHidden: false },
          data: { isHidden: true },
        });
        await transaction.comment.updateMany({
          where: { authorId: userId, deletedAt: null, isHidden: false },
          data: { isHidden: true },
        });
        await syncCommentCountsForUser(transaction, userId);
        const pendingInterests = await transaction.interest.findMany({
          where: {
            status: InterestStatus.PENDING,
            OR: [{ senderId: userId }, { recipientId: userId }],
          },
          orderBy: { id: "asc" },
          select: { id: true, senderId: true, recipientId: true },
        });
        if (pendingInterests.length > 0) {
          const cancelledRows =
            typeof transaction.$queryRaw === "function"
              ? await transaction.$queryRaw<
                  Array<{ id: string; senderId: string; recipientId: string }>
                >`
                  UPDATE "interests"
                  SET "status" = ${InterestStatus.CANCELLED}::"InterestStatus",
                      "respondedAt" = ${now}
                  WHERE "id" IN (${Prisma.join(
                    pendingInterests.map(({ id }) => Prisma.sql`${id}::uuid`),
                  )})
                    AND "status" = ${InterestStatus.PENDING}::"InterestStatus"
                  RETURNING "id", "senderId", "recipientId"
                `
              : await (async () => {
                  await transaction.interest.updateMany({
                    where: {
                      id: { in: pendingInterests.map(({ id }) => id) },
                      status: InterestStatus.PENDING,
                    },
                    data: {
                      status: InterestStatus.CANCELLED,
                      respondedAt: now,
                    },
                  });
                  return pendingInterests;
                })();
          if (cancelledRows.length > 0) {
            await transaction.outboxEvent.createMany({
              data: cancelledRows.map((interest) => ({
                eventType: "interest.cancelled",
                aggregateType: "interest",
                aggregateId: interest.id,
                payload: {
                  interestId: interest.id,
                  actorId: userId,
                  senderId: interest.senderId,
                  recipientId: interest.recipientId,
                },
              })),
            });
          }
        }
        await transaction.notification.deleteMany({
          where: { actorId: userId },
        });
        const activeMatches = await transaction.match.findMany({
          where: {
            status: MatchStatus.ACTIVE,
            OR: [{ userAId: userId }, { userBId: userId }],
          },
          orderBy: { id: "asc" },
          select: {
            id: true,
            conversation: { select: { id: true } },
          },
        });
        if (activeMatches.length > 0) {
          const unmatchedRows =
            typeof transaction.$queryRaw === "function"
              ? await transaction.$queryRaw<Array<{ id: string }>>`
                  UPDATE "matches"
                  SET "status" = ${MatchStatus.UNMATCHED}::"MatchStatus",
                      "unmatchedAt" = ${now}
                  WHERE "id" IN (${Prisma.join(
                    activeMatches.map(({ id }) => Prisma.sql`${id}::uuid`),
                  )})
                    AND "status" = ${MatchStatus.ACTIVE}::"MatchStatus"
                  RETURNING "id"
                `
              : await (async () => {
                  await transaction.match.updateMany({
                    where: {
                      id: { in: activeMatches.map(({ id }) => id) },
                      status: MatchStatus.ACTIVE,
                    },
                    data: { status: MatchStatus.UNMATCHED, unmatchedAt: now },
                  });
                  return activeMatches.map(({ id }) => ({ id }));
                })();
          const convByMatchId = new Map(
            activeMatches.map((m) => [m.id, m.conversation?.id ?? null]),
          );
          if (unmatchedRows.length > 0) {
            await transaction.outboxEvent.createMany({
              data: unmatchedRows.map((match) => ({
                eventType: "chat.match.unmatched",
                aggregateType: "match",
                aggregateId: match.id,
                payload: {
                  matchId: match.id,
                  conversationId: convByMatchId.get(match.id) ?? null,
                  actorId: userId,
                },
              })),
            });
          }
        }
        await transaction.conversation.updateMany({
          where: {
            status: { not: ConversationStatus.CLOSED },
            OR: [
              {
                kind: {
                  in: [
                    ConversationKind.MATCH,
                    ConversationKind.DIRECT,
                    ConversationKind.OFFICIAL,
                  ],
                },
                members: { some: { userId } },
              },
              {
                kind: ConversationKind.BROADCAST,
                createdByUserId: userId,
              },
            ],
          },
          data: { status: ConversationStatus.CLOSED },
        });
        await transaction.conversationMember.updateMany({
          where: { userId, leftAt: null },
          data: { leftAt: now, clearedAt: now },
        });
        await transaction.mediaAsset.updateMany({
          where: { ownerUserId: userId, deletedAt: null },
          data: { deletedAt: now },
        });
        const existingDeletionEvent = await transaction.outboxEvent.findFirst({
          where: {
            eventType: "UserDeletionRequested",
            aggregateType: "User",
            aggregateId: userId,
          },
          select: { id: true },
        });
        if (!existingDeletionEvent) {
          await transaction.outboxEvent.create({
            data: {
              eventType: "UserDeletionRequested",
              aggregateType: "User",
              aggregateId: userId,
              payload: { userId },
            },
          });
        }
      },
      { attempts: 5, timeout: 30_000 },
    );
  }
}

function emptyRelation(isSelf: boolean): ViewerRelation {
  return {
    isSelf,
    isFollowing: false,
    followRequested: false,
    isFollowedBy: false,
    isBlocked: false,
    hasPendingInterest: false,
    hasIncomingPendingInterest: false,
    isMatched: false,
  };
}

async function validateMedia(
  transaction: Prisma.TransactionClient,
  userId: string,
  mediaId: string | null | undefined,
  kind: MediaKind,
  field: "profilePhotoMediaId" | "coverPhotoMediaId",
): Promise<void> {
  if (mediaId === undefined || mediaId === null) return;
  const media = await transaction.mediaAsset.findFirst({
    where: {
      id: mediaId,
      ownerUserId: userId,
      kind,
      deletedAt: null,
      visibility: "PUBLIC",
      moderationState: "APPROVED",
    },
    select: { id: true },
  });
  if (!media) throw new InvalidProfileReferenceError(field);
}
