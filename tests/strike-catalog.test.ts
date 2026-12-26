import { describe, expect, it } from "vitest";

import {
  presentStrikeTotals,
  resolveTopStrikeKind,
  SOCIAL_STRIKE_COSTS,
} from "../src/modules/strikes/application/strike-catalog.js";

describe("strike catalog", () => {
  it("charges the agreed Milox Points for each strike type", () => {
    expect(SOCIAL_STRIKE_COSTS).toEqual({
      FIRE: 5,
      LOVE: 10,
      LIGHTNING: 15,
      DIAMOND: 25,
      ROYAL: 40,
    });
  });

  it("picks the type with the highest count", () => {
    expect(
      resolveTopStrikeKind({
        fireStrikeCount: 4,
        loveStrikeCount: 2,
        lightningStrikeCount: 1,
        diamondStrikeCount: 0,
        royalStrikeCount: 3,
      }),
    ).toBe("FIRE");
  });

  it("breaks count ties with the higher-ranked strike type", () => {
    expect(
      resolveTopStrikeKind({
        fireStrikeCount: 2,
        loveStrikeCount: 2,
        lightningStrikeCount: 2,
        diamondStrikeCount: 2,
        royalStrikeCount: 2,
      }),
    ).toBe("ROYAL");
  });

  it("returns null when nobody has sent a strike", () => {
    expect(resolveTopStrikeKind({})).toBeNull();
  });

  it("exposes the total received for every strike type", () => {
    expect(
      presentStrikeTotals({
        strikeCount: 6,
        strikePeopleCount: 2,
        fireStrikeCount: 3,
        loveStrikeCount: 1,
        lightningStrikeCount: 0,
        diamondStrikeCount: 2,
        royalStrikeCount: 0,
      }),
    ).toEqual({
      strikeCount: 6,
      strikePeopleCount: 2,
      topStrikeType: "FIRE",
      fireStrikeCount: 3,
      loveStrikeCount: 1,
      lightningStrikeCount: 0,
      diamondStrikeCount: 2,
      royalStrikeCount: 0,
    });
  });
});
