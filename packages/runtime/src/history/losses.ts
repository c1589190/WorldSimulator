import type { WorldState } from "@worldsim/core";
import { check, type Event, type Change } from "./schema.js";
import { adjustForcePersonnel, registeredService, type Journal } from "@worldsim/core";
export function losses(w: WorldState, e: Event, c: Change<"damage" | "withdraw" | "stock_loss">, journal: Journal) {
  switch (c.kind) {
    case "stock_loss": {
      const account = w.actors[c.account];
      const location = account && w.nodes[account.node_id]?.province_id;
      check(
        account && location && e.locations.includes(location) && Object.hasOwn(w.commodities, c.good),
        "库存位置或品类无效",
      );
      const before = account.inventory[c.good] ?? 0;
      check(before >= c.amount, "库存不足");
      account.inventory[c.good] = before - c.amount;
      journal.push({
        type: "flow",
        category: "spoilage",
        good: c.good,
        from_zone: account.market_zone_id,
        to_zone: null,
        qty: c.amount,
        reference: e.id,
      });
      return { ...c, before, after: account.inventory[c.good], country: account.country_id };
    }
    case "damage": {
      const f = w.funds[c.fund];
      const location = f && w.nodes[f.node_id]?.province_id;
      check(f && location && e.locations.includes(location) && f.capacity >= c.amount, "资产位置或可用量不符");
      const before = f.capacity;
      f.capacity -= c.amount;
      journal.push({ type: "fund", fund_type: f.fund_type, node: f.node_id, delta: -c.amount, reference: e.id });
      return { ...c, before, after: f.capacity, owner: f.owner_id };
    }
    case "withdraw": {
      const f = w.military_forces[c.force];
      check(
        f && f.province_id !== null && e.locations.includes(f.province_id) && e.participants.includes(f.country_id),
        "编组无效",
      );
      const pop = w.actors[f.pop_id],
        gov = w.government?.countries[f.country_id],
        tier = f.skill_tier;
      check(
        pop?.actor_type === "pop" &&
          c.count <= f.headcount - (gov ? registeredService(gov, f.id) : 0) &&
          pop.alloc_military[tier] >= c.count,
        "超额人员变更",
      );
      const before = f.headcount;
      adjustForcePersonnel(f, -c.count);
      pop.alloc_military[tier] -= c.count;
      pop.alloc_idle_domestic[tier] += c.count;
      return { ...c, before, after: f.headcount };
    }
  }
}
