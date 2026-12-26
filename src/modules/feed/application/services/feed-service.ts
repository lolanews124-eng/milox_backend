import type { AgeRange, Gender } from "@prisma/client";

import type { AppConfig } from "../../../../config/env.js";
import {
  isUserOnline,
  listOnlineUserIds,
} from "../../../chat/realtime/presence-registry.js";
import { AppError } from "../../../../shared/errors/app-error.js";
import {
  presentPost,
  presentPublicAuthor,
  type PostAuthorViewRecord,
} from "../../../posts/application/post-view.js";
import type {
  FeedPostRecord,
  FeedRepository,
  RankedDiscoverPerson,
  RankedFeedPost,
} from "../ports/feed-repository.js";
import type { FeedCursor, FeedCursorCodec } from "./feed-cursor.js";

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
      viewerId,
    );
  }

  async listOnlinePeople(viewerId: string): Promise<object[]> {
    const page = await this.getOnlinePeoplePage({ viewerId, limit: 200 });
    return page.items;
  }

  async getOnlinePeoplePage(options: {
    viewerId: string;
    cursor?: string;
    limit?: number;
  }): Promise<FeedPage> {
    const viewerId = options.viewerId;
    const limit = Math.max(1, Math.min(options.limit ?? 20, 200));
    const decodedCursor = options.cursor
      ? this.cursors.decode(options.cursor)
      : undefined;
    if (decodedCursor && decodedCursor.kind !== "online") {
      throw new AppError(
        "INVALID_CURSOR",
        "This cursor belongs to a different feed",
        400,
      );
    }

    // Reuse the repository's existing presence windows:
    // - Primary 1h presence window (existing FeedService.listOnlinePeople threshold)
    // - 7d recently-active window (existing PrismaFeedRepository.getDiscoverPeople threshold)
    const nowMs = Date.now();
    const recent1h = new Date(nowMs - 60 * 60 * 1000);
    const recent7d = new Date(nowMs - 7 * 24 * 60 * 60 * 1000);
    const alsoOnlineIds = listOnlineUserIds().filter((id) => id !== viewerId);
    const onlineSet = new Set(alsoOnlineIds);

    const viewerContext = await this.resolveViewerOnlineContext(viewerId);
    const preferredGender = preferredOnlineGenderForViewer(viewerContext.gender);
    const targetGenders = preferredGender ? [preferredGender] : undefined;
    const repoOptions = targetGenders ? { genders: targetGenders } : undefined;

    const primaryRows = await this.repository.getOnlinePeople(
      viewerId,
      recent1h,
      alsoOnlineIds,
      repoOptions,
    );
    let ranked = rankOnlineCandidates(primaryRows, {
      viewerId,
      onlineIds: onlineSet,
      ...(targetGenders ? { targetGenders } : {}),
      viewerInterests: viewerContext.interestSlugs,
    });
    let afterCursor = filterOnlineAfterCursor(ranked, decodedCursor);

    // Smoothly include recently active matching profiles from the 7-day
    // discovery window when 1h candidates after the cursor do not fill the page.
    if (afterCursor.length < limit + 1) {
      const fallbackRows = await this.repository.getOnlinePeople(
        viewerId,
        recent7d,
        alsoOnlineIds,
        repoOptions,
      );
      ranked = rankOnlineCandidates([...primaryRows, ...fallbackRows], {
        viewerId,
        onlineIds: onlineSet,
        ...(targetGenders ? { targetGenders } : {}),
        viewerInterests: viewerContext.interestSlugs,
      });
      afterCursor = filterOnlineAfterCursor(ranked, decodedCursor);
    }

    const hasMore = afterCursor.length > limit;
    const pageEntries = afterCursor.slice(0, limit);
    const last = pageEntries.at(-1);

    return {
      items: await this.presentViewerPeople(
        viewerId,
        pageEntries.map((entry) => entry.person),
      ),
      nextCursor:
        hasMore && last
          ? this.cursors.encode({
              version: 1,
              kind: "online",
              id: last.person.id,
              phase: last.phase,
              sharedInterestCount: last.sharedInterestCount,
              activityAt:
                last.activityMs >= 0
                  ? new Date(last.activityMs).toISOString()
                  : null,
              createdAt: last.person.createdAt.toISOString(),
            })
          : null,
      hasMore,
    };
  }

  private async presentViewerPeople(
    viewerId: string,
    people: PostAuthorViewRecord[],
  ): Promise<object[]> {
    const presented = people.map(
      (person) =>
        presentPublicAuthor(person, this.config) as Record<string, unknown>,
    );
    if (!this.repository.getViewerDiscoverRelations || people.length === 0) {
      return presented.map((item) => ({
        ...item,
        isMatched: false,
        viewerInterestState: "none",
      }));
    }

    const relations = await this.repository.getViewerDiscoverRelations(
      viewerId,
      people.map((person) => person.id),
    );
    return presented.map((item) => {
      const relation = relations.get(String(item.id));
      return {
        ...item,
        isMatched: relation?.isMatched ?? false,
        viewerInterestState: relation?.viewerInterestState ?? "none",
        ...(relation?.conversationId
          ? { matchConversationId: relation.conversationId }
          : {}),
      };
    });
  }

  private async resolveViewerOnlineContext(viewerId: string): Promise<{
    gender: Gender | null;
    interestSlugs: string[];
  }> {
    if (this.repository.getViewerOnlineContext) {
      return this.repository.getViewerOnlineContext(viewerId);
    }
    if (this.repository.getViewerGender) {
      return {
        gender: await this.repository.getViewerGender(viewerId),
        interestSlugs: [],
      };
    }
    return { gender: null, interestSlugs: [] };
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

  private async pageFromRankedPeople(
    rows: RankedDiscoverPerson[],
    limit: number,
    sort: import("../ports/feed-repository.js").DiscoverSort = "relevant",
    viewerId?: string,
  ): Promise<FeedPage> {
    const hasMore = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    const last = pageRows.at(-1);
    return {
      items: viewerId
        ? await this.presentViewerPeople(
            viewerId,
            pageRows.map((row) => row.person),
          )
        : pageRows.map((row) => presentPublicAuthor(row.person, this.config)),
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

export function preferredOnlineGenderForViewer(
  gender: Gender | null | undefined,
): Gender | null {
  if (gender === "MALE") return "FEMALE";
  if (gender === "FEMALE") return "MALE";
  return null;
}

export function normalizeOnlineInterestToken(value: string): string {
  return value.trim().toLowerCase().replace(/[\s_-]+/g, "");
}

export interface RankedOnlineCandidate {
  person: PostAuthorViewRecord;
  phase: "online" | "recent";
  sharedInterestCount: number;
  activityMs: number;
}

export function rankOnlineCandidates(
  candidates: PostAuthorViewRecord[],
  options: {
    viewerId: string;
    onlineIds: ReadonlySet<string>;
    targetGenders?: Gender[];
    viewerInterests?: readonly string[];
  },
): RankedOnlineCandidate[] {
  const allowedGenders =
    options.targetGenders && options.targetGenders.length > 0
      ? new Set(options.targetGenders)
      : null;
  const viewerInterestSet = new Set(
    (options.viewerInterests ?? [])
      .map(normalizeOnlineInterestToken)
      .filter(Boolean),
  );
  const deduped = new Map<string, PostAuthorViewRecord>();

  for (const person of candidates) {
    if (person.id === options.viewerId) continue;
    if (person.hideOnline) continue;
    if (person.isPrivateAccount) continue;
    if (allowedGenders && !allowedGenders.has(person.gender)) continue;
    if (!deduped.has(person.id)) {
      deduped.set(person.id, person);
    }
  }

  const scored: RankedOnlineCandidate[] = [...deduped.values()].map(
    (person) => {
      const liveOnline =
        options.onlineIds.has(person.id) || isUserOnline(person.id);
      const sharedInterestCount = countSharedInterests(
        viewerInterestSet,
        person.interests ?? [],
      );
      const activityMs =
        person.lastSeenAt?.getTime() ??
        (liveOnline ? person.createdAt.getTime() : -1);
      return {
        person,
        phase: liveOnline ? "online" : "recent",
        sharedInterestCount,
        activityMs,
      };
    },
  );

  return scored.sort(compareRankedOnlineCandidates);
}

export function rankOnlinePeople(
  candidates: PostAuthorViewRecord[],
  options: {
    viewerId: string;
    onlineIds: ReadonlySet<string>;
    targetGenders?: Gender[];
    viewerInterests?: readonly string[];
  },
): PostAuthorViewRecord[] {
  return rankOnlineCandidates(candidates, options).map((entry) => entry.person);
}

function countSharedInterests(
  viewerInterestSet: ReadonlySet<string>,
  candidateInterests: Array<{ tag: { slug: string; label?: string } }>,
): number {
  if (viewerInterestSet.size === 0 || candidateInterests.length === 0) {
    return 0;
  }
  const counted = new Set<string>();
  for (const entry of candidateInterests) {
    const slugToken = normalizeOnlineInterestToken(entry.tag.slug);
    if (slugToken && viewerInterestSet.has(slugToken)) {
      counted.add(slugToken);
      continue;
    }
    if (entry.tag.label) {
      const labelToken = normalizeOnlineInterestToken(entry.tag.label);
      if (labelToken && viewerInterestSet.has(labelToken)) {
        counted.add(slugToken || labelToken);
      }
    }
  }
  return counted.size;
}

function compareRankedOnlineCandidates(
  a: RankedOnlineCandidate,
  b: RankedOnlineCandidate,
): number {
  // Priority 1 (currently online) always strictly precedes Priority 2 (recently online).
  const aOnline = a.phase === "online" ? 1 : 0;
  const bOnline = b.phase === "online" ? 1 : 0;
  if (bOnline !== aOnline) return bOnline - aOnline;

  if (a.phase === "online") {
    // Currently online: shared interests first, then recent activity/presence.
    if (b.sharedInterestCount !== a.sharedInterestCount) {
      return b.sharedInterestCount - a.sharedInterestCount;
    }
    if (b.activityMs !== a.activityMs) {
      return b.activityMs - a.activityMs;
    }
  } else {
    // Recently online: most recent activity first, then shared interests.
    if (b.activityMs !== a.activityMs) {
      return b.activityMs - a.activityMs;
    }
    if (b.sharedInterestCount !== a.sharedInterestCount) {
      return b.sharedInterestCount - a.sharedInterestCount;
    }
  }

  const byCreated = b.person.createdAt.getTime() - a.person.createdAt.getTime();
  if (byCreated !== 0) return byCreated;
  return b.person.id.localeCompare(a.person.id);
}

function filterOnlineAfterCursor(
  entries: RankedOnlineCandidate[],
  cursor: Extract<FeedCursor, { kind: "online" }> | undefined,
): RankedOnlineCandidate[] {
  if (!cursor) return entries;
  const cursorAnchor: RankedOnlineCandidate = {
    person: {
      id: cursor.id,
      createdAt: new Date(cursor.createdAt),
    } as PostAuthorViewRecord,
    phase: cursor.phase,
    sharedInterestCount: cursor.sharedInterestCount,
    activityMs: cursor.activityAt ? new Date(cursor.activityAt).getTime() : -1,
  };
  return entries.filter(
    (entry) => compareRankedOnlineCandidates(cursorAnchor, entry) < 0,
  );
}
