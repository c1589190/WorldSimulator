import assert from "node:assert/strict";
import { test } from "node:test";
import { activeTransportCommitments, findNodeFreightRoute, simulateTurn, transportWindows } from "../dist/index.js";
import { SeasonLogistics } from "../dist/logistics.js";
import { validateOpening } from "../dist/validate.js";
import { actor, mandate, pop } from "./fixtures.mjs";
import { date, waterWorld } from "./waterborne-fixture.mjs";

const rules = { economy_version: "dynamic-market-v2", months: 1, start_date: "1936-01-01",
  authority: { seats: { shipper: { operator_id: "test", actor_ids: ["seller", "fleet"] } } } };


function command(tick, id, op_type, payload, agent, mandate, apply_phase) {
  return { cmd_id: id, source_type: "seat_item", source_ruling_id: id, op_type, payload, apply_phase,
    quantity_policy: "strict", authority_claim: { seat_id: "shipper", operator_id: "test", principal_id: "principal",
      actor_id: agent, mandate_id: mandate, target_id: agent, effective_tick: tick } };
}

function ship(world, qty, id = "ship", destination = "buyer", tick = world.tick + 1) {
  return command(tick, id, "TransferInventory", { recipient: destination, good: "grain", qty,
    latest_arrival_month: 4 }, "seller", "send", "stage4_logistics");
}

test("按日排船的内河、远洋和跨月陆运沿同一货批接续", async () => {
  const world = waterWorld();
  validateOpening(world);
  const quote = { origin_node_id: "A", destination_node_id: "D", earliest_month: 1, latest_month: 4, minimum_load: 6 };
  const route = findNodeFreightRoute(world, quote, world.actors.seller).route;
  assert.deepEqual(route.legs.map(leg => [leg.voyage_id ?? leg.link_id, leg.arrival_month]), [["river-1", 1], ["ocean-1", 2], ["rail", 3]]);
  assert.ok(Math.abs(route.cost - 7 / 3) < 1e-10);
  const before = structuredClone(world);
  const first = await simulateTurn(world, { ...rules, commands: [ship(world, 6)] });
  assert.deepEqual(world, before);
  assert.equal(first.snapshot.waterborne.voyages["river-1"].stage, "arrived");
  assert.equal(first.snapshot.waterborne.voyages["ocean-1"].stage, "sailing");
  assert.equal(first.snapshot.waterborne.vessels.ocean.port_node_id, null);
  assert.equal(first.snapshot.actors.fleet.inventory.fuel, 5);
  assert.equal(first.snapshot.actors.fleet.cash, 62);
  assert.equal(first.snapshot.actors["port/A"].cash, 1);
  assert.equal(first.snapshot.actors["port/B"].cash, 1);
  assert.equal(first.snapshot.transport_links.ocean.in_transit[0].owner_id, "buyer");
  assert.equal(first.snapshot.actors.buyer.inventory.grain, undefined);
  assert.equal(first.logistics.facility_loads.filter(row => row.facility_id === "B").reduce((sum, row) => sum + row.load, 0), 12);
  assert.deepEqual(first.logistics.voyage_events.map(row => [row.voyage_id, row.kind, row.fuel_qty]), [
    ["river-1", "departed", 2], ["river-1", "arrived", undefined], ["ocean-1", "departed", 3],
  ]);
  const second = await simulateTurn(first.snapshot, { ...rules, start_date: "1936-02-01" });
  assert.equal(second.snapshot.waterborne.vessels.ocean.port_node_id, "C");
  assert.equal(second.snapshot.transport_links.rail.in_transit[0].batch_id, first.snapshot.transport_links.ocean.in_transit[0].batch_id);
  const third = await simulateTurn(second.snapshot, { ...rules, start_date: "1936-03-01" });
  assert.equal(third.snapshot.actors.buyer.inventory.grain, 6);
  assert.equal(third.conservation.flow_err, 0);
  assert.equal(third.conservation.actor_cf_err, 0);
  assert.deepEqual(second, await simulateTurn(structuredClone(first.snapshot), { ...rules, start_date: "1936-02-01" }));
});

test("运输记录版本冻结，跨月在途装卸按各自窗口对账", async () => {
  const world = waterWorld();
  const commands = [ship(world, 6)];
  const oldOptions = { ...rules, commands, recordRouteFlows: true };
  const legacy = await simulateTurn(world, oldOptions);
  assert.deepEqual(await simulateTurn(world, { ...oldOptions, transport_record_version: 1 }), legacy);
  const v2 = await simulateTurn(world, { ...oldOptions, transport_record_version: 2 });
  assert.deepEqual(v2.snapshot, legacy.snapshot);
  const windows = transportWindows(v2.logistics.transport_operations, v2.logistics.transport_commitments);
  assert.deepEqual(windows.filter(row => row.resource === "facility" && row.resource_id === "B").map(row =>
    [row.month, row.used, row.reserved, row.remaining]), [[1, 12, 0, 0]]);
  assert.deepEqual(windows.filter(row => row.resource === "facility" && row.resource_id === "C").map(row =>
    [row.month, row.used, row.reserved]), [[2, 0, 6]]);
  const next = await simulateTurn(v2.snapshot, { ...rules, start_date: "1936-02-01", transport_record_version: 2 });
  assert.deepEqual(transportWindows(next.logistics.transport_operations, next.logistics.transport_commitments)
    .filter(row => row.resource === "facility" && row.resource_id === "C").map(row => [row.month, row.used, row.reserved]), [[2, 6, 0]]);
  await assert.rejects(simulateTurn(world, { ...oldOptions, transport_record_version: 3 }), /未知运输记录版本/u);
});

test("延期读数在确认为新窗口前不占用同窗共享设施", async () => {
  const world = waterWorld();
  const first = await simulateTurn(world, { ...rules, commands: [ship(world, 6)], transport_record_version: 2 });
  const next = structuredClone(first.snapshot);
  const [batch] = next.transport_links.ocean.in_transit;
  const journey = batch.journey;
  const leg = journey.legs.at(-1);
  next.transport_links.sibling = { ...next.transport_links.rail, id: "sibling", in_transit: [] };
  next.overlay.infrastructure.facilities.bridge = { id: "bridge", name: "测试共享桥", kind: "bridge",
    province_ids: [3, 4], link_ids: ["rail", "sibling"],
    revisions: [{ evidence: "confirmed", source: "测试观测", version: 1, effective_from_month: 1, rated_capacity: 9, condition: 1 }] };
  journey.legs.push({ ...leg, link_id: "sibling" });
  journey.awaiting_instruction = true;
  const initial = activeTransportCommitments(next, 2);
  assert.equal(initial.pending.filter(row => row.resource_id === "bridge").length, 1);
  assert.equal(initial.pending.find(row => row.resource_id === "bridge").month, 2);
  assert.ok(initial.reserved.every(row => row.resource_id !== "bridge"));
  delete journey.awaiting_instruction;
  for (const item of journey.legs.slice(journey.next_leg)) {
    item.departure_month = 3;
    item.arrival_month = 4;
  }
  const accepted = activeTransportCommitments(next, 2);
  assert.deepEqual(accepted.reserved.filter(row => row.resource_id === "bridge").map(row => [row.month, row.amount]), [[3, 6]]);
  assert.equal(accepted.pending.find(row => row.resource_id === "bridge"), undefined);
});

test("跨月部队收货只进入指定分仓，代理库存及同地其他部队互不串账", async () => {
  const world = waterWorld();
  world.actors.buyer.inventory.grain = 2;
  world.actors.cohort = pop("cohort", "D", { T0: 2 });
  world.actors.cohort.alloc_military.T0 = 2;
  world.actors.cohort.alloc_idle_domestic.T0 = 0;
  for (const id of ["first", "second"]) {
    world.military_forces[id] = { id, name: id, country_id: "nation", owner_org_id: "buyer", branch: "land",
      pop_id: "cohort", skill_tier: "T0", headcount: 1, equipment_stock: {}, province_id: 4,
      supply_requirements: { grain: { fixed: 4 } } };
  }
  const order = ship(world, 6);
  order.payload.to_force_id = "first";
  const config = { ...rules, unit_supply: "accounted", transport_record_version: 2 };
  const first = await simulateTurn(world, { ...config, commands: [order] });
  assert.deepEqual(first.logistics.unit_supply.map(row => [row.force_id, row.received, row.shortage]), [["first", 0, 4], ["second", 0, 4]]);
  assert.equal(first.snapshot.transport_links.ocean.in_transit[0].journey.destination_node_id, "D");
  const second = await simulateTurn(first.snapshot, { ...config, start_date: "1936-02-01" });
  const third = await simulateTurn(second.snapshot, { ...config, start_date: "1936-03-01" });
  assert.deepEqual(third.logistics.unit_supply.map(row => [row.force_id, row.received, row.consumed, row.shortage, row.closing]),
    [["first", 6, 4, 0, 2], ["second", 0, 0, 4, 0]]);
  assert.equal(third.snapshot.actors.buyer.inventory.grain, 2);
  assert.equal(third.snapshot.actors.buyer.unit_supply_stock.first.D.quantities.grain, 2);
  assert.equal(third.conservation.flow_err, 0);
  assert.equal(third.conservation.zone_flow_err, 0);
  assert.deepEqual(third, await simulateTurn(second.snapshot, { ...config, start_date: "1936-03-01" }));
  const moved = structuredClone(second.snapshot);
  moved.military_forces.first.province_id = 3;
  const relocated = await simulateTurn(moved, { ...config, start_date: "1936-03-01" });
  assert.equal(relocated.snapshot.actors.buyer.unit_supply_stock.first.D.quantities.grain, 6);
  assert.equal(relocated.logistics.unit_supply[0].shortage, 4);
  assert.equal(relocated.logistics.supply_receipts[0].node_id, "D");
  assert.equal(relocated.conservation.zone_flow_err, 0);
  const closed = structuredClone(first.snapshot);
  const revisions = closed.overlay.infrastructure.facilities.C.revisions;
  revisions.push({ ...revisions[0], version: 2, effective_from_month: 2, condition: 0 },
    { ...revisions[0], version: 3, effective_from_month: 3 });
  const stalled = await simulateTurn(closed, { ...config, start_date: "1936-02-01" });
  const shifted = structuredClone(stalled.snapshot);
  shifted.military_forces.first.province_id = 3;
  const batch_id = shifted.transport_links.ocean.in_transit[0].batch_id;
  const redirect = command(3, "redirect", "RedirectUnitSupply", { batch_id, to_node_id: "C", latest_arrival_month: 3 },
    "seller", "send", "stage4_logistics");
  const redirected = await simulateTurn(shifted, { ...config, start_date: "1936-03-01", commands: [redirect] });
  assert.equal(redirected.logistics.supply_receipts[0].reference, batch_id);
  assert.equal(redirected.logistics.supply_receipts[0].node_id, "C");
  assert.equal(redirected.receipts[0].details.previous_destination_id, "D");
  assert.equal(redirected.snapshot.actors.buyer.unit_supply_stock.first.C.quantities.grain, 2);
  assert.equal(redirected.conservation.flow_err, 0);
  assert.equal(redirected.conservation.zone_flow_err, 0);
});

test("同泊位沿海和内河班次竞争，沿海顺延到次日并按实际航次收费", async () => {
  const world = waterWorld();
  world.actors.coastBuyer = actor("coastBuyer", "E");
  const first = await simulateTurn(world, { ...rules, commands: [ship(world, 6), ship(world, 3, "coast-ship", "coastBuyer")] });
  assert.equal(first.snapshot.waterborne.voyages["coast-1"].stage, "candidate");
  assert.equal(first.snapshot.waterborne.voyages["coast-2"].actual_departure_day, date("1936-01-05"));
  assert.equal(first.snapshot.actors.coastBuyer.inventory.grain, 3);
  assert.equal(first.snapshot.actors.fleet.inventory.fuel, 3);
  assert.equal(first.conservation.zone_flow_err, 0);
  world.overlay.infrastructure.facilities.A.revisions[0].rated_capacity = 6;
  await assert.rejects(simulateTurn(world, { ...rules, commands: [
    ship(world, 6), ship(world, 3, "coast-ship", "coastBuyer"),
  ] }), { code: "insufficient_quantity", commandId: "coast-ship" });
});

test("同一航次两批仅锁一组资源，撤掉一批后截载不足则全额退回", async () => {
  const world = waterWorld();
  world.actors.near = actor("near", "B");
  const river = world.waterborne.voyages["river-1"];
  river.departure_day = date("1936-02-05");
  river.minimum_load = 5;
  world.waterborne.vessels.river.waters.push("coastal");
  world.waterborne.voyages["coast-1"].vessel_id = "river";
  world.waterborne.voyages["coast-1"].departure_day = river.departure_day;
  const booked = await simulateTurn(world, { ...rules, commands: [ship(world, 3, "one", "near"), ship(world, 3, "two", "near")] });
  const bookings = Object.keys(booked.snapshot.freight_reservations);
  assert.equal(bookings.length, 2);
  const plan = activeTransportCommitments(booked.snapshot, 1);
  assert.equal(plan.pending.length, 0);
  assert.ok(plan.reserved.some(row => row.resource === "berth" && row.resource_id === "A" && row.month === 2));
  assert.equal(plan.reserved.filter(row => row.resource === "voyage").reduce((total, row) => total + row.amount, 0), 6);
  const deniedConflict = findNodeFreightRoute(structuredClone(booked.snapshot), {
    origin_node_id: "A", destination_node_id: "E", earliest_month: 2, latest_month: 2,
  }, booked.snapshot.actors.seller);
  assert.equal(deniedConflict.reason, "no_connected_route");
  assert.equal(booked.snapshot.actors.fleet.inventory.fuel, 8);
  assert.equal(booked.snapshot.actors["port/A"].cash, 0);
  assert.equal(booked.snapshot.waterborne.voyages["river-1"].commitment.accounts.length, 1);
  const logistics = new SeasonLogistics(structuredClone(booked.snapshot), [], "net_margin");
  assert.equal(logistics.previewClear([{ seller_id: "seller", good_id: "grain", qty: 1, quote: 1 }], [{
    buyer_id: "near", good_id: "grain", desired_qty: 1, max_price: 50, budget: 50, purpose: "补库", intent_seq: 0,
    priority_tier: 1, restock_within_ticks: 2,
  }]).reservations, undefined);
  const cancelled = await simulateTurn(booked.snapshot, { ...rules, start_date: "1936-02-01",
    commands: [command(2, "recall", "CancelFreightReservation", { reservation_id: bookings[0] }, "seller", "cancel", "pre_stage1")] });
  assert.equal(cancelled.snapshot.waterborne.voyages["river-1"].outcome, "underloaded");
  assert.equal(cancelled.snapshot.actors.fleet.inventory.fuel, 10);
  assert.equal(cancelled.snapshot.actors.seller.inventory.grain, 10);
  assert.equal(cancelled.snapshot.actors.seller.cash, 100);
  assert.equal(cancelled.snapshot.actors.fleet.cash, 50);
  assert.equal(cancelled.snapshot.actors["port/A"].cash, 0);
  assert.equal(cancelled.snapshot.actors.near.inventory.grain, undefined);
  assert.deepEqual(activeTransportCommitments(cancelled.snapshot, 2), { reserved: [], pending: [] });
  assert.ok(!cancelled.logistics.facility_loads);
  assert.equal(cancelled.conservation.zone_flow_err, 0);
});

test("网络补给和民用订单共用干线，再把各批交割到实际驻地", async () => {
  const world = waterWorld();
  world.actors.cohort = pop("cohort", "D", { T0: 2 });
  world.actors.cohort.alloc_military.T0 = 2;
  world.actors.cohort.alloc_idle_domestic.T0 = 0;
  for (const [id, province_id] of [["forward", 3], ["rear", 4]]) {
    world.military_forces[id] = { id, name: id, country_id: "nation", owner_org_id: "buyer", branch: "land",
      pop_id: "cohort", skill_tier: "T0", headcount: 1, equipment_stock: {}, province_id,
      supply_requirements: { grain: { fixed: 3 } } };
  }
  validateOpening(world);
  const forward = ship(world, 2, "a-forward");
  Object.assign(forward.payload, { to_force_id: "forward", to_node_id: "C" });
  const rear = ship(world, 2, "b-rear");
  rear.payload.to_force_id = "rear";
  const civilian = { ...ship(world, 4, "c-civilian"), quantity_policy: "best_effort" };
  const config = { ...rules, unit_supply: "network-v1", transport_record_version: 2 };
  const first = await simulateTurn(world, { ...config, commands: [forward, rear, civilian] });
  assert.deepEqual(first.logistics.dispatches.map(batch => batch.qty), [2, 2, 2]);
  assert.equal(first.logistics.transport_operations.filter(row => row.resource_id === "river" && row.operation === "departure")
    .reduce((total, row) => total + row.amount, 0), 6);
  assert.deepEqual(first.logistics.unit_supply.map(row => [row.province_id, row.shortage]), [[3, 3], [4, 3]]);
  const second = await simulateTurn(first.snapshot, { ...config, start_date: "1936-02-01" });
  assert.deepEqual(second.logistics.supply_receipts.map(row => [row.node_id, row.province_id, row.month, row.qty]), [["C", 3, 2, 2]]);
  const third = await simulateTurn(second.snapshot, { ...config, start_date: "1936-03-01" });
  assert.deepEqual(third.logistics.supply_receipts.map(row => [row.node_id, row.province_id, row.month, row.qty]), [["D", 4, 3, 2]]);
  assert.deepEqual(third.logistics.unit_supply.map(row => [row.force_id, row.consumed, row.shortage]), [["forward", 0, 3], ["rear", 2, 1]]);
  assert.equal(third.snapshot.actors.buyer.inventory.grain, 2);
  for (const preview of [first, second, third]) {
    assert.equal(preview.conservation.zone_flow_err, 0);
    assert.ok(preview.conservation.actor_cf_err < 1e-7);
  }
  assert.deepEqual(third, await simulateTurn(second.snapshot, { ...config, start_date: "1936-03-01" }));
  const noLink = structuredClone(world);
  noLink.mandates.rail.active = false;
  const shortage = await simulateTurn(noLink, { ...config, commands: [{ ...rear, quantity_policy: "best_effort" }] });
  assert.equal(shortage.logistics.dispatches.length, 0);
  assert.equal(shortage.logistics.unit_supply[1].shortage, 3);
  assert.equal(shortage.snapshot.actors.seller.inventory.grain, 10);
  const noFunds = structuredClone(world);
  noFunds.actors.seller.cash = 0;
  await assert.rejects(simulateTurn(noFunds, { ...config, commands: [rear] }), { code: "insufficient_quantity" });
  const noAnchor = structuredClone(world);
  noAnchor.nodes.unregistered = { ...noAnchor.nodes.D, id: "unregistered" };
  delete noAnchor.nodes.unregistered.freight_location;
  await assert.rejects(simulateTurn(noAnchor, { ...config,
    commands: [{ ...rear, payload: { ...rear.payload, to_node_id: "unregistered" } }] }), { code: "invalid_input" });
  const moving = structuredClone(world);
  moving.mandates.move = mandate("move", "rear", "move_force", "buyer");
  const move = command(1, "move", "MoveForce", { province_id: 3 }, "buyer", "move", "post_stage6");
  move.authority_claim.target_id = "rear";
  const adjacency = [[2, 5], [1, 3], [2, 4], [3], [1]];
  const result = await simulateTurn(moving, { ...config, commands: [move], authority: {
    seats: { shipper: { operator_id: "test", actor_ids: ["buyer"] } },
  }, substrate: { provinces: adjacency.map((neighbor_ids, index) => ({ id: index + 1, kind: "land", neighbor_ids })), railways: [] } });
  assert.equal(result.snapshot.military_forces.rear.province_id, 3);
  const payment = result.logistics.unit_supply.find(row => row.force_id === "rear");
  assert.deepEqual([payment.province_id, payment.received, payment.shortage], [4, 0, 3]);
});

test("中转未达截载量时，原有货权和港存保留，后程费用与燃料释放", async () => {
  const world = waterWorld();
  world.waterborne.storage = { B: 6 };
  world.waterborne.voyages["ocean-1"].minimum_load = 5;
  const result = await simulateTurn(world, { ...rules, commands: [ship(world, 3)] });
  const [cargo] = result.snapshot.transport_links.river.in_transit;
  assert.equal(cargo.owner_id, "buyer");
  assert.deepEqual(cargo.journey.current_holding_location, { kind: "node", id: "B" });
  assert.equal(cargo.journey.awaiting_instruction, true);
  assert.equal(result.snapshot.waterborne.voyages["ocean-1"].outcome, "underloaded");
  assert.equal(result.snapshot.actors.fleet.inventory.fuel, 8);
  assert.equal(result.snapshot.actors["port/A"].cash, 1);
  assert.equal(result.snapshot.actors["port/B"].cash, 0);
  assert.equal(result.snapshot.actors.buyer.inventory.grain, undefined);
  assert.equal(result.conservation.actor_cf_err, 0);
});

test("到港临时关闭会保留船和货批至实际靠泊，错过铁路班次后停在真实港口", async () => {
  const world = waterWorld();
  world.transport_links.rail.unit_freight_cost = 1;
  const first = await simulateTurn(world, { ...rules, commands: [ship(world, 6)] });
  const closed = structuredClone(first.snapshot);
  const revisions = closed.overlay.infrastructure.facilities.C.revisions;
  revisions.push({ ...revisions[0], version: 2, effective_from_month: 2, condition: 0 },
    { ...revisions[0], version: 3, effective_from_month: 3 });
  const second = await simulateTurn(closed, { ...rules, start_date: "1936-02-01" });
  assert.equal(second.snapshot.waterborne.vessels.ocean.port_node_id, null);
  assert.equal(second.snapshot.transport_links.ocean.in_transit[0].journey.current_holding_location.kind, "link");
  assert.equal(second.snapshot.transport_links.ocean.in_transit[0].journey.awaiting_instruction, true);
  assert.equal(second.snapshot.transport_links.ocean.in_transit[0].journey.charges.length, 0);
  assert.equal(second.snapshot.actors.seller.cash, 86);
  const third = await simulateTurn(second.snapshot, { ...rules, start_date: "1936-03-01" });
  assert.equal(third.snapshot.waterborne.vessels.ocean.port_node_id, "C");
  assert.equal(third.snapshot.waterborne.voyages["ocean-1"].actual_arrival_day, date("1936-03-01"));
  const [cargo] = third.snapshot.transport_links.ocean.in_transit;
  assert.equal(cargo.journey.awaiting_instruction, true);
  assert.deepEqual(cargo.journey.current_holding_location, { kind: "node", id: "C" });
  assert.equal(third.snapshot.actors.buyer.inventory.grain, undefined);
});

test("获授权的空驶按同一航次消耗燃料和船期，途中不能重复订船", async () => {
  const world = waterWorld();
  const go = command(1, "empty", "CommitEmptyVoyage", { voyage_id: "coast-1" }, "fleet", "sail", "pre_stage1");
  const first = await simulateTurn(world, { ...rules, commands: [go] });
  assert.deepEqual(first.logistics.voyage_events.map(row => [row.kind, row.load, row.fuel_qty]), [
    ["departed", 0, 2], ["arrived", undefined, undefined],
  ]);
  assert.equal(first.snapshot.waterborne.vessels.coast.port_node_id, "E");
  assert.equal(first.snapshot.actors.fleet.inventory.fuel, 8);
  assert.equal(first.snapshot.actors["port/A"].cash, 1);
  assert.deepEqual(first.logistics.dispatches, []);
});

test("需预先换汇的港口费只在开航时支付，外汇不足时不发布货运预约", async () => {
  const world = waterWorld();
  world.waterborne.voyages["coast-1"].departure_day = date("1936-02-05");
  world.waterborne.voyages["coast-2"].departure_day = date("1936-02-07");
  world.actors.coastBuyer = actor("coastBuyer", "E");
  world.actors.dollars = actor("dollars", "A", { org_kind: "fx_reserve", cash: 100 });
  world.actors.pounds = actor("pounds", "A", { org_kind: "fx_reserve" });
  for (const account of Object.values(world.actors)) account.currency = ["port/A", "pounds"].includes(account.id) ? "GBP" : "USD";
  for (const market of Object.values(world.market_zones)) market.currency = "USD";
  world.monetary = {
    version: "fixed-v1", reference_currency: "USD", reserves: { USD: "dollars", GBP: "pounds" },
    currencies: { USD: { name: "USD", decimals: 2, opening_rate: 1 }, GBP: { name: "GBP", decimals: 2, opening_rate: 2 } },
    rates: { USD: { rate: 1, version: "1", effective_date: "1936-01-01", source: "测试" },
      GBP: { rate: 2, version: "1", effective_date: "1936-01-01", source: "测试" } },
  };
  const options = { ...rules, policies: { fx_market: { regime: "fixed" } }, commands: [ship(world, 3, "coast", "coastBuyer")] };
  await assert.rejects(simulateTurn(world, options), { code: "insufficient_quantity", commandId: "coast" });
  assert.equal(world.actors.fleet.inventory.fuel, 10);
  world.actors.pounds.cash = 10;
  const booked = await simulateTurn(world, options);
  const voyage = booked.snapshot.waterborne.voyages["coast-1"];
  assert.equal(voyage.stage, "committed");
  assert.equal(booked.snapshot.actors["port/A"].cash, 0);
  assert.equal(booked.snapshot.actors[voyage.commitment.accounts[0]].cash, 1);
  assert.equal(booked.snapshot.actors[voyage.commitment.accounts[0]].currency, "GBP");
  const sent = await simulateTurn(booked.snapshot, { ...rules, policies: options.policies, start_date: "1936-02-01" });
  assert.equal(sent.snapshot.actors["port/A"].cash, 1);
  assert.equal(sent.snapshot.actors.coastBuyer.inventory.grain, 3);
  assert.equal(sent.conservation["cash_err/GBP"], 0);
  assert.equal(sent.conservation["cash_err/USD"], 0);
});
