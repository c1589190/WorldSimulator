import { SKILL_ORDER, type Amounts, type Id, type Pop, type SkillCounts } from "./domain.js";
import { canonicalizeJson, compareIds, type CanonicalWorldSnapshot, type WorldState } from "./snapshot.js";

export const QUANTITY_EPSILON = 1e-9;

export function economicTick(world: Pick<WorldState, "tick" | "economy_month">): number {
  return world.economy_month ?? world.tick;
}

export function newWorld(): WorldState {
  return {
    schema_version: 1, tick: 0, nodes: {}, market_zones: {}, transport_links: {}, commodities: {},
    funds: {}, recipes: {}, actors: {}, units: {}, projects: {}, expansion_orders: {},
    school_reservoirs: {}, military_forces: {}, mandates: {}, claims: {}, overlay: null,
    op_log: [], conservation_reports: [], sam_snapshots: [], sna_unit_logs: [], sna_actor_logs: [],
    l1_breakdown_logs: [],
  };
}

export function copyWorld(snapshot: CanonicalWorldSnapshot): WorldState {
  return JSON.parse(canonicalizeJson(snapshot)) as WorldState;
}

export function orderedKeys(record: object): Id[] {
  return Object.keys(record).sort(compareIds);
}

export function orderedValues<T>(record: Readonly<Record<Id, T>>): T[] {
  return orderedKeys(record).map(key => record[key]!);
}

export function comparePriority(
  left: { readonly id: Id; readonly priority: number },
  right: { readonly id: Id; readonly priority: number },
): number {
  return left.priority - right.priority || compareIds(left.id, right.id);
}

export function lookup<T>(record: Readonly<Record<Id, T>>, id: Id): T | undefined {
  return Object.hasOwn(record, id) ? record[id] : undefined;
}

export function requireEntry<T>(record: Readonly<Record<Id, T>>, id: Id, label: string): T {
  const value = lookup(record, id);
  if (value === undefined) throw new Error(`${label}不存在 ${id}`);
  return value;
}

export function amount(record: Readonly<Amounts>, key: Id): number {
  return lookup(record, key) ?? 0;
}

export function setAmount(record: Amounts, key: Id, value: number): void {
  Object.defineProperty(record, key, { value, enumerable: true, configurable: true, writable: true });
}

export function addAmount(record: Amounts, key: Id, delta: number): void {
  setAmount(record, key, amount(record, key) + delta);
}

export function sumAmounts(record: Readonly<Amounts>): number {
  return orderedValues(record).reduce((sum, value) => sum + value, 0);
}

export function zeroSkills(): SkillCounts {
  return { T0: 0, T1: 0, T2: 0, T3: 0 };
}

export function population(pop: Pick<Pop, "working_age_by_tier" | "youth" | "elderly_disabled">): number {
  return SKILL_ORDER.reduce((sum, tier) => sum + pop.working_age_by_tier[tier], pop.youth + pop.elderly_disabled);
}

export function finiteQuantity(value: number, label: string): void {
  if (!Number.isFinite(value) || value < 0) throw new RangeError(`${label}须为非负有限数`);
}

export function operationIndex(world: WorldState) {
  return (world.period_state?.sequence ?? 0) + world.op_log.length;
}
