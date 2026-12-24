import { describe, expect, it } from "vitest";

import {
  FREE_ENTITLEMENTS,
  resolveInterestSendCost,
  freeInterestsRemaining,
} from "../src/modules/premium/application/entitlements.js";

describe("interest send pricing", () => {
  it("gives free users their first daily interests at no cost", () => {
    expect(
      resolveInterestSendCost(FREE_ENTITLEMENTS, 40, 0, 10),
    ).toBe(0);
    expect(
      resolveInterestSendCost(FREE_ENTITLEMENTS, 40, 9, 10),
    ).toBe(0);
    expect(
      resolveInterestSendCost(FREE_ENTITLEMENTS, 40, 10, 10),
    ).toBe(40);
  });

  it("tracks remaining free interests for free users", () => {
    expect(freeInterestsRemaining(FREE_ENTITLEMENTS, 3, 10)).toBe(7);
    expect(freeInterestsRemaining(FREE_ENTITLEMENTS, 12, 10)).toBe(0);
  });

  it("charges baseCost after free daily grants for both free and premium users (no unlimited waiver)", () => {
    const premium = {
      ...FREE_ENTITLEMENTS,
      isPremium: true,
      tier: "GOLD" as const,
      features: {
        ...FREE_ENTITLEMENTS.features,
        dailyInterestLimit: 0,
      },
    };
    expect(resolveInterestSendCost(premium, 40, 2, 5)).toBe(0);
    expect(resolveInterestSendCost(premium, 40, 5, 5)).toBe(40);
    expect(freeInterestsRemaining(premium, 3, 5)).toBe(2);
    expect(freeInterestsRemaining(premium, 12, 5)).toBe(0);
  });
});
