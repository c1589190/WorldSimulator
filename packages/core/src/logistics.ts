import { effectiveMandates, effectivePriceCap, isEffective } from "./authority.js";
import type { Actor, Amounts, Commodity, Id, Mandate, Organization, TransitBatch, TransportLink } from "./domain.js";
import { marketSpendableBudget, payMarketObligation, spendableMoney, transferMoney } from "./finance.js";
import { releaseFreightReservation, settleFreightCharges } from "./freight-reservations.js";
import type { Journal } from "./ledger.js";
import { inventoryAtNode, receiveInventory, withdrawInventoryCost } from "./inventory-accounts.js";
import { closedTransportFacility, FreightCapacity } from "./infrastructure.js";
import { transportOperation, type TransportOperation, type TransportPurposeEvidence } from "./transport-records.js";
import { receiveUnitSupply, supplyStock, takeSupply, type UnitSupplyAssignment, type UnitSupplyPeriod,
  type UnitSupplyReceipt } from "./military-supply.js";
import { canBuy, compareIntents, debitSale, offerLimit, type BuyIntent, type SellOffer } from "./market.js";
import { marketUnitCurrency } from "./market-decree.js";
import { findNodeFreightRoute, freightLocation, handlingWindows, remainingHandlingLoad, usesNodeFreight,
  type FreightCharge, type FreightLeg, type FreightReservation, type NodeFreightRoute } from "./node-freight.js";
import { effectiveUnitTariff, exchange, linkFees, liveParityPrice, openingPrice, priceFloor } from "./monetary.js";
import { payableQuantity, settlementBudget, settlePayments, shippingPayments, shippingReserveDemand, type CurrencyPayment, type Payment } from "./settlement.js";
import { activeSanctions, activeTradeAgreements } from "./trade-agreement.js";
import { compareIds, type CanonicalWorldSnapshot, type WorldState } from "./snapshot.js";
import { addAmount, amount, copyWorld, economicTick, finiteQuantity, lookup, orderedKeys, orderedValues, QUANTITY_EPSILON, requireEntry } from "./state.js";
import { arriveVoyage, cancelVoyage, canArriveVoyage, canStartVoyage, commitVoyages, departVoyage, firstFreightDay, freightLinkForLeg,
  voyageReservations, voyageTimes, type Voyage, type VoyageEvent } from "./waterborne.js";

export interface Route {
  readonly zone: Id;
  readonly ended_with_delay: boolean;
  readonly cost: number;
  readonly links: readonly Id[];
  readonly physical?: NodeFreightRoute;
}

export type LogisticsPolicy = "net_margin" | "mandated_food_priority";

export interface FreightOffer extends SellOffer {
  readonly good_id: Id;
  /** 已预留本地用途的量。qty 只含可外运库存。 */
  readonly committed_local?: number;
  readonly minimum_price?: number;
  readonly offer_id?: Id;
  readonly quote?: number;
  readonly origin_node_id?: Id;
}

export interface FreightBid extends BuyIntent {
  readonly good_id: Id;
  readonly restock_within_ticks?: number;
  readonly destination_bucket?: "trading_inventory";
  readonly destination_node_id?: Id;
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
  facility_loads?: { facility_id: Id; batch_id: Id; load: number; operation_id?: Id }[];
  readonly settlements?: { batch_id: Id; payments: CurrencyPayment[] }[];
  reservations?: { batch_id: Id; qty: number; departure_month: number; arrival_month: number }[];
  journey_events?: { batch_id: Id; month: number; day?: number; link_id: Id;
    kind: "reservation" | "departure" | "handoff" | "waiting" | "stranded" | "reservation_cancelled" | "redirected";
    reason?: "invalidated" | "capacity_unavailable" | "missed_departure" }[];
  candidates_examined?: number;
  voyage_events?: VoyageEvent[];
  transport_operations?: TransportOperation[];
  transport_commitments?: TransportOperation[];
  supply_receipts?: UnitSupplyReceipt[];
  unit_supply?: UnitSupplyPeriod[];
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
  | { readonly reason: "facility"; readonly facility_id: Id }
  | { readonly reason: "province"; readonly province_id: number };

function evaluatePassage(
  world: Pick<CanonicalWorldSnapshot, "mandates" | "tick" | "overlay" | "market_zones" | "trade_agreements" | "economy_month">,
  link: Pick<TransportLink, "id" | "carrier_org_id" | "from_zone_id" | "to_zone_id">,
): { pass: Mandate } | PassageBlocker {
  const from = world.market_zones[link.from_zone_id]?.country_id;
  const to = world.market_zones[link.to_zone_id]?.country_id;
  const bilateral = from && to && from !== to && world.trade_agreements?.length ? activeTradeAgreements(world)
    .filter(row => row.countries.includes(from) && row.countries.includes(to)) : undefined;
  // 对外只返回通行条件未满足。已签制裁可以暂时限制既有通行许可。
  if (bilateral?.some(row => activeSanctions(row,economicTick(world)).some(c => c.corridors.includes(link.id)))) {
    return { reason:"missing_permit" };
  }
  const agreement = bilateral?.find(row => row.corridors.includes(link.id));
  const pass = effectiveMandates(world, "transit_pass", link.id)
    .find(mandate => mandate.agent_id === link.carrier_org_id) ?? (agreement ? {
      id: agreement.agreement_id, principal_id: link.carrier_org_id, agent_id: link.carrier_org_id, target_ref: link.id,
      action: "transit_pass", active: true, starts_at_tick: world.tick, ends_before_tick: null, priority: 0, fee_rate: 0, params: {},
    } : undefined);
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

export function hasFreightPassage(world: CanonicalWorldSnapshot, link: CanonicalWorldSnapshot["transport_links"][Id]): boolean {
  const from = link.from_node_id && lookup(world.nodes, link.from_node_id);
  const to = link.to_node_id && lookup(world.nodes, link.to_node_id);
  const result = evaluatePassage(world, {
    ...link, from_zone_id: from ? from.market_zone_id : link.from_zone_id, to_zone_id: to ? to.market_zone_id : link.to_zone_id,
  });
  return "pass" in result;
}

export function passageBlocker(world: CanonicalWorldSnapshot, id: Id): PassageBlocker | undefined {
  const link = lookup(world.transport_links, id);
  if (!link || link.phys_capacity <= QUANTITY_EPSILON) return { reason: "no_capacity" };
  const facility = closedTransportFacility(world, id);
  if (facility !== undefined) return { reason: "facility", facility_id: facility };
  const result = evaluatePassage(world, link);
  return "pass" in result ? undefined : result;
}

export function passageAvailable(world: CanonicalWorldSnapshot, id: Id): boolean {
  return passageBlocker(world, id) === undefined;
}

export function instantaneousLinks(world: WorldState): TransportLink[] {
  return orderedValues(world.transport_links).filter(link => link.transit_delay === 0 &&
    passageAvailable(world, link.id));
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
    if (link.from_node_id !== undefined || link.to_node_id !== undefined) continue;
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
  readonly origin_node_id?: Id;
  readonly destination_node_id?: Id;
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
  readonly filledOrders: { bid: FreightBid; seller_id: Id; qty: number; paid: number; seller_received: number; sale_basis: number; physical?: true }[] = [];
  readonly deferredSaleReceipts: { seller_id: Id; good_id: Id; seller_received: number }[] = [];
  readonly turnoverByZoneCurrency = new Map<Id, Amounts>();
  readonly #remaining: Map<Id, number>;
  readonly #capacity: FreightCapacity;
  readonly #futureCapacity = new Map<number, FreightCapacity>();
  readonly #world: WorldState;
  readonly #journal: Journal;
  readonly #policy: LogisticsPolicy;
  readonly #result: LogisticsResult;
  readonly #zoneGoods = new Map<string, LogisticsDiagnostic>();
  #nextBatch = 1;
  #day?: number;
  #lateWarehouseReceipts: TransitBatch[] | undefined;
  readonly #blocked = new Map<Id, LogisticsDiagnostic["unshipped_reason"]>();

  constructor(world: WorldState, journal: Journal, policy: LogisticsPolicy, recordRouteFlows = false,
    recordTransport = false, readonly supplyEnabled = false, readonly networkSupply = false) {
    this.#world = world;
    this.#journal = journal;
    this.#policy = policy;
    this.#result = { arrivals: [], dispatches: [], diagnostics: [], ...(world.monetary ? { settlements: [] } : {}),
      ...(recordRouteFlows ? { route_flows: [] } : {}), ...(recordTransport ? { transport_operations: [] } : {}),
      ...(world.economy_month === undefined ? {} : { candidates_examined: 0 }) };
    this.#capacity = new FreightCapacity(world);
    if (world.waterborne) this.#day = firstFreightDay(world.waterborne.epoch_day, economicTick(world));
    this.#remaining = this.#capacity.remaining;
    for (const link of orderedValues(world.transport_links)) {
      finiteQuantity(link.phys_capacity, "通道运力");
      if (!Number.isSafeInteger(link.transit_delay) || link.transit_delay < 0) throw new Error(`通道时滞无效 ${link.id}`);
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

  receiveSupply(actor: Actor, force: Id, node: Id, good: Id, qty: number, basis: number, reference: Id): void {
    receiveUnitSupply(this.#world, actor, force, node, good, qty, basis, reference, this.#result.supply_receipts ??= [], this.networkSupply);
  }

  get saleReceipts() {
    return [...this.filledOrders.map(fill => ({ seller_id: fill.seller_id, good_id: fill.bid.good_id, seller_received: fill.seller_received })),
      ...this.deferredSaleReceipts];
  }

  #capacityAt(month: number): FreightCapacity {
    const current = month === economicTick(this.#world);
    if (current && this.#day === undefined) return this.#capacity;
    const known = this.#futureCapacity.get(month);
    if (known) return known;
    const capacity = this.#inTransitCapacity(month, current ? this.#capacity : undefined);
    for (const { batch } of orderedValues(this.#world.freight_reservations ?? {})) this.#bookCapacity(capacity, batch, month);
    this.#futureCapacity.set(month, capacity);
    return capacity;
  }

  #bookCapacity(capacity: FreightCapacity, batch: TransitBatch, month: number): void {
    const journey = batch.journey;
    if (!journey) return;
    const future = journey.awaiting_instruction ? [] : journey.legs.slice(journey.next_leg);
    const load = batch.qty * this.#world.commodities[batch.good_id]!.unit_transport_load;
    const holdHandling = (id: Id) => capacity.consumeHandling(id, Math.min(load, capacity.handlingRemaining(id)));
    capacity.consume(future.filter(leg => leg.departure_month === month).map(leg => leg.link_id), load);
    for (const leg of future) for (const window of handlingWindows(this.#world, leg)) {
      if (window.month === month) holdHandling(window.facility_id);
    }
    if (journey.current_holding_location.kind === "link" && journey.next_leg > 0) {
      const current = journey.legs[journey.next_leg - 1]!;
      const unload = lookup(this.#world.transport_links, current.link_id)?.unload_facility_id;
      if (unload && current.arrival_month === month) holdHandling(unload);
    }
  }

  #inTransitCapacity(month: number, actual?: FreightCapacity): FreightCapacity {
    const capacity = new FreightCapacity(this.#world, month);
    if (actual) capacity.copyRemainingFrom(actual);
    for (const link of orderedValues(this.#world.transport_links)) {
      for (const batch of link.in_transit) this.#bookCapacity(capacity, batch, month);
    }
    return capacity;
  }

  #physicalRoute(from: Id, to: Id, maxDelay: number, payer: Actor, unitLoad: number,
    departure?: { earliest: number; exact?: boolean }, demandCutoff = false): Route | undefined {
    const world = this.#world;
    const month = economicTick(world);
    const destination = freightLocation(world, to);
    if (!destination) return;
    const earliest = departure?.earliest ?? month;
    const latest = Math.min(month + maxDelay, month + world.freight_network!.max_months);
    if (earliest > latest) return;
    const result = findNodeFreightRoute(world, {
      origin_node_id: from, destination_node_id: to, earliest_month: earliest, latest_month: latest,
      depart_immediately: departure?.exact ?? !departure,
      unit_load: unitLoad, ...(this.#day === undefined ? {} : { earliest_day: this.#day + 1 }),
      ...(demandCutoff && world.waterborne ? { latest_day: firstFreightDay(world.waterborne.epoch_day, latest) } : {}),
    }, payer, (linkId, departure) => this.#capacityAt(departure).remaining.get(linkId) ?? 0,
    (facilityId, month) => this.#capacityAt(month).handlingRemaining(facilityId));
    if (!result.reachable) return;
    return { zone: destination.market_zone_id, ended_with_delay: result.route.arrival_month > month,
      cost: result.route.cost, links: result.route.legs.map(leg => leg.link_id), physical: result.route };
  }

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
    preview.#capacity.copyRemainingFrom(this.#capacity);
    preview.#nextBatch = this.#nextBatch;
    return preview.clear(offers, bids);
  }

  arrive(): void {
    if (this.#day !== undefined) this.#prepareVoyageDay(this.#day);
    this.#advanceArrivals();
    this.#dispatchReservations();
    if (this.#day !== undefined) this.#releaseMissedConnections(this.#day);
  }

  #advanceArrivals(datedOnly = false): void {
    const world = this.#world;
    const journeys: { link: TransportLink; batch: TransitBatch }[] = [];
    for (const link of orderedValues(world.transport_links)) {
      const passage = winningPassage(world, link) && closedTransportFacility(world, link.id) === undefined;
      const pending: TransitBatch[] = [];
      for (const batch of [...link.in_transit].sort((a, b) => compareIds(a.batch_id, b.batch_id))) {
        if (batch.journey && (!datedOnly || batch.journey.legs.some(leg => leg.departure_day !== undefined))) {
          journeys.push({ link, batch });
        } else if (datedOnly) {
          pending.push(batch);
        } else if (!passage) {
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
    for (const { link, batch } of journeys.sort((a, b) => compareIds(a.batch.batch_id, b.batch.batch_id))) {
      this.#advanceJourney(link, batch);
    }
  }

  finishWaterborneMonth(): void {
    const fleet = this.#world.waterborne;
    if (!fleet || this.#day === undefined) return;
    this.#lateWarehouseReceipts = [];
    const end = firstFreightDay(fleet.epoch_day, economicTick(this.#world) + 1);
    for (let day = this.#day + 1; day < end; day++) {
      this.#day = day;
      this.#prepareVoyageDay(day);
      this.#advanceArrivals(true);
      this.#dispatchReservations();
      this.#releaseMissedConnections(day);
    }
  }

  #releaseMissedConnections(day: number): void {
    for (const link of orderedValues(this.#world.transport_links)) for (const batch of link.in_transit) {
      const journey = batch.journey;
      const next = journey?.legs[journey.next_leg];
      if (journey?.current_holding_location.kind !== "link" || journey.awaiting_instruction || next?.departure_day === undefined ||
        next.departure_day > day) continue;
      journey.awaiting_instruction = true;
      batch.status = "stranded";
      settleFreightCharges(this.#world, batch, this.#journal);
      this.#event(batch, link.id, "stranded", "missed_departure");
    }
  }

  releaseLateWarehouseReceipts(): void {
    const receipts = this.#lateWarehouseReceipts;
    this.#lateWarehouseReceipts = undefined;
    for (const batch of receipts ?? []) this.#deliverNodeFreight(batch);
  }

  #prepareVoyageDay(day: number): void {
    const world = this.#world;
    const voyages = orderedValues(world.waterborne!.voyages);
    for (const voyage of voyages) {
      if (voyage.stage !== "sailing" || voyageTimes(world, voyage).arrival > day) continue;
      const link = world.transport_links[voyage.link_id]!;
      if (hasFreightPassage(world, link) && canArriveVoyage(world, voyage, day)) {
        (this.#result.voyage_events ??= []).push(arriveVoyage(world, voyage, day));
      }
    }
    // Unloading is completed before the same day's cutoff decisions for connecting voyages.
    for (const link of orderedValues(world.transport_links)) {
      for (const batch of link.in_transit) {
        const journey = batch.journey;
        const arriving = journey?.legs[journey.next_leg - 1];
        if (arriving?.arrival_day !== undefined && arriving.arrival_day <= day && journey!.current_holding_location.kind === "link" &&
          (!arriving.voyage_id || world.waterborne!.voyages[arriving.voyage_id]?.stage === "arrived")) this.#unloadJourney(link, batch, arriving);
      }
    }
    this.#dispatchReservations(false);
    const remaining = new FreightCapacity(world);
    remaining.copyRemainingFrom(this.#capacity);
    for (const voyage of voyages.filter(row => row.stage === "committed" && row.departure_day <= day)
      .sort((a, b) => a.departure_day - b.departure_day || compareIds(a.id, b.id))) {
      const link = world.transport_links[voyage.link_id]!;
      const capacity = Math.min(world.funds[world.waterborne!.vessels[voyage.vessel_id]!.fund_id]!.capacity,
        remaining.remaining.get(link.id) ?? 0, remaining.handlingRemaining(link.load_facility_id!));
      const possible = voyage.departure_day === day && hasFreightPassage(world, link) && canStartVoyage(world, voyage, day);
      const { load, overflow } = this.#readyVoyageLoad(voyage, capacity);
      const underloaded = !voyage.commitment!.empty && (load <= QUANTITY_EPSILON || load + QUANTITY_EPSILON < voyage.minimum_load);
      let event: VoyageEvent;
      if (!possible || underloaded) {
        event = cancelVoyage(world, voyage, day, this.#journal, possible ? "underloaded" : "resources");
      } else {
        remaining.consume([link.id], load);
        remaining.consumeHandling(link.load_facility_id!, load);
        for (const batch of overflow) {
          const reservation = lookup(world.freight_reservations ?? {}, batch.batch_id);
          if (reservation) {
            releaseFreightReservation(world, reservation, this.#journal);
            this.#event(batch, link.id, "reservation_cancelled", "capacity_unavailable");
          } else {
            batch.status = "stranded";
            batch.journey!.awaiting_instruction = true;
            settleFreightCharges(world, batch, this.#journal);
            this.#event(batch, link.id, "stranded", "capacity_unavailable");
          }
        }
        event = departVoyage(world, voyage, day, load, this.#journal);
      }
      (this.#result.voyage_events ??= []).push(event);
    }
  }

  #readyVoyageLoad(voyage: Voyage, capacity: number): { load: number; overflow: TransitBatch[] } {
    const world = this.#world;
    const link = world.transport_links[voyage.link_id]!;
    const reservations = world.freight_reservations ?? {};
    const ready = voyageReservations(world).filter(batch => {
      const journey = batch.journey;
      const leg = journey?.legs[journey.next_leg];
      return !journey?.awaiting_instruction && leg?.voyage_id === voyage.id && journey?.current_holding_location.kind === "node" &&
        journey.current_holding_location.id === link.from_node_id;
    }).sort((a, b) => (lookup(reservations, a.batch_id)?.booked_month ?? -1) - (lookup(reservations, b.batch_id)?.booked_month ?? -1) ||
      compareIds(a.batch_id, b.batch_id));
    let load = 0;
    const overflow: TransitBatch[] = [];
    for (const batch of ready) {
      const required = batch.qty * world.commodities[batch.good_id]!.unit_transport_load;
      if (load + required <= capacity + QUANTITY_EPSILON) load += required;
      else overflow.push(batch);
    }
    return { load, overflow };
  }

  #recordArrival(link: TransportLink, batch: TransitBatch) {
    this.#result.route_flows?.push({ kind: "arrival", link_id: link.id, good_id: batch.good_id, qty: batch.qty });
    this.#recordOperation(batch, "corridor", link.id, "arrival", link.id,
      batch.journey ? batch.journey.next_leg - 1 : undefined);
  }

  #recordOperation(batch: TransitBatch, resource: TransportOperation["resource"], resourceId: Id,
    operation: TransportOperation["operation"], linkId?: Id, leg?: number) {
    this.#result.transport_operations?.push(transportOperation(this.#world, batch, resource, resourceId, operation,
      economicTick(this.#world), linkId, leg, this.#day));
  }

  #event(batch: TransitBatch, linkId: Id, kind: NonNullable<LogisticsResult["journey_events"]>[number]["kind"],
    reason?: NonNullable<LogisticsResult["journey_events"]>[number]["reason"]) {
    (this.#result.journey_events ??= []).push({
      batch_id: batch.batch_id, month: economicTick(this.#world), link_id: linkId, kind, ...(reason ? { reason } : {}),
      ...(this.#day === undefined ? {} : { day: this.#day }),
    });
  }

  #handleNodeFreight(batch: TransitBatch, link: TransportLink, action: "load" | "unload"): boolean {
    const facility_id = action === "load" ? link.load_facility_id : link.unload_facility_id;
    if (!facility_id) return true;
    const load = batch.qty * this.#world.commodities[batch.good_id]!.unit_transport_load;
    if (!this.#capacity.consumeHandling(facility_id, load)) return false;
    (this.#result.facility_loads ??= []).push({
      facility_id, batch_id: batch.batch_id, load, operation_id: `${batch.batch_id}/${link.id}/${action}`,
    });
    const leg = batch.journey?.next_leg;
    this.#recordOperation(batch, "facility", facility_id, action, link.id,
      leg === undefined ? undefined : action === "load" ? leg : leg - 1);
    return true;
  }

  #putDownJourney(link: TransportLink, batch: TransitBatch, kind: "waiting" | "stranded") {
    if (kind === "stranded") {
      batch.status = "stranded";
      batch.journey!.awaiting_instruction = true;
      settleFreightCharges(this.#world, batch, this.#journal);
    }
    this.#event(batch, link.id, kind);
    link.in_transit.push(batch);
  }

  #unloadJourney(storage: TransportLink, batch: TransitBatch, arrived: FreightLeg): boolean {
    const world = this.#world;
    const port = storage.unload_facility_id;
    const limit = port === undefined ? undefined : lookup(world.waterborne?.storage ?? {}, port);
    if (limit !== undefined && batch.journey!.next_leg < batch.journey!.legs.length) {
      const used = voyageReservations(world).reduce((total, item) => {
        const journey = item.journey;
        const arrivedLeg = journey?.legs[journey.next_leg - 1];
        return journey?.current_holding_location.kind === "node" && arrivedLeg &&
          world.transport_links[arrivedLeg.link_id]?.unload_facility_id === port
          ? total + item.qty * world.commodities[item.good_id]!.unit_transport_load : total;
      }, 0);
      if (used + batch.qty * world.commodities[batch.good_id]!.unit_transport_load > limit + QUANTITY_EPSILON) return false;
    }
    if (!hasFreightPassage(this.#world, storage) || closedTransportFacility(this.#world, storage.id) ||
      !this.#handleNodeFreight(batch, storage, "unload")) return false;
    batch.status = batch.journey!.awaiting_instruction ? "stranded" : "in_transit";
    batch.journey!.current_holding_location = { kind: "node", id: arrived.to_node_id };
    this.#recordArrival(storage, batch);
    this.#event(batch, storage.id, "handoff");
    return true;
  }

  #advanceJourney(storage: TransportLink, batch: TransitBatch) {
    const world = this.#world;
    const journey = batch.journey!;
    const month = economicTick(world);
    if (journey.awaiting_instruction && journey.current_holding_location.kind === "node") {
      storage.in_transit.push(batch);
      return;
    }
    let holding = storage;
    const good = requireEntry(world.commodities, batch.good_id, "货批商品");
    if (journey.current_holding_location.kind === "link") {
      const arrived = journey.legs[journey.next_leg - 1]!;
      if (arrived.arrival_month > month || (arrived.arrival_day !== undefined && arrived.arrival_day > this.#day!) ||
        (arrived.voyage_id && world.waterborne!.voyages[arrived.voyage_id]?.stage !== "arrived")) {
        storage.in_transit.push(batch);
        return;
      }
      if (!this.#unloadJourney(storage, batch, arrived)) {
        batch.status = "stranded";
        this.#putDownJourney(storage, batch, "waiting");
        return;
      }
      if (journey.awaiting_instruction) {
        storage.in_transit.push(batch);
        return;
      }
    }
    const used: TransportLink[] = [];
    let next = journey.legs[journey.next_leg];
    while (next && next.departure_month === month && (next.departure_day === undefined || next.departure_day === this.#day)) {
      const link = lookup(world.transport_links, next.link_id);
      if (!link || link.from_node_id !== journey.current_holding_location.id || link.to_node_id !== next.to_node_id ||
        (next.voyage_id && world.waterborne!.voyages[next.voyage_id]?.stage !== "sailing") ||
        !hasFreightPassage(world, link) || (this.#remaining.get(next.link_id) ?? 0) + QUANTITY_EPSILON < batch.qty * good.unit_transport_load ||
        !this.#handleNodeFreight(batch, link, "load")) {
        this.#consumeCapacity(used, good, batch);
        this.#putDownJourney(holding, batch, "stranded");
        return;
      }
      settleFreightCharges(world, batch, this.#journal, journey.next_leg);
      journey.next_leg++;
      holding = link;
      batch.carrier_id = link.carrier_org_id;
      used.push(link);
      this.#event(batch, link.id, "departure");
      if (next.arrival_month > month || (next.arrival_day !== undefined && next.arrival_day > this.#day!) || !this.#handleNodeFreight(batch, link, "unload")) {
        journey.current_holding_location = { kind: "link", id: link.id };
        this.#consumeCapacity(used, good, batch);
        holding.in_transit.push(batch);
        return;
      }
      journey.current_holding_location = { kind: "node", id: next.to_node_id };
      this.#recordArrival(link, batch);
      this.#event(batch, link.id, "handoff");
      next = journey.legs[journey.next_leg];
    }
    this.#consumeCapacity(used, good, batch);
    if (next) {
      const later = next.departure_month > month || (next.departure_day !== undefined && next.departure_day > this.#day!);
      if (later && this.#day !== undefined) holding.in_transit.push(batch);
      else this.#putDownJourney(holding, batch, later ? "waiting" : "stranded");
      return;
    }
    const destination = freightLocation(world, journey.destination_node_id);
    const toForce = batch.supply?.to_force_id;
    if (!destination || (toForce && lookup(world.military_forces, toForce)?.owner_org_id !== batch.consignee_id)) {
      this.#putDownJourney(holding, batch, "stranded");
      return;
    }
    if (this.#lateWarehouseReceipts) this.#lateWarehouseReceipts.push(batch);
    else this.#deliverNodeFreight(batch);
  }

  #deliverNodeFreight(batch: TransitBatch): void {
    const world = this.#world;
    const consignee = requireEntry(world.actors, batch.consignee_id, "在途收货人");
    const destination = freightLocation(world, batch.journey!.destination_node_id)!;
    if (batch.supply?.to_force_id) this.receiveSupply(consignee, batch.supply.to_force_id, destination.id,
      batch.good_id, batch.qty, batch.acquisition_cost ?? 0, batch.batch_id);
    else receiveInventory(world, consignee, batch.good_id, batch.qty, batch.destination_bucket ?? "inventory",
      batch.acquisition_cost, destination.id);
    this.#result.arrivals.push({ ...structuredClone(batch), status: "arrived" });
    this.#diagnostic(destination.market_zone_id, batch.good_id).arrived += batch.qty;
    this.#journal.push({ type: "flow", category: "receipt", good: batch.good_id, from_zone: null,
      to_zone: destination.market_zone_id, qty: batch.qty, reference: batch.batch_id });
  }

  #dispatchReservations(dispatch = true): void {
    const world = this.#world;
    const now = economicTick(world);
    const calendars = new Map<number, FreightCapacity>();
    const capacityAt = (month: number) => {
      if (month === now) return this.#capacity;
      const known = calendars.get(month);
      if (known) return known;
      const capacity = this.#inTransitCapacity(month);
      calendars.set(month, capacity);
      return capacity;
    };
    const reservations = orderedValues(world.freight_reservations ?? {}).sort((a, b) =>
      a.booked_month - b.booked_month || compareIds(a.id, b.id));
    for (const reservation of reservations) {
      const { batch } = reservation;
      const { journey } = batch;
      const first = journey.legs[0]!;
      const origin = freightLocation(world, journey.origin_node_id);
      const destination = freightLocation(world, journey.destination_node_id);
      const grant = reservation.mandate_id === null ? undefined : lookup(world.mandates, reservation.mandate_id);
      const valid = origin?.market_zone_id === batch.origin_zone && destination?.market_zone_id === batch.target_zone &&
        (reservation.mandate_id === null || (grant && isEffective(grant, world.tick))) &&
        journey.legs.every(leg => {
          const link = lookup(world.transport_links, leg.link_id);
          return link?.from_node_id === leg.from_node_id && link.to_node_id === leg.to_node_id && hasFreightPassage(world, link) &&
            (!leg.voyage_id || ["committed", "sailing"].includes(world.waterborne!.voyages[leg.voyage_id]?.stage ?? ""));
        });
      const load = batch.qty * world.commodities[batch.good_id]!.unit_transport_load;
      const missed = first.departure_month < now || (first.departure_day !== undefined && first.departure_day < this.#day!);
      const fit = valid && !missed && Math.min(
        ...journey.legs.map(leg => capacityAt(leg.departure_month).remaining.get(leg.link_id) ?? 0),
        remainingHandlingLoad(world, journey.legs, (id, month) => capacityAt(month).handlingRemaining(id)),
      ) + QUANTITY_EPSILON >= load;
      if (!fit) {
        releaseFreightReservation(world, reservation, this.#journal);
        this.#event(batch, first.link_id, "reservation_cancelled", !valid ? "invalidated" :
          missed ? "missed_departure" : "capacity_unavailable");
        continue;
      }
      const futureMonths = new Set(journey.legs.flatMap(leg => [leg.departure_month, leg.arrival_month]).filter(month => month > now));
      for (const month of futureMonths) this.#bookCapacity(capacityAt(month), batch, month);
      if (!dispatch || first.departure_month !== now || (first.departure_day !== undefined && first.departure_day !== this.#day)) continue;
      const sale = journey.charges.find(charge => charge.category === "market_trade" || charge.category === "procurement");
      const escrow = sale ? requireEntry(world.actors, sale.escrow_id, "待交割货款") : undefined;
      delete world.freight_reservations![reservation.id];
      const settled = escrow?.cash ?? 0;
      this.#departBookedBatch(batch);
      if (sale && settled > 0 && journey.next_leg > 0) {
        this.deferredSaleReceipts.push({ seller_id: sale.recipient_id, good_id: batch.good_id, seller_received: settled });
      }
    }
    if (world.freight_reservations && !orderedKeys(world.freight_reservations).length) delete world.freight_reservations;
    this.#futureCapacity.clear();
  }

  #holdFreightPayments(batch: TransitBatch, legs: readonly FreightLeg[], price?: Payment, invoicePrice?: number, budget = Infinity,
    deferSale = false) {
    const world = this.#world;
    const payer = requireEntry(world.actors, batch.payer_id, "货运付款人");
    const holding: { charge: FreightCharge; escrow: Organization; payment: Payment }[] = [];
    const hold = (leg_index: number, fee: Payment, category: FreightCharge["category"]) => {
      const escrow_id = `FREIGHT-RESERVE/${batch.batch_id}/${holding.length}`;
      if (lookup(world.actors, escrow_id)) throw new Error(`托管账户编号冲突 ${escrow_id}`);
      const escrow: Organization = {
        id: escrow_id, name: escrow_id, country_id: payer.country_id, node_id: payer.node_id,
        market_zone_id: payer.market_zone_id, ...(fee.recipient.currency ? { currency: fee.recipient.currency } : {}),
        actor_type: "organization", org_kind: "freight_escrow", cash: 0, inventory: {}, isolated_reserves: {},
        deposits: {}, loans: {}, tick_claim_income: 0, tick_operating_income: 0, tick_wage_income: 0,
        preferred_credit_pool_id: null, reserve_spoilage_rate: 0, tax_rate: 0,
      };
      holding.push({ charge: { leg_index, escrow_id, recipient_id: fee.recipient.id, category }, escrow,
        payment: { ...fee, recipient: escrow, category: "freight_reserve" } });
    };
    if (price && deferSale) hold(0, price, price.category === "procurement" ? "procurement" : "market_trade");
    for (const [leg_index, leg] of legs.entries()) {
      const link = freightLinkForLeg(world, leg, world.commodities[batch.good_id]!.unit_transport_load);
      for (const fee of shippingPayments(world, payer, [link], batch.good_id, invoicePrice, price?.currency)) {
        hold(leg_index, fee, fee.category === "tariff" ? "tariff" : "freight");
      }
    }
    const upfrontSale = deferSale ? undefined : price;
    const payments = [...(upfrontSale ? [upfrontSale] : []), ...holding.map(row => row.payment)];
    let cost = payments.reduce((total, line) => total + line.perUnit * batch.qty, 0);
    let sale = upfrontSale ? upfrontSale.perUnit * batch.qty : 0;
    if (world.monetary) {
      const quote = payableQuantity(world, payer, payments, batch.qty, budget, this.#journal);
      if (quote.qty + QUANTITY_EPSILON < batch.qty) return;
      for (const { escrow } of holding) world.actors[escrow.id] = escrow;
      const settled = settlePayments(world, payer, payments, batch.qty, this.#journal, batch.batch_id);
      this.#result.settlements!.push({ batch_id: batch.batch_id, payments: settled.payments });
      cost = settled.cost;
      sale = upfrontSale ? settled.payments.filter(line => line.category === upfrontSale.category).reduce((sum, line) => sum + line.received, 0) : 0;
    } else {
      if (cost > Math.min(budget, spendableMoney(payer, world)) + QUANTITY_EPSILON) return;
      for (const { escrow } of holding) world.actors[escrow.id] = escrow;
      for (const line of payments) transferMoney(world, payer, line.recipient, line.perUnit * batch.qty, line.category, this.#journal, batch.batch_id);
      if (upfrontSale) upfrontSale.recipient.tick_operating_income += sale;
    }
    batch.journey!.charges = holding.map(row => row.charge);
    return { cost, sale };
  }

  #startNodeFreight(
    route: NodeFreightRoute, sender: Actor, receiver: Actor, payer: Actor, good: Commodity, qty: number,
    source: "inventory" | "isolated_reserves" | "trading_inventory", destination: TransitBatch["destination_bucket"],
    tradePrice?: Payment, invoicePrice?: number, budget?: number, mandateId: Id | null = null,
    purposeEvidence?: TransportPurposeEvidence, supply?: UnitSupplyAssignment,
  ) {
    const world = this.#world;
    const legs = [...route.legs];
    const first = legs[0]!;
    const end = legs.at(-1)!;
    const last = requireEntry(world.transport_links, end.link_id, "末段运输通道");
    const booked_month = economicTick(world);
    const deferred = first.departure_month > booked_month || (first.departure_day !== undefined && first.departure_day > this.#day!);
    const batch: FreightReservation["batch"] = {
      batch_id: `TR-${economicTick(world)}-${this.#nextBatch}`,
      carrier_id: last.carrier_org_id, shipper_id: sender.id, owner_id: sender.id, consignee_id: receiver.id, payer_id: payer.id,
      good_id: good.id, qty, origin_zone: world.nodes[first.from_node_id]!.market_zone_id,
      target_zone: world.nodes[end.to_node_id]!.market_zone_id, eta_tick: route.arrival_month, status: "in_transit",
      ...(destination === undefined ? {} : { destination_bucket: destination }),
      ...(this.#result.transport_operations && purposeEvidence ? { purpose_evidence: purposeEvidence } : {}),
      ...(supply ? { supply } : {}),
      journey: { origin_node_id: first.from_node_id, destination_node_id: end.to_node_id,
        current_holding_location: { kind: "node", id: first.from_node_id }, legs, next_leg: 0, charges: [] },
    };
    const voyageIds = legs.flatMap(leg => leg.voyage_id ? [leg.voyage_id] : []);
    const fresh = voyageIds.some(id => world.waterborne!.voyages[id]!.stage === "candidate");
    if (fresh) {
      const shadow = copyWorld(world);
      const shadowJournal = [...this.#journal];
      const probe = new SeasonLogistics(shadow, shadowJournal, this.#policy);
      if (!probe.#holdFreightPayments(structuredClone(batch), legs, tradePrice, invoicePrice, budget, deferred) ||
        !commitVoyages(shadow, voyageIds, shadowJournal) ||
        (supply?.from_force_id ? supplyStock(shadow.actors[sender.id]!, supply.from_force_id, first.from_node_id, good.id) :
          inventoryAtNode(shadow.actors[sender.id]!, first.from_node_id, good.id, source)) + QUANTITY_EPSILON < qty) return;
    }
    const payment = this.#holdFreightPayments(batch, legs, tradePrice, invoicePrice, budget, deferred);
    if (!payment) return;
    if (fresh && !commitVoyages(world, voyageIds, this.#journal)) throw new Error("航次试算与正式锁定结果不一致");
    this.#nextBatch++;
    const basis = supply?.from_force_id ? takeSupply(sender, supply.from_force_id, first.from_node_id, good.id, qty) :
      withdrawInventoryCost(world, sender, good.id, qty, source, first.from_node_id);
    if (!supply?.from_force_id) {
      if (tradePrice && source !== "isolated_reserves") debitSale(sender, good.id, qty, source);
      else addAmount(sender[source]!, good.id, -qty);
    }
    batch.acquisition_cost = tradePrice ? payment.cost : (world.monetary
      ? (exchange(world, basis, sender.currency!, receiver.currency!) ?? 0) : basis);
    if (deferred) {
      (world.freight_reservations ??= {})[batch.batch_id] = {
        id: batch.batch_id, booked_month, batch, source_bucket: source, source_basis: basis, mandate_id: mandateId,
      };
      (this.#result.reservations ??= []).push({ batch_id: batch.batch_id, qty,
        departure_month: first.departure_month, arrival_month: route.arrival_month });
      this.#event(batch, first.link_id, "reservation");
    } else this.#departBookedBatch(batch);
    this.#futureCapacity.clear();
    return { ...payment, basis: deferred ? 0 : basis };
  }

  #departBookedBatch(batch: FreightReservation["batch"]): void {
    const world = this.#world;
    const first = batch.journey.legs[0]!;
    batch.owner_id = batch.consignee_id;
    this.#journal.push({ type: "flow", category: "shipment", good: batch.good_id, from_zone: batch.origin_zone,
      to_zone: null, qty: batch.qty, reference: batch.batch_id });
    this.#diagnostic(batch.origin_zone, batch.good_id).exported += batch.qty;
    const initial = structuredClone(batch);
    const firstLink = requireEntry(world.transport_links, first.link_id, "起运通道");
    this.#advanceJourney(firstLink, batch);
    if (this.#result.arrivals.some(row => row.batch_id === batch.batch_id)) initial.status = "arrived";
    this.#result.dispatches.push(initial);
  }

  #consumeCapacity(path: readonly TransportLink[], good: Commodity, batch: TransitBatch) {
    const { qty, batch_id } = batch;
    const load = qty * good.unit_transport_load;
    const facilities = this.#capacity.consume(path.map(link => link.id), load);
    for (const facility_id of facilities) {
      (this.#result.facility_loads ??= []).push({ facility_id, batch_id, load });
      this.#recordOperation(batch, "facility", facility_id, "transit");
    }
    for (const [index, link] of path.entries()) {
      addAmount(link.last_flow, good.id, qty);
      this.#result.route_flows?.push({ kind: "dispatch", link_id: link.id, good_id: good.id, qty, load });
      const leg = batch.journey ? batch.journey.next_leg - path.length + index : undefined;
      this.#recordOperation(batch, "corridor", link.id, "departure", link.id, leg);
      const voyage = leg === undefined ? undefined : batch.journey?.legs[leg]?.voyage_id;
      if (voyage) this.#recordOperation(batch, "voyage", voyage, "sailing", link.id, leg);
    }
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
    const evidence: TransportPurposeEvidence | undefined = this.#result.transport_operations && bid.request.purpose.startsWith("budget_military/")
      ? { purpose: "military", source: "accepted_order", reference: bid.request.purpose } : undefined;
    if (route.physical && route.links.length) {
      const price = candidate.payment?.[0] ?? { recipient: seller, category: paymentType,
        currency: seller.currency ?? marketUnitCurrency(world.market_zones[seller.market_zone_id]!), perUnit: originPrice };
      const reserve = bid.request.purpose.startsWith("budget_procurement/") && bid.request.purpose.endsWith("/reserve");
      const payment = this.#startNodeFreight(route.physical, seller, buyer, buyer, good, qty, offer.request.stock_bucket ?? "inventory",
        reserve ? "isolated_reserves" : bid.request.destination_bucket, price, price.perUnit, bid.budget, null, evidence);
      if (!payment) return false;
      this.filledOrders.push({ bid: bid.request, seller_id: seller.id, qty, paid: payment.cost, physical: true,
        seller_received: payment.sale, sale_basis: payment.basis });
      offer.remaining -= qty;
      bid.remaining -= qty;
      bid.budget = Math.max(0, bid.budget - payment.cost);
      return true;
    }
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
        const basis = withdrawInventoryCost(world, seller, good.id, actualQty, offer.request.stock_bucket, candidate.origin_node_id);
        debitSale(seller, good.id, actualQty, offer.request.stock_bucket);
        receiveInventory(world, buyer, good.id, actualQty, bid.request.destination_bucket, settled.paidInUnit, candidate.destination_node_id);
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
      const basis = withdrawInventoryCost(world, seller, good.id, qty, offer.request.stock_bucket, candidate.origin_node_id);
      debitSale(seller, good.id, qty, offer.request.stock_bucket);
      receiveInventory(world, buyer, good.id, qty, bid.request.destination_bucket, cost, candidate.destination_node_id);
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
      ...(evidence ? { purpose_evidence: evidence } : {}),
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
    }
    this.#consumeCapacity(path, good, batch);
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
    locations?: { readonly from: Id; readonly to: Id },
    booking?: { readonly earliest: number; readonly latest: number; readonly mandate_id: Id | null },
    purposeEvidence?: TransportPurposeEvidence, supply?: UnitSupplyAssignment,
  ): number {
    const world = this.#world;
    const good = requireEntry(world.commodities, goodId, "调拨商品");
    if (good.kind !== "flow" || good.unit_transport_load <= 0) throw new Error("调拨商品须可运输");
    if (locations || usesNodeFreight(world, goodId, sender.market_zone_id, receiver.market_zone_id)) {
      const fromNode = locations?.from ?? sender.node_id;
      const toNode = locations?.to ?? receiver.node_id;
      const horizon = booking ? booking.latest - economicTick(world) : world.freight_network!.max_months;
      const route = this.#physicalRoute(fromNode, toNode, horizon, sender, good.unit_transport_load, booking);
      if (!route?.physical?.legs.length) return 0;
      const available = Math.min(request, supply?.from_force_id ? supplyStock(sender, supply.from_force_id, fromNode, goodId) :
        inventoryAtNode(sender, fromNode, goodId, bucket),
        route.physical.load_capacity / good.unit_transport_load);
      const price = route.cost;
      const budget = settlementBudget(world, sender);
      const qty = price > 0 ? Math.min(available, budget / price) : available;
      if (qty <= QUANTITY_EPSILON) return 0;
      return this.#startNodeFreight(route.physical, sender, receiver, sender, good, qty, bucket, target,
        undefined, undefined, undefined, booking?.mandate_id, purposeEvidence, supply) ? qty : 0;
    }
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
        ...(this.#result.transport_operations && purposeEvidence ? { purpose_evidence: purposeEvidence } : {}),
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
      }
      this.#consumeCapacity(path, good, batch);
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

  redirectUnitSupply(payer: Actor, batchId: Id, destination: Id, latest: number): { from: Id; previous: Id } | undefined {
    const world = this.#world;
    const month = economicTick(world);
    const target = freightLocation(world, destination);
    if (!world.freight_network || !target || !Number.isSafeInteger(latest) || latest < month) return;
    const holder = orderedValues(world.transport_links).find(link => link.in_transit.some(batch => batch.batch_id === batchId));
    const batch = holder?.in_transit.find(item => item.batch_id === batchId);
    const force = batch?.supply?.to_force_id ? lookup(world.military_forces, batch.supply.to_force_id) : undefined;
    const journey = batch?.journey;
    if (!holder || !batch || !force || !journey?.awaiting_instruction || journey.current_holding_location.kind !== "node" ||
        journey.charges.length || batch.payer_id !== payer.id || force.owner_org_id !== batch.consignee_id ||
        force.province_id === null || world.nodes[destination]!.province_id !== force.province_id) return;
    const from = journey.current_holding_location.id;
    const previous = journey.destination_node_id;
    const completed = journey.legs.slice(0, journey.next_leg);
    const load = world.commodities[batch.good_id]!.unit_transport_load;
    const route = from === destination ? undefined :
      this.#physicalRoute(from, destination, latest - month, payer, load, { earliest: month })?.physical;
    if (from !== destination && (!route || route.load_capacity + QUANTITY_EPSILON < batch.qty * load)) return;
    const newLegs = route?.legs ?? [];
    const voyages = newLegs.flatMap(leg => leg.voyage_id ? [leg.voyage_id] : []);
    const shadow = copyWorld(world);
    const probe = new SeasonLogistics(shadow, [...this.#journal], this.#policy);
    if (!probe.#holdFreightPayments(structuredClone(batch), newLegs) ||
        (voyages.length > 0 && !commitVoyages(shadow, voyages, []))) return;
    if (!this.#holdFreightPayments(batch, newLegs) || (voyages.length > 0 && !commitVoyages(world, voyages, this.#journal))) {
      throw new Error("改址试算与正式锁定结果不一致");
    }
    for (const charge of journey.charges) charge.leg_index += completed.length;
    journey.legs = [...completed, ...newLegs];
    journey.destination_node_id = destination;
    delete journey.awaiting_instruction;
    batch.eta_tick = route?.arrival_month ?? month;
    batch.target_zone = target.market_zone_id;
    batch.status = "in_transit";
    this.#event(batch, holder.id, "redirected");
    this.#futureCapacity.clear();
    holder.in_transit = holder.in_transit.filter(item => item !== batch);
    this.#advanceJourney(holder, batch);
    return { from, previous };
  }

  #candidate(
    offer: AvailableOffer, bid: AvailableBid, route: Route, used: Map<string, number>,
    quoteOnly = false, passages?: ReadonlyMap<Id, Mandate>,
  ): Candidate | undefined {
    const world = this.#world;
    if (this.#result.candidates_examined !== undefined) this.#result.candidates_examined++;
    const good = requireEntry(world.commodities, offer.request.good_id, "商品");
    const fromNode = route.physical ? (offer.request.origin_node_id ?? offer.seller.node_id) : undefined;
    const toNode = route.physical ? (bid.request.destination_node_id ?? bid.buyer.node_id) : undefined;
    const origin = requireEntry(world.market_zones, fromNode ? world.nodes[fromNode]!.market_zone_id : offer.seller.market_zone_id, "起运市场区");
    const target = requireEntry(world.market_zones, toNode ? world.nodes[toNode]!.market_zone_id : bid.buyer.market_zone_id, "目标市场区");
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
    const agreement = !local && world.trade_agreements?.length ? activeTradeAgreements(world).find(row => row.clearing?.buyer === bid.buyer.id &&
      row.clearing.seller === offer.seller.id && row.clearing.goods.includes(good.id) && route.links.some(id => row.corridors.includes(id))) : undefined;
    const agreementInvoice = agreement?.clearing;
    const invoiceCurrency = local ? originCurr : agreementInvoice?.currency ?? invoice?.currency ?? originCurr;
    const asking = connected ? offer.request.quote ?? Math.max(localPrice, offer.request.minimum_price ?? 0) : localPrice;
    const quote = local ? asking : (!agreementInvoice ? invoice?.unit_price : undefined) ?? exchange(world, asking, originCurr, invoiceCurrency);
    const originPrice = world.monetary && quote !== undefined
      ? exchange(world, quote, invoiceCurrency, targetCurr) : world.monetary ? undefined : asking;
    const block = JSON.stringify([origin.id, good.id]);
    if (originPrice === undefined || quote === undefined) {
      this.#blocked.set(block, "missing_quote");
      return undefined;
    }
    const pathLinks = route.physical ? route.physical.legs.map(leg => freightLinkForLeg(world, leg, good.unit_transport_load)) :
      route.links.map(id => world.transport_links[id]!);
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
    const maxLoad = route.physical
      ? Math.min(remainingHandlingLoad(world, route.physical.legs, (id, month) => this.#capacityAt(month).handlingRemaining(id)),
        ...route.physical.legs.map(leg => this.#capacityAt(leg.departure_month).remaining.get(leg.link_id) ?? 0))
      : Math.min(...route.links.map(id => this.#remaining.get(id)!));
    const buyerBudgetCap = local && origin.decree
      ? marketSpendableBudget(world, bid.buyer, origin.id)
      : settlementBudget(world, bid.buyer);
    let qty = Math.min(
      offer.remaining, offerLimit(offer.seller, good.id, offer.request.stock_bucket), bid.remaining,
      fromNode ? inventoryAtNode(offer.seller, fromNode, good.id, offer.request.stock_bucket) : Infinity,
      Math.min(bid.budget, buyerBudgetCap) / price, maxLoad / good.unit_transport_load,
      Math.max(0, convergenceLimit - (used.get(corridor) ?? 0)),
    );
    let payment: Payment[] | undefined;
    if (world.monetary && !(local && origin.decree)) {
      payment = [{ recipient: offer.seller, category: bid.request.purpose.startsWith("procurement/") ? "procurement" : "market_trade",
        currency: invoiceCurrency, perUnit: quote, ...(agreement ? { agreement_id: agreement.agreement_id } : {}) },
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
      ...(fromNode && toNode ? { origin_node_id: fromNode, destination_node_id: toNode } : {}),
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
          const from = offer.request.origin_node_id ?? offer.seller.node_id;
          const destination = buyer.request.destination_node_id ?? buyer.buyer.node_id;
          const fromZone = world.nodes[from]?.market_zone_id ?? origin;
          const toZone = world.nodes[destination]?.market_zone_id ?? buyer.buyer.market_zone_id;
          if (offer.request.origin_node_id || buyer.request.destination_node_id || usesNodeFreight(world, goodObj.id, fromZone, toZone)) {
            const deadline = buyer.request.restock_within_ticks ?? world.freight_network!.max_months;
            const cutoff = buyer.request.restock_within_ticks !== undefined;
            const physical = this.#physicalRoute(from, destination, deadline, buyer.buyer, goodObj.unit_transport_load, undefined, cutoff) ??
              (deadline > 0 ? this.#physicalRoute(from, destination, deadline, buyer.buyer, goodObj.unit_transport_load,
                { earliest: economicTick(world) + 1 }, cutoff) : undefined);
            if (physical) consider(this.#candidate(offer, buyer, physical, used, monthly, passages));
            continue;
          }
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
