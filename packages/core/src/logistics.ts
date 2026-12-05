import { effectiveMandates, effectivePriceCap, isEffective } from "./authority.js";
import type { Actor, Commodity, Id, Mandate, TransitBatch, TransportLink } from "./domain.js";
import { spendableMoney, transferMoney } from "./finance.js";
import type { Journal } from "./ledger.js";
import { canBuy, compareIntents, debitSale, offerLimit, type BuyIntent, type SellOffer } from "./market.js";
import { compareIds, type CanonicalWorldSnapshot, type WorldState } from "./snapshot.js";
import { addAmount, finiteQuantity, lookup, orderedValues, QUANTITY_EPSILON, requireEntry } from "./state.js";

export interface Route {
  readonly zone: Id;
  readonly ended_with_delay: boolean;
  readonly cost: number;
  readonly links: readonly Id[];
}

export type LogisticsPolicy = "net_margin" | "mandated_food_priority";

export interface FreightOffer extends SellOffer {
  readonly good_id: Id;
  /** 已预留本地用途的量。qty 只含可外运库存。 */
  readonly committed_local?: number;
}

export interface FreightBid extends BuyIntent {
  readonly good_id: Id;
}

export interface LogisticsDiagnostic {
  readonly zone_id: Id;
  readonly good_id: Id;
  committed_local: number;
  sellable: number;
  exported: number;
  arrived: number;
  effective_demand: number;
  unshipped_reason: "no_effective_demand" | "passage_or_capacity" | "price_or_priority" | null;
}

export interface LogisticsResult {
  readonly dispatches: TransitBatch[];
  readonly arrivals: TransitBatch[];
  readonly diagnostics: LogisticsDiagnostic[];
  readonly route_flows?: RouteFlow[];
}

interface RouteFlow {
  readonly link_id: Id;
  readonly good_id: Id;
  readonly qty: number;
  readonly kind: "dispatch" | "arrival";
  readonly load?: number;
}

export type PassageBlocker =
  | { readonly reason: "no_capacity" | "missing_permit" | "veto" | "required_permit" }
  | { readonly reason: "province"; readonly province_id: number };

function evaluatePassage(
  world: Pick<CanonicalWorldSnapshot, "mandates" | "tick" | "overlay" | "market_zones">,
  link: Pick<TransportLink, "id" | "carrier_org_id" | "from_zone_id" | "to_zone_id">,
): { pass: Mandate } | PassageBlocker {
  const pass = effectiveMandates(world, "transit_pass", link.id)
    .find(mandate => mandate.agent_id === link.carrier_org_id);
  if (!pass) return { reason: "missing_permit" };
  if (effectiveMandates(world, "transit_veto", link.id).some(veto => veto.priority >= pass.priority)) return { reason: "veto" };
  const binding = world.overlay?.transport_link_bindings[link.id];
  if (binding?.mandate_id) {
    const required = lookup(world.mandates, binding.mandate_id);
    if (
      !required || required.action !== "transit_pass" || required.target_ref !== link.id ||
      required.agent_id !== link.carrier_org_id || !isEffective(required, world.tick)
    ) return { reason: "required_permit" };
  }
  if (binding) {
    for (const [id, required] of Object.entries(binding.required_controller_ids ?? {})) {
      if (lookup(world.overlay!.province_controls, id)?.controller_id !== required) return { reason: "province", province_id: Number(id) };
    }
    const allowed = new Set([
      world.market_zones[link.from_zone_id]?.country_id,
      world.market_zones[link.to_zone_id]?.country_id,
      ...binding.allowed_controller_ids ?? [],
    ]);
    for (const id of binding.province_chain) {
      const control = world.overlay?.province_controls[String(id)];
      if (control && !allowed.has(control.controller_id)) return { reason: "province", province_id: id };
    }
    for (const id of binding.through_province_ids) {
      const control = world.overlay?.province_controls[String(id)];
      if (!control || !allowed.has(control.controller_id)) return { reason: "province", province_id: id };
    }
  }
  return { pass };
}

function winningPassage(world: CanonicalWorldSnapshot, link: TransportLink): Mandate | undefined {
  const result = evaluatePassage(world, link);
  return "pass" in result ? result.pass : undefined;
}

export function passageBlocker(world: CanonicalWorldSnapshot, id: Id): PassageBlocker | undefined {
  const link = lookup(world.transport_links, id);
  if (!link || link.phys_capacity <= QUANTITY_EPSILON) return { reason: "no_capacity" };
  const result = evaluatePassage(world, link);
  return "pass" in result ? undefined : result;
}

export function passageAvailable(world: CanonicalWorldSnapshot, id: Id): boolean {
  return passageBlocker(world, id) === undefined;
}

export function instantaneousLinks(world: WorldState): TransportLink[] {
  return orderedValues(world.transport_links).filter(link => link.transit_delay === 0 &&
    link.phys_capacity > QUANTITY_EPSILON && winningPassage(world, link) !== undefined);
}

function key(zone: Id, delay: boolean): string {
  return JSON.stringify([zone, delay]);
}

function compareRoute(a: Route, b: Route): number {
  return a.cost - b.cost || a.links.length - b.links.length ||
    compareIds(JSON.stringify(a.links), JSON.stringify(b.links)) || compareIds(a.zone, b.zone);
}

export function cheapestRoutes(
  world: WorldState, origin: Id, remaining: ReadonlyMap<Id, number>, minimumLoad = 0,
): Route[] {
  const outgoing = new Map<Id, TransportLink[]>();
  for (const link of orderedValues(world.transport_links)) {
    if ((remaining.get(link.id) ?? 0) <= minimumLoad || !winningPassage(world, link)) continue;
    finiteQuantity(link.unit_freight_cost, "单位运费");
    finiteQuantity(link.unit_tariff, "单位关税");
    const group = outgoing.get(link.from_zone_id) ?? [];
    group.push(link);
    outgoing.set(link.from_zone_id, group);
  }
  const frontier: Route[] = [{ zone: origin, ended_with_delay: false, cost: 0, links: [] }];
  const best = new Map<string, Route>([[key(origin, false), frontier[0]!]]);
  while (frontier.length) {
    frontier.sort(compareRoute);
    const current = frontier.shift()!;
    if (current !== best.get(key(current.zone, current.ended_with_delay)) || current.ended_with_delay) continue;
    for (const link of outgoing.get(current.zone) ?? []) {
      if (link.to_zone_id === origin) continue;
      const next: Route = {
        zone: link.to_zone_id,
        ended_with_delay: link.transit_delay > 0,
        cost: current.cost + link.unit_freight_cost + link.unit_tariff,
        links: [...current.links, link.id],
      };
      const at = key(next.zone, next.ended_with_delay);
      const old = best.get(at);
      if (old && compareRoute(old, next) <= 0) continue;
      best.set(at, next);
      frontier.push(next);
    }
  }
  return [...best.values()].filter(route => route.links.length).sort(compareRoute);
}

type AvailableOffer = { readonly request: FreightOffer; readonly seller: Actor; remaining: number };
type AvailableBid = { readonly request: FreightBid; readonly buyer: Actor; remaining: number; budget: number };
interface Candidate {
  readonly offer: AvailableOffer;
  readonly bid: AvailableBid;
  readonly route: Route;
  readonly quantity: number;
  readonly originPrice: number;
  readonly rank: number;
  readonly score: number;
  readonly corridor: string;
}

function compareCandidates(a: Candidate, b: Candidate): number {
  return a.rank - b.rank || b.score - a.score ||
    compareIntents(a.bid.request, b.bid.request) || compareIds(a.offer.seller.id, b.offer.seller.id) ||
    compareIds(a.offer.request.good_id, b.offer.request.good_id) || compareRoute(a.route, b.route);
}

export class SeasonLogistics {
  readonly #remaining: Map<Id, number>;
  readonly #world: WorldState;
  readonly #journal: Journal;
  readonly #policy: LogisticsPolicy;
  readonly #result: LogisticsResult;
  readonly #zoneGoods = new Map<string, LogisticsDiagnostic>();
  #nextBatch = 1;

  constructor(world: WorldState, journal: Journal, policy: LogisticsPolicy, recordRouteFlows = false) {
    this.#world = world;
    this.#journal = journal;
    this.#policy = policy;
    this.#result = { arrivals: [], dispatches: [], diagnostics: [], ...(recordRouteFlows ? { route_flows: [] } : {}) };
    this.#remaining = new Map();
    for (const link of orderedValues(world.transport_links)) {
      finiteQuantity(link.phys_capacity, "通道运力");
      if (!Number.isSafeInteger(link.transit_delay) || link.transit_delay < 0) throw new Error(`通道时滞无效 ${link.id}`);
      this.#remaining.set(link.id, link.phys_capacity);
      link.last_flow = {};
    }
  }

  #diagnostic(zone: Id, good: Id): LogisticsDiagnostic {
    const id = JSON.stringify([zone, good]);
    let entry = this.#zoneGoods.get(id);
    if (!entry) {
      entry = {
        zone_id: zone, good_id: good, committed_local: 0, sellable: 0, exported: 0,
        arrived: 0, effective_demand: 0, unshipped_reason: null,
      };
      this.#zoneGoods.set(id, entry);
      this.#result.diagnostics.push(entry);
    }
    return entry;
  }

  get result(): LogisticsResult { return this.#result; }

  arrive(): void {
    const world = this.#world;
    for (const link of orderedValues(world.transport_links)) {
      const passage = winningPassage(world, link);
      const pending: TransitBatch[] = [];
      for (const batch of [...link.in_transit].sort((a, b) => compareIds(a.batch_id, b.batch_id))) {
        if (!passage) {
          pending.push({ ...batch, status: "stranded" });
        } else if (batch.eta_tick > world.tick) {
          pending.push({ ...batch, status: "in_transit" });
        } else {
          const consignee = requireEntry(world.actors, batch.consignee_id, "在途收货人");
          addAmount(consignee[batch.destination_bucket ?? "inventory"], batch.good_id, batch.qty);
          addAmount(link.last_flow, batch.good_id, batch.qty);
          this.#result.arrivals.push({ ...batch, status: "arrived" });
          this.#recordArrival(link, batch);
          this.#diagnostic(consignee.market_zone_id, batch.good_id).arrived += batch.qty;
          this.#journal.push({
            type: "flow", category: "receipt", good: batch.good_id, from_zone: null,
            to_zone: consignee.market_zone_id, qty: batch.qty, reference: batch.batch_id,
          });
        }
      }
      link.in_transit = pending;
    }
  }

  #recordArrival(link: TransportLink, batch: TransitBatch) {
    this.#result.route_flows?.push({ kind: "arrival", link_id: link.id, good_id: batch.good_id, qty: batch.qty });
  }

  #consumeCapacity(link: TransportLink, good: Commodity, qty: number) {
    const load = qty * good.unit_transport_load;
    this.#remaining.set(link.id, Math.max(0, this.#remaining.get(link.id)! - load));
    addAmount(link.last_flow, good.id, qty);
    this.#result.route_flows?.push({ kind: "dispatch", link_id: link.id, good_id: good.id, qty, load });
  }

  #fee(payer: Actor, recipient: Actor, due: number, category: "freight" | "tariff", reference: Id) {
    if (payer.id === recipient.id) return;
    const paid = transferMoney(this.#world, payer, recipient, due, category, this.#journal, reference);
    if (due - paid > QUANTITY_EPSILON) throw new Error(`物流费用与扣款不符 ${reference}`);
    if (category === "freight") recipient.tick_operating_income += paid;
    else recipient.tick_claim_income += paid;
  }

  #dispatch(candidate: Candidate) {
    const { offer, bid, route, quantity: qty, originPrice } = candidate;
    const world = this.#world;
    const { seller } = offer;
    const { buyer } = bid;
    const good = requireEntry(world.commodities, offer.request.good_id, "商品");
    const path = route.links.map(id => requireEntry(world.transport_links, id, "通道"));
    for (const link of path) {
      requireEntry(world.actors, link.carrier_org_id, "承运人");
      if (link.unit_tariff) requireEntry(world.actors, link.customs_org_id ?? "", "关税接收方");
    }
    const last = path.at(-1)!;
    const batch: TransitBatch = {
      batch_id: `TR-${world.tick}-${this.#nextBatch++}`,
      carrier_id: last.carrier_org_id, shipper_id: seller.id, owner_id: buyer.id, consignee_id: buyer.id,
      payer_id: buyer.id, good_id: good.id, qty, origin_zone: seller.market_zone_id,
      target_zone: buyer.market_zone_id, eta_tick: world.tick + last.transit_delay,
      status: last.transit_delay > 0 ? "in_transit" : "arrived",
    };
    const payment = transferMoney(world, buyer, seller, qty * originPrice, "market_trade", this.#journal, batch.batch_id);
    if (qty * originPrice - payment > QUANTITY_EPSILON) throw new Error(`物流货款与扣款不符 ${batch.batch_id}`);
    seller.tick_operating_income += payment;
    debitSale(seller, good.id, qty);
    for (const link of path) {
      this.#fee(buyer, requireEntry(world.actors, link.carrier_org_id, "承运人"),
        qty * link.unit_freight_cost, "freight", batch.batch_id);
      if (link.unit_tariff) this.#fee(buyer, requireEntry(world.actors, link.customs_org_id!, "海关"),
        qty * link.unit_tariff, "tariff", batch.batch_id);
      this.#consumeCapacity(link, good, qty);
    }
    this.#result.dispatches.push(batch);
    const delayed = last.transit_delay > 0;
    if (delayed) last.in_transit.push(batch);
    else {
      addAmount(buyer.inventory, good.id, qty);
      this.#result.arrivals.push(batch);
      this.#recordArrival(last, batch);
      this.#diagnostic(buyer.market_zone_id, good.id).arrived += qty;
    }
    this.#diagnostic(seller.market_zone_id, good.id).exported += qty;
    this.#journal.push({
      type: "flow", category: "shipment", good: good.id, from_zone: seller.market_zone_id,
      to_zone: delayed ? null : buyer.market_zone_id, qty, reference: batch.batch_id,
    });
    offer.remaining -= qty;
    bid.remaining -= qty;
    bid.budget = Math.max(0, bid.budget - qty * (originPrice + route.cost));
  }

  transferStock(
    sender: Actor, receiver: Actor, goodId: Id, request: number,
    bucket: "inventory" | "isolated_reserves", target: "inventory" | "isolated_reserves",
  ): number {
    const world = this.#world;
    const good = requireEntry(world.commodities, goodId, "调拨商品");
    if (good.kind !== "flow" || good.unit_transport_load <= 0) throw new Error("调拨商品须可运输");
    let remaining = request;
    while (remaining > QUANTITY_EPSILON) {
      const available = sender[bucket][goodId] ?? 0;
      if (available <= QUANTITY_EPSILON) break;
      const paths = cheapestRoutes(world, sender.market_zone_id, this.#remaining, QUANTITY_EPSILON * good.unit_transport_load);
      const route = paths.find(path => path.zone === receiver.market_zone_id);
      if (!route) break;
      const path = route.links.map(id => requireEntry(world.transport_links, id, "调拨线路"));
      const load = Math.min(...route.links.map(id => this.#remaining.get(id)!));
      const payable = path.reduce((sum, link) => sum +
        (sender.id !== link.carrier_org_id ? link.unit_freight_cost : 0) +
        (sender.id !== link.customs_org_id ? link.unit_tariff : 0), 0);
      const qty = Math.min(remaining, available, load / good.unit_transport_load,
        payable > 0 ? spendableMoney(sender) / payable : remaining);
      if (qty <= QUANTITY_EPSILON) break;
      for (const link of path) {
        requireEntry(world.actors, link.carrier_org_id, "承运人");
        if (link.unit_tariff) requireEntry(world.actors, link.customs_org_id ?? "", "关税接收方");
      }
      const last = path.at(-1)!;
      const batch: TransitBatch = {
        batch_id: `TR-${world.tick}-${this.#nextBatch++}`,
        carrier_id: last.carrier_org_id, shipper_id: sender.id, owner_id: receiver.id,
        consignee_id: receiver.id, payer_id: sender.id, good_id: good.id, qty,
        origin_zone: sender.market_zone_id, target_zone: receiver.market_zone_id,
        eta_tick: world.tick + last.transit_delay, status: route.ended_with_delay ? "in_transit" : "arrived",
        destination_bucket: target,
      };
      addAmount(sender[bucket], goodId, -qty);
      for (const link of path) {
        this.#fee(sender, requireEntry(world.actors, link.carrier_org_id, "承运人"),
          qty * link.unit_freight_cost, "freight", batch.batch_id);
        if (link.unit_tariff) this.#fee(sender, requireEntry(world.actors, link.customs_org_id!, "海关"),
          qty * link.unit_tariff, "tariff", batch.batch_id);
        this.#consumeCapacity(link, good, qty);
      }
      if (route.ended_with_delay) last.in_transit.push(batch);
      else {
        addAmount(receiver[target], goodId, qty);
        this.#result.arrivals.push(batch);
        this.#recordArrival(last, batch);
        this.#diagnostic(receiver.market_zone_id, goodId).arrived += qty;
      }
      this.#result.dispatches.push(batch);
      this.#diagnostic(sender.market_zone_id, goodId).exported += qty;
      this.#journal.push({ type: "flow", category: "shipment", good: goodId, from_zone: sender.market_zone_id,
        to_zone: route.ended_with_delay ? null : receiver.market_zone_id, qty, reference: batch.batch_id });
      remaining -= qty;
    }
    return request - remaining;
  }

  #candidate(
    offer: AvailableOffer, bid: AvailableBid, route: Route, used: Map<string, number>,
  ): Candidate | undefined {
    const world = this.#world;
    const good = requireEntry(world.commodities, offer.request.good_id, "商品");
    const origin = requireEntry(world.market_zones, offer.seller.market_zone_id, "起运市场区");
    const target = requireEntry(world.market_zones, bid.buyer.market_zone_id, "目标市场区");
    const originPrice = Math.max(0.05, lookup(origin.prices, good.id) ?? good.base_price);
    const targetPrice = Math.max(0.05, lookup(target.prices, good.id) ?? good.base_price);
    const cap = effectivePriceCap(world, target.id, good.id) ?? Infinity;
    const price = originPrice + route.cost;
    const authorizedPriority = route.links.map(id => winningPassage(world, world.transport_links[id]!)!);
    const foodPriority = this.#policy === "mandated_food_priority" && good.tier === "L1" &&
      authorizedPriority.some(pass => (pass.params.food_priority ?? 0) > 0);
    const effectiveTarget = Math.min(
      cap, bid.request.max_price,
      foodPriority ? Math.max(targetPrice, price + 0.25 * originPrice) : targetPrice,
    );
    const margin = effectiveTarget - price;
    if (margin <= 0 || !Number.isFinite(price)) return undefined;

    const corridor = JSON.stringify([offer.seller.id, target.id, good.id]);
    const convergenceLimit = offer.request.qty * Math.min(1, 0.25 + 0.45 * margin / originPrice);
    const maxLoad = Math.min(...route.links.map(id => this.#remaining.get(id)!));
    const qty = Math.min(
      offer.remaining, offerLimit(offer.seller, good.id), bid.remaining,
      Math.min(bid.budget, spendableMoney(bid.buyer)) / price, maxLoad / good.unit_transport_load,
      Math.max(0, convergenceLimit - (used.get(corridor) ?? 0)),
    );
    if (qty <= QUANTITY_EPSILON) return undefined;
    const rank = Math.max(...authorizedPriority.map(pass => pass.params.transport_priority ?? 0));
    return { offer, bid, route, quantity: qty, originPrice, score: margin / good.unit_transport_load,
      rank: foodPriority ? Math.min(-1, rank) : rank, corridor };
  }

  clear(offers: readonly FreightOffer[], bids: readonly FreightBid[]): LogisticsResult {
    const world = this.#world;
    const seen = new Set<string>();
    const stock: AvailableOffer[] = offers.map(request => {
      finiteQuantity(request.qty, "出口供给");
      finiteQuantity(request.committed_local ?? 0, "本地预留");
      const seller = requireEntry(world.actors, request.seller_id, "出口方");
      const good = requireEntry(world.commodities, request.good_id, "商品");
      if (good.unit_transport_load <= 0 || !Number.isFinite(good.unit_transport_load)) {
        throw new Error(`商品单位运力无效 ${good.id}`);
      }
      const id = JSON.stringify([seller.id, good.id]);
      if (seen.has(id)) throw new Error(`出口报价重复 ${seller.id}/${good.id}`);
      seen.add(id);
      const qty = Math.min(request.qty, offerLimit(seller, good.id));
      const line = this.#diagnostic(seller.market_zone_id, good.id);
      line.committed_local += request.committed_local ?? 0;
      line.sellable += qty;
      return { request: { ...request, qty }, seller, remaining: qty };
    }).sort((a, b) => compareIds(a.seller.id, b.seller.id) || compareIds(a.request.good_id, b.request.good_id));

    const buyers: AvailableBid[] = [...bids].sort((a, b) =>
      compareIntents(a, b) || compareIds(a.good_id, b.good_id)).map(request => {
      for (const qty of [request.desired_qty, request.budget, request.max_price]) finiteQuantity(qty, "运输需求");
      const buyer = requireEntry(world.actors, request.buyer_id, "进口方");
      const good = requireEntry(world.commodities, request.good_id, "商品");
      const price = world.market_zones[buyer.market_zone_id]?.prices[good.id] ?? good.base_price;
      const qty = canBuy(world, buyer, good) && good.trade_access === "public" && request.max_price > 0
        ? Math.min(request.desired_qty, request.budget / Math.min(Math.max(0.05, price), request.max_price)) : 0;
      this.#diagnostic(buyer.market_zone_id, good.id).effective_demand += qty;
      return { request, buyer, remaining: qty, budget: request.budget };
    });

    const used = new Map<string, number>();
    for (;;) {
      const routes = new Map<Id, Route[]>();
      let best: Candidate | undefined;
      for (const offer of stock) {
        if (offer.remaining <= QUANTITY_EPSILON) continue;
        const origin = offer.seller.market_zone_id;
        const paths = routes.get(origin) ?? cheapestRoutes(world, origin, this.#remaining, QUANTITY_EPSILON);
        routes.set(origin, paths);
        for (const route of paths) {
          for (const buyer of buyers) {
            if (
              buyer.request.good_id !== offer.request.good_id || buyer.buyer.market_zone_id !== route.zone ||
              buyer.remaining <= QUANTITY_EPSILON
            ) continue;
            const candidate = this.#candidate(offer, buyer, route, used);
            if (candidate && (!best || compareCandidates(candidate, best) < 0)) best = candidate;
          }
        }
      }
      if (!best) break;
      this.#dispatch(best);
      used.set(best.corridor, (used.get(best.corridor) ?? 0) + best.quantity);
    }

    for (const line of this.#result.diagnostics) {
      if (line.sellable - line.exported <= QUANTITY_EPSILON) continue;
      const demand = buyers.some(bid => bid.request.good_id === line.good_id &&
        bid.buyer.market_zone_id !== line.zone_id && bid.remaining > QUANTITY_EPSILON);
      line.unshipped_reason = !demand ? "no_effective_demand" :
        cheapestRoutes(world, line.zone_id, this.#remaining, QUANTITY_EPSILON).length ? "price_or_priority" : "passage_or_capacity";
    }
    this.#result.diagnostics.sort((a, b) => compareIds(a.zone_id, b.zone_id) || compareIds(a.good_id, b.good_id));
    return this.#result;
  }
}
