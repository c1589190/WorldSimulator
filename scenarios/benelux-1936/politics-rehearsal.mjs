import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RuntimeMcpClient, runtimeMcpUrl } from "@worldsim/runtime";
import { belgianJuneReform, beneluxGovernment } from "./government.mjs";
import { beneluxPolitics } from "./politics.mjs";

const [phase, address, directory, branch = "politics-1936"] = process.argv.slice(2);
if (!["prepare", "finish", "vote", "pay"].includes(phase) || !address || !directory || branch === "main") {
  throw new Error("用法 politics-rehearsal.mjs prepare|finish|vote|pay <runtime URL> <验收目录> [分支]");
}

const read = async (name) => JSON.parse(await readFile(join(directory, name), "utf8"));
const write = (name, value) => writeFile(join(directory, name), JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
const { host } = await read("credentials.json");
const url = runtimeMcpUrl(address);
const gm = new RuntimeMcpClient(url, host, "benelux-politics-review");
const clients = [];
const call = (op, args = { branch }) => gm.call(op, args);
const actors = ["BE/catholic", "BE/social", "BE/liberal", "BE/antwerp", "BE/liege"];
const matter = "BE/infrastructure";
const reference = ({ draft_id, version }) => ({ draft_id, version });
const deliveryRef = ({ draft_id, version, digest }) => ({ draft_id, version, digest });
const version = async (draft) => {
  const preview = await call("gm_preview_government_change", reference(draft));
  assert.deepEqual(preview.blockers, []);
  return call("gm_commit_government_change", { ...reference(draft), digest: preview.digest });
};
const apply = (change) => call("gm_save_government_draft", { branch, change }).then(version);

function change(country, date, political, source = "试局合成议事") {
  return { country, date, mode: "procedure", reason: source, evidence: { source, status: "estimated" }, operations: [], political };
}

const replay = (branch) => call("verify_replay", { branch });
const ship = async (drafts) => {
  const versions = drafts.map(deliveryRef);
  await call("gm_approve_delivery", { versions });
  return call("gm_deliver", { versions });
};

async function prepare() {
  const history = await replay("main");
  await write("baseline-" + branch + ".json", history);
  const anchor = history[1];
  assert.equal(history.length, 3);
  await call("fork_branch", { branch, from_node: anchor.node_hash });
  const beginning = await call("query_world_slice");
  for (const country of ["BE", "NL", "LU"]) {
    await apply(beneluxGovernment(country, beginning.sim_date, beginning.snapshot));
    const config = beneluxPolitics(country, beginning.sim_date, beginning.snapshot);
    await apply(change(country, beginning.sim_date, config.political, config.source));
    if (config.importData) await write("browser-import.json", config.importData);
  }
  const tokens = {};
  for (const actor of actors) {
    const binding = await call("bind_seat", { branch, seat_id: "actor:" + actor, operator_id: "tester/" + actor, operator_type: "human" });
    tokens[actor] = binding.active_session_token;
  }
  await write("political-seat-tokens.json", tokens);
  const queued = await call("gm_list_delivery_drafts");
  await ship(queued.filter(item => item.kind === "invitation"));
  console.log(JSON.stringify({ phase: "prepared", branch, baseline: history, actors }));
}

async function finish() {
  const tokens = await read("political-seat-tokens.json");
  const byActor = new Map();
  for (const [actor, token] of Object.entries(tokens)) {
    const agent = new RuntimeMcpClient(url, token, "rehearsal/" + actor);
    clients.push(agent);
    await agent.connect();
    byActor.set(actor, agent);
  }
  const before = await call("query_politics");
  const election = before.politics.elections["BE/election-1936"];
  assert.equal(election.phase, "seated", "先在浏览器完成史料导入、冻结、认证和就职");
  assert.equal(election.results.length, 202);
  assert.equal(election.ballots.length, 30);
  const deadline = "1936-06-23";
  const protocol = before.politics.matters[matter] ? await call("query_world_slice") : await apply(change("BE", "1936-06-03", [{ kind: "open_matter", matter: {
    id: matter, jurisdiction: "BE", kind: "budget", budget: 35000, title: "港口与煤钢区接驳工程", text: "审议港口和煤钢区的两项接驳工程。",
    deadline, signers: ["BE/catholic"], steps: [{ chamber: "BE/chamber", quorum: 102, basis: "capacity", numerator: 1, denominator: 2, strict: true }],
  } }]));
  assert.equal(protocol.snapshot.tick, 1);
  let messages = new Map();
  const stage = async (actors) => {
    const drafts = await call("gm_stage_political_agenda", { branch, matter, actors });
    messages = new Map((await ship(drafts)).map(message => [message.payload.political.actor, message]));
  };
  const submit = async (actor, request_id, kind, value, namedGrant) => {
    const message = messages.get(actor);
    const grant = namedGrant ?? message.payload.political.grants.find(item => item.permissions.includes(kind))?.id;
    assert.ok(grant);
    return byActor.get(actor).call("seat_submit_political", { message_id: message.message_id, request_id, grant, input: { kind, ...value } });
  };
  const intake = async () => {
    const queue = await call("gm_list_political_requests", { branch, matter });
    const records = queue.filter(item => item.state === "pending").map(item => item.record.id);
    return version(await call("gm_save_political_intake", { branch, matter, records }));
  };
  await stage(actors);
  for (const [city, title, amount, own_funding] of [["antwerp","安特卫普港疏运线",20000,7500],["liege","列日工矿接驳线",15000,9100]]) {
    await submit("BE/" + city, "offer-" + city, "offer", { offer: { id: city, jurisdiction: "BE/" + city, title,
      payer: "BE-state", recipient: "BE/" + city + "/treasury", amount, own_funding, obligation: "开放运行并承担维护", due: "1936-10-01" } });
  }
  await submit("BE/social", "workers-one", "amend", { text: "工人党要求采用公开季度维护进度。" });
  await submit("BE/liberal", "treasury-one", "propose", { text: "财政部门建议分段验收后拨付。" });
  await submit("BE/catholic", "lead-one", "propose", { text: "首相拟请两地分别确认维护义务。" });
  await intake();
  await stage(["BE/antwerp","BE/liege"]);
  await submit("BE/antwerp", "refuse", "respond", { offer: "antwerp", accept: false });
  await submit("BE/liege", "agree", "respond", { offer: "liege", accept: true });
  await intake();
  const revised = await apply(change("BE", "1936-06-05", [{ kind: "revise_matter", matter,
    text: "只保留已提出配套资金的列日工矿接驳线，按季度公开维护进度。", offers: ["liege"] }]));
  assert.equal(revised.snapshot.politics.matters[matter].history[0].offers.find(item => item.id === "antwerp").status, "rejected");
  await stage(["BE/liege","BE/catholic"]);
  await submit("BE/liege", "revised-accept", "respond", { offer: "liege", accept: true });
  await submit("BE/catholic", "sign-now", "sign", {});
  await intake();
  await apply(change("BE", "1936-06-05", [{ kind: "freeze_vote", matter }]));
  await stage(["BE/catholic","BE/social","BE/liberal"]);
  for (const actor of ["BE/catholic","BE/social","BE/liberal"]) {
    const { seats } = messages.get(actor).payload.political;
    await submit(actor, "budget-ballot", "vote", { ballots: seats.map(({ seat }) => ({ seat, choice: actor === "BE/liberal" ? "no" : "yes" })) });
  }
  await intake();
  if (phase === "vote") {
    console.log(JSON.stringify({ phase: "ballots-registered", matter, branch }));
    return;
  }
  const enacted = await apply(change("BE", "1936-06-06", [{ kind: "count_vote", matter }, { kind: "enact_matter", matter }]));
  const record = enacted.snapshot.politics.matters[matter];
  assert.equal(record.votes[0].result.yes, 131);
  assert.equal(record.votes[0].result.no, 23);
  assert.equal(record.offers[0].mandate, "allocation/" + matter + "/liege");
  console.log(JSON.stringify({ phase: "politics-complete", branch, seats: election.results.length, votes: record.votes[0].result }));
  return pay();
}

async function pay() {
  let state = await call("query_world_slice");
  if (!state.snapshot.government.countries.BE.appointments["finance-second-cabinet"] && state.sim_date <= "1936-06-13") {
    const reform = belgianJuneReform();
    const operations = reform.effects.filter(operation => (operation.kind === "put_person" && operation.person.id === "de-man") ||
      (operation.kind === "end_appointment" && operation.appointment === "finance-opening") ||
      (operation.kind === "assign" && operation.appointment.office === "finance"));
    const charter = change("BE", reform.date, [
      { kind: "revoke", grant: "BE/office/finance/liberal" },
      { kind: "configure", grants: [{ id: "BE/office/finance/social", actor: "BE/social", jurisdiction: "BE",
        from: reform.date, permissions: ["propose", "amend", "sign"], target: { kind: "office", id: "finance", appointment: "finance-second-cabinet" },
        source: reform.evidence.source }] },
    ], reform.evidence.source);
    state = await apply({ ...charter, mode: "correction", operations, evidence: reform.evidence });
    const notices = await call("gm_list_delivery_drafts");
    const finance = notices.filter(item => item.kind === "authority" && item.payload.authority?.date === reform.date);
    assert.equal(finance.length, 2);
    assert.ok(finance.every(item => item.state === "draft"));
  }
  const record = state.snapshot.politics.matters[matter];
  const offer = record.offers.find(item => item.mandate);
  const past = await call("query_politics");
  let paidWorld = state;
  if (!past.payments?.some(entry => entry.mandate === offer.mandate)) {
    let round = (await call("round_status")).round;
    if (!round) {
      const prep = await call("gm_prepare_round", { branch, seat_ids: [] });
      await call("gm_lock_round_base", { round_id: prep.round_id });
      await call("gm_open_intake", { round_id: prep.round_id, deadline: new Date(Date.now() + 60000).toISOString() });
      round = (await call("round_status")).round;
    }
    if (!round.frozen) await call("freeze_round");
    const { round_id, base_node_hash, turn } = round;
    const anchor = { branch, round_id, base_node_hash, turn };
    const ruling = { ruling_id: "pay-liege", source_type: "gm_override", source_ref: matter, outcome: "approved_capped",
      authority_basis: offer.mandate, evidence: "已生效拨款，列日确认配套与维护义务", command_ids: ["liege-payment"], quantity_cap: offer.amount };
    const command = { cmd_id: "liege-payment", source_ruling_id: ruling.ruling_id, source_type: "gm_override", op_type: "TransferMoney",
      apply_phase: "pre_stage1", quantity_policy: "best_effort", authority_claim: { seat_id: null, operator_id: "host",
        actor_id: offer.payer, principal_id: offer.payer, target_id: offer.payer, effective_tick: anchor.turn, mandate_id: offer.mandate },
      payload: { recipient: offer.recipient, qty: offer.amount } };
    const result = await call("simulate_turn", { bundle: { ...anchor, bundle_id: "liege-political-payment", rules_version: "trial",
      gm_mode: "human", loaded_skills: [], frozen_submission_hashes: [], rulings: [ruling], commands: [command] } });
    assert.equal(result.kind, "valid", JSON.stringify(result));
    paidWorld = await call("commit_turn", { branch, bundle_digest: result.bundle_digest });
    assert.ok(paidWorld.snapshot.actors[offer.recipient].cash > 0);
  }
  const old = await replay("main");
  const baseEvidence = await read("baseline-" + branch + ".json");
  assert.deepEqual(old, baseEvidence);
  const newLine = await replay(branch);
  assert.equal(old.length, 3);
  const timeline = await call("query_atlas_timeline");
  const dates = timeline.nodes.map(node => ({ date: node.sim_date, tick: node.tick }));
  const receipt = paidWorld.snapshot.op_log.find(item => item.op_id === "liege-payment");
  assert.ok(receipt.payload.applied_qty > 0 && receipt.payload.applied_qty <= offer.amount);
  console.log(JSON.stringify({ phase: "finished", branch, old, dates,
    votes: record.votes[0].result, commitment: offer, payment: receipt.payload, fullReplayLength: newLine.length }));
}

try {
  await gm.connect();
  await (phase === "prepare" ? prepare() : phase === "pay" ? pay() : finish());
} finally {
  await Promise.all(clients.map(client => client.close()));
  await gm.close();
}
