import assert from "node:assert/strict";
import { test } from "node:test";
import { newWorld, passageBlocker, simulateTurn, transportLinkCapacity } from "../dist/index.js";
import { takeBalances, verifyTurn } from "../dist/audit.js";
import { SeasonLogistics } from "../dist/logistics.js";
import { actor, commodity, link, mandate, node, pop, zone } from "./fixtures.mjs";

const source = "合成设施账和航运图";
const river = { id: "river", name: "测试河段", version: 1, source, province_ids: [1, 2], line: [[1, 4], [7, 8]] };
const verified = (version, effective_from_month, condition) =>
  ({ version, effective_from_month, source, evidence: "confirmed", rated_capacity: 10, condition });

function connect(world, id, from, to, province_chain, extra = {}) {
  world.transport_links[id] = link(id, from, to, "seller", { phys_capacity: 20, ...extra });
  world.mandates[id] = mandate(id, id, "transit_pass", "seller");
  world.overlay.transport_link_bindings[id] = { province_chain, railway_ids: [], through_province_ids: [], mandate_id: id };
}

function opening() {
  const world = newWorld();
  world.overlay = { substrate_id: "fixture", province_controls: {}, stat_regions: {}, transport_link_bindings: {} };
  for (const [id, province] of [["A", 1], ["B", 2], ["C", 3], ["D", 4]]) {
    world.market_zones[id] = zone(id, { grain: id === "A" ? 1 : 8 }, "home");
    world.nodes[id] = { ...node(id, id, "home"), province_id: province };
    world.overlay.province_controls[province] = { owner_id: "home", controller_id: "home", market_zone_id: id, stat_region_id: null };
  }
  world.commodities.grain = commodity("grain", "L1", 1, { unit_transport_load: 2 });
  world.actors.seller = actor("seller", "A", { inventory: { grain: 12 } });
  world.actors.supply = actor("supply", "C");
  world.actors.buyer = actor("buyer", "D", { cash: 100 });
  connect(world, "feeder", "A", "B", [1, 2]);
  connect(world, "delivery", "B", "C", [2, 3]);
  connect(world, "consumer", "B", "D", [2, 4]);
  return world;
}

function addFacility(world, revisions) {
  world.overlay.infrastructure = { schema_version: 1, rivers: { river }, facilities: { bridge: {
    id: "bridge", name: "测试桥渡", kind: "bridge", province_ids: [2], river_segment_id: "river",
    link_ids: ["feeder", "delivery", "consumer"], revisions,
  } } };
}

function economyState(turn) {
  const result = structuredClone(turn);
  delete result.snapshot.overlay.infrastructure;
  delete result.state_hash;
  delete result.preview_digest;
  for (const month of result.months) delete month.state_hash;
  return result;
}

test("补画河段及登记未确认设施时经济结算逐项一致", async () => {
  const base = opening();
  const drawn = opening();
  drawn.overlay.infrastructure = { schema_version: 1, rivers: { river } };
  const estimate = opening();
  addFacility(estimate, [{ ...verified(1, 1, 0), evidence: "estimated" }]);
  for (const world of [base, drawn, estimate]) {
    world.actors.resident = pop("resident", "D", { T0: 2 }, {
      cash: 60, l1_per_capita: { grain: 2 }, reinvestment_rate: 0,
    });
  }
  const options = { economy_version: "dynamic-market-v2", start_date: "1936-01-01", months: 2, recordRouteFlows: true };
  const control = await simulateTurn(base, options);
  assert.ok(control.logistics.dispatches.some(batch => batch.owner_id === "resident"));
  assert.deepEqual(economyState(await simulateTurn(drawn, options)), economyState(control));
  assert.deepEqual(economyState(await simulateTurn(estimate, options)), economyState(control));
});

test("调拨和市场货运共享设施额度，同一批货跨两个关联通道只扣一次", () => {
  const world = opening();
  world.economy_month = 1;
  addFacility(world, [verified(1, 1, 0.6)]);
  const before = takeBalances(world);
  const journal = [];
  const logistics = new SeasonLogistics(world, journal, "net_margin", true);
  assert.equal(transportLinkCapacity(world, "consumer"), 6);
  assert.equal(logistics.transferStock(world.actors.seller, world.actors.supply, "grain", 2, "inventory", "inventory"), 2);
  const offers = [{ seller_id: "seller", good_id: "grain", qty: 10, quote: 1 }];
  const bids = [{ buyer_id: "buyer", good_id: "grain", desired_qty: 5, max_price: 8, budget: 100,
    purpose: "消费", intent_seq: 0, priority_tier: 1, restock_within_ticks: 0 }];
  assert.deepEqual(logistics.previewClear(offers, bids).dispatches.map(batch => batch.qty), [1]);
  assert.deepEqual(logistics.clear(offers, bids).dispatches.map(batch => [batch.owner_id, batch.qty]), [["supply", 2], ["buyer", 1]]);
  assert.deepEqual(logistics.result.facility_loads.map(row => [row.facility_id, row.load]), [["bridge", 4], ["bridge", 2]]);
  assert.equal(world.actors.buyer.inventory.grain, 1);
  assert.equal(verifyTurn(world, before, journal).flow_err, 0);
});

test("桥渡停运时待达货物保留货权，新增货运改道，已登记复运月恢复交割", () => {
  const world = opening();
  world.transport_links.delivery.transit_delay = 1;
  connect(world, "bypass", "A", "C", [1, 4, 3], { unit_freight_cost: 2 });
  world.actors.seller.cash = 50;
  addFacility(world, [verified(1, 1, 1), verified(2, 2, 0), verified(3, 3, 0.5)]);
  const before = takeBalances(world);
  const journal = [];
  world.economy_month = 1;
  const first = new SeasonLogistics(world, journal, "net_margin");
  assert.equal(first.transferStock(world.actors.seller, world.actors.supply, "grain", 2, "inventory", "inventory"), 2);
  const [batch] = world.transport_links.delivery.in_transit;
  assert.equal(batch.eta_tick, 2);

  world.economy_month = 2;
  const closed = new SeasonLogistics(world, journal, "net_margin", true);
  closed.arrive();
  assert.deepEqual(passageBlocker(world, "delivery"), { reason: "facility", facility_id: "bridge" });
  assert.deepEqual(world.transport_links.delivery.in_transit, [{ ...batch, status: "stranded" }]);
  assert.equal(closed.transferStock(world.actors.seller, world.actors.supply, "grain", 1, "inventory", "inventory"), 1);
  assert.deepEqual(closed.result.route_flows.filter(flow => flow.kind === "dispatch").map(flow => flow.link_id), ["bypass"]);

  world.economy_month = 3;
  const reopened = new SeasonLogistics(world, journal, "net_margin");
  reopened.arrive();
  assert.deepEqual(reopened.result.arrivals, [{ ...batch, status: "arrived" }]);
  assert.equal(transportLinkCapacity(world, "delivery"), 5);
  assert.equal(world.actors.supply.inventory.grain, 3);
  assert.equal(verifyTurn(world, before, journal).flow_err, 0);
});

test("河段只有在另行开通实际水运通道时才增加货运选择", () => {
  const world = opening();
  world.economy_month = 1;
  addFacility(world, [verified(1, 1, 0)]);
  assert.equal(new SeasonLogistics(world, [], "net_margin").transferStock(
    world.actors.seller, world.actors.supply, "grain", 1, "inventory", "inventory"), 0);
  connect(world, "navigation", "A", "C", [1, 3], { transit_delay: 1 });
  world.overlay.infrastructure.facilities.navigation = {
    id: "navigation", name: "有据水运", kind: "waterway", province_ids: [1, 3], river_segment_id: "river",
    link_ids: ["navigation"], revisions: [verified(1, 1, 0.4)],
  };
  assert.equal(new SeasonLogistics(world, [], "net_margin").transferStock(
    world.actors.seller, world.actors.supply, "grain", 3, "inventory", "inventory"), 2);
  assert.equal(world.transport_links.navigation.in_transit[0].qty, 2);
});
