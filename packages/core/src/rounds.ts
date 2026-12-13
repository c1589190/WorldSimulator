import { recentMean } from "./economic-signal.js";
import { operationIndex } from "./state.js";
import type { Actor, Commodity, Id, Pop, Recipe } from "./domain.js";
import type { commodityPositions } from "./commodity-positions.js";
import { marketSpendableBudget, spendableMoney } from "./finance.js";
import type { Journal } from "./ledger.js";
import { quoteLocalMarket, type LocalMarketPolicy, type LocalOffer } from "./local-pricing.js";
import { effectiveMandates, effectivePriceCap } from "./authority.js";
import { marketUnitCurrency, resolveMarketDecree } from "./market-decree.js";
import type { EconomyPolicies } from "./policies.js";
import { activePassages, cheapestRoutes, routePayerKey, SeasonLogistics, type FreightBid, type FreightOffer, type LogisticsResult, type Route } from "./logistics.js";
import { FreightCapacity } from "./infrastructure.js";
import { inventoryLocations } from "./inventory-accounts.js";
import { findNodeFreightRoute, usesNodeFreight } from "./node-freight.js";
import { atPrice, canBuy, clearPool, offerLimit, type Fill, type MarketClearing, type SellOffer } from "./market.js";
import { installedScale, type UnitProduction } from "./production.js";
import { exchange, liveParityPrice, openingPrice, priceFloor } from "./monetary.js";
import { settlementBudget } from "./settlement.js";
import type { WorldState } from "./snapshot.js";
import { countryOpenOfferShare, isPublicPricingOwner } from "./state-economy.js";
import { amount, economicTick, lookup, orderedKeys, orderedValues, population, QUANTITY_EPSILON, requireEntry } from "./state.js";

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

export function inputRetention(world: WorldState, actor: Actor, good: Id): number {
  let keep = 0;
  for (const unit of orderedValues(world.units)) {
    if (unit.operator_id !== actor.id) continue;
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
  for (const unit of orderedValues(world.units)) {
    const operator = requireEntry(world.actors, unit.operator_id, "采购主体");
    const recipe = requireEntry(world.recipes, unit.converting_to_recipe_id ?? unit.active_recipe_id, "补库工艺");
    const capacity = Math.min(installedScale(world, unit, recipe), world.economy_month === undefined ? Infinity :
      unit.planned_scale ?? Infinity) * unit.target_stock_periods;
    const assigned = reservesByActor.get(operator.id) ?? new Map<Id, number>();
    reservesByActor.set(operator.id, assigned);
    const inputs = orderedKeys(recipe.flow_inputs).flatMap(id => {
      const req = amount(recipe.flow_inputs, id);
      if (req <= 0) return [];
      const good = requireEntry(world.commodities, id, "补库原料");
      const ordered = inTransit.get(supplyKey(operator.id, id)) ?? 0;
      const owned = Math.max(0, amount(operator.inventory, id) + ordered - (assigned.get(id) ?? 0));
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
      const bids = desired(operator, world, row.good, `input/${unit.id}`, qty,
        Math.min(qty * row.maxPrice, qty * referencePrice(world, operator.market_zone_id, row.good.id) * 1.3),
        row.maxPrice);
      const connected = routing === "connected" && (externalSupply.has(supplyKey(operator.market_zone_id, row.good.id)) ||
        inTransit.has(supplyKey(operator.id, row.good.id)));
      all.push(...bids.map(bid => connected ? { ...bid, restock_within_ticks: restockWithin } : bid));
    }
    if (world.economy_month !== undefined && unit.line_state === "ACTIVE") {
      const upkeepNeeds: Record<Id, number> = {};
      for (const fundId of unit.bound_fund_ids) {
        const fund = world.funds[fundId];
        if (!fund || fund.capacity <= 0) continue;
        const mat = fund.upkeep?.material_per_capacity ?? unit.expansion?.maintenance_material_per_capacity;
        if (!mat) continue;
        for (const goodId of orderedKeys(mat)) {
          const req = fund.capacity * amount(mat, goodId);
          if (req > 0) upkeepNeeds[goodId] = (upkeepNeeds[goodId] ?? 0) + req;
        }
      }
      for (const goodId of orderedKeys(upkeepNeeds)) {
        const good = requireEntry(world.commodities, goodId, "维护物料");
        const ordered = inTransit.get(supplyKey(operator.id, goodId)) ?? 0;
        const owned = Math.max(0, amount(operator.inventory, goodId) + ordered - (assigned.get(goodId) ?? 0));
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

function runUnifiedMarkets(
  world: WorldState, logistics: SeasonLogistics, goods: readonly Commodity[], actors: readonly Actor[],
  costs: ReadonlyMap<string, ReadonlyMap<Id, { value: number; volume: number }>>,
  beforeFreight?: (projected: LogisticsResult) => void, positions?: ReturnType<typeof commodityPositions>,
  procurement: NonNullable<EconomyPolicies["procurement"]> = [],
  openOffers: NonNullable<EconomyPolicies["open_offer"]> = [],
  extraBids: readonly FreightBid[] = [],
): MarketClearing[] {
  const orders: FreightBid[] = [];
  for (const actor of actors) if (actor.actor_type === "pop") {
    const household = householdBids(world, actor, goods, "L1", true);
    const daily = householdBids(world, actor, goods, "consumption", true);
    const cash = world.market_zones[actor.market_zone_id]?.decree
      ? marketSpendableBudget(world, actor, actor.market_zone_id)
      : settlementBudget(world, actor);
    const afterFood = Math.max(0, cash - household.reduce((sum, bid) =>
      sum + Math.min(bid.budget, bid.desired_qty * referencePrice(world, actor.market_zone_id, bid.good_id)), 0));
    orders.push(...household.map(bid => ({ ...bid, restock_within_ticks: 0, priority_tier: 0 })));
    orders.push(...daily.map(bid => ({
      ...bid, budget: cash ? bid.budget * afterFood / cash : 0, restock_within_ticks: 0, priority_tier: 2,
    })));
  }
  orders.push(...inputBids(world, goods, actors, "connected").map(bid => ({ ...bid, restock_within_ticks: 1, priority_tier: 1 })));
  orders.push(...externalAndRestrictedBids(world, actors, goods).map(bid => ({ ...bid, restock_within_ticks: 1 })));
  orders.push(...(positions?.buy ?? []).map(({ zone: _zone, good, ...bid }): FreightBid =>
    ({ ...bid, good_id: good, restock_within_ticks: 1, destination_bucket: "trading_inventory" })));
  for (const rule of procurement) {
    const grant = requireEntry(world.mandates, rule.mandate_id, "采购授权");
    const buyer = requireEntry(world.actors, grant.agent_id, "政府采购账户");
    if (!effectiveMandates(world, "public_procurement", grant.target_ref).some(row => row.id === grant.id)) continue;
    const good = requireEntry(world.commodities, grant.target_ref, "采购商品");
    const spent = world.op_log.filter(op => op.tick === world.tick && op.mandate_id === grant.id && op.op_type === "PublicProcurement")
      .reduce((sum, op) => sum + Number(op.payload.paid), 0);
    orders.push(...desired(buyer, world, good, "procurement/" + grant.id, rule.qty,
      Math.min(rule.budget, Math.max(0, (grant.params.maximum ?? 0) - spent)), rule.max_price).map(bid =>
      ({ ...bid, restock_within_ticks: rule.delivery_months })));
  }
  orders.push(...extraBids);
  const offers: FreightOffer[] = [];
  for (const zone of orderedValues(world.market_zones)) {
    const locals = actors.filter(actor => actor.market_zone_id === zone.id);
    for (const good of goods) for (const offer of localSupplies(world, locals, good)) {
      const actor = world.actors[offer.seller_id]!;
      const cost = costs.get(supplyKey(zone.id, good.id))?.get(actor.id);
      const rawMin = actor.actor_type === "organization" ? amount(actor.market_min_prices ?? {}, good.id) : 0;
      const zoneCurr = marketUnitCurrency(zone);
      const convertedMin = rawMin > 0 && world.monetary && zone.decree && actor.currency && actor.currency !== zoneCurr
        ? (exchange(world, rawMin, actor.currency, zoneCurr) ?? rawMin)
        : rawMin;
      const unitCost = cost && cost.volume > QUANTITY_EPSILON ? cost.value / cost.volume : 0;
      const imputedPopFloor = actor.actor_type === "pop" && Boolean(world.state_economy?.[actor.country_id]) && unitCost <= QUANTITY_EPSILON
        ? liveParityPrice(world, zone.id, good) * 0.55
        : 0;
      const minimum = Math.max(unitCost, convertedMin, imputedPopFloor);
      offers.push({ ...offer, good_id: good.id, ...(minimum > 0 && { minimum_price: minimum }) });
    }
  }
  offers.push(...(positions?.sell ?? []).map(({ zone: _zone, good, ...offer }): FreightOffer =>
    ({ ...offer, good_id: good, stock_bucket: "trading_inventory" })));
  const bids = reserveBudgets(world, orders.filter(order => order.budget > QUANTITY_EPSILON));
  const physicalGoods = new Set(Object.values(world.freight_network?.markets ?? {}).flat());
  const splitOffers = offers.flatMap(offer => {
    if (!physicalGoods.has(offer.good_id)) return [offer];
    const owner = world.actors[offer.seller_id]!;
    const locations = inventoryLocations(owner, offer.good_id, offer.stock_bucket ?? "inventory");
    const total = locations.reduce((sum, [, qty]) => sum + qty, 0);
    if (locations.length === 1 && locations[0]![0] === owner.node_id) return [offer];
    if (total <= QUANTITY_EPSILON) return [];
    return locations.map(([origin_node_id, qty]) => ({ ...offer, origin_node_id, qty: offer.qty * qty / total }));
  });
  const listed = strategicSupply(world, splitOffers, bids, openOffers);
  if (beforeFreight) beforeFreight(logistics.previewClear(listed, bids, true));
  logistics.clear(listed, bids);
  for (const fill of logistics.filledOrders) if (fill.bid.purpose.startsWith("procurement/")) {
    world.op_log.push({ op_id: `PROCUREMENT/${economicTick(world)}/${operationIndex(world)}`, tick: world.tick,
      actor_id: fill.bid.buyer_id, mandate_id: fill.bid.purpose.slice("procurement/".length),
      op_type: "PublicProcurement", summary: "政府采购实际成交",
      payload: { qty: fill.qty, paid: fill.paid, good: fill.bid.good_id } });
  }
  const byOrder = new Map<string, typeof logistics.filledOrders>();
  for (const fill of logistics.filledOrders) {
    const key = intentKey(fill.bid);
    const existing = byOrder.get(key) ?? [];
    existing.push(fill);
    byOrder.set(key, existing);
  }
  const matches = new Map<string, FreightBid[]>();
  for (const bid of bids) {
    const zone = world.actors[bid.buyer_id]!.market_zone_id;
    const key = supplyKey(zone, bid.good_id);
    const group = matches.get(key) ?? [];
    group.push(bid);
    matches.set(key, group);
  }
  for (const zone of orderedValues(world.market_zones)) zone.funded_shortfall = {};
  return [...matches.values()].map(group => {
    const first = group[0]!;
    const zone = world.market_zones[world.actors[first.buyer_id]!.market_zone_id]!;
    const comparison = referencePrice(world, zone.id, first.good_id);
    const sales = new Map<Id, number>();
    const buys: Fill[] = group.map(row => {
      const { good_id: _good, restock_within_ticks: _delivery, destination_bucket: _bucket, ...bid } = row;
      const fills = byOrder.get(intentKey(row)) ?? [];
      for (const fill of fills) sales.set(fill.seller_id, (sales.get(fill.seller_id) ?? 0) + fill.qty);
      const bought_qty = fills.reduce((sum, fill) => sum + fill.qty, 0);
      return { ...bid, bought_qty, paid_money: fills.reduce((sum, fill) => sum + fill.paid, 0),
        affordable_qty: Math.max(bought_qty, atPrice(bid, comparison)) };
    });
    const volume = buys.reduce((sum, buy) => sum + buy.bought_qty, 0);
    zone.funded_shortfall![first.good_id] = buys.reduce((sum, buy) => sum + buy.affordable_qty - buy.bought_qty, 0);
    const payments = buys.reduce((sum, buy) => sum + buy.paid_money, 0);
    const price = volume > QUANTITY_EPSILON ? payments / volume : comparison;
    if (volume > QUANTITY_EPSILON) {
      zone.prices[first.good_id] = price;
      if (zone.decree) zone.price_currency = marketUnitCurrency(zone);
    }
    const supply = listed.filter(offer => offer.good_id === first.good_id && world.actors[offer.seller_id]!.market_zone_id === zone.id)
      .reduce((sum, offer) => sum + offer.qty, 0);
    return { zone_id: zone.id, good_id: first.good_id, price, volume, payments, supply, buys,
      sales: [...sales].map(([seller_id, qty]) => ({ seller_id, qty })) };
  });
}

function strategicSupply(world: WorldState, raw: readonly FreightOffer[], bids: readonly FreightBid[],
  openOffers: NonNullable<EconomyPolicies["open_offer"]>): FreightOffer[] {
  const result: FreightOffer[] = [];
  const mandatoryShares = new Map<Id, number>();
  for (const rule of openOffers) {
    const grant = requireEntry(world.mandates, rule.mandate_id, "强制公开供给授权");
    if (!(rule.competitive_share >= 0 && rule.competitive_share <= 1) ||
      !effectiveMandates(world, "open_offer", grant.target_ref).some(item => item.id === grant.id)) {
      throw new Error("强制公开供给额度或授权无效 " + grant.id);
    }
    mandatoryShares.set(grant.target_ref, Math.max(mandatoryShares.get(grant.target_ref) ?? 0, rule.competitive_share));
  }
  const orderedLinks = orderedValues(world.transport_links);
  const remaining = new FreightCapacity(world).remaining;
  const passages = activePassages(world, orderedLinks);
  const feeAccounts = new Set<Id>();
  let maxCap = 0;
  for (const link of orderedLinks) {
    feeAccounts.add(link.carrier_org_id);
    if (link.customs_org_id) feeAccounts.add(link.customs_org_id);
    maxCap = Math.max(maxCap, remaining.get(link.id)!);
  }
  const routeContext = { links: orderedLinks, passages };
  const routeCache = new Map<string, Map<Id, Route[]>>();
  const originZone = (source: FreightOffer) => source.origin_node_id
    ? world.nodes[source.origin_node_id]!.market_zone_id : world.actors[source.seller_id]!.market_zone_id;
  for (const zone of orderedValues(world.market_zones)) {
    for (const good of new Set(raw.filter(offer => originZone(offer) === zone.id)
      .map(offer => offer.good_id))) {
      const goodObj = world.commodities[good]!;
      const canShip = goodObj.trade_access === "public" && maxCap / goodObj.unit_transport_load > QUANTITY_EPSILON;
      const supply = raw.filter(offer => offer.good_id === good);
      const orders = bids.filter(bid => bid.good_id === good && world.actors[bid.buyer_id]!.market_zone_id === zone.id);
      const controlled = new Map<string, FreightOffer>();
      const local: LocalOffer[] = [];
      for (const source of supply) {
        const owner = world.actors[source.seller_id]!;
        const origin = originZone(source);
        const reference = referencePrice(world, origin, good);
        const ask = Math.max(priceFloor(world, origin), source.minimum_price ?? reference * 0.7);
        if (origin !== zone.id) {
          const buyer = orders[0];
          if (!buyer || !canShip) continue;
          const payer = world.actors[buyer.buyer_id]!;
          const horizon = Math.max(...orders.map(order => order.restock_within_ticks ?? 0));
          if (source.origin_node_id || usesNodeFreight(world, good, origin, zone.id)) {
            const month = economicTick(world);
            const physical = findNodeFreightRoute(world, {
              origin_node_id: source.origin_node_id ?? owner.node_id, destination_node_id: buyer.destination_node_id ?? payer.node_id,
              earliest_month: month, latest_month: month + horizon,
            }, world.monetary ? payer : undefined);
            if (physical.reachable) {
              const native = marketUnitCurrency(world.market_zones[origin]!);
              const zoneCurr = marketUnitCurrency(zone);
              const qty = Math.min(source.qty, physical.route.load_capacity / goodObj.unit_transport_load);
              local.push({ seller_id: JSON.stringify(["import", source.seller_id, source.stock_bucket, source.origin_node_id]),
                qty, ask: (exchange(world, reference, native, zoneCurr) ?? reference) + physical.route.cost,
                holding_cost: 0, competitive_only: true });
            }
            continue;
          }
          const cacheKey = JSON.stringify([origin, routePayerKey(world.monetary ? payer : undefined, feeAccounts), horizon]);
          let byZone = routeCache.get(cacheKey);
          if (!byZone) {
            byZone = new Map<Id, Route[]>();
            for (const path of cheapestRoutes(world, origin, remaining, 0, world.monetary ? payer : undefined, horizon, routeContext)) {
              const bucket = byZone.get(path.zone);
              if (bucket) bucket.push(path);
              else byZone.set(path.zone, [path]);
            }
            routeCache.set(cacheKey, byZone);
          }
          const route = byZone.get(zone.id)?.[0];
          if (!route) continue;
          const cargo = Math.min(source.qty, ...route.links.map(id =>
            (remaining.get(id) ?? 0) / world.commodities[good]!.unit_transport_load));
          const native = marketUnitCurrency(world.market_zones[origin]!);
          const zoneCurr = marketUnitCurrency(zone);
          const channel = world.monetary?.channels?.find(row => row.from === zoneCurr && row.to === native);
          const window = world.monetary?.channels ? channel?.pay_account : world.monetary?.reserves[native];
          const financed = !world.monetary || zoneCurr === native ? cargo : window
            ? Math.min(cargo, spendableMoney(world.actors[window]!, world) / reference) : 0;
          if (financed > 0) local.push({ seller_id: JSON.stringify(["import", source.seller_id, source.stock_bucket]),
            qty: financed, ask: (exchange(world, reference, native, zoneCurr) ?? reference) + route.cost,
            holding_cost: 0, competitive_only: true });
          continue;
        }
        const blocks = owner.actor_type === "organization" ? owner.control_blocks ?? {} : {};
        const ownerZone = world.market_zones[origin];
        const ownerDecree = resolveMarketDecree(world, origin);
        const mandatory = Math.max(mandatoryShares.get(owner.id) ?? 0,
          ownerZone?.decree ? amount(ownerDecree.open_offer_shares, owner.id) : countryOpenOfferShare(world, owner.id, owner.country_id));
        const shares = source.forced || source.stock_bucket ? [] : orderedKeys(blocks).map(id => [id, blocks[id]! * (1 - mandatory)] as const);
        const remainingShare = 1 - shares.reduce((sum, [, share]) => sum + share, 0);
        for (const [control, share] of [...shares, [null, remainingShare] as const]) {
          if (share <= 0) continue;
          const id = JSON.stringify([source.seller_id, source.stock_bucket, control, ...(source.origin_node_id ? [source.origin_node_id] : [])]);
          const qty = source.qty * share;
          const publicControl = control !== null && (ownerZone?.decree
            ? ownerDecree.public_pricing_owners.includes(control)
            : isPublicPricingOwner(world, control, owner.country_id));
          local.push({ seller_id: id, qty, ask, holding_cost: owner.actor_type === "organization"
            ? reference * amount(owner.stock_spoilage_rates ?? {}, good) : 0,
          competitive_only: publicControl || (control === null && (mandatory > 0 || owner.actor_type !== "organization" || owner.org_kind !== "enterprise")),
          ...(source.forced && { forced: true }) });
          controlled.set(id, { ...source, qty, minimum_price: ask, offer_id: id });
        }
      }
      const previous = referencePrice(world, zone.id, good);
      const cap = effectivePriceCap(world, zone.id, good);
      const unitCurr = marketUnitCurrency(zone);
      const tick = world.monetary ? 10 ** -(world.monetary.currencies[unitCurr]?.decimals ?? 6) : 1e-6;
      const outcome = quoteLocalMarket(orders, local, previous, cap, tick, { mode: "strategic" });
      for (const listing of outcome.listed) {
        const original = controlled.get(listing.seller_id);
        if (!original) continue;
        result.push({ ...original, qty: listing.qty, quote: Math.max(listing.ask, outcome.quote.price) });
      }
    }
  }
  return result;
}

function externalAndRestrictedBids(world: WorldState, actors: readonly Actor[], goods: readonly Commodity[]): FreightBid[] {
  return actors.flatMap(actor => goods.flatMap(good => {
    const price = referencePrice(world, actor.market_zone_id, good.id);
    if (actor.actor_type === "external_market") {
      const qty = amount(actor.buy_caps, good.id);
      return desired(actor, world, good, "external", qty, Math.min(spendableMoney(actor, world) * 0.25, qty * price * 1.1),
        Math.max(openingPrice(world, actor.market_zone_id, good) * 1.15, price));
    }
    if (good.trade_access !== "restricted" || actor.actor_type !== "organization") return [];
    const budget = spendableMoney(actor, world) * 0.15;
    return desired(actor, world, good, "procurement", budget / price, budget, price * 1.25);
  }));
}

function reserveBudgets(world: WorldState, requests: readonly FreightBid[]): FreightBid[] {
  const sums = new Map<Id, number>();
  for (const row of requests) sums.set(row.buyer_id, (sums.get(row.buyer_id) ?? 0) + row.budget);
  return requests.map(row => {
    const buyer = requireEntry(world.actors, row.buyer_id, "买方");
    const total = sums.get(buyer.id)!;
    const cap = world.market_zones[buyer.market_zone_id]?.decree
      ? marketSpendableBudget(world, buyer, buyer.market_zone_id)
      : settlementBudget(world, buyer);
    const fraction = Math.min(1, cap / total);
    return { ...row, budget: row.budget * fraction };
  });
}

function supplyKey(zone: Id, good: Id): string { return JSON.stringify([zone, good]); }

function intentKey(bid: FreightBid): string {
  return JSON.stringify([bid.buyer_id, bid.good_id, bid.purpose, bid.intent_seq]);
}

function localProcurementMarkets(
  world: WorldState, logistics: SeasonLogistics, localSupply: ReadonlyMap<string, number>,
): MarketClearing[] {
  const groups = new Map<string, typeof logistics.localPurchases>();
  for (const purchase of logistics.localPurchases) {
    const key = supplyKey(world.actors[purchase.bid.buyer_id]!.market_zone_id, purchase.bid.good_id);
    const group = groups.get(key) ?? [];
    group.push(purchase);
    groups.set(key, group);
  }
  return [...groups].map(([key, purchases]) => {
    const first = purchases[0]!.bid;
    const zone = world.market_zones[world.actors[first.buyer_id]!.market_zone_id]!;
    const buyers = new Map<string, Fill>();
    const sellers = new Map<Id, number>();
    for (const { bid, seller_id, qty, paid } of purchases) {
      const id = intentKey(bid);
      const previous = buyers.get(id);
      const total = (previous?.bought_qty ?? 0) + qty;
      const { good_id: _good, restock_within_ticks: _deadline, ...intent } = bid;
      buyers.set(id, { ...intent, affordable_qty: total, bought_qty: total, paid_money: (previous?.paid_money ?? 0) + paid });
      sellers.set(seller_id, (sellers.get(seller_id) ?? 0) + qty);
    }
    const buys = [...buyers.values()];
    const volume = buys.reduce((sum, bid) => sum + bid.bought_qty, 0);
    const payments = buys.reduce((sum, bid) => sum + bid.paid_money, 0);
    const price = payments / volume;
    zone.prices[first.good_id] = price;
    return { zone_id: zone.id, good_id: first.good_id, price, supply: localSupply.get(key) ?? 0, buys, volume, payments,
      sales: [...sellers.entries()].map(([seller_id, qty]) => ({ seller_id, qty })) };
  });
}

export function runMarketRounds(
  world: WorldState, logistics: SeasonLogistics, journal: Journal, policy?: LocalMarketPolicy,
  production: readonly UnitProduction[] = [],
  beforeFreight?: (projected: LogisticsResult) => void,
  positions?: ReturnType<typeof commodityPositions>,
  procurement?: EconomyPolicies["procurement"], openOffers?: EconomyPolicies["open_offer"],
  extraBids: readonly FreightBid[] = [],
): MarketClearing[] {
  if (policy !== undefined && (!policy || (policy.mode !== "competitive" && policy.mode !== "strategic") ||
    (policy.minimum_seller_share !== undefined &&
     (!Number.isFinite(policy.minimum_seller_share) || policy.minimum_seller_share <= 0 || policy.minimum_seller_share > 1)))) {
    throw new RangeError("无效的本地市场规则或卖方份额门槛");
  }
  const allActors = orderedValues(world.actors).filter(actor => actor.actor_type !== "credit_pool");
  const commodities = orderedValues(world.commodities).filter(good => good.kind === "flow" && good.trade_access !== "non_market");
  const zones = orderedValues(world.market_zones);
  const zoneActors = new Map(zones.map(zone => [zone.id, allActors.filter(actor => actor.market_zone_id === zone.id)]));
  const results: MarketClearing[] = [];
  const costs = new Map<string, Map<Id, { value: number; volume: number }>>();
  if (policy) for (const unit of production) {
    if (unit.market_output_value <= 0) continue;
    const totalCost = unit.intermediate_value + unit.wages_accrued + unit.depreciation;
    for (const [good, volume] of Object.entries(unit.outputs)) {
      if (volume <= 0) continue;
      const key = supplyKey(unit.zone, good);
      const bySeller = costs.get(key) ?? new Map<Id, { value: number; volume: number }>();
      const accumulated = bySeller.get(unit.operator) ?? { value: 0, volume: 0 };
      accumulated.value += totalCost * volume * referencePrice(world, unit.zone, good) / unit.market_output_value;
      accumulated.volume += volume;
      bySeller.set(unit.operator, accumulated);
      costs.set(key, bySeller);
    }
  }

  if (world.economy_month !== undefined) {
    return runUnifiedMarkets(world, logistics, commodities, allActors, costs, beforeFreight, positions, procurement, openOffers, extraBids);
  }

  const subsistence = allActors.flatMap(actor =>
    actor.actor_type === "pop" ? householdBids(world, actor, commodities, "L1", policy !== undefined) : []);
  const inputs = inputBids(world, commodities, allActors, policy ? "connected" : "legacy");
  const routingBids = reserveBudgets(world, [...subsistence, ...inputs, ...externalAndRestrictedBids(world, allActors, commodities)]);
  const localDemand = new Map<string, number>();
  const connectedOrders = new Set<string>();
  for (const row of routingBids) {
    const zone = world.actors[row.buyer_id]!.market_zone_id;
    const id = supplyKey(zone, row.good_id);
    if (row.restock_within_ticks !== undefined) {
      connectedOrders.add(intentKey(row));
      continue;
    }
    const ref = referencePrice(world, zone, row.good_id);
    localDemand.set(id, (localDemand.get(id) ?? 0) + atPrice(row, ref));
  }

  const availableForExport: FreightOffer[] = [];
  const locality = new Map<string, number>();
  const localSupply = new Map<string, number>();
  for (const zone of zones) for (const good of commodities) {
    if (good.trade_access !== "public") continue;
    const offers = localSupplies(world, zoneActors.get(zone.id)!, good);
    const supplied = offers.reduce((sum, offer) => sum + offer.qty, 0);
    const key = supplyKey(zone.id, good.id);
    const local = Math.min(supplied, localDemand.get(key) ?? 0);
    const fraction = supplied > 0 ? local / supplied : 0;
    locality.set(key, localDemand.get(key) ? local / localDemand.get(key)! : 0);
    localSupply.set(key, supplied - local);
    const unitCosts = costs.get(key);
    for (const offer of offers) {
      const seller = world.actors[offer.seller_id]!;
      const cost = unitCosts?.get(seller.id);
      const minimum = Math.max(cost ? cost.value / cost.volume : 0,
        seller.actor_type === "organization" ? amount(seller.market_min_prices ?? {}, good.id) : 0);
      availableForExport.push({
        seller_id: offer.seller_id, good_id: good.id,
        qty: offer.qty * (1 - fraction), committed_local: offer.qty * fraction,
        ...(minimum > 0 && { minimum_price: minimum }),
      });
    }
  }
  const freight = routingBids.map(row => {
    if (row.restock_within_ticks !== undefined) return row;
    const buyer = world.actors[row.buyer_id]!;
    const covered = locality.get(supplyKey(buyer.market_zone_id, row.good_id)) ?? 0;
    return { ...row, desired_qty: row.desired_qty * (1 - covered), budget: row.budget * (1 - covered) };
  });
  if (beforeFreight) beforeFreight(logistics.previewClear(availableForExport, freight));
  const transport = logistics.clear(availableForExport, freight);
  const localPurchases = localProcurementMarkets(world, logistics, localSupply);
  const purchasedMarkets = new Set(localPurchases.map(market => supplyKey(market.zone_id, market.good_id)));
  results.push(...localPurchases);
  const pendingDeliveries = new Map<string, number>();
  for (const dispatch of transport.dispatches) {
    if (dispatch.status !== "in_transit") continue;
    const key = JSON.stringify([dispatch.consignee_id, dispatch.good_id]);
    pendingDeliveries.set(key, (pendingDeliveries.get(key) ?? 0) + dispatch.qty);
  }

  for (const round of ["L1", "production", "consumption"] as const) {
    let roundBids: FreightBid[];
    if (round === "production") {
      const pending = policy ? new Map<string, number>() : new Map(pendingDeliveries);
      const restock = inputBids(world, commodities, allActors, "local", policy !== undefined)
        .filter(bid => !connectedOrders.has(intentKey(bid))).map(bid => {
        const key = JSON.stringify([bid.buyer_id, bid.good_id]);
        const future = Math.min(bid.desired_qty, pending.get(key) ?? 0);
        pending.set(key, (pending.get(key) ?? 0) - future);
        return { ...bid, desired_qty: bid.desired_qty - future };
      }).filter(row => row.desired_qty > 0);
      roundBids = [...restock, ...externalAndRestrictedBids(world, allActors, commodities)];
    } else {
      roundBids = allActors.flatMap(actor =>
        actor.actor_type === "pop" ? householdBids(world, actor, commodities, round, policy !== undefined) : []);
    }
    if (positions) roundBids.push(...positions.buy.flatMap(row => {
      const item = world.commodities[row.good]!;
      const expected = item.tier === "L1" ? "L1" : item.tier === "L2" || item.tier === "L3" ? "consumption" : "production";
      if (round !== expected) return [];
      const { zone: _zone, good, ...intent } = row;
      return [{ ...intent, good_id: good }];
    }));
    const allocated = reserveBudgets(world, roundBids);
    for (const zone of zones) for (const good of commodities) {
      const bids = allocated.filter(bid => bid.good_id === good.id && world.actors[bid.buyer_id]!.market_zone_id === zone.id);
      const routine = round === "L1" ? good.tier === "L1" : round === "consumption"
        ? good.tier === "L2" || good.tier === "L3" : good.tier === "industrial" || good.tier === "strategic";
      if (!routine && !bids.length) continue;
      if (!bids.length && purchasedMarkets.has(supplyKey(zone.id, good.id))) continue;
      const ids = new Set(bids.map(buyer => buyer.buyer_id));
      const offers = localSupplies(world, zoneActors.get(zone.id)!, good).filter(offer => !ids.has(offer.seller_id));
      if (routine && positions) for (const sale of positions.sell) {
        if (sale.zone === zone.id && sale.good === good.id) offers.push(sale);
      }
      const unitCosts = costs.get(supplyKey(zone.id, good.id));
      results.push(clearPool(world, zone.id, good.id, offers, bids, journal, good.trade_access !== "restricted", policy,
        unitCosts && new Map([...unitCosts].map(([seller, row]) => [seller, row.value / row.volume]))));
    }
  }
  return results;
}
