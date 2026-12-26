import type { SocialStrikeKind } from "@prisma/client";

export const SOCIAL_STRIKE_KINDS = [
  "FIRE",
  "LOVE",
  "LIGHTNING",
  "DIAMOND",
  "ROYAL",
] as const satisfies readonly SocialStrikeKind[];

export const SOCIAL_STRIKE_COSTS: Record<SocialStrikeKind, number> = {
  FIRE: 5,
  LOVE: 10,
  LIGHTNING: 15,
  DIAMOND: 25,
  ROYAL: 40,
};

const SOCIAL_STRIKE_RANK: Record<SocialStrikeKind, number> = {
  FIRE: 1,
  LOVE: 2,
  LIGHTNING: 3,
  DIAMOND: 4,
  ROYAL: 5,
};

export const SOCIAL_STRIKE_LABELS: Record<SocialStrikeKind, string> = {
  FIRE: "Fire",
  LOVE: "Love",
  LIGHTNING: "Lightning",
  DIAMOND: "Diamond",
  ROYAL: "Royal",
};

export interface StrikeCountFields {
  fireStrikeCount?: number | null;
  loveStrikeCount?: number | null;
  lightningStrikeCount?: number | null;
  diamondStrikeCount?: number | null;
  royalStrikeCount?: number | null;
}

export function isSocialStrikeKind(value: string): value is SocialStrikeKind {
  return (SOCIAL_STRIKE_KINDS as readonly string[]).includes(value);
}

export function strikeCost(kind: SocialStrikeKind): number {
  return SOCIAL_STRIKE_COSTS[kind];
}

export function strikeCountField(
  kind: SocialStrikeKind,
):
  | "fireStrikeCount"
  | "loveStrikeCount"
  | "lightningStrikeCount"
  | "diamondStrikeCount"
  | "royalStrikeCount" {
  switch (kind) {
    case "FIRE":
      return "fireStrikeCount";
    case "LOVE":
      return "loveStrikeCount";
    case "LIGHTNING":
      return "lightningStrikeCount";
    case "DIAMOND":
      return "diamondStrikeCount";
    case "ROYAL":
      return "royalStrikeCount";
  }
}

/** Highest count wins; ties go to the higher-ranked strike type. */
export function resolveTopStrikeKind(
  counts: StrikeCountFields,
): SocialStrikeKind | null {
  let top: SocialStrikeKind | null = null;
  let topCount = 0;
  for (const kind of SOCIAL_STRIKE_KINDS) {
    const count = counts[strikeCountField(kind)] ?? 0;
    if (count <= 0) continue;
    if (
      top == null ||
      count > topCount ||
      (count === topCount && SOCIAL_STRIKE_RANK[kind] > SOCIAL_STRIKE_RANK[top])
    ) {
      top = kind;
      topCount = count;
    }
  }
  return top;
}

export function presentStrikeCatalog(): object[] {
  return SOCIAL_STRIKE_KINDS.map((kind) => ({
    kind,
    label: SOCIAL_STRIKE_LABELS[kind],
    cost: SOCIAL_STRIKE_COSTS[kind],
  }));
}

export function presentStrikeTotals(row: {
  strikeCount?: number | null;
  strikePeopleCount?: number | null;
} & StrikeCountFields): {
  strikeCount: number;
  strikePeopleCount: number;
  topStrikeType: SocialStrikeKind | null;
  fireStrikeCount: number;
  loveStrikeCount: number;
  lightningStrikeCount: number;
  diamondStrikeCount: number;
  royalStrikeCount: number;
} {
  return {
    strikeCount: row.strikeCount ?? 0,
    strikePeopleCount: row.strikePeopleCount ?? 0,
    topStrikeType: resolveTopStrikeKind(row),
    fireStrikeCount: row.fireStrikeCount ?? 0,
    loveStrikeCount: row.loveStrikeCount ?? 0,
    lightningStrikeCount: row.lightningStrikeCount ?? 0,
    diamondStrikeCount: row.diamondStrikeCount ?? 0,
    royalStrikeCount: row.royalStrikeCount ?? 0,
  };
}
