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
import { runActivityRound } from "../dist/activity-round.js";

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

function buildFrancePoliticsWorld(t) {
  const opening = "1936-02-01";
  const evidence = { source: "test:activity", status: "estimated" };
  const world = newWorld();
  world.market_zones.FR = { ...zone("FR", { wheat: 2.4 }, "FR"), currency: "FRF" };
  world.nodes.FR = node("FR", "FR", "FR");
  world.actors["treasury-FR"] = actor("treasury-FR", "FR", { country_id: "FR", org_kind: "treasury", currency: "FRF", cash: 800 });
  world.actors["fx-reserve-FR"] = actor("fx-reserve-FR", "FR", { country_id: "FR", org_kind: "fx_reserve", currency: "GOLD", cash: 99999 });
  world.fiscal_reports = [{
    country_id: "FR", month: 1, currency: "FRF",
    tax_sales: 20, tax_corporate: 10, tax_wealth: 0, tax_inventory: 0, tax_tariff: 0, tax_total: 30,
    spend_military: 12, spend_public_service: 8, spend_social_transfer: 5, spend_procurement: 0,
    spend_public_works: 0, spend_local_grant: 0, spend_debt_interest: 2, spend_total: 27,
    fiscal_balance: 3, fiscal_shortfall: 0, bonds_requested: 0, bonds_sold_market: 0,
    bonds_sold_cb: 0, bonds_unsubscribed: 0, sovereign_debt_outstanding: 400, sovereign_defaulted: 0,
    lolr_issued: 0, suspended_banks: 0, avg_l1_satisfaction: 0.91, unemployment_rate: 0.085, avg_price_index: 1.07,
  }];

  const runtime = new CampaignRuntime(":memory:");
  t.after(() => runtime.close());
  const host = runtime.initialize({
    spectators_enabled: false,
    seats: [
      { seat_id: "exec-FR", tier: 2, actor_ids: ["treasury-FR"], mandate_ids: [] },
      { seat_id: "actor:FR/SFIO", tier: 2, actor_ids: [], mandate_ids: [] },
    ],
    scopes: [
      { scope_id: "s-exec", seat_id: "exec-FR", owned_actor_ids: ["treasury-FR"], intel_channels: [], allowed_query_views: ["accounts", "sna", "map"] },
      { scope_id: "s-sfio", seat_id: "actor:FR/SFIO", owned_actor_ids: [], intel_channels: [], allowed_query_views: [] },
    ],
  }, world, opening);

  const cfgDraft = runtime.saveGovernmentDraft(host, { branch: "main" }, {
    country: "FR",
    date: opening,
    mode: "initialize",
    evidence,
    reason: "初始化法国政党测试席",
    political: [{
      kind: "configure",
      jurisdictions: [{ id: "FR", name: "法兰西", country: "FR", parent: null, treasury: "treasury-FR" }],
      actors: [{ id: "FR/SFIO", jurisdiction: "FR", name: "工人国际法国支部", kind: "party", mode: "ai_agent" }],
      chambers: [{ id: "chamber", name: "众议院", jurisdiction: "FR", capacity: 2 }],
      caucuses: [],
      seats: [{ id: "S1", chamber: "chamber", district: "Paris" }],
      terms: [],
      grants: [],
    }],
    operations: [],
  });
  const cfgChecked = runtime.previewGovernmentChange(host, cfgDraft);
  assert.deepEqual(cfgChecked.blockers, []);
  runtime.commitGovernmentChange(host, cfgDraft, cfgChecked.digest);

  const matterDraft = runtime.saveGovernmentDraft(host, { branch: "main" }, {
    country: "FR",
    date: opening,
    mode: "procedure",
    evidence,
    reason: "开议测试",
    political: [{
      kind: "open_matter",
      matter: {
        id: "fr-budget",
        jurisdiction: "FR",
        title: "公共工程补充预算",
        text: "缓解失业",
        kind: "budget",
        budget: 200,
        signers: ["FR/SFIO"],
        deadline: "1936-06-01",
        steps: [{ chamber: "chamber", quorum: 1, basis: "capacity", numerator: 1, denominator: 2, strict: true }],
      },
    }],
    operations: [],
  });
  const matterChecked = runtime.previewGovernmentChange(host, matterDraft);
  assert.deepEqual(matterChecked.blockers, []);
  runtime.commitGovernmentChange(host, matterDraft, matterChecked.digest);

  return { runtime, host, opening };
}

test("Runtime activity round gives actor:* public domestic overview without fx_reserve, relays digest, and isolates forked branches", t => {
  const { runtime, host } = buildFrancePoliticsWorld(t);
  const execToken = runtime.bindSeat(host, "main", "exec-FR", "agent/exec-fr", "ai_agent").active_session_token;
  const sfioToken = runtime.bindSeat(host, "main", "actor:FR/SFIO", "agent/sfio", "ai_agent").active_session_token;

  const mainHead = runtime.worldView(host, "main");
  runtime.forkBranch(host, "alt", mainHead.node_hash);
  const altExecToken = runtime.bindSeat(host, "alt", "exec-FR", "agent/exec-fr-alt", "ai_agent").active_session_token;

  const deadline = new Date(Date.now() + 60_000).toISOString();
  const opened = runtime.openActivityRound(host, "main", { deadline, auto_deliver: true });
  assert.equal(opened.state, "open");
  assert.deepEqual([...opened.seats].sort(), ["actor:FR/SFIO", "exec-FR"]);

  const sfioStatus = runtime.seatActivityStatus(sfioToken, "main");
  assert.ok(sfioStatus.round && sfioStatus.briefing);
  assert.equal(sfioStatus.briefing.seat_kind, "political_actor");
  assert.equal(sfioStatus.briefing.country, "FR");
  assert.equal(sfioStatus.briefing.public_overview.macro?.unemployment_rate, 0.085);
  assert.equal(sfioStatus.briefing.public_overview.markets[0].prices.wheat, 2.4);
  assert.equal(sfioStatus.briefing.public_overview.active_matters[0].id, "fr-budget");
  assert.ok(!JSON.stringify(sfioStatus.briefing).includes("fx-reserve-FR"));
  assert.ok(!JSON.stringify(sfioStatus.briefing).includes("99999"));
  assert.throws(() => runtime.queryView(sfioToken, "accounts"), { code: "ERR_SCOPE" });

  runtime.submitActivity(sfioToken, {
    activity_round_id: opened.activity_round_id,
    branch: "main",
    base_node_hash: opened.base_node_hash,
    turn: opened.turn,
    seat_id: "actor:FR/SFIO",
    submission_id: "act-sfio-1",
    activity_status: "active",
    items: [
      {
        item_id: "i1",
        kind: "public_statement",
        title: "要求扩大公共工程岗位",
        detail: "法国失业率达 8.5%，亟需扩建铁路与城镇公共设施。",
        visibility: "public",
      },
      {
        item_id: "i2",
        kind: "policy_initiative",
        title: "向总理提请稳价与就业法案",
        detail: "请考虑平价粮食供应并拨款公共工程。",
        visibility: "direct",
        target_seat_id: "exec-FR",
      },
    ],
  });

  runtime.submitActivity(execToken, {
    activity_round_id: opened.activity_round_id,
    branch: "main",
    base_node_hash: opened.base_node_hash,
    turn: opened.turn,
    seat_id: "exec-FR",
    submission_id: "act-exec-1",
    activity_status: "quiet",
    items: [],
    summary: "暂维持观察",
  });

  const closed = runtime.closeActivityRound(host, "main", {
    activity_round_id: opened.activity_round_id,
    relay_to_inboxes: true,
  });
  assert.equal(closed.round.state, "closed");
  assert.equal(closed.public_statements.length, 1);
  assert.equal(closed.direct_messages.length, 1);
  assert.equal(closed.gm_initiatives.length, 1);
  assert.equal(closed.round.stats?.active_seats, 1);
  assert.equal(closed.round.stats?.quiet_seats, 1);
  assert.equal(closed.round.stats?.gm_initiatives, 1);
  assert.ok(closed.relayed_messages >= 1);

  const execInbox = runtime.seatMessages(execToken);
  const digestMsg = execInbox.find(m => m.kind === "activity" && m.payload.activity_digest);
  assert.ok(digestMsg, "relayed activity_digest must arrive in exec-FR inbox");
  assert.equal(digestMsg.payload.activity_digest.direct_messages[0].item.title, "向总理提请稳价与就业法案");
  assert.equal(digestMsg.payload.activity_digest.public_statements[0].item.title, "要求扩大公共工程岗位");
  assert.equal(digestMsg.payload.activity_digest.domestic_initiatives?.[0]?.item.item_id, "i2");
  const econView = runtime.countryEconomyView(host, "main", "FR");
  assert.equal(econView.units_meta?.policy_rate_period, "monthly_decimal");

  const altFeed = runtime.seatActivityFeed(altExecToken, "alt");
  assert.deepEqual(altFeed, { public_statements: [], direct_messages: [] }, "forked branch must not leak sibling branch activity");
});

test("runActivityRound drives tool-calling workspace updates, fast quiet path, and per-seat models", async t => {
  const dir = makeTempDir("act-loop-");
  const wsBase = join(dir, "workspaces");
  const { runtime, host } = buildFrancePoliticsWorld(t);
  const execToken = runtime.bindSeat(host, "main", "exec-FR", "agent/exec-fr", "ai_agent").active_session_token;
  const sfioToken = runtime.bindSeat(host, "main", "actor:FR/SFIO", "agent/sfio", "ai_agent").active_session_token;

  const opened = runtime.openActivityRound(host, "main", {
    deadline: new Date(Date.now() + 90_000).toISOString(),
    auto_deliver: true,
  });

  const api = createRuntimeServer(runtime);
  t.after(() => api.close());
  const runtimeBase = await listen(api.server);

  const seenCalls = new Map();
  let execStep = 0;
  const relay = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const ctx = JSON.parse(body.messages[2].content);
    const seatId = ctx.activity_briefing.seat_id;
    const list = seenCalls.get(seatId) ?? [];
    list.push({ model: body.model, tools: (body.tools ?? []).map(tool => tool.function.name) });
    seenCalls.set(seatId, list);
    res.setHeader("Content-Type", "application/json");

    if (seatId === "actor:FR/SFIO") {
      res.end(JSON.stringify({
        id: "act-sfio",
        model: body.model,
        usage: { prompt_tokens: 400 },
        choices: [{
          message: {
            content: JSON.stringify({
              activity_status: "quiet",
              items: [],
              summary: "党团本轮保持观望",
            }),
          },
        }],
      }));
      return;
    }

    execStep += 1;
    if (execStep === 1) {
      assert.ok(Array.isArray(body.tools) && body.tools.some(tool => tool.function.name === "activity_list_feed"));
      res.end(JSON.stringify({
        id: "act-exec-1",
        model: body.model,
        usage: { prompt_tokens: 600 },
        choices: [{
          message: {
            content: null,
            tool_calls: [{
              id: "w1",
              type: "function",
              function: {
                name: "workspace_write",
                arguments: JSON.stringify({
                  path: "working-notes/brief-summary.md",
                  content: "# FR 活动轮研判\n关注通胀与社会党动向。\n",
                }),
              },
            }],
          },
        }],
      }));
      return;
    }

    res.end(JSON.stringify({
      id: "act-exec-2",
      model: body.model,
      usage: { prompt_tokens: 750 },
      choices: [{
        message: {
          content: JSON.stringify({
            activity_status: "active",
            items: [{
              item_id: "exec-note-1",
              kind: "coalition_outreach",
              title: "向议会党团说明财政平衡框架",
              detail: "拟在预算上限内优先保障基础民生。",
              visibility: "direct",
              target_seat_id: "actor:FR/SFIO",
            }],
            summary: "与国内政党沟通预算边界",
          }),
        },
      }],
    }));
  });
  t.after(() => new Promise(resolveClose => relay.close(resolveClose)));
  const llmBase = await listen(relay);

  const results = await runActivityRound({
    runtime: runtimeBase,
    branch: "main",
    baseUrl: llmBase,
    apiKey: "test-key",
    model: "model-exec",
    timeoutMs: 15_000,
    concurrency: 1,
    memoryPath: join(dir, "mem.sqlite"),
    workspaceBaseDir: wsBase,
    enableTools: true,
    maxToolSteps: 4,
  }, [
    { id: "exec-FR", token: execToken, role: "法国总理", country: "FR" },
    { id: "actor:FR/SFIO", token: sfioToken, role: "法国社会党", country: "FR", model: "model-fast" },
  ]);

  assert.equal(results.length, 2);
  assert.equal(results[0].status, "submitted");
  assert.equal(results[0].tool_calls, 1);
  assert.equal(results[0].items_count, 1);
  assert.equal(results[1].status, "quiet");
  assert.equal(results[1].items_count, 0);

  assert.equal(seenCalls.get("exec-FR")[0].model, "model-exec");
  assert.equal(seenCalls.get("actor:FR/SFIO")[0].model, "model-fast");
  assert.ok(!seenCalls.get("actor:FR/SFIO")[0].tools.includes("world_query_country_economy"),
    "political_actor seats must not receive restricted domestic economy tools");

  const closed = runtime.closeActivityRound(host, "main", { activity_round_id: opened.activity_round_id, relay_to_inboxes: true });
  assert.equal(closed.direct_messages.length, 1);
  assert.equal(closed.direct_messages[0].item.target_seat_id, "actor:FR/SFIO");
  assert.equal(closed.round.stats?.active_seats, 1);
  assert.equal(closed.round.stats?.quiet_seats, 1);
  assert.equal(closed.round.stats?.direct_messages, 1);
  assert.ok(existsSync(wsBase));
});

test("freeze 允许凭 close_absent=true 在截止前为缺席席位落账 offline_default", t => {
  const { runtime, host } = buildFrancePoliticsWorld(t);
  runtime.bindSeat(host, "main", "exec-FR", "op-fr", "ai_agent");

  const plan = runtime.prepareRound(host, "main", ["exec-FR"]);
  runtime.lockRoundBase(host, plan.round_id);
  const drafts = runtime.deliveryDrafts(host, "main")
    .filter(d => d.state === "draft" && d.seat_id === "exec-FR")
    .map(({ draft_id, version, digest }) => ({ draft_id, version, digest }));
  runtime.approveDeliveries(host, drafts);
  runtime.deliver(host, drafts);
  runtime.openIntake(host, plan.round_id, new Date(Date.now() + 600_000).toISOString());

  assert.throws(
    () => runtime.freeze(host, "main", true),
    err => err?.code === "ERR_WORKFLOW",
  );
  const frozen = runtime.freeze(host, "main", true, true);
  assert.equal(frozen.length, 1);
  assert.equal(frozen[0].decision.seat_id, "exec-FR");
  assert.equal(frozen[0].decision.submission_status, "offline_default");
});
