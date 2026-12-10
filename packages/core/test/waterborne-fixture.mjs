import { newWorld } from "../dist/index.js";
import { actor, commodity, fund, link, mandate, node, zone } from "./fixtures.mjs";

export const date = input => Date.parse(input) / 86_400_000;
const epoch = date("1936-01-01");

export function waterWorld() {
  const world = newWorld();
  world.overlay = { substrate_id: "water-test", province_controls: {}, stat_regions: {}, transport_link_bindings: {},
    infrastructure: { schema_version: 1, facilities: {} } };
  world.freight_network = { schema_version: 1, markets: { A: ["grain", "fuel"] }, max_months: 4, max_legs: 4, max_search_states: 256 };
  world.waterborne = { schema_version: 1, epoch_day: epoch, waterways: {}, vessels: {}, voyages: {}, berths: {} };
  world.commodities.grain = commodity("grain");
  world.commodities.fuel = commodity("fuel");
  const ports = ["A", "B", "C", "D", "E"];
  for (const [i, id] of ports.entries()) {
    const province_id = i + 1;
    world.nodes[id] = { ...node(id, id, "nation"), province_id, freight_location: { kind: "province" } };
    world.market_zones[id] = zone(id, { grain: 1, fuel: 2 }, "nation");
    world.overlay.province_controls[province_id] = { controller_id: "nation", owner_id: "nation", market_zone_id: id, stat_region_id: null };
    if (id !== "D") {
      world.waterborne.berths[id] = 1;
      world.overlay.infrastructure.facilities[id] = { id, name: id, kind: "port", province_ids: [province_id], link_ids: [],
        revisions: [{ evidence: "confirmed", source: "合成港", version: 1, effective_from_month: 1, rated_capacity: 12, condition: 1 }] };
      world.actors["port/" + id] = actor("port/" + id, id);
    }
  }
  world.actors.seller = actor("seller", "A", { cash: 100, inventory: { grain: 10 } });
  world.actors.buyer = actor("buyer", "D");
  world.actors.fleet = actor("fleet", "A", { cash: 50, inventory: { fuel: 10 },
    inventory_costs: { inventory: { fuel: 20 } },
    location_inventory_qty: { A: { inventory: { fuel: 5 } }, B: { inventory: { fuel: 5 } } },
    location_inventory_costs: { A: { inventory: { fuel: 10 } }, B: { inventory: { fuel: 10 } } },
  });
  world.mandates.send = mandate("send", "seller", "transfer_inventory", "seller");
  world.mandates.cancel = mandate("cancel", "seller", "cancel_freight_reservation", "seller");
  world.mandates.sail = mandate("sail", "fleet", "operate_voyage", "fleet");
  for (const [id, from, to, waters, days, fuel] of [
    ["river", "A", "B", "river", 3, 2], ["ocean", "B", "C", "ocean", 26, 3], ["coast", "A", "E", "coastal", 3, 2],
    ["rail", "C", "D", null, 0, 0],
  ]) {
    world.transport_links[id] = link(id, from, to, "fleet", {
      from_node_id: from, to_node_id: to, ...(waters ? { load_facility_id: from, unload_facility_id: to } : { transit_delay: 1 }),
    });
    world.overlay.transport_link_bindings[id] = { province_chain: [world.nodes[from].province_id, world.nodes[to].province_id],
      railway_ids: [], through_province_ids: [], mandate_id: id };
    world.mandates[id] = mandate(id, id, "transit_pass", "fleet");
    if (!waters) continue;
    world.overlay.infrastructure.facilities[from].link_ids.push(id);
    world.overlay.infrastructure.facilities[to].link_ids.push(id);
    world.waterborne.waterways[id] = { id, waters, source: "合成航线", sailing_days: days, turnaround_days: 2, fuel_good_id: "fuel", fuel_qty: fuel };
    world.funds[id] = fund(id, "vessel", from, "fleet", 6);
    world.waterborne.vessels[id] = { id, fund_id: id, port_node_id: from, available_day: epoch, waters: [waters], out_of_service: false };
  }
  for (const [id, linkId, when] of [["river-1", "river", "1936-01-04"], ["ocean-1", "ocean", "1936-01-09"],
    ["coast-1", "coast", "1936-01-04"], ["coast-2", "coast", "1936-01-05"]]) {
    const from = world.transport_links[linkId].from_node_id;
    world.waterborne.voyages[id] = { id, vessel_id: linkId, link_id: linkId, departure_day: date(when),
      minimum_load: 1, expected_load: 6, markup: 0, use_cost: 1,
      expenses: [{ recipient_id: "port/" + from, kind: "port", qty: 1 }], stage: "candidate" };
  }
  return world;
}
