import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { newWorld } from "@worldsim/core";
import { openReviewedFixture, publishFixtureDrafts } from "../../../scenarios/reviewed-fixture.mjs";
import { actor, commodity, link, mandate, node, zone } from "../../core/test/fixtures.mjs";
import { waterWorld } from "../../core/test/waterborne-fixture.mjs";
import { CampaignRuntime } from "../dist/index.js";

function opening() {
  const world = newWorld();
  world.freight_network = { schema_version: 1, markets: { warehouse: ["grain"] }, max_months: 4, max_legs: 4, max_search_states: 120 };
  for (const id of ["warehouse", "terminal", "destination"]) {
    world.market_zones[id] = zone(id, { grain: 1 }, "A");
    world.nodes[id] = { ...node(id, id, "A"), freight_location: { kind: "external_port", source: "测试登记" } };
  }
  world.commodities.grain = commodity("grain", "L1");
  world.actors.sender = actor("sender", "warehouse", { inventory: { grain: 5 }, cash: 50 });
  world.actors.carrier = actor("carrier", "terminal");
  world.actors.receiver = actor("receiver", "destination");
  world.mandates.book = mandate("book", "sender", "transfer_inventory", "sender");
  for (const [id, from, to] of [["first", "warehouse", "terminal"], ["second", "terminal", "destination"]]) {
    world.transport_links[id] = link(id, from, to, "carrier", {
      from_node_id: from, to_node_id: to, transit_delay: 1, unit_freight_cost: 1, phys_capacity: 3,
    });
    world.mandates[id] = mandate(id, id, "transit_pass", "carrier");
  }
  return world;
}

async function preview(runtime, host, branch, id, action) {
  const { round_id, turn } = runtime.prepareRound(host, branch, []);
  runtime.lockRoundBase(host, round_id);
  runtime.openIntake(host, round_id, new Date(Date.now() + 60000).toISOString());
  const actorId = action?.actor_id ?? "sender";
  const event = action && { actor_id: actorId, principal_id: actorId, operator_id: "fixture",
    op_type: action.op_type, target_id: actorId, effective_tick: turn, payload: action.payload };
  if (event) runtime.registerScenarioEvent(host, branch, id, event);
  runtime.freeze(host, branch);
  const { anchor } = runtime.adjudicationInput(host, branch);
  const commands = event ? [{
    cmd_id: id, source_ruling_id: id, source_type: "scenario_event", quantity_policy: "strict",
    op_type: event.op_type, payload: event.payload, apply_phase: action.apply_phase,
    authority_claim: { seat_id: null, mandate_id: null, actor_id: event.actor_id, principal_id: event.principal_id,
      operator_id: event.operator_id, target_id: event.target_id, effective_tick: event.effective_tick },
  }] : [];
  const rulings = event ? [{ ruling_id: id, source_type: "scenario_event", source_ref: id,
    outcome: "approved", authority_basis: "已登记剧本事件", evidence: "测试记录", command_ids: [id] }] : [];
  const candidate = { ...anchor, bundle_id: id, rules_version: "dynamic-market-v2", gm_mode: "human",
    frozen_submission_hashes: [], loaded_skills: [], commands, rulings };
  const result = await runtime.previewTurn(host, candidate);
  assert.equal(result.kind, "valid", JSON.stringify(result));
  return result;
}

test("货运预约持久化，发运与撤销支线重启后可分别重放并撤回", async t => {
  const directory = mkdtempSync(join(tmpdir(), "worldsim-freight-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const filename = join(directory, "campaign.sqlite");
  let runtime = new CampaignRuntime(filename);
  t.after(() => runtime.close());
  const host = runtime.initialize({
    seats: [{ seat_id: "shipper", tier: 2, actor_ids: ["sender"], mandate_ids: ["book"] }],
    scopes: [{ seat_id: "shipper", scope_id: "shipper", owned_actor_ids: ["sender"], allowed_query_views: ["logistics"], intel_channels: [] }],
    spectators_enabled: false, months_per_turn: 1,
  }, opening(), "1936-01-01");
  const seat = runtime.bindSeat(host, "main", "shipper", "fixture", "human").active_session_token;
  const root = runtime.worldView(host, "main");
  const bookingRound = openReviewedFixture(runtime, host, "main", new Date(Date.now() + 60000).toISOString(), ["shipper"]);
  runtime.submit(seat, { ...bookingRound, seat_id: "shipper", submission_id: "book",
    submission_status: "submitted", items: [{ item_id: "book", raw_order: "预订第二个月发运" }] });
  const [submission] = runtime.freeze(host, "main");
  const { anchor } = runtime.adjudicationInput(host, "main");
  const buyCapacity = { cmd_id: "book", source_ruling_id: "book", source_type: "seat_item", quantity_policy: "strict",
    op_type: "TransferInventory", apply_phase: "stage4_logistics", authority_claim: {
      seat_id: "shipper", mandate_id: "book", actor_id: "sender", principal_id: "principal",
      operator_id: "fixture", target_id: "sender", effective_tick: anchor.turn,
    },
    payload: { recipient: "receiver", good: "grain", qty: 3, earliest_departure_month: 2, latest_arrival_month: 4 },
  };
  const bookedPreview = await runtime.previewTurn(host, {
    ...anchor, bundle_id: "book", rules_version: "dynamic-market-v2", gm_mode: "human",
    frozen_submission_hashes: [submission.content_hash], loaded_skills: [], commands: [buyCapacity],
    rulings: [{ ruling_id: "book", source_type: "seat_item", source_ref: "book", outcome: "approved",
      authority_basis: "现有授权", evidence: "测试记录", command_ids: [buyCapacity.cmd_id] }],
  });
  assert.equal(bookedPreview.kind, "valid", JSON.stringify(bookedPreview));
  assert.deepEqual(runtime.worldView(host, "main"), root);
  assert.equal(bookedPreview.preview.logistics.dispatches.length, 0);
  assert.equal(bookedPreview.preview.logistics.reservations.length, 1);
  const booked = runtime.commitTurn(host, "main", bookedPreview.bundle_digest);
  const [reservation] = Object.values(booked.snapshot.freight_reservations);
  assert.equal(reservation.batch.owner_id, "sender");
  assert.equal(booked.snapshot.actors.sender.inventory.grain, 2);
  assert.equal(booked.snapshot.actors.sender.cash, 44);
  assert.equal(booked.snapshot.actors.carrier.cash, 0);
  assert.deepEqual(booked.snapshot.transport_links.first.in_transit, []);
  publishFixtureDrafts(runtime, host, "main");
  const [fact] = runtime.readReceipt(seat, booked.node_hash).facts;
  assert.deepEqual(fact.reservations, [{ batch_id: reservation.id, qty: 3, departure_month: 2, arrival_month: 4 }]);
  assert.equal(fact.shipments, undefined);
  runtime.close();

  runtime = new CampaignRuntime(filename);
  assert.deepEqual(runtime.worldView(host, "main"), booked);
  runtime.forkBranch(host, "cancel", booked.node_hash);
  const cancelPreview = await preview(runtime, host, "cancel", "cancel-booking", {
    op_type: "CancelFreightReservation", apply_phase: "pre_stage1", payload: { reservation_id: reservation.id },
  });
  const cancelled = runtime.commitTurn(host, "cancel", cancelPreview.bundle_digest);
  assert.equal(cancelled.snapshot.freight_reservations, undefined);
  assert.equal(cancelled.snapshot.actors.sender.cash, 50);
  assert.equal(cancelled.snapshot.actors.sender.inventory.grain, 5);
  assert.equal(cancelled.snapshot.actors.carrier.cash, 0);
  assert.ok(!Object.keys(cancelled.snapshot.actors).some(id => id.startsWith("FREIGHT-RESERVE/")));
  assert.deepEqual(runtime.worldView(host, "main"), booked);

  const sentPreview = await preview(runtime, host, "main", "sent");
  const sent = runtime.commitTurn(host, "main", sentPreview.bundle_digest);
  assert.equal(sent.snapshot.freight_reservations, undefined);
  assert.equal(sent.snapshot.transport_links.first.in_transit[0].owner_id, "receiver");
  assert.equal(sent.snapshot.actors.carrier.cash, 3);
  assert.equal(runtime.undoTurn(host, "main").node_hash, booked.node_hash);
  assert.equal(runtime.worldView(host, "main").snapshot.freight_reservations[reservation.id].batch.qty, 3);
  assert.equal(runtime.worldView(host, "cancel").node_hash, cancelled.node_hash);
  const resentPreview = await preview(runtime, host, "main", "sent-again");
  const resent = runtime.commitTurn(host, "main", resentPreview.bundle_digest);
  assert.equal(resent.state_hash, sent.state_hash);
  const linkedPreview = await preview(runtime, host, "main", "linked");
  const linked = runtime.commitTurn(host, "main", linkedPreview.bundle_digest);
  assert.equal(linked.snapshot.actors.carrier.cash, 6);
  const arrivedPreview = await preview(runtime, host, "main", "arrived");
  const arrived = runtime.commitTurn(host, "main", arrivedPreview.bundle_digest);
  assert.equal(arrived.snapshot.actors.receiver.inventory.grain, 3);
  assert.deepEqual((await runtime.replay(host, "main")).map(row => row.state_hash),
    [root.state_hash, booked.state_hash, resent.state_hash, linked.state_hash, arrived.state_hash]);
  assert.deepEqual((await runtime.replay(host, "cancel")).map(row => row.state_hash),
    [root.state_hash, booked.state_hash, cancelled.state_hash]);
});

test("两艘船跨月交接后重开存档，独立重放共用航次和最后一段陆运", async t => {
  const directory = mkdtempSync(join(tmpdir(), "worldsim-voyages-"));
  const filename = join(directory, "voyages.sqlite");
  let runtime = new CampaignRuntime(filename);
  t.after(() => { runtime.close(); rmSync(directory, { recursive: true, force: true }); });
  const host = runtime.initialize({ seats: [], scopes: [], spectators_enabled: false, months_per_turn: 1 }, waterWorld(), "1936-01-01");
  const root = runtime.worldView(host, "main");
  const quoted = await preview(runtime, host, "main", "voyage-book", {
    op_type: "TransferInventory", apply_phase: "stage4_logistics", actor_id: "seller",
    payload: { recipient: "buyer", good: "grain", qty: 6, latest_arrival_month: 4 },
  });
  const first = runtime.commitTurn(host, "main", quoted.bundle_digest);
  assert.equal(first.snapshot.waterborne.voyages["ocean-1"].stage, "sailing");
  assert.equal(first.snapshot.actors.fleet.inventory.fuel, 5);
  runtime.close();
  runtime = new CampaignRuntime(filename);
  assert.deepEqual(runtime.worldView(host, "main"), first);
  runtime.forkBranch(host, "crossing", first.node_hash);
  const next = await preview(runtime, host, "crossing", "voyage-dock");
  const dock = runtime.commitTurn(host, "crossing", next.bundle_digest);
  assert.equal(dock.snapshot.waterborne.voyages["ocean-1"].stage, "arrived");
  assert.equal(dock.snapshot.transport_links.rail.in_transit.length, 1);
  runtime.undoTurn(host, "crossing");
  const nextAgain = await preview(runtime, host, "crossing", "voyage-dock-again");
  assert.equal(runtime.commitTurn(host, "crossing", nextAgain.bundle_digest).state_hash, dock.state_hash);
  const finish = await preview(runtime, host, "crossing", "voyage-delivery");
  const received = runtime.commitTurn(host, "crossing", finish.bundle_digest);
  assert.equal(received.snapshot.actors.buyer.inventory.grain, 6);
  assert.equal(received.snapshot.actors.fleet.inventory.fuel, 5);
  assert.deepEqual((await runtime.replay(host, "crossing")).map(row => row.state_hash),
    [root.state_hash, first.state_hash, dock.state_hash, received.state_hash]);
});
