import type { CanonicalWorldSnapshot } from "./snapshot.js";
import { amount, copyWorld, lookup, setAmount } from "./state.js";
import { validateOpening } from "./validate.js";

/** A source-backed correction of a recorded opening balance, outside period settlement. */
export interface InventoryAmendment {
  readonly kind: "inventory";
  readonly actor_id: string;
  readonly good_id: string;
  readonly before: number;
  readonly after: number;
  readonly source: string;
  readonly reason: string;
}

export function applyOpeningAmendment(snapshot: CanonicalWorldSnapshot, change: InventoryAmendment): CanonicalWorldSnapshot {
  const world = copyWorld(snapshot);
  const actor = lookup(world.actors, change.actor_id);
  if (change.kind !== "inventory" || !actor || !lookup(world.commodities, change.good_id) ||
    typeof change.source !== "string" || !change.source.trim() || typeof change.reason !== "string" || !change.reason.trim() ||
    !Number.isFinite(change.after) || change.after < 0 || change.before === change.after ||
    amount(actor.inventory, change.good_id) !== change.before) throw new Error("期初库存更正无效或原余额已变更");
  setAmount(actor.inventory, change.good_id, change.after);
  validateOpening(world);
  return world;
}
