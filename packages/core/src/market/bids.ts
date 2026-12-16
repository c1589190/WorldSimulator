import { type WorldState } from "../snapshot.js";
import { productionStock } from "../inventory-accounts.js";
import { type Id, type Pop, type Commodity, type Actor, type Recipe, type ProductionUnit } from "../domain.js";
import { requireEntry, lookup, amount, population, orderedValues, QUANTITY_EPSILON, orderedKeys, economicTick } from "../state.js";
import { marketUnitCurrency, resolveMarketDecree } from "../market-decree.js";
import { priceFloor, liveParityPrice, openingPrice } from "../monetary.js";
import { installedScale } from "../production.js";
import { type SellOffer, offerLimit, canBuy } from "../market.js";
import { type FreightBid, cheapestRoutes } from "../logistics.js";
import { recentMean } from "../economic-signal.js";
import { spendableMoney, marketSpendableBudget } from "../finance.js";
import { settlementBudget } from "../settlement.js";
import { FreightCapacity } from "../infrastructure.js";
export function supplyKey(zone: Id, good: Id): string { return JSON.stringify([zone, good]); }

type Round = "L1" | "production" | "consumption";

export function referencePrice(world: WorldState, zone: Id, good: Id): number {
  const commodity = requireEntry(world.commodities, good, "商品");
  const market = world.market_zones[zone];
  const unitCurr = market ? marketUnitCurrency(market) : undefined;
  if (market?.price_currency && unitCurr && market.price_currency !== unitCurr) {
    return Math.max(priceFloor(world, zone), liveParityPrice(world, zone, commodity));
  }
  return Math.max(priceFloor(world, zone), lookup(market?.prices ?? {}, good) ?? liveParityPrice(world, zone, commodity));
}

function householdNeed(pop: Pop, good: Commodity): number {
  switch (good.tier) {
    case "L1": return amount(pop.l1_per_capita, good.id) * population(pop);
    case "L2": return amount(pop.l2_per_capita, good.id) * population(pop);
    case "L3": return amount(pop.l3_per_capita, good.id) * population(pop);
    default: return 0;
  }
}

export function inputRetention(world: WorldState, actor: Actor, good: Id, node?: Id): number {
  let keep = 0;
  for (const unit of orderedValues(world.units)) {
    if (unit.operator_id !== actor.id || (node !== undefined && unit.node_id !== node)) continue;
    const recipe = requireEntry(world.recipes, unit.converting_to_recipe_id ?? unit.active_recipe_id, "工艺");
    keep += installedScale(world, unit, recipe) * amount(recipe.flow_inputs, good) * Math.min(unit.target_stock_periods, 1);
    for (const fundId of unit.bound_fund_ids) {
      const fund = world.funds[fundId];
      if (!fund || fund.capacity <= 0) continue;
      const mat = fund.upkeep?.material_per_capacity ?? unit.expansion?.maintenance_material_per_capacity;
      if (mat) keep += fund.capacity * amount(mat, good);
    }
  }
  return keep;
}

function localSupplies(world: WorldState, actors: readonly Actor[], good: Commodity): SellOffer[] {
  return actors.flatMap(actor => {
    if (actor.actor_type === "organization" && actor.org_kind === "inventory_investor") return [];
    const ownNeeds = actor.actor_type === "pop" ? householdNeed(actor, good) : 0;
    const qty = Math.max(0, offerLimit(actor, good.id) - ownNeeds - inputRetention(world, actor, good.id));
    return qty > 0 ? [{ seller_id: actor.id, qty }] : [];
  });
}

function desired(
  actor: Actor, world: WorldState, good: Commodity, purpose: Id, qty: number, budget: number, maxPrice: number,
): FreightBid[] {
  if (qty <= 0 || budget <= 0 || maxPrice <= 0 || !canBuy(world, actor, good)) return [];
  const tiers = resolveMarketDecree(world, actor.market_zone_id).ration_tiers[good.id];
  return [{
    good_id: good.id, buyer_id: actor.id, purpose, intent_seq: 0, desired_qty: qty, budget, max_price: maxPrice,
    priority_tier: lookup(tiers ?? {}, actor.id) ?? (good.trade_access === "restricted" ? 0 : 2),
  }];
}

function householdBids(world: WorldState, pop: Pop, goods: readonly Commodity[], round: Round, localPricing: boolean): FreightBid[] {
  const zone = world.market_zones[pop.market_zone_id];
  const unitCurr = zone ? marketUnitCurrency(zone) : undefined;
  const pending = goods.filter(good => round === "L1" ? good.tier === "L1" : good.tier === "L2" || good.tier === "L3")
    .map(good => {
      const floor = good.tier === "L1" ? inputRetention(world, pop, good.id) : 0;
      let qty = Math.max(0, householdNeed(pop, good) - Math.max(0, amount(pop.inventory, good.id) - floor));
      const price = referencePrice(world, pop.market_zone_id, good.id);
      const open = Math.max(priceFloor(world, pop.market_zone_id), openingPrice(world, pop.market_zone_id, good));
      let anchor = open;
      if (world.economy_month !== undefined) {
        const liveAnchor = Math.max(priceFloor(world, pop.market_zone_id), liveParityPrice(world, pop.market_zone_id, good));
        let recentAvg = 0;
        if (zone && (!zone.price_currency || zone.price_currency === unitCurr)) {
          const samples = zone.price_history.slice(-3)
            .map(row => amount(row, good.id))
            .filter(val => val > QUANTITY_EPSILON);
          recentAvg = recentMean(samples, world.signal_version);
        }
        anchor = Math.max(liveAnchor, recentAvg);
      }
      if (world.economy_month !== undefined && round === "consumption" && price > anchor * 3) {
        qty *= Math.sqrt((anchor * 3) / price);
      }
      return { good, qty, weighting: qty * price, price, anchor };
    });
  const money = world.economy_month === undefined
    ? spendableMoney(pop, world)
    : zone?.decree ? marketSpendableBudget(world, pop, pop.market_zone_id) : settlementBudget(world, pop);
  const weights = pending.reduce((sum, row) => sum + row.weighting, 0);
  const limit = round === "L1" ? money : Math.max(0, money * (1 - pop.savings_propensity));
  return weights > 0 ? pending.flatMap(({ good, qty, weighting, price, anchor }) => {
    const budget = limit * weighting / weights;
    const rawMax = localPricing ? lookup(pop.market_max_prices ?? {}, good.id) ??
      budget / Math.min(1, qty || 1) : Math.max(anchor * 12, price);
    const max = world.economy_month !== undefined && round === "consumption" && lookup(pop.market_max_prices ?? {}, good.id) === undefined
      ? Math.min(rawMax, Math.max(anchor * 8, price * 2))
      : rawMax;
    return desired(pop, world, good, round === "L1" ? "subsistence" : "household", qty, budget, max);
  }) : [];
}

// 只合并采购意向，设备、批次权利及原始单位仍在原账。首行编号作为订单引用。
function purchaseGroups(world: WorldState): ProductionUnit[][] {
  const rows = orderedValues(world.units);
  if (world.production_version !== 2) return rows.map(unit => [unit]);
  const groups = new Map<string, ProductionUnit[]>();
  for (const unit of rows) {
    const key = JSON.stringify([unit.operator_id, unit.market_zone_id, unit.node_id, unit.active_recipe_id,
      unit.line_state, unit.converting_to_recipe_id, unit.conversion_remaining_ticks, unit.target_stock_periods,
      unit.direct_output_to_org_id, unit.target_project_id, unit.public_sponsor_org_id, unit.credit_pool_id, unit.wage_regime]);
    const group = groups.get(key) ?? [];
    group.push(unit);
    groups.set(key, group);
  }
  return [...groups.values()];
}

function inputMargin(
  world: WorldState, recipe: Recipe, operator: Actor, id: Id, laborCost: number,
): number {
  const zoneId = operator.market_zone_id;
  const outputValue = orderedKeys(recipe.flow_outputs).reduce((sum, good) =>
    sum + amount(recipe.flow_outputs, good) * referencePrice(world, zoneId, good), 0);
  const otherInputs = orderedKeys(recipe.flow_inputs).filter(good => good !== id).reduce((sum, good) =>
    sum + amount(recipe.flow_inputs, good) * referencePrice(world, zoneId, good), 0);
  if (recipe.education !== null || outputValue <= 0) return 1.25 * referencePrice(world, zoneId, id);
  return Math.max(0, (outputValue - otherInputs - laborCost) / amount(recipe.flow_inputs, id));
}

function inputBids(
  world: WorldState, goods: readonly Commodity[], actors: readonly Actor[], routing: "local" | "legacy" | "connected" = "local",
  includeInTransit = routing === "connected",
): FreightBid[] {
  const zones = orderedValues(world.market_zones);
  const remaining = new FreightCapacity(world).remaining;
  const available = new Map<string, number>();
  const externalSupply = new Set<string>();
  const inTransit = new Map<string, number>();
  const restockWithin = 1;
  if (includeInTransit) for (const link of orderedValues(world.transport_links)) {
    for (const batch of link.in_transit) {
      if (batch.eta_tick > economicTick(world) + restockWithin || batch.status !== "in_transit" ||
        (batch.destination_bucket ?? "inventory") !== "inventory") continue;
      const key = supplyKey(batch.consignee_id, batch.good_id);
      inTransit.set(key, (inTransit.get(key) ?? 0) + batch.qty);
    }
  }
  for (const zone of zones) {
    const local = actors.filter(actor => actor.market_zone_id === zone.id);
    const paths = routing !== "local"
      ? cheapestRoutes(world, zone.id, remaining, 0, undefined, routing === "connected" ? restockWithin : Infinity)
      : [];
    for (const good of goods) {
      const offer = localSupplies(world, local, good).reduce((sum, item) => sum + item.qty, 0);
      const ownKey = supplyKey(zone.id, good.id);
      available.set(ownKey, (available.get(ownKey) ?? 0) + offer);
      if (offer <= 0 || good.trade_access !== "public") continue;
      const delivered = new Map<Id, number>();
      for (const route of paths) {
        const capacity = Math.min(...route.links.map(id => remaining.get(id)!)) / good.unit_transport_load;
        delivered.set(route.zone, Math.max(delivered.get(route.zone) ?? 0, Math.min(offer, capacity)));
      }
      for (const [target, qty] of delivered) {
        const key = supplyKey(target, good.id);
        available.set(key, (available.get(key) ?? 0) + qty);
        if (qty > 0) externalSupply.add(key);
      }
    }
  }
  const reservesByActor = new Map<Id, Map<Id, number>>();
  const all: FreightBid[] = [];
  for (const group of purchaseGroups(world)) {
    const unit = group[0]!;
    const operator = requireEntry(world.actors, unit.operator_id, "采购主体");
    const recipe = requireEntry(world.recipes, unit.converting_to_recipe_id ?? unit.active_recipe_id, "补库工艺");
    const capacity = group.reduce((sum, row) => sum + Math.min(installedScale(world, row, recipe),
      world.economy_month === undefined ? Infinity : row.planned_scale ?? Infinity) * row.target_stock_periods, 0);
    const output = group.reduce((sum, row) => sum + row.last_scale, 0);
    const laborCost = output > 0 ? group.reduce((sum, row) => sum + row.labor_bindings.reduce(
      (wages, binding) => wages + binding.wage_accrued, 0), 0) / output : 0;
    const regional = world.production_version === 2;
    const scope = regional ? JSON.stringify([operator.id, unit.node_id]) : operator.id;
    const assigned = reservesByActor.get(scope) ?? new Map<Id, number>();
    reservesByActor.set(scope, assigned);
    const availableStock = (id: Id) => {
      const stock = regional ? productionStock(operator, unit.node_id, id) : amount(operator.inventory, id);
      const ordered = regional && unit.node_id !== operator.node_id ? 0 : inTransit.get(supplyKey(operator.id, id)) ?? 0;
      return Math.max(0, stock + ordered - (assigned.get(id) ?? 0));
    };
    const inputs = orderedKeys(recipe.flow_inputs).flatMap(id => {
      const req = amount(recipe.flow_inputs, id);
      if (req <= 0) return [];
      const good = requireEntry(world.commodities, id, "补库原料");
      const owned = availableStock(id);
      const maxPrice = inputMargin(world, recipe, operator, id, laborCost);
      const purchasable = canBuy(world, operator, good) && maxPrice > 0 ? available.get(supplyKey(operator.market_zone_id, id)) ?? 0 : 0;
      return [{ good, req, maxPrice, owned, purchasable }];
    });
    const feasible = inputs.reduce((scale, row) =>
      Math.min(scale, (row.owned + row.purchasable) / row.req), capacity);
    for (const row of inputs) {
      const needs = feasible * row.req;
      assigned.set(row.good.id, (assigned.get(row.good.id) ?? 0) + Math.min(needs, row.owned));
      const qty = Math.max(0, needs - row.owned);
      const bids = desired(operator, world, row.good, `input/${unit.id}`, qty,
        Math.min(qty * row.maxPrice, qty * referencePrice(world, operator.market_zone_id, row.good.id) * 1.3),
        row.maxPrice);
      const connected = routing === "connected" && (externalSupply.has(supplyKey(operator.market_zone_id, row.good.id)) ||
        inTransit.has(supplyKey(operator.id, row.good.id)));
      all.push(...bids.map(bid => connected ? { ...bid, restock_within_ticks: restockWithin } : bid));
    }
    if (world.economy_month !== undefined && unit.line_state === "ACTIVE") {
      const upkeepNeeds: Record<Id, number> = {};
      for (const row of group) for (const fundId of row.bound_fund_ids) {
        const fund = world.funds[fundId];
        if (!fund || fund.capacity <= 0) continue;
        const mat = fund.upkeep?.material_per_capacity ?? row.expansion?.maintenance_material_per_capacity;
        if (!mat) continue;
        for (const goodId of orderedKeys(mat)) {
          const req = fund.capacity * amount(mat, goodId);
          if (req > 0) upkeepNeeds[goodId] = (upkeepNeeds[goodId] ?? 0) + req;
        }
      }
      for (const goodId of orderedKeys(upkeepNeeds)) {
        const good = requireEntry(world.commodities, goodId, "维护物料");
        const owned = availableStock(goodId);
        const need = upkeepNeeds[goodId]!;
        assigned.set(goodId, (assigned.get(goodId) ?? 0) + Math.min(need, owned));
        const qty = Math.max(0, need - owned);
        if (qty <= QUANTITY_EPSILON) continue;
        const ref = referencePrice(world, operator.market_zone_id, goodId);
        const maxPrice = Math.max(ref * 1.5, liveParityPrice(world, operator.market_zone_id, good) * 2);
        const opCash = world.market_zones[operator.market_zone_id]?.decree
          ? marketSpendableBudget(world, operator, operator.market_zone_id)
          : spendableMoney(operator, world);
        const bids = desired(operator, world, good, `upkeep/${unit.id}`, qty, Math.min(opCash * 0.25, qty * maxPrice), maxPrice);
        const connected = routing === "connected" && (externalSupply.has(supplyKey(operator.market_zone_id, goodId)) ||
          inTransit.has(supplyKey(operator.id, goodId)));
        all.push(...bids.map(bid => connected ? { ...bid, restock_within_ticks: restockWithin } : bid));
      }
    }
  }
  return all;
}

export { householdBids, inputBids, desired, localSupplies };
