import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { newWorld, simulateTurn } from "@worldsim/core";
import { actor, node, zone } from "../../core/test/fixtures.mjs";
import { bank, commodity, household } from "../../../scenarios/economy-crises/fixtures.mjs";
import { CampaignRuntime, createRuntimeServer } from "@worldsim/runtime";
import { runDecisionAgents } from "../dist/decision-agents.js";
import { adjudicateFrozenRound } from "../dist/gm-translator.js";

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "http://127.0.0.1:" + server.address().port;
}

function buildGmTestRuntime(t) {
  const world = newWorld();
  world.economy_month = 1;
  world.monetary = {
    version: "fixed-v1",
    reference_currency: "USD",
    currencies: { ITL: { name: "ITL", decimals: 2, opening_rate: 1 }, USD: { name: "USD", decimals: 2, opening_rate: 1 } },
    rates: { ITL: { rate: 1, version: "0", effective_date: "1936-01-01", source: "t" }, USD: { rate: 1, version: "0", effective_date: "1936-01-01", source: "t" } },
    reserves: { ITL: "IT/fx", USD: "AT/fx" },
  };
  world.market_zones["AT-DANUBE"] = { ...zone("AT-DANUBE", { grain: 2, steel: 10, crude: 5 }, "AT"), currency: "USD" };
  world.market_zones["IT-NORTH"] = { ...zone("IT-NORTH", { grain: 2, steel: 10, crude: 5 }, "IT"), currency: "ITL" };
  world.nodes["AT-DANUBE"] = node("AT-DANUBE", "AT", "AT-DANUBE");
  world.nodes["IT-NORTH"] = node("IT-NORTH", "IT", "IT-NORTH");
  commodity(world, "grain", 2, "L1");
  commodity(world, "steel", 10, "industrial");
  commodity(world, "crude", 5, "industrial");

  world.actors["IT-NORTH/treasury"] = actor("IT-NORTH/treasury", "IT-NORTH", { country_id: "IT", org_kind: "state", currency: "ITL", cash: 500 });
  world.actors["IT/fx"] = actor("IT/fx", "IT-NORTH", { country_id: "IT", org_kind: "fx_reserve", currency: "ITL", cash: 500 });
  world.actors["AT/fx"] = actor("AT/fx", "AT-DANUBE", { country_id: "AT", org_kind: "fx_reserve", currency: "USD", cash: 500 });
  world.actors["AT-DANUBE/carrier"] = actor("AT-DANUBE/carrier", "AT-DANUBE", { country_id: "AT", currency: "USD", cash: 50 });
  bank(world, "IT-NORTH/bank", "IT-NORTH", 500);
  household(world, "IT-NORTH/workers", "IT-NORTH", 10, 200, { inventory: { grain: 10 } });

  world.transport_links["AT-DANUBE->IT-NORTH"] = {
    id: "AT-DANUBE->IT-NORTH", from_zone_id: "AT-DANUBE", to_zone_id: "IT-NORTH",
    carrier_org_id: "AT-DANUBE/carrier", customs_org_id: "IT-NORTH/treasury",
    phys_capacity: 50, unit_freight_cost: 0.2, unit_tariff: 0.4, transit_delay: 0, in_transit: [], last_flow: {},
  };
  world.state_economy = {
    IT: {
      country_id: "IT",
      tax_code: { corporate_profit_tax: 0.12, treasury_id: "IT-NORTH/treasury" },
      budget: {
        budget_id: "IT-1936", enacted_case_id: null, effective_from_month: 1, expires_after_month: null,
        treasury_id: "IT-NORTH/treasury", debt_ceiling: 2000,
        lines: [{ kind: "social_transfer", priority: 1, monthly_cap: 50, max_l1_satisfaction: 0.9, per_capita_amount: 0.5 }],
      },
      central_bank: {
        issuer_org_id: "IT-NORTH/treasury", policy_rate: 0.005, discount_window_enabled: false,
        lolr_collateral_haircut: 0.25, lolr_monthly_limit: 0, min_reserve_ratio: 0.1,
        deposit_insurance: false, monetization_limit_per_quarter: 0, fx_regime: "fixed",
      },
      regulation: { minimum_wages: {} },
      sovereign_bonds: {},
    },
  };

  world.mandates["m-tariff"] = {
    id: "m-tariff", agent_id: "IT-NORTH/treasury", principal_id: "IT-NORTH/treasury",
    action: "set_tariff", target_ref: "AT-DANUBE->IT-NORTH", active: true, params: {}, starts_at_tick: 0, ends_before_tick: null, fee_rate: 0,
  };
  world.mandates["m-tax"] = {
    id: "m-tax", agent_id: "IT-NORTH/treasury", principal_id: "IT-NORTH/treasury",
    action: "set_tax_rates", target_ref: "IT", active: true, params: {}, starts_at_tick: 0, ends_before_tick: null, fee_rate: 0,
  };
  world.mandates["m-bud"] = {
    id: "m-bud", agent_id: "IT-NORTH/treasury", principal_id: "IT-NORTH/treasury",
    action: "update_budget_line", target_ref: "IT", active: true, params: {}, starts_at_tick: 0, ends_before_tick: null, fee_rate: 0,
  };
  world.mandates["m-pass"] = {
    id: "m-pass", agent_id: "AT-DANUBE/carrier", principal_id: "AT-DANUBE/carrier",
    action: "transit_pass", target_ref: "AT-DANUBE->IT-NORTH", active: true, params: {}, starts_at_tick: 0, ends_before_tick: null, fee_rate: 0,
  };

  const runtime = new CampaignRuntime(":memory:");
  t.after(() => runtime.close());
  const host = runtime.initialize({
    spectators_enabled: false,
    seats: [{ seat_id: "it-econ", tier: 2, actor_ids: ["IT-NORTH/treasury"], mandate_ids: ["m-tariff", "m-tax", "m-bud"] }],
    scopes: [{
      scope_id: "s-it", seat_id: "it-econ",
      owned_actor_ids: ["IT-NORTH/treasury"], intel_channels: [],
      allowed_query_views: ["mandates", "accounts", "logistics"],
    }],
  }, world, "1936-01-01");
  const token = runtime.bindSeat(host, "main", "it-econ", "agent-it", "ai_agent").active_session_token;
  const plan = runtime.prepareRound(host, "main");
  runtime.lockRoundBase(host, plan.round_id);
  const drafts = runtime.deliveryDrafts(host, "main").map(({ draft_id, version, digest }) => ({ draft_id, version, digest }));
  runtime.approveDeliveries(host, drafts);
  runtime.deliver(host, drafts);
  const anchor = runtime.openIntake(host, plan.round_id, "2099-01-01T00:00:00.000Z");
  return { runtime, host, token, plan, anchor };
}

test('公共工程工资受款与采购缺件在预检和主持端一致退回', async t => {
  const { runtime, host, token, anchor } = buildGmTestRuntime(t);
  const items = [{kind:'public_works',monthly_cap:10,wage_share:0.3}, {kind:'procurement',monthly_cap:5}]
    .map((payload,i)=>({item_id:`row-${i}`,raw_order:'核实预算条件',structured:{op_type:'UpdateBudgetLine',target_id:'IT',mandate_id:'m-bud',payload}}));
  for (const [index,item] of items.entries()) {
    const result = runtime.preflightDecision(token,anchor.base_node_hash,item.structured);
    assert.ok(result.issues.some(x=>x.field === (index ? 'payload.good_id':'payload.wage_share')));
  }
  runtime.submit(token,{...anchor,submission_id:'unfinished',seat_id:'it-econ',submission_status:'submitted',items});
  runtime.freeze(host,'main');
  const result = await adjudicateFrozenRound({world:runtime.worldView(host,'main').snapshot,
    input:runtime.adjudicationInput(host,'main'),seatOperators:{'it-econ':'agent-it'},mode:'deterministic',bundleId:'review'});
  assert.deepEqual(result.bundle.commands,[]);
  assert.deepEqual(result.bundle.rulings.map(r=>r.outcome),['deferred','deferred']);
  assert.match(result.bundle.rulings[0].authority_basis,/工资受款/);
});

test("无模型时不从原文、键值或嵌入的 CMD_JSON 执行命令", async t => {
  const { runtime, host, token, plan, anchor } = buildGmTestRuntime(t);
  runtime.submit(token, {
    branch: "main",
    turn: anchor.turn,
    base_node_hash: anchor.base_node_hash,
    round_id: plan.round_id,
    submission_id: "sub-det-1",
    seat_id: "it-econ",
    submission_status: "submitted",
    items: [
      { item_id: "raw", raw_order: "policy_rate=0.005" },
      { item_id: "embedded", raw_order: 'CMD_JSON:{"op_type":"SetTariff","payload":{"ad_valorem_rate":0.05}}' },
      { item_id: "pct-tariff", raw_order: "对 AT-DANUBE->IT-NORTH 通道加征从价关税 5%" },
    ],
  });
  runtime.freeze(host, "main");
  const frozenInput = runtime.adjudicationInput(host, "main");
  const res = await adjudicateFrozenRound({
    world: runtime.worldView(host, "main").snapshot,
    input: frozenInput,
    seatOperators: { "it-econ": "agent-it" },
    mode: "deterministic",
    bundleId: "b-det",
  });

  assert.equal(res.unmapped.length, 3);
  assert.deepEqual(res.bundle.commands, []);
  assert.ok(res.bundle.rulings.every(r => r.outcome === "deferred"));
});

test("GM LLM 转译支持 SetTariff(从价/分商品)/SetTaxRates/UpdateBudgetLine/维持现状免误报/延期理由内联，并可执行提交", async t => {
  const { runtime, host, token, plan, anchor } = buildGmTestRuntime(t);
  runtime.submit(token, {
    branch: "main",
    turn: anchor.turn,
    base_node_hash: anchor.base_node_hash,
    round_id: plan.round_id,
    submission_id: "sub-llm-1",
    seat_id: "it-econ",
    submission_status: "submitted",
    items: [
      { item_id: "i-tariff", raw_order: "对 AT-DANUBE->IT-NORTH 实施 5% 基准从价关税，其中粗钢为 12%、原油为 2%" },
      { item_id: "i-tax", raw_order: "将企业所得税上调至 22%" },
      { item_id: "i-budget", raw_order: "暂停社会转移预算科目以节约财政支出" },
      { item_id: "i-hold", raw_order: "维持当前黄金与外汇平价政策不变" },
      { item_id: "i-defer", raw_order: "请求与第三国签署秘密军工互助备忘录" },
    ],
  });
  runtime.freeze(host, "main");

  const relay = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      id: "chat-gm",
      choices: [{
        message: {
          content: JSON.stringify({
            translations: [
              {
                item_id: "i-tariff",
                mapped: true,
                outcome: "approved",
                authority_basis: "委托 m-tariff",
                command: {
                  op_type: "SetTariff",
                  mandate_id: "m-tariff",
                  target_id: "AT-DANUBE->IT-NORTH",
                  payload: { ad_valorem_rate: "5%", goods: { steel: "12%", crude_oil: "2%" } },
                },
              },
              {
                item_id: "i-tax",
                mapped: true,
                outcome: "approved",
                authority_basis: "委托 m-tax",
                command: {
                  op_type: "SetTaxRates",
                  mandate_id: "m-tax",
                  target_id: "IT",
                  payload: { corporate_profit_tax: "22%" },
                },
              },
              {
                item_id: "i-budget",
                mapped: true,
                outcome: "approved",
                authority_basis: "委托 m-bud",
                command: {
                  op_type: "UpdateBudgetLine",
                  mandate_id: "m-bud",
                  target_id: "IT",
                  payload: { kind: "social_transfer", enabled: false, unexpected_hint: "ignore-me" },
                },
              },
              {
                item_id: "i-hold",
                mapped: true,
                outcome: "approved",
                authority_basis: "经裁定维持现状，本回合无需变更引擎参数",
              },
              {
                item_id: "i-defer",
                mapped: false,
                outcome: "deferred",
                unmapped_reason: "外交条约暂不对应单国经济命令行",
                suggested_capability: "DiplomaticTreaty",
              },
            ],
          }),
        },
      }],
    }));
  });
  t.after(() => new Promise(resolve => relay.close(resolve)));
  const llmBase = await listen(relay);

  const frozenInput = runtime.adjudicationInput(host, "main");
  const snap = runtime.worldView(host, "main").snapshot;
  const gmRes = await adjudicateFrozenRound({
    world: snap,
    input: frozenInput,
    seatOperators: { "it-econ": "agent-it" },
    mode: "llm",
    bundleId: "b-llm",
    llm: { baseUrl: llmBase, apiKey: "k", model: "deepseek-flash", stream: false },
  });

  assert.equal(gmRes.bundle.commands.length, 3);
  assert.deepEqual(gmRes.bundle.commands[0].payload, { ad_valorem_rate: 0.05, goods: { steel: 0.12, crude: 0.02 } });
  assert.deepEqual(gmRes.bundle.commands[1].payload, { corporate_profit_tax: 0.22 });
  assert.deepEqual(gmRes.bundle.commands[2].payload, { kind: "social_transfer", monthly_cap: 0 });

  // Hold item must be approved WITHOUT entering unmapped
  const holdRuling = gmRes.bundle.rulings.find(r => r.source_ref === "i-hold");
  assert.equal(holdRuling.outcome, "approved");
  assert.deepEqual(holdRuling.command_ids, []);
  assert.equal(gmRes.unmapped.length, 1);
  assert.equal(gmRes.unmapped[0].item_id, "i-defer");

  // Deferred ruling carries concrete explanation in authority_basis
  const deferRuling = gmRes.bundle.rulings.find(r => r.source_ref === "i-defer");
  assert.equal(deferRuling.outcome, "deferred");
  assert.ok(deferRuling.authority_basis.includes("外交条约暂不对应单国经济命令行"));

  // Translated commands must cleanly pass core CommandGate inside simulateTurn
  const sim = await simulateTurn(snap, {
    economy_version: "dynamic-market-v2",
    start_date: "1936-01-01",
    months: 1,
    commands: gmRes.bundle.commands,
    authority: {
      seats: {
        "it-econ": {
          operator_id: "agent-it",
          actor_ids: ["IT-NORTH/treasury"],
          mandate_ids: ["m-tariff", "m-tax", "m-bud"],
        },
      },
    },
  });
  assert.equal(sim.snapshot.transport_links["AT-DANUBE->IT-NORTH"].unit_tariff, 0);
  assert.equal(sim.snapshot.transport_links["AT-DANUBE->IT-NORTH"].ad_valorem_tariff, 0.05);
  assert.equal(sim.snapshot.transport_links["AT-DANUBE->IT-NORTH"].good_ad_valorem_tariffs.crude, 0.02);
  assert.equal(sim.snapshot.state_economy.IT.tax_code.corporate_profit_tax, 0.22);
  assert.equal(sim.snapshot.state_economy.IT.budget.lines[0].monthly_cap, 0);
});

test("决策席 prompt context scope_guide 暴露关税进口方向说明与 units_meta", async t => {
  const { runtime, token } = buildGmTestRuntime(t);

  const srv = createRuntimeServer(runtime);
  t.after(async () => { await srv.close(); });
  const runtimeBase = await listen(srv.server);

  let capturedContext = null;
  const relay = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    capturedContext = JSON.parse(body.messages.at(-1).content);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      id: "chat-agent",
      choices: [{
        message: {
          content: JSON.stringify({
            submission_status: "submitted",
            items: [{ item_id: "hold", raw_order: "维持现行关税" }],
          }),
        },
      }],
    }));
  });
  t.after(() => new Promise(resolve => relay.close(resolve)));
  const llmBase = await listen(relay);

  await runDecisionAgents({
    runtime: `${runtimeBase}/mcp`,
    branch: "main",
    baseUrl: llmBase,
    apiKey: "k",
    model: "deepseek-flash",
    stream: false,
    timeoutMs: 10_000,
    concurrency: 1,
    memoryPath: ":memory:",
    enableTools: false,
  }, [{ id: "it-econ", token, role: "经济负责人", country: "IT" }]);

  assert.ok(capturedContext?.scope_guide?.units_meta);
  assert.equal(capturedContext.scope_guide.units_meta.fx_direction, "USD_per_local");
  assert.ok(Array.isArray(capturedContext.scope_guide.tariff_mandates));
  assert.equal(capturedContext.scope_guide.tariff_mandates[0].target_ref, "AT-DANUBE->IT-NORTH");
  assert.ok(capturedContext.scope_guide.tariff_mandates[0].direction.includes("IT import tariff"));
});
