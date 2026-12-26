import type { Prisma } from "@prisma/client";
import { ConversationKind, MatchStatus } from "@prisma/client";

import { visibleUserCardWhere } from "../../posts/infrastructure/post-query-policy.js";
import { publicAuthorSelect } from "../../posts/infrastructure/post-query-policy.js";

export function messageViewSelect() {
  return {
    id: true,
    conversationId: true,
    senderId: true,
    replyToId: true,
    type: true,
    body: true,
    metadata: true,
    deliveryStatus: true,
    deletedForEveryoneAt: true,
    editedAt: true,
    createdAt: true,
    updatedAt: true,
    sender: { select: publicAuthorSelect() },
    mediaAsset: {
      select: {
        id: true,
        kind: true,
        mimeType: true,
        width: true,
        height: true,
        blurHash: true,
        createdAt: true,
      },
    },
  } satisfies Prisma.MessageSelect;
}

export function conversationViewSelect(userId: string) {
  return {
    id: true,
    kind: true,
    matchId: true,
    title: true,
    createdByUserId: true,
    recipientUserId: true,
    updatedAt: true,
    members: {
      // Inbox / thread header only need the viewer, plus the peer on 1:1 chats.
      // Loading every group member made conversation pages hold pool connections.
      where: {
        leftAt: null,
        OR: [
          { userId },
          {
            conversation: {
              kind: {
                in: [ConversationKind.DIRECT, ConversationKind.OFFICIAL],
              },
            },
          },
        ],
      },
      select: {
        userId: true,
        role: true,
        unreadCount: true,
        isMuted: true,
        isPinned: true,
        isArchived: true,
        user: { select: publicAuthorSelect() },
      },
    },
    match: {
      select: {
        userAId: true,
        userA: { select: publicAuthorSelect() },
        userB: { select: publicAuthorSelect() },
      },
    },
    messages: {
      where: { deletions: { none: { userId } } },
      orderBy: [{ createdAt: "desc" as const }, { id: "desc" as const }],
      take: 1,
      select: messageViewSelect(),
    },
    _count: {
      select: {
        broadcastRecipients: true,
        members: { where: { leftAt: null } },
      },
    },
  } satisfies Prisma.ConversationSelect;
}

export function activeConversationWhere(
  userId: string,
  conversationId?: string,
): Prisma.ConversationWhereInput {
  return {
    ...(conversationId ? { id: conversationId } : {}),
    status: "ACTIVE",
    members: { some: { userId, leftAt: null } },
    OR: [
      {
        kind: ConversationKind.OFFICIAL,
        recipientUserId: userId,
      },
      {
        kind: ConversationKind.MATCH,
        match: {
          is: {
            status: MatchStatus.ACTIVE,
            OR: [
              {
                userAId: userId,
                userB: { is: visibleUserCardWhere(userId) },
              },
              {
                userBId: userId,
                userA: { is: visibleUserCardWhere(userId) },
              },
            ],
          },
        },
      },
      {
        kind: ConversationKind.DIRECT,
        AND: [
          { members: { some: { userId, leftAt: null } } },
          {
            members: {
              some: {
                userId: { not: userId },
                leftAt: null,
                user: { is: visibleUserCardWhere(userId) },
              },
            },
          },
        ],
      },
      {
        kind: ConversationKind.GROUP,
        members: { some: { userId, leftAt: null } },
      },
      {
        kind: ConversationKind.BROADCAST,
        createdByUserId: userId,
        members: { some: { userId, leftAt: null } },
      },
    ],
  };
}
