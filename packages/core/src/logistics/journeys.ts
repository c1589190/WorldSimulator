import { type WorldState, compareIds } from "../snapshot.js";
import { type Journal } from "../ledger.js";
import { type LogisticsResult, type LogisticsDiagnostic } from "./contracts.js";
import { FreightCapacity, closedTransportFacility } from "../infrastructure.js";
import { type Id, type Actor, type TransitBatch, type TransportLink, type Commodity } from "../domain.js";
import { firstFreightDay, voyageTimes, canArriveVoyage, arriveVoyage, canStartVoyage, type VoyageEvent, cancelVoyage, departVoyage, type Voyage, voyageReservations } from "../waterborne.js";
import { economicTick, lookup, orderedValues, requireEntry, addAmount, QUANTITY_EPSILON, orderedKeys } from "../state.js";
import { handlingWindows, type FreightLeg, freightLocation, remainingHandlingLoad, type FreightReservation } from "../node-freight.js";
import { winningPassage, hasFreightPassage } from "./routes.js";
import { receiveInventory } from "../inventory-accounts.js";
import { settleFreightCharges, releaseFreightReservation } from "../freight-reservations.js";
import { type TransportOperation, transportOperation } from "../transport-records.js";
import { isEffective } from "../authority.js";

interface JourneyContext {
  readonly world: WorldState;
  readonly journal: Journal;
  readonly result: LogisticsResult;
  readonly capacity: FreightCapacity;
  readonly remaining: Map<Id, number>;
  readonly futureCapacity: Map<number, FreightCapacity>;
  readonly deferredSaleReceipts: { seller_id: Id; good_id: Id; seller_received: number }[];
  diagnostic(zone: Id, good: Id): LogisticsDiagnostic;
  receiveSupply(actor: Actor, force: Id, node: Id, good: Id, qty: number, basis: number, reference: Id): void;
}

class FreightJourneys {
  #day?: number;
  #lateWarehouseReceipts: TransitBatch[] | undefined;
  get day() { return this.#day; }
  constructor(private readonly context: JourneyContext) {
    const { world } = context;
    if (world.waterborne) this.#day = firstFreightDay(world.waterborne.epoch_day, economicTick(world));
  }
  bookCapacity(capacity: FreightCapacity, batch: TransitBatch, month: number): void {
    const journey = batch.journey;
    if (!journey) return;
    const future = journey.awaiting_instruction ? [] : journey.legs.slice(journey.next_leg);
    const load = batch.qty * this.context.world.commodities[batch.good_id]!.unit_transport_load;
    const holdHandling = (id: Id) => capacity.consumeHandling(id, Math.min(load, capacity.handlingRemaining(id)));
    capacity.consume(future.filter(leg => leg.departure_month === month).map(leg => leg.link_id), load);
    for (const leg of future) for (const window of handlingWindows(this.context.world, leg)) {
      if (window.month === month) holdHandling(window.facility_id);
    }
    if (journey.current_holding_location.kind === "link" && journey.next_leg > 0) {
      const current = journey.legs[journey.next_leg - 1]!;
      const unload = lookup(this.context.world.transport_links, current.link_id)?.unload_facility_id;
      if (unload && current.arrival_month === month) holdHandling(unload);
    }
  }

  inTransitCapacity(month: number, actual?: FreightCapacity): FreightCapacity {
    const capacity = new FreightCapacity(this.context.world, month);
    if (actual) capacity.copyRemainingFrom(actual);
    for (const link of orderedValues(this.context.world.transport_links)) {
      for (const batch of link.in_transit) this.bookCapacity(capacity, batch, month);
    }
    return capacity;
  }

  arrive(): void {
    if (this.#day !== undefined) this.#prepareVoyageDay(this.#day);
    this.#advanceArrivals();
    this.#dispatchReservations();
    if (this.#day !== undefined) this.#releaseMissedConnections(this.#day);
  }

  #advanceArrivals(datedOnly = false): void {
    const world = this.context.world;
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
          this.context.result.arrivals.push({ ...batch, status: "arrived" });
          this.recordArrival(link, batch);
          this.context.diagnostic(consignee.market_zone_id, batch.good_id).arrived += batch.qty;
          this.context.journal.push({
            type: "flow", category: "receipt", good: batch.good_id, from_zone: null,
            to_zone: consignee.market_zone_id, qty: batch.qty, reference: batch.batch_id,
          });
        }
      }
      link.in_transit = pending;
    }
    for (const { link, batch } of journeys.sort((a, b) => compareIds(a.batch.batch_id, b.batch.batch_id))) {
      this.advanceJourney(link, batch);
    }
  }

  finishWaterborneMonth(): void {
    const fleet = this.context.world.waterborne;
    if (!fleet || this.#day === undefined) return;
    this.#lateWarehouseReceipts = [];
    const end = firstFreightDay(fleet.epoch_day, economicTick(this.context.world) + 1);
    for (let day = this.#day + 1; day < end; day++) {
      this.#day = day;
      this.#prepareVoyageDay(day);
      this.#advanceArrivals(true);
      this.#dispatchReservations();
      this.#releaseMissedConnections(day);
    }
  }

  #releaseMissedConnections(day: number): void {
    for (const link of orderedValues(this.context.world.transport_links)) for (const batch of link.in_transit) {
      const journey = batch.journey;
      const next = journey?.legs[journey.next_leg];
      if (journey?.current_holding_location.kind !== "link" || journey.awaiting_instruction || next?.departure_day === undefined ||
        next.departure_day > day) continue;
      journey.awaiting_instruction = true;
      batch.status = "stranded";
      settleFreightCharges(this.context.world, batch, this.context.journal);
      this.event(batch, link.id, "stranded", "missed_departure");
    }
  }

  releaseLateWarehouseReceipts(): void {
    const receipts = this.#lateWarehouseReceipts;
    this.#lateWarehouseReceipts = undefined;
    for (const batch of receipts ?? []) this.#deliverNodeFreight(batch);
  }

  #prepareVoyageDay(day: number): void {
    const world = this.context.world;
    const voyages = orderedValues(world.waterborne!.voyages);
    for (const voyage of voyages) {
      if (voyage.stage !== "sailing" || voyageTimes(world, voyage).arrival > day) continue;
      const link = world.transport_links[voyage.link_id]!;
      if (hasFreightPassage(world, link) && canArriveVoyage(world, voyage, day)) {
        (this.context.result.voyage_events ??= []).push(arriveVoyage(world, voyage, day));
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
    remaining.copyRemainingFrom(this.context.capacity);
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
        event = cancelVoyage(world, voyage, day, this.context.journal, possible ? "underloaded" : "resources");
      } else {
        remaining.consume([link.id], load);
        remaining.consumeHandling(link.load_facility_id!, load);
        for (const batch of overflow) {
          const reservation = lookup(world.freight_reservations ?? {}, batch.batch_id);
          if (reservation) {
            releaseFreightReservation(world, reservation, this.context.journal);
            this.event(batch, link.id, "reservation_cancelled", "capacity_unavailable");
          } else {
            batch.status = "stranded";
            batch.journey!.awaiting_instruction = true;
            settleFreightCharges(world, batch, this.context.journal);
            this.event(batch, link.id, "stranded", "capacity_unavailable");
          }
        }
        event = departVoyage(world, voyage, day, load, this.context.journal);
      }
      (this.context.result.voyage_events ??= []).push(event);
    }
  }

  #readyVoyageLoad(voyage: Voyage, capacity: number): { load: number; overflow: TransitBatch[] } {
    const world = this.context.world;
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

  recordArrival(link: TransportLink, batch: TransitBatch) {
    this.context.result.route_flows?.push({ kind: "arrival", link_id: link.id, good_id: batch.good_id, qty: batch.qty });
    this.recordOperation(batch, "corridor", link.id, "arrival", link.id,
      batch.journey ? batch.journey.next_leg - 1 : undefined);
  }

  recordOperation(batch: TransitBatch, resource: TransportOperation["resource"], resourceId: Id,
    operation: TransportOperation["operation"], linkId?: Id, leg?: number) {
    this.context.result.transport_operations?.push(transportOperation(this.context.world, batch, resource, resourceId, operation,
      economicTick(this.context.world), linkId, leg, this.#day));
  }

  event(batch: TransitBatch, linkId: Id, kind: NonNullable<LogisticsResult["journey_events"]>[number]["kind"],
    reason?: NonNullable<LogisticsResult["journey_events"]>[number]["reason"]) {
    (this.context.result.journey_events ??= []).push({
      batch_id: batch.batch_id, month: economicTick(this.context.world), link_id: linkId, kind, ...(reason ? { reason } : {}),
      ...(this.#day === undefined ? {} : { day: this.#day }),
    });
  }

  #handleNodeFreight(batch: TransitBatch, link: TransportLink, action: "load" | "unload"): boolean {
    const facility_id = action === "load" ? link.load_facility_id : link.unload_facility_id;
    if (!facility_id) return true;
    const load = batch.qty * this.context.world.commodities[batch.good_id]!.unit_transport_load;
    if (!this.context.capacity.consumeHandling(facility_id, load)) return false;
    (this.context.result.facility_loads ??= []).push({
      facility_id, batch_id: batch.batch_id, load, operation_id: `${batch.batch_id}/${link.id}/${action}`,
    });
    const leg = batch.journey?.next_leg;
    this.recordOperation(batch, "facility", facility_id, action, link.id,
      leg === undefined ? undefined : action === "load" ? leg : leg - 1);
    return true;
  }

  #putDownJourney(link: TransportLink, batch: TransitBatch, kind: "waiting" | "stranded") {
    if (kind === "stranded") {
      batch.status = "stranded";
      batch.journey!.awaiting_instruction = true;
      settleFreightCharges(this.context.world, batch, this.context.journal);
    }
    this.event(batch, link.id, kind);
    link.in_transit.push(batch);
  }

  #unloadJourney(storage: TransportLink, batch: TransitBatch, arrived: FreightLeg): boolean {
    const world = this.context.world;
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
    if (!hasFreightPassage(this.context.world, storage) || closedTransportFacility(this.context.world, storage.id) ||
      !this.#handleNodeFreight(batch, storage, "unload")) return false;
    batch.status = batch.journey!.awaiting_instruction ? "stranded" : "in_transit";
    batch.journey!.current_holding_location = { kind: "node", id: arrived.to_node_id };
    this.recordArrival(storage, batch);
    this.event(batch, storage.id, "handoff");
    return true;
  }

  advanceJourney(storage: TransportLink, batch: TransitBatch) {
    const world = this.context.world;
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
        !hasFreightPassage(world, link) || (this.context.remaining.get(next.link_id) ?? 0) + QUANTITY_EPSILON < batch.qty * good.unit_transport_load ||
        !this.#handleNodeFreight(batch, link, "load")) {
        this.consumeCapacity(used, good, batch);
        this.#putDownJourney(holding, batch, "stranded");
        return;
      }
      settleFreightCharges(world, batch, this.context.journal, journey.next_leg);
      journey.next_leg++;
      holding = link;
      batch.carrier_id = link.carrier_org_id;
      used.push(link);
      this.event(batch, link.id, "departure");
      if (next.arrival_month > month || (next.arrival_day !== undefined && next.arrival_day > this.#day!) || !this.#handleNodeFreight(batch, link, "unload")) {
        journey.current_holding_location = { kind: "link", id: link.id };
        this.consumeCapacity(used, good, batch);
        holding.in_transit.push(batch);
        return;
      }
      journey.current_holding_location = { kind: "node", id: next.to_node_id };
      this.recordArrival(link, batch);
      this.event(batch, link.id, "handoff");
      next = journey.legs[journey.next_leg];
    }
    this.consumeCapacity(used, good, batch);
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
    const world = this.context.world;
    const consignee = requireEntry(world.actors, batch.consignee_id, "在途收货人");
    const destination = freightLocation(world, batch.journey!.destination_node_id)!;
    if (batch.supply?.to_force_id) this.context.receiveSupply(consignee, batch.supply.to_force_id, destination.id,
      batch.good_id, batch.qty, batch.acquisition_cost ?? 0, batch.batch_id);
    else receiveInventory(world, consignee, batch.good_id, batch.qty, batch.destination_bucket ?? "inventory",
      batch.acquisition_cost, destination.id);
    this.context.result.arrivals.push({ ...structuredClone(batch), status: "arrived" });
    this.context.diagnostic(destination.market_zone_id, batch.good_id).arrived += batch.qty;
    this.context.journal.push({ type: "flow", category: "receipt", good: batch.good_id, from_zone: null,
      to_zone: destination.market_zone_id, qty: batch.qty, reference: batch.batch_id });
  }

  #dispatchReservations(dispatch = true): void {
    const world = this.context.world;
    const now = economicTick(world);
    const calendars = new Map<number, FreightCapacity>();
    const capacityAt = (month: number) => {
      if (month === now) return this.context.capacity;
      const known = calendars.get(month);
      if (known) return known;
      const capacity = this.inTransitCapacity(month);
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
        releaseFreightReservation(world, reservation, this.context.journal);
        this.event(batch, first.link_id, "reservation_cancelled", !valid ? "invalidated" :
          missed ? "missed_departure" : "capacity_unavailable");
        continue;
      }
      const futureMonths = new Set(journey.legs.flatMap(leg => [leg.departure_month, leg.arrival_month]).filter(month => month > now));
      for (const month of futureMonths) this.bookCapacity(capacityAt(month), batch, month);
      if (!dispatch || first.departure_month !== now || (first.departure_day !== undefined && first.departure_day !== this.#day)) continue;
      const sale = journey.charges.find(charge => charge.category === "market_trade" || charge.category === "procurement");
      const escrow = sale ? requireEntry(world.actors, sale.escrow_id, "待交割货款") : undefined;
      delete world.freight_reservations![reservation.id];
      const settled = escrow?.cash ?? 0;
      this.departBookedBatch(batch);
      if (sale && settled > 0 && journey.next_leg > 0) {
        this.context.deferredSaleReceipts.push({ seller_id: sale.recipient_id, good_id: batch.good_id, seller_received: settled });
      }
    }
    if (world.freight_reservations && !orderedKeys(world.freight_reservations).length) delete world.freight_reservations;
    this.context.futureCapacity.clear();
  }

  departBookedBatch(batch: FreightReservation["batch"]): void {
    const world = this.context.world;
    const first = batch.journey.legs[0]!;
    batch.owner_id = batch.consignee_id;
    this.context.journal.push({ type: "flow", category: "shipment", good: batch.good_id, from_zone: batch.origin_zone,
      to_zone: null, qty: batch.qty, reference: batch.batch_id });
    this.context.diagnostic(batch.origin_zone, batch.good_id).exported += batch.qty;
    const initial = structuredClone(batch);
    const firstLink = requireEntry(world.transport_links, first.link_id, "起运通道");
    this.advanceJourney(firstLink, batch);
    if (this.context.result.arrivals.some(row => row.batch_id === batch.batch_id)) initial.status = "arrived";
    this.context.result.dispatches.push(initial);
  }

  consumeCapacity(path: readonly TransportLink[], good: Commodity, batch: TransitBatch) {
    const { qty, batch_id } = batch;
    const load = qty * good.unit_transport_load;
    const facilities = this.context.capacity.consume(path.map(link => link.id), load);
    for (const facility_id of facilities) {
      (this.context.result.facility_loads ??= []).push({ facility_id, batch_id, load });
      this.recordOperation(batch, "facility", facility_id, "transit");
    }
    for (const [index, link] of path.entries()) {
      addAmount(link.last_flow, good.id, qty);
      this.context.result.route_flows?.push({ kind: "dispatch", link_id: link.id, good_id: good.id, qty, load });
      const leg = batch.journey ? batch.journey.next_leg - path.length + index : undefined;
      this.recordOperation(batch, "corridor", link.id, "departure", link.id, leg);
      const voyage = leg === undefined ? undefined : batch.journey?.legs[leg]?.voyage_id;
      if (voyage) this.recordOperation(batch, "voyage", voyage, "sailing", link.id, leg);
    }
  }

}

export { FreightJourneys };
