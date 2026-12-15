import { type WorldState } from "../snapshot.js";
import { type FreightOffer, type FreightBid, activePassages, type Route, routePayerKey, cheapestRoutes, SeasonLogistics } from "../logistics.js";
import { type EconomyPolicies } from "../policies.js";
import { type Id, type Actor, type Commodity } from "../domain.js";
import { requireEntry, orderedValues, QUANTITY_EPSILON, economicTick, amount, orderedKeys } from "../state.js";
import { effectiveMandates, effectivePriceCap } from "../authority.js";
import { FreightCapacity } from "../infrastructure.js";
import { type LocalOffer, quoteLocalMarket } from "../local-pricing.js";
import { referencePrice, desired, supplyKey } from "./bids.js";
import { priceFloor, exchange, openingPrice } from "../monetary.js";
import { usesNodeFreight, findNodeFreightRoute } from "../node-freight.js";
import { marketUnitCurrency, resolveMarketDecree } from "../market-decree.js";
import { spendableMoney, marketSpendableBudget } from "../finance.js";
import { countryOpenOfferShare, isPublicPricingOwner } from "../economy/policy.js";
import { settlementBudget } from "../settlement.js";
import { type MarketClearing, type Fill } from "../market.js";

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

export { supplyKey, externalAndRestrictedBids, reserveBudgets, strategicSupply, intentKey, localProcurementMarkets };
