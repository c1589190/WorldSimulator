import { operationIndex } from "./state.js";
import { effectiveMandates } from "./authority.js";
import type { Id } from "./domain.js";
import { lendingCapacity, originateLoan, spendableMoney } from "./finance.js";
import type { Journal } from "./ledger.js";
import type { BuyIntent, SellOffer } from "./market.js";
import { compareIds, type WorldState } from "./snapshot.js";
import { amount, finiteQuantity, orderedValues, population, QUANTITY_EPSILON, requireEntry } from "./state.js";

export interface CommodityPositionPolicy {
  readonly investor: Id;
  readonly good: Id;
  readonly cash_fraction: number;
  readonly maximum_position: number;
  readonly credit_to_equity: number;
  readonly maintenance_margin: number;
  readonly risk_premium: number;
}

type Scoped<T> = T & { zone: Id; good: Id };

export function commodityPositions(world: WorldState, policies: readonly CommodityPositionPolicy[], journal: Journal):
  { buy: Scoped<BuyIntent>[]; sell: Scoped<SellOffer>[] } {
  const buy: Scoped<BuyIntent>[] = [];
  const sell: Scoped<SellOffer>[] = [];
  const seen = new Set<Id>();
  for (const rule of [...policies].sort((a, b) => compareIds(a.investor, b.investor))) {
    if (seen.has(rule.investor)) throw new Error("同一专户仅管理一种商品持仓");
    seen.add(rule.investor);
    for (const value of [rule.cash_fraction, rule.maximum_position, rule.credit_to_equity, rule.maintenance_margin, rule.risk_premium]) {
      finiteQuantity(value, "商品持仓参数");
    }
    if (rule.cash_fraction > 1 || rule.maintenance_margin > 1) throw new Error("商品持仓比例无效");
    const holder = requireEntry(world.actors, rule.investor, "商品持仓人");
    if (holder.actor_type !== "organization" || holder.org_kind !== "inventory_investor") throw new Error("商品持仓须使用专户");
    const good = requireEntry(world.commodities, rule.good, "持仓商品");
    if (good.kind !== "flow" || good.trade_access !== "public") throw new Error("该商品不可建立市场持仓");
    const zone = requireEntry(world.market_zones, holder.market_zone_id, "持仓市场");
    const price = amount(zone.prices, good.id);
    const previous = amount(zone.price_history.at(-2) ?? zone.price_history[0] ?? {}, good.id);
    if (price <= 0 || previous <= 0) continue;
    const pool = holder.preferred_credit_pool_id ? world.actors[holder.preferred_credit_pool_id] : undefined;
    const held = amount(holder.inventory, good.id);
    const residents = orderedValues(world.actors).filter(actor => actor.actor_type === "pop" && actor.market_zone_id === zone.id);
    let needs = 0;
    let unmet = 0;
    for (const actor of residents) {
      if (actor.actor_type !== "pop") continue;
      const demand = population(actor) * amount(actor.l1_per_capita, good.id);
      needs += demand;
      unmet += demand * (1 - actor.l1_satisfaction);
    }
    const holdingCost = amount(holder.stock_spoilage_rates ?? {}, good.id);
    const expected = price / previous - 1 + (needs > 0 ? unmet / needs : 0) - holdingCost;
    const debt = Object.values(holder.loans).reduce((sum, principal) => sum + principal, 0);
    const equity = held * price + spendableMoney(holder) - debt;
    const forced = held > 0 && debt > 0 && equity < rule.maintenance_margin * held * price;
    if (held > 0 && (forced || expected < 0)) {
      sell.push({ zone: zone.id, good: good.id, seller_id: holder.id, qty: held, forced: true });
      world.op_log.push({ op_id: "INVENTORY/" + world.tick + "/" + operationIndex(world), tick: world.tick,
        actor_id: holder.id, mandate_id: null, op_type: forced ? "ForcedInventorySale" : "InventoryExit",
        summary: "将持仓送入正常现货竞价", payload: { good: good.id, quantity: held, equity, debt, expected } });
      continue;
    }
    const permit = effectiveMandates(world, "portfolio_inventory", holder.id)
      .find(grant => grant.principal_id === holder.id && grant.agent_id === holder.id);
    const interest = pool?.actor_type === "credit_pool" ? pool.base_interest_rate : 0;
    if (!permit || expected <= interest + rule.risk_premium || held >= rule.maximum_position) continue;
    const maxPrice = price * (1 + expected - interest - rule.risk_premium);
    const quantity = rule.maximum_position - held;
    if (!Number.isFinite(quantity * maxPrice)) throw new Error("商品购入额度无效");
    const cash = spendableMoney(holder) * rule.cash_fraction;
    const credit = pool?.actor_type === "credit_pool" && pool.currency === holder.currency ? lendingCapacity(pool,
      Math.max(0, Math.min(quantity * maxPrice - cash, equity * rule.credit_to_equity - debt))) : 0;
    if (pool?.actor_type === "credit_pool" && credit > QUANTITY_EPSILON) {
      originateLoan(world, pool, holder, credit, { term: 4, amortization: 0.25,
        overdueThreshold: 2, inventoryCollateral: good.id }, journal);
    }
    const budget = Math.min(quantity * maxPrice, cash + credit, spendableMoney(holder));
    if (budget > 0) buy.push({ zone: zone.id, good: good.id, buyer_id: holder.id,
      purpose: "inventory_position", priority_tier: 10, intent_seq: 0, desired_qty: quantity, budget, max_price: maxPrice });
  }
  return { buy, sell };
}
