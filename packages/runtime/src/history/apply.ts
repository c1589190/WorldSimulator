import { canonicalizeJson, type Journal, type WorldState } from "@worldsim/core";
import { check, time, type Plan, type RecordInput } from "./schema.js";
import { territory } from "./territory.js";
import { losses } from "./losses.js";
import { diplomacy } from "./relations.js";
export function apply(
  w: WorldState,
  e: Plan["events"][number],
  journal: Journal,
  signatures?: NonNullable<RecordInput["signatures"]>[number],
) {
  const h = w.chronology!;
  check(
    !e.agreement || (new Set(e.participants).size === e.participants.length && e.participants.length >= 2),
    "签署方无效",
  );
  check(!h.ids.includes(e.id), "事件编号重复");
  h.ids.push(e.id);
  for (const cc of e.participants)
    check(Object.hasOwn(w.state_economy ?? {}, cc) && !h.extinct.includes(cc), "参与方无效");
  for (const i of e.locations) check(w.overlay?.province_controls[i], "地点无效");
  for (const d of e.delivery ?? [])
    check(Object.hasOwn(w.state_economy ?? {}, d.country) && time(d.at) >= time(e.at), "提前送达");
  if (e.delivery) {
    check(new Set(e.delivery.map((d) => d.country)).size === e.delivery.length, "重复送达");
    for (const recipient of e.delivery) {
      (h.notices ??= []).push({
        country: recipient.country,
        at: time(recipient.at),
        event: e.id,
        body: canonicalizeJson({
          id: e.id,
          at: e.at,
          title: e.title,
          description: e.description,
          changes: e.changes,
        }),
      });
    }
  }
  return e.changes.map((c, i) => {
    switch (c.kind) {
      case "stock_loss":
      case "damage":
      case "withdraw":
        return losses(w, e, c, journal);
      case "control":
      case "allocate":
      case "capital":
        return territory(w, e, c);
      default:
        return diplomacy(w, e, c, i, signatures);
    }
  });
}
