import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { newWorld } from "@worldsim/core";
import { actor, mandate, node, zone } from "../../core/test/fixtures.mjs";
import { CampaignRuntime, createRuntimeServer } from "@worldsim/runtime";
import { createFileAgentContextProvider } from "../dist/context-viewer.js";
import { UnmappedOrdersStore, adjudicateFrozenRound } from "../dist/gm-translator.js";
import { OocFeedbackStore } from "../dist/ooc-feedback.js";
import { WebResearchTool } from "../dist/search/index.js";
import { WorkspaceManager } from "../dist/workspace.js";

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

test("adjudicateFrozenRound translates deterministic & hybrid GM commands, logs unmapped orders, and replays cleanly", async t => {
  const dir = makeTempDir("gm-translate-");
  const unmappedStore = new UnmappedOrdersStore(join(dir, "unmapped-orders.jsonl"));

  const world = newWorld();
  world.market_zones.A = { ...zone("A", { grain: 2 }, "A"), currency: "CURA" };
  world.nodes.A = node("A", "A", "A");
  world.actors["treasury-A"] = actor("treasury-A", "A", { country_id: "A", org_kind: "treasury", currency: "CURA", cash: 500 });
  world.actors["bank-A"] = {
    ...actor("bank-A", "A", { country_id: "A", currency: "CURA", cash: 80 }),
    actor_type: "credit_pool",
    reserve_ratio: 0.1,
    base_interest_rate: 0.03,
    deposit_interest_rate: 0.01,
    capital_equity: 80,
    min_capital_ratio: 0.08,
    next_loan_seq: 1,
    deposits_in: {},
    loans_out: {},
  };
  world.state_economy = {
    A: {
      country_id: "A",
      tax_code: { corporate_profit_tax: 0.2, treasury_id: "treasury-A" },
      budget: null,
      central_bank: {
        issuer_org_id: "treasury-A",
        policy_rate: 0.03,
        discount_window_enabled: true,
        lolr_collateral_haircut: 0.2,
        lolr_monthly_limit: 50,
        min_reserve_ratio: 0.1,
        deposit_insurance: true,
        monetization_limit_per_quarter: 20,
        fx_regime: "floating",
      },
      regulation: { minimum_wages: {} },
      sovereign_bonds: {},
    },
  };
  world.mandates["m-rate"] = mandate("m-rate", "A", "set_policy_rate", "treasury-A");
  world.mandates["m-bank"] = mandate("m-bank", "bank-A", "inject_bank_capital", "treasury-A");

  const runtime = new CampaignRuntime(":memory:");
  t.after(() => runtime.close());
  const host = runtime.initialize({
    spectators_enabled: false,
    seats: [{ seat_id: "A-exec", tier: 2, actor_ids: ["treasury-A", "bank-A"], mandate_ids: ["m-rate", "m-bank"] }],
    scopes: [{
      scope_id: "s-a",
      seat_id: "A-exec",
      owned_actor_ids: ["treasury-A", "bank-A"],
      intel_channels: [],
      allowed_query_views: ["accounts", "mandates", "map"],
    }],
  }, world, "1936-01-01");

  const operatorId = "pilot-agent/A-exec";
  const token = runtime.bindSeat(host, "main", "A-exec", operatorId, "ai_agent").active_session_token;
  const plan = runtime.prepareRound(host, "main");
  runtime.lockRoundBase(host, plan.round_id);
  const drafts = runtime.deliveryDrafts(host, "main").map(({ draft_id, version, digest }) => ({ draft_id, version, digest }));
  runtime.approveDeliveries(host, drafts);
  runtime.deliver(host, drafts);
  const anchor = runtime.openIntake(host, plan.round_id, new Date(Date.now() + 60_000).toISOString());

  runtime.submit(token, {
    branch: "main",
    turn: anchor.turn,
    base_node_hash: anchor.base_node_hash,
    round_id: plan.round_id,
    submission_id: "sub-a-1",
    seat_id: "A-exec",
    submission_status: "submitted",
    items: [
      { item_id: "i-rate", structured:{op_type:"SetPolicyRate",mandate_id:"m-rate",target_id:"A",payload:{policy_rate:0.045}}, raw_order: "调整政策利率 policy_rate=0.045 以抑制通胀" },
      { item_id: "i-cap", raw_order: "向商业银行紧急注入资本 25 单位" },
      { item_id: "i-unmapped", raw_order: "签署多边非战公约" },
    ],
  });
  runtime.freeze(host, "main");
  const input = runtime.adjudicationInput(host, "main");
  const head = runtime.worldView(host, "main");

  const gmRelay = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({
      id: "gm-1",
      model: "gm-model",
      choices: [{
        message: {
          content: JSON.stringify({
            translations: [
              {
                item_id: "i-cap",
                mapped: true,
                outcome: "approved",
                authority_basis: "m-bank 注资授权",
                evidence: "银行资本补充 25",
                command: { op_type: "InjectBankCapital", mandate_id: "m-bank", target_id: "bank-A", payload: { qty: 25 } },
              },
              {
                item_id: "i-unmapped",
                mapped: false,
                outcome: "deferred",
                unmapped_reason: "引擎尚无多边条约指令",
                suggested_capability: "treaty_pact",
              },
            ],
          }),
        },
      }],
    }));
  });
  t.after(() => new Promise(resolveClose => gmRelay.close(resolveClose)));
  const gmBase = await listen(gmRelay);

  const adjudicated = await adjudicateFrozenRound({
    world: head.snapshot,
    input,
    seatOperators: { "A-exec": operatorId },
    mode: "hybrid",
    bundleId: "bundle-test-1",
    llm: { baseUrl: gmBase, apiKey: "gm-key", model: "gm-model" },
    unmappedStore,
  });

  assert.equal(adjudicated.translated_count, 2);
  assert.equal(adjudicated.unmapped.length, 1);
  assert.equal(adjudicated.unmapped[0].item_id, "i-unmapped");
  assert.equal(unmappedStore.aggregate().total_unmapped, 1);

  const preview = await runtime.previewTurn(host, adjudicated.bundle);
  assert.equal(preview.kind, "valid", JSON.stringify(preview));
  const committed = runtime.commitTurn(host, "main", preview.bundle_digest);
  const replay = await runtime.replay(host, "main");
  assert.equal(replay.at(-1).state_hash, committed.state_hash);
  assert.equal(committed.snapshot.state_economy.A.central_bank.policy_rate, 0.045);
  assert.equal(committed.snapshot.actors["bank-A"].capital_equity, 105);
});

test("createFileAgentContextProvider and HTTP /agent-context endpoints enforce read-only access and seat isolation", async t => {
  const dir = makeTempDir("ctx-viewer-");
  const wsBase = join(dir, "workspaces");
  const cacheDb = join(dir, "search-cache.sqlite");
  const oocFile = join(dir, "ooc.jsonl");
  const campaignId = "camp-ctx-1";

  const manager = new WorkspaceManager({ baseDir: wsBase, campaignId });
  t.after(() => manager.close());
  const wsA = manager.seat("seatA");
  wsA.syncCharter({ seat_id: "seatA", role: "A 席", objective: "测试目标" }, { roundId: "r1" });
  wsA.workspaceWrite("working-notes/brief-summary.md", "# A 席备忘\n测试内容", { roundId: "r1" });
  const wsB = manager.seat("seatB");
  wsB.syncCharter({ seat_id: "seatB", role: "B 席" });

  const search = new WebResearchTool({
    provider: {
      name: "mock",
      async search() { return { results: [{ title: "1936 note", url: "https://example.org", snippet: "1936 text" }] }; },
    },
    cacheDbPath: cacheDb,
  });
  await search.search({ seatId: "seatA", roundId: "r1", simDate: "1936-02" }, { query: "1936 trade" });
  search.close();

  const oocStore = new OocFeedbackStore(oocFile);
  oocStore.append({
    feedback_id: "ooc/test-1",
    campaign_id: campaignId,
    seat_id: "seatA",
    round_id: "r1",
    stage: "post_decision",
    model: "test-model",
    overall_assessment: "运行良好",
    items: [{ category: "other", severity: "suggestion", title: "测试建议", detail: "详述" }],
    created_at: new Date().toISOString(),
  });

  const world = newWorld();
  world.market_zones.A = zone("A");
  world.nodes.A = node("A", "A");
  world.actors.a1 = actor("a1", "A");
  world.actors.b1 = actor("b1", "A");
  const runtime = new CampaignRuntime(":memory:");
  t.after(() => runtime.close());
  const host = runtime.initialize({
    spectators_enabled: true,
    seats: [
      { seat_id: "seatA", tier: 2, actor_ids: ["a1"], mandate_ids: [] },
      { seat_id: "seatB", tier: 2, actor_ids: ["b1"], mandate_ids: [] },
    ],
    scopes: [
      { scope_id: "sa", seat_id: "seatA", owned_actor_ids: ["a1"], intel_channels: [], allowed_query_views: ["accounts", "map"] },
      { scope_id: "sb", seat_id: "seatB", owned_actor_ids: ["b1"], intel_channels: [], allowed_query_views: ["accounts", "map"] },
    ],
  }, world, "1936-01-01");

  const tokenA = runtime.bindSeat(host, "main", "seatA", "agent/a", "ai_agent").active_session_token;
  const observerToken = runtime.grantSpectator(host);
  const provider = createFileAgentContextProvider({
    workspaceBaseDir: wsBase,
    searchCacheDbPath: cacheDb,
    oocFeedbackPath: oocFile,
  });
  t.after(() => provider.close());

  const api = createRuntimeServer(runtime, {
    observerToken,
    agentContext: provider,
    allowObserverAgentContext: true,
  });
  t.after(() => api.close());
  const base = await listen(api.server);

  const hostSeats = await (await fetch(`${base}/api/agent-context/seats`, {
    headers: { Authorization: `Bearer ${host}` },
  })).json();
  assert.equal(hostSeats.available, true);
  assert.deepEqual(hostSeats.seats, ["seatA", "seatB"]);

  const seatASeats = await (await fetch(`${base}/api/agent-context/seats`, {
    headers: { Authorization: `Bearer ${tokenA}` },
  })).json();
  assert.deepEqual(seatASeats.seats, ["seatA"]);

  const summaryA = await (await fetch(`${base}/api/agent-context/seat?seat_id=seatA`, {
    headers: { Authorization: `Bearer ${host}` },
  })).json();
  assert.equal(summaryA.files.length, 2);
  assert.equal(summaryA.search_audit.length, 1);
  assert.equal(summaryA.ooc_feedback.length, 1);

  const fileA = await (await fetch(`${base}/api/agent-context/file?seat_id=seatA&path=working-notes/brief-summary.md`, {
    headers: { Authorization: `Bearer ${tokenA}` },
  })).json();
  assert.match(fileA.content, /A 席备忘/);

  const crossSeatRes = await fetch(`${base}/api/agent-context/seat?seat_id=seatB`, {
    headers: { Authorization: `Bearer ${tokenA}` },
  });
  assert.equal(crossSeatRes.status, 403);

  const escapeRes = await fetch(`${base}/api/agent-context/file?seat_id=seatA&path=../ooc.jsonl`, {
    headers: { Authorization: `Bearer ${host}` },
  });
  assert.equal(escapeRes.status, 404);

  const writeAttempt = await fetch(`${base}/api/agent-context/file?seat_id=seatA&path=working-notes/brief-summary.md`, {
    method: "POST",
    headers: { Authorization: `Bearer ${host}`, "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(writeAttempt.status, 404);

  const obsSeats = await fetch(`${base}/observe/agent-context/seats`);
  assert.equal(obsSeats.status, 200);
});

test("adjudicateFrozenRound supports TransferMoney target/alias normalization, annual->monthly rate, multi-command clauses, and concurrent translation", async t => {
  const dir = makeTempDir("gm-translate-v2-");
  const unmappedStore = new UnmappedOrdersStore(join(dir, "unmapped.jsonl"));

  const world = newWorld();
  world.economy_month = 1;
  world.market_zones.A = { ...zone("A", { grain: 2 }, "A"), currency: "CURA" };
  world.market_zones.B = { ...zone("B", { grain: 2 }, "B"), currency: "CURB" };
  world.nodes.A = node("A", "A", "A");
  world.nodes.B = node("B", "B", "B");
  world.actors["treasury-A"] = actor("treasury-A", "A", { country_id: "A", org_kind: "treasury", currency: "CURA", cash: 500 });
  world.actors["workers-A"] = actor("workers-A", "A", { country_id: "A", currency: "CURA", cash: 10 });
  world.actors["services-A"] = actor("services-A", "A", { country_id: "A", currency: "CURA", cash: 10 });
  world.actors["treasury-B"] = actor("treasury-B", "B", { country_id: "B", org_kind: "treasury", currency: "CURB", cash: 500 });
  world.actors["workers-B"] = actor("workers-B", "B", { country_id: "B", currency: "CURB", cash: 10 });
  world.state_economy = {
    A: {
      country_id: "A", tax_code: { corporate_profit_tax: 0.2, treasury_id: "treasury-A" }, budget: null,
      central_bank: {
        issuer_org_id: "treasury-A", policy_rate: 0.005, discount_window_enabled: true,
        lolr_collateral_haircut: 0.2, lolr_monthly_limit: 50, min_reserve_ratio: 0.1,
        deposit_insurance: true, monetization_limit_per_quarter: 20, fx_regime: "floating",
      },
      regulation: { minimum_wages: {} }, sovereign_bonds: {},
    },
    B: {
      country_id: "B", tax_code: { corporate_profit_tax: 0.2, treasury_id: "treasury-B" }, budget: null,
      central_bank: {
        issuer_org_id: "treasury-B", policy_rate: 0.005, discount_window_enabled: true,
        lolr_collateral_haircut: 0.2, lolr_monthly_limit: 50, min_reserve_ratio: 0.1,
        deposit_insurance: true, monetization_limit_per_quarter: 20, fx_regime: "floating",
      },
      regulation: { minimum_wages: {} }, sovereign_bonds: {},
    },
  };
  world.mandates["m-rate-a"] = mandate("m-rate-a", "A", "set_policy_rate", "treasury-A");
  world.mandates["m-tx-a"] = mandate("m-tx-a", "treasury-A", "transfer_money", "treasury-A");
  world.mandates["m-tx-b"] = mandate("m-tx-b", "treasury-B", "transfer_money", "treasury-B");

  const runtime = new CampaignRuntime(":memory:");
  t.after(() => runtime.close());
  const host = runtime.initialize({
    spectators_enabled: false,
    seats: [
      { seat_id: "A-exec", tier: 2, actor_ids: ["treasury-A"], mandate_ids: ["m-rate-a", "m-tx-a"] },
      { seat_id: "B-exec", tier: 2, actor_ids: ["treasury-B"], mandate_ids: ["m-tx-b"] },
    ],
    scopes: [
      { scope_id: "sa", seat_id: "A-exec", owned_actor_ids: ["treasury-A"], intel_channels: [], allowed_query_views: ["accounts", "mandates"] },
      { scope_id: "sb", seat_id: "B-exec", owned_actor_ids: ["treasury-B"], intel_channels: [], allowed_query_views: ["accounts", "mandates"] },
    ],
  }, world, "1936-01-01");

  const tokA = runtime.bindSeat(host, "main", "A-exec", "op/A", "ai_agent").active_session_token;
  const tokB = runtime.bindSeat(host, "main", "B-exec", "op/B", "ai_agent").active_session_token;
  const plan = runtime.prepareRound(host, "main");
  runtime.lockRoundBase(host, plan.round_id);
  const drafts = runtime.deliveryDrafts(host, "main").map(({ draft_id, version, digest }) => ({ draft_id, version, digest }));
  runtime.approveDeliveries(host, drafts);
  runtime.deliver(host, drafts);
  const anchor = runtime.openIntake(host, plan.round_id, new Date(Date.now() + 60_000).toISOString());

  runtime.submit(tokA, {
    branch: "main", turn: anchor.turn, base_node_hash: anchor.base_node_hash, round_id: plan.round_id,
    submission_id: "sub-a", seat_id: "A-exec", submission_status: "submitted",
    items: [
      { item_id: "a-rate", raw_order: "将年利率下调至 6%" },
      { item_id: "a-split", raw_order: "分别向 workers-A 拨款 30、向 services-A 拨款 20" },
    ],
  });
  runtime.submit(tokB, {
    branch: "main", turn: anchor.turn, base_node_hash: anchor.base_node_hash, round_id: plan.round_id,
    submission_id: "sub-b", seat_id: "B-exec", submission_status: "submitted",
    items: [
      { item_id: "b-tx", raw_order: "向 workers-B 转账 40" },
    ],
  });
  runtime.freeze(host, "main");
  const input = runtime.adjudicationInput(host, "main");
  const head = runtime.worldView(host, "main");

  const gmRelay = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const payload = JSON.parse(body.messages[1].content);
    res.setHeader("Content-Type", "application/json");
    if (payload.seat_id === "A-exec") {
      res.end(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              translations: [{
                item_id:"a-rate",mapped:true,command:{op_type:"SetPolicyRate",mandate_id:"m-rate-a",target_id:"A",payload:{policy_rate:0.005}}
              },{
                item_id: "a-split",
                mapped: true,
                outcome: "approved",
                commands: [
                  { op_type: "TransferMoney", mandate_id: "m-tx-a", target_id: "workers-A", payload: { qty: 30 } },
                  { op_type: "TransferMoney", mandate_id: "m-tx-a", target_id: "treasury-A", payload: { to: "services-A", amount: 20 } },
                ],
              }],
            }),
          },
        }],
      }));
      return;
    }
    res.end(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            translations: [{
              item_id: "b-tx",
              mapped: true,
              outcome: "approved",
              command: { op_type: "TransferMoney", mandate_id: "m-tx-b", target_id: "workers-B", payload: { amount: 40 } },
            }],
          }),
        },
      }],
    }));
  });
  t.after(() => new Promise(resolveClose => gmRelay.close(resolveClose)));
  const gmBase = await listen(gmRelay);

  const adjudicated = await adjudicateFrozenRound({
    world: head.snapshot,
    input,
    seatOperators: { "A-exec": "op/A", "B-exec": "op/B" },
    mode: "hybrid",
    bundleId: "bundle-v2",
    concurrency: 2,
    llm: { baseUrl: gmBase, apiKey: "gm-key", model: "gm-model" },
    unmappedStore,
  });

  assert.equal(adjudicated.bundle.rules_version, "dynamic-market-v2");
  assert.equal(adjudicated.translated_count, 4);
  assert.equal(adjudicated.unmapped.length, 0);
  assert.equal(adjudicated.bundle.commands[0].op_type, "SetPolicyRate");
  assert.equal(adjudicated.bundle.commands[0].payload.policy_rate, 0.005);
  assert.equal(adjudicated.bundle.commands[1].authority_claim.target_id, "treasury-A");
  assert.equal(adjudicated.bundle.commands[1].payload.recipient, "workers-A");
  assert.equal(adjudicated.bundle.commands[2].payload.recipient, "services-A");
  assert.equal(adjudicated.bundle.commands[3].authority_claim.target_id, "treasury-B");
  assert.equal(adjudicated.bundle.commands[3].payload.recipient, "workers-B");
});
