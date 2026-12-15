import { type WorldState } from "../snapshot.js";
import { SeasonLogistics, type LogisticsResult, type FreightBid, type FreightOffer } from "../logistics.js";
import { type Journal } from "../ledger.js";
import { type LocalMarketPolicy } from "../local-pricing.js";
import { type UnitProduction } from "../production.js";
import { type commodityPositions } from "../commodity-positions.js";
import { type EconomyPolicies } from "../policies.js";
import { type MarketClearing, atPrice, clearPool } from "../market.js";
import { orderedValues, amount } from "../state.js";
import { type Id } from "../domain.js";
import { supplyKey, reserveBudgets, externalAndRestrictedBids, intentKey, localProcurementMarkets } from "./procurement.js";
import { referencePrice, householdBids, inputBids, localSupplies } from "./bids.js";
import { runUnifiedMarkets } from "./clearing.js";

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
