import type { AgeRange, Gender } from "@prisma/client";

import type { AppConfig } from "../../../../config/env.js";
import { listOnlineUserIds } from "../../../chat/realtime/presence-registry.js";
import { AppError } from "../../../../shared/errors/app-error.js";
import {
  presentPost,
  presentPublicAuthor,
} from "../../../posts/application/post-view.js";
import type {
  FeedPostRecord,
  FeedRepository,
  RankedDiscoverPerson,
  RankedFeedPost,
} from "../ports/feed-repository.js";
import type { FeedCursorCodec } from "./feed-cursor.js";

export type FeedKind = "latest" | "following" | "trending" | "suggested";

export interface FeedPage {
  items: object[];
  nextCursor: string | null;
  hasMore: boolean;
}

export class FeedService {
  constructor(
    private readonly repository: FeedRepository,
    private readonly cursors: FeedCursorCodec,
    private readonly config: AppConfig,
  ) {}

  async getPage(
    kind: FeedKind,
    options: { viewerId?: string; cursor?: string; limit: number },
  ): Promise<FeedPage> {
    const expectedCursorKind =
      kind === "latest" ? "chronological" : "ranked";
    const cursor = options.cursor
      ? this.cursors.decode(options.cursor)
      : undefined;
    if (cursor && cursor.kind !== expectedCursorKind) {
      throw new AppError(
        "INVALID_CURSOR",
        "This cursor belongs to a different feed",
        400,
      );
    }

    const query = {
      limit: options.limit,
      ...(options.viewerId ? { viewerId: options.viewerId } : {}),
      ...(cursor ? { cursor } : {}),
    };

    if (kind === "latest") {
      const rows = await this.repository.getLatest(query);
      return this.pageFromChronological(rows, options.limit);
    }

    let ranked: RankedFeedPost[];
    switch (kind) {
      case "trending":
        ranked = await this.repository.getTrending(query);
        break;
      case "following":
        ranked = await this.repository.getFollowing({
          ...query,
          viewerId: requireViewer(options.viewerId),
        });
        break;
      case "suggested":
        ranked = await this.repository.getSuggested({
          ...query,
          viewerId: requireViewer(options.viewerId),
        });
        break;
    }

    return this.pageFromRanked(ranked, options.limit);
  }

  async passProfile(viewerId: string, targetId: string): Promise<void> {
    if (viewerId === targetId) {
      throw new AppError("INVALID_TARGET", "You cannot pass yourself", 400);
    }
    if (!(await this.repository.userExists(targetId))) {
      throw new AppError("USER_NOT_FOUND", "User not found", 404);
    }
    await this.repository.passProfile(viewerId, targetId);
  }

  async getPassedProfileIds(viewerId: string): Promise<string[]> {
    return this.repository.getPassedProfileIds(viewerId);
  }

  async getDiscoverPeople(options: {
    viewerId?: string;
    cursor?: string;
    limit: number;
    ageRanges?: AgeRange[];
    genders?: Gender[];
    countries?: string[];
    relationshipGoals?: import("@prisma/client").RelationshipGoal[];
    interestSlugs?: string[];
    sort?: import("../ports/feed-repository.js").DiscoverSort;
    onlineStatus?: import("../ports/feed-repository.js").DiscoverOnlineStatus;
    profileType?: import("../ports/feed-repository.js").DiscoverProfileType;
    verifiedOnly?: boolean;
  }): Promise<FeedPage> {
    const viewerId = requireViewer(options.viewerId);
    const cursor = options.cursor
      ? this.cursors.decode(options.cursor)
      : undefined;
    if (cursor && cursor.kind !== "discover") {
      throw new AppError(
        "INVALID_CURSOR",
        "This cursor belongs to a different feed",
        400,
      );
    }

    const onlineUserIds =
      options.onlineStatus === "online" ? listOnlineUserIds() : undefined;

    const rows = await this.repository.getDiscoverPeople({
      viewerId,
      limit: options.limit,
      ...(cursor ? { cursor } : {}),
      ...(options.ageRanges ? { ageRanges: options.ageRanges } : {}),
      ...(options.genders ? { genders: options.genders } : {}),
      ...(options.countries ? { countries: options.countries } : {}),
      ...(options.relationshipGoals
        ? { relationshipGoals: options.relationshipGoals }
        : {}),
      ...(options.interestSlugs ? { interestSlugs: options.interestSlugs } : {}),
      sort: options.sort ?? "relevant",
      ...(options.onlineStatus ? { onlineStatus: options.onlineStatus } : {}),
      ...(onlineUserIds ? { onlineUserIds } : {}),
      ...(options.profileType ? { profileType: options.profileType } : {}),
      ...(options.verifiedOnly ? { verifiedOnly: true } : {}),
    });
    return this.pageFromRankedPeople(
      rows,
      options.limit,
      options.sort ?? "relevant",
    );
  }

  async listOnlinePeople(viewerId: string): Promise<object[]> {
    const since = new Date(Date.now() - 60 * 60 * 1000);
    const alsoOnlineIds = listOnlineUserIds().filter((id) => id !== viewerId);
    const people = await this.repository.getOnlinePeople(
      viewerId,
      since,
      alsoOnlineIds,
    );
    return people.map((person) => presentPublicAuthor(person, this.config));
  }

  private pageFromChronological(
    rows: FeedPostRecord[],
    limit: number,
  ): FeedPage {
    const hasMore = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    const last = pageRows.at(-1);
    return {
      items: pageRows.map((row) => presentPost(row, this.config)),
      nextCursor:
        hasMore && last
          ? this.cursors.encode({
              version: 1,
              kind: "chronological",
              id: last.id,
              createdAt: last.createdAt.toISOString(),
            })
          : null,
      hasMore,
    };
  }

  private pageFromRanked(rows: RankedFeedPost[], limit: number): FeedPage {
    const hasMore = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    const last = pageRows.at(-1);
    return {
      items: pageRows.map((row) => presentPost(row.post, this.config)),
      nextCursor:
        hasMore && last
          ? this.cursors.encode({
              version: 1,
              kind: "ranked",
              id: last.post.id,
              createdAt: last.post.createdAt.toISOString(),
              score: last.score,
            })
          : null,
      hasMore,
    };
  }

  private pageFromRankedPeople(
    rows: RankedDiscoverPerson[],
    limit: number,
    sort: import("../ports/feed-repository.js").DiscoverSort = "relevant",
  ): FeedPage {
    const hasMore = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    const last = pageRows.at(-1);
    return {
      items: pageRows.map((row) =>
        presentPublicAuthor(row.person, this.config),
      ),
      nextCursor:
        hasMore && last
          ? this.cursors.encode({
              version: 1,
              kind: "discover",
              id: last.person.id,
              createdAt: last.person.createdAt.toISOString(),
              discoverBoost: last.discoverBoost,
              followerCount: last.followerCount,
              sort,
              displayName: last.displayName ?? last.person.displayName ?? null,
              lastSeenAt:
                (last.lastSeenAt ?? last.person.lastSeenAt)?.toISOString() ??
                null,
            })
          : null,
      hasMore,
    };
  }
}

function requireViewer(viewerId: string | undefined): string {
  if (!viewerId) {
    throw new AppError("UNAUTHENTICATED", "Authentication required", 401);
  }
  return viewerId;
}
