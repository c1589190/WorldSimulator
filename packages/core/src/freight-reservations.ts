import type { TransitBatch } from "./domain.js";
import { transferCashInCurrency, transferMoney } from "./finance.js";
import { receiveInventory } from "./inventory-accounts.js";
import { putSupply } from "./military-supply.js";
import type { Journal } from "./ledger.js";
import { freightLocation, type FreightReservation } from "./node-freight.js";
import type { WorldState } from "./snapshot.js";
import { finiteQuantity, lookup, orderedKeys, QUANTITY_EPSILON, requireEntry } from "./state.js";

export function settleFreightCharges(world: WorldState, batch: TransitBatch, journal: Journal, legIndex?: number): void {
  const journey = batch.journey!;
  journey.charges = journey.charges.filter(charge => {
    if (legIndex !== undefined && charge.leg_index !== legIndex) return true;
    const escrow = requireEntry(world.actors, charge.escrow_id, "货运托管账户");
    const recipient = requireEntry(world.actors, legIndex === undefined ? batch.payer_id : charge.recipient_id, "货运款收款方");
    const category = legIndex === undefined ? "transfer" : charge.category;
    const due = escrow.cash;
    if (world.monetary) transferCashInCurrency(world, escrow, recipient, escrow.currency!, due, category, journal, batch.batch_id);
    else transferMoney(world, escrow, recipient, due, category, journal, batch.batch_id);
    if (escrow.cash > QUANTITY_EPSILON) throw new Error(`货运托管尚有未解付余额 ${escrow.id}`);
    if (legIndex !== undefined) {
      if (charge.category === "tariff") recipient.tick_claim_income += due;
      else recipient.tick_operating_income += due;
    }
    delete world.actors[escrow.id];
    return false;
  });
}

export function releaseFreightReservation(world: WorldState, reservation: FreightReservation, journal: Journal): void {
  const { batch, source_bucket, source_basis } = reservation;
  const sender = requireEntry(world.actors, batch.shipper_id, "预约发货账户");
  settleFreightCharges(world, batch, journal);
  if (batch.supply?.from_force_id) putSupply(sender, batch.supply.from_force_id, batch.journey.origin_node_id,
    batch.good_id, batch.qty, source_basis);
  else receiveInventory(world, sender, batch.good_id, batch.qty, source_bucket, source_basis, batch.journey.origin_node_id);
  delete world.freight_reservations![reservation.id];
  if (!orderedKeys(world.freight_reservations!).length) delete world.freight_reservations;
}

export function validateFreightReservations(world: WorldState): void {
  if (!world.freight_reservations) return;
  const escrowIds = new Set<string>();
  const dispatched = new Set(Object.values(world.transport_links).flatMap(link => link.in_transit.map(batch => batch.batch_id)));
  for (const id of orderedKeys(world.freight_reservations)) {
    const reservation = world.freight_reservations[id]!;
    const { batch } = reservation;
    const { journey } = batch;
    if (!world.freight_network || id !== reservation.id || batch.batch_id !== id || dispatched.has(id) ||
      batch.owner_id !== batch.shipper_id || !journey.legs.length || journey.next_leg !== 0 ||
      journey.current_holding_location.kind !== "node" || journey.current_holding_location.id !== journey.origin_node_id ||
      !freightLocation(world, journey.origin_node_id) || !freightLocation(world, journey.destination_node_id) ||
      journey.legs[0]!.from_node_id !== journey.origin_node_id ||
      journey.legs.at(-1)!.to_node_id !== journey.destination_node_id ||
      !Number.isSafeInteger(reservation.booked_month) || reservation.booked_month < 0 ||
      (journey.legs[0]!.departure_month <= reservation.booked_month && journey.legs[0]!.departure_day === undefined) ||
      !["inventory", "isolated_reserves", "trading_inventory"].includes(reservation.source_bucket) || batch.qty <= QUANTITY_EPSILON) {
      throw new Error(`无效的待发货运预约 ${id}`);
    }
    finiteQuantity(batch.qty, id + "/qty");
    finiteQuantity(reservation.source_basis, id + "/source_basis");
    requireEntry(world.commodities, batch.good_id, "预约货物");
    requireEntry(world.actors, batch.payer_id, "预约付款账户");
    requireEntry(world.actors, batch.shipper_id, "预约发货账户");
    requireEntry(world.actors, batch.consignee_id, "预约收货账户");
    for (const [index, leg] of journey.legs.entries()) {
      const prior = journey.legs[index - 1];
      if (!Number.isSafeInteger(leg.departure_month) || !Number.isSafeInteger(leg.arrival_month) ||
        leg.arrival_month < leg.departure_month ||
        (leg.departure_day !== undefined && (!Number.isSafeInteger(leg.departure_day) || !Number.isSafeInteger(leg.arrival_day) ||
          leg.arrival_day! < leg.departure_day)) ||
        (prior && (prior.to_node_id !== leg.from_node_id || prior.arrival_month > leg.departure_month ||
          (prior.arrival_day !== undefined && leg.departure_day !== undefined && prior.arrival_day > leg.departure_day)))) {
        throw new Error(`预约各运输段的节点或时间不连续 ${id}`);
      }
    }
    for (const charge of journey.charges) {
      const account = lookup(world.actors, charge.escrow_id);
      if (account?.actor_type !== "organization" || account.org_kind !== "freight_escrow" ||
        escrowIds.has(charge.escrow_id) || !journey.legs[charge.leg_index] || !lookup(world.actors, charge.recipient_id)) {
        throw new Error(`预约托管付款腿无效 ${id}/${charge.escrow_id}`);
      }
      escrowIds.add(charge.escrow_id);
    }
  }
}
