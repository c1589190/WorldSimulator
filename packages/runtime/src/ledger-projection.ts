import { copyWorld, type CanonicalWorldSnapshot, type Id, type WorldState } from "@worldsim/core";
import type { BriefingPacket, VisibilityScope, WorkbenchLedger } from "./contracts.js";

function only<T>(entries: Record<Id, T>, allows: (item: T) => boolean): Record<Id, T> {
  return Object.fromEntries(Object.entries(entries).filter(([, item]) => allows(item)));
}

export function capacitySnapshot(base: CanonicalWorldSnapshot, scope: VisibilityScope, packet: BriefingPacket): WorldState {
  const world = copyWorld(base);
  const owners = new Set(scope.owned_actor_ids);
  const passages = new Set(packet.intel.flatMap(item =>
    item.target.kind === "passage" && item.value === true && !item.is_delayed_or_noisy && item.as_of_turn === world.tick
      ? [item.target.link_id] : []));
  world.actors = only(world.actors, actor => owners.has(actor.id));
  world.funds = only(world.funds, fund => owners.has(fund.operator_id));
  world.units = only(world.units, unit => owners.has(unit.operator_id));
  for (const unit of Object.values(world.units)) {
    unit.bound_fund_ids = unit.bound_fund_ids.filter(id => Object.hasOwn(world.funds, id));
    unit.labor_bindings = unit.labor_bindings.filter(binding => owners.has(binding.pop_id));
  }
  world.mandates = only(world.mandates, grant => owners.has(grant.agent_id));
  world.transport_links = only(world.transport_links, link => owners.has(link.carrier_org_id) && passages.has(link.id));
  return world;
}

export function capacityCatalog(world: CanonicalWorldSnapshot): Pick<WorkbenchLedger, "countries" | "goods"> {
  const countries = new Set<Id>();
  const goods = new Set<Id>();
  const recipes = Object.values(world.recipes);
  for (const fund of Object.values(world.funds)) {
    const node = world.nodes[fund.node_id];
    if (!node) continue;
    countries.add(world.market_zones[node.market_zone_id]?.country_id ?? node.country_id);
    for (const recipe of recipes) if (recipe.fund_type === fund.fund_type &&
      (fund.compatible_recipes.length === 0 || fund.compatible_recipes.includes(recipe.id))) {
      for (const good of Object.keys(recipe.flow_outputs)) goods.add(good);
    }
  }
  for (const unit of Object.values(world.units)) {
    countries.add(world.market_zones[unit.market_zone_id]?.country_id ?? unit.country_id);
    for (const good of Object.keys(unit.last_outputs)) goods.add(good);
  }
  return { countries: [...countries].sort(), goods: [...goods].sort().map(id => ({ id, name: world.commodities[id]?.name ?? id })) };
}
