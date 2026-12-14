import assert from "node:assert/strict";
import { once } from "node:events";
import { CampaignRuntime, createRuntimeServer, RuntimeMcpClient, runtimeMcpUrl } from "../dist/index.js";
import { adjudicateFrozenRound } from "../../decision-agent/dist/gm-translator.js";
import { change, date, identity, operations, prepared, seat, order } from "./directive-fixture.mjs";

export function directive(item_id, raw_order, directive) {
  return { item_id, raw_order, directive };
}
export const respond = (actor, row, choice, message, capacity) =>
  directive("reply-" + row.source.item_id, message, { kind: "response", actor: identity(actor),
    directive_id: row.directive_id, choice, ...(capacity && { capacity }) });
export const react = (actor, row, choice) => directive("reaction", "选择" + choice,
  { kind: "reaction", actor: identity(actor), directive_id: row.directive_id, choice });
export const payment = { item_id: "pay", raw_order: "依本职委托支付三单位补贴",
  structured: { op_type: "TransferMoney", target_id: "office/east", mandate_id: "pay", payload: { recipient: "office/west", qty: 3 } } };
export function instructions() {
  return [payment, directive("register", "核对本月名册", order("chief", "first", ["inspector", "deputy", "reviewer"])),
    directive("check", "复查上月登记表", order("chief", "second")),
    directive("talk", "如愿意支持登记制度，下月另提预算案", { kind: "negotiation", actor: identity("chief"), recipient: identity("west") })];
}

export async function session(archive) {
  const rt = new CampaignRuntime(":memory:");
  const { world, settings } = await prepared();
  const host = archive ? rt.importNode(archive) : rt.initialize(settings, world, date);
  const { server, close } = createRuntimeServer(rt, { observerToken: rt.grantSpectator(host) });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port;
  const clients = [];
  const agents = {}, tokens = {}, operators = {};
  async function connect(token, label) {
    const client = new RuntimeMcpClient(runtimeMcpUrl(url), token, "organization-" + label);
    clients.push(client);
    await client.connect();
    return client;
  }
  const gm = await connect(host, "gm");
  const watcher = (await gm.call("grant_spectator")).token;
  const watch = await connect(watcher, "observer");
  async function preview(change) {
    const { draft_id, version } = await gm.call("gm_save_government_draft", { country: "A", change });
    return gm.call("gm_preview_government_change", { draft_id, version });
  }
  async function enact(change) {
    const p = await preview(change);
    assert.deepEqual(p.blockers, []);
    return gm.call("gm_commit_government_change", { draft_id: p.draft.draft_id, version: p.draft.version, digest: p.digest });
  }
  if (!archive) await enact(change(operations(), date, "initialize"));
  async function bind(id, operator = "operator/" + id, mode = id === "first" ? "caretaker" : "human") {
    const session = await gm.call("bind_seat", { seat_id: seat(id), operator_id: operator, operator_type: mode });
    operators[seat(id)] = operator;
    tokens[id] = session.active_session_token;
    agents[id] = await connect(session.active_session_token, id);
    return agents[id];
  }
  async function prepare(ids) {
    for (const id of ids) if (!agents[id]) await bind(id);
    const { round_id } = await gm.call("gm_prepare_round", { seat_ids: ids.map(seat) });
    await gm.call("gm_lock_round_base", { round_id });
    return round_id;
  }
  async function deliver(round_id) {
    for (const kind of ["invitation", "handover", "briefing"]) {
      const drafts = await gm.call("gm_list_delivery_drafts");
      const versions = drafts.filter(row => row.kind === kind && row.state === "draft" &&
        (kind !== "briefing" || row.round_id === round_id)).map(({ draft_id, version, digest }) => ({ draft_id, version, digest }));
      if (!versions.length) continue;
      await gm.call("gm_approve_delivery", { versions });
      await gm.call("gm_deliver", { versions });
    }
    return gm.call("gm_open_intake", { round_id, deadline: new Date(Date.now() + 120000).toISOString() });
  }
  const begin = async ids => deliver(await prepare(ids));
  const submit = async (round, id, items = [], as = identity(id)) => agents[id].call("seat_submit_decision",
    { decision: { ...round, seat_id: seat(id), submission_id: id + "-" + round.turn, political_identity: as,
      submission_status: items.length ? "submitted" : "abstained", items } });
  async function freeze() {
    await gm.call("freeze_round", { close_absent: true });
    const input = await gm.call("get_frozen_submissions");
    const { bundle, unmapped } = await adjudicateFrozenRound({ input, seatOperators: operators, mode: "deterministic",
      bundleId: "review-" + input.anchor.turn, politicalAdjudication: true, world: rt.worldView(host, "main").snapshot });
    assert.deepEqual(unmapped, []);
    return bundle;
  }
  async function publish(bundle) {
    const trial = await gm.call("simulate_turn", { bundle: bundle ?? await freeze() });
    assert.equal(trial.kind, "valid", JSON.stringify(trial).slice(0, 250));
    const result = await gm.call("commit_turn", { bundle_digest: trial.bundle_digest });
    assert.equal(result.state_hash, trial.preview.state_hash);
    return { ...result, bundle_digest: trial.bundle_digest };
  }
  const query = (client = gm, filter = {}) => client.call("query_directives", filter);
  const records = async () => Object.fromEntries((await query()).records.map(row => [row.source.item_id, row]));
  const save = () => rt.exportNode(host,"main");
  return { rt, host, gm, watch, watcher, url, agents, tokens, bind, preview, enact, prepare, deliver, begin, submit, freeze, publish, query, records, save,
    async close() {
      await Promise.all(clients.map(c => c.close()));
      await close();
      rt.close();
    } };
}
