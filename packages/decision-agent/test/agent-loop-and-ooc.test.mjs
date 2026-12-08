import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { newWorld } from "@worldsim/core";
import { actor, node, zone } from "../../core/test/fixtures.mjs";
import { CampaignRuntime, createRuntimeServer } from "@worldsim/runtime";
import { RuntimeMcpError } from "@worldsim/runtime/seat-client";
import { OocFeedbackStore, collectOocFeedback } from "../dist/ooc-feedback.js";
import { WebResearchTool } from "../dist/search/index.js";
import { runDecisionAgents } from "../dist/decision-agents.js";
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

function createTwoCountryRuntime(t) {
  const world = newWorld();
  world.market_zones.FR = { ...zone("FR", { wheat: 2 }, "FR"), currency: "FRF" };
  world.market_zones.GB = { ...zone("GB", { wheat: 2 }, "GB"), currency: "GBP" };
  world.nodes.FR = node("FR", "FR", "FR");
  world.nodes.GB = node("GB", "GB", "GB");
  world.actors["treasury-FR"] = actor("treasury-FR", "FR", { country_id: "FR", org_kind: "treasury", currency: "FRF", cash: 200 });
  world.actors["treasury-GB"] = actor("treasury-GB", "GB", { country_id: "GB", org_kind: "treasury", currency: "GBP", cash: 300 });
  world.state_economy = {
    FR: {
      country_id: "FR",
      tax_code: { corporate_profit_tax: 0.2, treasury_id: "treasury-FR" },
      budget: null,
      central_bank: { policy_rate: 0.03, min_reserve_ratio: 0.1, deposit_insurance: true, lolr_facility_cap: 50, reserve_currency: "FRF" },
      regulation: { minimum_wages: {} },
      sovereign_bonds: {},
    },
    GB: {
      country_id: "GB",
      tax_code: { corporate_profit_tax: 0.2, treasury_id: "treasury-GB" },
      budget: null,
      central_bank: { policy_rate: 0.02, min_reserve_ratio: 0.1, deposit_insurance: true, lolr_facility_cap: 50, reserve_currency: "GBP" },
      regulation: { minimum_wages: {} },
      sovereign_bonds: {},
    },
  };
  const runtime = new CampaignRuntime(":memory:");
  t.after(() => runtime.close());
  const host = runtime.initialize({
    spectators_enabled: true,
    seats: [
      { seat_id: "FR", tier: 2, actor_ids: ["treasury-FR"], mandate_ids: [] },
      { seat_id: "GB", tier: 2, actor_ids: ["treasury-GB"], mandate_ids: [] },
    ],
    scopes: [
      { scope_id: "s-fr", seat_id: "FR", owned_actor_ids: ["treasury-FR"], intel_channels: [], allowed_query_views: ["accounts", "sna", "map", "capacity"] },
      { scope_id: "s-gb", seat_id: "GB", owned_actor_ids: ["treasury-GB"], intel_channels: [], allowed_query_views: ["accounts", "sna", "map", "capacity"] },
    ],
  }, world, "1936-02-01");
  return { runtime, host };
}

test("bounded Tool-Calling loop drives workspace, world queries, search, diplomacy, and strict Stage 2 OOC feedback", async t => {
  const dir = makeTempDir("agent-loop-");
  const workspaceBaseDir = join(dir, "workspaces-root");
  const memoryPath = join(dir, "memory.sqlite");
  const { runtime, host } = createTwoCountryRuntime(t);
  const frBind = runtime.bindSeat(host, "main", "FR", "agent/fr", "ai_agent");
  const gbBind = runtime.bindSeat(host, "main", "GB", "agent/gb", "ai_agent");

  const plan = runtime.prepareRound(host, "main");
  runtime.lockRoundBase(host, plan.round_id);
  const drafts = runtime.deliveryDrafts(host, "main").map(({ draft_id, version, digest }) => ({ draft_id, version, digest }));
  runtime.approveDeliveries(host, drafts);
  runtime.deliver(host, drafts);
  runtime.openIntake(host, plan.round_id, new Date(Date.now() + 90_000).toISOString());

  const api = createRuntimeServer(runtime);
  t.after(() => api.close());
  const runtimeBase = await listen(api.server);

  const webResearch = new WebResearchTool({
    provider: {
      name: "mock-web",
      async search(req) {
        return {
          results: [{
            title: "1936 Bank of France Reserve Note",
            url: "https://example.org/1936-france",
            snippet: `Historical summary for ${req.query} in 1936.`,
          }],
        };
      },
    },
    maxCallsPerRound: 3,
  });
  t.after(() => webResearch.close());

  let frStep = 0;
  let oocPromptSeen = null;
  let oocToolsCount = null;
  const relay = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    res.setHeader("Content-Type", "application/json");

    const systemText = body.messages?.[0]?.content ?? "";
    if (systemText.includes("Out-of-Character")) {
      oocPromptSeen = JSON.parse(body.messages[1].content);
      oocToolsCount = body.tools?.length ?? 0;
      res.end(JSON.stringify({
        id: "ooc-1",
        model: body.model,
        usage: { prompt_tokens: 300 },
        choices: [{
          message: {
            content: JSON.stringify({
              overall_assessment: "工作区与经济查询可用，但央行利率决策仍依赖自然语言转译。",
              items: [{
                category: "unexpressible_order",
                severity: "major",
                title: "缺少外汇平准基金结构化指令",
                detail: "目前只能通过 raw_order 描述法郎平准干预额度。",
                desired_action: "补充 fx_intervention 结构化命令",
              }],
            }),
          },
        }],
      }));
      return;
    }

    frStep += 1;
    if (frStep === 1) {
      assert.ok(Array.isArray(body.tools) && body.tools.length >= 12);
      res.end(JSON.stringify({
        id: "step-1",
        model: body.model,
        usage: { prompt_tokens: 800 },
        choices: [{
          message: {
            content: null,
            tool_calls: [
              { id: "tc1", type: "function", function: { name: "world_query_country_economy", arguments: JSON.stringify({ country_id: "FR" }) } },
              { id: "tc2", type: "function", function: { name: "web_search", arguments: JSON.stringify({ query: "1936 franc gold standard" }) } },
              { id: "tc3", type: "function", function: { name: "workspace_write", arguments: JSON.stringify({ path: "working-notes/brief-summary.md", content: "# FR 1936-02\n国库现金 200 FRF。\n" }) } },
              { id: "tc4", type: "function", function: { name: "diplomacy_make_offer", arguments: JSON.stringify({ request_id: "fr-gb-1", recipient: "GB", proposal: "建议英法协调货币稳定" }) } },
            ],
          },
        }],
      }));
      return;
    }

    if (frStep === 2) {
      res.end(JSON.stringify({
        id: "step-2",
        model: body.model,
        usage: { prompt_tokens: 1100 },
        choices: [{
          message: {
            content: null,
            tool_calls: [
              { id: "tc5", type: "function", function: { name: "workspace_read", arguments: JSON.stringify({ path: "working-notes/brief-summary.md" }) } },
            ],
          },
        }],
      }));
      return;
    }

    res.end(JSON.stringify({
      id: "step-3",
      model: body.model,
      usage: { prompt_tokens: 1300 },
      choices: [{
        message: {
          content: JSON.stringify({
            submission_status: "submitted",
            items: [{ item_id: "hold-gold", raw_order: "维持法郎金平价与国库拨备" }],
            rationale: "结合国库现金与外交照会稳妥持稳",
          }),
        },
      }],
    }));
  });
  t.after(() => new Promise(resolveClose => relay.close(resolveClose)));
  const llmBase = await listen(relay);

  const oocFilePath = join(dir, "custom-ooc", "ooc-feedback.jsonl");
  const results = await runDecisionAgents({
    runtime: runtimeBase,
    branch: "main",
    baseUrl: llmBase,
    apiKey: "test-key",
    model: "model-fr",
    timeoutMs: 15_000,
    concurrency: 1,
    memoryPath,
    workspaceBaseDir,
    webResearch,
    maxToolSteps: 6,
    oocFeedback: { enabled: true, filePath: oocFilePath },
  }, [{ id: "FR", token: frBind.active_session_token, role: "法国总理", objective: "稳住金本位与财政", country: "FR", office: "Premier" }]);

  assert.equal(results.length, 1);
  assert.equal(results[0].status, "submitted");
  assert.equal(results[0].tool_calls, 5);
  assert.ok(results[0].ooc_feedback_id?.startsWith("ooc/"));

  const offersForGb = runtime.getOffers(gbBind.active_session_token);
  assert.equal(offersForGb.length, 1);
  assert.equal(offersForGb[0].proposal, "建议英法协调货币稳定");

  assert.equal(oocToolsCount, 0, "Stage 2 OOC call must receive zero IC tools");
  assert.equal(oocPromptSeen.stage, "post_decision");
  assert.equal(oocPromptSeen.seat_id, "FR");

  assert.ok(existsSync(oocFilePath));
  const store = new OocFeedbackStore(oocFilePath);
  const report = store.aggregate();
  assert.equal(report.total_records, 1);
  assert.equal(report.total_items, 1);
  assert.equal(report.by_category.unexpressible_order, 1);
  assert.match(store.renderMarkdownReport(), /缺少外汇平准基金结构化指令/);
});

test("dual-hatted political+economic seat executes both tracks, routes models per seat, caps tool steps, and isolates OOC failures", async t => {
  const dir = makeTempDir("dual-track-");
  const opening = "1936-02-01";
  const evidence = { source: "test:dual", status: "estimated" };
  const world = newWorld();
  world.market_zones.US = zone("US", {}, "US");
  world.nodes.US = node("US", "US", "US");
  world.actors.state = actor("state", "US", { country_id: "US", cash: 1000 });
  world.actors.party = actor("party", "US", { country_id: "US", cash: 500 });
  world.actors.econ = actor("econ", "US", { country_id: "US", cash: 300 });

  const runtime = new CampaignRuntime(":memory:");
  t.after(() => runtime.close());
  const host = runtime.initialize({
    spectators_enabled: false,
    seats: [
      { seat_id: "actor:party", tier: 2, actor_ids: ["party"], mandate_ids: [] },
      { seat_id: "econ", tier: 2, actor_ids: ["econ"], mandate_ids: [] },
    ],
    scopes: [
      { scope_id: "s-party", seat_id: "actor:party", owned_actor_ids: ["party"], intel_channels: [], allowed_query_views: ["accounts", "map"] },
      { scope_id: "s-econ", seat_id: "econ", owned_actor_ids: ["econ"], intel_channels: [], allowed_query_views: ["accounts", "map"] },
    ],
  }, world, opening);

  const commitGov = (political, operations = [], mode = "procedure") => {
    const draft = runtime.saveGovernmentDraft(host, { branch: "main" }, {
      country: "US", date: opening, political, operations, mode, evidence, reason: "测试政经双轨",
    });
    const checked = runtime.previewGovernmentChange(host, draft);
    assert.deepEqual(checked.blockers, []);
    runtime.commitGovernmentChange(host, draft, checked.digest);
  };

  commitGov([
    {
      kind: "configure",
      jurisdictions: [{ id: "US", name: "美国", country: "US", parent: null, treasury: "state" }],
      actors: [{ id: "party", jurisdiction: "US", name: "party", kind: "party", mode: "ai_agent" }],
      chambers: [{ id: "assembly", name: "议会", jurisdiction: "US", capacity: 2 }],
      caucuses: [],
      seats: [{ id: "A", chamber: "assembly", district: "A" }],
      terms: [],
      grants: [{
        id: "cabinet",
        actor: "party",
        jurisdiction: "US",
        target: { kind: "office", id: "finance", appointment: "finance-old" },
        permissions: ["propose"],
        from: opening,
        source: evidence.source,
      }],
    },
  ], [
    { kind: "put_node", node: { id: "finance", name: "财政部", kind: "office", lawful: true, operational: true, parent: null, evidence } },
    { kind: "put_person", person: { id: "finance-person", name: "部长", evidence } },
    { kind: "assign", appointment: { id: "finance-old", office: "finance", from: opening, person: "finance-person", kind: "incumbent", evidence } },
  ], "initialize");

  commitGov([{
    kind: "open_matter",
    matter: {
      id: "bill",
      jurisdiction: "US",
      title: "产业拨款法案",
      text: "授予党团提案权",
      kind: "budget",
      budget: 500,
      signers: ["party"],
      deadline: "1936-06-01",
      steps: [{ chamber: "assembly", quorum: 1, basis: "capacity", numerator: 1, denominator: 2, strict: true }],
    },
  }]);

  const partyToken = runtime.bindSeat(host, "main", "actor:party", "agent/party", "ai_agent").active_session_token;
  const econToken = runtime.bindSeat(host, "main", "econ", "agent/econ", "ai_agent").active_session_token;

  // Stage & deliver political agenda AND prepare & open economic round
  const polDrafts = runtime.stagePoliticalAgenda(host, "main", "bill", ["party"]);
  runtime.approveDeliveries(host, polDrafts);
  runtime.deliver(host, polDrafts);

  const plan = runtime.prepareRound(host, "main");
  runtime.lockRoundBase(host, plan.round_id);
  const allDrafts = runtime.deliveryDrafts(host, "main")
    .filter(item => item.state === "draft")
    .map(({ draft_id, version, digest }) => ({ draft_id, version, digest }));
  runtime.approveDeliveries(host, allDrafts);
  runtime.deliver(host, allDrafts);
  runtime.openIntake(host, plan.round_id, new Date(Date.now() + 90_000).toISOString());

  const api = createRuntimeServer(runtime);
  t.after(() => api.close());
  const runtimeBase = await listen(api.server);

  const seenModels = new Map();
  let oocShouldFail = true;
  const relay = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const sys = body.messages?.[0]?.content ?? "";

    if (sys.includes("Out-of-Character")) {
      if (oocShouldFail) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: { code: "ooc_down" } }));
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ overall_assessment: "ok", items: [] }) } }],
      }));
      return;
    }

    res.setHeader("Content-Type", "application/json");
    if (sys.includes("持续存在的政治主体")) {
      const list = seenModels.get("actor:party") ?? [];
      list.push({ model: body.model, hasTools: Array.isArray(body.tools) });
      seenModels.set("actor:party", list);
      res.end(JSON.stringify({
        id: "pol-1",
        model: body.model,
        choices: [{
          message: {
            content: JSON.stringify({
              actions: [{ grant: "cabinet", input: { kind: "propose", text: "支持工业拨款" } }],
              strategy: "党团工业策略",
            }),
          },
        }],
      }));
      return;
    }

    const userContext = JSON.parse(body.messages[2].content);
    const seatId = userContext.briefing.seat_id;
    const list = seenModels.get(seatId) ?? [];
    list.push({ model: body.model, hasTools: Array.isArray(body.tools) });
    seenModels.set(seatId, list);

    if (seatId === "econ" && Array.isArray(body.tools)) {
      // Request a tool call on step 0 to test maxToolSteps=1 cap.
      res.end(JSON.stringify({
        id: "econ-tool",
        model: body.model,
        choices: [{
          message: {
            content: null,
            tool_calls: [{ id: "t1", type: "function", function: { name: "diplomacy_list_offers", arguments: "{}" } }],
          },
        }],
      }));
      return;
    }

    res.end(JSON.stringify({
      id: "dec-" + seatId,
      model: body.model,
      choices: [{
        message: {
          content: JSON.stringify({
            submission_status: "submitted",
            items: [{ item_id: "o1", raw_order: `${seatId} 维持现行生产` }],
          }),
        },
      }],
    }));
  });
  t.after(() => new Promise(resolveClose => relay.close(resolveClose)));
  const llmBase = await listen(relay);

  const results = await runDecisionAgents({
    runtime: runtimeBase,
    branch: "main",
    baseUrl: llmBase,
    apiKey: "shared-key",
    model: "default-model",
    timeoutMs: 15_000,
    concurrency: 1,
    memoryPath: join(dir, "mem.sqlite"),
    enableTools: true,
    maxToolSteps: 1,
    oocFeedback: { enabled: true, filePath: join(dir, "ooc.jsonl") },
  }, [
    { id: "actor:party", token: partyToken, role: "党团兼经济决策席", model: "model-party-pro" },
    { id: "econ", token: econToken, role: "纯经济席", model: "model-econ-fast" },
  ]);

  assert.equal(results.length, 2);
  const partyRes = results[0];
  const econRes = results[1];
  assert.equal(partyRes.status, "political");
  assert.equal(partyRes.submitted, 1);
  assert.deepEqual(seenModels.get("actor:party"), [{ model: "model-party-pro", hasTools: false }]);

  assert.equal(econRes.status, "submitted");
  assert.equal(econRes.tool_calls, 1);
  assert.equal(econRes.model_source.requested_model, "model-econ-fast");
  assert.ok(econRes.ooc_feedback_error, "OOC failure should be reported without failing IC submission");
  assert.deepEqual(seenModels.get("econ"), [
    { model: "model-econ-fast", hasTools: true },
    { model: "model-econ-fast", hasTools: false },
  ]);
  assert.equal(runtime.politicalRequests(host, "main", "bill").length, 1);
});

test("AgentToolkit provides ERR_SCOPE hints and collectOocFeedback distinguishes post_decision vs post_turn prompts", async t => {
  const dir = makeTempDir("toolkit-ooc-hints-");
  const toolkit = new AgentToolkit({
    branch: "main",
    seatId: "government:FR/FR/premier",
    roundId: "r1",
    dryRun: false,
    callMcp: async (tool) => {
      throw new RuntimeMcpError(tool, "ERR_SCOPE");
    },
    scopedHints: {
      allowedViews: ["accounts", "mandates"],
      viewEntityIds: { accounts: ["FR-NORTH/treasury"] },
      counterpartySeatIds: ["government:DE/DE/head"],
      gmManagedCountries: ["BE", "NL"],
    },
  });

  const viewErr = await toolkit.execute("world_query_scoped", JSON.stringify({ view: "accounts", id: "bad-id" }));
  assert.equal(viewErr.ok, false);
  const viewPayload = JSON.parse(viewErr.output);
  assert.match(viewPayload.hint, /FR-NORTH\/treasury/);

  const offerErr = await toolkit.execute("diplomacy_make_offer", JSON.stringify({
    request_id: "req-1",
    recipient: "government:RO/RO/premier",
    proposal: "trade pact",
  }));
  assert.equal(offerErr.ok, false);
  const offerPayload = JSON.parse(offerErr.output);
  assert.match(offerPayload.hint, /government:DE\/DE\/head/);
  assert.match(offerPayload.hint, /BE, NL/);

  const prompts = [];
  const oocRelay = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    prompts.push(body.messages[0].content);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ overall_assessment: "ok", items: [] }) } }],
    }));
  });
  t.after(() => new Promise(resolveClose => oocRelay.close(resolveClose)));
  const oocBase = await listen(oocRelay);
  const store = new OocFeedbackStore(join(dir, "ooc.jsonl"));

  await collectOocFeedback({
    baseUrl: oocBase, apiKey: "k", model: "m", store,
    context: { campaign_id: "c1", seat_id: "s1", round_id: "r1", stage: "post_decision" },
  });
  await collectOocFeedback({
    baseUrl: oocBase, apiKey: "k", model: "m", store,
    context: { campaign_id: "c1", seat_id: "s1", round_id: "r1", stage: "post_turn" },
  });

  assert.match(prompts[0], /post_decision/);
  assert.match(prompts[0], /GM 尚未裁决/);
  assert.match(prompts[1], /post_turn/);
  assert.match(prompts[1], /回合已结算/);
});
