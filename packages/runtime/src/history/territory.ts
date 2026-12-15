import type { WorldState } from "@worldsim/core";
import { check, type Event, type Change } from "./schema.js";
import { passageBlocker, type CanonicalWorldSnapshot } from "@worldsim/core";
export function district(w: CanonicalWorldSnapshot, key: string) {
  const r = w.overlay?.stat_regions[key];
  check(r && r.capital && r.province_ids.includes(r.capital), "未登记有效首府");
  const control = w.overlay!.province_controls[r.capital]!.controller_id;
  const figures = Object.entries(r.aggregates ?? {}).map(([metric, row]) => {
    const values = { ...row.exceptions };
    const rest = row.total - Object.values(values).reduce((a, b) => a + b, 0);
    check(rest >= 0, "分配超额");
    values[control] = (values[control] ?? 0) + rest;
    return { metric, total: row.total, values };
  });
  return { region: key, capital: r.capital, control, figures };
}

export function territory(w: WorldState, e: Event, c: Change<"control" | "capital" | "allocate">) {
  switch (c.kind) {
    case "control": {
      const p = w.overlay?.province_controls[c.tile];
      check(p && p.controller_id === c.from && e.locations.includes(c.tile), "实控或地点不符");
      check(e.participants.includes(c.to) || ["uncontrolled", "unknown"].includes(c.to), "接管方无效");

      const nodes = Object.values(w.nodes)
        .filter((n) => n.province_id === c.tile)
        .map((n) => n.id);
      const funds = Object.values(w.funds)
        .filter((f) => nodes.includes(f.node_id))
        .map((f) => ({ id: f.id, owner: f.owner_id }));
      const links = Object.entries(w.overlay!.transport_link_bindings)
        .filter(([, l]) => l.province_chain.includes(c.tile) || l.through_province_ids.includes(c.tile))
        .map(([k]) => k);
      const before = links.map((key) => passageBlocker(w, key) ?? null);
      p.controller_id = c.to;
      const passage = links.map((key, index) => ({
        key,
        before: before[index],
        after: passageBlocker(w, key) ?? null,
        carrier: w.transport_links[key]?.carrier_org_id ?? null,
        cargo: (w.transport_links[key]?.in_transit ?? []).map((batch) => ({
          id: batch.batch_id,
          owner: batch.owner_id,
        })),
      }));
      const region = p.stat_region_id;
      return {
        ...c,
        nodes,
        funds,
        links,
        passage,
        ...(region && w.overlay!.stat_regions[region]?.capital === c.tile && { district: district(w, region) }),
      };
    }
    case "capital": {
      const r = w.overlay?.stat_regions[c.region];
      check(r && r.province_ids.includes(c.tile) && w.overlay?.province_controls[c.tile], "首府不在州内");
      r.capital = c.tile;
      r.capital_basis = c.basis;
      return district(w, c.region);
    }
    case "allocate": {
      const r = w.overlay?.stat_regions[c.region];
      check(
        r?.capital && Object.keys(c.exceptions).every((k) => Object.hasOwn(w.state_economy ?? {}, k)),
        "无效分配对象",
      );
      const rows = (r.aggregates ??= {});
      check(!Object.hasOwn(rows, c.metric) || rows[c.metric]!.total === c.total, "分配不得修改总量");
      Object.defineProperty(rows, c.metric, {
        value: { total: c.total, exceptions: c.exceptions },
        enumerable: true,
        writable: true,
        configurable: true,
      });
      return district(w, c.region);
    }
  }
}
