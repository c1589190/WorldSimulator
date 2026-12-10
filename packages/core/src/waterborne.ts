import type { Id, TransportLink } from "./domain.js";
import { transferCashInCurrency, transferMoney } from "./finance.js";
import { facilityCapacity } from "./infrastructure.js";
import { inventoryAtNode, receiveInventory, withdrawInventoryCost } from "./inventory-accounts.js";
import type { Journal, MoneyCategory } from "./ledger.js";
import { exchange } from "./monetary.js";
import type { FreightLeg } from "./node-freight.js";
import { payableQuantity, settlePayments, type Payment } from "./settlement.js";
import { compareIds, type CanonicalWorldSnapshot, type WorldState } from "./snapshot.js";
import { addAmount, amount, copyWorld, economicTick, finiteQuantity, lookup, orderedValues, QUANTITY_EPSILON, requireEntry } from "./state.js";

type Waters = "river" | "coastal" | "ocean";

export interface Waterway {
  id: Id;
  waters: Waters;
  source: string;
  sailing_days: number;
  turnaround_days: number;
  fuel_good_id: Id;
  fuel_qty: number;
}

export interface Vessel {
  id: Id;
  fund_id: Id;
  port_node_id: Id | null;
  available_day: number;
  waters: Waters[];
  out_of_service: boolean;
}

interface VoyageExpense {
  recipient_id: Id;
  qty: number;
  kind: "port" | "crew";
  crew_hours?: number;
}

export interface Voyage {
  id: Id;
  vessel_id: Id;
  link_id: Id;
  departure_day: number;
  expected_load: number;
  minimum_load: number;
  markup: number;
  use_cost: number;
  expenses: readonly VoyageExpense[];
  public_service?: boolean;
  stage: "candidate" | "committed" | "sailing" | "arrived" | "cancelled";
  commitment?: {
    fuel_basis: number;
    unit_freight: number;
    empty: boolean;
    accounts: readonly Id[];
  };
  actual_departure_day?: number;
  actual_arrival_day?: number;
  outcome?: "cancelled" | "resources" | "underloaded";
}

export interface WaterborneNetwork {
  schema_version: 1;
  /** 经济月 1 的月初，以 Unix 日编号表示。 */
  epoch_day: number;
  waterways: Record<Id, Waterway>;
  vessels: Record<Id, Vessel>;
  voyages: Record<Id, Voyage>;
  /** 同港不同航线共享已确认的泊位数。 */
  berths: Record<Id, number>;
  /** 已确认的转运缓冲上限，以同港货物负载计。 */
  storage?: Record<Id, number>;
}

export interface VoyageEvent {
  voyage_id: Id;
  day: number;
  kind: "departed" | "arrived" | "cancelled";
  load?: number;
  fuel_qty?: number;
  fuel_basis?: number;
}

const DAY_MS = 86_400_000;

export function firstFreightDay(epoch: number, month: number): number {
  const date = new Date(epoch * DAY_MS);
  date.setUTCMonth(date.getUTCMonth() + month - 1);
  return date.getTime() / DAY_MS;
}

export function freightDayMonth(epoch: number, day: number): number {
  const start = new Date(epoch * DAY_MS);
  const end = new Date(day * DAY_MS);
  return (end.getUTCFullYear() - start.getUTCFullYear()) * 12 + end.getUTCMonth() - start.getUTCMonth() + 1;
}

export function voyageTimes(world: CanonicalWorldSnapshot, voyage: Readonly<Voyage>) {
  const route = world.waterborne!.waterways[voyage.link_id]!;
  const arrival = voyage.departure_day + route.sailing_days;
  return { arrival, ready: arrival + route.turnaround_days };
}

function validDay(value: number): boolean {
  return Number.isSafeInteger(value) && Math.abs(value) <= 99_999_000;
}

export function voyageBerthWindows(world: CanonicalWorldSnapshot, voyage: Readonly<Voyage>, actualArrival?: number) {
  const link = world.transport_links[voyage.link_id]!;
  const arrival = actualArrival ?? voyage.actual_arrival_day ?? voyageTimes(world, voyage).arrival;
  const ready = arrival + world.waterborne!.waterways[link.id]!.turnaround_days;
  return [{ port: link.load_facility_id!, start: voyage.departure_day, end: voyage.departure_day + 1 },
    { port: link.unload_facility_id!, start: arrival, end: ready }];
}

function committedVoyages(world: CanonicalWorldSnapshot) {
  return orderedValues(world.waterborne!.voyages).filter(voyage => voyage.stage === "committed" || voyage.stage === "sailing");
}

export function scheduledCrewHours(world: WorldState, crewId: Id): number {
  const fleet = world.waterborne;
  if (!fleet) return 0;
  return orderedValues(fleet.voyages).filter(row => ["committed", "sailing", "arrived"].includes(row.stage) &&
    freightDayMonth(fleet.epoch_day, row.departure_day) === economicTick(world))
    .flatMap(row => row.expenses).filter(row => row.kind === "crew" && row.recipient_id === crewId)
    .reduce((total, row) => total + row.crew_hours!, 0);
}

function staffedVoyage(world: WorldState, voyage: Voyage): boolean {
  return voyage.expenses.filter(row => row.kind === "crew").every(row => {
    const crew = world.actors[row.recipient_id];
    return crew?.actor_type === "pop" && scheduledCrewHours(world, crew.id) <= crew.hours_per_worker * crew.participation_rate *
      Object.values(crew.working_age_by_tier).reduce((total, qty) => total + qty, 0) + QUANTITY_EPSILON;
  });
}

function overlap(leftStart: number, leftEnd: number, rightStart: number, rightEnd: number): boolean {
  return leftStart < rightEnd && rightStart < leftEnd;
}

function fitsBerths(world: CanonicalWorldSnapshot, voyage: Voyage, other: readonly Readonly<Voyage>[], actualArrival?: number): boolean {
  const epoch = world.waterborne!.epoch_day;
  const requested = voyageBerthWindows(world, voyage, actualArrival);
  return (actualArrival === undefined ? requested : requested.slice(1)).every(window => {
    const port = requireEntry(world.overlay?.infrastructure?.facilities ?? {}, window.port, "航次泊位");
    const occupied = other.flatMap(row => voyageBerthWindows(world, row)).filter(row => row.port === window.port);
    for (let day = window.start; day < window.end; day++) {
      const max = world.waterborne!.berths[window.port]!;
      if ((facilityCapacity(port, freightDayMonth(epoch, day)) ?? 0) <= 0 ||
        occupied.filter(row => row.start <= day && day < row.end).length >= max) return false;
    }
    return true;
  });
}

export function canArriveVoyage(world: WorldState, voyage: Voyage, day: number): boolean {
  const otherShips = orderedValues(world.waterborne!.voyages).filter(other => other.id !== voyage.id &&
    other.stage === "arrived");
  return fitsBerths(world, voyage, otherShips, day);
}

function vesselReady(world: CanonicalWorldSnapshot, voyage: Voyage, other: readonly Readonly<Voyage>[]): boolean {
  const vessel = world.waterborne!.vessels[voyage.vessel_id]!;
  const route = world.waterborne!.waterways[voyage.link_id]!;
  const ship = world.funds[vessel.fund_id]!;
  const origin = world.transport_links[voyage.link_id]!.from_node_id;
  if (vessel.out_of_service || !vessel.waters.includes(route.waters) || ship.capacity + QUANTITY_EPSILON < voyage.minimum_load) return false;
  const related = other.filter(row => row.vessel_id === voyage.vessel_id);
  if (related.some(row => overlap(voyage.departure_day, voyageTimes(world, voyage).ready,
    row.departure_day, voyageTimes(world, row).ready))) return false;
  const prior = related.filter(row => voyageTimes(world, row).ready <= voyage.departure_day)
    .sort((a, b) => b.departure_day - a.departure_day || compareIds(a.id, b.id))[0];
  const after = related.filter(row => row.departure_day > voyage.departure_day)
    .sort((a, b) => a.departure_day - b.departure_day || compareIds(a.id, b.id))[0];
  if (after && world.transport_links[voyage.link_id]!.to_node_id !== world.transport_links[after.link_id]!.from_node_id) return false;
  return prior ? world.transport_links[prior.link_id]!.to_node_id === origin :
    vessel.port_node_id === origin && vessel.available_day <= voyage.departure_day;
}

export function voyageReservations(world: WorldState) {
  return [
    ...Object.values(world.freight_reservations ?? {}).map(row => row.batch),
    ...Object.values(world.transport_links).flatMap(link => link.in_transit),
  ];
}

function cargoOnVoyage(world: WorldState, voyage: Voyage): number {
  return voyageReservations(world).reduce((load, batch) => {
    const journey = batch.journey;
    return journey && !journey.awaiting_instruction &&
      journey.legs.slice(journey.next_leg).some(leg => leg.voyage_id === voyage.id)
      ? load + batch.qty * world.commodities[batch.good_id]!.unit_transport_load : load;
  }, 0);
}

function voyagePayments(world: WorldState, voyage: Voyage): Payment[] {
  return voyage.expenses.filter(expense => expense.qty > 0).map(expense => {
    const recipient = requireEntry(world.actors, expense.recipient_id, "航次费用收款人");
    return { category: "freight_reserve", recipient, currency: recipient.currency!, perUnit: expense.qty };
  });
}

function fuelPrice(world: WorldState, voyage: Voyage): number {
  const route = world.waterborne!.waterways[voyage.link_id]!;
  const link = world.transport_links[voyage.link_id]!;
  const payer = world.actors[link.carrier_org_id]!;
  const qty = inventoryAtNode(payer, link.from_node_id!, route.fuel_good_id, "inventory");
  const basis = amount(payer.location_inventory_costs?.[link.from_node_id!]?.inventory ?? {}, route.fuel_good_id);
  const market = world.market_zones[world.nodes[link.from_node_id!]!.market_zone_id]!;
  const marketPrice = amount(market.prices, route.fuel_good_id) || world.commodities[route.fuel_good_id]!.base_price;
  return basis > 0 && qty > 0 ? basis / qty : world.monetary ? exchange(world, marketPrice, market.price_currency ?? market.currency, payer.currency!) ?? Infinity : marketPrice;
}

export function voyageOffer(world: WorldState, voyage: Voyage, extra: readonly Voyage[] = [], journal: Journal = []) {
  if (voyage.stage !== "candidate" && voyage.stage !== "committed") return;
  const settings = world.waterborne!;
  const link = world.transport_links[voyage.link_id]!;
  const vessel = settings.vessels[voyage.vessel_id]!;
  const route = settings.waterways[link.id]!;
  const payer = world.actors[link.carrier_org_id]!;
  const related = new Map([...committedVoyages(world), ...extra].map(row => [row.id, row]));
  related.delete(voyage.id);
  const others = [...related.values()];
  const arrivals = orderedValues(settings.voyages).filter(row => row.stage === "arrived");
  if (!vesselReady(world, voyage, others) || !fitsBerths(world, voyage, [...others, ...arrivals])) return;
  const size = Math.min(world.funds[vessel.fund_id]!.capacity, link.phys_capacity);
  if (voyage.stage === "committed") return { rate: voyage.commitment!.unit_freight, load: Math.max(0, size - cargoOnVoyage(world, voyage)) };
  const fuelDemand = extra.reduce((total, other) => {
    const otherLink = world.transport_links[other.link_id]!;
    const otherRoute = settings.waterways[other.link_id]!;
    return other.stage === "candidate" && otherLink.carrier_org_id === payer.id && otherLink.from_node_id === link.from_node_id &&
      otherRoute.fuel_good_id === route.fuel_good_id ? total + otherRoute.fuel_qty : total;
  }, route.fuel_qty);
  if (inventoryAtNode(payer, link.from_node_id!, route.fuel_good_id, "inventory") + QUANTITY_EPSILON < fuelDemand) return;
  for (const expense of voyage.expenses.filter(row => row.kind === "crew")) {
    const crew = world.actors[expense.recipient_id]!;
    if (crew.actor_type !== "pop") return;
    const month = freightDayMonth(settings.epoch_day, voyage.departure_day);
    const booked = [...others, ...arrivals].filter(row => freightDayMonth(settings.epoch_day, row.departure_day) === month)
      .flatMap(row => row.expenses).filter(row => row.kind === "crew" && row.recipient_id === crew.id)
      .reduce((total, row) => total + row.crew_hours!, 0);
    const available = crew.hours_per_worker * crew.participation_rate *
      Object.values(crew.working_age_by_tier).reduce((total, qty) => total + qty, 0);
    const requested = voyage.expenses.filter(row => row.kind === "crew" && row.recipient_id === crew.id)
      .reduce((total, row) => total + row.crew_hours!, 0);
    const assigned = month === economicTick(world) ? orderedValues(world.units).flatMap(unit => unit.labor_bindings)
      .filter(row => row.pop_id === crew.id).reduce((total, row) => total + row.contracted_hours, 0) : 0;
    if (booked + requested + assigned > available + QUANTITY_EPSILON) return;
  }
  const payments = voyagePayments(world, voyage);
  const fees = world.monetary ? payableQuantity(world, payer, payments, 1, Infinity, journal) : undefined;
  const quoted = fees?.cost ?? payments.reduce((total, line) => total + line.perUnit, 0);
  if ((fees && fees.qty + QUANTITY_EPSILON < 1) || (!fees && quoted > payer.cash + QUANTITY_EPSILON)) return;
  const rate = (fuelPrice(world, voyage) * route.fuel_qty + voyage.use_cost + quoted) *
    (1 + voyage.markup) / Math.min(size, voyage.expected_load);
  if (size > QUANTITY_EPSILON && Number.isFinite(rate)) return { rate, load: size };
}

/** 名义作业能力用于覆盖分析。订单、财务及燃料仍由正式报价和发运结算检查。 */
export function ratedVoyageLoad(world: CanonicalWorldSnapshot, voyage: Voyage): number {
  const water = world.waterborne!;
  const ship = water.vessels[voyage.vessel_id]!;
  const route = water.waterways[voyage.link_id]!;
  const link = world.transport_links[voyage.link_id]!;
  const capacity = Math.min(world.funds[ship.fund_id]!.capacity, link.phys_capacity);
  return !ship.out_of_service && ship.waters.includes(route.waters) && capacity >= voyage.minimum_load &&
    fitsBerths(world, voyage, []) ? capacity : 0;
}

/** 实际航次报价以负载计费，现有承运和海关清算仍按商品数量计价。 */
export function freightLinkForLeg(world: WorldState, leg: FreightLeg, unitLoad = 1): TransportLink {
  const link = requireEntry(world.transport_links, leg.link_id, "运输通道");
  return leg.unit_freight === undefined ? link : { ...link, unit_freight_cost: leg.unit_freight * unitLoad };
}

export function readWaterborneOffers(snapshot: CanonicalWorldSnapshot, ids: ReadonlySet<Id>) {
  const offers = new Map<Id, { rate: number; load: number }>();
  if (!snapshot.waterborne || !ids.size) return offers;
  const world = copyWorld(snapshot);
  const current = (snapshot.economy_month ?? snapshot.tick * 3) + 1;
  const start = firstFreightDay(snapshot.waterborne.epoch_day, current);
  const end = firstFreightDay(snapshot.waterborne.epoch_day, current + snapshot.freight_network!.max_months + 1);
  for (const id of ids) {
    const voyage = lookup(world.waterborne!.voyages, id);
    if (!voyage || voyage.departure_day < start || voyage.departure_day >= end) continue;
    const offer = voyageOffer(world, voyage);
    if (offer && offer.load > QUANTITY_EPSILON) offers.set(id, offer);
  }
  return offers;
}

export function commitVoyages(world: WorldState, ids: readonly Id[], journal: Journal, empty = false): boolean {
  for (const id of new Set(ids)) {
    const voyage = requireEntry(world.waterborne?.voyages ?? {}, id, "水运航次");
    if (voyage.stage === "committed") continue;
    const offer = voyageOffer(world, voyage, [], journal);
    if (!offer) return false;
    const link = world.transport_links[voyage.link_id]!;
    const route = world.waterborne!.waterways[link.id]!;
    const payer = world.actors[link.carrier_org_id]!;
    const expenses = voyagePayments(world, voyage);
    const escrows = expenses.map((line, i) => {
      const id = `VOYAGE-ESCROW/${voyage.id}/${i}`;
      if (lookup(world.actors, id)) throw new Error(`航次托管编号冲突 ${id}`);
      return {
        id, name: id, country_id: payer.country_id, node_id: payer.node_id, market_zone_id: payer.market_zone_id,
        ...(line.recipient.currency ? { currency: line.recipient.currency } : {}),
        actor_type: "organization" as const, org_kind: "freight_escrow" as const, cash: 0,
        inventory: {}, isolated_reserves: {}, loans: {}, deposits: {},
        tick_claim_income: 0, tick_operating_income: 0, tick_wage_income: 0,
        preferred_credit_pool_id: null, reserve_spoilage_rate: 0, tax_rate: 0,
      };
    });
    for (const escrow of escrows) world.actors[escrow.id] = escrow;
    const payments = expenses.map((line, i) => ({ ...line, recipient: escrows[i]! }));
    if (world.monetary) settlePayments(world, payer, payments, 1, journal, voyage.id);
    else for (const line of payments) transferMoney(world, payer, line.recipient, line.perUnit, "freight_reserve", journal, voyage.id);
    const fuel_basis = withdrawInventoryCost(world, payer, route.fuel_good_id, route.fuel_qty, "inventory", link.from_node_id);
    addAmount(payer.inventory, route.fuel_good_id, -route.fuel_qty);
    voyage.commitment = { fuel_basis, unit_freight: offer.rate, empty, accounts: escrows.map(row => row.id) };
    voyage.stage = "committed";
  }
  return true;
}

function settleVoyage(world: WorldState, voyage: Voyage, journal: Journal, depart: boolean): void {
  const link = world.transport_links[voyage.link_id]!;
  const commitment = voyage.commitment!;
  const expenses = voyage.expenses.filter(expense => expense.qty > 0);
  for (const [i, escrowId] of commitment.accounts.entries()) {
    const escrow = requireEntry(world.actors, escrowId, "航次托管");
    const expense = expenses[i]!;
    const payee = world.actors[depart ? expense.recipient_id : link.carrier_org_id]!;
    const category: MoneyCategory = depart ? expense.kind === "crew" ? "wage" : "freight" : "transfer";
    const paid = world.monetary
      ? transferCashInCurrency(world, escrow, payee, escrow.currency!, escrow.cash, category, journal, voyage.id)
      : transferMoney(world, escrow, payee, escrow.cash, category, journal, voyage.id);
    if (escrow.cash > QUANTITY_EPSILON) throw new Error(`航次托管仍有余额 ${escrowId}`);
    if (depart) {
      if (expense.kind === "crew") payee.tick_wage_income += paid;
      else payee.tick_operating_income += paid;
    }
    delete world.actors[escrowId];
  }
}

export function cancelVoyage(world: WorldState, voyage: Voyage, day: number, journal: Journal,
  reason: NonNullable<Voyage["outcome"]>): VoyageEvent {
  if (voyage.stage === "committed") {
    const route = world.waterborne!.waterways[voyage.link_id]!;
    const link = world.transport_links[voyage.link_id]!;
    const payer = world.actors[link.carrier_org_id]!;
    settleVoyage(world, voyage, journal, false);
    receiveInventory(world, payer, route.fuel_good_id, route.fuel_qty, "inventory", voyage.commitment!.fuel_basis, link.from_node_id);
    delete voyage.commitment;
  }
  voyage.stage = "cancelled";
  voyage.outcome = reason;
  return { voyage_id: voyage.id, day, kind: "cancelled" };
}

export function canStartVoyage(world: WorldState, voyage: Voyage, day: number): boolean {
  const fleet = world.waterborne!;
  const ship = fleet.vessels[voyage.vessel_id]!;
  const link = world.transport_links[voyage.link_id]!;
  const occupied = orderedValues(fleet.voyages).some(other => other.id !== voyage.id &&
    other.vessel_id === voyage.vessel_id && other.stage === "sailing");
  const cargoAboard = Object.values(world.transport_links).some(edge => edge.in_transit.some(batch => {
    const journey = batch.journey;
    const voyageId = journey?.legs[journey.next_leg - 1]?.voyage_id;
    return journey?.current_holding_location.kind === "link" && voyageId && fleet.voyages[voyageId]?.vessel_id === ship.id;
  }));
  const others = orderedValues(fleet.voyages).filter(row => row.id !== voyage.id &&
    (row.stage === "sailing" || row.stage === "arrived" || (row.stage === "committed" && row.departure_day <= voyage.departure_day)));
  return ship.port_node_id === link.from_node_id && ship.available_day <= day && !ship.out_of_service && !occupied && !cargoAboard &&
    world.funds[ship.fund_id]!.capacity > QUANTITY_EPSILON && staffedVoyage(world, voyage) &&
    fitsBerths(world, voyage, others);
}

export function departVoyage(world: WorldState, voyage: Voyage, day: number, load: number, journal: Journal): VoyageEvent {
  const route = world.waterborne!.waterways[voyage.link_id]!;
  const ship = world.waterborne!.vessels[voyage.vessel_id]!;
  const link = world.transport_links[voyage.link_id]!;
  const fuel_basis = voyage.commitment!.fuel_basis;
  settleVoyage(world, voyage, journal, true);
  if (route.fuel_qty > 0) journal.push({ type: "flow", category: "input", good: route.fuel_good_id,
    from_zone: world.nodes[link.from_node_id!]!.market_zone_id, to_zone: null, qty: route.fuel_qty, reference: voyage.id });
  ship.port_node_id = null;
  voyage.stage = "sailing";
  voyage.actual_departure_day = day;
  delete voyage.commitment;
  return { voyage_id: voyage.id, day, kind: "departed", load, fuel_qty: route.fuel_qty, fuel_basis };
}

export function arriveVoyage(world: WorldState, voyage: Voyage, day: number): VoyageEvent {
  const ship = world.waterborne!.vessels[voyage.vessel_id]!;
  ship.port_node_id = world.transport_links[voyage.link_id]!.to_node_id!;
  ship.available_day = day + world.waterborne!.waterways[voyage.link_id]!.turnaround_days;
  voyage.stage = "arrived";
  voyage.actual_arrival_day = day;
  return { voyage_id: voyage.id, day, kind: "arrived" };
}

export function lockedVoyageFuel(world: WorldState): { good: Id; qty: number; node: Id; voyage: Voyage }[] {
  if (!world.waterborne) return [];
  return committedVoyages(world).flatMap(row => {
    if (row.stage !== "committed") return [];
    const voyage = world.waterborne!.voyages[row.id]!;
    const route = world.waterborne!.waterways[voyage.link_id]!;
    return [{ good: route.fuel_good_id, qty: route.fuel_qty, node: world.transport_links[voyage.link_id]!.from_node_id!, voyage }];
  });
}

export function validateWaterborne(world: WorldState): void {
  const fleet = world.waterborne;
  if (!fleet) return;
  if (fleet.schema_version !== 1 || !world.freight_network || !validDay(fleet.epoch_day) ||
    new Date(fleet.epoch_day * DAY_MS).getUTCDate() !== 1) throw new Error("水运需要实体运输网络和月初开局日期");
  for (const [id, value] of Object.entries(fleet.berths)) {
    const port = lookup(world.overlay?.infrastructure?.facilities ?? {}, id);
    if (!Number.isSafeInteger(value) || value <= 0 || port?.kind !== "port" || !port.revisions.some(row => row.evidence === "confirmed")) {
      throw new Error(`未确认水运泊位 ${id}`);
    }
  }
  for (const [id, value] of Object.entries(fleet.storage ?? {})) {
    if (!lookup(fleet.berths, id)) throw new Error("未确认的港存地点 " + id);
    finiteQuantity(value, id + "/storage");
  }
  for (const [id, route] of Object.entries(fleet.waterways)) {
    const link = requireEntry(world.transport_links, id, "水运通道");
    if (id !== route.id || !["river", "coastal", "ocean"].includes(route.waters) || !route.source.trim() ||
      !link.from_node_id || !link.to_node_id || !lookup(fleet.berths, link.load_facility_id ?? "") ||
      !lookup(fleet.berths, link.unload_facility_id ?? "") ||
      ![route.sailing_days, route.turnaround_days].every(days => Number.isSafeInteger(days) && days > 0 && days <= 366) ||
      lookup(world.commodities, route.fuel_good_id)?.kind !== "flow") throw new Error(`航段资料无效 ${id}`);
    finiteQuantity(route.fuel_qty, id + "/fuel_qty");
  }
  const funds = new Set<Id>();
  for (const [id, ship] of Object.entries(fleet.vessels)) {
    const fund = requireEntry(world.funds, ship.fund_id, "船舶资产");
    if (id !== ship.id || funds.has(fund.id) || fund.fund_type !== "vessel" || !validDay(ship.available_day) ||
      (ship.port_node_id !== null && !lookup(world.nodes, ship.port_node_id)?.freight_location) ||
      typeof ship.out_of_service !== "boolean" || !ship.waters.length || new Set(ship.waters).size !== ship.waters.length ||
      ship.waters.some(waters => !["river", "coastal", "ocean"].includes(waters))) throw new Error(`船舶资料无效 ${id}`);
    funds.add(fund.id);
  }
  for (const [id, voyage] of Object.entries(fleet.voyages)) {
    const ship = requireEntry(fleet.vessels, voyage.vessel_id, "航次船舶");
    requireEntry(fleet.waterways, voyage.link_id, "航次航段");
    const link = world.transport_links[voyage.link_id]!;
    const operator = lookup(world.actors, link.carrier_org_id);
    if (id !== voyage.id || operator?.actor_type !== "organization" || world.funds[ship.fund_id]!.operator_id !== operator.id ||
      !validDay(voyage.departure_day) || voyage.departure_day < fleet.epoch_day ||
      (voyage.public_service !== undefined && typeof voyage.public_service !== "boolean") ||
      !["candidate", "committed", "sailing", "arrived", "cancelled"].includes(voyage.stage) ||
      (voyage.stage === "committed") !== Boolean(voyage.commitment) ||
      (["sailing", "arrived"].includes(voyage.stage) && voyage.actual_departure_day !== voyage.departure_day) ||
      (voyage.stage === "arrived" && (!validDay(voyage.actual_arrival_day!) || voyage.actual_arrival_day! < voyageTimes(world, voyage).arrival))) {
      throw new Error(`航次资料无效 ${id}`);
    }
    for (const value of [voyage.minimum_load, voyage.expected_load, voyage.markup, voyage.use_cost]) finiteQuantity(value, id);
    if (voyage.expected_load <= 0 || voyage.minimum_load > voyage.expected_load) throw new Error(`截载或预计装载量无效 ${id}`);
    for (const expense of voyage.expenses) {
      const recipient = requireEntry(world.actors, expense.recipient_id, "航次费用账户");
      finiteQuantity(expense.qty, id + "/expense");
      if (recipient.id === operator.id || !["port", "crew"].includes(expense.kind) ||
        (expense.kind === "crew" && (recipient.actor_type !== "pop" || !expense.crew_hours || !Number.isFinite(expense.crew_hours) ||
          expense.crew_hours < 0 || recipient.node_id !== link.from_node_id)) ||
        (expense.kind === "port" && (recipient.actor_type !== "organization" ||
          ![link.from_node_id, link.to_node_id].includes(recipient.node_id)))) throw new Error(`航次费用或船员名册无效 ${id}`);
    }
    if (voyage.commitment) {
      finiteQuantity(voyage.commitment.fuel_basis, id + "/fuel_basis");
      finiteQuantity(voyage.commitment.unit_freight, id + "/unit_freight");
      if (voyage.commitment.accounts.length !== voyage.expenses.filter(row => row.qty > 0).length ||
        voyage.commitment.accounts.some((escrow, i) => escrow !== `VOYAGE-ESCROW/${id}/${i}` ||
          (lookup(world.actors, escrow) as { org_kind?: string } | undefined)?.org_kind !== "freight_escrow")) {
        throw new Error(`航次托管无效 ${id}`);
      }
    }
  }
  const sailing = new Set<Id>();
  for (const row of Object.values(fleet.voyages)) if (row.stage === "sailing") {
    if (sailing.has(row.vessel_id) || fleet.vessels[row.vessel_id]!.port_node_id !== null) throw new Error(`船位记录冲突 ${row.vessel_id}`);
    sailing.add(row.vessel_id);
  }
  for (const ship of Object.values(fleet.vessels)) if (ship.port_node_id === null && !sailing.has(ship.id)) throw new Error(`缺少船位 ${ship.id}`);
  for (const batch of voyageReservations(world)) for (const leg of batch.journey?.legs ?? []) {
    if (leg.voyage_id && lookup(fleet.voyages, leg.voyage_id)?.link_id !== leg.link_id) throw new Error(`货批航次引用无效 ${batch.batch_id}`);
  }
}
