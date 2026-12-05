import type { CanonicalWorldSnapshot } from "./snapshot.js";
import { amount, copyWorld, lookup, setAmount } from "./state.js";
import { validateOpening } from "./validate.js";

export interface InventoryAmendment {
  readonly kind: "inventory";
  readonly actor_id: string;
  readonly good_id: string;
  readonly before: number;
  readonly after: number;
  readonly source: string;
  readonly reason: string;
}

export interface ExchangeAmendment {
  readonly kind: "exchange_rate";
  readonly currency: string;
  readonly before: number | null;
  readonly after: number;
  readonly source: string;
  readonly reason: string;
  readonly effective_date: string;
}

export type OpeningAmendment = InventoryAmendment | ExchangeAmendment;

export function applyOpeningAmendment(snapshot: CanonicalWorldSnapshot, change: OpeningAmendment): CanonicalWorldSnapshot {
  const world = copyWorld(snapshot);
  if (typeof change.source !== "string" || !change.source.trim() || typeof change.reason !== "string" || !change.reason.trim() ||
    !Number.isFinite(change.after) || change.before === change.after) throw new Error("期初更正无效或数值未变更");
  if (change.kind === "inventory") {
    const actor = lookup(world.actors, change.actor_id);
    if (!actor || !lookup(world.commodities, change.good_id) || change.after < 0 ||
      amount(actor.inventory, change.good_id) !== change.before) throw new Error("期初库存更正无效或原余额已变更");
    setAmount(actor.inventory, change.good_id, change.after);
  } else if (change.kind === "exchange_rate") {
    const money = world.monetary;
    const previous = money && lookup(money.rates, change.currency);
    if (!money || !lookup(money.currencies, change.currency) || change.currency === money.reference_currency ||
      !(change.after > 0) || (previous?.rate ?? null) !== change.before ||
      !/^\d{4}-\d{2}-\d{2}$/u.test(change.effective_date) ||
      (previous && change.effective_date < previous.effective_date)) throw new Error("期初汇率无效或原报价已变更");
    const date = new Date(change.effective_date + "T00:00:00Z");
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== change.effective_date) throw new Error("汇率生效日期无效");
    const sequence = Number(previous?.version.match(/\/(\d+)$/u)?.[1] ?? 0) + 1;
    money.rates[change.currency] = { rate: change.after, source: change.source, effective_date: change.effective_date,
      version: ["fx", change.currency, world.tick, change.effective_date, change.after, sequence].join("/") };
  } else throw new Error("未知期初更正");
  validateOpening(world);
  return world;
}
