import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { canonicalizeJson, simulateTurn } from "@worldsim/core";
import { waterWorld, date } from "../../core/test/waterborne-fixture.mjs";
import { pop } from "../../core/test/fixtures.mjs";
import { openReviewedFixture, publishFixtureDrafts } from "../../../scenarios/reviewed-fixture.mjs";
import { CampaignRuntime, createRuntimeServer, RuntimeMcpClient } from "../dist/index.js";
import { projectTransport, transportPage } from "../dist/transport-view.js";
import { projectSupplyMap, transportNetwork } from "../dist/transport-network.js";
import { projectTransportLinks } from "../dist/map-projection.js";

const deadline = "2099-01-01T00:00:00Z";
const branch = "main";

function harness(t, database = ":memory:", configure = () => {}, configureSeats = () => {}) {
  const world = waterWorld();
  world.overlay.infrastructure.facilities.located = { id: "located", name: "定位港", kind: "port", province_ids: [1], link_ids: [],
    revisions: [{ evidence: "location_only", source: "地图记录", version: 1, effective_from_month: 0 }] };
  world.overlay.infrastructure.facilities.estimated = { id: "estimated", name: "估计港", kind: "port", province_ids: [1], link_ids: [],
    revisions: [{ evidence: "estimated", source: "调查资料", version: 1, effective_from_month: 0, rated_capacity: 9, condition: 1 }] };
  world.waterborne.voyages["river-1"].public_service = true;
  world.waterborne.voyages["coast-1"].public_service = true;
  configure(world);
  const seats = [["shipper", ["seller"], ["logistics", "map", "accounts"]], ["operator", ["fleet"], ["logistics"]],
    ["observer", [], ["logistics", "intel"]], ["restricted", [], ["map"]]].map(([seat_id, owners, view]) => ({
    seat: { seat_id, tier: 2, actor_ids: owners, mandate_ids: [] },
    scope: { seat_id, scope_id: seat_id, owned_actor_ids: owners, allowed_query_views: view, visible_province_ids: [1],
      intel_channels: seat_id === "observer" ? [{ channel_id: "ocean-news", target_scope: { kind: "passage", link_id: "ocean" },
        delay_turns: 0, noise_model: "qualitative", source: "转发的航运公告", confidence: 0.5 }] : [] },
  }));
  configureSeats(seats);
  const adjacency = { 1: [2, 5], 2: [1, 3], 3: [2, 4], 4: [3], 5: [1] };
  const runtime = new CampaignRuntime(database);
  t.after(() => runtime.close());
  const host = runtime.initialize({ seats: seats.map(row => row.seat), scopes: seats.map(row => row.scope),
    spectators_enabled: true, months_per_turn: 1,
    topology: { provinces: Object.entries(adjacency).map(([id, neighbor_ids]) => ({ id: Number(id), kind: "land", neighbor_ids })), railways: [] },
  }, world, "1936-01-01");
  const tokens = Object.fromEntries(seats.map(({ seat }) => [seat.seat_id,
    runtime.bindSeat(host, branch, seat.seat_id, seat.seat_id, "human").active_session_token]));
  return { runtime, host, tokens, snapshot: world };
}

const query = (runtime, token, section, rest = {}) => runtime.freightView(token, { branch, section, ...rest });
const ids = page => page.rows.map(row => row.id);

async function ship(runtime, host, tokens, anchor = openReviewedFixture(runtime, host, branch, deadline), cargo = {}, rules = {}) {
  for (const [seat_id, token] of Object.entries(tokens)) runtime.submit(token, {
    ...anchor, seat_id, submission_id: "abstain", submission_status: "abstained", items: [],
  });
  const payload = { recipient: "buyer", good: "grain", qty: 6, latest_arrival_month: 4, purpose: "military", ...cargo };
  runtime.registerScenarioEvent(host, branch, "ship-event", {
    actor_id: "seller", principal_id: "seller", operator_id: "gm", target_id: "seller", op_type: "TransferInventory",
    effective_tick: anchor.turn, payload,
  });
  const frozen = runtime.freeze(host, branch);
  const preview = await runtime.previewTurn(host, { ...runtime.adjudicationInput(host, branch).anchor, bundle_id: "ship",
    rules_version: "dynamic-market-v2", gm_mode: "human", loaded_skills: [], frozen_submission_hashes: frozen.map(row => row.content_hash),
    rulings: [{ ruling_id: "ship-event", source_type: "scenario_event", source_ref: "ship-event", outcome: "approved",
      authority_basis: "场景登记", evidence: "测试装船", command_ids: ["dispatch"] }],
    commands: [{ cmd_id: "dispatch", source_type: "scenario_event", source_ruling_id: "ship-event", op_type: "TransferInventory",
      apply_phase: "stage4_logistics", quantity_policy: "strict", payload,
      authority_claim: { seat_id: null, mandate_id: null, actor_id: "seller", principal_id: "seller", operator_id: "gm",
        target_id: "seller", effective_tick: anchor.turn } }],
  }, rules);
  assert.equal(preview.kind, "valid", JSON.stringify(preview));
  return runtime.commitTurn(host, branch, preview.bundle_digest);
}

test("水运查询只用已投递节点，公示船期、本人货批和情报分别裁剪", async t => {
  const { runtime, host, tokens } = harness(t);
  const root = runtime.worldView(host, branch);
  runtime.setTransportRead(host, branch, "operator", { owned_actor_ids: ["fleet"],
    transport_dispatch: [{ resource: "facility", resource_id: "B", from_month: 1, through_month: 1 }] });
  const spectator = runtime.grantSpectator(host);
  assert.throws(() => runtime.worldView(spectator, branch), { code: "ERR_SCOPE" });
  assert.throws(() => query(runtime, tokens.shipper, "services"), { code: "ERR_SCOPE" });
  const anchor = openReviewedFixture(runtime, host, branch, deadline);
  const publicPage = query(runtime, tokens.shipper, "services", { limit: 1 });
  assert.equal(runtime.estimateTransport(tokens.shipper, branch, "river").estimate, "published_schedule");
  assert.deepEqual(ids(publicPage), ["coast-1"]);
  assert.match(publicPage.next_cursor, /^sha256:[0-9a-f]{64}$/u);
  assert.deepEqual(ids(query(runtime, tokens.shipper, "services", { cursor: publicPage.next_cursor })), ["river-1"]);
  assert.deepEqual(ids(query(runtime, spectator, "services")), ["coast-1", "river-1"]);
  assert.deepEqual(ids(query(runtime, tokens.shipper, "services", { port_id: "B" })), ["river-1"]);
  const service = query(runtime, tokens.shipper, "services", { id: "river-1", detail: true }).rows[0];
  assert.equal(service.departure, "1936-01-04");
  assert.equal(service.vessel_id, undefined);
  assert.equal(service.remaining, undefined);
  assert.equal(service.fuel_required, undefined);
  assert.deepEqual(ids(query(runtime, tokens.shipper, "vessels")), []);
  assert.deepEqual(ids(query(runtime, tokens.operator, "vessels")), ["coast", "ocean", "river"]);
  assert.equal(query(runtime, tokens.operator, "voyages", { id: "ocean-1", detail: true }).rows[0].operating.fuel_required, 3);
  const publicService = query(runtime, tokens.observer, "services", { id: "river-1", detail: true }).rows[0];
  assert.equal(publicService.from.province_id, null);
  assert.equal(publicService.to.province_id, null);
  assert.ok(query(runtime, tokens.observer, "ports", { detail: true }).rows.every(row => row.province_ids.length === 0));
  assert.equal(query(runtime, tokens.operator, "voyages", { id: "ocean-1", detail: true }).rows[0].operating.from.province_id, null);
  const packet = runtime.seatMessages(tokens.observer).find(message => message.payload.packet)?.payload.packet;
  assert.ok(packet.freight.routes.every(row => !row.province_chain.length && row.from.province_id === null && row.to.province_id === null));
  assert.equal(runtime.roundStatus(tokens.operator, branch).freight_available, true);
  assert.equal(runtime.roundStatus(tokens.operator, branch).map_available, false);
  const ports = query(runtime, tokens.shipper, "ports", { detail: true }).rows;
  assert.deepEqual(new Set(ports.map(row => row.evidence)), new Set(["confirmed", "estimated", "location_only"]));
  assert.ok(ports.every(row => row.capacity === undefined));
  assert.deepEqual(ids(query(runtime, tokens.observer, "intel")), ["ocean-news"]);
  assert.throws(() => query(runtime, tokens.restricted, "services"), { code: "ERR_SCOPE" });
  assert.deepEqual(runtime.atlasView(spectator, branch).map.freight.routes.map(row => row.id), ["coast", "river"]);
  assert.ok(runtime.atlasView(spectator, branch).map.links.every(row => row.id !== "ocean"));

  const committed = await ship(runtime, host, tokens, anchor);
  const batch = committed.snapshot.transport_links.ocean.in_transit[0].batch_id;
  assert.throws(() => query(runtime, tokens.shipper, "batches", { node_hash: committed.node_hash }), { code: "ERR_SCOPE" });
  assert.deepEqual(ids(query(runtime, tokens.shipper, "batches")), []);
  const full = query(runtime, host, "batches", { id: batch, detail: true }).rows[0];
  assert.equal(full.position.id, "ocean");
  assert.equal(full.owner_id, "buyer");
  assert.ok(full.handling.length >= 3);
  assert.ok(full.payments.some(row => row.category === "freight"));
  assert.equal(query(runtime, host, "voyages", { id: "ocean-1", detail: true }).rows[0].operating.fuel_consumed, 3);
  publishFixtureDrafts(runtime, host, branch);
  const own = query(runtime, tokens.shipper, "batches", { id: batch, detail: true }).rows[0];
  assert.equal(own.legs[1].voyage_id, undefined);
  assert.equal(own.legs[1].link_id, "ocean");
  for (const [index, voyage_id] of [[0, "river-1"], [1, undefined]]) {
    assert.equal(runtime.transportView(tokens.shipper, { branch, section: "legs", id: batch + "/" + index, detail: true })
      .rows[0].detail.voyage_id, voyage_id);
  }
  assert.ok(own.payments.some(row => row.category === "freight" && row.payer === "seller"));
  assert.throws(() => query(runtime, tokens.operator, "batches", { id: batch }), { code: "ERR_SCOPE" });
  for (const token of [tokens.observer, tokens.restricted, spectator]) {
    const error = id => { try { query(runtime, token, "batches", { id, detail: true }); } catch (e) { return [e.code, e.message]; } };
    assert.deepEqual(error(batch), error("absent"));
  }
  assert.deepEqual(ids(query(runtime, tokens.shipper, "batches", { node_hash: root.node_hash })), []);
  const combined = { branch, node_hash: committed.node_hash, section: "cargo", mode: "mixed", purpose: "military", range: "domestic" };
  assert.deepEqual(ids(runtime.transportView(tokens.shipper, combined)), [batch]);
  assert.deepEqual(ids(runtime.transportView(tokens.observer, combined)), []);
  assert.deepEqual(ids(runtime.transportView(host, { ...combined, section: "legs", mode: "land", range: "domestic" })), [batch + "/2"]);
  const coordinator = runtime.transportView(tokens.operator, { branch, section: "capacity", detail: true });
  assert.equal(coordinator.rows.length, 1);
  assert.deepEqual([coordinator.rows[0].detail.used, coordinator.rows[0].detail.remaining], [12, 0]);
  assert.deepEqual(runtime.transportView(tokens.shipper, { branch, section: "capacity", detail: true }).rows, []);
  assert.equal(runtime.estimateTransport(tokens.shipper, branch, "river").estimate, "insufficient_evidence");
  runtime.setTransportRead(host, branch, "operator", { owned_actor_ids: ["fleet"], transport_dispatch: [] });
  assert.deepEqual(runtime.transportView(tokens.operator, { branch, section: "capacity", detail: true }).rows, []);
  const ships = runtime.transportView(tokens.shipper, { branch, section: "services", limit: 1 });
  assert.ok(ships.next_cursor);
  assert.throws(() => runtime.transportView(tokens.shipper, { branch, section: "services", mode: "river", cursor: ships.next_cursor }),
    { code: "ERR_SCOPE" });
  runtime.undoTurn(host, branch);
  assert.deepEqual(ids(query(runtime, tokens.shipper, "batches", { node_hash: committed.node_hash })), [batch]);
  assert.deepEqual(ids(runtime.transportView(tokens.shipper, combined)), [batch]);
  runtime.setTransportRead(host, branch, "shipper", { owned_actor_ids: [], transport_dispatch: [] });
  assert.deepEqual(ids(runtime.transportView(tokens.shipper, combined)), []);
  assert.throws(() => query(runtime, tokens.shipper, "batches", { node_hash: committed.node_hash, id: batch }),
    { code: "ERR_SCOPE" });
  runtime.setTransportRead(host, branch, "shipper", { owned_actor_ids: ["seller"], transport_dispatch: [] });
  assert.deepEqual(ids(runtime.transportView(tokens.shipper, combined)), [batch]);
  publishFixtureDrafts(runtime, host, branch, item => item.kind === "correction" && item.seat_id === "shipper");
  assert.throws(() => query(runtime, tokens.shipper, "batches", { node_hash: committed.node_hash }), { code: "ERR_SCOPE" });
  assert.equal(runtime.readReceipt(tokens.shipper, committed.node_hash).node_hash, committed.node_hash);
  runtime.restrictSeatViews(host, "shipper", ["map"]);
  assert.throws(() => query(runtime, tokens.shipper, "batches", { id: batch }), { code: "ERR_SCOPE" });
});

test("交班稿产生后实发给前任的更正约束接任及再次交班，另一席独立", async t => {
  const { runtime, host, tokens } = harness(t);
  const end = await ship(runtime, host, tokens);
  publishFixtureDrafts(runtime, host, branch);
  const request = { branch, node_hash: end.node_hash };
  assert.equal(runtime.transportMap(tokens.observer, request).node_hash, end.node_hash);
  runtime.undoTurn(host, branch);
  const successor = runtime.bindSeat(host, branch, "shipper", "second", "human");
  publishFixtureDrafts(runtime, host, branch, draft => draft.kind === "correction" && draft.seat_id === "shipper" &&
    draft.participant_id !== successor.participant_id);
  publishFixtureDrafts(runtime, host, branch, draft => draft.kind === "handover" && draft.seat_id === "shipper");
  assert.throws(() => runtime.transportMap(successor.active_session_token, request), { code: "ERR_SCOPE" });
  assert.equal(runtime.transportMap(tokens.observer, request).node_hash, end.node_hash);
  const third = runtime.bindSeat(host, branch, "shipper", "third", "human");
  publishFixtureDrafts(runtime, host, branch, draft => draft.kind === "handover" && draft.seat_id === "shipper");
  assert.throws(() => runtime.transportMap(third.active_session_token, request), { code: "ERR_SCOPE" });
  assert.equal(runtime.readReceipt(tokens.observer, end.node_hash).node_hash, end.node_hash);
});

function supplyWorld(world) {
  world.actors.seller.country_id = "nation";
  world.actors.buyer.country_id = "nation";
  world.market_zones.D.country_id = "other";
  world.nodes.D.country_id = "other";
  world.overlay.province_controls[4].controller_id = "other";
  world.overlay.province_controls[4].owner_id = "other";
  world.mandates.send.principal_id = "buyer";
  world.actors.cohort = pop("cohort", "D", { T0: 1 });
  world.actors.cohort.alloc_military.T0 = 1;
  world.actors.cohort.alloc_idle_domestic.T0 = 0;
  world.military_forces.unit = { id: "unit", name: "测试编制", country_id: "nation", owner_org_id: "buyer", branch: "land",
    pop_id: "cohort", skill_tier: "T0", headcount: 1, equipment_stock: {}, province_id: 4, supply_district_id: "west",
    supply_requirements: { grain: { fixed: 4 } } };
}

test("国家补给图只在获准证据下计算覆盖，共用网络变更不会污染普通席输出", t => {
  const good = harness(t, ":memory:", supplyWorld);
  const blocked = harness(t, ":memory:", world => {
    supplyWorld(world);
    world.mandates.rail.active = false;
    world.actors.buyer.inventory.grain = 3;
  });
  for (const h of [good, blocked]) openReviewedFixture(h.runtime, h.host, branch, deadline);
  const query = { branch, country_id: "nation" };
  const authority = h => h.runtime.supplyMap(h.host, query);
  const open = authority(good);
  assert.deepEqual(open.coverage.find(row => row.province_id === 4).path, ["river", "ocean", "rail"]);
  assert.equal(open.coverage.find(row => row.province_id === 3).demand_state, "none");
  assert.equal(open.coverage.find(row => row.province_id === 3).state, "covered");
  assert.equal(good.runtime.supplyMap(good.host, { branch, country_id: "other", good_id: "grain" }).good_id, "grain");
  assert.deepEqual(good.runtime.supplyMap(good.host, { ...query, district_id: "west" }).coverage.map(row => row.province_id), [4]);
  assert.throws(() => good.runtime.supplyMap(good.host, { ...query, district_id: "unregistered" }), { code: "ERR_SCOPE" });
  assert.equal(authority(blocked).coverage.find(row => row.province_id === 4).state, "covered");
  const denied = structuredClone(blocked.snapshot);
  delete denied.actors.buyer.inventory.grain;
  const restricted = projectSupplyMap({ ...blocked.runtime.worldView(blocked.host, branch), snapshot: denied }, query,
    { role: "host", geography: true, links: [] });
  assert.equal(restricted.coverage.find(row => row.province_id === 4).state, "disconnected");
  const normalize = view => { const { node_hash, ...same } = view; return same; };
  assert.deepEqual(normalize(good.runtime.supplyMap(good.tokens.shipper, query)), normalize(blocked.runtime.supplyMap(blocked.tokens.shipper, query)));
  const textView = good.runtime.transportMap(good.tokens.observer, { branch });
  assert.ok(textView.edges.length > 0 && textView.edges.every(edge => edge.evidence === "text" && !edge.province_ids.length));
  const view = good.runtime.transportMap(good.host, { branch, market_id: "B" });
  assert.deepEqual(view.edges.map(edge => [edge.id, edge.direction]), [["ocean", "outgoing"], ["river", "incoming"]]);
  assert.equal(good.runtime.worldView(good.host, branch).snapshot.freight_reservations, undefined);
});

test("普通席用实发多仓和获准线路推导覆盖，无权扣减值不影响路径", t => {
  const configure = world => {
    supplyWorld(world);
    world.market_zones.D.country_id = "nation";
    world.nodes.D.country_id = "nation";
    world.overlay.province_controls[4].controller_id = "nation";
    world.actors.seller.location_inventory_qty = { A: { inventory: { grain: 7 } }, C: { inventory: { grain: 3 } } };
  };
  const seats = rows => {
    const { seat, scope } = rows.find(row => row.seat.seat_id === "shipper");
    seat.actor_ids.push("buyer");
    scope.allowed_query_views.push("forces", "intel");
    scope.visible_province_ids.push(3, 4);
    scope.intel_channels.push({ channel_id: "domestic-rail", target_scope: { kind: "passage", link_id: "rail" },
      delay_turns: 0, noise_model: "qualitative", source: "铁路通告", confidence: 1 });
  };
  const a = harness(t, ":memory:", configure, seats);
  const b = harness(t, ":memory:", world => {
    configure(world);
    world.actors.fleet.cash = 0;
    world.transport_links.rail.phys_capacity = 1;
    world.mandates.ocean.active = false;
  }, seats);
  for (const h of [a, b]) openReviewedFixture(h.runtime, h.host, branch, deadline);
  const supply = h => h.runtime.supplyMap(h.tokens.shipper, { branch, country_id: "nation", good_id: "grain" });
  const { coverage } = supply(a);
  assert.equal(coverage.find(row => row.province_id === 3).max_quantity, 3);
  assert.deepEqual(coverage.find(row => row.province_id === 4).path, ["rail"]);
  assert.equal(coverage.find(row => row.province_id === 4).max_quantity, undefined);
  assert.deepEqual(coverage, supply(b).coverage);
});

test("GM 额定覆盖与付费能力无关，归属军需的跨境来源和部队本地分仓均可计入", t => {
  const h = harness(t, ":memory:", world => {
    supplyWorld(world);
    world.actors.seller.country_id = "other";
    world.actors.seller.cash = 0;
    world.actors.fleet.cash = 0;
    world.actors.fleet.inventory.fuel = 0;
    delete world.actors.fleet.location_inventory_qty;
    delete world.actors.fleet.location_inventory_costs;
    delete world.actors.fleet.inventory_costs;
  });
  const query = { branch, country_id: "nation", good_id: "grain" };
  const view = h.runtime.supplyMap(h.host, query);
  assert.deepEqual(view.coverage.find(row => row.province_id === 4).path, ["river", "ocean", "rail"]);
  const node = h.runtime.worldView(h.host, branch);
  const noGrant = { ...node, snapshot: structuredClone(node.snapshot) };
  noGrant.snapshot.mandates.send.principal_id = "unrelated";
  noGrant.snapshot.actors.buyer.unit_supply_stock = { unit: { D: { quantities: { grain: 2 }, costs: {} } } };
  const options = { role: "host", geography: true, links: [] };
  const result = projectSupplyMap(noGrant, query, options);
  assert.equal(result.coverage.find(row => row.province_id === 3).detail, "no_stock");
  assert.equal(result.coverage.find(row => row.province_id === 4).max_quantity, 2);
});

test("市场选区保留反向通行差异、并行方式、区内发运和区级示意", () => {
  const world = waterWorld();
  const river = world.transport_links.river;
  const binding = world.overlay.transport_link_bindings.river;
  for (const [id, link, geometry] of [
    ["rail-parallel", { ...river }, { ...binding, railway_ids: ["fixture-track"] }],
    ["reverse", { ...river, from_zone_id: "B", to_zone_id: "A", from_node_id: "B", to_node_id: "A" },
      { ...binding, province_chain: [2, 1] }],
    ["schematic", { ...river, from_zone_id: "A", to_zone_id: "C", from_node_id: undefined, to_node_id: undefined }, null],
  ]) {
    world.transport_links[id] = { ...link, id };
    if (geometry) world.overlay.transport_link_bindings[id] = { ...geometry, mandate_id: null };
  }
  const { load_facility_id, unload_facility_id, ...local } = river;
  world.transport_links.local = { ...local, id: "local", to_zone_id: "A", in_transit: [{}] };
  world.overlay.transport_link_bindings.local = { ...binding, mandate_id: null };
  const node = { snapshot: world, branch, node_hash: "fixture", sim_date: "1936-02-01" };
  const view = transportNetwork(node, { branch, market_id: "A" },
    { geography: true, role: "host", links: projectTransportLinks(node, "host") });
  const rows = Object.fromEntries(view.edges.map(row => [row.id, row]));
  assert.deepEqual([rows.river.mode, rows["rail-parallel"].mode, rows.reverse.mode], ["river", "rail", "land"]);
  assert.deepEqual([rows.river.passable, rows.reverse.passable, rows.reverse.direction], [true, false, "incoming"]);
  assert.deepEqual([rows.local.direction, rows.local.traffic], ["local", 1]);
  assert.deepEqual([rows.schematic.evidence, rows.schematic.province_ids], ["schematic", [1, 3]]);
});

test("同一节点的履约按需求与签收的发生地分别归集，新规则可重放", async t => {
  const { runtime, host, tokens } = harness(t, ":memory:", supplyWorld);
  const first = await ship(runtime, host, tokens, undefined, { to_force_id: "unit" }, { unit_supply: "network-v1" });
  assert.equal((await runtime.replay(host, branch)).at(-1).node_hash, first.node_hash);
  const opening = runtime.worldView(host, branch);
  const actual = {
    dispatches: [], arrivals: [], diagnostics: [],
    unit_supply: [{ force_id: "unit", country_id: "nation", province_id: 3, good_id: "grain", month: 1,
      demand: 4, consumed: 0, shortage: 4, received: 2 }],
    supply_receipts: [{ force_id: "unit", country_id: "nation", province_id: 4, month: 1, good_id: "grain", qty: 2, node_id: "D" }],
  };
  const query = { branch, country_id: "nation", settled_month: 1 };
  const options = { role: "host", geography: true, links: [] };
  const previous = structuredClone(opening.snapshot);
  previous.economy_month = 0;
  const placed = projectSupplyMap(opening, query, options, actual, previous);
  assert.equal(placed.settlement.provinces.find(row => row.province_id === 3).shortage, 4);
  assert.equal(placed.settlement.provinces.find(row => row.province_id === 4).received, 2);
  assert.equal(placed.settlement.provinces.find(row => row.province_id === 4).demand, 0);
  const { province_id, country_id, ...legacy } = actual.unit_supply[0];
  const old = projectSupplyMap(opening, query, options, { ...actual, unit_supply: [legacy], supply_receipts: [] }, previous);
  assert.equal(old.settlement.unknown_province.demand, 4);
  assert.equal(old.settlement.totals.demand, 4);
  assert.deepEqual(old.settlement.provinces, []);
  const unassigned = projectSupplyMap(opening, query, options, { ...actual, unit_supply: [legacy], supply_receipts: [] });
  assert.equal(unassigned.settlement.unknown_country.demand, 4);
  const transferred = { ...opening, snapshot: structuredClone(opening.snapshot) };
  transferred.snapshot.military_forces.unit.country_id = "other";
  const historical = projectSupplyMap(transferred, query, options, actual, previous);
  assert.equal(historical.settlement.totals.demand, 4);
  assert.equal(projectSupplyMap(transferred, { ...query, country_id: "other" }, options, actual, previous).settlement.totals.demand, 0);
});

test("运输实发视角和 v2 账在 SQLite 重开、分叉和交班后仍按原证据查询", async t => {
  const dir = await mkdtemp(join(tmpdir(), "worldsim-transport-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const database = join(dir, "campaign.sqlite");
  const { runtime, host, tokens } = harness(t, database);
  const root = runtime.worldView(host, branch);
  const end = await ship(runtime, host, tokens);
  publishFixtureDrafts(runtime, host, branch);
  const reopened = new CampaignRuntime(database);
  t.after(() => reopened.close());
  const request = { branch, section: "cargo", purpose: "military", detail: true };
  const original = reopened.transportView(tokens.shipper, request);
  assert.equal(original.rows.length, 1);
  assert.equal(original.node_hash, end.node_hash);
  assert.equal((await reopened.replay(host, branch)).at(-1).node_hash, end.node_hash);
  reopened.forkBranch(host, "root-copy", root.node_hash);
  reopened.forkBranch(host, "result-copy", end.node_hash);
  assert.equal((await reopened.replay(host, "root-copy")).length, 1);
  assert.equal((await reopened.replay(host, "result-copy")).at(-1).node_hash, end.node_hash);
  assert.throws(() => reopened.transportView(tokens.shipper, { ...request, branch: "result-copy" }), { code: "ERR_SCOPE" });
  const next = reopened.bindSeat(host, branch, "shipper", "replacement", "human");
  assert.throws(() => reopened.transportView(tokens.shipper, request), { code: "ERR_AUTHENTICATION" });
  publishFixtureDrafts(reopened, host, branch, draft => draft.kind === "handover" && draft.seat_id === "shipper");
  assert.deepEqual(reopened.transportView(next.active_session_token, request), original);
  reopened.undoTurn(host, branch);
  assert.deepEqual(reopened.transportView(next.active_session_token, request), original);
  publishFixtureDrafts(reopened, host, branch, draft => draft.kind === "correction" && draft.participant_id === next.participant_id);
  assert.throws(() => reopened.transportView(next.active_session_token, { ...request, node_hash: end.node_hash }), { code: "ERR_SCOPE" });
});

test("读模型可按同区、地图外和已登记民用用途组合筛选", () => {
  const world = waterWorld();
  world.nodes.external = { ...world.nodes.C, id: "external", province_id: null,
    freight_location: { kind: "external_port", source: "合成境外仓" } };
  world.transport_links.local = { ...world.transport_links.rail, id: "local", from_zone_id: "C", to_zone_id: "C",
    to_node_id: "external", in_transit: [{ batch_id: "local-delivery", carrier_id: "fleet", shipper_id: "seller", owner_id: "buyer",
      consignee_id: "buyer", payer_id: "buyer", good_id: "grain", qty: 1, origin_zone: "C", target_zone: "C", eta_tick: 2,
      status: "in_transit", journey: { origin_node_id: "C", destination_node_id: "external",
        current_holding_location: { kind: "link", id: "local" },
        legs: [{ link_id: "local", from_node_id: "C", to_node_id: "external", departure_month: 1, arrival_month: 2 }],
        next_leg: 1, charges: [] } }] };
  const node = { snapshot: world, branch, node_hash: "synthetic", sim_date: "1936-02-01" };
  const purposeEvidence = new Map([["local-delivery", { purpose: "civilian", source: "accepted_order", reference: "ledger/ref" }]]);
  const rows = projectTransport(node, { role: "host", purposeEvidence, showGeometry: true });
  const filter = { branch, section: "cargo", mode: "land", purpose: "civilian", detail: true };
  const [cargo] = transportPage(rows, node, { ...filter, range: "local" }, "host").rows;
  assert.deepEqual(cargo.ranges, ["local", "off_map"]);
  assert.equal(cargo.detail.destination_node_id, "external");
  assert.deepEqual(ids(transportPage(rows, node, { ...filter, range: "off_map" }, "host")), ["local-delivery"]);
  assert.deepEqual(ids(transportPage(rows, node, { ...filter, range: "domestic" }, "host")), []);
});

test("同样的公示班期与席位权限不随船舶私有工况改变", t => {
  const open = harness(t);
  const stopped = harness(t, ":memory:", world => { world.waterborne.vessels.river.out_of_service = true; });
  for (const h of [open, stopped]) openReviewedFixture(h.runtime, h.host, branch, deadline);
  const seatRows = h => h.runtime.transportView(h.tokens.observer, { branch, section: "services", detail: true }).rows;
  assert.deepEqual(seatRows(open), seatRows(stopped));
  const estimate = h => h.runtime.estimateTransport(h.tokens.observer, branch, "river").estimate;
  assert.equal(estimate(open), "published_schedule");
  assert.equal(estimate(open), estimate(stopped));
  const gmQuote = h => query(h.runtime, h.host, "services", { id: "river-1", detail: true }).rows[0].quote;
  assert.ok(gmQuote(open) > 0);
  assert.equal(gmQuote(stopped), undefined);
});

test("同一 SQLite 分支在原字节重放的 v1 后继续运行 v2", async t => {
  const dir = await mkdtemp(join(tmpdir(), "worldsim-transport-versions-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "campaign.sqlite");
  const { runtime, host, tokens } = harness(t, file);
  const opening = runtime.worldView(host, branch);
  const input = { economy_version: "dynamic-market-v2", months: 1, start_date: opening.sim_date, recordRouteFlows: true };
  const v1 = await simulateTurn(opening.snapshot, input);
  const v1Bytes = canonicalizeJson(v1);
  const legacyHash = "sha256:" + "1".repeat(64);
  const db = new DatabaseSync(file);
  try {
    db.prepare(`INSERT INTO timeline_nodes (node_hash,branch,parent_hash,world_tick,sim_date,state_hash,snapshot_json,
      preview_json,replay_input_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`).run(legacyHash, branch, opening.node_hash,
      v1.snapshot.tick, "1936-02-01", v1.state_hash, canonicalizeJson(v1.snapshot), v1Bytes, canonicalizeJson(input), "1936-02-01");
    db.prepare("UPDATE branches SET head_hash=? WHERE branch=?").run(legacyHash, branch);
    const anchor = openReviewedFixture(runtime, host, branch, deadline);
    for (const [seat_id, token] of Object.entries(tokens)) runtime.submit(token, {
      ...anchor, seat_id, submission_id: "abstain", submission_status: "abstained", items: [],
    });
    const frozen = runtime.freeze(host, branch);
    const next = await runtime.previewTurn(host, { ...runtime.adjudicationInput(host, branch).anchor, bundle_id: "v2",
      rules_version: "dynamic-market-v2", gm_mode: "human", loaded_skills: [],
      frozen_submission_hashes: frozen.map(row => row.content_hash), rulings: [], commands: [] });
    assert.equal(next.kind, "valid", JSON.stringify(next));
    const v2 = runtime.commitTurn(host, branch, next.bundle_digest);
    const getCorridor = node_hash => runtime.transportView(host, { branch, section: "corridors", id: "rail", node_hash, detail: true }).rows[0].detail;
    assert.equal(getCorridor(legacyHash).capacity_windows, null);
    assert.deepEqual(getCorridor(v2.node_hash).capacity_windows, []);
    assert.deepEqual((await runtime.replay(host, branch)).map(node => node.node_hash), [opening.node_hash, legacyHash, v2.node_hash]);
    assert.equal(db.prepare("SELECT preview_json FROM timeline_nodes WHERE node_hash=?").get(legacyHash).preview_json, v1Bytes);
    assert.equal(JSON.parse(db.prepare("SELECT replay_input_json FROM timeline_nodes WHERE node_hash=?")
      .get(v2.node_hash).replay_input_json).transport_record_version, 2);
  } finally { db.close(); }
});

test("水运资料沿 GM 草稿审批、影响摘要、导出和时间线重放", async t => {
  const { runtime, host, tokens } = harness(t);
  const change = operations => ({ reason: "合成剧本修订", evidence: "港务登记", operations });
  const root = runtime.worldView(host, branch);
  const operations = [
    { kind: "set_waterborne_port", port_id: "B", berths: 2, storage_limit: 9 },
    { kind: "upsert_voyage_candidate", voyage: { ...root.snapshot.waterborne.voyages["ocean-1"], public_service: true,
      departure_day: date("1936-01-09") } },
  ];
  delete operations[1].voyage.stage;
  assert.throws(() => runtime.saveMapDraft(tokens.shipper, { branch }, change(operations)), { code: "ERR_AUTHENTICATION" });
  const draft = runtime.saveMapDraft(host, { branch }, change(operations));
  const preview = runtime.previewMapChange(host, draft);
  assert.equal(preview.committable, true, JSON.stringify(preview.blockers));
  assert.deepEqual(preview.diff_summary.waterborne.berth_changes, [{ port_id: "B", before: 1, after: 2 }]);
  assert.deepEqual(preview.diff_summary.waterborne.storage_changes, [{ port_id: "B", before: null, after: 9 }]);
  assert.deepEqual(preview.resolved_patch.waterborne_delta.berths, [["B", 2]]);
  assert.equal(preview.resolved_patch.waterborne, undefined);
  assert.ok(preview.diff_summary.waterborne.voyages.includes("ocean-1"));
  assert.ok(preview.diff_summary.waterborne.vessels.includes("ocean"));
  assert.throws(() => runtime.commitMapChange(host, draft, root.node_hash), { code: "ERR_STALE_DRAFT" });
  const applied = runtime.commitMapChange(host, draft, preview.digest);
  const exported = runtime.exportMapOverlay(host, { branch });
  assert.equal(exported.waterborne.berths.B, 2);
  assert.equal(exported.waterborne.voyages["ocean-1"].public_service, true);
  assert.equal((await runtime.replay(host, branch)).at(-1).node_hash, applied.node_hash);
  await ship(runtime, host, tokens);
  const forbidden = runtime.saveMapDraft(host, { branch }, change([operations[1]]));
  assert.equal(runtime.previewMapChange(host, forbidden).committable, false);
});

test("GM 与 DM 的 MCP 注册及观战 HTTP 使用相同水运接口", async t => {
  const { runtime, host, tokens } = harness(t);
  openReviewedFixture(runtime, host, branch, deadline);
  const { server, close } = createRuntimeServer(runtime, { observerToken: runtime.grantSpectator(host) });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(close);
  const url = "http://127.0.0.1:" + server.address().port;
  const gm = new RuntimeMcpClient(new URL(url + "/mcp"), host, "gm-test");
  const dm = new RuntimeMcpClient(new URL(url + "/mcp"), tokens.shipper, "dm-test");
  t.after(() => Promise.all([gm.close(), dm.close()]));
  await Promise.all([gm.connect(), dm.connect()]);
  const [{ tools: hostTools }, { tools: seatTools }] = await Promise.all([gm.list(), dm.list()]);
  assert.ok(hostTools.some(item => item.name === "query_waterborne_freight"));
  assert.ok(seatTools.some(item => item.name === "query_waterborne_freight"));
  assert.ok(hostTools.some(item => item.name === "gm_set_transport_read"));
  assert.ok(seatTools.some(item => item.name === "query_transport"));
  assert.ok([hostTools, seatTools].every(tools =>
    ["query_transport_map", "query_supply_map"].every(name => tools.some(tool => tool.name === name))));
  assert.equal((await gm.call("query_transport_map", { branch })).edges.length, 4);
  assert.equal((await dm.call("query_supply_map", { branch })).countries[0].id, "nation");
  assert.ok(!seatTools.some(item => item.name === "gm_set_transport_read"));
  assert.deepEqual(ids(await gm.call("query_transport", { branch, section: "corridors", mode: "land" })), ["rail"]);
  assert.deepEqual(ids(await dm.call("query_transport", { branch, section: "services", mode: "river", range: "domestic" })), ["river-1"]);
  assert.ok(!seatTools.some(item => item.name === "gm_save_map_draft"));
  assert.deepEqual(ids(await gm.call("query_waterborne_freight", { branch, section: "vessels" })), ["coast", "ocean", "river"]);
  assert.deepEqual(ids(await dm.call("query_waterborne_freight", { branch, section: "vessels" })), []);
  await assert.rejects(dm.call("query_waterborne_freight", { branch, section: "voyages", id: "ocean-1" }), { code: "ERR_SCOPE" });
  const response = await fetch(url + "/observe/query_waterborne_freight", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ branch, section: "services" }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(ids(await response.json()), ["coast-1", "river-1"]);
  const network = await fetch(url + "/observe/query_transport_map", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ branch }),
  });
  assert.equal(network.status, 200);
  assert.ok((await network.json()).edges.every(row => row.id !== "ocean"));
});
