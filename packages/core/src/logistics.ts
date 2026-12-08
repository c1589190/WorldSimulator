import { effectiveMandates, effectivePriceCap, isEffective } from "./authority.js";
import type { Actor, Amounts, Commodity, Id, Mandate, TransitBatch, TransportLink } from "./domain.js";
import { marketSpendableBudget, payMarketObligation, spendableMoney, transferMoney } from "./finance.js";
import type { Journal } from "./ledger.js";
import { receiveInventory, withdrawInventoryCost } from "./inventory-accounts.js";
import { canBuy, compareIntents, debitSale, offerLimit, type BuyIntent, type SellOffer } from "./market.js";
import { marketUnitCurrency } from "./market-decree.js";
import { effectiveUnitTariff, exchange, linkFees, liveParityPrice, openingPrice, priceFloor } from "./monetary.js";
import { payableQuantity, settlementBudget, settlePayments, shippingPayments, shippingReserveDemand, type CurrencyPayment, type Payment } from "./settlement.js";
import { compareIds, type CanonicalWorldSnapshot, type WorldState } from "./snapshot.js";
import { addAmount, amount, copyWorld, economicTick, finiteQuantity, lookup, orderedKeys, orderedValues, QUANTITY_EPSILON, requireEntry } from "./state.js";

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
  readonly minimum_price?: number;
  readonly offer_id?: Id;
  readonly quote?: number;
}

export interface FreightBid extends BuyIntent {
  readonly good_id: Id;
  readonly restock_within_ticks?: number;
  readonly destination_bucket?: "trading_inventory";
}

export interface LogisticsDiagnostic {
  readonly zone_id: Id;
  readonly good_id: Id;
  committed_local: number;
  sellable: number;
  exported: number;
  arrived: number;
  effective_demand: number;
  unshipped_reason: "no_effective_demand" | "passage_or_capacity" | "price_or_priority" | "fx_liquidity" | "buyer_budget" | "missing_quote" | null;
}

export interface LogisticsResult {
  readonly dispatches: TransitBatch[];
  readonly arrivals: TransitBatch[];
  readonly diagnostics: LogisticsDiagnostic[];
  readonly route_flows?: RouteFlow[];
  readonly settlements?: { batch_id: Id; payments: CurrencyPayment[] }[];
  candidates_examined?: number;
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

const linksJsonCache = new WeakMap<readonly Id[], string>();

function routeLinksKey(links: readonly Id[]): string {
  let cached = linksJsonCache.get(links);
  if (cached === undefined) {
    cached = JSON.stringify(links);
    linksJsonCache.set(links, cached);
  }
  return cached;
}

function compareRoute(a: Route, b: Route): number {
  return a.cost - b.cost || a.links.length - b.links.length ||
    compareIds(routeLinksKey(a.links), routeLinksKey(b.links)) || compareIds(a.zone, b.zone);
}

export function activePassages(
  world: CanonicalWorldSnapshot,
  links: readonly TransportLink[],
): Map<Id, Mandate> {
  const passages = new Map<Id, Mandate>();
  for (const link of links) {
    const pass = winningPassage(world, link);
    if (pass) passages.set(link.id, pass);
  }
  return passages;
}

export function routePayerKey(payer: Actor | undefined, feeAccounts: ReadonlySet<Id>): string {
  if (!payer) return "";
  if (feeAccounts.has(payer.id)) return "a:" + payer.id;
  if (payer.cash_by_currency) {
    for (const val of Object.values(payer.cash_by_currency)) {
      if (val > QUANTITY_EPSILON) return "a:" + payer.id;
    }
  }
  if (payer.foreign_wallets) {
    for (const key of Object.keys(payer.foreign_wallets)) {
      if (payer.foreign_wallets[key]) return "a:" + payer.id;
    }
  }
  return "c:" + (payer.currency ?? "");
}

export interface RouteContext {
  readonly links?: readonly TransportLink[];
  readonly passages?: ReadonlyMap<Id, Mandate>;
}

export function cheapestRoutes(
  world: WorldState, origin: Id, remaining: ReadonlyMap<Id, number>, minimumLoad = 0, payer?: Actor, maxTransitDelay = Infinity,
  context?: RouteContext,
): Route[] {
  const outgoing = new Map<Id, TransportLink[]>();
  const orderedLinks = context?.links ?? orderedValues(world.transport_links);
  for (const link of orderedLinks) {
    const allowed = context?.passages ? context.passages.has(link.id) : winningPassage(world, link) !== undefined;
    if (link.transit_delay > maxTransitDelay || (remaining.get(link.id) ?? 0) <= minimumLoad || !allowed) continue;
    finiteQuantity(link.unit_freight_cost, "单位运费");
    finiteQuantity(link.unit_tariff, "单位关税");
    if (link.ad_valorem_tariff !== undefined) finiteQuantity(link.ad_valorem_tariff, "从价关税率");
    if (world.monetary && !Number.isFinite(linkFees(world, link, payer))) continue;
    if (world.monetary && payer) {
      const reserves = shippingReserveDemand(world, payer, link);
      if (!reserves || [...reserves].some(([id, fee]) => fee > 0 && spendableMoney(world.actors[id]!, world) <= QUANTITY_EPSILON)) continue;
    }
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
        cost: world.monetary ? current.cost + linkFees(world, link, payer) : current.cost + link.unit_freight_cost + link.unit_tariff,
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
  readonly score_currency?: Id;
  readonly corridor: string;
  readonly payment?: readonly Payment[];
}

function compareCandidates(a: Candidate, b: Candidate): number {
  const aRestock = a.bid.request.restock_within_ticks !== undefined;
  const bRestock = b.bid.request.restock_within_ticks !== undefined;
  return a.rank - b.rank || compareIds(a.score_currency ?? "", b.score_currency ?? "") || b.score - a.score ||
    compareIntents(a.bid.request, b.bid.request) || Number(aRestock) - Number(bRestock) ||
    (aRestock ? Number(a.route.ended_with_delay) - Number(b.route.ended_with_delay) || a.route.links.length - b.route.links.length : 0) ||
    compareIds(a.offer.seller.id, b.offer.seller.id) ||
    compareIds(a.offer.request.good_id, b.offer.request.good_id) || compareRoute(a.route, b.route);
}

export class SeasonLogistics {
  readonly localPurchases: { bid: FreightBid; seller_id: Id; qty: number; paid: number }[] = [];
  readonly filledOrders: { bid: FreightBid; seller_id: Id; qty: number; paid: number; seller_received: number; sale_basis: number }[] = [];
  readonly turnoverByZoneCurrency = new Map<Id, Amounts>();
  readonly #remaining: Map<Id, number>;
  readonly #world: WorldState;
  readonly #journal: Journal;
  readonly #policy: LogisticsPolicy;
  readonly #result: LogisticsResult;
  readonly #zoneGoods = new Map<string, LogisticsDiagnostic>();
  #nextBatch = 1;
  readonly #blocked = new Map<Id, LogisticsDiagnostic["unshipped_reason"]>();

  constructor(world: WorldState, journal: Journal, policy: LogisticsPolicy, recordRouteFlows = false) {
    this.#world = world;
    this.#journal = journal;
    this.#policy = policy;
    this.#result = { arrivals: [], dispatches: [], diagnostics: [], ...(world.monetary ? { settlements: [] } : {}),
      ...(recordRouteFlows ? { route_flows: [] } : {}), ...(world.economy_month === undefined ? {} : { candidates_examined: 0 }) };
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

  previewClear(offers: readonly FreightOffer[], bids: readonly FreightBid[], observeUnfilledFx = false): LogisticsResult {
    const shadow = copyWorld(this.#world);
    if (observeUnfilledFx && shadow.monetary) {
      const windows = new Set([...Object.values(shadow.monetary.reserves),
        ...(shadow.monetary.channels ?? []).map(channel => channel.pay_account)]);
      for (const id of windows) {
        const window = requireEntry(shadow.actors, id, "购汇供给账户");
        const planned = bids.reduce((sum, bid) => {
          const buyer = shadow.actors[bid.buyer_id]!;
          return sum + (exchange(shadow, bid.budget, buyer.currency!, window.currency!) ?? 0);
        }, 0);
        window.cash += planned;
      }
    }
    const preview = new SeasonLogistics(shadow, [], this.#policy);
    for (const [id, capacity] of this.#remaining) preview.#remaining.set(id, capacity);
    return preview.clear(offers, bids);
  }

  arrive(): void {
    const world = this.#world;
    for (const link of orderedValues(world.transport_links)) {
      const passage = winningPassage(world, link);
      const pending: TransitBatch[] = [];
      for (const batch of [...link.in_transit].sort((a, b) => compareIds(a.batch_id, b.batch_id))) {
        if (!passage) {
          pending.push({ ...batch, status: "stranded" });
        } else if (batch.eta_tick > economicTick(world)) {
          pending.push({ ...batch, status: "in_transit" });
        } else {
          const consignee = requireEntry(world.actors, batch.consignee_id, "在途收货人");
          receiveInventory(world, consignee, batch.good_id, batch.qty, batch.destination_bucket ?? "inventory", batch.acquisition_cost);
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

  #recordTurnover(zoneId: Id, currency: Id, qty: number): void {
    if (!currency || qty <= QUANTITY_EPSILON) return;
    let bucket = this.turnoverByZoneCurrency.get(zoneId);
    if (!bucket) {
      bucket = {};
      this.turnoverByZoneCurrency.set(zoneId, bucket);
    }
    addAmount(bucket, currency, qty);
  }

  #dispatch(candidate: Candidate): boolean {
    const { offer, bid, route, quantity: qty, originPrice } = candidate;
    const world = this.#world;
    const { seller } = offer;
    const { buyer } = bid;
    const good = requireEntry(world.commodities, offer.request.good_id, "商品");
    const paymentType = bid.request.purpose.startsWith("procurement/") ? "procurement" : "market_trade";
    if (!route.links.length) {
      const reference = `LOCAL-${economicTick(world)}-${this.localPurchases.length + 1}`;
      const buyerZone = world.market_zones[buyer.market_zone_id];
      if (buyerZone?.decree) {
        const unitCurr = marketUnitCurrency(buyerZone);
        const targetCost = qty * originPrice;
        const settled = payMarketObligation(world, buyer, seller, buyerZone.id, targetCost, paymentType, this.#journal, reference);
        for (const curr of orderedKeys(settled.byCurrency)) {
          this.#recordTurnover(buyerZone.id, curr, amount(settled.byCurrency, curr));
        }
        const actualQty = targetCost > QUANTITY_EPSILON ? qty * Math.min(1, settled.paidInUnit / targetCost) : 0;
        if (actualQty <= QUANTITY_EPSILON) return false;
        const sellerUnitCurr = world.monetary ? (seller.currency ?? unitCurr) : unitCurr;
        const sellerCredit = world.monetary && sellerUnitCurr !== unitCurr
          ? (exchange(world, settled.paidInUnit, unitCurr, sellerUnitCurr) ?? settled.paidInUnit)
          : settled.paidInUnit;
        seller.tick_operating_income += sellerCredit;
        const basis = withdrawInventoryCost(world, seller, good.id, actualQty, offer.request.stock_bucket);
        debitSale(seller, good.id, actualQty, offer.request.stock_bucket);
        receiveInventory(world, buyer, good.id, actualQty, bid.request.destination_bucket, settled.paidInUnit);
        const fill = { bid: bid.request, seller_id: seller.id, qty: actualQty, paid: settled.paidInUnit, seller_received: settled.paidInUnit, sale_basis: basis };
        this.localPurchases.push(fill);
        this.filledOrders.push(fill);
        offer.remaining = Math.max(0, offer.remaining - actualQty);
        bid.remaining = Math.max(0, bid.remaining - actualQty);
        bid.budget = Math.max(0, bid.budget - settled.paidInUnit);
        return true;
      }
      let cost = qty * originPrice;
      let received = cost;
      if (candidate.payment) {
        const settled = settlePayments(world, buyer, candidate.payment, qty, this.#journal, reference);
        cost = settled.cost;
        received = settled.payments.reduce((sum, line) => sum + line.received, 0);
        for (const line of settled.payments) this.#recordTurnover(buyer.market_zone_id, line.payer_currency, line.paid);
      } else {
        const paid = transferMoney(world, buyer, seller, cost, paymentType, this.#journal, reference);
        if (cost - paid > QUANTITY_EPSILON) throw new Error(`本地补库扣款不符 ${reference}`);
        seller.tick_operating_income += paid;
        if (world.monetary && buyer.currency) this.#recordTurnover(buyer.market_zone_id, buyer.currency, paid);
      }
      const basis = withdrawInventoryCost(world, seller, good.id, qty, offer.request.stock_bucket);
      debitSale(seller, good.id, qty, offer.request.stock_bucket);
      receiveInventory(world, buyer, good.id, qty, bid.request.destination_bucket, cost);
      const fill = { bid: bid.request, seller_id: seller.id, qty, paid: cost, seller_received: received, sale_basis: basis };
      this.localPurchases.push(fill);
      this.filledOrders.push(fill);
      offer.remaining -= qty;
      bid.remaining -= qty;
      bid.budget = Math.max(0, bid.budget - cost);
      return true;
    }
    const path = route.links.map(id => requireEntry(world.transport_links, id, "通道"));
    for (const link of path) {
      requireEntry(world.actors, link.carrier_org_id, "承运人");
      if (effectiveUnitTariff(world, link, good.id, originPrice) > 0) requireEntry(world.actors, link.customs_org_id ?? "", "关税接收方");
    }
    const last = path.at(-1)!;
    const batch: TransitBatch = {
      batch_id: `TR-${economicTick(world)}-${this.#nextBatch++}`,
      carrier_id: last.carrier_org_id, shipper_id: seller.id, owner_id: buyer.id, consignee_id: buyer.id,
      payer_id: buyer.id, good_id: good.id, qty, origin_zone: seller.market_zone_id,
      target_zone: buyer.market_zone_id, eta_tick: economicTick(world) + last.transit_delay,
      ...(bid.request.destination_bucket && { destination_bucket: bid.request.destination_bucket }),
      status: last.transit_delay > 0 ? "in_transit" : "arrived",
    };
    const extraNonMonTariff = world.monetary
      ? 0
      : path.reduce((sum, link) => sum + (effectiveUnitTariff(world, link, good.id, originPrice) - link.unit_tariff), 0);
    let cost = qty * (originPrice + route.cost + extraNonMonTariff);
    let received = qty * originPrice;
    if (candidate.payment) {
      const settled = settlePayments(world, buyer, candidate.payment, qty, this.#journal, batch.batch_id);
      this.#result.settlements!.push({ batch_id: batch.batch_id, payments: settled.payments });
      cost = settled.cost;
      received = settled.payments.reduce((sum, line) => sum + (line.category === paymentType ? line.received : 0), 0);
    } else {
      const payment = transferMoney(world, buyer, seller, qty * originPrice, paymentType, this.#journal, batch.batch_id);
      if (qty * originPrice - payment > QUANTITY_EPSILON) throw new Error(`物流货款与扣款不符 ${batch.batch_id}`);
      seller.tick_operating_income += payment;
    }
    if (world.economy_month !== undefined) batch.acquisition_cost = cost;
    const basis = withdrawInventoryCost(world, seller, good.id, qty, offer.request.stock_bucket);
    debitSale(seller, good.id, qty, offer.request.stock_bucket);
    for (const link of path) {
      if (!candidate.payment) {
        this.#fee(buyer, requireEntry(world.actors, link.carrier_org_id, "承运人"),
          qty * link.unit_freight_cost, "freight", batch.batch_id);
        const linkTariff = effectiveUnitTariff(world, link, good.id, originPrice);
        if (linkTariff > 0) this.#fee(buyer, requireEntry(world.actors, link.customs_org_id!, "海关"),
          qty * linkTariff, "tariff", batch.batch_id);
      }
      this.#consumeCapacity(link, good, qty);
    }
    this.#result.dispatches.push(batch);
    const delayed = last.transit_delay > 0;
    if (delayed) last.in_transit.push(batch);
    else {
      receiveInventory(world, buyer, good.id, qty, bid.request.destination_bucket, cost);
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
    bid.budget = Math.max(0, bid.budget - cost);
    this.filledOrders.push({ bid: bid.request, seller_id: seller.id, qty, paid: cost, seller_received: received, sale_basis: basis });
    return true;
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
      const paths = cheapestRoutes(world, sender.market_zone_id, this.#remaining, QUANTITY_EPSILON * good.unit_transport_load, sender);
      const route = paths.find(path => path.zone === receiver.market_zone_id);
      if (!route) break;
      const path = route.links.map(id => requireEntry(world.transport_links, id, "调拨线路"));
      const load = Math.min(...route.links.map(id => this.#remaining.get(id)!));
      const payable = path.reduce((sum, link) => sum +
        (sender.id !== link.carrier_org_id ? link.unit_freight_cost : 0) +
        (sender.id !== link.customs_org_id ? link.unit_tariff : 0), 0);
      const payments = world.monetary ? shippingPayments(world, sender, path) : undefined;
      const qty = payments
        ? payableQuantity(world, sender, payments, Math.min(remaining, available, load / good.unit_transport_load), spendableMoney(sender, world)).qty
        : Math.min(remaining, available, load / good.unit_transport_load, payable > 0 ? spendableMoney(sender, world) / payable : remaining);
      if (qty <= QUANTITY_EPSILON) break;
      for (const link of path) {
        requireEntry(world.actors, link.carrier_org_id, "承运人");
        if (link.unit_tariff) requireEntry(world.actors, link.customs_org_id ?? "", "关税接收方");
      }
      const last = path.at(-1)!;
      const batch: TransitBatch = {
        batch_id: `TR-${economicTick(world)}-${this.#nextBatch++}`,
        carrier_id: last.carrier_org_id, shipper_id: sender.id, owner_id: receiver.id,
        consignee_id: receiver.id, payer_id: sender.id, good_id: good.id, qty,
        origin_zone: sender.market_zone_id, target_zone: receiver.market_zone_id,
        eta_tick: economicTick(world) + last.transit_delay, status: route.ended_with_delay ? "in_transit" : "arrived",
        destination_bucket: target,
      };
      if (payments) {
        const settled = settlePayments(world, sender, payments, qty, this.#journal, batch.batch_id);
        this.#result.settlements!.push({ batch_id: batch.batch_id, payments: settled.payments });
      }
      const basis = withdrawInventoryCost(world, sender, goodId, qty, bucket);
      if (world.economy_month !== undefined) {
        const nativeBasis = exchange(world, basis, sender.currency!, receiver.currency!);
        if (nativeBasis !== undefined) batch.acquisition_cost = nativeBasis;
      }
      addAmount(sender[bucket], goodId, -qty);
      for (const link of path) {
        if (!payments) {
          this.#fee(sender, requireEntry(world.actors, link.carrier_org_id, "承运人"),
            qty * link.unit_freight_cost, "freight", batch.batch_id);
          if (link.unit_tariff) this.#fee(sender, requireEntry(world.actors, link.customs_org_id!, "海关"),
            qty * link.unit_tariff, "tariff", batch.batch_id);
        }
        this.#consumeCapacity(link, good, qty);
      }
      if (route.ended_with_delay) last.in_transit.push(batch);
      else {
        receiveInventory(world, receiver, goodId, qty, target, batch.acquisition_cost);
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
    quoteOnly = false, passages?: ReadonlyMap<Id, Mandate>,
  ): Candidate | undefined {
    const world = this.#world;
    if (this.#result.candidates_examined !== undefined) this.#result.candidates_examined++;
    const good = requireEntry(world.commodities, offer.request.good_id, "商品");
    const origin = requireEntry(world.market_zones, offer.seller.market_zone_id, "起运市场区");
    const target = requireEntry(world.market_zones, bid.buyer.market_zone_id, "目标市场区");
    const connected = bid.request.restock_within_ticks !== undefined;
    const local = route.links.length === 0;
    if (local && offer.seller.id === bid.buyer.id) return undefined;
    const originCurr = marketUnitCurrency(origin);
    const targetCurr = marketUnitCurrency(target);
    const localPrice = Math.max(priceFloor(world, origin.id), lookup(origin.prices, good.id) ?? liveParityPrice(world, origin.id, good));
    const targetPrice = Math.max(priceFloor(world, target.id), lookup(target.prices, good.id) ?? liveParityPrice(world, target.id, good));
    const cap = effectivePriceCap(world, target.id, good.id) ?? Infinity;
    const terms = world.monetary?.invoices?.filter(item => item.from_zone === origin.id && item.to_zone === target.id);
    const invoice = terms?.find(item => item.good_id === good.id) ?? terms?.find(item => !item.good_id);
    const invoiceCurrency = local ? originCurr : invoice?.currency ?? originCurr;
    const asking = connected ? offer.request.quote ?? Math.max(localPrice, offer.request.minimum_price ?? 0) : localPrice;
    const quote = local ? asking : invoice?.unit_price ?? exchange(world, asking, originCurr, invoiceCurrency);
    const originPrice = world.monetary && quote !== undefined
      ? exchange(world, quote, invoiceCurrency, targetCurr) : world.monetary ? undefined : asking;
    const block = JSON.stringify([origin.id, good.id]);
    if (originPrice === undefined || quote === undefined) {
      this.#blocked.set(block, "missing_quote");
      return undefined;
    }
    const pathLinks = route.links.map(id => world.transport_links[id]!);
    const tariffDelta = pathLinks.reduce((sum, link) => {
      const withGood = world.monetary
        ? linkFees(world, link, bid.buyer, good.id, quote, invoiceCurrency)
        : (bid.buyer.id === link.carrier_org_id ? 0 : link.unit_freight_cost) +
          (bid.buyer.id === link.customs_org_id ? 0 : effectiveUnitTariff(world, link, good.id, originPrice));
      const base = world.monetary
        ? linkFees(world, link, bid.buyer)
        : (bid.buyer.id === link.carrier_org_id ? 0 : link.unit_freight_cost) +
          (bid.buyer.id === link.customs_org_id ? 0 : link.unit_tariff);
      return sum + (withGood - base);
    }, 0);
    const price = originPrice + route.cost + tariffDelta;
    const authorizedPriority = route.links.map(id => passages?.get(id) ?? winningPassage(world, world.transport_links[id]!)!);
    const foodPriority = this.#policy === "mandated_food_priority" && good.tier === "L1" &&
      authorizedPriority.some(pass => (pass.params.food_priority ?? 0) > 0);
    const effectiveTarget = Math.min(
      cap, bid.request.max_price,
      connected ? Infinity : foodPriority ? Math.max(targetPrice, price + 0.25 * originPrice) : targetPrice,
    );
    const margin = effectiveTarget - price;
    if ((connected ? margin < 0 : margin <= 0) || !Number.isFinite(price)) return undefined;

    const corridor = JSON.stringify([offer.seller.id, target.id, good.id]);
    const convergenceLimit = connected ? Infinity :
      offer.request.qty * Math.min(1, 0.25 + 0.45 * margin / originPrice);
    const maxLoad = Math.min(...route.links.map(id => this.#remaining.get(id)!));
    const buyerBudgetCap = local && origin.decree
      ? marketSpendableBudget(world, bid.buyer, origin.id)
      : settlementBudget(world, bid.buyer);
    let qty = Math.min(
      offer.remaining, offerLimit(offer.seller, good.id, offer.request.stock_bucket), bid.remaining,
      Math.min(bid.budget, buyerBudgetCap) / price, maxLoad / good.unit_transport_load,
      Math.max(0, convergenceLimit - (used.get(corridor) ?? 0)),
    );
    let payment: Payment[] | undefined;
    if (world.monetary && !(local && origin.decree)) {
      payment = [{ recipient: offer.seller, category: bid.request.purpose.startsWith("procurement/") ? "procurement" : "market_trade",
        currency: invoiceCurrency, perUnit: quote },
        ...shippingPayments(world, bid.buyer, pathLinks, good.id, quote, invoiceCurrency)];
      if (!quoteOnly) {
        const payable = payableQuantity(world, bid.buyer, payment, qty, bid.budget, this.#journal);
        qty = payable.qty;
        if (qty <= QUANTITY_EPSILON && payable.reason) this.#blocked.set(block, payable.reason);
      }
    }
    if (qty <= QUANTITY_EPSILON) return undefined;
    const scoreTarget = connected && bid.request.desired_qty > QUANTITY_EPSILON
      ? Math.min(effectiveTarget, bid.request.budget / bid.request.desired_qty)
      : effectiveTarget;
    const scoreMargin = scoreTarget - price;
    const rank = local ? 0 : Math.max(...authorizedPriority.map(pass => pass.params.transport_priority ?? 0));
    const reportingMargin = world.monetary ? exchange(world, scoreMargin, targetCurr, world.monetary.reference_currency) : scoreMargin;
    return { offer, bid, route, quantity: qty, originPrice, score: (reportingMargin ?? scoreMargin) / good.unit_transport_load,
      ...(reportingMargin === undefined ? { score_currency: targetCurr } : {}), ...(payment ? { payment } : {}),
      rank: foodPriority ? Math.min(-1, rank) : rank, corridor };
  }

  clear(offers: readonly FreightOffer[], bids: readonly FreightBid[]): LogisticsResult {
    const world = this.#world;
    const seen = new Set<string>();
    this.#blocked.clear();
    const stock: AvailableOffer[] = offers.map(request => {
      finiteQuantity(request.qty, "出口供给");
      finiteQuantity(request.committed_local ?? 0, "本地预留");
      const seller = requireEntry(world.actors, request.seller_id, "出口方");
      const good = requireEntry(world.commodities, request.good_id, "商品");
      if (good.unit_transport_load <= 0 || !Number.isFinite(good.unit_transport_load)) {
        throw new Error(`商品单位运力无效 ${good.id}`);
      }
      const id = JSON.stringify([seller.id, good.id, request.stock_bucket ?? "inventory", request.offer_id ?? null]);
      if (seen.has(id)) throw new Error(`出口报价重复 ${seller.id}/${good.id}`);
      seen.add(id);
      const qty = Math.min(request.qty, offerLimit(seller, good.id, request.stock_bucket));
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
      const buyerZone = world.market_zones[buyer.market_zone_id];
      const price = buyerZone?.prices[good.id] ?? openingPrice(world, buyer.market_zone_id, good);
      const eligible = good.trade_access === "public" || (world.economy_month !== undefined && request.restock_within_ticks !== undefined);
      const currencyOk = !world.monetary || Boolean(buyerZone?.decree) || buyer.currency === buyerZone?.currency;
      const qty = currencyOk && canBuy(world, buyer, good) && eligible && request.max_price > 0
        ? request.restock_within_ticks !== undefined ? request.desired_qty :
          Math.min(request.desired_qty, request.budget / Math.min(Math.max(priceFloor(world, buyer.market_zone_id), price), request.max_price)) : 0;
      this.#diagnostic(buyer.market_zone_id, good.id).effective_demand += qty;
      return { request, buyer, remaining: qty, budget: request.budget };
    });

    const used = new Map<string, number>();
    const ordersByGood = new Map<Id, AvailableBid[]>();
    for (const buyer of buyers) {
      const good = buyer.request.good_id;
      const group = ordersByGood.get(good) ?? [];
      group.push(buyer);
      ordersByGood.set(good, group);
    }
    const orderedLinks = orderedValues(world.transport_links);
    const passages = activePassages(world, orderedLinks);
    const feeAccounts = new Set<Id>();
    for (const link of orderedLinks) {
      feeAccounts.add(link.carrier_org_id);
      if (link.customs_org_id) feeAccounts.add(link.customs_org_id);
    }
    const routeContext: RouteContext = { links: orderedLinks, passages };

    for (;;) {
      const routesByKey = new Map<string, Map<Id, Route[]>>();
      let maxRemainingCap = 0;
      for (const cap of this.#remaining.values()) {
        if (cap > maxRemainingCap) maxRemainingCap = cap;
      }
      let best: Candidate | undefined;
      const monthly = world.economy_month !== undefined;
      const tenders: Candidate[] = [];
      const consider = (candidate: Candidate | undefined) => {
        if (!candidate) return;
        if (monthly) tenders.push(candidate);
        else if (!best || compareCandidates(candidate, best) < 0) best = candidate;
      };
      for (const offer of stock) {
        const sellerZone = world.market_zones[offer.seller.market_zone_id];
        if (offer.remaining <= QUANTITY_EPSILON || (world.monetary && !sellerZone?.decree && offer.seller.currency !== sellerZone?.currency)) continue;
        const origin = offer.seller.market_zone_id;
        const goodObj = world.commodities[offer.request.good_id]!;
        const canShip = goodObj.trade_access === "public" && maxRemainingCap / goodObj.unit_transport_load > QUANTITY_EPSILON;
        for (const buyer of ordersByGood.get(offer.request.good_id) ?? []) {
          if (buyer.remaining <= QUANTITY_EPSILON || (world.economy_month !== undefined && buyer.budget <= QUANTITY_EPSILON)) continue;
          if (buyer.buyer.market_zone_id === origin && buyer.request.restock_within_ticks !== undefined) {
            const route = { zone: origin, ended_with_delay: false, cost: 0, links: [] };
            consider(this.#candidate(offer, buyer, route, used, monthly, passages));
            continue;
          }
          if (!canShip) continue;
          const payer = world.monetary ? buyer.buyer : undefined;
          const deadline = buyer.request.restock_within_ticks;
          const cacheKey = JSON.stringify([origin, routePayerKey(payer, feeAccounts), deadline]);
          let byZone = routesByKey.get(cacheKey);
          if (!byZone) {
            byZone = new Map<Id, Route[]>();
            for (const route of cheapestRoutes(world, origin, this.#remaining, QUANTITY_EPSILON, payer, deadline, routeContext)) {
              const bucket = byZone.get(route.zone);
              if (bucket) bucket.push(route);
              else byZone.set(route.zone, [route]);
            }
            routesByKey.set(cacheKey, byZone);
          }
          for (const route of byZone.get(buyer.buyer.market_zone_id) ?? []) {
            consider(this.#candidate(offer, buyer, route, used, monthly, passages));
          }
        }
      }
      if (monthly) {
        let cleared = false;
        for (const prior of tenders.sort(compareCandidates)) {
          const { offer, bid, route } = prior;
          if (offer.remaining <= QUANTITY_EPSILON || bid.remaining <= QUANTITY_EPSILON || bid.budget <= QUANTITY_EPSILON) continue;
          const candidate = this.#candidate(offer, bid, route, used, false, passages);
          if (!candidate) continue;
          if (this.#dispatch(candidate)) {
            used.set(candidate.corridor, (used.get(candidate.corridor) ?? 0) + candidate.quantity);
            cleared = true;
          }
        }
        if (cleared) continue;
        break;
      }
      if (!best) break;
      if (!this.#dispatch(best)) break;
      used.set(best.corridor, (used.get(best.corridor) ?? 0) + best.quantity);
    }

    for (const line of this.#result.diagnostics) {
      if (line.sellable - line.exported <= QUANTITY_EPSILON) continue;
      const demand = buyers.some(bid => bid.request.good_id === line.good_id &&
        bid.buyer.market_zone_id !== line.zone_id && bid.remaining > QUANTITY_EPSILON);
      line.unshipped_reason = !demand ? "no_effective_demand" : this.#blocked.get(JSON.stringify([line.zone_id, line.good_id])) ??
        (cheapestRoutes(world, line.zone_id, this.#remaining, QUANTITY_EPSILON).length ? "price_or_priority" : "passage_or_capacity");
    }
    this.#result.diagnostics.sort((a, b) => compareIds(a.zone_id, b.zone_id) || compareIds(a.good_id, b.good_id));
    return this.#result;
  }
}
