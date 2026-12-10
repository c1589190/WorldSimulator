import assert from "node:assert/strict";
import { test } from "node:test";
import { findNodeFreightRoute, freightLocation, simulateTurn, usesNodeFreight } from "../dist/index.js";
import { SeasonLogistics } from "../dist/logistics.js";
import { takeBalances, verifyTurn } from "../dist/audit.js";
import { applyProvinceMarkets } from "../dist/control.js";
import { validateOpening } from "../dist/validate.js";
import { actor, link, mandate, node, zone } from "./fixtures.mjs";
import { mapFixture } from "./map-fixture.mjs";

function addLink(world, id, from, to, province_chain, options = {}) {
  world.transport_links[id] = link(id, world.nodes[from].market_zone_id, world.nodes[to].market_zone_id, "carrier", {
    from_node_id: from, to_node_id: to, transit_delay: 1, ...options,
  });
  world.overlay.transport_link_bindings[id] = { province_chain, railway_ids: [], through_province_ids: [], mandate_id: id };
  world.mandates[id] = mandate(id, id, "transit_pass", "carrier");
}

function freightFixture() {
  const { world } = mapFixture();
  world.freight_network = { schema_version: 1, markets: { "A-West": ["steel"] }, max_months: 4, max_legs: 4, max_search_states: 120 };
  world.overlay.province_controls[5].market_zone_id = "A-West";
  world.nodes["A-East"].market_zone_id = "A-West";
  world.market_zones.offmap = zone("offmap", { steel: 1 }, "A");
  world.nodes.harbor = { ...node("harbor", "offmap", "A"), freight_location: { kind: "external_port", source: "测试口岸登记" } };
  world.nodes.unknown = node("unknown", "offmap", "A");
  world.nodes["A-West"].freight_location = { kind: "province" };
  world.nodes["A-East"].freight_location = { kind: "province" };
  addLink(world, "first", "A-West", "A-East", [1, 5], { phys_capacity: 9 });
  addLink(world, "second", "A-East", "harbor", [5], { phys_capacity: 7 });
  return world;
}

const request = { origin_node_id: "A-West", destination_node_id: "harbor", earliest_month: 1, latest_month: 4 };

test("实体货运按具体地点穿过两条延时边，按剩余运力安排中转等待", () => {
  const world = freightFixture();
  validateOpening(world);
  assert.equal(usesNodeFreight(world, "steel", "offmap", "A-West"), true);
  assert.equal(usesNodeFreight(world, "grain", "offmap", "A-West"), false);
  const route = findNodeFreightRoute(world, { ...request, minimum_load: 5 }, undefined,
    (id, month) => id === "second" && month === 2 ? 0 : 6);
  assert.equal(route.reachable, true);
  assert.deepEqual(route.route.legs, [
    { link_id: "first", from_node_id: "A-West", to_node_id: "A-East", departure_month: 1, arrival_month: 2 },
    { link_id: "second", from_node_id: "A-East", to_node_id: "harbor", departure_month: 3, arrival_month: 4 },
  ]);
  assert.equal(route.route.load_capacity, 6);
  assert.equal(findNodeFreightRoute(world, { ...request, latest_month: 2 }).reason, "no_connected_route");
  world.mandates.second.active = false;
  assert.equal(findNodeFreightRoute(world, request).reason, "no_connected_route");
});

test("同市场不同节点需要实际路线，缺锚节点与正式地图外口岸不能混用", () => {
  const world = freightFixture();
  assert.ok(freightLocation(world, "harbor"));
  assert.equal(freightLocation(world, "unknown"), undefined);
  assert.equal(findNodeFreightRoute(world, { ...request, destination_node_id: "unknown" }).reason, "unregistered_location");
  delete world.transport_links.first;
  assert.equal(findNodeFreightRoute(world, { ...request, destination_node_id: "A-East" }).reason, "no_connected_route");
  assert.equal(findNodeFreightRoute(world, { ...request, destination_node_id: "A-West" }).route.legs.length, 0);
  world.transport_links.second.to_node_id = "unknown";
  assert.throws(() => validateOpening(world), /引用无效地点/);
});

test("实际调拨经两段延时通道逐段交接，末段费用在跨月续运时解付", async () => {
  const world = freightFixture();
  world.actors.recipient = actor("recipient", "offmap", { node_id: "harbor" });
  world.actors.freighter = actor("freighter", "A-West", { node_id: "A-East" });
  world.transport_links.second.carrier_org_id = "freighter";
  world.transport_links.second.unit_freight_cost = 2;
  world.mandates.second.agent_id = "freighter";
  world.mandates.move = mandate("move", "carrier", "transfer_inventory", "carrier");
  const command = {
    cmd_id: "ship", source_ruling_id: "ship", source_type: "seat_item", apply_phase: "stage4_logistics", quantity_policy: "strict",
    authority_claim: { seat_id: "seat", operator_id: "op", principal_id: "principal", actor_id: "carrier",
      mandate_id: "move", target_id: "carrier", effective_tick: 1 },
    op_type: "TransferInventory", payload: { recipient: "recipient", good: "steel", qty: 2 },
  };
  const options = { economy_version: "dynamic-market-v2", months: 1, start_date: "1936-01-01",
    authority: { seats: { seat: { operator_id: "op", actor_ids: ["carrier"] } } } };
  const first = await simulateTurn(world, { ...options, commands: [command] });
  const [batch] = first.snapshot.transport_links.first.in_transit;
  assert.equal(batch.owner_id, "recipient");
  assert.equal(batch.eta_tick, 3);
  assert.deepEqual(batch.journey.current_holding_location, { kind: "link", id: "first" });
  assert.equal(first.snapshot.actors.freighter.cash, 0);
  assert.equal(first.snapshot.actors[batch.journey.charges[0].escrow_id].cash, 4);

  const second = await simulateTurn(first.snapshot, { ...options, start_date: "1936-02-01" });
  assert.deepEqual(second, await simulateTurn(first.snapshot, { ...options, start_date: "1936-02-01" }));
  assert.equal(second.snapshot.transport_links.first.in_transit.length, 0);
  assert.equal(second.snapshot.transport_links.second.in_transit[0].batch_id, batch.batch_id);
  assert.equal(second.snapshot.actors.freighter.cash, 4);
  assert.equal(second.snapshot.actors.recipient.inventory.steel, undefined);
  const third = await simulateTurn(second.snapshot, { ...options, start_date: "1936-03-01" });
  assert.equal(third.snapshot.transport_links.second.in_transit.length, 0);
  assert.equal(third.snapshot.actors.recipient.inventory.steel, 2);
  assert.equal(third.snapshot.actors.recipient.location_inventory_qty.harbor.inventory.steel, 2);
  assert.deepEqual(third.logistics.arrivals.map(row => row.batch_id), [batch.batch_id]);
  assert.equal(third.conservation.flow_err, 0);
  assert.equal(third.conservation.actor_cf_err, 0);

  const blocked = structuredClone(first.snapshot);
  blocked.mandates.second.active = false;
  const returned = await simulateTurn(blocked, { ...options, start_date: "1936-02-01" });
  const [waiting] = returned.snapshot.transport_links.first.in_transit;
  assert.equal(waiting.status, "stranded");
  assert.equal(waiting.owner_id, "recipient");
  assert.deepEqual(waiting.journey.current_holding_location, { kind: "node", id: "A-East" });
  assert.equal(returned.snapshot.actors.carrier.cash, world.actors.carrier.cash);
  assert.equal(returned.snapshot.actors.freighter.cash, 0);
  assert.equal(returned.conservation.flow_err, 0);
});

test("中转港按卸货和装货两个作业各扣一次，不能把同池额度重复出售", async () => {
  const world = freightFixture();
  world.economy_month = 1;
  world.overlay.infrastructure = { schema_version: 1, facilities: { port: {
    id: "port", name: "换装港", kind: "port", province_ids: [5], link_ids: ["first", "second"],
    revisions: [{ evidence: "confirmed", source: "测试装卸台账", version: 1, effective_from_month: 1, rated_capacity: 4, condition: 1 }],
  } } };
  world.transport_links.first.unload_facility_id = "port";
  world.transport_links.second.load_facility_id = "port";
  world.actors.recipient = actor("recipient", "offmap", { node_id: "harbor" });
  validateOpening(world);
  const first = new SeasonLogistics(world, [], "net_margin");
  assert.equal(first.transferStock(world.actors.carrier, world.actors.recipient, "steel", 3, "inventory", "inventory"), 2);
  assert.equal(first.transferStock(world.actors.carrier, world.actors.recipient, "steel", 1, "inventory", "inventory"), 0);
  assert.equal(world.actors.carrier.inventory.steel, 1);
  const next = await simulateTurn(world, { economy_version: "dynamic-market-v2", months: 1, start_date: "1936-02-01" });
  assert.deepEqual(next.logistics.facility_loads.map(row => [row.load, row.operation_id]), [
    [2, "TR-1-1/first/unload"], [2, "TR-1-1/second/load"],
  ]);
  assert.equal(next.snapshot.transport_links.first.in_transit.length, 0);
  assert.equal(next.snapshot.transport_links.second.in_transit.length, 1);
  assert.equal(next.conservation.flow_err, 0);
});

test("总部改划只迁移当地仓库存账，异地仓独立保留", () => {
  const world = freightFixture();
  world.actors.carrier.location_inventory_qty = { "A-West": { inventory: { steel: 1 } }, "A-East": { inventory: { steel: 2 } } };
  const before = takeBalances(world);
  const journal = [];
  world.overlay.province_controls[1].controller_id = "C";
  world.overlay.province_controls[1].market_zone_id = "C";
  applyProvinceMarkets(world, journal, true);
  assert.equal(world.actors.carrier.market_zone_id, "C");
  assert.equal(world.nodes["A-East"].market_zone_id, "A-West");
  assert.deepEqual(journal.filter(row => row.category === "transfer").map(row => [row.from_zone, row.to_zone, row.qty]), [
    ["A-West", "C", 1], ["A-West", "C", 1], ["A-West", "C", 2],
  ]);
  assert.equal(verifyTurn(world, before, journal).zone_flow_err, 0);
});

test("实体市场同区买卖不从无联接空仓绕行", () => {
  const world = freightFixture();
  world.economy_month = 1;
  world.actors.resident = actor("resident", "A-West", { node_id: "A-East", cash: 100 });
  const offers = [{ seller_id: "carrier", good_id: "steel", qty: 2, quote: 1 }];
  const bids = [{ buyer_id: "resident", good_id: "steel", desired_qty: 2, max_price: 50, budget: 100,
    purpose: "采购", intent_seq: 0, priority_tier: 1, restock_within_ticks: 1 }];
  const tested = new SeasonLogistics(world, [], "net_margin");
  assert.equal(tested.previewClear(offers, bids).dispatches[0].journey.legs[0].link_id, "first");
  assert.equal(world.transport_links.first.in_transit.length, 0);
  world.actors.carrier.location_inventory_qty = { "A-East": { inventory: { steel: 3 } } };
  assert.deepEqual(tested.previewClear(offers, bids).dispatches, []);
  assert.equal(tested.localPurchases.length, 0);
});

test("未来首程占用后月运力和原仓现货，改划失权时整笔释放", async () => {
  const world = freightFixture();
  delete world.units.steel;
  world.economy_month = 1;
  world.actors.recipient = actor("recipient", "offmap", { node_id: "harbor" });
  world.actors.freighter = actor("freighter", "A-West", { node_id: "A-East" });
  world.transport_links.first.phys_capacity = 2;
  world.transport_links.second.carrier_org_id = "freighter";
  world.transport_links.second.unit_freight_cost = 2;
  world.mandates.second.agent_id = "freighter";
  const before = takeBalances(world);
  const journal = [];
  const first = new SeasonLogistics(world, journal, "net_margin", true);
  const booking = { earliest: 2, latest: 4, mandate_id: null };
  assert.equal(first.transferStock(world.actors.carrier, world.actors.recipient, "steel", 2, "inventory", "inventory", undefined, booking), 2);
  assert.equal(first.transferStock(world.actors.carrier, world.actors.recipient, "steel", 1, "inventory", "inventory", undefined, booking), 0);
  const [reservation] = Object.values(world.freight_reservations);
  assert.equal(reservation.batch.owner_id, "carrier");
  assert.equal(world.actors.carrier.inventory.steel, 1);
  assert.equal(first.result.dispatches.length, 0);
  assert.deepEqual(first.result.facility_loads ?? [], []);
  assert.equal(verifyTurn(world, before, journal).zone_flow_err, 0);

  world.overlay.province_controls[1].controller_id = "C";
  world.overlay.province_controls[1].market_zone_id = "C";
  const next = await simulateTurn(world, { economy_version: "dynamic-market-v2", start_date: "1936-02-01", months: 1 });
  assert.equal(next.snapshot.freight_reservations, undefined);
  assert.equal(next.snapshot.actors.carrier.inventory.steel, 3);
  assert.equal(next.snapshot.actors.carrier.cash, 50);
  assert.equal(next.snapshot.actors.freighter.cash, 0);
  assert.deepEqual(next.logistics.journey_events.map(event => [event.kind, event.reason]), [["reservation_cancelled", "invalidated"]]);
  assert.equal(next.conservation.zone_flow_err, 0);
});

test("市场预约试算隔离，远期买卖在实际发运才结清货款并转移货权", async () => {
  const world = freightFixture();
  world.economy_month = 1;
  world.actors.buyer = actor("buyer", "A-West", { node_id: "A-East", cash: 10 });
  world.overlay.infrastructure = { schema_version: 1, facilities: { first: {
    id: "first", name: "出库闸口", kind: "hub", province_ids: [1], link_ids: ["first"],
    revisions: [
      { evidence: "confirmed", source: "闸口时窗", version: 1, effective_from_month: 1, rated_capacity: 3, condition: 0 },
      { evidence: "confirmed", source: "闸口时窗", version: 2, effective_from_month: 2, rated_capacity: 3, condition: 1 },
    ],
  } } };
  const offers = [{ seller_id: "carrier", good_id: "steel", qty: 2, quote: 2 }];
  const bids = [{ buyer_id: "buyer", good_id: "steel", desired_qty: 2, max_price: 10, budget: 10,
    purpose: "补库", intent_seq: 0, priority_tier: 1, restock_within_ticks: 2 }];
  const before = structuredClone(world);
  const first = new SeasonLogistics(world, [], "net_margin");
  assert.equal(first.previewClear(offers, bids).reservations[0].departure_month, 2);
  assert.deepEqual(world, before);
  first.clear(offers, bids);
  assert.equal(world.actors.carrier.cash, 50);
  assert.equal(world.actors.buyer.cash, 6);
  assert.equal(Object.values(world.freight_reservations)[0].batch.owner_id, "carrier");
  const second = await simulateTurn(world, { economy_version: "dynamic-market-v2", start_date: "1936-02-01", months: 1 });
  assert.equal(second.snapshot.actors.carrier.cash, 54);
  assert.equal(second.snapshot.transport_links.first.in_transit[0].owner_id, "buyer");
  assert.equal(second.conservation.actor_cf_err, 0);
});

test("跨币种托管取消退回已兑换币种，保留已发生的换汇", () => {
  const world = freightFixture();
  world.economy_month = 1;
  world.actors.recipient = actor("recipient", "offmap", { node_id: "harbor", cash: 20 });
  world.actors.freighter = actor("freighter", "A-West", { node_id: "A-East" });
  world.actors.dollars = actor("dollars", "A-West", { org_kind: "fx_reserve" });
  world.actors.pounds = actor("pounds", "offmap", { node_id: "harbor", org_kind: "fx_reserve", cash: 100 });
  for (const account of Object.values(world.actors)) account.currency = ["freighter", "pounds"].includes(account.id) ? "GBP" : "USD";
  for (const market of Object.values(world.market_zones)) market.currency = "USD";
  world.monetary = {
    version: "fixed-v1", reference_currency: "USD", reserves: { USD: "dollars", GBP: "pounds" },
    currencies: { USD: { name: "USD", decimals: 2, opening_rate: 1 }, GBP: { name: "GBP", decimals: 2, opening_rate: 2 } },
    rates: { USD: { rate: 1, version: "1", effective_date: "1936-01-01", source: "测试" },
      GBP: { rate: 2, version: "1", effective_date: "1936-01-01", source: "测试" } },
  };
  world.transport_links.second.carrier_org_id = "freighter";
  world.transport_links.second.unit_freight_cost = 2;
  world.mandates.second.agent_id = "freighter";
  const opening = takeBalances(world);
  const journal = [];
  const booking = { earliest: 2, latest: 4, mandate_id: null };
  const start = new SeasonLogistics(world, journal, "net_margin");
  assert.equal(start.transferStock(world.actors.carrier, world.actors.recipient, "steel", 2, "inventory", "inventory", undefined, booking), 2);
  assert.equal(world.actors.carrier.cash, 42);
  assert.equal(world.actors.freighter.cash, 0);
  assert.equal(world.actors.dollars.cash, 8);
  assert.equal(world.actors.pounds.cash, 96);
  const [existing] = Object.keys(world.freight_reservations);
  const shadow = start.previewClear([{ seller_id: "carrier", good_id: "steel", qty: 1, quote: 1 }], [{
    buyer_id: "recipient", good_id: "steel", desired_qty: 1, max_price: 20, budget: 20,
    purpose: "补库", intent_seq: 0, priority_tier: 1, restock_within_ticks: 2,
  }]);
  assert.notEqual(shadow.dispatches[0].batch_id, existing);
  assert.equal(world.actors.recipient.cash, 20);
  world.mandates.second.active = false;
  world.economy_month = 2;
  const next = new SeasonLogistics(world, journal, "net_margin");
  next.arrive();
  assert.equal(world.freight_reservations, undefined);
  assert.equal(world.actors.carrier.cash, 42);
  assert.equal(world.actors.carrier.cash_by_currency.GBP, 4);
  assert.equal(world.actors.carrier.inventory.steel, 3);
  assert.equal(world.actors.freighter.cash, 0);
  assert.equal(verifyTurn(world, opening, journal).actor_cf_err, 0);
});
