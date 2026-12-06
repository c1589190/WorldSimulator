import type { Amounts, Id, MarketZone } from "./domain.js";
import { exchange } from "./monetary.js";
import { compareIds, type WorldState } from "./snapshot.js";
import { lookup, orderedKeys, orderedValues, QUANTITY_EPSILON, requireEntry } from "./state.js";

export type CurrencySettlementPolicy =
  | { readonly mode: "exclusive" }
  | { readonly mode: "multi_currency"; readonly allowed_currencies: readonly Id[] | "any" };

export type GovernanceStatus = "core" | "integrated" | "occupied" | "military_admin";

export interface MarketTaxCode {
  sales_tax_by_good?: Amounts;
  sales_tax_by_tier?: Amounts;
  corporate_profit_tax: number;
  wealth_tax_rate?: number;
  inventory_tax_rate?: number;
}

export interface MarketDecree {
  unit_of_account: Id;
  tax_currencies: Id[];
  settlement_policy: CurrencySettlementPolicy;
  fiscal_account_id: Id | null;
  tax_code: MarketTaxCode;
  minimum_wage: number;
  wage_priority: boolean;
  collective_bargaining_weight: number;
  price_caps: Amounts;
  ration_tiers: Record<Id, Amounts>;
  ltv_limit?: number;
  min_reserve_ratio: number;
  deposit_insurance: boolean;
  ban_inventory_investment: boolean;
  ban_portfolio_exchange: boolean;
  open_offer_shares: Amounts;
  public_pricing_owners: Id[];
  governance_status: GovernanceStatus;
}

export interface MarketMonthlyReport {
  zone_id: Id;
  month: number;
  unit_of_account: Id;
  governance_status: GovernanceStatus;
  assessed_tax: number;
  collected_tax: number;
  turnover_by_currency: Amounts;
}

export function marketUnitCurrency(zone: Readonly<MarketZone>): Id {
  return zone.decree?.unit_of_account ?? zone.currency;
}

export function hasMarketDecrees(world: Readonly<WorldState>): boolean {
  return orderedValues(world.market_zones).some(zone => zone.decree !== undefined);
}

/** Resolve effective market decree, falling back to legacy `zone` + `state_economy[country_id]` settings. */
export function resolveMarketDecree(world: Readonly<WorldState>, zoneId: Id): MarketDecree {
  const zone = requireEntry(world.market_zones, zoneId, "市场区");
  if (zone.decree) return zone.decree;

  const regime = world.state_economy?.[zone.country_id];
  const openOfferShares: Amounts = {};
  for (const [orgId, share] of Object.entries(regime?.regulation.open_offer_shares ?? {})) {
    if (world.actors[orgId]?.market_zone_id === zoneId) openOfferShares[orgId] = share;
  }
  const publicOwners = [...(regime?.regulation.public_pricing_owners ?? [])];
  if (regime?.state_holding_org_id && !publicOwners.includes(regime.state_holding_org_id)) {
    publicOwners.push(regime.state_holding_org_id);
  }

  return {
    unit_of_account: zone.currency,
    tax_currencies: [zone.currency],
    settlement_policy: { mode: "exclusive" },
    fiscal_account_id: regime?.tax_code.treasury_id ?? null,
    tax_code: {
      ...(regime?.tax_code.sales_tax_by_good ? { sales_tax_by_good: { ...regime.tax_code.sales_tax_by_good } } : {}),
      ...(regime?.tax_code.sales_tax_by_tier ? { sales_tax_by_tier: { ...regime.tax_code.sales_tax_by_tier } } : {}),
      corporate_profit_tax: regime?.tax_code.corporate_profit_tax ?? 0,
      ...(regime?.tax_code.wealth_tax_rate !== undefined ? { wealth_tax_rate: regime.tax_code.wealth_tax_rate } : {}),
      ...(regime?.tax_code.inventory_tax_rate !== undefined ? { inventory_tax_rate: regime.tax_code.inventory_tax_rate } : {}),
    },
    minimum_wage: lookup(regime?.regulation.minimum_wages ?? {}, zoneId) ?? 0,
    wage_priority: Boolean(regime?.regulation.wage_priority_zones?.includes(zoneId)),
    collective_bargaining_weight: regime?.regulation.collective_bargaining_weight ?? 0,
    price_caps: { ...zone.price_caps },
    ration_tiers: Object.fromEntries(Object.entries(zone.ration_tiers).map(([good, tiers]) => [good, { ...tiers }])),
    ...(regime?.regulation.ltv_limit !== undefined ? { ltv_limit: regime.regulation.ltv_limit } : {}),
    min_reserve_ratio: regime?.central_bank.min_reserve_ratio ?? 0,
    deposit_insurance: Boolean(regime?.central_bank.deposit_insurance),
    ban_inventory_investment: Boolean(regime?.regulation.ban_inventory_investment),
    ban_portfolio_exchange: Boolean(regime?.regulation.ban_portfolio_exchange),
    open_offer_shares: openOfferShares,
    public_pricing_owners: publicOwners,
    governance_status: "core",
  };
}

/** Measure recent appreciation (positive) or depreciation (negative) of `code` vs previous FX quote. */
export function currencyRecentAppreciation(world: Readonly<WorldState>, code: Id): number {
  const money = world.monetary;
  if (!money) return 0;
  const current = lookup(money.rates, code)?.rate;
  if (!current || current <= QUANTITY_EPSILON) return 0;
  const history = money.rate_history;
  if (!history?.length) return 0;
  let prev = history.at(-1)?.[code];
  if (prev === current && history.length >= 2) prev = history.at(-2)?.[code];
  if (!prev || prev <= QUANTITY_EPSILON) return 0;
  return current / prev - 1;
}

/** Return currencies accepted for market settlement in Gresham spending order (weakest/depreciating first). */
export function acceptedMarketCurrencies(world: Readonly<WorldState>, zoneId: Id): Id[] {
  const zone = requireEntry(world.market_zones, zoneId, "市场区");
  const unitCurr = marketUnitCurrency(zone);
  if (!world.monetary) return [unitCurr];

  const decree = resolveMarketDecree(world, zoneId);
  if (decree.settlement_policy.mode === "exclusive") return [unitCurr];

  const raw = decree.settlement_policy.allowed_currencies === "any"
    ? orderedKeys(world.monetary.currencies)
    : [unitCurr, ...decree.settlement_policy.allowed_currencies];
  const unique = [...new Set(raw)].filter(code =>
    lookup(world.monetary!.currencies, code) !== undefined &&
    exchange(world, 1, code, unitCurr) !== undefined,
  );

  return unique.sort((a, b) => {
    const appDiff = currencyRecentAppreciation(world, a) - currencyRecentAppreciation(world, b);
    if (Math.abs(appDiff) > QUANTITY_EPSILON) return appDiff;
    if (a !== b && (a === unitCurr || b === unitCurr)) return a === unitCurr ? -1 : 1;
    return compareIds(a, b);
  });
}
