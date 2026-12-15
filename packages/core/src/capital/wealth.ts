import { type BuyIntent, type SellOffer } from "../market.js";
import { type Id, type CreditPool, type ProductionUnit, type Pop, type Actor, type Organization } from "../domain.js";
import { type FxPressure } from "../portfolio-exchange.js";
import { type WorldState } from "../snapshot.js";
import { orderedKeys, population, amount, orderedValues, QUANTITY_EPSILON, economicTick, operationIndex } from "../state.js";
import { referencePrice } from "../rounds.js";
import { spendableMoney } from "../finance.js";
import { exchange } from "../monetary.js";
import { type Journal } from "../ledger.js";
import { payableQuantity, settlePayments } from "../settlement.js";

export interface HouseholdPortfolio {
  buy: (BuyIntent & { zone: Id; good: Id })[];
  sell: (SellOffer & { zone: Id; good: Id; minimum_price?: number })[];
  fx: FxPressure[];
}

type Opportunity =
  | { kind: "deposit"; rate: number; pool: CreditPool }
  | { kind: "goods"; rate: number; good: Id; quote: number; arbitrage?: { source_zone: Id; landed_cost: number; max_qty: number; max_price: number } }
  | { kind: "currency"; rate: number; code: Id }
  | { kind: "industry"; rate: number; unit: ProductionUnit; quantity: number };

function consumptionBudget(world: WorldState, pop: Pop): number {
  let cost = 0;
  for (const basket of [pop.l1_per_capita, pop.l2_per_capita, pop.l3_per_capita]) for (const good of orderedKeys(basket)) {
    cost += Math.max(0, population(pop) * amount(basket, good) - amount(pop.inventory, good)) *
      referencePrice(world, pop.market_zone_id, good);
  }
  return cost;
}

function fullBasketCost(world: WorldState, pop: Pop): number {
  let cost = 0;
  for (const basket of [pop.l1_per_capita, pop.l2_per_capita, pop.l3_per_capita]) for (const good of orderedKeys(basket)) {
    cost += population(pop) * amount(basket, good) * referencePrice(world, pop.market_zone_id, good);
  }
  return cost;
}

export function householdRiskSurplus(world: WorldState, pop: Pop): {
  liquid: number;
  needCost: number;
  fullBasket: number;
  obligations: number;
  surplus: number;
} {
  const obligations = payableObligations(world, pop);
  const needCost = consumptionBudget(world, pop);
  const fullBasket = fullBasketCost(world, pop);
  const liquid = spendableMoney(pop, world);
  const surplus = Math.max(0, liquid - Math.max(needCost * 1.25, fullBasket * 4) - obligations);
  return { liquid, needCost, fullBasket, obligations, surplus };
}

function popWealth(world: WorldState, pop: Pop): { total: number; ownedCapital: number } {
  const liquid = spendableMoney(pop, world);
  const ownedCapital = orderedValues(world.funds)
    .filter(fund => fund.owner_id === pop.id && fund.capacity > 0)
    .reduce((sum, fund) => sum + fund.capacity * fund.valuation_per_unit, 0);
  const trading = orderedKeys(pop.trading_inventory ?? {}).reduce((sum, good) =>
    sum + amount(pop.trading_inventory ?? {}, good) * referencePrice(world, pop.market_zone_id, good), 0);
  const foreign = Object.entries(pop.foreign_wallets ?? {}).reduce((sum, [code, id]) => {
    const wallet = world.actors[id];
    if (!wallet || !pop.currency) return sum;
    return sum + (exchange(world, spendableMoney(wallet, world), code, pop.currency) ?? 0);
  }, 0);
  const foreignCash = Object.entries(pop.cash_by_currency ?? {}).reduce((sum, [code, qty]) => {
    if (!pop.currency || qty <= QUANTITY_EPSILON) return sum;
    return sum + (exchange(world, qty, code, pop.currency) ?? 0);
  }, 0);
  return { total: liquid + foreignCash + ownedCapital + trading + foreign, ownedCapital };
}

/** Compute live traded-goods purchasing-power ratio of `target` currency relative to `base` currency (values < 1 mean `target` is overvalued vs goods). */
function liveGoodsParity(world: WorldState, baseCurrency: Id, targetCurrency: Id): number | undefined {
  const baseZones = orderedValues(world.market_zones).filter(zone => zone.currency === baseCurrency);
  const targetZones = orderedValues(world.market_zones).filter(zone => zone.currency === targetCurrency);
  if (!baseZones.length || !targetZones.length) return undefined;
  let logSum = 0;
  let count = 0;
  for (const good of orderedValues(world.commodities)) {
    if (good.kind !== "flow" || good.trade_access !== "public") continue;
    const basePrices = baseZones.map(z => amount(z.prices, good.id)).filter(p => p > 0);
    const targetPrices = targetZones.map(z => amount(z.prices, good.id)).filter(p => p > 0);
    if (!basePrices.length || !targetPrices.length) continue;
    const avgBase = basePrices.reduce((a, b) => a + b, 0) / basePrices.length;
    const avgTarget = targetPrices.reduce((a, b) => a + b, 0) / targetPrices.length;
    const targetInBase = exchange(world, avgTarget, targetCurrency, baseCurrency);
    if (!targetInBase || targetInBase <= 0) continue;
    logSum += Math.log(avgBase / targetInBase);
    count++;
  }
  return count > 0 ? Math.exp(logSum / count) : undefined;
}

export function payableObligations(world: WorldState, pop: Actor): number {
  let reserve = 0;
  for (const claim of orderedValues(world.claims)) {
    if (claim.payer_id !== pop.id || claim.asset !== "money") continue;
    reserve += claim.arrears;
    if (claim.active && claim.rule_type === "fixed") reserve += claim.rate_or_amount;
  }
  for (const poolId of orderedKeys(pop.loans)) {
    const pool = world.actors[poolId];
    if (pool?.actor_type !== "credit_pool") continue;
    for (const loan of Object.values(pool.loans_out)) {
      if (loan.borrower_id !== pop.id) continue;
      const mature = loan.is_working_capital || economicTick(world) - loan.originated_tick >= loan.term_ticks;
      reserve += loan.principal * (loan.interest_rate + (mature ? 1 : loan.amortization_rate));
    }
  }
  return reserve;
}

function reserveWindow(world: WorldState, from: Id, to: Id): Actor | undefined {
  const money = world.monetary;
  if (!money) return undefined;
  const channel = money.channels?.find(item => item.from === from && item.to === to);
  const account = money.channels ? channel?.pay_account : money.reserves[to];
  return account ? world.actors[account] : undefined;
}

function fxWallet(world: WorldState, owner: Pop, code: Id): Organization {
  const wallets = owner.foreign_wallets ??= {};
  const key = wallets[code] ?? (owner.id + "/wallet/" + code);
  const known = world.actors[key];
  if (known) {
    if (wallets[code] !== key || known.actor_type !== "organization" || known.org_kind !== "foreign_wallet") {
      throw new Error("外币钱包归属或编号冲突 " + key);
    }
    return known;
  }
  const wallet: Organization = {
    id: key, name: owner.name + " " + code, actor_type: "organization", org_kind: "foreign_wallet",
    currency: code, node_id: owner.node_id, country_id: owner.country_id, market_zone_id: owner.market_zone_id,
    cash: 0, inventory: {}, deposits: {}, loans: {}, isolated_reserves: {}, preferred_credit_pool_id: null,
    tick_claim_income: 0, tick_wage_income: 0, tick_operating_income: 0, tax_rate: 0, reserve_spoilage_rate: 0,
  };
  world.actors[key] = wallet;
  wallets[code] = key;
  return wallet;
}

function convert(world: WorldState, from: Actor, to: Actor, request: number, journal: Journal, fx: FxPressure[]): void {
  if (!from.currency || !to.currency || from.currency === to.currency) return;
  const window = reserveWindow(world, from.currency, to.currency);
  const rate = exchange(world, 1, from.currency, to.currency);
  if (!window || !rate) return;
  const qty = Math.min(request, spendableMoney(from, world) * rate);
  const supply = spendableMoney(window, world);
  const payment = { category: "fx" as const, currency: to.currency, recipient: to, perUnit: 1 };
  const payable = payableQuantity(world, from, [payment], qty, spendableMoney(from, world));
  const reference = `WEALTH/${economicTick(world)}/${operationIndex(world)}`;
  const settlement = payable.qty > 0 ? settlePayments(world, from, [payment], payable.qty, journal, reference) : undefined;
  if (settlement) {
    fx.push({ code: to.currency, reserve_id: window.id, demand: qty, supply });
    fx.push({ code: from.currency, demand: 0, supply: settlement.cost, source_sale: true });
    world.op_log.push({ op_id: reference, actor_id: from.id, tick: world.tick, mandate_id: null,
      op_type: "HouseholdExchange", summary: "住户从同一资产预算换汇",
      payload: { wallet: to.id, requested: qty, paid: settlement.cost, received: settlement.payments[0]?.received ?? 0 } });
  }
}

export { type Opportunity, reserveWindow, popWealth, liveGoodsParity, convert, fxWallet };
