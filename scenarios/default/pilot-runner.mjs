import { readWorldNode, writeWorldNode } from "./world-node.mjs";
import { canonicalStateHash, compactWorld } from "@worldsim/core";
import { checkPilotConfig, createPilotHost, pilotOptions } from "./pilot-adjudication.mjs";
import { readUsage, regionalUsage, usageSummary } from "./regional-usage.mjs";
import { regionalFixture, regionalActivity, regionalOrders } from "./regional-fixture.mjs";
import { supportFixture, supportOrders, certifySupportPoll } from "./support-fixture.mjs";
import { personnelTrial, personnelTrialProfiles, personnelNotes } from "./personnel-trial.mjs";
import { POLITICAL_FIXTURE, createPoliticalFixture, fixtureInitiative, fixturePoliticalReply } from "./political-fixture.mjs";
import { activityReport, replaceFile, settlementFinisher } from "./pilot-settlement.mjs";
import { randomUUID } from "node:crypto";
import { hostRunIdPattern, publishHostRun } from "./host-wait.mjs";
import { once } from "node:events";
import { appendFileSync, existsSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  DeepSeekSearchProvider,
  OocFeedbackStore,
  UnmappedOrdersStore,
  WebResearchTool,
  adjudicateFrozenRound,
  buildPromptCacheKey,
  callModel,
  collectOocFeedback,
  configureModelConcurrency,
  createFileAgentContextProvider,
  defaultLlmConfigPath,
  loadLlmConfig, apiFormats, discoverModelRoutes, modelRoute, resolveSeatCredentials,
  readLlmConnection,
  runActivityRound,
  runDecisionAgents,
  SeatMailCoordinator,
  takeModelMetrics,
} from "@worldsim/decision-agent";
import { CampaignRuntime, regionalRosterSchema, RuntimeMcpClient, createRuntimeServer, readMapSubstrate, runtimeMcpUrl } from "@worldsim/runtime";
import { readBaseline } from "./baseline.mjs";
import { personOpening } from "./decision-people.mjs";
import { studioOpening, installedSubstrate } from "./scenario-studio.mjs";

const { values } = parseArgs({
  allowNegative: true,
  options: {
    dir: { type: "string", default: ".local/pilot-1936" },
    quarters: { type: "string" },
    "from-node": { type: "string" },
    author: { type: "boolean", default:false },
    scenario: { type: "string" },
    "export-node": { type: "boolean", default: false },
    rounds: { type: "string" },
    "months-per-turn": { type: "string" },
    countries: { type: "string" },
    "llm-config": { type: "string" },
    profiles: { type: "string" },
    "gm-mode": { type: "string", default: "hybrid" },
    "gm-model": { type: "string" },
    "economy-version": { type: "string", default: "dynamic-market-v2" },
    "enable-search": { type: "boolean", default: false },
    "ooc-feedback": { type: "boolean", default: true },
    concurrency: { type: "string", default: "4" },
    "max-tool-steps": { type: "string", default: "10" },
    "timeout-ms": { type: "string", default: "600000" },
    "mail-tail-ms": { type: "string" },
    resume: { type: "boolean", default: false },
    "run-id": { type: "string" },
    "decision-input": { type: "string" },
    "allow-offline-defaults": { type: "boolean", default: false },
    "activity-round": { type: "boolean", default: true },
    "include-political-seats": { type: "string", default: "none" },
    "max-political-per-country": { type: "string", default: "2" },
    "political-review": { type: "boolean", default: false },
    "political-fixture": { type: "string" },
    "personnel-trial": { type: "boolean", default: false },
    "fiscal-pressure": { type: "boolean", default: false },
    "office-trial": { type: "boolean", default: false },
    "verified-deputy": { type: "boolean", default: false },
    "support-fixture": { type: "string" },
    "regional-fixture": { type: "string" },
    "regional-config": { type: "string" },
    reviewer: { type: "string" },
    "gm-actor": { type: "string" },
    "mock-interrupt": { type: "string" },
    "political-model": { type: "string" },
    "activity-max-tool-steps": { type: "string", default: "3" },
    "api-format": { type: "string" },
    "gm-api-format": { type: "string" },
    "stream": { type: "string" },
    "mock-llm": { type: "boolean", default: false },
    serve: { type: "boolean", default: false },
    "serve-only": { type: "boolean", default: false },
    port: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});

if (values.help) {
  process.stdout.write(
    "npm run scenario:default:pilot -- [--dir .local/pilot-1936] [--author] [--scenario .local/.../scenario-….json] [--from-node .local/.../world-node-....json] [--export-node] [--rounds 2|--quarters 2] [--months-per-turn 1|2|3] [--countries DE,GB,FR,US] " +
    `[--llm-config <配置文件，默认 ${defaultLlmConfigPath}>] [--profiles <分席模型覆写 JSON>] ` +
    "[--gm-mode hybrid|llm|deterministic] [--gm-model <GM 模型>] " +
    "[--api-format auto|responses|chat_completions|anthropic|gemini] [--gm-api-format auto|responses|chat_completions|anthropic|gemini] [--stream true|false] " +
    "[--economy-version dynamic-market-v2|fixed-v1] [--enable-search] " +
    "[--no-activity-round] [--include-political-seats none|major|all] [--max-political-per-country 2] " +
    "[--political-review] [--office-trial | --personnel-trial [--verified-deputy [--fiscal-pressure]]] [--reviewer human|llm|hybrid] [--gm-actor <主持标识>] [--mock-llm --political-fixture retain|appoint] " +
    "[--regional-config <名册文件> | --mock-llm --regional-fixture full|demand] " +
    "[--mock-llm --support-fixture withdraw|missed|delivered] [--political-model <轻量模型>] [--activity-max-tool-steps 3] " +
    "[--no-ooc-feedback] [--concurrency 4] [--max-tool-steps 10] [--timeout-ms 600000] [--mail-tail-ms 30000] " +
    "[--resume] [--run-id <id>] [--decision-input compact|reference] [--allow-offline-defaults] [--mock-llm] [--serve] [--serve-only] [--port 4140]\n" +
    "建局请用 --author --dir .local/<新目录>，以 author-credentials.json 连接 gm_scenario_status。--scenario 可复用已发布剧本。\n" +
    "环境变量：WORLDSIM_LLM_BASE_URL、WORLDSIM_LLM_API_KEY / WORLDSIM_LLM_KEY_FILE、WORLDSIM_LLM_MODEL、" +
    "WORLDSIM_GM_MODEL、WORLDSIM_LLM_API_FORMAT、WORLDSIM_LLM_STREAM、WORLDSIM_MAP_SUBSTRATE、WORLDSIM_HTTP_ORIGINS。\n",
  );
  process.exit(0);
}

const directory = resolve(values.dir);
const rounds = Number(values.rounds ?? values.quarters ?? "2");
const monthsPerTurn = values["months-per-turn"] === undefined ? undefined : Number(values["months-per-turn"]);
const concurrency = Number(values.concurrency);
const maxToolSteps = Number(values["max-tool-steps"]);
const activityMaxToolSteps = Number(values["activity-max-tool-steps"]);
const maxPoliticalPerCountry = Number(values["max-political-per-country"]);
const policy = pilotOptions(values);
const successionTrial = policy.fixture || policy.personnel;
const includePoliticalSeats = successionTrial ? "all" : values["include-political-seats"];
const timeoutMs = Number(values["timeout-ms"]);
const engineTimeoutMs = 300_000;
const mailTailMs = Number(values["mail-tail-ms"] ?? (values["mock-llm"] ? 0 : 30000));
if (!Number.isSafeInteger(mailTailMs) || mailTailMs < 0 || mailTailMs > 300_000) throw new Error("--mail-tail-ms 须为 0..300000 整数");
const inputProfile = values["decision-input"] ?? "compact";
if (inputProfile !== "compact" && inputProfile !== "reference") throw new Error("--decision-input 须为 compact|reference");
const gmMode = values["gm-mode"];
const economyVersion = values["economy-version"];
const validApiFormats = new Set(apiFormats);
if (!Number.isInteger(rounds) || rounds < 1 || rounds > 24) throw new Error("--rounds / --quarters 须为 1..24 整数");
if (monthsPerTurn !== undefined) {
  if (![1, 2, 3].includes(monthsPerTurn)) throw new Error("--months-per-turn 须为 1、2 或 3");
  if (values.resume || values["serve-only"]) throw new Error("每轮月数由新存档初始化时确定");
  if (monthsPerTurn !== 3 && economyVersion !== "dynamic-market-v2") throw new Error("非季度回合须使用 dynamic-market-v2");
}
if (!["hybrid", "llm", "deterministic"].includes(gmMode)) throw new Error("--gm-mode 须为 hybrid|llm|deterministic");
if (!["dynamic-market-v2", "fixed-v1"].includes(economyVersion)) {
  throw new Error("--economy-version 须为 dynamic-market-v2|fixed-v1");
}
if (!["none", "major", "all"].includes(includePoliticalSeats)) {
  throw new Error("--include-political-seats 须为 none|major|all");
}

const port = values.port === undefined
  ? ((values.author || values.serve || values["serve-only"]) ? 4140 : 0)
  : Number(values.port);
if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error("--port 无效");

function parseMockPrompt(req, body) {
  const isResponses = (req.url ?? "").includes("/responses");
  const isStream = Boolean(body.stream);
  let sys = "";
  const userTexts = [];
  let hasToolOutput = false;

  if (isResponses) {
    sys = typeof body.instructions === "string" ? body.instructions : "";
    for (const item of Array.isArray(body.input) ? body.input : []) {
      if (!item || typeof item !== "object") continue;
      if (item.role === "user" && typeof item.content === "string") userTexts.push(item.content);
      if (item.type === "function_call_output") hasToolOutput = true;
    }
  } else {
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    sys = msgs.filter(m => m?.role === "system" && typeof m.content === "string").map(m => m.content).join("\n");
    for (const m of msgs) {
      if (m?.role === "user" && typeof m.content === "string") userTexts.push(m.content);
      if (m?.role === "tool") hasToolOutput = true;
    }
  }

  const userObjects = [];
  for (const text of userTexts) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object") userObjects.push(parsed);
    } catch {
      // Ignore plain-text user follow-ups.
    }
  }
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0 && body.tool_choice !== "none";
  return { isResponses, isStream, sys, userObjects, hasTools, hasToolOutput };
}

function sendMockReply(res, isResponses, isStream, model, { id, content = null, tool_calls, prompt_tokens = 300, cached_tokens = 0 }) {
  if (isResponses) {
    const output = [];
    if (content !== null) {
      output.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: content }] });
    }
    for (const tc of tool_calls ?? []) {
      output.push({ type: "function_call", call_id: tc.id, name: tc.function.name, arguments: tc.function.arguments });
    }
    const responsePayload = {
      id,
      model,
      usage: { input_tokens: prompt_tokens, input_tokens_details: { cached_tokens } },
      output,
    };
    if (isStream) {
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.write(`data: ${JSON.stringify({ type: "response.created", response: { id, model } })}\n\n`);
      for (const item of output) {
        res.write(`data: ${JSON.stringify({ type: "response.output_item.done", item })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ type: "response.completed", response: responsePayload })}\n\n`);
      res.end("data: [DONE]\n\n");
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(responsePayload));
    return;
  }

  const usage = { prompt_tokens, prompt_tokens_details: { cached_tokens } };
  if (isStream) {
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    const delta = tool_calls
      ? {
        role: "assistant",
        tool_calls: tool_calls.map((tc, index) => ({
          index,
          id: tc.id,
          type: "function",
          function: { name: tc.function.name, arguments: tc.function.arguments },
        })),
      }
      : { role: "assistant", content };
    res.write(`data: ${JSON.stringify({ id, model, choices: [{ index: 0, delta }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id, model, choices: [], usage })}\n\n`);
    res.end("data: [DONE]\n\n");
    return;
  }

  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({
    id,
    model,
    usage,
    choices: [{
      message: {
        content,
        ...(tool_calls ? { tool_calls } : {}),
      },
    }],
  }));
}

function startMockLlmServer() {
  const seenSteps = new Map();
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const { isResponses, isStream, sys, userObjects, hasTools, hasToolOutput } = parseMockPrompt(req, body);

    const docket = userObjects.find(o => o.docket)?.docket;
    if (docket && policy.fixture) {
      sendMockReply(res, isResponses, isStream, body.model, {
        id: "mock-political-" + docket.actor,
        content: JSON.stringify(fixturePoliticalReply(docket, policy.fixture === "appoint")),
      });
      return;
    }
    if (userObjects.some(o => o.activity_briefing) || sys.startsWith("你是 WorldSimulator 每回合「常规活动轮")) {
      const ctx = userObjects.find(o => o.activity_briefing) ?? {};
      const b = ctx.activity_briefing ?? {};
      if (policy.regional) {
        sendMockReply(res, isResponses, isStream, body.model, {
          id: "mock-regional-debate-" + b.seat_id, content: JSON.stringify(regionalActivity(b)),
        });
        return;
      }
      if (policy.support) {
        const detail = b.seat_id === "support:US/firm" ? "赞同投资，反对任免提案，支出待正式授权。" : "赞同投资及任免提案，保留独立意见。";
        sendMockReply(res, isResponses, isStream, body.model, {
          id: "mock-debate-" + b.seat_id, content: JSON.stringify({ activity_status: "active", summary: detail,
            items: [{ item_id: "stance", kind: "public_statement", title: "两项议题的意见", detail, visibility: "public" }] }),
        });
        return;
      }
      if (policy.fixture) {
        const activity = fixtureInitiative(b);
        if (activity) {
          sendMockReply(res, isResponses, isStream, body.model, { id: "mock-initiative-" + b.seat_id, content: JSON.stringify(activity) });
          return;
        }
      }
      const country = b.country ?? "DE";
      const targetExec = country === "DE" || country === "US"
        ? `government:${country}/${country}/head`
        : `government:${country}/${country}/premier`;
      if (b.seat_kind === "political_actor") {
        sendMockReply(res, isResponses, isStream, body.model, {
          id: `mock-act-pol-${b.seat_id}`,
          prompt_tokens: 320,
          content: JSON.stringify({
            activity_status: "active",
            items: [{
              item_id: "petition-1",
              kind: "local_petition",
              title: `${country} 民生与产业稳价诉求`,
              detail: `请政府在 ${b.sim_date} 关注 ${country} 粮食供给与就业状况。`,
              visibility: "direct",
              target_seat_id: targetExec,
            }],
            summary: "向本国政府提出季度民生与经济关切。",
          }),
        });
      } else {
        sendMockReply(res, isResponses, isStream, body.model, {
          id: `mock-act-exec-${b.seat_id}`,
          prompt_tokens: 360,
          content: JSON.stringify({
            activity_status: "active",
            items: [{
              item_id: "stmt-1",
              kind: "public_statement",
              title: `${country} 本季稳定财政与物价公告`,
              detail: `${country} 政府将继续维护币值与主要工业供应链稳定。`,
              visibility: "public",
            }],
            summary: "发布本国公开施政立场。",
          }),
        });
      }
      return;
    }

    if (sys.includes("Out-of-Character")) {
      const ctx = userObjects.at(-1) ?? {};
      const isPostTurn = ctx.stage === "post_turn";
      sendMockReply(res, isResponses, isStream, body.model, {
        id: "mock-ooc-" + ctx.seat_id,
        prompt_tokens: 240,
        content: JSON.stringify({
          overall_assessment: isPostTurn
            ? `${ctx.seat_id} 在 ${ctx.sim_date ?? ""} 结算后反馈：部分自然语言经济构想尚缺少直接命令通道。`
            : `${ctx.seat_id} 本轮上下文与经济查询接口运行顺畅。`,
          items: isPostTurn ? [{
            category: "unexpressible_order",
            severity: "suggestion",
            title: `${ctx.country ?? ctx.seat_id} 期望补充双边清算与平准基金指令`,
            detail: "多国宏观协同举措目前仅能以自然语言提案表达，尚未映射到自动结算条目。",
            desired_action: "后续迭代可评估新增 fx_intervention / bilateral_clearing 结构化命令。",
          }] : [],
        }),
      });
      return;
    }

    if (sys.includes("GM 指令转译官")) {
      const payload = userObjects.at(-1) ?? {};
      sendMockReply(res, isResponses, isStream, body.model, {
        id: "mock-gm-" + payload.seat_id,
        prompt_tokens: 300,
        content: JSON.stringify({
          translations: (payload.items ?? []).map(item => ({
            item_id: item.item_id,
            mapped: false,
            outcome: "deferred",
            authority_basis: "GM 转译确认当前举措需待跨国协商或扩展引擎指令",
            evidence: item.raw_order,
            unmapped_reason: "自然语言战略设想尚无直接对应的引擎指令",
            suggested_capability: "fx_intervention_or_trade_pact",
          })),
        }),
      });
      return;
    }

    const userContext = userObjects.find(o => o.briefing) ?? { briefing: {} };
    const seatId = userContext.briefing.seat_id ?? "government:DE/DE/head";
    if (policy.regional) {
      sendMockReply(res, isResponses, isStream, body.model, {
        id: "mock-regional-" + seatId, content: JSON.stringify(regionalOrders(userContext.briefing)),
      });
      return;
    }
    if (policy.support) {
      sendMockReply(res, isResponses, isStream, body.model, {
        id: "mock-support-" + seatId, content: JSON.stringify(supportOrders(userContext.briefing, policy.support)),
      });
      return;
    }
    const country = seatId.split(":")[1]?.split("/")[0] ?? "DE";
    const key = `${userContext.briefing.round_id ?? "r0"}:${seatId}`;
    const step = (seenSteps.get(key) ?? 0) + 1;
    seenSteps.set(key, step);

    if (step === 1 && hasTools && !hasToolOutput) {
      sendMockReply(res, isResponses, isStream, body.model, {
        id: `mock-step1-${seatId}`,
        prompt_tokens: 900,
        tool_calls: [
          { id: "q1", type: "function", function: { name: "world_query_country_economy", arguments: JSON.stringify({ country_id: country, limit_ticks: 3 }) } },
          {
            id: "w1",
            type: "function",
            function: {
              name: "workspace_write",
              arguments: JSON.stringify({
                path: "working-notes/brief-summary.md",
                content: `# ${country} (${userContext.briefing.sim_date}) 工作备忘\n- 轮次: ${userContext.briefing.turn}\n- 重点关注通胀、外汇平价与失业率。\n`,
              }),
            },
          },
        ],
      });
      return;
    }

    sendMockReply(res, isResponses, isStream, body.model, {
      id: `mock-final-${seatId}`,
      prompt_tokens: 1100,
      cached_tokens: 768,
      content: JSON.stringify({
        submission_status: "submitted",
        items: [
          { item_id: "rate-policy", raw_order: `将 ${country} 央行月政策利率调整至 policy_rate=0.005 以稳定信贷与物价` },
          { item_id: "fx-coop", raw_order: `倡议与主要贸易伙伴建立 ${country} 外汇平准互换机制` },
        ],
        rationale: "优先执行央行基准利率工具，同时提出跨国货币协调设想供 GM 评估能力边界。",
      }),
    });
  });
  return server;
}

async function runConcurrent(items, limit, worker) {
  const workersCount = Math.max(1, Math.min(limit, items.length || 1));
  const results = new Array(items.length);
  let nextIndex = 0;
  await Promise.all(Array.from({ length: workersCount }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await worker(items[idx], idx);
    }
  }));
  return results;
}

function summarizeFiscalMetrics(world, selectedCountries) {
  const reports = world.fiscal_reports ?? [];
  const summary = {};
  for (const code of selectedCountries) {
    const latest = [...reports].reverse().find(r => r.country_id === code);
    if (latest) {
      summary[code] = {
        month: latest.month,
        currency: latest.currency,
        unemployment_rate: Number(latest.unemployment_rate.toFixed(4)),
        avg_l1_satisfaction: Number(latest.avg_l1_satisfaction.toFixed(4)),
        ...(latest.avg_l2_satisfaction !== undefined ? { avg_l2_satisfaction: Number(latest.avg_l2_satisfaction.toFixed(4)) } : {}),
        ...(latest.avg_public_satisfaction !== undefined ? { avg_public_satisfaction: Number(latest.avg_public_satisfaction.toFixed(4)) } : {}),
        ...(latest.avg_unrest !== undefined ? { avg_unrest: Number(latest.avg_unrest.toFixed(4)) } : {}),
        ...(latest.zone_satisfaction ? { zone_satisfaction: latest.zone_satisfaction } : {}),
        fiscal_balance: Number(latest.fiscal_balance.toFixed(2)),
        sovereign_debt: Number(latest.sovereign_debt_outstanding.toFixed(2)),
      };
    }
  }
  return summary;
}

function normalizeSeatOverride(raw, mockLlm = false) {
  if (!raw || typeof raw !== "object") return {};
  // Model overrides are not seat credentials, entitlements or alternate identities.
  const { base_url, api_key_env, api_format, model, stream, store, role, objective, maxToolSteps } = raw;
  const rest = Object.fromEntries(Object.entries({ model, stream, store, role, objective, maxToolSteps }).filter(([,v]) => v !== undefined));
  return {
    ...rest,
    ...(!mockLlm && base_url ? { baseUrl: base_url } : {}),
    ...(!mockLlm && api_key_env ? { apiKeyEnv: api_key_env } : {}),
    ...(api_format ? { apiFormat: api_format } : {}),
  };
}

function stripJsonFence(raw) {
  return raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu, "$1").trim();
}

function averageZonePrices(world, countryCode, commodities = ["grain", "coal", "steel"]) {
  const zones = Object.values(world.market_zones ?? {}).filter(z => z.country_id === countryCode);
  if (zones.length === 0) return {};
  const out = {};
  for (const good of commodities) {
    const vals = zones.map(z => Number(z.prices?.[good])).filter(v => Number.isFinite(v));
    if (vals.length > 0) {
      out[good] = Number((vals.reduce((sum, v) => sum + v, 0) / vals.length).toFixed(3));
    }
  }
  return out;
}

function collectNonSeatCountrySnapshots(postWorld, prevWorld, countryCodes, simDate) {
  const snapshots = [];
  const postFiscal = postWorld.fiscal_reports ?? [];
  const prevFiscal = prevWorld.fiscal_reports ?? [];

  for (const code of countryCodes) {
    const gov = postWorld.government?.countries?.[code];
    const name = gov?.nodes?.[`${code}/state`]?.name ?? code;
    const execOfficeId = gov?.nodes?.[`${code}/premier`] ? `${code}/premier` : `${code}/head`;
    const execTitle = gov?.nodes?.[execOfficeId]?.name ?? "政府";
    const activeAppt = Object.values(gov?.appointments ?? {}).find(a =>
      a.office === execOfficeId && a.person && a.kind !== "vacant" && (!a.until || a.until > simDate),
    );
    const execPerson = activeAppt?.person ? gov?.people?.[activeAppt.person]?.name : undefined;

    const latest = [...postFiscal].reverse().find(r => r.country_id === code);
    const prev = [...prevFiscal].reverse().find(r => r.country_id === code);
    const prices = averageZonePrices(postWorld, code);

    const unempPct = latest ? (latest.unemployment_rate * 100).toFixed(2) : null;
    const satPct = latest ? (latest.avg_l1_satisfaction * 100).toFixed(1) : null;
    const balance = latest ? Number(latest.fiscal_balance.toFixed(2)) : null;
    const debt = latest ? Number(latest.sovereign_debt_outstanding.toFixed(2)) : null;
    const unempDeltaPp = latest && prev
      ? Number(((latest.unemployment_rate - prev.unemployment_rate) * 100).toFixed(2))
      : null;

    const deltaNote = unempDeltaPp === null
      ? ""
      : `（失业率环比 ${unempDeltaPp >= 0 ? "+" : ""}${unempDeltaPp} 个百分点）`;
    const priceNote = Object.keys(prices).length > 0
      ? `；主要物价均值：${Object.entries(prices).map(([k, v]) => `${k}=${v}`).join("、")}`
      : "";
    const defaultSummary = latest
      ? `${name}（${execTitle}${execPerson ? `：${execPerson}` : ""}）${latest.month} 失业率 ${unempPct}%${deltaNote}，基础民生满意度 ${satPct}%，财政结余 ${balance} ${latest.currency}，公共债务 ${debt} ${latest.currency}${priceNote}。`
      : `${name}（${execTitle}${execPerson ? `：${execPerson}` : ""}）由 GM 维持既定行政、财政与边贸参数运行。`;
    const defaultStance = latest && latest.unemployment_rate > 0.14
      ? "GM 代管维持常规财政与稳定币值政策，同时持续观测高失业地区工业就业恢复。"
      : "GM 代管延续基准税率、固定汇率与对外贸易通道平稳运转。";

    snapshots.push({
      country: code,
      name,
      leader: execPerson ? `${execTitle} ${execPerson}` : execTitle,
      fiscal: latest ? {
        month: latest.month,
        currency: latest.currency,
        unemployment_rate: Number(latest.unemployment_rate.toFixed(4)),
        unemployment_delta_pp: unempDeltaPp,
        avg_l1_satisfaction: Number(latest.avg_l1_satisfaction.toFixed(4)),
        ...(latest.avg_l2_satisfaction !== undefined ? { avg_l2_satisfaction: Number(latest.avg_l2_satisfaction.toFixed(4)) } : {}),
        ...(latest.avg_public_satisfaction !== undefined ? { avg_public_satisfaction: Number(latest.avg_public_satisfaction.toFixed(4)) } : {}),
        ...(latest.avg_unrest !== undefined ? { avg_unrest: Number(latest.avg_unrest.toFixed(4)) } : {}),
        ...(latest.zone_satisfaction ? { zone_satisfaction: latest.zone_satisfaction } : {}),
        fiscal_balance: balance,
        sovereign_debt: debt,
      } : null,
      prices,
      default_summary: defaultSummary,
      default_stance: defaultStance,
    });
  }
  return snapshots;
}

async function buildGmNonSeatNodeUpdate({
  quarter,
  simDate,
  postWorld,
  prevWorld,
  countryCodes,
  gmMode,
  mockLlm,
  llmBaseUrl,
  llmApiKey,
  gmModel,
  gmApiFormat,
  streamOverride,
  timeoutMs, observe,
}) {
  const snapshots = collectNonSeatCountrySnapshots(postWorld, prevWorld, countryCodes, simDate);
  let llmUpdates = {};
  let source = "deterministic";

  if ((gmMode === "hybrid" || gmMode === "llm") && !mockLlm && snapshots.length > 0) {
    try {
      const reply = await callModel({
        observe,
        baseUrl: llmBaseUrl,
        apiKey: llmApiKey,
        signal: AbortSignal.timeout(Math.min(timeoutMs, 180_000)),
        request: {
          model: gmModel,
          messages: [
            {
              role: "system",
              content:
                "你是 WorldSimulator 1936 推演的总主持 GM。以下国家本轮未设置独立 AI 决策席位，请你基于节点实际统计指标，" +
                "为每个无席位国家撰写 1-2 句严谨客观的中文节点状态更新与代管施政摘要。严禁编造数据中不存在的战争、条约或具体数值。" +
                '只输出单个 JSON 对象：{"updates":{"<CODE>":{"summary":"...","policy_stance":"..."}}}。',
            },
            {
              role: "user",
              content: JSON.stringify({
                quarter,
                sim_date: simDate,
                countries: snapshots.map(({ country, name, leader, fiscal, prices }) => ({
                  country,
                  name,
                  leader,
                  fiscal,
                  prices,
                })),
              }),
            },
          ],
          jsonObject: true,
          apiFormat: gmApiFormat,
          stream: streamOverride,
          promptCacheKey: buildPromptCacheKey(["ws-gm-nonseat", gmModel]),
        },
      });
      const raw = reply.content;
      if (typeof raw === "string") {
        const parsed = JSON.parse(stripJsonFence(raw));
        if (parsed?.updates && typeof parsed.updates === "object") {
          llmUpdates = parsed.updates;
          source = `llm:${gmModel}`;
        }
      }
    } catch {
      // Fall back cleanly to deterministic node summary.
    }
  }

  const countries = snapshots.map(snap => {
    const custom = llmUpdates?.[snap.country];
    const summary = typeof custom?.summary === "string" && custom.summary.trim()
      ? custom.summary.trim()
      : snap.default_summary;
    const policy_stance = typeof custom?.policy_stance === "string" && custom.policy_stance.trim()
      ? custom.policy_stance.trim()
      : snap.default_stance;
    return {
      country: snap.country,
      name: snap.name,
      leader: snap.leader,
      ...(snap.fiscal ? { fiscal: snap.fiscal } : {}),
      prices: snap.prices,
      summary,
      policy_stance,
    };
  });

  const markdown = [
    `## 第 ${quarter} 回合 (${simDate}) 无决策席位国家 GM 节点更新`,
    "",
    `> 说明：${countryCodes.join("、")} 未设 AI 决策席位，以下信息由 GM 于节点提交后依据世界实绩统一更新并抄送各席。`,
    "",
    ...countries.map(c => `- **${c.name} (${c.country})**：${c.summary} *代管取向*：${c.policy_stance}`),
  ].join("\n");

  return { source, countries, markdown };
}

function createPilotContextProvider(dir) {
  const workspaceBaseDir = join(dir, "workspaces");
  const searchCacheDbPath = join(dir, "web-research-cache.sqlite");
  const oocFeedbackPath = join(dir, "ooc-feedback.jsonl");
  return {
    workspaceBaseDir,
    searchCacheDbPath,
    oocFeedbackPath,
    unmappedPath: join(dir, "unmapped-orders.jsonl"),
    agentContext: createFileAgentContextProvider({
      workspaceBaseDir,
      searchCacheDbPath,
      oocFeedbackPath,
    }),
  };
}

function openPilotRuntimeServer(runtime, host, agentContext, mounted) {
  const origins = process.env.WORLDSIM_HTTP_ORIGINS?.split(",").map(s => s.trim()).filter(Boolean) ?? [];
  return createRuntimeServer(runtime, {
    origins,
    observerToken: runtime.grantSpectator(host),
    agentContext,
    allowObserverAgentContext: !policy.enabled && !runtime.adjudicationStatus(host, "main").config,
    ...(mounted ? { substrate: mounted.substrate } : {}),
  });
}

async function existingOpening() {
  const { host } = JSON.parse(await readFile(join(directory,"credentials.json"),"utf8"));
  const dbPath = join(directory,"campaign.sqlite");
  if (!existsSync(dbPath)) throw new Error("当前目录无可恢复的战役库");
  const existing = new CampaignRuntime(dbPath);
  try { return existing.campaignOpening(host); }
  finally { existing.close(); }
}

async function runServeOnly(studio) {
  const dbPath = join(directory, "campaign.sqlite");
  const credsPath = join(directory, "credentials.json");
  if (!existsSync(dbPath) || !existsSync(credsPath)) {
    throw new Error(`--serve-only 需要已存在的推演目录（缺少 campaign.sqlite 或 credentials.json）: ${directory}`);
  }
  const map = process.env.WORLDSIM_MAP_SUBSTRATE;
  const mounted = studio?.mounted ?? (map ? readMapSubstrate(map) : installedSubstrate((await existingOpening()).world.overlay?.substrate_id));
  const { host } = JSON.parse(await readFile(credsPath, "utf8"));
  if (typeof host !== "string" || !host.trim()) {
    throw new Error(`无效的主持凭证文件: ${credsPath}`);
  }
  const { agentContext } = createPilotContextProvider(directory);
  const runtime = new CampaignRuntime(dbPath, undefined, undefined, mounted);
  let closeServer;
  try {
    const headWorld = runtime.worldView(host, "main").snapshot;
    if (mounted && headWorld.overlay?.substrate_id && mounted.substrate_id !== headWorld.overlay.substrate_id) {
      throw new Error("底图与当前推演存档不匹配");
    }
    const { server, close } = openPilotRuntimeServer(runtime, host, agentContext, mounted);
    closeServer = close;
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    console.log(JSON.stringify({
      ok: true,
      mode: "serve-only",
      directory,
      runtime: baseUrl,
      mcp: `${baseUrl}/mcp`,
      workbench_env: `WORLDSIM_RUNTIME_URL=${baseUrl}${map ? " WORLDSIM_MAP_DIR=local_maps/compiled/europe" : ""}`,
    }));
    await new Promise(resolveServe => {
      const stop = () => resolveServe();
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
  } finally {
    await closeServer?.();
    agentContext.close();
    runtime.close();
  }
}

async function main() {
  if ((values.author || values.scenario) && !process.argv.slice(2).some(arg => arg === "--dir" || arg.startsWith("--dir=")))
    throw new Error("请用 --dir .local/<新目录> 指定建局工作区");
  const studio = await studioOpening(values,directory,port,policy,rounds);
  if (studio) policy.scenario = studio.checksum;
  if (values["serve-only"]) {
    await runServeOnly(studio);
    return;
  }

  const mockLlm = values["mock-llm"];
  const config = !mockLlm || values["llm-config"] ? await loadLlmConfig(values["llm-config"]) : {};
  configureModelConcurrency(config.model_concurrency);
  const profilesPath = values.profiles ?? config.profiles_file;
  let profileOverrides = {};
  if (profilesPath) {
    try {
      profileOverrides = JSON.parse(await readFile(profilesPath, "utf8"));
    } catch {
      throw new Error(`无法读取或解析分席配置文件 ${profilesPath}。`);
    }
    if (!profileOverrides || typeof profileOverrides !== "object" || Array.isArray(profileOverrides)) {
      throw new Error(`分席配置文件 ${profilesPath} 须按席位编号组织。`);
    }
  }
  const forcedFormat = values["api-format"] ?? (mockLlm ? undefined : process.env.WORLDSIM_LLM_API_FORMAT);
  const apiFormat = forcedFormat ?? config.api_format ?? (mockLlm ? "chat_completions" : "auto");
  const gmOverride = values["gm-api-format"] ?? config.gm_api_format ?? forcedFormat;
  const streamRaw = values.stream ?? (mockLlm ? undefined : process.env.WORLDSIM_LLM_STREAM);
  const streamOverride = streamRaw === "true" || streamRaw === "1" ? true
    : streamRaw === "false" || streamRaw === "0" ? false : config.stream;
  if (!validApiFormats.has(apiFormat) || !validApiFormats.has(gmOverride ?? apiFormat)) {
    throw new Error("--api-format / --gm-api-format 须为 " + apiFormats.join("|"));
  }

  if (values["from-node"] && (values.resume || policy.offline || policy.roster || policy.personnel || monthsPerTurn !== undefined)) {
    throw new Error("独立节点在新目录接续，沿用原名册与期长，不叠加模拟夹具或 --resume");
  }
  const imported = values["from-node"] && await readWorldNode(values["from-node"]);
  if (imported?.handover?.requires_review && !policy.enabled) throw new Error("本节点须重新确认 --political-review");
  if (imported?.settings?.economy_rules_version && imported.settings.economy_rules_version !== economyVersion) {
    throw new Error("请选择与节点一致的经济版本");
  }
  const stored = values.resume ? await existingOpening() : undefined;
  const base = stored ?? studio?.opening ?? (imported ? { profiles:{} } :
    policy.regional ? regionalFixture() : policy.support ? supportFixture() : await readBaseline());
  const baseline = !imported && !studio && !policy.offline && !policy.roster && !policy.personnel && !values.resume
    ? personOpening(base) : base;
  const { date } = baseline;
  const settings = imported ? imported.settings : policy.roster ? { ...baseline.settings, regions: regionalRosterSchema.parse(JSON.parse(await readFile(policy.roster,"utf8"))) } : baseline.settings;
  policy.regions = settings.regions;
  const world = stored?.world ?? (imported ? imported.snapshot : compactWorld(policy.personnel ? personnelTrial(baseline.world, policy.verifiedDeputy, policy.pressure, policy.office) :
    policy.fixture ? createPoliticalFixture(baseline.world) : baseline.world));
  // Restoring a campaign cannot change the binding, credentials or endpoint via its role notes.
  const savedProfiles = values.resume && existsSync(join(directory,"agent-profiles.json")) ?
    Object.fromEntries(Object.entries(JSON.parse(await readFile(join(directory,"agent-profiles.json"),"utf8")))
      .map(([id,{role,objective,model}]) => [id,{role,objective,...(model && {model})}])) : undefined;
  const profiles = { ...(savedProfiles ?? baseline.profiles), ...(policy.fixture && POLITICAL_FIXTURE.profiles),
    ...(policy.personnel && personnelTrialProfiles(policy.verifiedDeputy, policy.pressure, policy.office)) };
  const openingHash = stored?.state_hash ?? await canonicalStateHash(world);
  const mockServer = mockLlm ? startMockLlmServer() : undefined;
  let llmBaseUrl;
  let llmApiKey;
  const llmModel = (mockLlm ? undefined : process.env.WORLDSIM_LLM_MODEL) ?? config.model ?? "deepseek-chat";
  const gmModel = values["gm-model"] ?? (mockLlm ? undefined : process.env.WORLDSIM_GM_MODEL) ?? config.gm_model ?? llmModel;
  const politicalModel = values["political-model"] ?? config.political_model;

  let catalog = new Map();
  if (mockServer) {
    mockServer.listen(0, "127.0.0.1");
    await once(mockServer, "listening");
    llmBaseUrl = `http://127.0.0.1:${mockServer.address().port}`;
    llmApiKey = "mock-pilot-key";
  } else {
    ({ baseUrl: llmBaseUrl, apiKey: llmApiKey } = await readLlmConnection(config));
    catalog = await discoverModelRoutes({ baseUrl: llmBaseUrl, apiKey: llmApiKey });
  }
  const route = (model, seat = {}) => modelRoute(model, { ...config, api_format: apiFormat }, catalog, {
    apiFormat: seat.apiFormat ?? forcedFormat, baseUrl: seat.baseUrl,
    stream: seat.stream ?? (streamRaw === undefined ? undefined : streamOverride),
  });
  const { apiFormat: gmApiFormat, stream: gmStream } = route(gmModel, { apiFormat: gmOverride });

  const map = process.env.WORLDSIM_MAP_SUBSTRATE;
  const mounted = studio?.mounted ?? (map ? readMapSubstrate(map) : (imported || stored) && installedSubstrate(world.overlay?.substrate_id));
  if (mounted && mounted.substrate_id !== world.overlay?.substrate_id) throw new Error("底图与当前剧本不匹配");

  await mkdir(dirname(directory), { recursive: true });
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const runId = values["run-id"] ?? randomUUID();
  if (!hostRunIdPattern.test(runId)) throw new Error("--run-id 格式无效");
  const hostRun = { run_id: runId };
  const metricFile = join(directory, "seat-request-metrics.jsonl");
  let metricTurn = 0;
  let metricsUnavailable = false;
  const recordMetric = metric => {
    if (metricsUnavailable) return;
    try {
      appendFileSync(metricFile, JSON.stringify({ run_id: runId, input_profile: inputProfile, ...metric,
        ...((policy.regions || policy.personnel || policy.scenario) && { turn: metricTurn, ...(metric.kind === "model" && { request_id: randomUUID() }) }) }) + "\n", { mode: 0o600 });
    } catch {
      metricsUnavailable = true;
      process.stderr.write("[pilot] 席位请求计量无法写入，本次推演继续。\n");
    }
  };
  const observeGm = phase => policy.regions || policy.personnel || policy.scenario ? observation =>
    recordMetric({ role: "gm", seat: "GM", phase, kind: "model", ...observation }) : undefined;
  await publishHostRun(directory, hostRun, { status: "running" });
  process.stderr.write(`[pilot] run_id=${runId}\n`);

  let webResearch;
  if (values["enable-search"]) {
    webResearch = new WebResearchTool({
      provider: new DeepSeekSearchProvider(),
      cacheDbPath: join(directory, "web-research-cache.sqlite"),
      maxCallsPerRound: 5,
    });
  }

  const {
    workspaceBaseDir,
    oocFeedbackPath,
    unmappedPath,
    agentContext,
  } = createPilotContextProvider(directory);

  const runtime = new CampaignRuntime(join(directory, "campaign.sqlite"), undefined, undefined, mounted, { separateSessions: true });
  const resuming = Boolean(values.resume);
  const host = resuming
    ? JSON.parse(await readFile(join(directory, "credentials.json"), "utf8")).host
    : imported ? runtime.importNode(imported) : runtime.initialize({ ...settings, ...(policy.office && {identity_policy:"person"}), economy_rules_version: economyVersion, months_per_turn: studio?.opening.settings.months_per_turn ?? monthsPerTurn ?? (policy.regional ? 1 : policy.support ? 2 : 3) }, world, date);
  const existingTokens = resuming
    ? JSON.parse(await readFile(join(directory, "seat-tokens.json"), "utf8"))
    : undefined;
  const { server, close } = openPilotRuntimeServer(runtime, host, agentContext, mounted);

  const identities = runtime.querySeatIdentities(host,"main");
  const official = new Map(identities.seats.map(item => [item.seat_id,item]));
  const strict = identities.policy === "person";
  const atlasSeats = runtime.atlasView(host, "main").seats.filter(s => !strict || official.get(s.seat_id)?.mode === "ai_agent");
  if (strict && identities.unrepresented.length) {
    process.stderr.write("[pilot] 缺具名代表，未开放独立决策席 "+identities.unrepresented.join(", ")+"\n");
  }
  const prefix = policy.regional ? "central:" : policy.support ? "support:" : "government:";
  const allExecutiveSeats = atlasSeats.filter(s => strict ? official.get(s.seat_id)?.representation?.kind !== "political" : s.seat_id.startsWith(prefix));
  const seatCountry = s => official.get(s.seat_id)?.country ?? s.seat_id.slice(prefix.length).split("/")[0];
  const aiCountrySet = new Set(allExecutiveSeats.map(seatCountry));
  const gmManagedCountries = Object.keys(world.government?.countries ?? {})
    .filter(code => !aiCountrySet.has(code))
    .sort();
  const countries = successionTrial ? "SU" : values.countries;
  const countryFilter = countries
    ? new Set(countries.split(",").map(s => s.trim().toUpperCase()).filter(Boolean))
    : undefined;

  const selectedSeats = allExecutiveSeats.filter(s => {
    const code = seatCountry(s);
    return !countryFilter || (code && countryFilter.has(code));
  });
  if (selectedSeats.length === 0) throw new Error("未匹配到任何可执行国家席位");

  const seatTokens = existingTokens ? { ...existingTokens } : {};
  const seatOperators = {};
  const agentSeats = [];
  for (const seat of selectedSeats) {
    const code = seatCountry(seat);
    const person = official.get(seat.seat_id);
    const office = person?.office ?? seat.seat_id.slice(prefix.length + code.length + 1);
    const operatorId = `pilot-agent/${seat.seat_id.replace(/\s+/gu, "_")}`;
    const token = resuming
      ? existingTokens?.[seat.seat_id]
      : runtime.bindSeat(host, "main", seat.seat_id, operatorId, "ai_agent").active_session_token;
    if (!token) throw new Error(`恢复模式缺少席位凭证: ${seat.seat_id}`);
    seatTokens[seat.seat_id] = token;
    seatOperators[seat.seat_id] = operatorId;
    const baseProf = profiles[seat.seat_id] ?? { role: person ? person.title+" · "+person.name : `${code} 行政首脑`,
      objective: "在本人有效委托和职权范围内处理公务" };
    const over = normalizeSeatOverride(profileOverrides[seat.seat_id], mockLlm);
    agentSeats.push({
      id: seat.seat_id,
      token,
      country: code,
      office,
      ...baseProf,
      ...over,
    });
  }

  const politicalAgentSeats = [];
  if (includePoliticalSeats !== "none") {
    const candidates = atlasSeats.filter(s => s.seat_id.startsWith("actor:"));
    const byCountry = new Map();
    for (const seat of candidates) {
      const code = official.get(seat.seat_id)?.country ?? seat.seat_id.slice("actor:".length).split("/")[0];
      if (countryFilter && (!code || !countryFilter.has(code))) continue;
      const list = byCountry.get(code) ?? [];
      list.push(seat);
      byCountry.set(code, list);
    }
    const cap = includePoliticalSeats === "all" ? Number.POSITIVE_INFINITY : Math.max(0, maxPoliticalPerCountry);
    for (const [code, list] of [...byCountry.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const sorted = [...list].sort((a, b) =>
        Number(b.political_kind === "party") - Number(a.political_kind === "party") || a.seat_id.localeCompare(b.seat_id),
      );
      for (const seat of sorted.slice(0, cap)) {
        if (successionTrial && !Object.hasOwn(POLITICAL_FIXTURE.profiles, seat.seat_id)) continue;
        const actorKey = seat.seat_id.slice("actor:".length);
        const token = resuming
          ? existingTokens?.[seat.seat_id]
          : runtime.bindSeat(host, "main", seat.seat_id, `pilot-agent/${seat.seat_id.replace(/\s+/gu, "_")}`, "ai_agent").active_session_token;
        if (!token) continue;
        seatTokens[seat.seat_id] = token;
        const person = official.get(seat.seat_id);
        const baseProf = profiles[seat.seat_id] ?? { role: person ? person.name+" · "+person.title : `${code} · ${actorKey}`,
          objective: "依本人判断，在当前受托范围内参与协商与动议" };
        const over = normalizeSeatOverride(profileOverrides[seat.seat_id], mockLlm);
        politicalAgentSeats.push({
          id: seat.seat_id,
          token,
          country: code,
          ...(politicalModel ? { model: politicalModel } : {}),
          maxToolSteps: activityMaxToolSteps,
          ...baseProf,
          ...over,
        });
      }
    }
  }

  // All representatives have an address for incoming mail. Only the GM's selection is dispatched.
  const regionalSeats = (policy.regions ?? []).flatMap(region => region.slots.map(slot => {
    const id = slot.seat_id;
    const operator = `pilot-agent/${id.replace(/\s+/gu, "_")}`;
    const token = resuming ? existingTokens?.[id] : runtime.bindSeat(host, "main", id, operator, "ai_agent").active_session_token;
    if (!token) throw new Error("恢复模式缺少地方席位凭证 " + id);
    seatTokens[id] = token;
    seatOperators[id] = operator;
    return { id, token, country: region.country, role: slot.role, objective: slot.trigger,
      ...normalizeSeatOverride(profileOverrides[id], mockLlm) };
  }));
  const regionalIds = new Set(regionalSeats.map(s => s.id));
  const capacitySeats = [...agentSeats, ...regionalSeats];
  for (const seat of [...capacitySeats, ...politicalAgentSeats]) {
    Object.assign(seat, route(seat.model ?? llmModel, seat));
    resolveSeatCredentials(seat, { model: llmModel, baseUrl: llmBaseUrl, apiKey: llmApiKey });
  }
  if (policy.regions) for (const seat of [...capacitySeats, ...politicalAgentSeats]) seat.regional = true;
  const allActivitySeats = [
    ...capacitySeats.map(s => ({ ...s, maxToolSteps: activityMaxToolSteps })),
    ...politicalAgentSeats,
  ];

  await checkPilotConfig(directory, resuming, policy, allActivitySeats, economyVersion);
  if (!resuming) {
    await writeFile(join(directory, "credentials.json"), JSON.stringify({ host }) + "\n", { mode: 0o600 });
    await writeFile(join(directory, "seat-tokens.json"), JSON.stringify(seatTokens, null, 2) + "\n", { mode: 0o600 });
    await writeFile(join(directory, "agent-profiles.json"), JSON.stringify(profiles, null, 2) + "\n");
  }

  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  if (values.serve || policy.live) {
    process.stderr.write(`[pilot] runtime & agent-context viewer listening on ${baseUrl} (mcp: ${baseUrl}/mcp)\n`);
  }
  const gm = new RuntimeMcpClient(runtimeMcpUrl(baseUrl), host, "pilot-gm");
  runtime.startHostRun(host, "main", runId);
  await gm.connect();
  hostRun.mcp = `${baseUrl}/mcp`;
  const initialHostEvents = await runtime.waitForHostEvents(host, "main", { run_id: runId, timeout_ms: 0 });
  if (initialHostEvents.cursor) hostRun.cursor = { ...initialHostEvents.cursor, question_after: 0, events: [] };
  await publishHostRun(directory, hostRun, { status: "running" });

  async function publishTerminalState(status) {
    const page = await runtime.waitForHostEvents(host, "main", { run_id: runId, timeout_ms: 0 });
    const cursor = page.cursor && { ...page.cursor, question_after: 0, events: [] };
    await publishHostRun(directory, hostRun, {
      status, ...runtime.hostInboxState(host, "main"), cursor, phases: page.phases, milestones: page.milestones,
    });
  }

  const oocStore = new OocFeedbackStore(oocFeedbackPath);
  const unmappedStore = new UnmappedOrdersStore(unmappedPath);
  const quarterReports = [];
  const selectedCountries = [...new Set(agentSeats.map(s => s.country))].sort();
  try {
    const desk = createPilotHost({ runtime, host, gm, policy, seats: allActivitySeats, directory, timeoutMs, recordAttempts });
    await desk.configure();

    async function refreshBindings() {
      if (!policy.enabled) return;
      const { roster } = await desk.status();
      for (const seat of allActivitySeats) {
        const binding = roster.find(row => row.seat_id === seat.id);
        const operator = `pilot-agent/${seat.id.replace(/\s+/gu, "_")}`;
        if (!binding || binding.operator_id !== operator || binding.operator_type !== "ai_agent") {
          throw new Error("席位已被撤回或更换操作者，暂停旧调度 " + seat.id);
        }
        try {
          if (runtime.seatContext(seat.token).seat_id !== seat.id) throw new Error("席位凭证不符");
        } catch (error) {
          if (binding.active !== false || !seat.id.startsWith("government:")) throw error;
          const next = runtime.bindSeat(host, "main", seat.id, operator, "ai_agent");
          seat.token = seatTokens[seat.id] = next.active_session_token;
          const executive = agentSeats.find(row => row.id === seat.id);
          executive.token = seat.token;
          await replaceFile(join(directory, "seat-tokens.json"), JSON.stringify(seatTokens, null, 2) + "\n");
        }
      }
      await desk.drafts(d => ["government", "authority", "correction", "handover", "invitation"].includes(d.kind));
    }

    const finishSettlement = settlementFinisher({
      directory, runtime, host, gm, seats: capacitySeats, drafts: desk.drafts, interrupt: policy.interrupt,
      fiscal: snapshot => summarizeFiscalMetrics(snapshot, selectedCountries), unmappedStore, modelMetrics: takeModelMetrics,
      usage: policy.regions && (async ({ regional, submissions }, turn) => {
        const { rows, missing } = await readUsage(metricFile, turn);
        return regionalUsage({ turn, regions: policy.regions, plan: regional, submissions, rows,
          missing: metricsUnavailable || missing, mock: mockLlm, external: policy.live });
      }),
      gmUpdate: (quarter, simDate, postWorld, prevWorld) => gmManagedCountries.length ? buildGmNonSeatNodeUpdate({
        quarter, simDate, postWorld, prevWorld, countryCodes: gmManagedCountries, observe: observeGm("summary"),
        gmMode, mockLlm, llmBaseUrl, llmApiKey, gmModel, gmApiFormat, streamOverride: gmStream, timeoutMs,
      }) : undefined,
      async collectFeedback(eligible, committed, headNode, roundId) {
        if (!values["ooc-feedback"]) return [];
        await runConcurrent(eligible, concurrency, async s => {
          const seatCtx = runtime.seatContext(s.token);
          const collect = async context => {
            try {
              const connection = resolveSeatCredentials(s, { model: llmModel, baseUrl: llmBaseUrl, apiKey: llmApiKey });
              await collectOocFeedback({
                observe: policy.regions ? obs => recordMetric({ kind: "model", seat: s.id, phase: "feedback", ...obs }) : undefined,
                baseUrl: connection.baseUrl, apiKey: connection.apiKey, model: connection.model,
                apiFormat: connection.apiFormat, stream: connection.stream,
                ...(s.store !== undefined ? { llmStore: s.store } : {}),
                timeoutMs: Math.min(timeoutMs, 180_000),
                store: oocStore,
                context,
              });
            } catch {
              oocStore.recordFailure(context);
            }
          };
          try {
            const { settlements, ...receipt } = runtime.readReceipt(s.token, committed.node_hash);
            const context = {
              campaign_id: seatCtx.campaign_id,
              participant_id: seatCtx.participant_id,
              seat_id: s.id,
              country: s.country,
              role: s.role,
              round_id: roundId,
            };
            oocStore.defer({
              ...context, sim_date: committed.sim_date, order_sim_date: headNode.sim_date, stage: "post_turn", receipt_summary: receipt,
            });
          } catch {
            oocStore.recordFailure({ seat_id: s.id, round_id: roundId, stage: "post_turn" });
          }
          for (const job of oocStore.pending()) {
            if (job.seat_id === s.id && job.campaign_id === seatCtx.campaign_id && job.participant_id === seatCtx.participant_id) {
              await collect(job);
            }
          }
        });
        return oocStore.readAll({ roundId }).map(({ seat_id, stage, feedback_id }) => ({ seat_id, stage, feedback_id }));
      },
    });

    const startingTick = resuming ? Math.min(...runtime.timeline(host).map(node => node.tick)) : world.tick;
    let completedTurns = startingTick;
    if (resuming) {
      await refreshBindings();
      // Replay follows ancestors of the current head, excluding withdrawn paths. Several
      // government nodes may share a tick with a single economic settlement.
      const replay = await gm.call("verify_replay", { branch: "main" }, undefined, engineTimeoutMs);
      const activity = await gm.call("gm_list_activity_rounds", { branch: "main" });
      for (const entry of replay.slice(1)) {
        if (!runtime.chronicle(host, entry.node_hash).archive?.bundle) continue;
        const node = runtime.readArchivedNode(host, "main", entry.node_hash);
        metricTurn = completedTurns = node.snapshot.tick;
        const report = activityReport(activity.find(r => r.turn === completedTurns && r.state === "closed"));
        quarterReports.push(await finishSettlement(node, report, { recover: true }));
      }
      process.stderr.write(`[pilot] resumed existing campaign with ${completedTurns} committed round(s)\n`);
    }

    async function recordAttempts(phase, roundId, attempt, outcomes) {
      if (!outcomes.length) return;
      const rows = outcomes.map(result => JSON.stringify({
        phase, round_id: roundId, seat_id: result.seat, attempt, status: result.status,
        ...(result.decision_status ? { decision_status: result.decision_status } : {}),
        ...(result.skill_uses?.length ? { skill_uses: result.skill_uses } : {}),
        ...(result.failure ? { failure: result.failure } : {}),
      }));
      await appendFile(join(directory, "seat-attempts.jsonl"), rows.join("\n") + "\n", { mode: 0o600 });
      if (phase === "decision") for (const result of outcomes) {
        if (result.failure) runtime.recordSeatAttemptFailure(host, roundId, result.seat, result.failure);
      }
    }

    async function checkPendingDecisions(roundId) {
      const { round } = await gm.call("round_status", { branch: "main" });
      if (!round || round.round_id !== roundId) throw Object.assign(new Error("无法核对本轮正式收单状态"), {
        code: "ERR_STALE_ROUND",
      });
      const pending = round.states.filter(s => s.status === "pending");
      if (!round.frozen && !values["allow-offline-defaults"] && pending.length >= (world.chronology ? 1 : Math.min(2, round.states.length)) && pending.length) {
        await publishTerminalState("pilot_paused");
        throw new Error(`正式收单暂停冻结：${pending.length}/${round.states.length} 席未交单。可在截止前续跑未交单席，或由主持确认按缺省结算。`);
      }
      return round.states.length - pending.length;
    }

    function trialNotes() {
      const head = runtime.worldView(host,"main");
      return personnelNotes(head.snapshot,head.sim_date,runtime.worksPayments(host,"main"));
    }
    const mailRoster = allActivitySeats;
    const originalGoals=new Map(mailRoster.map(s=>[s.id,s.objective]));
    async function runTurn(q) {
      const current=runtime.worldView(host,"main").snapshot.chronology;
      if(current){
        for(const seat of new Set([...mailRoster,...capacitySeats])){
          const relations=current.relations.filter(r=>[r.a,r.b].includes(seat.country)&&(!r.visible||r.visible[seat.country]<=current.at));
          seat.objective=originalGoals.get(seat.id)??"";
          if(relations.length)seat.objective+=" 本席相关关系（剧本设定）"+JSON.stringify(relations.map(({a,b,type,directional})=>({a,b,type,directional})))+
            "。请独立决定财政措施，并在理由中表明是否愿意停火、是否提出或接受赔偿与领土安排。可明确拒绝，未签署的表态不会自动生效。";
        }
      }
      const allocation = await desk.schedule();
      const participating = seat => !regionalIds.has(seat.id) || allocation?.active.includes(seat.id);
      const agentSeats = capacitySeats.filter(participating);
      const allActivitySeats = mailRoster.filter(participating);
      await refreshBindings();
      let activitySummary;
      if (values["activity-round"]) {
        const existingActRounds = resuming || policy.enabled ? await gm.call("gm_list_activity_rounds", { branch: "main" }) : [];
        const sameTurn = r => r.turn === q && (!allocation || r.base_node_hash === allocation.request.base_node_hash);
        // 按最新轮次继续。主持可能在空轮关闭后、正式交单前重开活动。
        const latestActivity=existingActRounds.find(r=>sameTurn(r) && r.state!=="void");
        const existingClosed = latestActivity?.state==="closed" ? latestActivity : undefined;
        if (existingClosed) {
          activitySummary = activityReport(existingClosed);
          process.stderr.write(
            `[pilot] R${q}/${startingTick + rounds}: resuming past already-closed activity round (${activitySummary.active_seats}/${activitySummary.participants})\n`,
          );
        } else {
          process.stderr.write(`[pilot] R${q}/${startingTick + rounds}: activity round starting (${allActivitySeats.length} seats)\n`);
          const actRound = existingActRounds.find(r => sameTurn(r) && r.state === "open") ?? await gm.call("gm_open_activity_round", {
            branch: "main",
            seat_ids: allActivitySeats.map(s => s.id),
            deadline: new Date(Date.now() + Math.max(timeoutMs * 4, 2_400_000)).toISOString(),
            auto_deliver: !policy.live,
            ...(policy.personnel && { notes: trialNotes() }),
          });
          if (policy.live) await desk.drafts(d => d.round_id === actRound.activity_round_id && d.kind === "activity");
          if (Date.now() < Date.parse(actRound.deadline)) {
            const activityMail = new SeatMailCoordinator({
              host: gm, runtime: baseUrl, branch: "main", baseUrl: llmBaseUrl, apiKey: llmApiKey, model: llmModel, apiFormat,
              stream: streamOverride, timeoutMs, phase: "activity", phaseId: actRound.activity_round_id, deadline: actRound.deadline,
              finishAfterMs: mailTailMs, consultation: policy.live, inputProfile, recordMetric,
              feedbackFile: values["ooc-feedback"] ? oocFeedbackPath : undefined,
            }, mailRoster);
            await activityMail.run(async () => {
              const activityOptions = {
                politicalAdjudication: policy.enabled, seatSkill:desk.seatSkill,
                runtime: baseUrl,
                branch: "main",
                baseUrl: llmBaseUrl,
                apiKey: llmApiKey,
                model: llmModel,
                apiFormat,
                ...(streamOverride !== undefined ? { stream: streamOverride } : {}),
                timeoutMs,
                concurrency,
                memoryPath: join(directory, "agent-memory.sqlite"),
                workspaceBaseDir,
                enableTools: true,
                maxToolSteps: activityMaxToolSteps,
                mail: activityMail, inputProfile, recordMetric,
                ...(webResearch ? { webResearch } : {}),
              };
              const participants = allActivitySeats.filter(s => !actRound.submitted_seats.includes(s.id));
              const activityResults = await runActivityRound(activityOptions, participants);
              await recordAttempts("activity", actRound.activity_round_id, 1, activityResults);
              if (policy.live && Date.now() < Date.parse(actRound.deadline)) {
                const missing = participants.filter(seat => activityResults.some(r => r.seat === seat.id && r.status === "failed" &&
                  r.failure.stage === "model" && ["timeout","transport_disconnect","provider_rate_limit"].includes(r.failure.category)));
                if (missing.length) {
                  const retry = await runActivityRound(activityOptions, missing);
                  await recordAttempts("activity", actRound.activity_round_id, 2, retry);
                }
              }
              // 技术失败不能记为主动观望。保留窗口与已交原单，重连只派发缺席者。
              if(policy.live && !values["allow-offline-defaults"]) {
                const current=(await gm.call("gm_list_activity_rounds",{branch:"main"}))
                  .find(r=>r.activity_round_id===actRound.activity_round_id);
                const missing=current?.seats.filter(id=>!current.submitted_seats.includes(id));
                if(missing?.length && missing.length>=Math.min(2,current.seats.length)) {
                  throw Object.assign(new Error(`活动收单暂停：${missing.length}/${current.seats.length} 席无有效原单。截止前可续跑未交单席，或主持确认采用缺省。`),{code:"PILOT_PAUSED"});
                }
              }
            });
          }
          const closed = await gm.call("gm_close_activity_round", {
            branch: "main",
            activity_round_id: actRound.activity_round_id,
            relay_to_inboxes: true,
          });
          if (closed.gm_initiatives.length > 0) {
            await appendFile(
              join(directory, "activity-initiatives.jsonl"),
              JSON.stringify({
                quarter: q,
                activity_round_id: actRound.activity_round_id,
                sim_date: closed.round.sim_date,
                initiatives: closed.gm_initiatives,
              }) + "\n",
              { encoding: "utf8", mode: 0o600 },
            );
          }
          activitySummary = {
            activity_round_id: actRound.activity_round_id,
            participants: closed.round.seats.length,
            active_seats: closed.round.stats?.active_seats ?? 0,
            quiet_seats: closed.round.stats?.quiet_seats ?? 0,
            failed_seats: closed.round.seats.length - closed.round.submitted_seats.length,
            public_statements: closed.public_statements.length,
            direct_messages: closed.direct_messages.length,
            gm_initiatives: closed.gm_initiatives.length,
            relayed_messages: closed.relayed_messages,
          };
          process.stderr.write(
            `[pilot] R${q}/${startingTick + rounds}: activity round done (active=${activitySummary.active_seats}, quiet=${activitySummary.quiet_seats}, failed=${activitySummary.failed_seats}, relayed=${activitySummary.relayed_messages})\n`,
          );
        }
      }

      if (policy.enabled) {
        await desk.politics(q, {
          runtime: baseUrl, branch: "main", baseUrl: llmBaseUrl, apiKey: llmApiKey,
          model: llmModel, apiFormat, stream: streamOverride, timeoutMs, concurrency,
          memoryPath: join(directory, "agent-memory.sqlite"), workspaceBaseDir, inputProfile, recordMetric,
          maxToolSteps, finishAfterMs: mailTailMs, feedbackFile: values["ooc-feedback"] ? oocFeedbackPath : undefined,
        });
        if (allocation && (await desk.status()).node_hash !== allocation.request.base_node_hash) return false;
        await refreshBindings();
        await desk.drafts(d => d.round_id === null && d.kind === "narrative" && d.payload.case_notice);
      }

      const existingStatus = await gm.call("round_status", { branch: "main" });
      let planRoundId;
      let roundDeadline;
      let roundFrozen = false;
      let dispatchSeats = agentSeats;
      if (existingStatus.round && existingStatus.round.turn === q) {
        planRoundId = existingStatus.round.round_id;
        roundDeadline = Date.parse(existingStatus.round.deadline);
        roundFrozen = Boolean(existingStatus.round.frozen);
        const pendingIds = new Set(existingStatus.round.states.filter(s => s.status === "pending").map(s => s.seat_id));
        dispatchSeats = agentSeats.filter(s => pendingIds.has(s.id));
        process.stderr.write(
          `[pilot] R${q}/${startingTick + rounds}: resuming existing decision round (frozen=${roundFrozen}, pending=${dispatchSeats.length}/${agentSeats.length})\n`,
        );
      } else {
        const existingPlan = await gm.call("gm_get_preparation", { branch: "main" });
        const plan = existingPlan && ["preparing", "locked"].includes(existingPlan.state)
          ? existingPlan : await gm.call("gm_prepare_round", {
          branch: "main",
          seat_ids: agentSeats.map(s => s.id),
        });
        planRoundId = plan.round_id;
        await gm.call("gm_lock_round_base", { round_id: planRoundId });
        const invited = new Set(agentSeats.map(s => s.id));
        await desk.drafts(d => d.round_id === null && invited.has(d.seat_id) && (!policy.enabled ||
          ["invitation", "handover", "government", "correction", "authority"].includes(d.kind)));
        await desk.drafts(d => d.round_id === planRoundId && invited.has(d.seat_id));
        const deadlineIso = new Date(Date.now() + Math.max(timeoutMs * 4, 2_400_000)).toISOString();
        roundDeadline = Date.parse(deadlineIso);
        await gm.call("gm_open_intake", {
          round_id: planRoundId,
          deadline: deadlineIso,
        });
      }

      const plan = { round_id: planRoundId };
      let decisionResults = [];
      const diplomacyCounterparties = agentSeats.map(s => ({ seat_id: s.id, country: s.country, role: s.role }));
      if (!roundFrozen && Date.now() < roundDeadline) {
        const mail = new SeatMailCoordinator({
          host: gm, runtime: baseUrl, branch: "main", baseUrl: llmBaseUrl, apiKey: llmApiKey, model: llmModel, apiFormat,
          stream: streamOverride, timeoutMs, phase: "decision", phaseId: planRoundId, deadline: new Date(roundDeadline).toISOString(),
          finishAfterMs: mailTailMs, consultation: policy.live, inputProfile, recordMetric,
          feedbackFile: values["ooc-feedback"] ? oocFeedbackPath : undefined,
        }, mailRoster);
        decisionResults = await mail.run(async () => {
          if (!dispatchSeats.length) return [];
          const decisionOptions = {
            politicalAdjudication: policy.enabled, seatSkill:desk.seatSkill,
            runtime: baseUrl,
            branch: "main",
            baseUrl: llmBaseUrl,
            apiKey: llmApiKey,
            model: llmModel,
            apiFormat,
            ...(streamOverride !== undefined ? { stream: streamOverride } : {}),
            timeoutMs,
            concurrency,
            memoryPath: join(directory, "agent-memory.sqlite"),
            workspaceBaseDir,
            enableTools: true,
            maxToolSteps,
            mail, inputProfile, recordMetric,
            gmManagedCountries,
            diplomacyCounterparties,
            ...(webResearch ? { webResearch } : {}),
            ...(values["ooc-feedback"] ? { oocFeedback: { enabled: true, filePath: oocFeedbackPath, deferUntilSettlement: true } } : {}),
          };
          let results = await runDecisionAgents(decisionOptions, dispatchSeats);
          await recordAttempts("decision", planRoundId, 1, results);

          const failedResults = results.filter(r => r.status === "failed" &&
            ["transport_disconnect", "provider_rate_limit", "timeout"].includes(r.failure.category));
          if (failedResults.length > 0 && Date.now() < roundDeadline) {
            const failedSeats = dispatchSeats.filter(s => failedResults.some(f => f.seat === s.id));
            process.stderr.write(
              `[pilot] R${q}/${startingTick + rounds}: retrying ${failedSeats.length} transient decision failure(s): ${failedResults.map(f => `${f.seat}(${f.failure.category})`).join(", ")}\n`,
            );
            const retried = await runDecisionAgents(decisionOptions, failedSeats);
            await recordAttempts("decision", planRoundId, 2, retried);
            const retryBySeat = new Map(retried.map(r => [r.seat, r]));
            results = results.map(r => retryBySeat.get(r.seat) ?? r);
          }
          await checkPendingDecisions(planRoundId);
          return results;
        });
      }
      const submittedCount = await checkPendingDecisions(planRoundId);
      const failedAfterRetryCount = decisionResults.filter(r => r.status === "failed").length;
      process.stderr.write(
        `[pilot] R${q}/${startingTick + rounds}: decision round done (submitted=${submittedCount}/${agentSeats.length}, failed=${failedAfterRetryCount})\n`,
      );

      if(!roundFrozen)policy.interrupt("before-freeze");
      if (!roundFrozen) await gm.call("freeze_round", { branch: "main", close_deferred: true, close_absent: true });
      const frozenInput = await gm.call("get_frozen_submissions", { branch: "main" });
      const headNode = await gm.call("query_world_slice", { branch: "main" });

      const docket = policy.enabled && await desk.status();
      const prior = docket && !docket.review?.stale && docket.review;
      const skills = ["gm-turn-adjudication", "gm-economy-audit"];
      const hasSupport = frozenInput.submissions.some(({ decision }) => decision.items.some(item =>
        ["RecordSupport","ReserveCommitment","PayCommitment","ReleaseCommitment","RecordOutreach"].includes(item.structured?.op_type)));
      if (docket && (hasSupport || docket.cases.some(c => !c.stale && (["open", "refer", "defer"].includes(c.action) ||
          c.sources.some(s => s.turn === q && (s.phase === "activity" || ["case", "report"].includes(s.intent?.kind ?? s.suggestion?.kind))))))) {
        skills.push("gm-politics-diplomacy");
      }
      const checklist = policy.enabled && !prior && await desk.prepare("initial", skills);
      if (policy.enabled && !prior && !checklist) return false;
      let { bundle } = prior || await adjudicateFrozenRound({
        politicalAdjudication: policy.enabled,
        world: headNode.snapshot,
        input: frozenInput,
        seatOperators,
        mode: gmMode,
        bundleId: `pilot-q${q}`,
        rulesVersion: economyVersion,
        concurrency,
        simDate: headNode.sim_date,
        llm: (gmMode === "hybrid" || gmMode === "llm")
          ? {
            baseUrl: llmBaseUrl,
            apiKey: llmApiKey,
            model: gmModel,
            apiFormat: gmApiFormat,
            observe: observeGm("translation"), stream: gmStream,
            timeoutMs,
          }
          : undefined,
        unmappedStore,
      });

      if (checklist) bundle = desk.attach(bundle, checklist);
      let preview = prior ? { kind: "valid", ...prior } : await gm.call("simulate_turn", { bundle }, undefined, engineTimeoutMs);
      while (preview.kind === "validation" && preview.command_id) {
        const badCmdId = preview.command_id;
        const badCmd = bundle.commands.find(c => c.cmd_id === badCmdId);
        // 独立事件可能是其他裁定的证据，不能只删去事件继续批准关联付款。
        if (!badCmd || badCmd.source_type === "scenario_event") break;
        const omitted = new Set([badCmdId]);
        let expanded;
        do {
          expanded = false;
          for (const command of bundle.commands) {
            if (!omitted.has(command.cmd_id) && command.requires_commands?.some(id => omitted.has(id))) {
              omitted.add(command.cmd_id);
              expanded = true;
            }
          }
        } while (expanded);
        const commands = bundle.commands.filter(c => !omitted.has(c.cmd_id));
        const rulings = bundle.rulings.map(r => {
          if (!r.command_ids.some(id => omitted.has(id))) return r;
          const remaining = r.command_ids.filter(id => !omitted.has(id));
          const omittedIds = r.command_ids.filter(id => omitted.has(id));
          const reason = `剔除命令 ${omittedIds.join("、")}。校验未通过 ${badCmdId} (${preview.code}) ${preview.message}`;
          if (remaining.length) return { ...r, command_ids: remaining, authority_basis: r.authority_basis + "。" + reason };
          const { quantity_cap, requested_qty, quantity_unit, ...deferred } = r;
          return { ...deferred, outcome: "deferred", authority_basis: reason, command_ids: [] };
        });
        unmappedStore.append({
          round_id: plan.round_id,
          turn: frozenInput.anchor.turn,
          sim_date: headNode.sim_date,
          seat_id: badCmd.authority_claim.seat_id ?? "unknown",
          item_id: badCmd.source_ruling_id,
          raw_order: JSON.stringify(badCmd.payload),
          reason: `引擎命令校验拒收: ${preview.code} (${preview.message})`,
          created_at: new Date().toISOString(),
        });
        process.stderr.write(`[pilot] R${q} 校验退回 ${omitted.size} 条关联命令\n`);
        bundle = { ...bundle, commands, rulings };
        preview = await gm.call("simulate_turn", { bundle }, undefined, engineTimeoutMs);
      }
      if (preview.kind !== "valid") {
        throw new Error(`第 ${q} 回合试跑失败 (${preview.kind}): ${preview.message}`);
      }

      const digest = policy.enabled ? await desk.sign(skills) : preview.bundle_digest;
      if (!digest) return false;
      const committed = await gm.call("commit_turn", { branch: "main", bundle_digest: digest });
      policy.interrupt("after-commit");
      const replay = await gm.call("verify_replay", { branch: "main" }, undefined, engineTimeoutMs);
      if (replay.at(-1)?.state_hash !== committed.state_hash) {
        throw new Error(`第 ${q} 回合重放哈希不一致`);
      }

      const report = await finishSettlement(committed, activitySummary);
      quarterReports.push(report);
      process.stderr.write(
        `[pilot] R${q}/${startingTick + rounds}: committed ${committed.sim_date} (commands=${report.translated_commands}, unmapped=${report.unmapped_orders}, gm_updates=${gmManagedCountries.length}, replay=ok)\n`,
      );
      return true;
    }

    for (let q = completedTurns + 1; q <= startingTick + rounds;) {
      metricTurn = q;
      const before = runtime.roundStatus(host, "main");
      if (before.tick >= q) {
        // The host may have published through the workbench while the runner waited.
        const chain = await gm.call("verify_replay", { branch: "main" }, undefined, engineTimeoutMs);
        const row = chain.find(n => runtime.chronicle(host, n.node_hash).archive?.bundle?.turn === q);
        if (!row) throw new Error("当前分支缺少经济结算归档");
        const node = runtime.readArchivedNode(host, "main", row.node_hash);
        const activity = await gm.call("gm_list_activity_rounds", { branch: "main" });
        quarterReports.push(await finishSettlement(node, activityReport(activity.find(a => a.turn === q)), { recover: true }));
        q++;
        continue;
      }
      try {
        if (await runTurn(q)) q++;
      } catch (error) {
        if (!policy.live || !["ERR_STALE_ROUND", "ERR_STALE_DRAFT", "ERR_WORKFLOW", "ERR_AUTHENTICATION"].includes(error.code) ||
            runtime.roundStatus(host, "main").node_hash === before.node_hash) throw error;
        process.stderr.write(`[pilot] R${q} 主持已发布新节点，重新核对任期、投递和收单基点。\n`);
      }
    }

    if (values["export-node"]) process.stderr.write("[pilot] 已导出 " + await writeWorldNode(directory, runtime, host) + "\n");
    if (policy.support) certifySupportPoll(runtime, host);
    const usage = quarterReports.map(report => report.regional_usage).filter(Boolean);
    if (policy.regions) await replaceFile(join(directory, "regional-usage.json"), JSON.stringify(usage, null, 2) + "\n");
    const questions = policy.live ? runtime.gmAnswerTiming(host, "main") : [];
    const answers = questions.flatMap(q => q.answers);
    if (policy.live) await replaceFile(join(directory, "answer-timing.json"), JSON.stringify(questions, null, 2) + "\n");
    const reportMd = [
      studio ? "# " + studio.data.scenario.title + (mockLlm ? "（离线替身）" : " 多席推演") :
        imported || startingTick > 0 || stored && stored.date !== "1936-01-01" ? "# 独立节点接续推演" + (mockLlm ? "（离线替身）" : "") :
        policy.regional ? "# 1936 大区合成推演报告（离线模拟请求）" : "# 1936 默认世界多代理实跑报告",
      "",
      `- 输出目录: ${directory}`,
      ...(policy.live ? [`- 主持问答共 ${questions.length} 问，答复 ${answers.length} 份，进入模型 ${answers.filter(a=>a.first_confirmed).length} 份，活动交单前确认 ${answers.filter(a=>a.before_activity_submission).length} 份。详见 answer-timing.json。`] : []),
      `- 初始快照哈希: ${openingHash}`,
      ...(policy.enabled ? [`- 政治审签已启用，主持为 ${policy.actor}，${policy.office ? "四席经办试局" : policy.personnel ? "三席人事试局" : policy.fixture ? "合成任免对照 " + policy.fixture : policy.support ? "合成支持对照 " + policy.support : policy.regional ? "合成大区对照 " + policy.regional : "由主持逐项确认"}`] : []),
      `- 参演国家 (${selectedCountries.length}): ${selectedCountries.join(", ")}`,
      ...(strict ? ["- 需登记代表后方可开席的旧席号 "+(identities.unrepresented.join("、") || "无")] : []),
      `- GM 代管无席位国家 (${gmManagedCountries.length}): ${gmManagedCountries.join(", ") || "无"}`,
      policy.regions ? `- 常规活动名册共 ${allActivitySeats.length} 席，其中地方名额 ${regionalSeats.length} 席` : `- 常规活动轮启用席位数: ${allActivitySeats.length}（行政 ${agentSeats.length} + 政党/地方 ${politicalAgentSeats.length}）`,
      `- 模拟回合数: ${rounds}`,
      "",
      ...(usage.length ? usageSummary(usage) : []),
      "## 回合运行摘要",
      "",
      ...quarterReports.map(q =>
        `- **第 ${q.quarter} 回合 (${q.sim_date})**: 已响应 ${q.submitted_seats}/${q.submitted_seats + q.failed_seats}，失败 ${q.failed_seats}，` +
        `执行引擎命令 ${q.translated_commands} 条，未映射 ${q.unmapped_orders} 条，重放校验 \`${q.state_hash.slice(0, 18)}\``,
      ),
      "",
      ...(quarterReports.some(q => q.activity_round) ? [
        "## 常规活动轮摘要",
        "",
        ...quarterReports.filter(q => q.activity_round).map(q =>
          `- **第 ${q.quarter} 回合活动轮**: 参演 ${q.activity_round.participants} 席（发声 ${q.activity_round.active_seats} / 观望 ${q.activity_round.quiet_seats} / 失败 ${q.activity_round.failed_seats}），` +
          `公开表态 ${q.activity_round.public_statements} 条，定向往来 ${q.activity_round.direct_messages} 条，GM 动议 ${q.activity_round.gm_initiatives} 条，已转发收件箱 ${q.activity_round.relayed_messages} 席`,
        ),
        "",
      ] : []),
      ...(quarterReports.some(q => q.gm_non_seat_updates?.length) ? [
        "## 无决策席位国家 GM 节点更新",
        "",
        ...quarterReports.filter(q => q.gm_non_seat_updates?.length).flatMap(q => [
          `### 第 ${q.quarter} 回合 (${q.sim_date})`,
          "",
          ...q.gm_non_seat_updates.map(u => `- **${u.name} (${u.country})**: ${u.summary}（${u.policy_stance}）`),
          "",
        ]),
      ] : []),
      unmappedStore.renderMarkdownReport(),
      "",
      oocStore.renderMarkdownReport(),
    ].join("\n");
    await replaceFile(join(directory, "pilot-report.md"), reportMd);
    await publishTerminalState("pilot_complete");

    console.log(JSON.stringify({
      ok: true,
      directory,
      mcp: `${baseUrl}/mcp`,
      countries: selectedCountries,
      gm_managed_countries: gmManagedCountries,
      quarters: quarterReports,
      unmapped_summary: unmappedStore.aggregate(),
      ooc_summary: oocStore.aggregate(),
    }, null, 2));

    if (values.serve) {
      process.stderr.write(`[pilot] completed ${rounds} rounds; serving runtime on ${baseUrl}/mcp\n`);
      await new Promise(resolveServe => {
        const stop = () => resolveServe();
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
      });
    }
  } catch (error) {
    if (error.code === "PILOT_PAUSED") await publishTerminalState("pilot_paused");
    throw error;
  } finally {
    await gm.close();
    await close();
    agentContext.close();
    runtime.close();
    webResearch?.close();
    if (mockServer) await new Promise(resolveClose => mockServer.close(resolveClose));
  }
}

await main();
