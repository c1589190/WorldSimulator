import { openReviewedFixture, publishFixtureDrafts } from "../reviewed-fixture.mjs";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { CampaignRuntime } from "@worldsim/runtime";
import { ids, openEurope, seats, zones } from "./scenario.mjs";

const { values, positionals } = parseArgs({ allowPositionals: false, options: {
  era: { type: "string", default: "1936" },
  map: { type: "string", default: "local_maps/compiled/europe/substrate.json" },
  dir: { type: "string" },
  rehearse: { type: "boolean", default: false },
} });
assert.equal(positionals.length, 0);
const era = values.era;
const directory = resolve(values.dir ?? ".local/europe-" + era + "-pilot");
const { opening, settings, model, date } = await openEurope(resolve(values.map), era);
await mkdir(dirname(directory), { recursive: true });
await mkdir(directory, { mode: 0o700 });
const db = join(directory, "campaign.sqlite");

function bind(runtime, host, branch) {
  return Object.fromEntries(Object.values(seats).map(seat => {
    const binding = runtime.bindSeat(host, branch, seat, "agent/" + seat, "ai_agent");
    return [seat, binding.active_session_token];
  }));
}

function dispatch(qty) {
  return { seat: seats.belgium, id: "coal", raw: `向莫伯日钢厂发运 ${qty} 吨煤炭`, mandate: ids.ship, op: "TransferInventory",
    payload: { recipient: ids.foundry, good: "coal", qty }, apply_phase: "stage4_logistics", mode: "best_effort" };
}

function march(destination) {
  return { seat: seats.france, id: "march", raw: "将边境试演分队调往指定相邻省份", mandate: ids.move,
    op: "MoveForce", payload: { province_id: destination } };
}

function sessionOrders(tick) {
  if (tick === 1) return [
    { seat: seats.france, id: "finance", raw: "从法国财政账户向莫伯日钢厂拨付 30 测试币", mandate: ids.budget,
      op: "TransferMoney", payload: { recipient: ids.foundry, qty: 30 } },
    dispatch(20),
  ];
  if (tick === 2) return [
    march(model.relay),
    { seat: seats.france, id: "occupation", raw: "分队抵达后接管转运省并接入法国北部市场区", mandate: ids.occupy,
      op: "OccupyProvince", payload: { force_id: ids.force, market_zone_id: zones.france } },
  ];
  if (tick === 3) return [dispatch(5)];
  if (tick === 4) return [march(model.foundry)];
  if (tick === 5) return [dispatch(12)];
  return [];
}

function compileTurn(world, branch, tick, orders) {
  const commands = [];
  const rulings = [];
  const tag = `EU/${branch}/${tick}`;
  for (const order of orders) {
    const grant = world.mandates[order.mandate];
    const rule = tag + "/rule/" + order.id;
    const cmd = tag + "/cmd/" + order.id;
    commands.push({
      cmd_id: cmd, source_type: "seat_item", source_ruling_id: rule, op_type: order.op,
      apply_phase: order.apply_phase ?? "pre_stage1", quantity_policy: order.mode ?? "strict", payload: order.payload,
      authority_claim: { seat_id: order.seat, operator_id: "agent/" + order.seat,
        principal_id: grant.principal_id, actor_id: grant.agent_id, target_id: grant.target_ref,
        mandate_id: grant.id, effective_tick: tick },
    });
    rulings.push({
      ruling_id: rule, source_type: "seat_item", source_ref: order.id, source_seat_id: order.seat,
      outcome: "approved", authority_basis: order.mandate, evidence: "冻结意图、实发简报与当前剧本授权", command_ids: [cmd],
    });
  }
  return { commands, rulings, tag };
}

async function runTurn(runtime, host, branch, credentials, orders, restore = false) {
  const base = runtime.worldView(host, branch);
  const openingRound = openReviewedFixture(runtime, host, branch, new Date(Date.now() + 3600_000).toISOString());
  const { commands, rulings, tag } = compileTurn(base.snapshot, branch, openingRound.turn, orders);
  if (restore) {
    const id = tag + "/truce";
    const effect = { actor_id: ids.railway, operator_id: "scenario/europe", principal_id: ids.railway, op_type: "SetController",
      effective_tick: openingRound.turn, target_id: String(model.relay), payload: { controller: "BE", market_zone_id: zones.belgium } };
    runtime.registerScenarioEvent(host, branch, id, effect);
    commands.push({ cmd_id: id, source_type: "scenario_event", source_ruling_id: id, op_type: effect.op_type, apply_phase: "pre_stage1",
      quantity_policy: "strict", payload: effect.payload, authority_claim: { seat_id: null, operator_id: effect.operator_id,
        actor_id: effect.actor_id, principal_id: effect.principal_id, target_id: effect.target_id,
        mandate_id: null, effective_tick: effect.effective_tick } });
    rulings.push({ ruling_id: id, source_type: "scenario_event", source_ref: id, outcome: "approved",
      authority_basis: "剧本预设停火安排", evidence: "法国分队撤离后交还转运省实控", command_ids: [id] });
  }
  for (const [seat, token] of Object.entries(credentials)) {
    const { branch, turn, base_node_hash, round_id } = runtime.getBriefing(token);
    const items = orders.filter(order => order.seat === seat).map(order => ({
      item_id: order.id, raw_order: order.raw, ...(order.mode ? { mode_hint: order.mode } : {}),
    }));
    runtime.submit(token, { branch, turn, base_node_hash, round_id, seat_id: seat, submission_id: tag + "/" + seat,
      submission_status: items.length ? "submitted" : "abstained", items });
  }
  runtime.freeze(host, branch);
  const input = runtime.adjudicationInput(host, branch);
  const preview = await runtime.previewTurn(host, { ...input.anchor, bundle_id: tag, rules_version: "europe-pilot@0.1.0",
    gm_mode: "llm", loaded_skills: ["gm-turn-adjudication@0.2.0", "gm-economy-audit@0.1.0", "gm-military-operations@0.2.0"],
    frozen_submission_hashes: input.submissions.map(item => item.content_hash), rulings, commands });
  if (preview.kind !== "valid") throw new Error("欧洲试演无法结算 " + JSON.stringify(preview));
  const { tick, ...checks } = preview.preview.conservation;
  const maximumError = Math.max(...Object.values(checks));
  assert.equal(Object.keys(checks).length, 11);
  assert.ok(maximumError < 1e-9);
  const node = runtime.commitTurn(host, branch, preview.bundle_digest);
  publishFixtureDrafts(runtime, host, branch);
  const facts = Object.fromEntries(Object.entries(credentials).map(([seat, token]) => [seat, runtime.readReceipt(token, node.node_hash)]));
  const transport = node.snapshot.transport_links[ids.link];
  const control = node.snapshot.overlay.province_controls[model.relay];
  const stats = { tick, controller: control.controller_id, owner: control.owner_id, zone: control.market_zone_id,
    rail_open: runtime.mapView(host, branch).links[0].passable, steel: node.snapshot.units.steelworks.last_outputs.steel ?? 0,
    arrivals: preview.preview.logistics.arrivals.filter(batch => batch.good_id === "coal").map(batch => batch.batch_id),
    statuses: transport.in_transit.map(batch => ({ id: batch.batch_id, qty: batch.qty, status: batch.status })), maximumError };
  for (const [seat, receipt] of Object.entries(facts)) {
    const content = receipt.facts.map(row => `- ${row.cmd_id} · ${row.status} · 实发 ${row.applied_qty}`).join("\n");
    runtime.saveNarrative(host, node.node_hash, `# 第 ${tick} 季 · ${seat}\n\n${content || "本席按既有安排推进。"}`, seat);
  }
  publishFixtureDrafts(runtime, host, branch);
  return { node, stats };
}

const runtime = new CampaignRuntime(db);
let credentials;
let host;
const history = [];
try {
  host = runtime.initialize(settings, opening, date);
  credentials = bind(runtime, host, "main");
  await writeFile(join(directory, "credentials.json"), JSON.stringify({ host, seats: credentials }) + "\n", { flag: "wx", mode: 0o600 });
  if (values.rehearse) {
    for (let tick = 1; tick <= 5; tick++) {
      history.push(await runTurn(runtime, host, "main", credentials, sessionOrders(tick), tick === 4));
    }
    const dispatched = history[0].stats.statuses.find(batch => batch.qty === 20)?.id;
    assert.ok(dispatched);
    assert.equal(history[1].stats.owner, "BE");
    assert.equal(history[1].stats.controller, "FR");
    assert.equal(history[1].node.snapshot.actors["BE-relay-residents"].market_zone_id, zones.france);
    assert.equal(history[1].node.snapshot.nodes[history[1].node.snapshot.funds["relay-yard"].node_id].market_zone_id, zones.france);
    assert.equal(history[1].stats.rail_open, false);
    assert.equal(history[1].stats.statuses.find(batch => batch.id === dispatched)?.status, "stranded");
    assert.equal(history[2].stats.rail_open, false);
    assert.equal(runtime.readReceipt(credentials[seats.belgium], history[2].node.node_hash).facts[0].applied_qty, 0);
    assert.equal(history[3].stats.controller, "BE");
    assert.equal(history[3].stats.rail_open, true);
    assert.ok(history[3].stats.arrivals.includes(dispatched));
  }
} finally {
  runtime.close();
}

if (values.rehearse) {
  const reopened = new CampaignRuntime(db);
  try {
    const end = reopened.worldView(host, "main");
    assert.equal(end.node_hash, history.at(-1).node.node_hash);
    const replay = await reopened.replay(host, "main");
    assert.equal(replay.at(-1).state_hash, end.state_hash);
    for (const [seat, token] of Object.entries(credentials)) {
      const dossier = reopened.exportSeatArchive(token, "main", seat);
      assert.equal(dossier.rounds.length, history.length);
      await writeFile(join(directory, seat + ".json"), JSON.stringify(dossier, null, 2) + "\n");
      const markdown = dossier.rounds.flatMap(row => row.narratives.map(narrative => narrative.text_markdown)).join("\n\n");
      await writeFile(join(directory, seat + ".md"), markdown + "\n");
    }
    const fork = "from-T2";
    const base = history[1].node;
    reopened.forkBranch(host, fork, base.node_hash);
    const forkCredentials = bind(reopened, host, fork);
    assert.throws(() => reopened.readReceipt(forkCredentials[seats.france], end.node_hash), { code: "ERR_SCOPE" });
    const alternative = await runTurn(reopened, host, fork, forkCredentials, []);
    assert.equal(alternative.node.parent_node_hash, base.node_hash);
    assert.equal(reopened.worldView(host, "main").node_hash, end.node_hash);
  } finally {
    reopened.close();
  }
}

console.log(JSON.stringify({ era, directory, database: basename(db), substrate_id: opening.overlay.substrate_id,
  province_ids: { foundry: model.foundry, mine: model.mine, relay: model.relay, metz: model.metz },
  metz_owner: opening.overlay.province_controls[model.metz].owner_id, railway: model.railway,
  turns: history.map(entry => entry.stats) }, null, 2));
