import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { newWorld } from "@worldsim/core";
import { actor, node, zone } from "../../core/test/fixtures.mjs";
import { CampaignRuntime, createRuntimeServer } from "@worldsim/runtime";
import {
  buildPromptCacheKey,
  callModel,
  configureModelConcurrency,
  modelUsage,
  requestModel,
  resolveApiFormat,
  resolveStream,
} from "../dist/llm-client.js";
import { runDecisionAgents } from "../dist/decision-agents.js";
import { adjudicateFrozenRound } from "../dist/gm-translator.js";
import { AgentToolkit } from "../dist/tools.js";

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "http://127.0.0.1:" + server.address().port;
}

function sse(res, events) {
  res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
  for (const ev of events) {
    res.write("data: " + JSON.stringify(ev) + "\n\n");
  }
  res.write("data: [DONE]\n\n");
  res.end();
}

test("共享模型配额跨别名持有到 SSE 读完，主任务优先且排队可取消", async t => {
  configureModelConcurrency([{ models: ["test-main", "test-alias"], max_in_flight: 1 }]);
  t.after(() => configureModelConcurrency());
  const started = [];
  let firstStream;
  let opened;
  const open = new Promise(resolve => { opened = resolve; });
  const fetchImpl = async (_url, init) => {
    const { messages } = JSON.parse(init.body);
    const task = messages[0].content;
    started.push(task);
    if (task === "stream") {
      return new Response(new ReadableStream({ start(controller) {
        firstStream = controller;
        opened();
      } }), { headers: { "content-type": "text/event-stream" } });
    }
    return Response.json({ choices: [{ message: { content: task } }] });
  };
  const invoke = (model, task, priority, signal = AbortSignal.timeout(3000)) => callModel({
    baseUrl: "https://relay.example.invalid", apiKey: "fixture-key",
    signal, priority, fetchImpl, request: { model, messages: [{ role: "user", content: task }] },
  });

  const first = invoke("test-main", "stream");
  await open;
  const background = invoke("test-alias", "mail", "background");
  const controller = new AbortController();
  const cancelled = invoke("test-alias", "cancelled", "foreground", controller.signal);
  const main = invoke("test-alias", "decision");
  const nextMain = invoke("test-main", "gm");
  assert.equal((await invoke("unlimited-model", "other")).content, "other");
  assert.deepEqual(started, ["stream", "other"]);
  controller.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  firstStream.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"done"}}]}\n\ndata: [DONE]\n\n'));
  firstStream.close();
  const results = await Promise.all([first, main, nextMain, background]);
  assert.deepEqual(results.map(result => result.content), ["done", "decision", "gm", "mail"]);
  assert.deepEqual(started, ["stream", "other", "decision", "gm", "mail"]);
});

test("工具按实发简报选择，历史哈希和发信可选字段给出可修正的参数反馈", async () => {
  const calls = [];
  const options = { branch: "main", seatId: "demo", roundId: "round", dryRun: false,
    mailEnabled: true, mode: "communication", callMcp: async (name, args) => { calls.push({ name, args }); return {}; } };
  const withoutBriefing = new AgentToolkit({ ...options, hasDeliveredBriefing: false });
  const names = withoutBriefing.definitions().map(tool => tool.function.name);
  assert.ok(!names.includes("world_query_country_economy"));
  assert.ok(!names.includes("world_query_scoped"));
  assert.ok(!names.includes("diplomacy_make_offer"));
  assert.ok(names.includes("world_query_transport_map"));

  const withBriefing = new AgentToolkit({ ...options, hasDeliveredBriefing: true });
  const query = withBriefing.definitions().find(tool => tool.function.name === "world_query_country_economy");
  assert.match(query.function.parameters.properties.node_hash.pattern, /sha256/u);
  const invalid = await withBriefing.execute("world_query_country_economy", '{"country_id":"DE","node_hash":"latest"}');
  assert.deepEqual(JSON.parse(invalid.output).fields, ["node_hash"]);
  assert.equal(calls.length, 0);
  await withBriefing.execute("world_query_country_economy", '{"country_id":"DE","node_hash":""}');
  assert.deepEqual(calls[0], { name: "query_country_economy", args: { branch: "main", country_id: "DE", limit_ticks: 6 } });
  const send = await withBriefing.execute("world_send_letter", '{"request_id":"one","recipient":"other","text":"hi","reply_to":""}');
  assert.equal(send.ok, true);
  assert.equal(calls[1].args.reply_to, undefined);
});

test("resolveApiFormat、resolveStream、buildPromptCacheKey 与 modelUsage 兼容多种协议", () => {
  assert.equal(resolveApiFormat("gpt-6.1-terra"), "chat_completions");
  assert.equal(resolveApiFormat("gpt-6.1-terra", "auto"), "responses");
  assert.equal(resolveApiFormat("codex-mini", "auto"), "responses");
  assert.equal(resolveApiFormat("o3-mini", "auto"), "responses");
  assert.equal(resolveApiFormat("deepseek-flash", "auto"), "chat_completions");
  assert.equal(resolveApiFormat("gemini-3.8-flash", "auto"), "chat_completions");
  assert.equal(resolveApiFormat("deepseek-flash", "responses"), "responses");

  assert.equal(resolveStream("responses"), true);
  assert.equal(resolveStream("chat_completions"), false);
  assert.equal(resolveStream("responses", false), false);
  assert.equal(resolveStream("chat_completions", true), true);

  const keyA = buildPromptCacheKey(["ws-dec", "seat:FR/政府首脑", "gpt-6.1-terra", "extra-segment-that-exceeds-64-chars-limit-by-far"]);
  const keyB = buildPromptCacheKey(["ws-dec", "seat:FR/政府首脑", "gpt-6.1-terra", "extra-segment-that-exceeds-64-chars-limit-by-far"]);
  assert.equal(keyA, keyB);
  assert.ok(keyA.length <= 64);
  assert.match(keyA, /^[A-Za-z0-9:_-]+$/u);

  assert.deepEqual(
    modelUsage({ input_tokens: 2655, input_tokens_details: { cached_tokens: 2560 } }),
    { prompt_tokens: 2655, cached_tokens: 2560 },
  );
  assert.deepEqual(
    modelUsage({ prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 800 } }),
    { prompt_tokens: 1000, cached_tokens: 800 },
  );
});

test("callModel 支持 /v1/responses 流式工具调用、文本拼接、缓存命中统计及错误事件处理", async t => {
  const seen = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    seen.push({ path: req.url, body });

    if (body.prompt_cache_key === "fail-me") {
      sse(res, [{ type: "response.failed", response: { error: { code: "upstream_overloaded" } } }]);
      return;
    }

    if (body.tool_choice === "auto") {
      sse(res, [
        { type: "response.created", response: { id: "resp_step1", model: body.model } },
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "get_ping", arguments: "" },
        },
        { type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_1", delta: "{\"msg\":" },
        { type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_1", delta: "\"hi\"}" },
        {
          type: "response.output_item.done",
          output_index: 0,
          item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "get_ping", arguments: "{\"msg\":\"hi\"}" },
        },
        {
          type: "response.completed",
          response: {
            id: "resp_step1",
            model: body.model,
            usage: { input_tokens: 1200, input_tokens_details: { cached_tokens: 0 } },
            output: [{ type: "function_call", id: "fc_1", call_id: "call_1", name: "get_ping", arguments: "{\"msg\":\"hi\"}" }],
          },
        },
      ]);
      return;
    }

    sse(res, [
      { type: "response.created", response: { id: "resp_step2", model: body.model } },
      { type: "response.output_text.delta", delta: "{\"ok\":" },
      { type: "response.output_text.delta", delta: "true}" },
      {
        type: "response.completed",
        response: {
          id: "resp_step2",
          model: body.model,
          usage: { input_tokens: 1500, input_tokens_details: { cached_tokens: 1152 } },
          output: [{ type: "message", content: [{ type: "output_text", text: "{\"ok\":true}" }] }],
        },
      },
    ]);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const baseUrl = await listen(server);

  const tools = [{
    type: "function",
    function: {
      name: "get_ping",
      description: "Return pong",
      parameters: { type: "object", properties: { msg: { type: "string" } }, required: ["msg"] },
    },
  }];

  const r1 = await callModel({
    baseUrl,
    apiKey: "secret-key",
    signal: AbortSignal.timeout(5000),
    request: {
      model: "gpt-6.1-terra",
      apiFormat: "auto",
      promptCacheKey: "k1",
      tools,
      toolChoice: "auto",
      messages: [
        { role: "system", content: "System rule." },
        { role: "user", content: "Ping please." },
      ],
    },
  });
  assert.equal(r1.api_format, "responses");
  assert.equal(r1.tool_calls?.length, 1);
  assert.equal(r1.tool_calls?.[0].id, "call_1");
  assert.equal(r1.usage.prompt_tokens, 1200);

  const r2 = await callModel({
    baseUrl,
    apiKey: "secret-key",
    signal: AbortSignal.timeout(5000),
    request: {
      model: "gpt-6.1-terra",
      apiFormat: "responses",
      promptCacheKey: "k1",
      tools,
      toolChoice: "none",
      jsonObject: true,
      messages: [
        { role: "system", content: "System rule." },
        { role: "user", content: "Ping please." },
        { role: "assistant", content: null, tool_calls: r1.tool_calls },
        { role: "tool", tool_call_id: "call_1", content: "{\"pong\":\"hi\"}" },
      ],
    },
  });
  assert.equal(r2.content, "{\"ok\":true}");
  assert.deepEqual(r2.usage, { prompt_tokens: 1500, cached_tokens: 1152 });

  assert.equal(seen[0].path, "/v1/responses");
  assert.equal(seen[0].body.instructions, "System rule.");
  assert.equal(seen[0].body.store, false);
  assert.equal(seen[0].body.stream, true);
  assert.equal(seen[0].body.tools[0].name, "get_ping");
  assert.equal(seen[1].body.tool_choice, "none");
  assert.equal(seen[1].body.tools.length, 1);
  assert.equal(seen[1].body.text, undefined);
  assert.equal(seen[1].body.input[1].type, "function_call");
  assert.equal(seen[1].body.input[2].type, "function_call_output");

  await assert.rejects(
    () => callModel({
      baseUrl,
      apiKey: "secret-key",
      signal: AbortSignal.timeout(5000),
      request: {
        model: "gpt-6.1-terra",
        apiFormat: "responses",
        promptCacheKey: "fail-me",
        jsonObject: true,
        messages: [{ role: "user", content: "hi" }],
      },
    }),
    err => err?.message.includes("upstream_overloaded") && !err.message.includes("secret-key"),
  );
});

test("callModel 支持 /v1/chat/completions SSE 流式增量拼装与 429/502 重试恢复", async t => {
  let attempt = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) {}
    attempt += 1;
    if (attempt === 1) {
      res.writeHead(429, { "retry-after": "0", "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "rate_limit" } }));
      return;
    }
    if (attempt === 2) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "upstream_error" } }));
      return;
    }
    if (req.url === "/v1/chat/completions") {
      sse(res, [
        {
          id: "chat_1",
          model: "deepseek-flash",
          choices: [{ delta: { content: "{\"hi\":", tool_calls: [{ index: 0, id: "tc_1", function: { name: "world_", arguments: "{\"a\":" } }] } }],
        },
        {
          id: "chat_1",
          model: "deepseek-flash",
          choices: [{ delta: { content: "1}", tool_calls: [{ index: 0, function: { name: "ping", arguments: "1}" } }] } }],
        },
        {
          id: "chat_1",
          model: "deepseek-flash",
          choices: [],
          usage: { prompt_tokens: 400, prompt_tokens_details: { cached_tokens: 320 } },
        },
      ]);
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const baseUrl = await listen(server);

  const retryProbe = await requestModel(`${baseUrl}/probe`, "k", {}, AbortSignal.timeout(5000));
  assert.equal(retryProbe.status, 200);
  await retryProbe.body?.cancel();
  assert.equal(attempt, 3);

  const chatRes = await callModel({
    baseUrl,
    apiKey: "k",
    signal: AbortSignal.timeout(5000),
    request: {
      model: "deepseek-flash",
      apiFormat: "chat_completions",
      stream: true,
      messages: [{ role: "user", content: "test" }],
    },
  });
  assert.equal(chatRes.api_format, "chat_completions");
  assert.equal(chatRes.content, "{\"hi\":1}");
  assert.equal(chatRes.tool_calls?.[0].function.name, "world_ping");
  assert.equal(chatRes.tool_calls?.[0].function.arguments, "{\"a\":1}");
  assert.deepEqual(chatRes.usage, { prompt_tokens: 400, cached_tokens: 320 });
});

test("runDecisionAgents 与 adjudicateFrozenRound 在 responses 模式下保持 tools 前缀、写入 prompt_cache_key 与 cached_tokens", async t => {
  const dir = makeTempDir("resp-e2e-");
  const world = newWorld();
  world.market_zones.FR = { ...zone("FR", { wheat: 2 }, "FR"), currency: "FRF" };
  world.nodes.FR = node("FR", "FR", "FR");
  world.actors["treasury-FR"] = actor("treasury-FR", "FR", { country_id: "FR", org_kind: "treasury", currency: "FRF", cash: 200 });
  world.state_economy = {
    FR: {
      country_id: "FR",
      tax_code: { corporate_profit_tax: 0.2, treasury_id: "treasury-FR" },
      budget: null,
      central_bank: { policy_rate: 0.03, min_reserve_ratio: 0.1, deposit_insurance: true, lolr_facility_cap: 50, reserve_currency: "FRF" },
      regulation: { minimum_wages: {} },
      sovereign_bonds: {},
    },
  };
  const runtime = new CampaignRuntime(join(dir, "campaign.sqlite"));
  t.after(() => runtime.close());
  const host = runtime.initialize({
    spectators_enabled: false,
    seats: [{ seat_id: "econ", tier: 2, actor_ids: ["treasury-FR"], mandate_ids: [] }],
    scopes: [{ seat_id: "econ", scope_id: "s-econ", owned_actor_ids: ["treasury-FR"], allowed_query_views: ["accounts"], intel_channels: [] }],
  }, world, "1936-01-31");
  const token = runtime.bindSeat(host, "main", "econ", "agent-econ", "ai_agent").active_session_token;
  const plan = runtime.prepareRound(host, "main");
  runtime.lockRoundBase(host, plan.round_id);
  const drafts = runtime.deliveryDrafts(host, "main").map(({ draft_id, version, digest }) => ({ draft_id, version, digest }));
  runtime.approveDeliveries(host, drafts);
  runtime.deliver(host, drafts);
  runtime.openIntake(host, plan.round_id, "2099-01-01T00:00:00.000Z");

  const httpServer = createRuntimeServer(runtime);
  const runtimeBase = await listen(httpServer.server);
  t.after(async () => { await httpServer.close(); });

  const capturedBodies = [];
  const relay = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    capturedBodies.push({ url: req.url, body });

    if (body.instructions?.includes("GM 指令转译官")) {
      sse(res, [{
        type: "response.completed",
        response: {
          id: "resp_gm",
          model: body.model,
          usage: { input_tokens: 900, input_tokens_details: { cached_tokens: 768 } },
          output: [{
            type: "message",
            content: [{
              type: "output_text",
              text: JSON.stringify({
                translations: [{
                  item_id: "o1",
                  mapped: false,
                  outcome: "deferred",
                  authority_basis: "保持观望",
                  evidence: "ok",
                  unmapped_reason: "仅观察不执行命令",
                }],
              }),
            }],
          }],
        },
      }]);
      return;
    }

    if (body.tool_choice === "auto") {
      sse(res, [{
        type: "response.completed",
        response: {
          id: "resp_dec_1",
          model: body.model,
          usage: { input_tokens: 1800, input_tokens_details: { cached_tokens: 0 } },
          output: [{
            type: "function_call",
            id: "fc_list",
            call_id: "call_list",
            name: "world_query_scoped",
            arguments: JSON.stringify({ view: "accounts" }),
          }],
        },
      }]);
      return;
    }

    sse(res, [{
      type: "response.completed",
      response: {
        id: "resp_dec_2",
        model: body.model,
        usage: { input_tokens: 2100, input_tokens_details: { cached_tokens: 1792 } },
        output: [{
          type: "message",
          content: [{
            type: "output_text",
            text: JSON.stringify({
              submission_status: "submitted",
              items: [{ item_id: "o1", raw_order: "保持现行货币立场" }],
            }),
          }],
        }],
      },
    }]);
  });
  t.after(() => new Promise(resolve => relay.close(resolve)));
  const llmBase = await listen(relay);

  const memPath = join(dir, "mem.sqlite");
  const results = await runDecisionAgents({
    runtime: `${runtimeBase}/mcp`,
    branch: "main",
    baseUrl: llmBase,
    apiKey: "test-key",
    model: "gpt-6.1-terra",
    apiFormat: "auto",
    timeoutMs: 15_000,
    concurrency: 1,
    memoryPath: memPath,
    enableTools: true,
    maxToolSteps: 1,
  }, [{ id: "econ", token, role: "经济负责人" }]);

  assert.equal(results[0].status, "submitted");
  assert.equal(results[0].tool_calls, 1);

  assert.equal(capturedBodies.length, 2);
  assert.equal(capturedBodies[0].url, "/v1/responses");
  assert.equal(capturedBodies[1].url, "/v1/responses");
  assert.equal(capturedBodies[0].body.prompt_cache_key, capturedBodies[1].body.prompt_cache_key);
  assert.equal(capturedBodies[0].body.tools.length, capturedBodies[1].body.tools.length);
  assert.equal(capturedBodies[0].body.tool_choice, "auto");
  assert.equal(capturedBodies[1].body.tool_choice, "none");

  const mdb = new DatabaseSync(memPath, { readOnly: true });
  const usageRows = mdb.prepare("SELECT prompt_tokens, cached_tokens FROM model_usage ORDER BY sequence").all();
  mdb.close();
  assert.deepEqual(usageRows.map(r => r.cached_tokens), [0, 1792]);

  runtime.freeze(host, "main");
  const frozenInput = runtime.adjudicationInput(host, "main");
  const gmRes = await adjudicateFrozenRound({
    world: runtime.worldView(host, "main").snapshot,
    input: frozenInput,
    seatOperators: { econ: "agent-econ" },
    mode: "llm",
    bundleId: "b1",
    llm: {
      baseUrl: llmBase,
      apiKey: "test-key",
      model: "gpt-6.1-terra",
      apiFormat: "auto",
    },
  });
  assert.equal(gmRes.usage[0].cached_tokens, 768);
  assert.equal(capturedBodies[2].url, "/v1/responses");
  assert.equal(capturedBodies[2].body.text.format.type, "json_object");
});

test("503 长退避尊重任务截止，半开 SSE 超时并释放模型槽", async t => {
  let attempts = 0;
  const args = { baseUrl: "https://model.invalid", apiKey: "test-key", signal: new AbortController().signal,
    request: { model: "timeout-model", messages: [], apiFormat: "chat_completions", stream: true } };
  configureModelConcurrency([{ models: ["timeout-model"], max_in_flight: 1 }]);
  t.after(() => configureModelConcurrency());
  await assert.rejects(callModel({ ...args, deadlineMs: Date.now() + 500,
    fetchImpl: async () => { attempts++; return new Response(null, { status: 503, headers: { "Retry-After": "60" } }); } }),
  /重试的时间已超出任务截止/u);
  assert.equal(attempts, 1);
  let cancelled = false;
  await assert.rejects(callModel({ ...args, idleMs: 10, fetchImpl: async () =>
    new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode("data: {\"choices\":[]}\n\n"));
    }, cancel() { cancelled = true; } }), { headers: { "Content-Type": "text/event-stream" } }) }), /停止响应/u);
  assert.equal(cancelled, true);
  const next = await callModel({ ...args, fetchImpl: async () =>
    Response.json({ choices: [{ message: { content: "ok" } }] }) });
  assert.equal(next.content, "ok");
});

test("过大的旧查询结果压缩后仍能在两种协议中保持调用配对", async () => {
  const { compactToolHistory } = await import("../dist/model-context.js");
  const tool = (id, name) => ({ id, type: "function", function: { name, arguments: "{}" } });
  const old = '{"ok":true,"result":"' + "旧".repeat(800) + '"}';
  const messages = compactToolHistory([
    { role: "system", content: "rules" },
    { role: "assistant", content: null, tool_calls: [tool("old", "world_get_receipt")] },
    { role: "tool", tool_call_id: "old", content: old },
    { role: "assistant", content: null, tool_calls: [tool("new", "world_query_scoped")] },
    { role: "tool", tool_call_id: "new", content: '{"ok":true,"result":42}' },
  ], 1000);
  for (const api_format of ["chat_completions", "responses"]) {
    let sent;
    const stats = [];
    await callModel({ baseUrl: "http://127.0.0.1:1", apiKey: "fixture", signal: AbortSignal.timeout(1000),
      request: { model: "fixture", messages, apiFormat: api_format, stream: false }, observe: value => stats.push(value),
      async fetchImpl(url, request) {
        sent = JSON.parse(request.body);
        return Response.json(api_format === "responses"
          ? { status: "completed", output: [], usage: { input_tokens: 52 } }
          : { choices: [{ message: { content: "{}" } }], usage: { prompt_tokens: 52 } });
      } });
    assert.equal(stats[0].input_bytes, Buffer.byteLength(JSON.stringify(sent)));
    assert.equal(stats[0].usage.prompt_tokens, 52);
    const chain = api_format === "responses" ? sent.input.filter(row => row.type?.startsWith("function_call")) : sent.messages.slice(1);
    const ids = chain.map(row => row.tool_calls?.[0]?.id ?? row.tool_call_id ?? row.call_id);
    assert.deepEqual(ids, ["old", "old", "new", "new"]);
    assert.match(chain[1].output ?? chain[1].content, /"compacted":true/u);
    assert.match(chain[3].output ?? chain[3].content, /42/u);
  }
});

test("两个协议在限流重发前重新取件，最新 GM 答复进入实际请求", async () => {
  for (const apiFormat of ["chat_completions", "responses"]) {
    let hasNewAnswer = false;
    const bodies = [];
    const system = [{ role: "system", content: "rules" }];
    await callModel({ baseUrl: "http://127.0.0.1:1", apiKey: "fixture", signal: AbortSignal.timeout(1000),
      request: { model: "fixture", messages: system, apiFormat, stream: false },
      async beforeSend() {
        return hasNewAnswer ? [...system, { role: "user", content: "主持最新答复" }] : system;
      },
      async fetchImpl(_url, { body }) {
        bodies.push(body);
        if (bodies.length === 1) {
          hasNewAnswer = true;
          return new Response("{}", { status: 429, headers: { "Retry-After": "0" } });
        }
        return Response.json(apiFormat === "responses" ? { status: "completed", output: [] }
          : { choices: [{ message: { content: "{}" } }] });
      },
    });
    assert.equal(bodies.length, 2);
    assert.doesNotMatch(bodies[0], /主持最新答复/u);
    assert.match(bodies[1], /主持最新答复/u);
  }
});

test("Chat Completions 和 Responses 的半截响应不能确认已处理答复", async () => {
  for (const apiFormat of ["chat_completions", "responses"]) {
    const frame = apiFormat === "responses" ? { type: "response.output_text.delta", delta: "半截" }
      : { choices: [{ delta: { content: "半截" } }] };
    await assert.rejects(callModel({
      baseUrl: "http://127.0.0.1:1", apiKey: "fixture", signal: AbortSignal.timeout(1000),
      request: { model: "fixture", messages: [{ role: "system", content: "rules" }], apiFormat, stream: true },
      async fetchImpl() {
        return new Response("data: " + JSON.stringify(frame) + "\n\n", { headers: {
          "Content-Type": "text/event-stream",
        } });
      },
    }), { category: "transport_disconnect" });
  }
});

test("供应商以终止帧或 HTTP 200 明示截断的输出也不能确认", async () => {
  for (const [apiFormat, frame] of [
    ["chat_completions", { choices: [{ delta: { content: "残文" }, finish_reason: "length" }] }],
    ["responses", { type: "response.done", response: { status: "incomplete", output: [] } }],
  ]) {
    for (const stream of [true, false]) {
      const payload = stream ? frame : apiFormat === "responses" ? frame.response : frame;
      const response = stream ? new Response("data: " + JSON.stringify(payload) + "\n\n", {
        headers: { "Content-Type": "text/event-stream" },
      }) : Response.json(payload);
      await assert.rejects(callModel({
        baseUrl: "http://127.0.0.1:1", apiKey: "fixture", signal: AbortSignal.timeout(1000),
        request: { model: "fixture", messages: [{ role: "system", content: "rules" }], apiFormat, stream },
        fetchImpl: async () => response,
      }), { category: "provider_error" });
    }
  }
});

test("关键询问同一步等待，普通询问不等待，临近截止跳过", async () => {
  const calls = [];
  const opts = { branch: "main", roundId: "a", seatId: "s", mode: "activity", mailEnabled: true, dryRun: false,
    callMcp: async (op, input) => {
      calls.push([op,input]);
      return { question_id: "q", answers: op === "seat_wait_gm" ? [{text:"已核实"}] : [] };
    } };
  const ask = (wait_ms, extra={}) => new AgentToolkit({...opts,...extra}).execute("world_ask_gm",
    JSON.stringify({request_id:"x",category:"inquiry",text:"请核验",wait_ms}));
  assert.match((await ask(5000)).output,/已核实/);
  assert.equal(calls[0][1].wait_ms,undefined);
  assert.equal(calls[1][1].timeout_ms,5000);
  await ask(0);
  await ask(3000,{answerDeadlineMs:Date.now()-100});
  assert.equal(calls.length,4);
});

test("Responses 流内网关错误只重取未交付的生成，丢弃半截内容", async () => {
  let n=0, observation;
  const result=await callModel({baseUrl:"http://localhost",apiKey:"test",signal:AbortSignal.timeout(5000),
    observe:o=>observation=o, request:{model:"gpt-test",apiFormat:"responses",stream:true,messages:[{role:"user",content:"hi"}]},
    fetchImpl:async()=>new Response((++n===1 ? [{type:"response.output_text.delta",delta:"discard"},
      {type:"response.failed",response:{error:{code:"upstream_error"}}}] :
      [{type:"response.output_text.delta",delta:"done"},{type:"response.completed",response:{status:"completed"}}])
      .map(e=>"data: "+JSON.stringify(e)+"\n\n").join(""),{headers:{"content-type":"text/event-stream"}})});
  assert.equal(result.content,"done");
  assert.equal(observation.stream_retries,1);
  assert.equal(observation.attempts,2);
  assert.equal(observation.outcome,"completed");
});
