import type { Id, TransitBatch } from "./domain.js";
import { facilityCapacity } from "./infrastructure.js";
import type { FreightLeg } from "./node-freight.js";
import type { CanonicalWorldSnapshot } from "./snapshot.js";
import { firstFreightDay, freightDayMonth, voyageBerthWindows } from "./waterborne.js";

export interface TransportPurposeEvidence {
  readonly purpose: "civilian" | "military";
  readonly source: "accepted_order" | "authorized_transfer" | "supply_order";
  readonly reference: Id;
}

export interface TransportOperation {
  readonly batch_id: Id;
  readonly link_id?: Id;
  readonly leg?: number;
  readonly resource: "corridor" | "facility" | "voyage" | "berth";
  readonly resource_id: Id;
  readonly operation: "departure" | "arrival" | "load" | "unload" | "transit" | "sailing" | "berthing";
  readonly month: number;
  readonly day?: number;
  readonly unit: "transport_load" | "berth";
  readonly amount: number;
  readonly effective: number | null;
  readonly purpose_evidence?: TransportPurposeEvidence;
}

export interface TransportWindow {
  readonly resource: TransportOperation["resource"];
  readonly resource_id: Id;
  readonly month: number;
  readonly day?: number;
  readonly unit: TransportOperation["unit"];
  readonly effective: number | null;
  readonly used: number;
  readonly reserved: number;
  readonly remaining: number | null;
  readonly excess: number;
}

type World = CanonicalWorldSnapshot;
type Batch = World["transport_links"][Id]["in_transit"][number] | TransitBatch;

function effective(world: World, resource: TransportOperation["resource"], id: Id, month: number): number | null {
  if (resource === "facility") {
    const facility = world.overlay?.infrastructure?.facilities?.[id];
    return facility ? facilityCapacity(facility, month) : null;
  }
  if (resource === "berth") return world.waterborne?.berths[id] ?? null;
  if (resource === "corridor") return world.transport_links[id]?.phys_capacity ?? null;
  const voyage = world.waterborne?.voyages[id];
  const vessel = voyage && world.waterborne?.vessels[voyage.vessel_id];
  const capacity = vessel && world.funds[vessel.fund_id]?.capacity;
  return voyage && capacity !== undefined ? Math.min(capacity, world.transport_links[voyage.link_id]?.phys_capacity ?? capacity) : null;
}

export function transportOperation(world: World, batch: Batch, resource: TransportOperation["resource"], resource_id: Id,
  operation: TransportOperation["operation"], month: number, link_id?: Id, leg?: number, day?: number): TransportOperation {
  return { batch_id: batch.batch_id, resource, resource_id, operation, month,
    unit: resource === "berth" ? "berth" : "transport_load",
    amount: resource === "berth" ? 1 : batch.qty * world.commodities[batch.good_id]!.unit_transport_load,
    effective: effective(world, resource, resource_id, month),
    ...(link_id === undefined ? {} : { link_id }), ...(leg === undefined ? {} : { leg }),
    ...(day === undefined ? {} : { day }), ...(batch.purpose_evidence ? { purpose_evidence: batch.purpose_evidence } : {}) };
}

/** Read actual contract quantities, including arrivals that still owe an unload. */
export function transportCommitments(world: World, asOfMonth: number): TransportOperation[] {
  return collectCommitments(world, asOfMonth, false).reserved;
}

export function activeTransportCommitments(world: World, closedMonth: number) {
  const { reserved, pending } = collectCommitments(world, closedMonth, true);
  const berths = berthRecords(world, closedMonth, true);
  return { reserved: [...reserved, ...berths.committed], pending: [...pending, ...berths.pending] };
}

function collectCommitments(world: World, asOfMonth: number, atClose: boolean) {
  const claims = new Map<string, TransportOperation>();
  const waiting = new Map<string, TransportOperation>();
  function add(batch: Batch, resource: TransportOperation["resource"], id: Id, operation: TransportOperation["operation"],
    leg: Readonly<FreightLeg>, index: number, month: number, suspended = false) {
    const window = atClose ? month : Math.max(month, asOfMonth);
    const claim = transportOperation(world, batch, resource, id, operation, window, leg.link_id, index);
    const target = atClose && (month <= asOfMonth || suspended) ? waiting : claims;
    const key = operation === "transit" ? [claim.batch_id, id, window, operation] : [claim.batch_id, index, resource, id, operation, window];
    if (operation !== "transit" || !target.has(JSON.stringify(key))) target.set(JSON.stringify(key), claim);
  }
  function record(batch: Batch) {
    const journey = batch.journey;
    if (!journey) return;
    const current = journey.current_holding_location.kind === "link" ? journey.legs[journey.next_leg - 1] : undefined;
    if (current) {
      const unload = world.transport_links[current.link_id]?.unload_facility_id;
      if (unload) add(batch, "facility", unload, "unload", current, journey.next_leg - 1, current.arrival_month);
    }
    if (journey.awaiting_instruction && !atClose) return;
    for (const [index, leg] of journey.legs.entries()) {
      if (index < journey.next_leg) continue;
      const link = world.transport_links[leg.link_id];
      if (!link) continue;
      const voyage = leg.voyage_id ? world.waterborne?.voyages[leg.voyage_id] : undefined;
      const suspended = atClose && (journey.awaiting_instruction || Boolean(leg.voyage_id && voyage?.stage !== "committed"));
      add(batch, "corridor", link.id, "departure", leg, index, leg.departure_month, suspended);
      if (link.load_facility_id) add(batch, "facility", link.load_facility_id, "load", leg, index, leg.departure_month, suspended);
      if (link.unload_facility_id) add(batch, "facility", link.unload_facility_id, "unload", leg, index, leg.arrival_month, suspended);
      if (leg.voyage_id) add(batch, "voyage", leg.voyage_id, "sailing", leg, index, leg.departure_month, suspended);
      for (const facility of Object.values(world.overlay?.infrastructure?.facilities ?? {})) {
        if (facility.id !== link.load_facility_id && facility.id !== link.unload_facility_id && facility.link_ids.includes(link.id) &&
            facilityCapacity(facility, leg.departure_month) !== null) {
          // Adjacent legs using one transit pool in a window share a single traversal debit in the freight engine.
          if (atClose) add(batch, "facility", facility.id, "transit", leg, index, leg.departure_month, suspended);
          else {
            const key = JSON.stringify([batch.batch_id, facility.id, leg.departure_month, "transit"]);
            if (!claims.has(key)) claims.set(key, transportOperation(world, batch, "facility", facility.id, "transit",
              leg.departure_month, link.id, index));
          }
        }
      }
    }
  }
  for (const link of Object.values(world.transport_links)) for (const batch of link.in_transit) record(batch);
  for (const reservation of Object.values(world.freight_reservations ?? {})) record(reservation.batch);
  return { reserved: [...claims.values()], pending: [...waiting.values()] };
}

export function berthRecords(world: World, month: number, atClose = false) {
  const used: TransportOperation[] = [];
  const committed: TransportOperation[] = [];
  const pending: TransportOperation[] = [];
  const water = world.waterborne;
  if (!water) return { used, committed, pending };
  const startOfMonth = firstFreightDay(water.epoch_day, month);
  const endOfMonth = firstFreightDay(water.epoch_day, month + 1);
  for (const voyage of Object.values(water.voyages)) {
    if (voyage.stage === "candidate" || voyage.stage === "cancelled") continue;
    const windows = voyageBerthWindows(world, voyage);
    for (const [index, window] of windows.entries()) {
      const happened = index === 0 ? voyage.actual_departure_day !== undefined : voyage.actual_arrival_day !== undefined;
      const first = atClose && !happened ? window.start : Math.max(window.start, startOfMonth);
      for (let day = first; day < window.end; day++) {
        if (!atClose && !happened && day < endOfMonth) continue;
        const row: TransportOperation = { batch_id: voyage.id, resource: "berth", resource_id: window.port,
          link_id: voyage.link_id, operation: "berthing", month: freightDayMonth(water.epoch_day, day), day,
          unit: "berth", amount: 1, effective: water.berths[window.port] ?? null };
        if (!happened && day < endOfMonth) pending.push(row);
        else if (happened && day < endOfMonth) used.push(row);
        else committed.push(row);
      }
    }
  }
  return { used, committed, pending };
}

export function transportWindows(actual: readonly TransportOperation[], outstanding: readonly TransportOperation[]): TransportWindow[] {
  const windows = new Map<string, Omit<TransportWindow, "remaining" | "excess">>();
  for (const [rows, kind] of [[actual, "used"], [outstanding, "reserved"]] as const) {
    for (const op of rows) {
      if (op.operation === "arrival") continue;
      const key = JSON.stringify([op.resource, op.resource_id, op.unit, op.month, op.day === undefined || op.resource !== "berth" ? null : op.day]);
      const day = op.resource === "berth" ? op.day : undefined;
      const previous = windows.get(key) ?? { resource: op.resource, resource_id: op.resource_id, month: op.month, unit: op.unit,
        ...(day === undefined ? {} : { day }), effective: op.effective, used: 0, reserved: 0 };
      windows.set(key, { ...previous, effective: op.effective, [kind]: previous[kind] + op.amount });
    }
  }
  return [...windows.values()].map(row => ({ ...row,
    remaining: row.effective === null ? null : Math.max(0, row.effective - row.used - row.reserved),
    excess: row.effective === null ? 0 : Math.max(0, row.used - row.effective) }));
}
