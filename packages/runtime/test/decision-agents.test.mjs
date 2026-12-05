import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { newWorld } from "@worldsim/core";
import { actor, node, zone } from "../../core/test/fixtures.mjs";
import { runDecisionAgents } from "../dist/decision-agents.js";
import { CampaignRuntime, createRuntimeServer, RuntimeMcpClient, runtimeMcpUrl } from "../dist/index.js";

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "http://127.0.0.1:" + server.address().port;
}

test("五个模型席各持独立简报，单席失败可补跑且原单不重写", async t => {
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
    seats.push({ id, token: binding.active_session_token });
  }
  const anchor = await gm.call("open_round", { branch: "main", deadline: new Date(Date.now() + 90_000).toISOString() });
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
    const context = JSON.parse(model.messages[1].content);
    const id = context.briefing.seat_id;
    calls.push({ id, encoded, model: model.model, auth: request.headers.authorization, path: request.url, context });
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
    });
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ id: "model-" + id, model: "gpt-6.1-terra", choices: [{ message: { content } }] }));
  });
  t.after(() => new Promise(resolve => provider.close(resolve)));
  const options = { runtime: base, branch: "main", baseUrl: await listen(provider), apiKey: "relay-test-key",
    model: "gpt-6.1-terra", timeoutMs: 10_000, concurrency: 5 };
  const first = await runDecisionAgents(options, seats);
  assert.equal(peak, 5);
  assert.deepEqual(first.map(item => item.status), ["submitted", "submitted", "submitted", "submitted", "failed"]);
  assert.equal(calls.filter(item => item.id === "GB").length, 2);
  assert.equal(calls.filter(item => item.id === "BE").length, 2);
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
  const result = await gm.call("simulate_turn", { bundle: { ...input.anchor, bundle_id: "mcp-round", rules_version: "test@1",
    gm_mode: "llm", loaded_skills: ["gm-turn-adjudication@0.3.0"], frozen_submission_hashes: frozen.map(item => item.content_hash),
    rulings: frozen.map(({ decision }) => ({ ruling_id: decision.seat_id + "/hold", source_type: "seat_item",
      source_ref: "hold", source_seat_id: decision.seat_id, outcome: "deferred", authority_basis: "仅维持既有安排",
      evidence: "决策单未请求资源变动", command_ids: [] })), commands: [] } });
  assert.equal(result.kind, "valid", JSON.stringify(result.diagnostics));
  const published = await gm.call("commit_turn", { branch: "main", bundle_digest: result.bundle_digest });
  const chronicle = await gm.call("read_chronicle", { node_hash: published.node_hash });
  assert.equal(chronicle.archive.submissions.length, 5);
  const replay = await gm.call("verify_replay", { branch: "main" });
  assert.equal(replay.at(-1).state_hash, published.state_hash);
  assert.deepEqual(new Set(paths), new Set(["/mcp"]));
});
