import { once } from "node:events";
import { existsSync } from "node:fs";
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
  createFileAgentContextProvider,
  runActivityRound,
  runDecisionAgents,
} from "@worldsim/decision-agent";
import { CampaignRuntime, RuntimeMcpClient, createRuntimeServer, readMapSubstrate, runtimeMcpUrl } from "@worldsim/runtime";
import { readBaseline } from "./baseline.mjs";

const { values } = parseArgs({
  allowNegative: true,
  options: {
    dir: { type: "string", default: ".local/pilot-1936" },
    quarters: { type: "string", default: "2" },
    countries: { type: "string" },
    profiles: { type: "string" },
    "gm-mode": { type: "string", default: "hybrid" },
    "gm-model": { type: "string" },
    "economy-version": { type: "string", default: "dynamic-market-v2" },
    "enable-search": { type: "boolean", default: false },
    "ooc-feedback": { type: "boolean", default: true },
    concurrency: { type: "string", default: "4" },
    "max-tool-steps": { type: "string", default: "10" },
    "timeout-ms": { type: "string", default: "600000" },
    resume: { type: "boolean", default: false },
    "activity-round": { type: "boolean", default: true },
    "include-political-seats": { type: "string", default: "none" },
    "max-political-per-country": { type: "string", default: "2" },
    "political-model": { type: "string" },
    "activity-max-tool-steps": { type: "string", default: "3" },
    "api-format": { type: "string" },
    "gm-api-format": { type: "string" },
    "stream": { type: "string" },
    "mock-llm": { type: "boolean", default: false },
    serve: { type: "boolean", default: false },
    port: { type: "string", default: "0" },
    help: { type: "boolean", short: "h" },
  },
});

if (values.help) {
  process.stdout.write(
    "npm run scenario:default:pilot -- [--dir .local/pilot-1936] [--quarters 2] [--countries DE,GB,FR,US] " +
    "[--profiles <分席模型覆写 JSON>] [--gm-mode hybrid|llm|deterministic] [--gm-model <GM 模型>] [--economy-version dynamic-market-v2|fixed-v1] [--enable-search] " +
    "[--no-activity-round] [--include-political-seats none|major|all] [--max-political-per-country 2] " +
    "[--political-model <轻量模型>] [--activity-max-tool-steps 3] " +
    "[--no-ooc-feedback] [--concurrency 4] [--max-tool-steps 10] [--timeout-ms 600000] " +
    "[--resume] [--mock-llm] [--serve] [--port 4140]\n",
  );
  process.exit(0);
}

const directory = resolve(values.dir);
const quarters = Number(values.quarters);
const concurrency = Number(values.concurrency);
const maxToolSteps = Number(values["max-tool-steps"]);
const activityMaxToolSteps = Number(values["activity-max-tool-steps"]);
const maxPoliticalPerCountry = Number(values["max-political-per-country"]);
const includePoliticalSeats = values["include-political-seats"];
const timeoutMs = Number(values["timeout-ms"]);
const gmMode = values["gm-mode"];
const economyVersion = values["economy-version"];
const validApiFormats = new Set(["chat_completions", "responses", "auto"]);
const apiFormat = values["api-format"]
  ?? (values["mock-llm"] ? "chat_completions" : (process.env.WORLDSIM_LLM_API_FORMAT ?? "auto"));
const gmApiFormat = values["gm-api-format"] ?? apiFormat;
const streamRaw = values.stream ?? process.env.WORLDSIM_LLM_STREAM;
const streamOverride = streamRaw === "true" || streamRaw === "1"
  ? true
  : streamRaw === "false" || streamRaw === "0"
    ? false
    : undefined;
if (!validApiFormats.has(apiFormat) || !validApiFormats.has(gmApiFormat)) {
  throw new Error("--api-format / --gm-api-format 须为 chat_completions|responses|auto");
}
if (!Number.isInteger(quarters) || quarters < 1 || quarters > 24) throw new Error("--quarters 须为 1..24 整数");
if (!["hybrid", "llm", "deterministic"].includes(gmMode)) throw new Error("--gm-mode 须为 hybrid|llm|deterministic");
if (!["dynamic-market-v2", "fixed-v1"].includes(economyVersion)) {
  throw new Error("--economy-version 须为 dynamic-market-v2|fixed-v1");
}
if (!["none", "major", "all"].includes(includePoliticalSeats)) {
  throw new Error("--include-political-seats 须为 none|major|all");
}

const port = values.serve && values.port === "0" ? 4140 : Number(values.port);
if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error("--port 无效");

function startMockLlmServer() {
  const seenSteps = new Map();
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const sys = body.messages?.[0]?.content ?? "";
    res.setHeader("Content-Type", "application/json");

    if (sys.includes("常规活动轮")) {
      const ctx = JSON.parse(body.messages[2].content);
      const b = ctx.activity_briefing;
      const country = b.country ?? "DE";
      const targetExec = country === "DE" || country === "US"
        ? `government:${country}/${country}/head`
        : `government:${country}/${country}/premier`;
      if (b.seat_kind === "political_actor") {
        res.end(JSON.stringify({
          id: `mock-act-pol-${b.seat_id}`,
          model: body.model,
          usage: { prompt_tokens: 320 },
          choices: [{
            message: {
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
            },
          }],
        }));
      } else {
        res.end(JSON.stringify({
          id: `mock-act-exec-${b.seat_id}`,
          model: body.model,
          usage: { prompt_tokens: 360 },
          choices: [{
            message: {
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
            },
          }],
        }));
      }
      return;
    }

    if (sys.includes("Out-of-Character")) {
      const ctx = JSON.parse(body.messages[1].content);
      const isPostTurn = ctx.stage === "post_turn";
      res.end(JSON.stringify({
        id: "mock-ooc-" + ctx.seat_id,
        model: body.model,
        usage: { prompt_tokens: 240 },
        choices: [{
          message: {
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
          },
        }],
      }));
      return;
    }

    if (sys.includes("GM 指令转译官")) {
      const payload = JSON.parse(body.messages[1].content);
      res.end(JSON.stringify({
        id: "mock-gm-" + payload.seat_id,
        model: body.model,
        usage: { prompt_tokens: 300 },
        choices: [{
          message: {
            content: JSON.stringify({
              translations: payload.items.map(item => ({
                item_id: item.item_id,
                mapped: false,
                outcome: "deferred",
                authority_basis: "GM 转译确认当前举措需待跨国协商或扩展引擎指令",
                evidence: item.raw_order,
                unmapped_reason: "自然语言战略设想尚无直接对应的引擎指令",
                suggested_capability: "fx_intervention_or_trade_pact",
              })),
            }),
          },
        }],
      }));
      return;
    }

    const userContext = JSON.parse(body.messages[2].content);
    const seatId = userContext.briefing.seat_id;
    const country = seatId.split(":")[1]?.split("/")[0] ?? "DE";
    const key = `${userContext.briefing.round_id}:${seatId}`;
    const step = (seenSteps.get(key) ?? 0) + 1;
    seenSteps.set(key, step);

    if (step === 1 && Array.isArray(body.tools)) {
      res.end(JSON.stringify({
        id: `mock-step1-${seatId}`,
        model: body.model,
        usage: { prompt_tokens: 900 },
        choices: [{
          message: {
            content: null,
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
          },
        }],
      }));
      return;
    }

    res.end(JSON.stringify({
      id: `mock-final-${seatId}`,
      model: body.model,
      usage: { prompt_tokens: 1100 },
      choices: [{
        message: {
          content: JSON.stringify({
            submission_status: "submitted",
            items: [
              { item_id: "rate-policy", raw_order: `将 ${country} 央行月政策利率调整至 policy_rate=0.005 以稳定信贷与物价` },
              { item_id: "fx-coop", raw_order: `倡议与主要贸易伙伴建立 ${country} 外汇平准互换机制` },
            ],
            rationale: "优先执行央行基准利率工具，同时提出跨国货币协调设想供 GM 评估能力边界。",
          }),
        },
      }],
    }));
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

function normalizeSeatOverride(raw) {
  if (!raw || typeof raw !== "object") return {};
  const { base_url, api_key_env, api_format, ...rest } = raw;
  return {
    ...rest,
    ...(base_url ? { baseUrl: base_url } : {}),
    ...(api_key_env ? { apiKeyEnv: api_key_env } : {}),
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
  timeoutMs,
}) {
  const snapshots = collectNonSeatCountrySnapshots(postWorld, prevWorld, countryCodes, simDate);
  let llmUpdates = {};
  let source = "deterministic";

  if ((gmMode === "hybrid" || gmMode === "llm") && !mockLlm && snapshots.length > 0) {
    try {
      const reply = await callModel({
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
    `## Q${quarter} (${simDate}) 无决策席位国家 GM 节点更新`,
    "",
    `> 说明：${countryCodes.join("、")} 未设 AI 决策席位，以下信息由 GM 于节点提交后依据世界实绩统一更新并抄送各席。`,
    "",
    ...countries.map(c => `- **${c.name} (${c.country})**：${c.summary} *代管取向*：${c.policy_stance}`),
  ].join("\n");

  return { source, countries, markdown };
}

async function main() {
  const { settings, world, date, profiles, provenance } = await readBaseline();
  const profileOverrides = values.profiles ? JSON.parse(await readFile(resolve(values.profiles), "utf8")) : {};

  let mockServer;
  let llmBaseUrl = process.env.WORLDSIM_LLM_BASE_URL;
  let llmApiKey = process.env.WORLDSIM_LLM_KEY_FILE
    ? (await readFile(process.env.WORLDSIM_LLM_KEY_FILE, "utf8")).trim()
    : process.env.WORLDSIM_LLM_API_KEY?.trim();
  const llmModel = process.env.WORLDSIM_LLM_MODEL ?? "deepseek-chat";
  const gmModel = values["gm-model"] ?? process.env.WORLDSIM_GM_MODEL ?? llmModel;

  if (values["mock-llm"]) {
    mockServer = startMockLlmServer();
    mockServer.listen(0, "127.0.0.1");
    await once(mockServer, "listening");
    llmBaseUrl = `http://127.0.0.1:${mockServer.address().port}`;
    llmApiKey = "mock-pilot-key";
  } else if (!llmBaseUrl || !llmApiKey) {
    throw new Error("非 --mock-llm 模式须配置 WORLDSIM_LLM_BASE_URL 与 WORLDSIM_LLM_API_KEY（或 WORLDSIM_LLM_KEY_FILE）");
  } else {
    const modelsUrl = new URL(llmBaseUrl);
    const basePath = modelsUrl.pathname.replace(/\/+$/u, "");
    modelsUrl.pathname = `${basePath.endsWith("/v1") ? basePath : `${basePath}/v1`}/models`;
    const probe = await fetch(modelsUrl.href, {
      headers: { Authorization: `Bearer ${llmApiKey}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (probe.status === 401 || probe.status === 403 || probe.status >= 500) {
      throw new Error(`中转站连通性预检失败: HTTP ${probe.status}`);
    }
  }

  const map = process.env.WORLDSIM_MAP_SUBSTRATE;
  const mounted = map ? readMapSubstrate(map) : undefined;
  if (mounted && mounted.substrate_id !== world.overlay?.substrate_id) throw new Error("底图与 default 剧本不匹配");

  await mkdir(dirname(directory), { recursive: true });
  await mkdir(directory, { recursive: true, mode: 0o700 });

  let webResearch;
  if (values["enable-search"]) {
    webResearch = new WebResearchTool({
      provider: new DeepSeekSearchProvider(),
      cacheDbPath: join(directory, "web-research-cache.sqlite"),
      maxCallsPerRound: 5,
    });
  }

  const workspaceBaseDir = join(directory, "workspaces");
  const searchCacheDbPath = join(directory, "web-research-cache.sqlite");
  const oocFeedbackPath = join(directory, "ooc-feedback.jsonl");
  const unmappedPath = join(directory, "unmapped-orders.jsonl");
  const agentContext = createFileAgentContextProvider({
    workspaceBaseDir,
    searchCacheDbPath,
    oocFeedbackPath,
  });

  const runtime = new CampaignRuntime(join(directory, "campaign.sqlite"), undefined, undefined, mounted);
  const resuming = Boolean(values.resume);
  const host = resuming
    ? JSON.parse(await readFile(join(directory, "credentials.json"), "utf8")).host
    : runtime.initialize(settings, world, date);
  const existingTokens = resuming
    ? JSON.parse(await readFile(join(directory, "seat-tokens.json"), "utf8"))
    : undefined;
  const { server, close } = createRuntimeServer(runtime, {
    observerToken: runtime.grantSpectator(host),
    agentContext,
    allowObserverAgentContext: true,
    ...(mounted ? { substrate: mounted.substrate } : {}),
  });

  const atlasSeats = runtime.atlasView(host, "main").seats;
  const allExecutiveSeats = atlasSeats.filter(s => s.seat_id.startsWith("government:"));
  const aiCountrySet = new Set(allExecutiveSeats.map(s => s.seat_id.slice("government:".length).split("/")[0]));
  const gmManagedCountries = Object.keys(world.government?.countries ?? {})
    .filter(code => !aiCountrySet.has(code))
    .sort();
  const countryFilter = values.countries
    ? new Set(values.countries.split(",").map(s => s.trim().toUpperCase()).filter(Boolean))
    : undefined;

  const selectedSeats = allExecutiveSeats.filter(s => {
    const code = s.seat_id.slice("government:".length).split("/")[0];
    return !countryFilter || (code && countryFilter.has(code));
  });
  if (selectedSeats.length === 0) throw new Error("未匹配到任何可执行国家席位");

  const seatTokens = existingTokens ? { ...existingTokens } : {};
  const seatOperators = {};
  const agentSeats = [];
  for (const seat of selectedSeats) {
    const code = seat.seat_id.slice("government:".length).split("/")[0];
    const office = seat.seat_id.slice(`government:${code}/`.length);
    const operatorId = `pilot-agent/${seat.seat_id.replace(/\s+/gu, "_")}`;
    const token = resuming
      ? existingTokens?.[seat.seat_id]
      : runtime.bindSeat(host, "main", seat.seat_id, operatorId, "ai_agent").active_session_token;
    if (!token) throw new Error(`恢复模式缺少席位凭证: ${seat.seat_id}`);
    seatTokens[seat.seat_id] = token;
    seatOperators[seat.seat_id] = operatorId;
    const baseProf = profiles[seat.seat_id] ?? { role: `${code} 行政首脑`, objective: "维护本国财政金融与供给稳定" };
    const over = normalizeSeatOverride(profileOverrides[seat.seat_id]);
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
      const code = seat.seat_id.slice("actor:".length).split("/")[0];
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
        const actorKey = seat.seat_id.slice("actor:".length);
        const token = resuming
          ? existingTokens?.[seat.seat_id]
          : runtime.bindSeat(host, "main", seat.seat_id, `pilot-agent/${seat.seat_id.replace(/\s+/gu, "_")}`, "ai_agent").active_session_token;
        if (!token) continue;
        seatTokens[seat.seat_id] = token;
        const baseProf = profiles[seat.seat_id] ?? { role: `${code} · ${actorKey}`, objective: "代表本政治主体参与本回合协商与动议" };
        const over = normalizeSeatOverride(profileOverrides[seat.seat_id]);
        politicalAgentSeats.push({
          id: seat.seat_id,
          token,
          country: code,
          ...(values["political-model"] ? { model: values["political-model"] } : {}),
          maxToolSteps: activityMaxToolSteps,
          ...baseProf,
          ...over,
        });
      }
    }
  }

  const allActivitySeats = [
    ...agentSeats.map(s => ({ ...s, maxToolSteps: activityMaxToolSteps })),
    ...politicalAgentSeats,
  ];

  if (!resuming) {
    await writeFile(join(directory, "credentials.json"), JSON.stringify({ host }) + "\n", { mode: 0o600 });
    await writeFile(join(directory, "seat-tokens.json"), JSON.stringify(seatTokens, null, 2) + "\n", { mode: 0o600 });
    await writeFile(join(directory, "agent-profiles.json"), JSON.stringify(profiles, null, 2) + "\n");
  }

  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const gm = new RuntimeMcpClient(runtimeMcpUrl(baseUrl), host, "pilot-gm");
  await gm.connect();

  const oocStore = new OocFeedbackStore(oocFeedbackPath);
  const unmappedStore = new UnmappedOrdersStore(unmappedPath);
  const quarterReports = [];
  const selectedCountries = [...new Set(agentSeats.map(s => s.country))].sort();

  const gmUpdatesPath = join(directory, "gm-non-seat-updates.jsonl");
  const gmUpdatesByQuarter = new Map();
  if (resuming && existsSync(gmUpdatesPath)) {
    for (const line of (await readFile(gmUpdatesPath, "utf8")).split(/\r?\n/u).filter(Boolean)) {
      const rec = JSON.parse(line);
      gmUpdatesByQuarter.set(rec.quarter, rec.countries ?? []);
    }
  }

  let completedTurns = 0;
  if (resuming) {
    const timeline = (await gm.call("list_timeline")).filter(n => n.branch === "main").sort((a, b) => a.tick - b.tick);
    completedTurns = Math.max(0, ...timeline.map(n => n.tick));
    const replayedNodes = completedTurns > 0 ? await gm.call("verify_replay", { branch: "main" }) : [];
    const stateHashByNode = new Map(replayedNodes.map(r => [r.node_hash, r.state_hash]));
    const existingActRounds = await gm.call("gm_list_activity_rounds", { branch: "main" });
    for (let prevQ = 1; prevQ <= completedTurns; prevQ++) {
      const node = timeline.find(n => n.tick === prevQ);
      if (!node) continue;
      const chronicle = await gm.call("read_chronicle", { node_hash: node.node_hash });
      const bundle = chronicle?.archive?.bundle;
      const subs = chronicle?.archive?.submissions ?? [];
      const actRound = existingActRounds.find(r => r.turn === prevQ);
      const gmCountries = gmUpdatesByQuarter.get(prevQ);
      quarterReports.push({
        quarter: prevQ,
        round_id: chronicle?.archive?.round_id ?? bundle?.round_id ?? node.node_hash,
        sim_date: node.sim_date,
        state_hash: stateHashByNode.get(node.node_hash) ?? node.node_hash,
        ...(actRound ? {
          activity_round: {
            activity_round_id: actRound.activity_round_id,
            participants: actRound.seats.length,
            active_seats: actRound.stats?.active_seats ?? actRound.submitted_seats.length,
            quiet_seats: actRound.stats?.quiet_seats ?? 0,
            failed_seats: Math.max(0, actRound.seats.length - actRound.submitted_seats.length),
            public_statements: actRound.stats?.public_statements ?? 0,
            direct_messages: actRound.stats?.direct_messages ?? 0,
            gm_initiatives: actRound.stats?.gm_initiatives ?? 0,
            relayed_messages: actRound.seats.length,
          },
        } : {}),
        submitted_seats: subs.filter(s => s.decision?.submission_status !== "offline_default").length,
        failed_seats: subs.filter(s => s.decision?.submission_status === "offline_default").length,
        translated_commands: bundle?.commands?.length ?? 0,
        unmapped_orders: unmappedStore.readAll({ roundId: chronicle?.archive?.round_id ?? bundle?.round_id }).length,
        fiscal: prevQ === completedTurns ? summarizeFiscalMetrics(await gm.call("query_world_slice", { branch: "main" }).then(r => r.snapshot), selectedCountries) : {},
        ...(gmCountries ? { gm_non_seat_updates: gmCountries } : {}),
      });
    }
    if (completedTurns > 0) {
      process.stderr.write(`[pilot] resumed existing campaign with ${completedTurns} committed quarter(s)\n`);
    }
  }

  try {
    for (let q = completedTurns + 1; q <= quarters; q++) {
      let activitySummary;
      if (values["activity-round"]) {
        const existingActRounds = resuming ? await gm.call("gm_list_activity_rounds", { branch: "main" }) : [];
        const existingClosed = existingActRounds.find(r => r.turn === q && r.state === "closed");
        if (existingClosed) {
          activitySummary = {
            activity_round_id: existingClosed.activity_round_id,
            participants: existingClosed.seats.length,
            active_seats: existingClosed.stats?.active_seats ?? existingClosed.submitted_seats.length,
            quiet_seats: existingClosed.stats?.quiet_seats ?? 0,
            failed_seats: Math.max(0, existingClosed.seats.length - existingClosed.submitted_seats.length),
            public_statements: existingClosed.stats?.public_statements ?? 0,
            direct_messages: existingClosed.stats?.direct_messages ?? 0,
            gm_initiatives: existingClosed.stats?.gm_initiatives ?? 0,
            relayed_messages: existingClosed.seats.length,
          };
          process.stderr.write(
            `[pilot] Q${q}/${quarters}: resuming past already-closed activity round (${activitySummary.active_seats}/${activitySummary.participants})\n`,
          );
        } else {
          process.stderr.write(`[pilot] Q${q}/${quarters}: activity round starting (${allActivitySeats.length} seats)\n`);
          const actRound = await gm.call("gm_open_activity_round", {
            branch: "main",
            seat_ids: allActivitySeats.map(s => s.id),
            deadline: new Date(Date.now() + Math.max(timeoutMs * 4, 2_400_000)).toISOString(),
            auto_deliver: true,
          });
          const actResults = await runActivityRound({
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
            ...(webResearch ? { webResearch } : {}),
          }, allActivitySeats);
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
            participants: allActivitySeats.length,
            active_seats: actResults.filter(r => r.status === "submitted").length,
            quiet_seats: actResults.filter(r => r.status === "quiet").length,
            failed_seats: actResults.filter(r => r.status === "failed").length,
            public_statements: closed.public_statements.length,
            direct_messages: closed.direct_messages.length,
            gm_initiatives: closed.gm_initiatives.length,
            relayed_messages: closed.relayed_messages,
          };
          process.stderr.write(
            `[pilot] Q${q}/${quarters}: activity round done (active=${activitySummary.active_seats}, quiet=${activitySummary.quiet_seats}, failed=${activitySummary.failed_seats}, relayed=${activitySummary.relayed_messages})\n`,
          );
        }
      }

      const selectedSet = new Set(agentSeats.map(s => s.id));
      const existingStatus = resuming ? await gm.call("round_status", { branch: "main" }) : { round: null };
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
          `[pilot] Q${q}/${quarters}: resuming existing decision round (frozen=${roundFrozen}, pending=${dispatchSeats.length}/${agentSeats.length})\n`,
        );
      } else {
        const plan = await gm.call("gm_prepare_round", {
          branch: "main",
          seat_ids: agentSeats.map(s => s.id),
        });
        planRoundId = plan.round_id;
        await gm.call("gm_lock_round_base", { round_id: planRoundId });
        const allPendingDrafts = (await gm.call("gm_list_delivery_drafts", { branch: "main" }))
          .filter(d => d.state === "draft" && selectedSet.has(d.seat_id));
        const preBriefingDrafts = allPendingDrafts
          .filter(d => d.round_id === null)
          .map(({ draft_id, version, digest }) => ({ draft_id, version, digest }));
        if (preBriefingDrafts.length > 0) {
          await gm.call("gm_approve_delivery", { versions: preBriefingDrafts });
          await gm.call("gm_deliver", { versions: preBriefingDrafts });
        }
        const drafts = allPendingDrafts
          .filter(d => d.round_id === planRoundId)
          .map(({ draft_id, version, digest }) => ({ draft_id, version, digest }));
        if (drafts.length > 0) {
          await gm.call("gm_approve_delivery", { versions: drafts });
          await gm.call("gm_deliver", { versions: drafts });
        }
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
      if (!roundFrozen && dispatchSeats.length > 0 && Date.now() < roundDeadline) {
        decisionResults = await runDecisionAgents({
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
          gmManagedCountries,
          diplomacyCounterparties,
          ...(webResearch ? { webResearch } : {}),
          ...(values["ooc-feedback"] ? { oocFeedback: { enabled: true, filePath: oocFeedbackPath } } : {}),
        }, dispatchSeats);

        const failedResults = decisionResults.filter(r => r.status === "failed");
        if (failedResults.length > 0 && Date.now() < roundDeadline) {
          const failedSeats = dispatchSeats.filter(s => failedResults.some(f => f.seat === s.id));
          process.stderr.write(
            `[pilot] Q${q}/${quarters}: retrying ${failedSeats.length} failed decision seat(s): ${failedResults.map(f => `${f.seat}(${f.reason})`).join(", ")}\n`,
          );
          const retried = await runDecisionAgents({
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
            maxToolSteps: Math.min(maxToolSteps, 4),
            gmManagedCountries,
            diplomacyCounterparties,
            ...(webResearch ? { webResearch } : {}),
            ...(values["ooc-feedback"] ? { oocFeedback: { enabled: true, filePath: oocFeedbackPath } } : {}),
          }, failedSeats);
          const retryBySeat = new Map(retried.map(r => [r.seat, r]));
          decisionResults = decisionResults.map(r => retryBySeat.get(r.seat) ?? r);
        }
      }
      const alreadySubmittedCount = agentSeats.length - dispatchSeats.length;
      const newlySubmittedCount = decisionResults.filter(r => r.status === "submitted").length;
      const failedAfterRetryCount = decisionResults.filter(r => r.status === "failed").length;
      process.stderr.write(
        `[pilot] Q${q}/${quarters}: decision round done (submitted=${alreadySubmittedCount + newlySubmittedCount}/${agentSeats.length}, failed=${failedAfterRetryCount})\n`,
      );

      await gm.call("freeze_round", { branch: "main", close_deferred: true, close_absent: true });
      const frozenInput = await gm.call("get_frozen_submissions", { branch: "main" });
      const headNode = await gm.call("query_world_slice", { branch: "main" });

      let { bundle, unmapped, translated_count } = await adjudicateFrozenRound({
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
            ...(streamOverride !== undefined ? { stream: streamOverride } : {}),
            timeoutMs,
          }
          : undefined,
        unmappedStore,
      });

      let preview = await gm.call("simulate_turn", { bundle });
      for (let attempt = 0; attempt < 8 && preview.kind === "validation" && preview.command_id; attempt++) {
        const badCmdId = preview.command_id;
        const badCmd = bundle.commands.find(c => c.cmd_id === badCmdId);
        const commands = bundle.commands.filter(c => c.cmd_id !== badCmdId);
        const rulings = bundle.rulings.map(r => {
          if (!r.command_ids.includes(badCmdId)) return r;
          const remaining = r.command_ids.filter(id => id !== badCmdId);
          return remaining.length > 0
            ? { ...r, command_ids: remaining }
            : { ...r, outcome: "deferred", authority_basis: `命令校验未通过 (${preview.code}): ${preview.message}`, command_ids: [] };
        });
        if (badCmd) {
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
        }
        bundle = { ...bundle, commands, rulings };
        preview = await gm.call("simulate_turn", { bundle });
      }
      if (preview.kind !== "valid") {
        throw new Error(`第 ${q} 季度试跑失败 (${preview.kind}): ${preview.message}`);
      }

      const committed = await gm.call("commit_turn", { branch: "main", bundle_digest: preview.bundle_digest });
      const replay = await gm.call("verify_replay", { branch: "main" });
      if (replay.at(-1)?.state_hash !== committed.state_hash) {
        throw new Error(`第 ${q} 季度重放哈希不一致`);
      }

      const postWorld = (await gm.call("query_world_slice", { branch: "main" })).snapshot;
      let gmNodeUpdate;
      if (gmManagedCountries.length > 0) {
        gmNodeUpdate = await buildGmNonSeatNodeUpdate({
          quarter: q,
          simDate: committed.sim_date,
          postWorld,
          prevWorld: headNode.snapshot,
          countryCodes: gmManagedCountries,
          gmMode,
          mockLlm: Boolean(values["mock-llm"]),
          llmBaseUrl,
          llmApiKey,
          gmModel,
          gmApiFormat,
          streamOverride,
          timeoutMs,
        });
        await gm.call("render_reports", { node_hash: committed.node_hash, text_markdown: gmNodeUpdate.markdown });
        for (const s of agentSeats) {
          await gm.call("render_reports", { node_hash: committed.node_hash, seat_id: s.id, text_markdown: gmNodeUpdate.markdown });
        }
        await appendFile(
          join(directory, "gm-non-seat-updates.jsonl"),
          JSON.stringify({
            quarter: q,
            round_id: plan.round_id,
            node_hash: committed.node_hash,
            sim_date: committed.sim_date,
            source: gmNodeUpdate.source,
            countries: gmNodeUpdate.countries,
          }) + "\n",
          { encoding: "utf8", mode: 0o600 },
        );
      }

      const postCommitDrafts = (await gm.call("gm_list_delivery_drafts", { branch: "main" }))
        .filter(d =>
          d.state === "draft" &&
          selectedSet.has(d.seat_id) &&
          d.base_node_hash === committed.node_hash &&
          (d.kind === "receipt" || d.kind === "narrative"),
        )
        .map(({ draft_id, version, digest }) => ({ draft_id, version, digest }));
      if (postCommitDrafts.length > 0) {
        await gm.call("gm_approve_delivery", { versions: postCommitDrafts });
        await gm.call("gm_deliver", { versions: postCommitDrafts });
      }

      if (values["ooc-feedback"]) {
        await runConcurrent(agentSeats, concurrency, async s => {
          const seatCtx = runtime.seatContext(s.token);
          const seatRulings = bundle.rulings.filter(r => r.source_seat_id === s.id);
          const seatUnmapped = unmapped.filter(u => u.seat_id === s.id);
          try {
            await collectOocFeedback({
              baseUrl: s.baseUrl ?? llmBaseUrl,
              apiKey: s.apiKey ?? (s.apiKeyEnv ? process.env[s.apiKeyEnv]?.trim() : undefined) ?? llmApiKey,
              model: s.model ?? llmModel,
              apiFormat: s.apiFormat ?? apiFormat,
              ...(s.stream !== undefined ? { stream: s.stream } : streamOverride !== undefined ? { stream: streamOverride } : {}),
              ...(s.store !== undefined ? { llmStore: s.store } : {}),
              timeoutMs: Math.min(timeoutMs, 180_000),
              store: oocStore,
              context: {
                campaign_id: seatCtx.campaign_id,
                seat_id: s.id,
                country: s.country,
                role: s.role,
                round_id: plan.round_id,
                sim_date: committed.sim_date,
                order_sim_date: headNode.sim_date,
                settled_sim_date: committed.sim_date,
                stage: "post_turn",
                gm_rulings: seatRulings,
                unmapped_orders: seatUnmapped,
                receipt_summary: summarizeFiscalMetrics(postWorld, [s.country]),
              },
            });
          } catch {
            // Non-fatal in pilot runner.
          }
        });
      }

      const frozenSubmittedCount = frozenInput.submissions.filter(s => s.decision.submission_status !== "offline_default").length;
      const frozenAbsentCount = frozenInput.submissions.length - frozenSubmittedCount;
      quarterReports.push({
        quarter: q,
        round_id: plan.round_id,
        sim_date: committed.sim_date,
        state_hash: committed.state_hash,
        ...(activitySummary ? { activity_round: activitySummary } : {}),
        submitted_seats: frozenSubmittedCount,
        failed_seats: frozenAbsentCount,
        translated_commands: translated_count,
        unmapped_orders: unmapped.length,
        fiscal: summarizeFiscalMetrics(postWorld, selectedCountries),
        ...(gmNodeUpdate ? { gm_non_seat_updates: gmNodeUpdate.countries } : {}),
      });
      process.stderr.write(
        `[pilot] Q${q}/${quarters}: committed ${committed.sim_date} (commands=${translated_count}, unmapped=${unmapped.length}, gm_updates=${gmManagedCountries.length}, replay=ok)\n`,
      );
    }

    const reportMd = [
      `# 1936 默认世界多代理实跑报告`,
      "",
      `- 输出目录: ${directory}`,
      `- 初始快照哈希: ${provenance.state_sha256}`,
      `- 参演国家 (${selectedCountries.length}): ${selectedCountries.join(", ")}`,
      `- GM 代管无席位国家 (${gmManagedCountries.length}): ${gmManagedCountries.join(", ") || "无"}`,
      `- 常规活动轮启用席位数: ${allActivitySeats.length}（行政 ${agentSeats.length} + 政党/地方 ${politicalAgentSeats.length}）`,
      `- 模拟季度数: ${quarters}`,
      "",
      "## 季度运行摘要",
      "",
      ...quarterReports.map(q =>
        `- **Q${q.quarter} (${q.sim_date})**: 提交 ${q.submitted_seats}/${selectedSeats.length}，失败 ${q.failed_seats}，` +
        `执行引擎命令 ${q.translated_commands} 条，未映射 ${q.unmapped_orders} 条，重放校验 \`${q.state_hash.slice(0, 18)}\``,
      ),
      "",
      ...(quarterReports.some(q => q.activity_round) ? [
        "## 常规活动轮摘要",
        "",
        ...quarterReports.filter(q => q.activity_round).map(q =>
          `- **Q${q.quarter} 活动轮**: 参演 ${q.activity_round.participants} 席（发声 ${q.activity_round.active_seats} / 观望 ${q.activity_round.quiet_seats} / 失败 ${q.activity_round.failed_seats}），` +
          `公开表态 ${q.activity_round.public_statements} 条，定向往来 ${q.activity_round.direct_messages} 条，GM 动议 ${q.activity_round.gm_initiatives} 条，已转发收件箱 ${q.activity_round.relayed_messages} 席`,
        ),
        "",
      ] : []),
      ...(quarterReports.some(q => q.gm_non_seat_updates?.length) ? [
        "## 无决策席位国家 GM 节点更新",
        "",
        ...quarterReports.filter(q => q.gm_non_seat_updates?.length).flatMap(q => [
          `### Q${q.quarter} (${q.sim_date})`,
          "",
          ...q.gm_non_seat_updates.map(u => `- **${u.name} (${u.country})**: ${u.summary}（${u.policy_stance}）`),
          "",
        ]),
      ] : []),
      unmappedStore.renderMarkdownReport(),
      "",
      oocStore.renderMarkdownReport(),
    ].join("\n");
    await writeFile(join(directory, "pilot-report.md"), reportMd, "utf8");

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
      process.stderr.write(`[pilot] completed ${quarters} quarters; serving runtime on ${baseUrl}/mcp\n`);
      await new Promise(resolveServe => {
        const stop = () => resolveServe();
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
      });
    }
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
