import type { MapMarket, WorkbenchCurrency } from "@worldsim/runtime";

export const referenceSelection = "converted";

export function priceIn(market: MapMarket | undefined, good: string, selection: string, money?: WorkbenchCurrency) {
  const price = market?.prices?.[good];
  if (!market || price === undefined) return undefined;
  if (selection !== referenceSelection) return market.currency === selection ? price : undefined;
  const rate = money?.rates[market.currency]?.rate;
  return rate === undefined ? undefined : price * rate;
}
