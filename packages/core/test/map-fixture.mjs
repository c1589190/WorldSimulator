import { newWorld } from "@worldsim/core";
import { actor, commodity, fund, link, mandate, node, recipe, unit, zone } from "./fixtures.mjs";

export function shape(id, neighbor_ids, state_id = 1, kind = "land") {
  return { id, name: "省 " + id, rgb: id, neighbor_ids, kind, state_id, terrain: kind === "land" ? "plains" : "ocean",
    coastal: kind === "land", continent: 1, strategic_region_id: 1, pixel_area: 1, heightmap_range: [0, 0],
    bounds: [id, 0, id + 1, 1], label_point: [id, 0], rings: [] };
}

export function substrateOf(provinces, states = [], railways = []) {
  return { schema_version: 1, width: 30, height: 2, provinces, states, railways, arcs: [],
    supply_nodes: [], strategic_regions: [], special_adjacencies: [] };
}

export function mapFixture() {
  const shapes = [
    shape(1, [4, 5, 10]), shape(2, [3], 2), shape(3, [2, 4, 10], 3), shape(4, [1, 3]), shape(5, [1]),
    shape(10, [1, 3], null, "sea"),
  ];
  const substrate = substrateOf(shapes, [{ id: 1, name: "同一州", province_ids: [1, 4, 5] }],
    [{ id: "main-rail", level: 1, province_ids: [5, 1, 4, 3, 2] }]);
  const world = newWorld();
  world.commodities.steel = commodity("steel");
  world.overlay = { substrate_id: "fixture-map", province_controls: {}, stat_regions: {}, transport_link_bindings: {} };
  const known = new Set([1, 2, 3, 5]);
  for (const [id, country, province] of [["A-West", "A", 1], ["A-East", "A", 5], ["B", "B", 2], ["C", "C", 3]]) {
    world.market_zones[id] = zone(id, { steel: 1 }, country);
    world.nodes[id] = { ...node(id, id, country), province_id: province };
    world.overlay.province_controls[province] = { owner_id: country, controller_id: country, market_zone_id: id, stat_region_id: null };
  }
  world.actors.carrier = actor("carrier", "A-West", { country_id: "A", cash: 50,
    inventory: { steel: 3 }, trading_inventory: { steel: 2 }, isolated_reserves: { steel: 1 } });
  world.funds.plant = fund("plant", "mill", "A-West", "carrier", 1);
  world.recipes.steel = recipe("steel", "mill", { steel: 1 });
  world.units.steel = unit("steel", "A-West", "carrier", "steel", "plant", [], { country_id: "A" });
  world.transport_links.route = link("route", "A-West", "B", "carrier");
  world.mandates.pass = mandate("pass", "route", "transit_pass", "carrier");
  world.overlay.transport_link_bindings.route = { province_chain: [1, 2], through_province_ids: [], railway_ids: [], mandate_id: "pass" };
  const topology = { provinces: shapes.filter(row => known.has(row.id)).map(({ id, kind, neighbor_ids }) =>
    ({ id, kind, neighbor_ids: neighbor_ids.filter(neighbor => known.has(neighbor)) })), railways: [] };
  return { world, substrate, topology };
}
