import type { Actor, Amounts, Id, MilitaryForce } from "./domain.js";
import type { Journal } from "./ledger.js";
import type { WorldState } from "./snapshot.js";
import { addAmount, amount, economicTick, lookup, orderedValues, QUANTITY_EPSILON, requireEntry } from "./state.js";

export interface SupplyStock {
  quantities: Amounts;
  costs: Amounts;
}

export interface UnitSupplyAssignment {
  readonly from_force_id: Id | null;
  readonly to_force_id: Id | null;
}

export interface UnitSupplyReceipt {
  readonly reference: Id;
  readonly force_id: Id;
  readonly node_id: Id;
  readonly good_id: Id;
  readonly qty: number;
  readonly month?: number;
  readonly country_id?: Id;
  readonly owner_org_id?: Id;
  readonly district_id?: Id;
  readonly province_id?: number | null;
}

export interface UnitSupplyPeriod {
  readonly force_id: Id;
  readonly good_id: Id;
  readonly month: number;
  readonly opening: number;
  readonly demand: number;
  readonly received: number;
  readonly consumed: number;
  readonly shortage: number;
  readonly closing: number;
  readonly country_id?: Id;
  readonly owner_org_id?: Id;
  readonly district_id?: Id;
  readonly province_id?: number | null;
}

export function supplyStock(actor: Actor, force: Id, node: Id, good: Id): number {
  return amount(lookup(lookup(actor.unit_supply_stock ?? {}, force) ?? {}, node)?.quantities ?? {}, good);
}

export function putSupply(actor: Actor, force: Id, node: Id, good: Id, qty: number, cost: number): void {
  const byForce = actor.unit_supply_stock ??= {};
  const byNode = lookup(byForce, force) ?? (byForce[force] = {});
  const stock = lookup(byNode, node) ?? (byNode[node] = { quantities: {}, costs: {} });
  addAmount(stock.quantities, good, qty);
  addAmount(stock.costs, good, cost);
}

export function takeSupply(actor: Actor, force: Id, node: Id, good: Id, qty: number): number {
  const stock = lookup(lookup(actor.unit_supply_stock ?? {}, force) ?? {}, node);
  if (!stock || qty > amount(stock.quantities, good) + QUANTITY_EPSILON) throw new Error("部队仓位库存不足 " + force);
  const held = amount(stock.quantities, good);
  const basis = held > QUANTITY_EPSILON ? amount(stock.costs, good) * Math.min(1, qty / held) : 0;
  addAmount(stock.quantities, good, -qty);
  addAmount(stock.costs, good, -basis);
  return basis;
}

function total(actor: Actor | undefined, force: Id, good: Id): number {
  return Object.values(lookup(actor?.unit_supply_stock ?? {}, force) ?? {}).reduce((qty, stock) => qty + amount(stock.quantities, good), 0);
}

export function receiveUnitSupply(world: WorldState, actor: Actor, force: Id, node: Id, good: Id, qty: number,
  basis: number, reference: Id, receipts: UnitSupplyReceipt[], recordLocation = false): void {
  if (receipts.some(receipt => receipt.reference === reference)) return;
  const unit = requireEntry(world.military_forces, force, "补给部队");
  if (unit.owner_org_id !== actor.id) throw new Error("部队分仓的收货账户已变更 " + force);
  putSupply(actor, force, node, good, qty, basis);
  receipts.push({ reference, force_id: force, node_id: node, good_id: good, qty,
    ...(recordLocation ? { month: economicTick(world), country_id: unit.country_id, owner_org_id: unit.owner_org_id,
      province_id: world.nodes[node]?.province_id ?? null, ...(unit.supply_district_id ? { district_id: unit.supply_district_id } : {}) } : {}) });
}

function demandAt(force: MilitaryForce, good: Id): number {
  const line = lookup(force.supply_requirements ?? {}, good);
  return line ? (line.fixed ?? 0) + (line.per_person ?? 0) * force.headcount : 0;
}

export function useUnitSupply(world: WorldState, opening: WorldState, receipts: readonly UnitSupplyReceipt[],
  journal: Journal, recordLocation = false): UnitSupplyPeriod[] {
  const rows: UnitSupplyPeriod[] = [];
  for (const force of orderedValues(world.military_forces)) {
    if (!force.supply_requirements) continue;
    const actor = requireEntry(world.actors, force.owner_org_id, "部队补给账户");
    const oldActor = lookup(opening.actors, force.owner_org_id);
    const stored = lookup(actor.unit_supply_stock ?? {}, force.id) ?? {};
    const local = Object.keys(stored).sort().filter(node => force.province_id !== null && world.nodes[node]?.province_id === force.province_id);
    for (const good of Object.keys(force.supply_requirements).sort()) {
      const demand = demandAt(force, good);
      let consumed = 0;
      for (const node of local) {
        const qty = Math.min(demand - consumed, amount(stored[node]!.quantities, good));
        if (qty <= QUANTITY_EPSILON) continue;
        takeSupply(actor, force.id, node, good, qty);
        consumed += qty;
        journal.push({ type: "flow", category: "consumption", good, qty, from_zone: world.nodes[node]!.market_zone_id,
          to_zone: null, reference: force.id });
      }
      const received = receipts.reduce((qty, receipt) => qty + (receipt.force_id === force.id && receipt.good_id === good ? receipt.qty : 0), 0);
      rows.push({ force_id: force.id, good_id: good, month: economicTick(world), demand, consumed, received,
        shortage: Math.max(0, demand - consumed), opening: total(oldActor, force.id, good), closing: total(actor, force.id, good),
        ...(recordLocation ? { country_id: force.country_id, owner_org_id: force.owner_org_id, province_id: force.province_id,
          ...(force.supply_district_id ? { district_id: force.supply_district_id } : {}) } : {}) });
    }
  }
  return rows;
}
