import { test } from "node:test";
import assert from "node:assert/strict";
import { canonicalizeJson, newWorld, strategicCapacity } from "../dist/index.js";
import { actor, commodity, fund, link, mandate, node, pop, recipe, unit, zone } from "./fixtures.mjs";

test("产能报告区分装机、原料短板、本厂库存、授权即时调拨、兼容转产", () => {
  const w = newWorld();
  w.nodes.A = node("A", "A");
  w.nodes.B = node("B", "B", "A");
  w.market_zones.A = zone("A");
  w.market_zones.B = zone("B", {}, "A");
  w.actors.factory = actor("factory", "A", { inventory: { metal: 4 } });
  w.actors.warehouse = actor("warehouse", "B", { country_id: "A", inventory: { metal: 4 }, cash: 100 });
  w.commodities.product = commodity("product");
  w.commodities.metal = commodity("metal");
  w.commodities.parts = commodity("parts");
  w.recipes.current = recipe("current", "装配设施", { product: 1 }, { flow_inputs: { metal: 1 } });
  w.recipes.other = recipe("other", "装配设施", { product: 1 }, { flow_inputs: { parts: 1 } });
  w.funds.ready = fund("ready", "装配设施", "A", "factory", 10, { compatible_recipes: ["current"] });
  w.funds.convert = fund("convert", "装配设施", "A", "factory", 10, { compatible_recipes: ["other"] });
  w.units.first = unit("first", "A", "factory", "current", "ready", [], {
    last_scale: 4, last_outputs: { product: 4 }, last_shortfall_scale: 6, last_bottleneck: "flow:metal",
  });
  w.transport_links.rail = link("rail", "B", "A", "warehouse", { unit_freight_cost: .5, phys_capacity: 4 });
  w.mandates.rail = mandate("rail", "rail", "transit_pass", "warehouse");
  w.mandates.ship = mandate("ship", "warehouse", "transfer_inventory", "warehouse");
  const before = canonicalizeJson(w);
  assert.deepEqual(strategicCapacity(w, "A", "product"), {
    country_id: "A", good_id: "product", actual: 4, installed: 10,
    bottlenecks: { "flow:metal": 6 },
    mobilization: { contracted_local: 4, authorized_immediate: 8, after_conversion: 8 },
  });
  assert.equal(canonicalizeJson(w), before);
  w.actors.factory.inventory.parts = 3;
  assert.equal(strategicCapacity(w, "A", "product").mobilization.after_conversion, 11);
  w.transport_links.rail.transit_delay = 1;
  assert.equal(strategicCapacity(w, "A", "product").mobilization.authorized_immediate, 4);
  assert.equal(strategicCapacity(w, "A", "product").mobilization.after_conversion, 7);
  w.transport_links.rail.transit_delay = 0;
  w.mandates.ship.active = false;
  assert.equal(strategicCapacity(w, "A", "product").mobilization.authorized_immediate, 4);
});

test("同一高技能工时和兼容设施不会被多个可转产配方重复占用", () => {
  const w = newWorld();
  w.nodes.A = node("A", "A");
  w.market_zones.A = zone("A");
  w.actors.factory = actor("factory", "A");
  w.actors.workers = pop("workers", "A", { T2: 1 });
  w.commodities.product = commodity("product");
  w.recipes.one = recipe("one", "通用厂", { product: 1 }, { labor_reqs: { T0: 1, T2: 1 } });
  w.recipes.two = recipe("two", "通用厂", { product: 4 }, { labor_reqs: { T0: 2, T2: 2 } });
  w.funds.convert = fund("convert", "通用厂", "A", "factory", 4, { compatible_recipes: ["one", "two"] });
  const cap = strategicCapacity(w, "A", "product");
  assert.equal(cap.installed, 0);
  assert.equal(cap.mobilization.after_conversion, 10);
});

test("授权即时动员合并可并行线路，两个投入品仍共享同一总运力", () => {
  const w = newWorld();
  w.nodes.A = node("A", "A");
  w.nodes.B = node("B", "B", "A");
  w.market_zones.A = zone("A");
  w.market_zones.B = zone("B", {}, "A");
  const warehouse = w.actors.warehouse = actor("warehouse", "B", { country_id: "A", inventory: { plate: 10, part: 10 }, cash: 100 });
  w.actors.factory = actor("factory", "A");
  w.commodities.product = commodity("product");
  w.commodities.plate = commodity("plate");
  w.commodities.part = commodity("part");
  w.recipes.product = recipe("product", "装配", { product: 1 }, { flow_inputs: { plate: 1, part: 1 } });
  w.funds.line = fund("line", "装配", "A", "factory", 10);
  w.units.line = unit("line", "A", "factory", "product", "line");
  w.mandates.ship = mandate("ship", warehouse.id, "transfer_inventory", warehouse.id);
  for (const [id, capacity] of [["first", 3], ["second", 5]]) {
    w.transport_links[id] = link(id, "B", "A", warehouse.id, { phys_capacity: capacity });
    w.mandates[id] = mandate(id, id, "transit_pass", warehouse.id);
  }
  assert.equal(strategicCapacity(w, "A", "product").mobilization.authorized_immediate, 4);
  w.mandates.second.active = false;
  assert.equal(strategicCapacity(w, "A", "product").mobilization.authorized_immediate, 1.5);
});
