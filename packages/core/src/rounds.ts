import type { Actor, Commodity, Id, Pop, Recipe } from "./domain.js";
import { spendableMoney } from "./finance.js";
import type { Journal } from "./ledger.js";
import { cheapestRoutes, SeasonLogistics, type FreightBid, type FreightOffer } from "./logistics.js";
import { atPrice, canBuy, clearPool, offerLimit, type MarketClearing, type SellOffer } from "./market.js";
import { installedScale } from "./production.js";
import { openingPrice, priceFloor } from "./monetary.js";
import type { WorldState } from "./snapshot.js";
import { amount, lookup, orderedKeys, orderedValues, population, requireEntry } from "./state.js";

type Round = "L1" | "production" | "consumption";

export function referencePrice(world: WorldState, zone: Id, good: Id): number {
  const commodity = requireEntry(world.commodities, good, "商品");
  return Math.max(priceFloor(world, zone), lookup(world.market_zones[zone]?.prices ?? {}, good) ?? openingPrice(world, zone, commodity));
}

function householdNeed(pop: Pop, good: Commodity): number {
  switch (good.tier) {
    case "L1": return amount(pop.l1_per_capita, good.id) * population(pop);
    case "L2": return amount(pop.l2_per_capita, good.id) * population(pop);
    case "L3": return amount(pop.l3_per_capita, good.id) * population(pop);
    default: return 0;
  }
}

export function inputRetention(world: WorldState, actor: Actor, good: Id): number {
  let keep = 0;
  for (const unit of orderedValues(world.units)) {
    if (unit.operator_id !== actor.id) continue;
    const recipe = requireEntry(world.recipes, unit.converting_to_recipe_id ?? unit.active_recipe_id, "工艺");
    keep += installedScale(world, unit, recipe) * amount(recipe.flow_inputs, good) * Math.min(unit.target_stock_periods, 1);
  }
  return keep;
}

function localSupplies(world: WorldState, actors: readonly Actor[], good: Commodity): SellOffer[] {
  return actors.flatMap(actor => {
    const ownNeeds = actor.actor_type === "pop" ? householdNeed(actor, good) : 0;
    const qty = Math.max(0, offerLimit(actor, good.id) - ownNeeds - inputRetention(world, actor, good.id));
    return qty > 0 ? [{ seller_id: actor.id, qty }] : [];
  });
}

function desired(
  actor: Actor, world: WorldState, good: Commodity, purpose: Id, qty: number, budget: number, maxPrice: number,
): FreightBid[] {
  if (qty <= 0 || budget <= 0 || maxPrice <= 0 || !canBuy(world, actor, good)) return [];
  const tiers = world.market_zones[actor.market_zone_id]?.ration_tiers[good.id];
  return [{
    good_id: good.id, buyer_id: actor.id, purpose, intent_seq: 0, desired_qty: qty, budget, max_price: maxPrice,
    priority_tier: lookup(tiers ?? {}, actor.id) ?? (good.trade_access === "restricted" ? 0 : 2),
  }];
}

function householdBids(world: WorldState, pop: Pop, goods: readonly Commodity[], round: Round): FreightBid[] {
  const pending = goods.filter(good => round === "L1" ? good.tier === "L1" : good.tier === "L2" || good.tier === "L3")
    .map(good => {
      const floor = good.tier === "L1" ? inputRetention(world, pop, good.id) : 0;
      const qty = Math.max(0, householdNeed(pop, good) - Math.max(0, amount(pop.inventory, good.id) - floor));
      const price = referencePrice(world, pop.market_zone_id, good.id);
      return { good, qty, weighting: qty * price, price };
    });
  const money = spendableMoney(pop);
  const weights = pending.reduce((sum, row) => sum + row.weighting, 0);
  const limit = round === "L1" ? money : Math.max(0, money * (1 - pop.savings_propensity));
  return weights > 0 ? pending.flatMap(({ good, qty, weighting, price }) =>
    desired(pop, world, good, round === "L1" ? "subsistence" : "household", qty, limit * weighting / weights,
      Math.max(openingPrice(world, pop.market_zone_id, good) * 12, price))) : [];
}

function inputMargin(
  world: WorldState, recipe: Recipe, operator: Actor, id: Id, unitId: Id,
): number {
  const unit = world.units[unitId]!;
  const zoneId = operator.market_zone_id;
  const outputValue = orderedKeys(recipe.flow_outputs).reduce((sum, good) =>
    sum + amount(recipe.flow_outputs, good) * referencePrice(world, zoneId, good), 0);
  const laborCost = unit.last_scale > 0
    ? unit.labor_bindings.reduce((sum, binding) => sum + binding.wage_accrued, 0) / unit.last_scale : 0;
  const otherInputs = orderedKeys(recipe.flow_inputs).filter(good => good !== id).reduce((sum, good) =>
    sum + amount(recipe.flow_inputs, good) * referencePrice(world, zoneId, good), 0);
  if (recipe.education !== null || outputValue <= 0) return 1.25 * referencePrice(world, zoneId, id);
  return Math.max(0, (outputValue - otherInputs - laborCost) / amount(recipe.flow_inputs, id));
}

function inputBids(
  world: WorldState, goods: readonly Commodity[], actors: readonly Actor[], planFreight = false,
): FreightBid[] {
  const zones = orderedValues(world.market_zones);
  const remaining = new Map(orderedValues(world.transport_links).map(link => [link.id, link.phys_capacity]));
  const available = new Map<string, number>();
  for (const zone of zones) {
    const local = actors.filter(actor => actor.market_zone_id === zone.id);
    const paths = planFreight ? cheapestRoutes(world, zone.id, remaining) : [];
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
      }
    }
  }
  const reservesByActor = new Map<Id, Map<Id, number>>();
  const all: FreightBid[] = [];
  for (const unit of orderedValues(world.units)) {
    const operator = requireEntry(world.actors, unit.operator_id, "采购主体");
    const recipe = requireEntry(world.recipes, unit.converting_to_recipe_id ?? unit.active_recipe_id, "补库工艺");
    const capacity = installedScale(world, unit, recipe) * unit.target_stock_periods;
    const assigned = reservesByActor.get(operator.id) ?? new Map<Id, number>();
    reservesByActor.set(operator.id, assigned);
    const inputs = orderedKeys(recipe.flow_inputs).flatMap(id => {
      const req = amount(recipe.flow_inputs, id);
      if (req <= 0) return [];
      const good = requireEntry(world.commodities, id, "补库原料");
      const owned = Math.max(0, amount(operator.inventory, id) - (assigned.get(id) ?? 0));
      const maxPrice = inputMargin(world, recipe, operator, id, unit.id);
      const purchasable = canBuy(world, operator, good) && maxPrice > 0 ? available.get(supplyKey(operator.market_zone_id, id)) ?? 0 : 0;
      return [{ good, req, maxPrice, owned, purchasable }];
    });
    const feasible = inputs.reduce((scale, row) =>
      Math.min(scale, (row.owned + row.purchasable) / row.req), capacity);
    for (const row of inputs) {
      const needs = feasible * row.req;
      assigned.set(row.good.id, (assigned.get(row.good.id) ?? 0) + Math.min(needs, row.owned));
      const qty = Math.max(0, needs - row.owned);
      all.push(...desired(operator, world, row.good, `input/${unit.id}`, qty,
        Math.min(qty * row.maxPrice, qty * referencePrice(world, operator.market_zone_id, row.good.id) * 1.3),
        row.maxPrice));
    }
  }
  return all;
}

function externalAndRestrictedBids(world: WorldState, actors: readonly Actor[], goods: readonly Commodity[]): FreightBid[] {
  return actors.flatMap(actor => goods.flatMap(good => {
    const price = referencePrice(world, actor.market_zone_id, good.id);
    if (actor.actor_type === "external_market") {
      const qty = amount(actor.buy_caps, good.id);
      return desired(actor, world, good, "external", qty, Math.min(spendableMoney(actor) * 0.25, qty * price * 1.1),
        Math.max(openingPrice(world, actor.market_zone_id, good) * 1.15, price));
    }
    if (good.trade_access !== "restricted" || actor.actor_type !== "organization") return [];
    const budget = spendableMoney(actor) * 0.15;
    return desired(actor, world, good, "procurement", budget / price, budget, price * 1.25);
  }));
}

function reserveBudgets(world: WorldState, requests: readonly FreightBid[]): FreightBid[] {
  const sums = new Map<Id, number>();
  for (const row of requests) sums.set(row.buyer_id, (sums.get(row.buyer_id) ?? 0) + row.budget);
  return requests.map(row => {
    const buyer = requireEntry(world.actors, row.buyer_id, "买方");
    const total = sums.get(buyer.id)!;
    const fraction = Math.min(1, spendableMoney(buyer) / total);
    return { ...row, budget: row.budget * fraction };
  });
}

function supplyKey(zone: Id, good: Id): string { return JSON.stringify([zone, good]); }

export function runMarketRounds(world: WorldState, logistics: SeasonLogistics, journal: Journal): MarketClearing[] {
  const allActors = orderedValues(world.actors).filter(actor => actor.actor_type !== "credit_pool");
  const commodities = orderedValues(world.commodities).filter(good => good.kind === "flow" && good.trade_access !== "non_market");
  const zones = orderedValues(world.market_zones);
  const zoneActors = new Map(zones.map(zone => [zone.id, allActors.filter(actor => actor.market_zone_id === zone.id)]));
  const results: MarketClearing[] = [];

  const subsistence = allActors.flatMap(actor => actor.actor_type === "pop" ? householdBids(world, actor, commodities, "L1") : []);
  const inputs = inputBids(world, commodities, allActors, true);
  const routingBids = reserveBudgets(world, [...subsistence, ...inputs, ...externalAndRestrictedBids(world, allActors, commodities)]);
  const localDemand = new Map<string, number>();
  for (const row of routingBids) {
    const zone = world.actors[row.buyer_id]!.market_zone_id;
    const id = supplyKey(zone, row.good_id);
    const ref = referencePrice(world, zone, row.good_id);
    localDemand.set(id, (localDemand.get(id) ?? 0) + atPrice(row, ref));
  }

  const availableForExport: FreightOffer[] = [];
  const locality = new Map<string, number>();
  for (const zone of zones) for (const good of commodities) {
    if (good.trade_access !== "public") continue;
    const offers = localSupplies(world, zoneActors.get(zone.id)!, good);
    const supplied = offers.reduce((sum, offer) => sum + offer.qty, 0);
    const key = supplyKey(zone.id, good.id);
    const local = Math.min(supplied, localDemand.get(key) ?? 0);
    const fraction = supplied > 0 ? local / supplied : 0;
    locality.set(key, localDemand.get(key) ? local / localDemand.get(key)! : 0);
    for (const offer of offers) {
      availableForExport.push({
        seller_id: offer.seller_id, good_id: good.id,
        qty: offer.qty * (1 - fraction), committed_local: offer.qty * fraction,
      });
    }
  }
  const freight = routingBids.map(row => {
    const buyer = world.actors[row.buyer_id]!;
    const covered = locality.get(supplyKey(buyer.market_zone_id, row.good_id)) ?? 0;
    return { ...row, desired_qty: row.desired_qty * (1 - covered), budget: row.budget * (1 - covered) };
  });
  const transport = logistics.clear(availableForExport, freight);
  const pendingDeliveries = new Map<string, number>();
  for (const dispatch of transport.dispatches) {
    if (dispatch.status !== "in_transit") continue;
    const key = JSON.stringify([dispatch.consignee_id, dispatch.good_id]);
    pendingDeliveries.set(key, (pendingDeliveries.get(key) ?? 0) + dispatch.qty);
  }

  for (const round of ["L1", "production", "consumption"] as const) {
    let roundBids: FreightBid[];
    if (round === "production") {
      const pending = new Map(pendingDeliveries);
      const restock = inputBids(world, commodities, allActors).map(bid => {
        const key = JSON.stringify([bid.buyer_id, bid.good_id]);
        const future = Math.min(bid.desired_qty, pending.get(key) ?? 0);
        pending.set(key, (pending.get(key) ?? 0) - future);
        return { ...bid, desired_qty: bid.desired_qty - future };
      }).filter(row => row.desired_qty > 0);
      roundBids = [...restock, ...externalAndRestrictedBids(world, allActors, commodities)];
    } else {
      roundBids = allActors.flatMap(actor =>
        actor.actor_type === "pop" ? householdBids(world, actor, commodities, round) : []);
    }
    const allocated = reserveBudgets(world, roundBids);
    for (const zone of zones) for (const good of commodities) {
      const bids = allocated.filter(bid => bid.good_id === good.id && world.actors[bid.buyer_id]!.market_zone_id === zone.id);
      const routine = round === "L1" ? good.tier === "L1" : round === "consumption"
        ? good.tier === "L2" || good.tier === "L3" : good.tier === "industrial" || good.tier === "strategic";
      if (!routine && !bids.length) continue;
      const ids = new Set(bids.map(buyer => buyer.buyer_id));
      const offers = localSupplies(world, zoneActors.get(zone.id)!, good).filter(offer => !ids.has(offer.seller_id));
      results.push(clearPool(world, zone.id, good.id, offers, bids, journal, good.trade_access !== "restricted"));
    }
  }
  return results;
}
