import type { WorldState } from "@worldsim/core";
import { check, type Event, type Change, type RecordInput } from "./schema.js";
import { time } from "./schema.js";
export function diplomacy(
  w: WorldState,
  e: Event,
  c: Change<"relation" | "terminate" | "claim" | "payment">,
  i: number,
  signatures?: NonNullable<RecordInput["signatures"]>[number],
) {
  const h = w.chronology!;
  switch (c.kind) {
    case "relation": {
      check(c.a !== c.b && e.participants.includes(c.a) && e.participants.includes(c.b), "关系端点无效");
      const [a, b] = !c.directional && c.a > c.b ? [c.b, c.a] : [c.a, c.b];
      const statuses = ["war", "truce", "peace"];
      check(!c.directional || !statuses.includes(c.type), "交战状态必须对称");
      h.relations = h.relations.filter(
        (x) =>
          !(
            x.a === a &&
            x.b === b &&
            x.directional === c.directional &&
            (x.type === c.type || (c.active && statuses.includes(x.type) && statuses.includes(c.type)))
          ),
      );
      if (c.active)
        h.relations.push({
          a,
          b,
          type: c.type,
          directional: c.directional,
          source: e.id,
          ...(e.delivery && { visible: Object.fromEntries(e.delivery.map((d) => [d.country, time(d.at)])) }),
        });
      return c;
    }
    case "terminate": {
      check(
        e.participants.includes(c.country) &&
          !h.extinct.includes(c.country) &&
          !Object.values(w.overlay?.province_controls ?? {}).some((p) => p.controller_id === c.country),
        "先办理现有辖地交接",
      );
      h.extinct.push(c.country);
      h.relations = h.relations.filter((x) => x.a !== c.country && x.b !== c.country);
      return c;
    }
    case "claim": {
      check(e.participants.includes(c.country) && w.overlay?.province_controls[c.tile], "无效宣称");
      h.claims = h.claims.filter((x) => x.tile !== c.tile || x.country !== c.country);
      if (c.active) h.claims.push({ country: c.country, tile: c.tile });
      return c;
    }
    case "payment": {
      check(
        Object.hasOwn(w.monetary?.rates ?? {}, c.currency) &&
          e.agreement &&
          c.from !== c.to &&
          [c.from, c.to].every((k) => e.participants.includes(k)) &&
          time(c.due) >= time(e.at),
        "义务无效",
      );
      const office = signatures?.find((s) => s.country === c.from)?.office;
      check(!signatures || office, "付款义务需在任机关签署");
      h.pending.push({ ...c, id: e.id + "/" + i, ...(office && { office }) });
      return c;
    }
  }
}
