import { type WorldState } from "../snapshot.js";
import { type EconomyPolicies, type ReservePolicy } from "../policies.js";
import { orderedValues, orderedKeys, sumAmounts, QUANTITY_EPSILON, amount } from "../state.js";
import { type Amounts, type Id, type CreditPool } from "../domain.js";
import { marketUnitCurrency, resolveMarketDecree } from "../market-decree.js";
import { currencyAuthority } from "../monetary.js";
import { poolLoans } from "../finance.js";

/** Merge persistent country regimes from `world.state_economy` and `zone.decree` with explicit per-turn `options.policies` overrides. */
export function resolveDynamicPolicies(world: WorldState, override?: EconomyPolicies): EconomyPolicies {
  const regimes = world.state_economy ?? {};
  const decreeZones = orderedValues(world.market_zones).filter(zone => zone.decree !== undefined);
  const hasAuthorities = Boolean(world.monetary?.authorities && orderedKeys(world.monetary.authorities).length);
  if (!orderedKeys(regimes).length && !decreeZones.length && !hasAuthorities) return override ?? {};

  const minimumWages: Amounts = {};
  const wagePriorityZones = new Set<Id>(override?.labor_market?.wage_priority_zones ?? []);
  const minReserveRatio: Amounts = {};
  const reserves: ReservePolicy[] = [...(override?.reserves ?? [])];
  let fxMarket = override?.fx_market;

  const regimesByCurrency: Record<Id, "floating" | "managed" | "fixed"> = {};
  const lowerRates: Record<Id, number> = {};
  const upperRates: Record<Id, number> = {};

  for (const countryId of orderedKeys(regimes)) {
    const regime = regimes[countryId]!;
    for (const [zoneId, wage] of Object.entries(regime.regulation.minimum_wages ?? {})) {
      minimumWages[zoneId] = Math.max(minimumWages[zoneId] ?? 0, wage);
    }
    for (const zoneId of regime.regulation.wage_priority_zones ?? []) wagePriorityZones.add(zoneId);
    for (const rule of regime.regulation.reserve_rules ?? []) {
      if (!reserves.some(existing => existing.mandate_id === rule.mandate_id && existing.good_id === rule.good_id)) {
        reserves.push(rule);
      }
    }
    if (regime.central_bank.min_reserve_ratio > 0) {
      for (const actor of orderedValues(world.actors)) {
        if (actor.actor_type === "credit_pool" && actor.country_id === countryId) {
          minReserveRatio[actor.id] = Math.max(minReserveRatio[actor.id] ?? 0, regime.central_bank.min_reserve_ratio);
        }
      }
    }
    if (world.monetary) {
      const countryZones = orderedValues(world.market_zones).filter(z => z.country_id === countryId);
      const codes = new Set<Id>(countryZones.map(z => marketUnitCurrency(z)));
      for (const [code, spec] of Object.entries(world.monetary.currencies)) {
        if (spec.issuer_country_id === countryId) codes.add(code);
      }
      for (const code of codes) {
        regimesByCurrency[code] = regime.central_bank.fx_regime;
        if (regime.central_bank.fx_regime === "managed" && regime.central_bank.fx_band) {
          if (regime.central_bank.fx_band.lower !== null) lowerRates[code] = regime.central_bank.fx_band.lower;
          if (regime.central_bank.fx_band.upper !== null) upperRates[code] = regime.central_bank.fx_band.upper;
        }
      }
    }
  }

  for (const zone of decreeZones) {
    const decree = zone.decree!;
    if (decree.minimum_wage > 0) minimumWages[zone.id] = Math.max(minimumWages[zone.id] ?? 0, decree.minimum_wage);
    if (decree.wage_priority) wagePriorityZones.add(zone.id);
    if (decree.min_reserve_ratio > 0) {
      for (const actor of orderedValues(world.actors)) {
        if (actor.actor_type === "credit_pool" && actor.market_zone_id === zone.id) {
          minReserveRatio[actor.id] = Math.max(minReserveRatio[actor.id] ?? 0, decree.min_reserve_ratio);
        }
      }
    }
  }

  if (world.monetary?.authorities) {
    for (const code of orderedKeys(world.monetary.authorities)) {
      const auth = world.monetary.authorities[code]!;
      regimesByCurrency[code] = auth.fx_regime;
      if (auth.fx_regime === "managed" && auth.fx_band) {
        if (auth.fx_band.lower !== null) lowerRates[code] = auth.fx_band.lower;
        if (auth.fx_band.upper !== null) upperRates[code] = auth.fx_band.upper;
      } else {
        delete lowerRates[code];
        delete upperRates[code];
      }
    }
  }

  if (!fxMarket && world.monetary && orderedKeys(regimesByCurrency).length) {
    const uniqueRegimes = new Set(Object.values(regimesByCurrency));
    const topRegime = uniqueRegimes.size === 1 ? [...uniqueRegimes][0]! : "floating";
    fxMarket = {
      regime: topRegime,
      regimes_by_currency: regimesByCurrency,
      ...(orderedKeys(lowerRates).length ? { lower_rates: lowerRates } : {}),
      ...(orderedKeys(upperRates).length ? { upper_rates: upperRates } : {}),
    };
  }

  for (const [zoneId, wage] of Object.entries(override?.labor_market?.minimum_wages ?? {})) {
    minimumWages[zoneId] = wage;
  }
  for (const [poolId, ratio] of Object.entries(override?.minimum_reserve_ratio ?? {})) {
    minReserveRatio[poolId] = ratio;
  }

  // Transactions resolve these unkeyed restrictions from their own market decree.
  return {
    ...override,
    ...(orderedKeys(minReserveRatio).length ? { minimum_reserve_ratio: minReserveRatio } : {}),
    ...(reserves.length ? { reserves } : {}),
    ...(fxMarket ? { fx_market: fxMarket } : {}),
    labor_market: {
      ...override?.labor_market,
      ...(orderedKeys(minimumWages).length ? { minimum_wages: minimumWages } : {}),
      ...(wagePriorityZones.size ? { wage_priority_zones: [...wagePriorityZones].sort() } : {}),
    },
  };
}

function bankCentralBankPolicy(world: WorldState, pool: CreditPool) {
  const auth = currencyAuthority(world, pool.currency);
  if (auth) return auth;
  return world.state_economy?.[pool.country_id]?.central_bank;
}

/**
 * Endogenously update commercial bank lending and deposit rates from central bank policy rate,
 * loan-to-deposit liquidity pressure, and solvency cushion (active for countries with `state_economy` or currency authorities).
 */
export function updateBankInterestRates(world: WorldState): void {
  if (world.economy_month === undefined) return;
  for (const actor of orderedValues(world.actors)) {
    if (actor.actor_type !== "credit_pool") continue;
    const cb = bankCentralBankPolicy(world, actor);
    if (!cb) continue;
    const pool: CreditPool = actor;
    const minReserve = Math.max(pool.reserve_ratio, resolveMarketDecree(world, pool.market_zone_id).min_reserve_ratio,
      "min_reserve_ratio" in cb ? cb.min_reserve_ratio : 0);
    const deposits = sumAmounts(pool.deposits_in);
    const loans = poolLoans(pool);
    const ldr = deposits > QUANTITY_EPSILON ? loans / deposits : 0;
    const excessLiquidity = deposits > QUANTITY_EPSILON
      ? Math.max(0, (pool.cash - deposits * minReserve) / deposits)
      : pool.cash > QUANTITY_EPSILON ? 0.5 : 0;
    const minCap = loans * Math.max(pool.min_capital_ratio, 0.04);
    const capitalStress = minCap > QUANTITY_EPSILON && pool.capital_equity < minCap * 1.5
      ? Math.min(0.03, 0.015 * (1 - Math.max(0, pool.capital_equity) / (minCap * 1.5)))
      : 0;
    const liquidityPremium = Math.max(0, ldr - 0.75) * 0.025;
    const liquidityDiscount = Math.min(0.008, excessLiquidity * 0.01);
    const targetLoanRate = Math.max(0.001, Math.min(0.10,
      cb.policy_rate + 0.004 + liquidityPremium + capitalStress - liquidityDiscount));
    const spread = Math.max(0.002, targetLoanRate * 0.35);
    const targetDepositRate = Math.max(0.0005, targetLoanRate - spread);
    pool.base_interest_rate = Number((0.5 * pool.base_interest_rate + 0.5 * targetLoanRate).toFixed(6));
    pool.deposit_interest_rate = Number((0.5 * pool.deposit_interest_rate + 0.5 * targetDepositRate).toFixed(6));
  }
}

export function countryCollectiveBargaining(world: WorldState, countryId: Id): number {
  const weight = world.state_economy?.[countryId]?.regulation.collective_bargaining_weight ?? 0;
  return Math.max(0, Math.min(1, weight));
}

export function countryDepositInsurance(world: WorldState, countryId: Id, fallback = false): boolean {
  return fallback || Boolean(world.state_economy?.[countryId]?.central_bank.deposit_insurance);
}

export function countryLtvLimit(world: WorldState, countryId: Id, fallback?: number): number | undefined {
  return fallback ?? world.state_economy?.[countryId]?.regulation.ltv_limit;
}

export function countryBanInventory(world: WorldState, countryId: Id, fallback = false): boolean {
  return fallback || Boolean(world.state_economy?.[countryId]?.regulation.ban_inventory_investment);
}

export function countryBanPortfolioExchange(world: WorldState, countryId: Id, fallback = false): boolean {
  return fallback || Boolean(world.state_economy?.[countryId]?.regulation.ban_portfolio_exchange);
}

export function countryOpenOfferShare(world: WorldState, orgId: Id, countryId: Id): number {
  return amount(world.state_economy?.[countryId]?.regulation.open_offer_shares ?? {}, orgId);
}

export function isPublicPricingOwner(world: WorldState, ownerId: Id, countryId: Id): boolean {
  const regime = world.state_economy?.[countryId];
  if (!regime) return false;
  if (regime.regulation.public_pricing_owners?.includes(ownerId)) return true;
  return regime.state_holding_org_id !== undefined && regime.state_holding_org_id === ownerId;
}

export { bankCentralBankPolicy };
