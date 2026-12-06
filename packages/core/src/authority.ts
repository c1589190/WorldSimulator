import type { Id, Mandate } from "./domain.js";
import { compareIds } from "./snapshot.js";
import { orderedValues } from "./state.js";
import type { WorldState } from "./snapshot.js";

export function isEffective(mandate: Readonly<Mandate>, tick: number): boolean {
  return mandate.active && mandate.starts_at_tick <= tick &&
    (mandate.ends_before_tick === null || tick < mandate.ends_before_tick);
}

export function effectiveMandates(world: Pick<WorldState, "mandates" | "tick">, action: string, target: Id): Mandate[] {
  const matched: Mandate[] = [];
  for (const item of Object.values(world.mandates)) {
    if (item.action === action && item.target_ref === target && isEffective(item, world.tick)) matched.push(item);
  }
  return matched.sort((a, b) => b.priority - a.priority || compareIds(a.id, b.id));
}

export function effectivePriceCap(world: WorldState, zone: Id, good: Id): number | undefined {
  const market = world.market_zones[zone];
  if (market?.decree) {
    const cap = market.decree.price_caps[good];
    if (cap !== undefined && (!Number.isFinite(cap) || cap <= 0)) throw new Error(`限价须为正数 ${zone}/${good}`);
    return cap;
  }
  if (!effectiveMandates(world, "price_cap", zone).length) return undefined;
  const cap = market?.price_caps[good];
  if (cap !== undefined && (!Number.isFinite(cap) || cap <= 0)) throw new Error(`限价须为正数 ${zone}/${good}`);
  return cap;
}
