import { isIndiaCountry } from "./checkout-gateway.js";

export type MoneyCurrency = "INR" | "USD";

/** Default INR per 1 USD when economy config has no rate. */
export const DEFAULT_USD_INR_RATE = 85;

export function normalizeMoneyCurrency(
  value: string | null | undefined,
): MoneyCurrency {
  return (value ?? "").trim().toUpperCase() === "INR" ? "INR" : "USD";
}

export function chargeCurrencyForCountry(
  country: string | null | undefined,
): MoneyCurrency {
  return isIndiaCountry(country) ? "INR" : "USD";
}

/**
 * Convert minor units (paise/cents) between INR and USD using INR-per-USD rate.
 * Same currency → unchanged. Rounds to nearest minor unit (min 1 if input > 0).
 */
export function convertAmountMinor(
  amountMinor: number,
  fromCurrency: string,
  toCurrency: string,
  usdInrRate: number,
): number {
  const from = normalizeMoneyCurrency(fromCurrency);
  const to = normalizeMoneyCurrency(toCurrency);
  if (!Number.isFinite(amountMinor) || amountMinor <= 0) return 0;
  if (from === to) return Math.round(amountMinor);

  const rate =
    Number.isFinite(usdInrRate) && usdInrRate > 0
      ? usdInrRate
      : DEFAULT_USD_INR_RATE;

  let converted: number;
  if (from === "USD" && to === "INR") {
    converted = amountMinor * rate;
  } else {
    // INR → USD
    converted = amountMinor / rate;
  }

  const rounded = Math.round(converted);
  return rounded > 0 ? rounded : 1;
}

export function presentMoneyForCountry(input: {
  amountMinor: number;
  currency: string;
  country: string | null | undefined;
  usdInrRate: number;
}): { amountMinor: number; currency: MoneyCurrency } {
  const currency = chargeCurrencyForCountry(input.country);
  return {
    amountMinor: convertAmountMinor(
      input.amountMinor,
      input.currency,
      currency,
      input.usdInrRate,
    ),
    currency,
  };
}

const INDIA_YEARLY_INR_OVERRIDES: Record<
  string,
  { expectedUsdCents: number; inrPaise: number }
> = {
  MILOX_PLUS: { expectedUsdCents: 1990, inrPaise: 200_000 },
  MILOX_GOLD: { expectedUsdCents: 3990, inrPaise: 400_000 },
  MILOX_ELITE: { expectedUsdCents: 5990, inrPaise: 600_000 },
  MILOX_CONNECT: { expectedUsdCents: 19999, inrPaise: 2_000_000 },
};

/**
 * Resolve localized subscription cycle amount in minor units.
 * Preserves international USD pricing and monthly INR pricing while aligning
 * India yearly website pricing with Google Play (₹2,000 / ₹4,000 / ₹6,000 / ₹20,000).
 */
export function resolvePlanCycleMoney(input: {
  planCode: string;
  billingCycle: string;
  amountMinor: number;
  baseCurrency: string;
  chargeCurrency: string | null | undefined;
  usdInrRate: number;
}): { amountMinor: number; currency: MoneyCurrency } {
  const from = normalizeMoneyCurrency(input.baseCurrency);
  if (!input.chargeCurrency) {
    return { amountMinor: input.amountMinor, currency: from };
  }
  const to = normalizeMoneyCurrency(input.chargeCurrency);
  if (to === "INR" && from === "USD" && input.billingCycle === "YEARLY") {
    const override = INDIA_YEARLY_INR_OVERRIDES[input.planCode.toUpperCase()];
    if (override && input.amountMinor === override.expectedUsdCents) {
      return { amountMinor: override.inrPaise, currency: "INR" };
    }
  }
  return {
    amountMinor: convertAmountMinor(input.amountMinor, from, to, input.usdInrRate),
    currency: to,
  };
}
