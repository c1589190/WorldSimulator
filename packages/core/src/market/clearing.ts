import { type WorldState } from "../snapshot.js";
import { SeasonLogistics, type LogisticsResult, type FreightBid, type FreightOffer } from "../logistics.js";
import { type Commodity, type Actor, type Id } from "../domain.js";
import { type commodityPositions } from "../commodity-positions.js";
import { type EconomyPolicies } from "../policies.js";
import { type MarketClearing, type Fill, atPrice } from "../market.js";
import { householdBids, referencePrice, inputBids, desired, localSupplies } from "./bids.js";
import { marketSpendableBudget } from "../finance.js";
import { settlementBudget } from "../settlement.js";
import { externalAndRestrictedBids, supplyKey, reserveBudgets, strategicSupply, intentKey } from "./procurement.js";
import { requireEntry, orderedValues, amount, QUANTITY_EPSILON, economicTick, operationIndex } from "../state.js";
import { effectiveMandates } from "../authority.js";
import { marketUnitCurrency } from "../market-decree.js";
import { exchange, liveParityPrice } from "../monetary.js";
import { inventoryLocations } from "../inventory-accounts.js";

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

export { runUnifiedMarkets };
