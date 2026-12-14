import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { newWorld } from "@worldsim/core";
import { actor, node, zone } from "../../core/test/fixtures.mjs";
import { runDecisionAgents } from "../../decision-agent/dist/decision-agents.js";
import { CampaignRuntime, createRuntimeServer, RuntimeMcpClient, runtimeMcpUrl } from "../dist/index.js";

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "http://127.0.0.1:" + server.address().port;
}

test("五个模型席各持独立简报，单席失败可补跑且原单不重写", async t => {
  const directory = mkdtempSync(join(tmpdir(), "worldsim-agent-memory-"));
  const memoryPath = join(directory, "agent.sqlite");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const ids = ["FR", "BE", "NL", "DE", "GB"];
  const opening = newWorld();
  const runtime = new CampaignRuntime(":memory:");
  for (const id of ids) {
    opening.market_zones[id] = zone(id);
    opening.nodes[id] = node(id, id);
    opening.actors["account-" + id] = actor("account-" + id, id);
  }
  const host = runtime.initialize({
    spectators_enabled: true,
    seats: ids.map(id => ({ seat_id: id, tier: 2, actor_ids: ["account-" + id], mandate_ids: [] })),
    scopes: ids.map(id => ({ scope_id: id, seat_id: id, owned_actor_ids: ["account-" + id],
      intel_channels: [], allowed_query_views: ["accounts", "map"] })),
  }, opening, "1936-01-01");
  const api = createRuntimeServer(runtime);
  const paths = [];
  api.server.on("request", request => paths.push(request.url));
  let gm;
  let seatClient;
  t.after(async () => {
    await Promise.all([gm?.close(), seatClient?.close()]);
    await api.close();
    runtime.close();
  });
  const base = await listen(api.server);
  gm = new RuntimeMcpClient(runtimeMcpUrl(base), host, "model-round-gm");
  await gm.connect();
  const seats = [];
  for (const id of ids) {
    const binding = await gm.call("bind_seat", { branch: "main", seat_id: id, operator_id: "agent/" + id, operator_type: "ai_agent" });
    seats.push({ id, token: binding.active_session_token, role: id + " 经济席", objective: "保持本席的长期供应安排" });
  }
  const plan = await gm.call("gm_prepare_round", { branch: "main" });
  await gm.call("gm_lock_round_base", { round_id: plan.round_id });
  const drafts = await gm.call("gm_list_delivery_drafts", { branch: "main" });
  const versions = drafts.map(({ draft_id, version, digest }) => ({ draft_id, version, digest }));
  const approved = await gm.call("gm_approve_delivery", { versions, receipt_only: true });
  assert.deepEqual(approved.map(row => row.digest), versions.map(row => row.digest));
  assert.ok(approved.every(row => !("payload" in row)));
  const sent = await gm.call("gm_deliver", { versions, receipt_only: true });
  assert.ok(sent.every(row => row.message_id && !("payload" in row)));
  const anchor = await gm.call("gm_open_intake", { round_id: plan.round_id, deadline: new Date(Date.now() + 90_000).toISOString() });
  seatClient = new RuntimeMcpClient(runtimeMcpUrl(base), seats[0].token, "isolated-seat");
  await seatClient.connect();
  assert.ok((await gm.list()).tools.some(tool => tool.name === "commit_turn"));
  assert.ok(!(await seatClient.list()).tools.some(tool => tool.name === "commit_turn"));
  await assert.rejects(seatClient.call("freeze_round", { branch: "main" }));
  await assert.rejects(gm.call("seat_submit_decision", {}));
  let failBritain = true;
  let active = 0;
  let peak = 0;
  const calls = [];
  let releaseFirstWave;
  const firstWave = new Promise(resolve => { releaseFirstWave = resolve; });
  const provider = createServer(async (request, response) => {
    const buffers = [];
    for await (const chunk of request) buffers.push(chunk);
    const encoded = Buffer.concat(buffers).toString();
    const model = JSON.parse(encoded);
    const context = JSON.parse(model.messages[2].content);
    const id = context.briefing.seat_id;
    calls.push({ id, encoded, model: model.model, auth: request.headers.authorization, path: request.url,
      stableMessages: model.messages.slice(0, 2), context });
    peak = Math.max(peak, ++active);
    if (calls.length === 5) releaseFirstWave();
    await Promise.race([firstWave, delay(1500, undefined, { ref: false })]);
    active--;
    if (id === "BE" && calls.filter(item => item.id === id).length === 1) {
      response.writeHead(429, { "Retry-After": "0" }).end();
      return;
    }
    const content = failBritain && id === "GB" ? "invalid JSON" : JSON.stringify({
      submission_status: "submitted", items: [{ item_id: "hold", raw_order: "维持本席现有安排" }],
      memory: { pending: ["跟进本席安排/" + id] },
    });
    response.setHeader("Content-Type", "application/json");
    const usage = id === "DE" ? undefined : id === "BE" ? { prompt_tokens: 1536 } :
      { prompt_tokens: 1536, prompt_tokens_details: { cached_tokens: id === "NL" ? 1024 : 0 } };
    response.end(JSON.stringify({ id: "model-" + id, model: "gpt-6.1-terra", usage, choices: [{ message: { content } }] }));
  });
  t.after(() => new Promise(resolve => provider.close(resolve)));
  const options = { runtime: base, branch: "main", baseUrl: await listen(provider), apiKey: "relay-test-key",
    model: "gpt-6.1-terra", timeoutMs: 10_000, concurrency: 5, memoryPath };
  const first = await runDecisionAgents(options, seats);
  assert.equal(peak, 5);
  assert.deepEqual(first.map(item => item.status), ["submitted", "submitted", "submitted", "submitted", "failed"]);
  assert.equal(calls.filter(item => item.id === "GB").length, 2);
  assert.equal(calls.filter(item => item.id === "BE").length, 2);
  assert.deepEqual(first.map(item => item.model_usage), [
    [{ prompt_tokens: 1536, cached_tokens: 0 }],
    [{ prompt_tokens: 1536, cached_tokens: null }],
    [{ prompt_tokens: 1536, cached_tokens: 1024 }],
    [{ prompt_tokens: null, cached_tokens: null }],
    [{ prompt_tokens: 1536, cached_tokens: 0 }, { prompt_tokens: 1536, cached_tokens: 0 }],
  ]);
  for (const call of calls) {
    assert.equal(call.model, options.model);
    assert.equal(call.auth, "Bearer relay-test-key");
    assert.equal(call.path, "/v1/chat/completions");
    assert.equal(call.context.briefing.base_node_hash, anchor.base_node_hash);
    assert.deepEqual(call.context.briefing.views.accounts.map(row => row.id), ["account-" + call.id]);
    assert.ok(seats.every(seat => !call.encoded.includes(seat.token)));
    assert.ok(!call.encoded.includes(host));
  }
  failBritain = false;
  const count = calls.length;
  const swapped = await runDecisionAgents(options, [{ id: "GB", token: seats[0].token }]);
  assert.equal(swapped[0].status, "failed");
  assert.equal(calls.length, count);
  const next = await runDecisionAgents(options, seats);
  assert.deepEqual(next.map(item => item.status), ["skipped", "skipped", "skipped", "skipped", "submitted"]);
  assert.deepEqual(calls.slice(count).map(call => call.id), ["GB"]);
  const frozen = await gm.call("freeze_round", { branch: "main" });
  assert.deepEqual(frozen.map(item => item.decision.seat_id).sort(), [...ids].sort());
  const originals = new Map([...first, ...next].filter(item => item.status === "submitted").map(item => [item.seat, item.content_hash]));
  for (const { decision, content_hash } of frozen) {
    assert.equal(content_hash, originals.get(decision.seat_id));
    assert.equal(decision.model_source.reported_model, options.model);
    assert.equal(decision.model_source.request_id, "model-" + decision.seat_id);
  }
  const input = await gm.call("get_frozen_submissions", { branch: "main" });
  const result = await gm.call("simulate_turn", { receipt_only:true, bundle: { ...input.anchor, bundle_id: "mcp-round", rules_version: "test@1",
    gm_mode: "llm", loaded_skills: ["gm-turn-adjudication@0.3.0"], frozen_submission_hashes: frozen.map(item => item.content_hash),
    rulings: frozen.map(({ decision }) => ({ ruling_id: decision.seat_id + "/hold", source_type: "seat_item",
      source_ref: "hold", source_seat_id: decision.seat_id, outcome: "deferred", authority_basis: "仅维持既有安排",
      evidence: "决策单未请求资源变动", command_ids: [] })), commands: [] } });
  assert.equal(result.kind, "valid", JSON.stringify(result.diagnostics));
  assert.ok(!("snapshot" in result.preview));
  const view=await gm.call("gm_query_trial",{branch:"main",bundle_digest:result.bundle_digest,limit:2});
  assert.equal(view.state_hash,result.preview.state_hash);
  assert.equal(view.preview_digest,result.preview.preview_digest);
  assert.ok(view.rows.length<=2 && view.rows.every(row=>row.type==="money"));
  assert.equal(view.next_offset,view.total>2?2:null);
  await assert.rejects(gm.call("gm_query_trial",{branch:"main",bundle_digest:"sha256:"+"0".repeat(64)}));
  const published = await gm.call("commit_turn", { branch: "main", bundle_digest: result.bundle_digest });
  await assert.rejects(gm.call("gm_query_trial",{branch:"main",bundle_digest:result.bundle_digest}));
  const chronicle = await gm.call("read_chronicle", { node_hash: published.node_hash });
  assert.equal(chronicle.archive.submissions.length, 5);
  const replay = await gm.call("verify_replay", { branch: "main" });
  assert.equal(replay.at(-1).state_hash, published.state_hash);
  const privateStore = new DatabaseSync(memoryPath);
  const loggedUsage = privateStore.prepare(`SELECT request_id,prompt_tokens,cached_tokens FROM model_usage
    WHERE seat_id='NL'`).get();
  assert.deepEqual({ ...loggedUsage }, { request_id: "model-NL", prompt_tokens: 1536, cached_tokens: 1024 });
  assert.equal(privateStore.prepare("SELECT COUNT(*) AS count FROM model_usage WHERE seat_id='GB'").get().count, 3);
  privateStore.exec("UPDATE attempts SET content_hash=NULL");
  privateStore.close();
  const preparedNext = await gm.call("gm_prepare_round", { branch: "main" });
  await gm.call("gm_lock_round_base", { round_id: preparedNext.round_id });
  const outgoing = (await gm.call("gm_list_delivery_drafts", { branch: "main" })).filter(item => item.state === "draft");
  const pending = outgoing.map(({ draft_id, version, digest }) => ({ draft_id, version, digest }));
  await gm.call("gm_approve_delivery", { versions: pending });
  await gm.call("gm_deliver", { versions: pending });
  await gm.call("gm_open_intake", { round_id: preparedNext.round_id, deadline: new Date(Date.now() + 90_000).toISOString() });
  const firstCount = calls.length;
  const restarted = await runDecisionAgents({ ...options, model: "replacement-model" }, seats);
  assert.ok(restarted.every(item => item.status === "submitted"));
  const secondCalls = calls.slice(firstCount);
  assert.equal(secondCalls.length, 5);
  for (const { id, context, model, stableMessages } of secondCalls) {
    assert.equal(model, "replacement-model");
    assert.deepEqual(stableMessages, calls.find(call => call.id === id).stableMessages);
    assert.equal(JSON.parse(stableMessages[1].content).role, id + " 经济席");
    assert.ok(Object.keys(context).indexOf("prior") < Object.keys(context).indexOf("briefing"));
    assert.equal(context.prior.length, 1);
    assert.deepEqual(context.prior[0].notes.pending, ["跟进本席安排/" + id]);
    assert.equal(context.information.find(item => item.receipt).receipt.node_hash, published.node_hash);
  }
  assert.deepEqual(new Set(paths), new Set(["/mcp"]));
});
