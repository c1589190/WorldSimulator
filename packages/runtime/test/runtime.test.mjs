import { openReviewedFixture, publishFixtureDrafts } from "../../../scenarios/reviewed-fixture.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { canonicalizeJson, newWorld } from "@worldsim/core";
import { actor, commodity, link, mandate, node, pop, zone } from "../../core/test/fixtures.mjs";
import { CampaignRuntime, resolveCondition } from "../dist/index.js";

const cutoff = "2026-12-05T12:00:00.000Z";
const seatIds = ["war", "treasury", "rail", "export"];

function world() {
  const state = newWorld();
  for (const id of ["A", "B", "C"]) {
    state.market_zones[id] = zone(id, { fuel: 1 });
    state.nodes[id] = node(id, id);
  }
  state.commodities.fuel = commodity("fuel");
  state.actors.marshal = actor("marshal", "A", { cash: 10, inventory: { fuel: 8.98 } });
  state.actors.finance = actor("finance", "A", { cash: 12, inventory: { fuel: 50 } });
  state.actors.carrier = actor("carrier", "B", { cash: 10 });
  state.actors.supplier = actor("supplier", "C", { inventory: { fuel: 9471 } });
  state.transport_links.track = link("track", "A", "B", "carrier", { transit_delay: 1 });
  state.mandates.pass = mandate("pass", "track", "transit_pass", "carrier");
  state.mandates.revoke = mandate("revoke", "pass", "manage_mandate", "carrier");
  state.mandates.ship = mandate("ship", "marshal", "transfer_inventory", "marshal");
  state.mandates.spend = mandate("spend", "marshal", "transfer_money", "marshal");
  state.mandates.friction = mandate("friction", "finance", "record_political_friction", "marshal");
  state.mandates.finance = mandate("finance", "finance", "transfer_inventory", "finance");
  return state;
}

function config(spectators_enabled = true) {
  const actors = ["marshal", "finance", "carrier", "supplier"];
  const mandates = [["ship", "spend", "friction"], ["finance"], ["pass", "revoke"], []];
  return {
    seats: seatIds.map((id, i) => ({
      seat_id: id, tier: 2, actor_ids: [actors[i]], mandate_ids: mandates[i],
      ...(id === "export" ? { offline_behavior: "caretaker" } : {}),
    })),
    scopes: seatIds.map((id, i) => ({
      seat_id: id, scope_id: "scope/" + id,
      owned_actor_ids: [actors[i]], allowed_query_views: ["accounts", "mandates", "intel", "logistics", "sna"],
      intel_channels: id === "war" ? [
        { channel_id: "rail", target_scope: { kind: "passage", link_id: "track" }, delay_turns: 1,
          noise_model: "exact", source: "通行公报", confidence: 0.8 },
        { channel_id: "fuel", target_scope: { kind: "inventory", actor_id: "supplier", good_id: "fuel" }, delay_turns: 1,
          noise_model: "bounded_band", band_width: 100, source: "行业周报", confidence: 0.6 },
      ] : [],
    })),
    spectators_enabled,
  };
}

function harness(t, opening = world(), settings = config()) {
  const directory = mkdtempSync(join(tmpdir(), "worldsim-runtime-"));
  const path = join(directory, "campaign.sqlite");
  let now = "2026-12-04T12:00:00.000Z";
  const clock = () => new Date(now);
  const runtime = new CampaignRuntime(path, clock);
  t.after(() => { runtime.close(); rmSync(directory, { recursive: true, force: true }); });
  const host = runtime.initialize(settings, opening, "1936-01-31");
  const tokens = Object.fromEntries(seatIds.map(seat => [seat, runtime.bindSeat(host, "main", seat, seat, "human").active_session_token]));
  return { path, clock, runtime, host, tokens, time: value => { now = value; } };
}

function order(anchor, seat, items = []) {
  return { ...anchor, seat_id: seat, submission_id: "submission",
    submission_status: items.length ? "submitted" : "abstained", items };
}

function item(item_id, conditional) {
  return { item_id, raw_order: item_id, ...(conditional ? { conditional } : {}) };
}

function ruling(id, type, source, commandIds, extra = {}) {
  return { ruling_id: id, source_type: type, source_ref: source, outcome: "approved",
    authority_basis: "档案记录", evidence: "现有授权和账面库存", command_ids: commandIds, ...extra };
}

function bundle(input, id, rulings = [], commands = []) {
  return { ...input.anchor, bundle_id: id, frozen_submission_hashes: input.submissions.map(record => record.content_hash),
    loaded_skills: ["gm-turn-adjudication@0.1.0"], rules_version: "test@1", gm_mode: "human", rulings, commands };
}

function command(tick, id, kind, target, mandateId, payload, details = {}) {
  return {
    cmd_id: id, source_ruling_id: "decide", source_type: "seat_item", op_type: kind, apply_phase: "pre_stage1",
    quantity_policy: "strict", payload,
    authority_claim: { seat_id: "war", operator_id: "war", actor_id: "marshal", principal_id: "principal",
      mandate_id: mandateId, target_id: target, effective_tick: tick },
    ...details,
  };
}

function abstain(runtime, tokens, anchor, seats = seatIds) {
  for (const seat of seats) runtime.submit(tokens[seat], order(anchor, seat));
}

function simpleRound(runtime, host, branch, deadline, tokens) {
  const anchor = openReviewedFixture(runtime, host, branch, deadline);
  abstain(runtime, tokens, anchor);
  runtime.freeze(host, branch);
  return runtime.adjudicationInput(host, branch);
}

test("四席固定锚点收单、旁观隔离、代管和热换绑", t => {
  const { runtime, host, tokens, time } = harness(t);
  const root = runtime.worldView(host, "main");
  const round = openReviewedFixture(runtime, host, "main", cutoff);
  assert.equal(round.base_node_hash, root.node_hash);
  const packet = runtime.getBriefing(tokens.war);
  assert.equal(packet.views.accounts[0].value.inventory.fuel, 8.98);
  assert.deepEqual(packet.intel, []);
  assert.deepEqual(runtime.queryView(tokens.war, "sna"), []);
  const privateLookup = key => {
    try { runtime.queryView(tokens.war, "accounts", key); }
    catch (error) { return { code: error.code, message: error.message }; }
  };
  assert.deepEqual(privateLookup("supplier"), privateLookup("not-present"));
  assert.equal(privateLookup("supplier").code, "ERR_SCOPE");

  const spectator = runtime.grantSpectator(host);
  assert.equal(runtime.worldView(spectator, "main").snapshot.actors.supplier.inventory.fuel, 9471);
  assert.throws(() => runtime.worldView(tokens.war, "main"), { code: "ERR_AUTHENTICATION" });
  assert.throws(() => runtime.adjudicationInput(spectator, "main"), { code: "ERR_AUTHENTICATION" });
  assert.throws(() => runtime.submit(spectator, order(round, "war")), { code: "ERR_AUTHENTICATION" });
  assert.throws(() => runtime.submit(tokens.war, order(round, "treasury")), { code: "ERR_SCOPE" });
  assert.throws(() => runtime.submit(tokens.war, order({ ...round, turn: 99 }, "war")), { code: "ERR_STALE_ROUND" });
  const warDecision = order(round, "war", [item("scope-check")]);
  const fingerprint = runtime.submit(tokens.war, warDecision);
  assert.equal(runtime.submit(tokens.war, warDecision), fingerprint);
  assert.doesNotThrow(() => runtime.submit(tokens.treasury, order(round, "treasury", [item("scope-check")])));
  runtime.submit(tokens.rail, order(round, "rail"));
  const bound = runtime.bindSeat(host, "main", "war", "replacement", "ai_agent");
  assert.equal(bound.session_epoch, 2);
  assert.throws(() => runtime.getBriefing(tokens.war), { code: "ERR_AUTHENTICATION" });
  packet.views.accounts[0].value.inventory.fuel = -100;
  assert.throws(() => runtime.getBriefing(bound.active_session_token), { code: "ERR_SCOPE" });
  publishFixtureDrafts(runtime, host, "main");
  assert.equal(runtime.seatMessages(bound.active_session_token)[0].payload.inherited[0].payload.packet.views.accounts[0].value.inventory.fuel, 8.98);
  assert.throws(() => runtime.freeze(host, "main"), { code: "ERR_WORKFLOW" });
  time(cutoff);
  const frozen = runtime.freeze(host, "main");
  assert.deepEqual(Object.fromEntries(frozen.map(row => [row.decision.seat_id, row.decision.submission_status])),
    { export: "offline_default", rail: "abstained", treasury: "submitted", war: "submitted" });
  assert.equal(frozen[0].offline_behavior, "caretaker");
  assert.throws(() => runtime.getBriefing(tokens.export), { code: "ERR_AUTHENTICATION" });
  assert.throws(() => runtime.submit(bound.active_session_token, warDecision), { code: "ERR_STALE_ROUND" });
  assert.deepEqual(runtime.freeze(host, "main"), frozen);
  assert.equal(canonicalizeJson(runtime.worldView(host, "main")), canonicalizeJson(root));
});

test("条件证据区分未答复、拒签、冻结情报和已登记独立事件", async t => {
  const { runtime, host, tokens } = harness(t);
  const first = openReviewedFixture(runtime, host, "main", cutoff);
  const unanswered = runtime.offer(tokens.war, "new-contract", "rail", "提议续签");
  const rejected = runtime.offer(tokens.war, "other-contract", "rail", "提议签署新约");
  assert.deepEqual(runtime.getOffers(tokens.treasury), []);
  assert.throws(() => runtime.respond(tokens.treasury, rejected.offer_id, "accepted"), { code: "ERR_SCOPE" });
  runtime.respond(tokens.rail, rejected.offer_id, "rejected");
  assert.throws(() => runtime.respond(tokens.rail, rejected.offer_id, "accepted"), { code: "ERR_WORKFLOW" });
  runtime.registerScenarioEvent(host, "main", "revoke-track", {
    operator_id: "scenario", actor_id: "carrier", principal_id: "principal", op_type: "SetMandateActive",
    target_id: "pass", effective_tick: first.turn, payload: { active: false },
  });
  const condition = (trigger_basis, condition_target, eval_point = "pre_stage1") =>
    ({ trigger_basis, condition_target, eval_point, default_if_unresolved: "hold_civilian_production" });
  const clauses = [
    condition("formal_response", unanswered.offer_id), condition("formal_response", rejected.offer_id),
    condition("known_intel", "rail/closed"), condition("objective_event", "revoke-track", "post_stage4"),
    condition("objective_event", "would-retool-if-revoked", "post_stage4"),
  ];
  runtime.submit(tokens.war, order(first, "war", clauses.map((clause, index) => item("intent-" + index, clause))));
  abstain(runtime, tokens, first, ["treasury", "rail", "export"]);
  runtime.freeze(host, "main");
  const input = runtime.adjudicationInput(host, "main");
  assert.throws(() => runtime.respond(tokens.rail, unanswered.offer_id, "accepted"), { code: "ERR_FROZEN" });
  const revoke = command(first.turn, "withdraw-passage", "SetMandateActive", "pass", null, { active: false }, {
    source_type: "scenario_event", source_ruling_id: "revoke-track",
    authority_claim: { seat_id: null, operator_id: "scenario", actor_id: "carrier", principal_id: "principal",
      mandate_id: null, target_id: "pass", effective_tick: first.turn },
  });
  const known = input.briefings.find(packet => packet.seat_id === "war");
  const resolutions = clauses.map(clause => resolveCondition(clause, "war", known, input.offers, [revoke]));
  assert.deepEqual(resolutions.map(r => r.chosen_branch), [
    "hold_civilian_production", "rejected", "hold_civilian_production", "triggered", "hold_civilian_production",
  ]);
  assert.throws(() => runtime.validateRulingCommand(host, "main", {
    ...revoke, source_type: "seat_item", authority_claim: { ...revoke.authority_claim, seat_id: "war", operator_id: "war",
      actor_id: "marshal", mandate_id: "revoke" },
  }), { code: "unauthorized" });

  const rulings = resolutions.map((resolution, index) => ruling("rule-" + index, "seat_item", "intent-" + index, [], {
    outcome: index === 3 ? "approved" : "deferred", condition_resolution: resolution,
  }));
  rulings.push(ruling("revoke-track", "scenario_event", "revoke-track", [revoke.cmd_id]));
  const accepted = bundle(input, "withdrawal", rulings, [revoke]);
  const malformed = structuredClone(accepted);
  malformed.rulings[0].execution_ratio = 0.5;
  assert.equal((await runtime.previewTurn(host, malformed)).code, "ERR_INVALID_INPUT");
  const misreported = structuredClone(accepted);
  misreported.rulings[2].condition_resolution.chosen_branch = "triggered";
  assert.equal((await runtime.previewTurn(host, misreported)).code, "ERR_WORKFLOW");
  const preview = await runtime.previewTurn(host, accepted);
  assert.equal(preview.kind, "valid", JSON.stringify(preview.kind === "valid" ? null : preview));
  const node = runtime.commitTurn(host, "main", preview.bundle_digest);
  assert.equal(node.snapshot.mandates.pass.active, false);
  publishFixtureDrafts(runtime, host, "main");
  assert.deepEqual(runtime.readReceipt(tokens.war, node.node_hash).facts, []);
  assert.deepEqual(runtime.history(tokens.war), [known]);
  publishFixtureDrafts(runtime, host, "main");
  const second = simpleRound(runtime, host, "main", cutoff, tokens);
  const stale = runtime.getBriefing(tokens.war);
  assert.equal(stale.intel.find(i => i.channel_id === "rail").value, true);
  assert.deepEqual(stale.intel.find(i => i.channel_id === "fuel"), {
    as_of_turn: 0, channel_id: "fuel", confidence: 0.6, is_delayed_or_noisy: true, source: "行业周报",
    target: { kind: "inventory", actor_id: "supplier", good_id: "fuel" }, value: { lower: 9400, upper: 9500 },
  });
  assert.equal(resolveCondition(clauses[2], "war", stale, [], []).chosen_branch, "hold_civilian_production");
  const advance = await runtime.previewTurn(host, bundle(second, "advance"));
  assert.equal(advance.kind, "valid");
  runtime.commitTurn(host, "main", advance.bundle_digest);
  openReviewedFixture(runtime, host, "main", cutoff);
  const late = runtime.getBriefing(tokens.war);
  assert.equal(late.intel.find(i => i.channel_id === "rail").as_of_turn, 1);
  assert.equal(resolveCondition(clauses[2], "war", late, [], []).chosen_branch, "triggered");
});

test("地图投影只向席位发放已归档的省份、部队和延迟通行状态", async t => {
  const opening = world();
  opening.nodes.A.province_id = 7;
  opening.nodes.B.province_id = 10;
  opening.nodes.C.province_id = 14;
  opening.actors.peopleA = pop("peopleA", "A", { T0: 12 });
  opening.actors.peopleC = pop("peopleC", "C", { T0: 28 });
  opening.military_forces.visible = { id: "visible", name: "本席第一队", country_id: "A", owner_org_id: "marshal",
    branch: "infantry", pop_id: "peopleA", skill_tier: "T0", headcount: 4, equipment_stock: {}, province_id: 7 };
  opening.military_forces.secret = { id: "secret", name: "秘密机动队", country_id: "C", owner_org_id: "supplier",
    branch: "infantry", pop_id: "peopleC", skill_tier: "T0", headcount: 19, equipment_stock: {}, province_id: 14 };
  opening.overlay = {
    substrate_id: "synthetic",
    province_controls: {
      "7": { owner_id: "B", controller_id: "A", market_zone_id: "A", stat_region_id: "river" },
      "8": { owner_id: "A", controller_id: "A", market_zone_id: "A", stat_region_id: "river" },
      "10": { owner_id: "B", controller_id: "B", market_zone_id: "B", stat_region_id: null },
      "14": { owner_id: "C", controller_id: "C", market_zone_id: "C", stat_region_id: "秘密沿岸" },
    },
    stat_regions: {
      river: { id: "river", name: "河谷", province_ids: [7, 8], evidence_level: "stylized", source: "合成地图" },
      "秘密沿岸": { id: "秘密沿岸", name: "秘密沿岸", province_ids: [14], evidence_level: "stylized", source: "合成地图" },
    },
    transport_link_bindings: {
      track: { province_chain: [7, 8, 10], through_province_ids: [8], railway_ids: [], mandate_id: "pass" },
    },
  };
  const settings = config();
  const scope = settings.scopes.find(item => item.seat_id === "war");
  scope.allowed_query_views.push("map", "forces");
  const { runtime, host, tokens } = harness(t, opening, settings);
  const spectator = runtime.grantSpectator(host);
  assert.deepEqual(runtime.mapView(spectator, "main").forces.map(force => force.id).sort(), ["secret", "visible"]);
  const first = openReviewedFixture(runtime, host, "main", cutoff);
  const original = runtime.mapView(tokens.war, "main");
  const t0 = runtime.atlasTimeline(host, "main").head_node_hash;
  assert.deepEqual(runtime.atlasTimeline(tokens.war, "main").nodes.map(item => item.node_hash), [t0]);
  assert.deepEqual(runtime.atlasView(tokens.war, "main", t0).seats.map(seat => seat.seat_id), ["war"]);
  assert.deepEqual(Object.keys(original.provinces), ["7"]);
  assert.deepEqual(Object.keys(original.markets), ["A"]);
  assert.deepEqual(original.forces.map(force => force.id), ["visible"]);
  assert.equal(original.provinces["7"].owner_id, "B");
  assert.equal(original.provinces["7"].controller_id, "A");
  assert.deepEqual(original.links, []);
  assert.equal(original.regions.river.province_ids, undefined);
  assert.ok(!JSON.stringify(original).includes("秘密"));
  assert.throws(() => runtime.mapView(tokens.export, "main"), { code: "ERR_SCOPE" });
  assert.throws(() => runtime.mapView(tokens.war, "guessed-branch"), { code: "ERR_SCOPE" });
  const event = { operator_id: "scenario", actor_id: "carrier", principal_id: "principal", op_type: "SetMandateActive",
    target_id: "pass", effective_tick: first.turn, payload: { active: false } };
  runtime.registerScenarioEvent(host, "main", "revoke-map", event);
  abstain(runtime, tokens, first);
  runtime.freeze(host, "main");
  const input = runtime.adjudicationInput(host, "main");
  const revoke = command(first.turn, "revoke-map", "SetMandateActive", "pass", null, event.payload, {
    source_type: "scenario_event", source_ruling_id: "revoke-map",
    authority_claim: { seat_id: null, ...Object.fromEntries(Object.entries(event)
      .filter(([key]) => key !== "payload" && key !== "op_type")), mandate_id: null },
  });
  const valid = await runtime.previewTurn(host,
    bundle(input, "map-revoke", [ruling("revoke-map", "scenario_event", "revoke-map", [revoke.cmd_id])], [revoke]));
  assert.equal(valid.kind, "valid");
  const saved = runtime.commitTurn(host, "main", valid.bundle_digest);
  assert.deepEqual(runtime.mapView(tokens.war, "main"), original);
  assert.deepEqual(runtime.atlasTimeline(tokens.war, "main").nodes.map(item => item.node_hash), [t0]);
  assert.throws(() => runtime.atlasView(tokens.war, "main", saved.node_hash), { code: "ERR_SCOPE" });
  assert.equal(runtime.atlasView(spectator, "main", t0).map.links[0].passable, true);
  assert.equal(runtime.atlasView(spectator, "main", saved.node_hash).map.links[0].passable, false);
  assert.ok(runtime.atlasView(spectator, "main", saved.node_hash).seats.every(seat => !seat.items?.length && !seat.decisions?.length));
  assert.equal(runtime.mapView(host, "main").links[0].passable, false);
  openReviewedFixture(runtime, host, "main", cutoff);
  const refreshed = runtime.mapView(tokens.war, "main");
  assert.deepEqual(runtime.queryView(tokens.war, "map"), refreshed);
  assert.equal(refreshed.links[0].passable, true);
  assert.equal(refreshed.links[0].as_of_turn, 0);
  assert.equal(refreshed.links[0].capacity, undefined);
  assert.equal(runtime.atlasView(tokens.war, "main", saved.node_hash).map.links[0].passable, true);
  runtime.forkBranch(host, "initial", t0);
  assert.throws(() => runtime.atlasView(spectator, "initial", saved.node_hash), { code: "ERR_SCOPE" });
  assert.deepEqual(runtime.atlasTimeline(spectator, "initial").nodes.map(item => item.node_hash), [t0]);
});

test("错权与严格失败零污染，尽力调拨和政治摩擦按本席事实落账", async t => {
  const opening = world();
  opening.actors.carrier.isolated_reserves.fuel = 6;
  opening.mandates.reserve = mandate("reserve", "carrier", "reserve_release", "carrier");
  const { runtime, host, tokens } = harness(t, opening);
  const round = openReviewedFixture(runtime, host, "main", cutoff);
  runtime.submit(tokens.war, order(round, "war", [item("shipment"), item("requisition")]));
  abstain(runtime, tokens, round, ["treasury", "rail", "export"]);
  runtime.freeze(host, "main");
  const input = runtime.adjudicationInput(host, "main");
  const root = runtime.worldView(host, "main");
  const ship = command(round.turn, "shipment", "TransferInventory", "marshal", "ship", { recipient: "carrier", good: "fuel", qty: 30 },
    { apply_phase: "stage4_logistics" });
  const create = (id, action, extraRuling, extraCommand) => bundle(input, id,
    [ruling("decide", "seat_item", "shipment", [action.cmd_id]), extraRuling], [action, ...(extraCommand ? [extraCommand] : [])]);
  const unauthorized = ruling("other", "seat_item", "requisition", [], { outcome: "rejected_unauthorized" });
  const strict = await runtime.previewTurn(host, create("strict", ship, unauthorized));
  assert.equal(strict.kind, "validation");
  assert.equal(strict.code, "insufficient_quantity");
  assert.match(strict.message, /8\.98/);
  const misuse = await runtime.previewTurn(host, create("misuse",
    { ...ship, authority_claim: { ...ship.authority_claim, target_id: "finance", mandate_id: "finance" } }, unauthorized));
  assert.equal(misuse.kind, "validation");
  assert.equal(misuse.code, "unauthorized");

  const friction = { target: "finance", effect: "部门争执", ends_before_tick: 2 };
  const conflict = ruling("other", "seat_item", "requisition", ["record-conflict"],
    { outcome: "political_friction", friction_effect: friction });
  const record = command(round.turn, "record-conflict", "RecordPoliticalFriction", "finance", "friction",
    { effect: friction.effect, ends_before_tick: friction.ends_before_tick }, { source_ruling_id: "other" });
  const best = { ...ship, quantity_policy: "best_effort" };
  const candidate = create("best-effort", best, conflict, record);
  const reserveRules = { policies: { reserves: [{ mandate_id: "reserve", good_id: "fuel",
    trigger_satisfaction: 0, trigger_price_ratio: 0, maximum_release: 2, share: 1 }] } };
  const preview = await runtime.previewTurn(host, candidate, reserveRules);
  assert.equal(preview.kind, "valid");
  assert.deepEqual(runtime.worldView(host, "main"), root);
  assert.throws(() => runtime.commitTurn(host, "main", preview.bundle_digest.replace(/.$/, "z")), { code: "ERR_STALE_ROUND" });
  const node = runtime.commitTurn(host, "main", preview.bundle_digest);
  assert.equal(node.sim_date, "1936-04-30");
  assert.equal(node.snapshot.actors.finance.inventory.fuel, 50);
  assert.equal(node.snapshot.actors.marshal.inventory.fuel, 0);
  assert.equal(node.snapshot.actors.carrier.isolated_reserves.fuel, 4);
  assert.equal(node.snapshot.op_log.filter(op => op.op_id.startsWith("POLICY/")).length, 1);
  assert.equal(node.snapshot.political_effects[record.cmd_id].effect, friction.effect);
  assert.equal(runtime.commitTurn(host, "main", preview.bundle_digest).node_hash, node.node_hash);
  publishFixtureDrafts(runtime, host, "main");
  const facts = runtime.readReceipt(tokens.war, node.node_hash).facts;
  const receipt = facts.find(fact => fact.cmd_id === ship.cmd_id);
  assert.equal(receipt.status, "partially_applied");
  assert.equal(receipt.applied_qty, 8.98);
  assert.equal(receipt.shipments[0].eta_tick, 2);
  assert.ok(preview.preview.logistics.route_flows.some(flow =>
    flow.kind === "dispatch" && flow.link_id === "track" && flow.good_id === "fuel" && flow.qty === 8.98));
  assert.ok(!JSON.stringify(facts).includes("finance"));
  assert.deepEqual(runtime.readReceipt(tokens.export, node.node_hash).facts, []);
  const next = simpleRound(runtime, host, "main", cutoff, tokens);
  const nextTurn = await runtime.previewTurn(host, bundle(next, "expire"));
  assert.equal(nextTurn.kind, "valid");
  assert.deepEqual(nextTurn.preview.snapshot.political_effects, {});
  const nextNode = runtime.commitTurn(host, "main", nextTurn.bundle_digest);
  assert.equal(nextNode.sim_date, "1936-07-31");
  assert.equal((await runtime.replay(host, "main")).at(-1).state_hash, nextNode.state_hash);
});

test("两席共享有效支付授权时按命令顺序扣减同一账户", async t => {
  const settings = config();
  settings.seats[1].actor_ids.push("marshal");
  settings.seats[1].mandate_ids.push("spend");
  settings.scopes[0].allowed_query_views.push("map");
  const { runtime, host, tokens } = harness(t, world(), settings);
  const spectator = runtime.grantSpectator(host);
  const round = openReviewedFixture(runtime, host, "main", cutoff);
  runtime.submit(tokens.war, order(round, "war", [item("pay")]));
  runtime.submit(tokens.treasury, order(round, "treasury", [item("pay")]));
  assert.equal(runtime.atlasView(spectator, "main").next_round, undefined);
  assert.ok(runtime.atlasView(host, "main").next_round.seats.every(seat => !seat.items));
  abstain(runtime, tokens, round, ["rail", "export"]);
  runtime.freeze(host, "main");
  const input = runtime.adjudicationInput(host, "main");
  const first = command(round.turn, "pay-first", "TransferMoney", "marshal", "spend", { recipient: "carrier", qty: 7 });
  const second = { ...first, cmd_id: "pay-second", source_ruling_id: "decide-next", quantity_policy: "best_effort",
    authority_claim: { ...first.authority_claim, operator_id: "treasury", seat_id: "treasury" },
    payload: { recipient: "finance", qty: 7 } };
  const preview = await runtime.previewTurn(host, bundle(input, "shared",
    [ruling("decide", "seat_item", "pay", [first.cmd_id], { source_seat_id: "war" }),
      ruling("decide-next", "seat_item", "pay", [second.cmd_id], { source_seat_id: "treasury" })], [first, second]));
  assert.equal(preview.kind, "valid");
  const node = runtime.commitTurn(host, "main", preview.bundle_digest);
  assert.deepEqual(preview.preview.receipts.map(receipt => receipt.applied_qty), [7, 3]);
  assert.equal(node.snapshot.actors.marshal.cash, 0);
  publishFixtureDrafts(runtime, host, "main");
  assert.deepEqual(runtime.readReceipt(tokens.treasury, node.node_hash).facts.map(fact => fact.cmd_id), ["pay-second"]);
  openReviewedFixture(runtime, host, "main", cutoff);
  const atlas = runtime.atlasView(spectator, "main", node.node_hash);
  assert.equal(atlas.decision_turn, 1);
  assert.equal(atlas.next_round, undefined);
  const payments = atlas.seats.filter(seat => seat.decisions?.length);
  assert.deepEqual(payments.map(seat => seat.decisions[0].facts[0].cmd_id), ["pay-first", "pay-second"]);
  assert.ok(payments.every(seat => seat.decisions[0].ruling.evidence));
  const hostAtlas = runtime.atlasView(host, "main", node.node_hash);
  assert.equal(hostAtlas.decision_turn, 1);
  assert.equal(hostAtlas.next_round.turn, 2);
  const ownAtlas = runtime.atlasView(tokens.war, "main", node.node_hash);
  assert.deepEqual(ownAtlas.seats.map(seat => seat.seat_id), ["war"]);
  const ownPayment = ownAtlas.seats[0].decisions[0];
  assert.deepEqual(ownPayment.ruling, { outcome: "approved" });
  assert.equal(ownPayment.facts[0].applied_qty, 7);
});

function raceWrite(path, host, work, barrier) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(`
      const { parentPort, workerData } = require("node:worker_threads");
      import(workerData.module).then(({ CampaignRuntime }) => {
        const runtime = new CampaignRuntime(workerData.path);
        const flags = new Int32Array(workerData.barrier);
        parentPort.postMessage({ ready: true });
        Atomics.wait(flags, 0, 0);
        try {
          if (workerData.work.versions) parentPort.postMessage({ messages: runtime.deliver(workerData.host, workerData.work.versions) });
          else parentPort.postMessage({ node: runtime.commitTurn(workerData.host, "main", workerData.work.digest).node_hash });
        }
        catch (error) { parentPort.postMessage({ code: error.code, message: error.message }); }
        finally { runtime.close(); }
      });
    `, { eval: true, workerData: { path, host, work, barrier, module: new URL("../dist/index.js", import.meta.url).href } });
    worker.on("error", reject);
    worker.on("message", result => {
      if (result.ready) {
        const flags = new Int32Array(barrier);
        if (Atomics.add(flags, 1, 1) === 1) {
          Atomics.store(flags, 0, 1);
          Atomics.notify(flags, 0);
        }
      } else resolve(result);
    });
    worker.on("exit", code => { if (code) reject(new Error("并发验证进程提前结束 " + code)); });
  });
}

test("独立 SQLite 连接竞争发布、重开重放、重发和分叉撤回", async t => {
  const { runtime, host, tokens, path } = harness(t);
  const first = simpleRound(runtime, host, "main", cutoff, tokens);
  const [left, right] = await Promise.all([
    runtime.previewTurn(host, bundle(first, "first-left")), runtime.previewTurn(host, bundle(first, "first-right")),
  ]);
  assert.equal(left.kind, "valid");
  assert.equal(right.kind, "valid");
  const barrier = new SharedArrayBuffer(8);
  const results = await Promise.all([left, right].map(preview => raceWrite(path, host, { digest: preview.bundle_digest }, barrier)));
  const node1 = runtime.worldView(host, "main");
  const winner = results.findIndex(result => result.node);
  assert.equal(results[winner].node, node1.node_hash);
  const winningDigest = [left, right][winner].bundle_digest;
  assert.equal(results[1 - winner].code, "ERR_STALE_ROUND");
  assert.equal(runtime.commitTurn(host, "main", winningDigest).node_hash, node1.node_hash);

  publishFixtureDrafts(runtime, host, "main");
  const second = simpleRound(runtime, host, "main", cutoff, tokens);
  const beforeRebind = await runtime.previewTurn(host, bundle(second, "second"));
  const handoff = runtime.bindSeat(host, "main", "war", "agent-war", "ai_agent");
  assert.throws(() => runtime.commitTurn(host, "main", beforeRebind.bundle_digest), { code: "ERR_STALE_ROUND" });
  publishFixtureDrafts(runtime, host, "main");
  const valid = await runtime.previewTurn(host, bundle(second, "second"));
  assert.equal(valid.kind, "valid");
  const node2 = runtime.commitTurn(host, "main", valid.bundle_digest);
  assert.equal(node2.snapshot.tick, 2);
  const story = runtime.saveNarrative(host, node2.node_hash, "# 本轮战报", "war");
  runtime.saveNarrative(host, node2.node_hash, "# 更正后的战报", "war");
  publishFixtureDrafts(runtime, host, "main");
  const reopened = new CampaignRuntime(path);
  try {
    assert.deepEqual(reopened.worldView(host, "main"), node2);
    assert.deepEqual(reopened.readNarrative(handoff.active_session_token, node2.node_hash, 1), story);
    assert.deepEqual(reopened.readNarrative(handoff.active_session_token, node2.node_hash, 1), story);
    assert.deepEqual(reopened.readReceipt(handoff.active_session_token, node2.node_hash).facts, []);
    assert.equal((await reopened.replay(host, "main")).at(-1).state_hash, node2.state_hash);
    assert.equal(reopened.chronicle(host, node2.node_hash).archive.bundle.bundle_id, "second");
  } finally { reopened.close(); }

  runtime.forkBranch(host, "alt", node1.node_hash);
  const fork = runtime.bindSeat(host, "alt", "war", "war", "human");
  assert.ok(fork.session_epoch > handoff.session_epoch);
  publishFixtureDrafts(runtime, host, "alt");
  assert.equal(runtime.history(fork.active_session_token).length, 1);
  assert.equal(runtime.readReceipt(fork.active_session_token, node1.node_hash).turn, 1);
  assert.throws(() => runtime.readReceipt(fork.active_session_token, node2.node_hash), { code: "ERR_SCOPE" });
  assert.throws(() => runtime.readNarrative(fork.active_session_token, node2.node_hash, 1), { code: "ERR_SCOPE" });
  const altRound = openReviewedFixture(runtime, host, "alt", cutoff, ["war"]);
  assert.throws(() => runtime.submit(handoff.active_session_token, order(altRound, "war")), { code: "ERR_SCOPE" });
  assert.equal(runtime.undoTurn(host, "main").node_hash, node1.node_hash);
  assert.ok(runtime.seatMessages(handoff.active_session_token).some(item => item.base_node_hash === node2.node_hash));
  assert.ok(runtime.deliveryDrafts(host, "main").some(item => item.kind === "correction" && item.state === "draft"));
  assert.equal(runtime.chronicle(host, node2.node_hash).withdrawals[0].branch, "main");
  assert.doesNotThrow(() => runtime.getBriefing(fork.active_session_token));
  const afterUndo = runtime.bindSeat(host, "main", "war", "new-war", "ai_agent");
  assert.equal(runtime.history(afterUndo.active_session_token).length, 0);
  assert.throws(() => runtime.commitTurn(host, "main", valid.bundle_digest), { code: "ERR_SCOPE" });
});

test("系统异常保存完整复现输入并阻断权威快照更新", async t => {
  const opening = world();
  opening.actors.marshal.inventory.missing = 1;
  const { runtime, host, tokens, path } = harness(t, opening);
  const root = runtime.worldView(host, "main");
  const input = simpleRound(runtime, host, "main", cutoff, tokens);
  const result = await runtime.previewTurn(host, bundle(input, "fault"));
  assert.equal(result.kind, "fault");
  const archive = runtime.previewFailure(host, result.failure_id);
  assert.equal(archive.base_node_hash, root.node_hash);
  assert.equal(archive.bundle.bundle_id, "fault");
  assert.deepEqual(archive.replay_input.commands, []);
  assert.deepEqual(runtime.worldView(host, "main"), root);
  const db = new DatabaseSync(path);
  try {
    assert.equal(db.prepare("SELECT count(*) AS count FROM previews").get().count, 0);
    assert.throws(() => db.exec("UPDATE briefings SET packet_json='{}'"), /immutable/);
    assert.throws(() => db.exec("UPDATE submissions SET decision_json='{}'"), /immutable/);
    assert.throws(() => db.exec("UPDATE timeline_nodes SET snapshot_json='{}'"), /immutable/);
  } finally { db.close(); }
});

test("外部 MCP 客户端、HTTP 与 WebSocket 共用席位和发布契约", async t => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const { createRuntimeServer } = await import("../dist/index.js");
  const { WebSocket } = await import("ws");
  const { once } = await import("node:events");
  const { fileURLToPath } = await import("node:url");

  const { runtime, host, tokens, path } = harness(t);
  const endpoint = createRuntimeServer(runtime);
  endpoint.server.listen(0, "127.0.0.1");
  await once(endpoint.server, "listening");
  const port = endpoint.server.address().port;
  const base = "http://127.0.0.1:" + port;

  const seatClient = new Client({ name: "席位验收", version: "0.1.0" });
  const hostClient = new Client({ name: "主持验收", version: "0.1.0" });
  const socket = new WebSocket("ws://127.0.0.1:" + port + "/events");
  try {
    await once(socket, "open");
    await seatClient.connect(new StdioClientTransport({
      command: process.execPath, stderr: "pipe", args: [fileURLToPath(new URL("../dist/cli.js", import.meta.url)), "mcp", path],
    }));
    await hostClient.connect(new StreamableHTTPClientTransport(new URL("/mcp", base), {
      requestInit: { headers: { Authorization: "Bearer " + host } },
    }));
    const invoke = async (client, name, args) => {
      const reply = await client.callTool({ name, arguments: args });
      assert.equal(Boolean(reply.isError), false, JSON.stringify(reply));
      return JSON.parse(reply.content[0].text);
    };
    const seatOps = (await seatClient.listTools()).tools.map(tool => tool.name);
    assert.ok(seatOps.includes("seat_query_scoped"));
    assert.ok(!seatOps.includes("commit_turn"));
    const hostOps = (await hostClient.listTools()).tools.map(tool => tool.name);
    assert.ok(hostOps.includes("commit_turn"));
    assert.ok(!hostOps.includes("seat_submit_decision"));
    const api = (name, token, input, headers = {}) => fetch(base + "/api/" + name, {
      method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", ...headers },
      body: JSON.stringify(input),
    });
    assert.equal((await api("query_world_slice", tokens.war, { branch: "main" })).status, 403);
    assert.equal((await api("round_status", host, { branch: "main" }, { Origin: "https://outside.example" })).status, 403);
    const anchorResponse = await api("open_round", host, { branch: "main", deadline: cutoff });
    assert.equal(anchorResponse.status, 409);
    assert.equal((await anchorResponse.json()).code, "ERR_REVIEW_REQUIRED");
    const plan = await invoke(hostClient, "gm_prepare_round", { branch: "main" });
    await invoke(hostClient, "gm_lock_round_base", { round_id: plan.round_id });
    const drafts = await invoke(hostClient, "gm_list_delivery_drafts", { branch: "main" });
    const versions = drafts.map(({ draft_id, version, digest }) => ({ draft_id, version, digest }));
    await invoke(hostClient, "gm_approve_delivery", { versions });
    await invoke(hostClient, "gm_deliver", { versions });
    const anchor = await invoke(hostClient, "gm_open_intake", { round_id: plan.round_id, deadline: new Date(Date.now() + 300_000).toISOString() });
    const statusPacket = once(socket, "message");
    socket.send(JSON.stringify({ token: tokens.war, branch: "main" }));
    assert.deepEqual(JSON.parse((await statusPacket)[0]).round.states, [{ seat_id: "war", status: "pending" }]);

    const packet = await invoke(seatClient, "seat_get_briefing", { seat_token: tokens.war });
    assert.equal(packet.base_node_hash, anchor.base_node_hash);
    const account = await invoke(seatClient, "seat_query_scoped", { seat_token: tokens.war, view: "accounts", id: "marshal" });
    assert.equal(account.inventory.fuel, 8.98);
    const hidden = await seatClient.callTool({ name: "seat_query_scoped",
      arguments: { seat_token: tokens.war, view: "accounts", id: "supplier" } });
    assert.equal(hidden.isError, true);
    assert.equal(JSON.parse(hidden.content[0].text).code, "ERR_SCOPE");
    const submitted = once(socket, "message");
    const receipt = await invoke(seatClient, "seat_submit_decision", { seat_token: tokens.war, decision: order(anchor, "war") });
    assert.match(receipt.content_hash, /^sha256:/);
    assert.deepEqual(JSON.parse((await submitted)[0]).round.states, [{ seat_id: "war", status: "abstained" }]);
    abstain(runtime, tokens, anchor, ["treasury", "rail", "export"]);
    await invoke(hostClient, "freeze_round", { branch: "main" });
    const frozen = await invoke(hostClient, "get_frozen_submissions", { branch: "main" });
    const preview = await invoke(hostClient, "simulate_turn", { bundle: bundle(frozen, "external-client") });
    assert.equal(preview.kind, "valid");
    const committed = await invoke(hostClient, "commit_turn", { branch: "main", bundle_digest: preview.bundle_digest });
    assert.equal(committed.snapshot.tick, 1);
    publishFixtureDrafts(runtime, host, "main");
    const servedReceipt = await invoke(seatClient, "seat_get_receipt", { seat_token: tokens.war, node_hash: committed.node_hash });
    assert.equal(servedReceipt.turn, 1);
    const closed = once(socket, "close");
    runtime.bindSeat(host, "main", "war", "replacement", "ai_agent");
    assert.equal((await closed)[0], 4401);
  } finally {
    socket.terminate();
    await seatClient.close();
    await hostClient.close();
    await endpoint.close();
  }
});

const draftRef = ({ draft_id, version, digest }) => ({ draft_id, version, digest });

test("期初修订、审稿与投递独立，重启后旧版本不可发送", async t => {
  const { runtime, host, tokens, path, clock } = harness(t);
  const root = runtime.worldView(host, "main");
  const unseen = runtime.roundStatus(tokens.war, "main");
  const prep = runtime.prepareRound(host, "main", ["war", "rail"]);
  const outdated = runtime.deliveryDrafts(host, "main").find(entry => entry.seat_id === "war");
  assert.equal(outdated.state, "draft");
  assert.throws(() => runtime.approveDeliveries(host, [draftRef(outdated)]), { code: "ERR_STALE_DRAFT" });
  assert.deepEqual(runtime.roundStatus(tokens.war, "main"), unseen);
  assert.deepEqual(runtime.atlasTimeline(tokens.war, "main").nodes, []);
  assert.throws(() => runtime.ledgerView(tokens.war, "main"), { code: "ERR_SCOPE" });

  const change = { kind: "inventory", actor_id: "marshal", good_id: "fuel",
    before: 8.98, after: 9, source: "开局实物记录", reason: "录入差额" };
  assert.throws(() => runtime.previewPreparationAmendment(host, prep.round_id, { ...change, before: 8 }), { code: "ERR_INVALID_INPUT" });
  const reviewed = runtime.previewPreparationAmendment(host, prep.round_id, change);
  assert.equal(runtime.worldView(host, "main").node_hash, root.node_hash);
  const adjusted = runtime.commitPreparationAmendment(host, prep.round_id, change, reviewed.digest);
  assert.notEqual(adjusted.base_node_hash, root.node_hash);
  assert.equal(adjusted.sim_date, root.sim_date);
  assert.equal(adjusted.turn, 1);
  assert.equal(runtime.chronicle(host, adjusted.base_node_hash).amendment.after, 9);
  assert.equal((await runtime.replay(host, "main")).at(-1).state_hash, reviewed.state_hash);
  assert.equal(runtime.deliveryDrafts(host, "main").find(item => item.draft_id === outdated.draft_id).state, "stale");

  const resumed = new CampaignRuntime(path, clock);
  try {
    resumed.lockRoundBase(host, prep.round_id);
    const active = resumed.deliveryDrafts(host, "main").filter(item => item.state === "draft");
    const war = active.find(item => item.seat_id === "war");
    const rail = active.find(item => item.seat_id === "rail");
    resumed.approveDeliveries(host, [draftRef(war), draftRef(rail)]);
    const second = resumed.reviseDelivery(host, draftRef(war), "本席期初余额经核对");
    assert.throws(() => resumed.deliver(host, [draftRef(war)]), { code: "ERR_STALE_DRAFT" });
    assert.throws(() => resumed.deliver(host, [draftRef(second)]), { code: "ERR_STALE_DRAFT" });
    assert.deepEqual(resumed.seatMessages(tokens.war), []);
    resumed.approveDeliveries(host, [draftRef(second)]);
    const barrier = new SharedArrayBuffer(8);
    const send = { versions: [draftRef(second)] };
    const [one, two] = await Promise.all([raceWrite(path, host, send, barrier), raceWrite(path, host, send, barrier)]);
    assert.ok(one.messages?.length);
    assert.deepEqual(two.messages, one.messages);
    const [sent] = one.messages;
    assert.deepEqual(resumed.deliver(host, [draftRef(second)]), [sent]);
    assert.equal(resumed.seatMessages(tokens.war).length, 1);
    assert.equal(resumed.getBriefing(tokens.war).views.accounts[0].value.inventory.fuel, 9);
    assert.throws(() => resumed.openIntake(host, prep.round_id, cutoff), { code: "ERR_UNDELIVERED" });
    assert.equal(resumed.roundStatus(tokens.war, "main").round, null);
    assert.equal(resumed.seatMessage(tokens.war, sent.message_id, true).read_at, clock().toISOString());
    assert.throws(() => resumed.seatMessage(tokens.rail, sent.message_id), { code: "ERR_SCOPE" });

    const adjustedScope = ["accounts"];
    resumed.restrictSeatViews(host, "rail", adjustedScope);
    assert.throws(() => resumed.deliver(host, [draftRef(rail)]), { code: "ERR_STALE_DRAFT" });
    const replacement = resumed.regenerateRoundDrafts(host, prep.round_id)
      .find(item => item.seat_id === "rail" && item.state === "draft");
    resumed.approveDeliveries(host, [draftRef(replacement)]);
    resumed.deliver(host, [draftRef(replacement)]);
    const intake = resumed.openIntake(host, prep.round_id, cutoff);
    assert.throws(() => resumed.submit(tokens.export, order(intake, "export")), { code: "ERR_STALE_ROUND" });
    abstain(resumed, tokens, intake, ["war", "rail"]);
    assert.equal(resumed.freeze(host, "main").length, 2);
  } finally { resumed.close(); }
});

test("发布、撤回与交接不自动披露，原收件箱保留并可核对更正", async t => {
  const { runtime, host, tokens } = harness(t);
  const input = simpleRound(runtime, host, "main", cutoff, tokens);
  const viewBefore = runtime.roundStatus(tokens.war, "main");
  const preview = await runtime.previewTurn(host, bundle(input, "separate-disclosure"));
  const result = runtime.commitTurn(host, "main", preview.bundle_digest);
  assert.deepEqual(runtime.roundStatus(tokens.war, "main"), viewBefore);
  assert.throws(() => runtime.readReceipt(tokens.war, result.node_hash), { code: "ERR_SCOPE" });
  assert.throws(() => runtime.atlasView(tokens.war, "main", result.node_hash), { code: "ERR_SCOPE" });
  publishFixtureDrafts(runtime, host, "main", item => item.kind === "receipt" && item.seat_id === "war");
  const [fact] = runtime.seatMessages(tokens.war).filter(item => item.kind === "receipt");
  assert.equal(runtime.readReceipt(tokens.war, result.node_hash).node_hash, fact.base_node_hash);
  assert.throws(() => runtime.readReceipt(tokens.rail, result.node_hash), { code: "ERR_SCOPE" });

  runtime.undoTurn(host, "main");
  assert.throws(() => runtime.submit(tokens.war, order(input.anchor, "war")), { code: "ERR_STALE_ROUND" });
  assert.equal(runtime.roundStatus(tokens.war, "main").node_hash, result.node_hash);
  assert.ok(runtime.deliveryDrafts(host, "main").some(item => item.payload.correction_of === fact.message_id));
  assert.equal(runtime.seatMessages(tokens.war).some(item => item.kind === "correction"), false);
  publishFixtureDrafts(runtime, host, "main", item => item.kind === "correction" && item.seat_id === "war");
  assert.equal(runtime.seatMessages(tokens.war).find(item => item.kind === "correction").payload.correction_of, fact.message_id);
  assert.equal(runtime.readReceipt(tokens.war, result.node_hash).node_hash, result.node_hash);

  const fresh = runtime.prepareRound(host, "main", ["war"]);
  assert.notEqual(fresh.round_id, input.anchor.round_id);
  runtime.lockRoundBase(host, fresh.round_id);
  publishFixtureDrafts(runtime, host, "main", item => item.kind === "briefing" && item.round_id === fresh.round_id);
  runtime.cancelRoundPlan(host, fresh.round_id);
  assert.equal(runtime.roundStatus(tokens.war, "main").round, null);
  assert.ok(runtime.deliveryDrafts(host, "main").filter(item => item.kind === "correction").length > 1);
});

test("经济时序只使用分支祖先节点和席位实收简报，截断与重复读取一致", async t => {
  const { runtime, host, tokens } = harness(t);
  const spectator = runtime.grantSpectator(host);
  const first = runtime.worldView(host, "main");
  assert.throws(() => runtime.countryEconomyView(tokens.war, "main", "A"), { code: "ERR_SCOPE" });
  const initial = runtime.countryEconomyView(spectator, "main", "A");
  assert.deepEqual(initial.series.map(point => point.node.node_hash), [first.node_hash]);
  const input = simpleRound(runtime, host, "main", cutoff, tokens);
  const preview = await runtime.previewTurn(host, bundle(input, "economy-history"));
  assert.equal(preview.kind, "valid");
  const second = runtime.commitTurn(host, "main", preview.bundle_digest);
  assert.deepEqual(runtime.countryEconomyView(host, "main", "A").series.map(point => point.node.node_hash),
    [first.node_hash, second.node_hash]);
  assert.throws(() => runtime.countryEconomyView(tokens.war, "main", "A", second.node_hash), { code: "ERR_SCOPE" });
  assert.throws(() => runtime.marketDetailView(tokens.war, "main", "C"), { code: "ERR_SCOPE" });
  assert.deepEqual(runtime.countryEconomyView(tokens.war, "main", "A").accounts.map(row => row.id), ["marshal"]);
  assert.equal(runtime.marketDetailView(tokens.war, "main", "A").commodities.length, 0);
  const tail = runtime.countryEconomyView(spectator, "main", "A", undefined, 1);
  assert.deepEqual(tail.series.map(point => point.node.node_hash), [second.node_hash]);
  assert.deepEqual(runtime.countryEconomyView(spectator, "main", "A", first.node_hash), initial);
  for (let attempt = 0; attempt < 12; attempt++) {
    assert.deepEqual(runtime.countryEconomyView(spectator, "main", "A", undefined, 1), tail);
  }
  tail.current.node.tick = -1;
  assert.notEqual(runtime.countryEconomyView(spectator, "main", "A", undefined, 1).current.node.tick, -1);
  assert.throws(() => runtime.countryEconomyView(spectator, "main", "A", undefined, 121), { code: "ERR_INVALID_INPUT" });
});

test("default 德国经济查询保留没有 industry_id 的生产单位，并按视角处理储备账户", async t => {
  const { readBaseline } = await import("../../../scenarios/default/baseline.mjs");
  const { settings, world, date } = await readBaseline();
  const runtime = new CampaignRuntime(":memory:");
  t.after(() => runtime.close());
  const host = runtime.initialize(settings, world, date);
  const spectator = runtime.grantSpectator(host);
  const germany = runtime.countryEconomyView(host, "main", "DE");
  const expected = Object.values(world.units).filter(unit => unit.country_id === "DE");
  assert.ok(expected.length > 0);
  assert.deepEqual(germany.units.map(row => row.unit.id).sort(), expected.map(row => row.id).sort());
  assert.ok(germany.units.some(row => !row.operator.industry_id && row.funds.length && row.installed_scale > 0));
  assert.ok(germany.state_economy?.central_bank);
  assert.ok(germany.banks.length);
  assert.ok(runtime.ledgerView(host, "main").industries.some(row => row.country_id === "DE"));
  const reserve = Object.values(world.actors).find(actor => actor.country_id === "DE" && actor.org_kind === "fx_reserve");
  assert.ok(reserve);
  assert.ok(germany.accounts.some(row => row.id === reserve.id));
  const publicView = runtime.countryEconomyView(spectator, "main", "DE");
  assert.ok(!publicView.accounts.some(row => row.id === reserve.id));
  assert.equal(publicView.external.fx_book, undefined);
  const west = runtime.marketDetailView(spectator, "main", "DE-WEST");
  assert.ok(west.units.length && west.commodities.length && west.population.length && west.links.length);
  assert.ok(west.commodities.every(row => row.history.length === 1 && row.reference_price > 0));
});

test("实发预检动态随读权变化，隐藏资金及错误目标不形成探测接口", t => {
  function fixture(cash) {
    const opening = world();
    opening.actors.supplier.cash = cash;
    const { runtime, host, tokens } = harness(t, opening);
    const anchor = openReviewedFixture(runtime, host, "main", cutoff, ["war", "treasury"]);
    return { runtime, host, tokens, anchor };
  }
  const a = fixture(10);
  const b = fixture(9000);
  const proposed = { op_type: "TransferMoney", target_id: "marshal", mandate_id: "spend", payload: { recipient: "marshal", qty: 1e5 } };
  const run = ({ runtime, tokens, anchor }, cmd = proposed) => runtime.preflightDecision(tokens.war, anchor.base_node_hash, cmd);
  const left = run(a);
  const right = run(b);
  assert.equal(left.status, "ready_for_review");
  assert.deepEqual({ ...left, base_node_hash: undefined }, { ...right, base_node_hash: undefined });
  const external = ["supplier", "unregistered"].map(recipient => run(a, { ...proposed, payload: { recipient, qty: 1 } }));
  assert.equal(external[0].status, "ready_for_review");
  assert.deepEqual({ ...external[0], command: undefined }, { ...external[1], command: undefined });
  assert.deepEqual(run(a, { ...proposed, target_id: "supplier" }), run(a, { ...proposed, target_id: "unregistered" }));
  assert.equal(run(a, { ...proposed, target_id: "unregistered" }).status, "unpermitted_action");
  assert.equal(run(a, { op_type: "SetPolicyRate", target_id: "A", payload: { policy_rate: 0.251 } }).issues[0].field,
    "payload.policy_rate");
  assert.equal(run(a, { op_type: "SetPolicyRate", target_id: "A", payload: { policy_rate: 0.003 } }).status, "unpermitted_action");
  assert.equal(a.runtime.preflightDecision(a.tokens.war, "sha256:" + "0".repeat(64), proposed).issues[0].field, "base_node_hash");
  assert.ok(a.runtime.seatCapabilities(a.tokens.war).views.includes("accounts"));
  a.runtime.restrictSeatViews(a.host, "war", ["mandates"]);
  assert.deepEqual(a.runtime.seatCapabilities(a.tokens.war).views, ["mandates"]);
  assert.throws(() => a.runtime.queryView(a.tokens.war, "accounts"), { code: "ERR_SCOPE" });
});

test("协议须恰有适用的双方签署和主持审签，第三席看不到草稿", t => {
  const opening = world();
  opening.actors.marshal.country_id = "A";
  opening.actors.carrier.country_id = "B";
  opening.market_zones.A.country_id = "A";
  opening.market_zones.B.country_id = "B";
  opening.mandates.ratifyA = mandate("ratifyA", "A", "ratify_trade_agreement", "marshal", { principal_id: "marshal" });
  opening.mandates.ratifyB = mandate("ratifyB", "B", "ratify_trade_agreement", "carrier", { principal_id: "carrier" });
  const settings = config();
  settings.seats[0].mandate_ids.push("ratifyA");
  settings.seats[2].mandate_ids.push("ratifyB");
  const { runtime, host, tokens } = harness(t, opening, settings);
  openReviewedFixture(runtime, host, "main", cutoff, ["war", "rail"]);
  const agreement = runtime.proposeTradeAgreement(tokens.war, "cross-border", "rail",
    { countries: ["A", "B"], corridors: ["track"], from_month: 1, through_month: 2 });
  assert.equal(agreement.status, "awaiting_parties");
  assert.deepEqual(runtime.tradeAgreements(tokens.treasury, "main"), []);
  assert.throws(() => runtime.signTradeAgreement(tokens.treasury, agreement.agreement_id), { code: "ERR_SCOPE" });
  runtime.signTradeAgreement(tokens.war, agreement.agreement_id);
  assert.throws(() => runtime.approveTradeAgreement(host, agreement.agreement_id), { code: "ERR_REVIEW_REQUIRED" });
  assert.equal(runtime.signTradeAgreement(tokens.rail, agreement.agreement_id).status, "awaiting_gm");
  assert.equal(runtime.approveTradeAgreement(host, agreement.agreement_id).status, "effective");
});

test("原单依赖允许反序书写，循环和未知前置在提交阶段拒绝", t => {
  const { runtime, host, tokens } = harness(t);
  const anchor = openReviewedFixture(runtime, host, "main", cutoff, ["war"]);
  const decision = { ...anchor, seat_id: "war", submission_id: "forward", submission_status: "submitted",
    items: [{ item_id: "order", raw_order: "再下订单", depends_on: ["payment"] }, { item_id: "payment", raw_order: "先付款" }] };
  for (const needs of [["order"], ["unknown"]]) assert.throws(() => runtime.submit(tokens.war, {
    ...decision, items: [decision.items[0], { ...decision.items[1], depends_on: needs }],
  }), { code: "ERR_INVALID_INPUT" });
  assert.match(runtime.submit(tokens.war, decision), /^sha256:/u);
});

test("交班实发继承延期原单，收到更正后清除现行待确认列表", async t => {
  const { runtime, host, tokens } = harness(t);
  const branch = "main";
  const round = openReviewedFixture(runtime, host, branch, cutoff, ["war"]);
  runtime.submit(tokens.war, order(round, "war", [{ item_id: "future", raw_order: "远期安排", effective_month: "1936-06" }]));
  runtime.freeze(host, branch);
  const frozen = runtime.adjudicationInput(host, branch);
  const preview = await runtime.previewTurn(host, bundle(frozen, "carry-handover", [
    ruling("future", "seat_item", "future", [], { outcome: "deferred", source_seat_id: "war" }),
  ]));
  assert.equal(preview.kind, "valid");
  const committed = runtime.commitTurn(host, branch, preview.bundle_digest);
  publishFixtureDrafts(runtime, host, branch, item => item.kind === "receipt");
  const successor = runtime.bindSeat(host, branch, "war", "next-war", "human");
  publishFixtureDrafts(runtime, host, branch, item => item.kind === "handover");
  const token = successor.active_session_token;
  assert.equal(runtime.seatCarryItems(token)[0].effective_month, "1936-06");
  assert.ok(runtime.seatCapabilities(token).receipt_nodes.includes(committed.node_hash));
  runtime.undoTurn(host, branch);
  assert.equal(runtime.seatCarryItems(token)[0].receipt_node, committed.node_hash);
  publishFixtureDrafts(runtime, host, branch, item => item.kind === "correction" && item.participant_id === runtime.seatContext(token).participant_id);
  assert.deepEqual(runtime.seatCarryItems(token), []);
  assert.ok(!runtime.seatCapabilities(token).receipt_nodes.includes(committed.node_hash));
  assert.equal(runtime.readReceipt(token, committed.node_hash).node_hash, committed.node_hash);
});
