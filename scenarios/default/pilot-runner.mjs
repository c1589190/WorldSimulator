import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  DeepSeekSearchProvider,
  OocFeedbackStore,
  UnmappedOrdersStore,
  WebResearchTool,
  adjudicateFrozenRound,
  collectOocFeedback,
  createFileAgentContextProvider,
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
    "enable-search": { type: "boolean", default: false },
    "ooc-feedback": { type: "boolean", default: true },
    concurrency: { type: "string", default: "4" },
    "max-tool-steps": { type: "string", default: "10" },
    "timeout-ms": { type: "string", default: "120000" },
    "mock-llm": { type: "boolean", default: false },
    serve: { type: "boolean", default: false },
    port: { type: "string", default: "0" },
    help: { type: "boolean", short: "h" },
  },
});

if (values.help) {
  process.stdout.write(
    "npm run scenario:default:pilot -- [--dir .local/pilot-1936] [--quarters 2] [--countries DE,GB,FR,US] " +
    "[--profiles <分席模型覆写 JSON>] [--gm-mode hybrid|llm|deterministic] [--enable-search] " +
    "[--no-ooc-feedback] [--concurrency 4] [--max-tool-steps 10] [--timeout-ms 120000] " +
    "[--mock-llm] [--serve] [--port 4140]\n",
  );
  process.exit(0);
}

const directory = resolve(values.dir);
const quarters = Number(values.quarters);
const concurrency = Number(values.concurrency);
const maxToolSteps = Number(values["max-tool-steps"]);
const timeoutMs = Number(values["timeout-ms"]);
const gmMode = values["gm-mode"];
if (!Number.isInteger(quarters) || quarters < 1 || quarters > 24) throw new Error("--quarters 须为 1..24 整数");
if (!["hybrid", "llm", "deterministic"].includes(gmMode)) throw new Error("--gm-mode 须为 hybrid|llm|deterministic");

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
              { item_id: "rate-policy", raw_order: `将 ${country} 央行基准利率调整至 policy_rate=0.035 以稳定信贷与物价` },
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
        fiscal_balance: Number(latest.fiscal_balance.toFixed(2)),
        sovereign_debt: Number(latest.sovereign_debt_outstanding.toFixed(2)),
      };
    }
  }
  return summary;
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

  if (values["mock-llm"]) {
    mockServer = startMockLlmServer();
    mockServer.listen(0, "127.0.0.1");
    await once(mockServer, "listening");
    llmBaseUrl = `http://127.0.0.1:${mockServer.address().port}`;
    llmApiKey = "mock-pilot-key";
  } else if (!llmBaseUrl || !llmApiKey) {
    throw new Error("非 --mock-llm 模式须配置 WORLDSIM_LLM_BASE_URL 与 WORLDSIM_LLM_API_KEY（或 WORLDSIM_LLM_KEY_FILE）");
  }

  let webResearch;
  if (values["enable-search"]) {
    webResearch = new WebResearchTool({
      provider: new DeepSeekSearchProvider(),
      cacheDbPath: join(directory, "web-research-cache.sqlite"),
      maxCallsPerRound: 5,
    });
  }

  const map = process.env.WORLDSIM_MAP_SUBSTRATE;
  const mounted = map ? readMapSubstrate(map) : undefined;
  if (mounted && mounted.substrate_id !== world.overlay?.substrate_id) throw new Error("底图与 default 剧本不匹配");

  await mkdir(dirname(directory), { recursive: true });
  await mkdir(directory, { recursive: true, mode: 0o700 });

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
  const host = runtime.initialize(settings, world, date);
  const { server, close } = createRuntimeServer(runtime, {
    observerToken: runtime.grantSpectator(host),
    agentContext,
    allowObserverAgentContext: true,
    ...(mounted ? { substrate: mounted.substrate } : {}),
  });

  const allExecutiveSeats = runtime.atlasView(host, "main").seats.filter(s => s.seat_id.startsWith("government:"));
  const countryFilter = values.countries
    ? new Set(values.countries.split(",").map(s => s.trim().toUpperCase()).filter(Boolean))
    : undefined;

  const selectedSeats = allExecutiveSeats.filter(s => {
    const code = s.seat_id.slice("government:".length).split("/")[0];
    return !countryFilter || (code && countryFilter.has(code));
  });
  if (selectedSeats.length === 0) throw new Error("未匹配到任何可执行国家席位");

  const seatTokens = {};
  const seatOperators = {};
  const agentSeats = [];
  for (const seat of selectedSeats) {
    const code = seat.seat_id.slice("government:".length).split("/")[0];
    const office = seat.seat_id.slice(`government:${code}/`.length);
    const operatorId = `pilot-agent/${seat.seat_id}`;
    const binding = runtime.bindSeat(host, "main", seat.seat_id, operatorId, "ai_agent");
    seatTokens[seat.seat_id] = binding.active_session_token;
    seatOperators[seat.seat_id] = operatorId;
    const baseProf = profiles[seat.seat_id] ?? { role: `${code} 行政首脑`, objective: "维护本国财政金融与供给稳定" };
    const over = profileOverrides[seat.seat_id] ?? {};
    agentSeats.push({
      id: seat.seat_id,
      token: binding.active_session_token,
      country: code,
      office,
      ...baseProf,
      ...over,
    });
  }

  await writeFile(join(directory, "credentials.json"), JSON.stringify({ host }) + "\n", { mode: 0o600 });
  await writeFile(join(directory, "seat-tokens.json"), JSON.stringify(seatTokens, null, 2) + "\n", { mode: 0o600 });
  await writeFile(join(directory, "agent-profiles.json"), JSON.stringify(profiles, null, 2) + "\n");

  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const gm = new RuntimeMcpClient(runtimeMcpUrl(baseUrl), host, "pilot-gm");
  await gm.connect();

  const oocStore = new OocFeedbackStore(oocFeedbackPath);
  const unmappedStore = new UnmappedOrdersStore(unmappedPath);
  const quarterReports = [];
  const selectedCountries = [...new Set(agentSeats.map(s => s.country))].sort();

  try {
    for (let q = 1; q <= quarters; q++) {
      const plan = await gm.call("gm_prepare_round", {
        branch: "main",
        seat_ids: agentSeats.map(s => s.id),
      });
      await gm.call("gm_lock_round_base", { round_id: plan.round_id });
      const selectedSet = new Set(agentSeats.map(s => s.id));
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
        .filter(d => d.round_id === plan.round_id)
        .map(({ draft_id, version, digest }) => ({ draft_id, version, digest }));
      if (drafts.length > 0) {
        await gm.call("gm_approve_delivery", { versions: drafts });
        await gm.call("gm_deliver", { versions: drafts });
      }
      await gm.call("gm_open_intake", {
        round_id: plan.round_id,
        deadline: new Date(Date.now() + Math.max(timeoutMs * 4, 600_000)).toISOString(),
      });

      const decisionResults = await runDecisionAgents({
        runtime: baseUrl,
        branch: "main",
        baseUrl: llmBaseUrl,
        apiKey: llmApiKey,
        model: llmModel,
        timeoutMs,
        concurrency,
        memoryPath: join(directory, "agent-memory.sqlite"),
        workspaceBaseDir,
        enableTools: true,
        maxToolSteps,
        ...(webResearch ? { webResearch } : {}),
        ...(values["ooc-feedback"] ? { oocFeedback: { enabled: true, filePath: oocFeedbackPath } } : {}),
      }, agentSeats);

      await gm.call("freeze_round", { branch: "main", close_deferred: true });
      const frozenInput = await gm.call("get_frozen_submissions", { branch: "main" });
      const headNode = await gm.call("query_world_slice", { branch: "main" });

      let { bundle, unmapped, translated_count } = await adjudicateFrozenRound({
        world: headNode.snapshot,
        input: frozenInput,
        seatOperators,
        mode: gmMode,
        bundleId: `pilot-q${q}`,
        simDate: headNode.sim_date,
        llm: (gmMode === "hybrid" || gmMode === "llm") ? { baseUrl: llmBaseUrl, apiKey: llmApiKey, model: llmModel, timeoutMs } : undefined,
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
      if (values["ooc-feedback"]) {
        for (const s of agentSeats) {
          const seatCtx = runtime.seatContext(s.token);
          const seatRulings = bundle.rulings.filter(r => r.source_seat_id === s.id);
          const seatUnmapped = unmapped.filter(u => u.seat_id === s.id);
          try {
            await collectOocFeedback({
              baseUrl: s.baseUrl ?? llmBaseUrl,
              apiKey: s.apiKey ?? llmApiKey,
              model: s.model ?? llmModel,
              timeoutMs: Math.min(timeoutMs, 60_000),
              store: oocStore,
              context: {
                campaign_id: seatCtx.campaign_id,
                seat_id: s.id,
                country: s.country,
                role: s.role,
                round_id: plan.round_id,
                sim_date: committed.sim_date,
                stage: "post_turn",
                gm_rulings: seatRulings,
                unmapped_orders: seatUnmapped,
                receipt_summary: summarizeFiscalMetrics(postWorld, [s.country]),
              },
            });
          } catch {
            // Non-fatal in pilot runner.
          }
        }
      }

      quarterReports.push({
        quarter: q,
        round_id: plan.round_id,
        sim_date: committed.sim_date,
        state_hash: committed.state_hash,
        submitted_seats: decisionResults.filter(r => r.status === "submitted").length,
        failed_seats: decisionResults.filter(r => r.status === "failed").length,
        translated_commands: translated_count,
        unmapped_orders: unmapped.length,
        fiscal: summarizeFiscalMetrics(postWorld, selectedCountries),
      });
    }

    const reportMd = [
      `# 1936 默认世界多代理实跑报告`,
      "",
      `- 输出目录: ${directory}`,
      `- 初始快照哈希: ${provenance.state_sha256}`,
      `- 参演国家 (${selectedCountries.length}): ${selectedCountries.join(", ")}`,
      `- 模拟季度数: ${quarters}`,
      "",
      "## 季度运行摘要",
      "",
      ...quarterReports.map(q =>
        `- **Q${q.quarter} (${q.sim_date})**: 提交 ${q.submitted_seats}/${selectedSeats.length}，失败 ${q.failed_seats}，` +
        `执行引擎命令 ${q.translated_commands} 条，未映射 ${q.unmapped_orders} 条，重放校验 \`${q.state_hash.slice(0, 18)}\``,
      ),
      "",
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
      quarters: quarterReports,
      unmapped_summary: unmappedStore.aggregate(),
      ooc_summary: oocStore.aggregate(),
    }, null, 2));

    if (values.serve) {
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
