import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { z } from "zod";
import { DeepSeekSearchProvider } from "./search/deepseek.js";
import { WebResearchTool } from "./search/service.js";
import { configureModelConcurrency, runDecisionAgents, type DecisionAgentSeat } from "./decision-agents.js";
import { apiFormats, discoverModelRoutes, modelRoute, defaultLlmConfigPath, loadLlmConfig, readLlmConnection } from "./llm-config.js";

const { values } = parseArgs({
  options: {
    "seats": { type: "string" },
    "llm-config": { type: "string" },
    "profiles": { type: "string" },
    "runtime": { type: "string", default: "http://127.0.0.1:4140/mcp" },
    "branch": { type: "string", default: "main" },
    "concurrency": { type: "string", default: "5" },
    "timeout-ms": { type: "string", default: "600000" },
    "memory": { type: "string", default: ".local/decision-agent.sqlite" },
    "dry-run": { type: "boolean", default: false },
    "workspace-dir": { type: "string" },
    "enable-tools": { type: "boolean", default: false },
    "max-tool-steps": { type: "string" },
    "enable-search": { type: "boolean", default: false },
    "search-cache": { type: "string", default: ".local/web-research-cache.sqlite" },
    "search-quota": { type: "string" },
    "ooc-feedback": { type: "boolean", default: false },
    "ooc-feedback-file": { type: "string" },
    "api-format": { type: "string" },
    "stream": { type: "string" },
    "help": { type: "boolean", short: "h" },
  },
});

const profileEntrySchema = z.strictObject({
  role: z.string().min(1).max(200).optional(),
  objective: z.string().min(1).max(3000).optional(),
  model: z.string().min(1).max(160).optional(),
  base_url: z.string().min(1).max(500).optional(),
  api_key_env: z.string().regex(/^[A-Z0-9_]{1,80}$/u).optional(),
  api_format: z.enum(apiFormats).optional(),
  stream: z.boolean().optional(),
  store: z.boolean().optional(),
  country: z.string().min(1).max(40).optional(),
  office: z.string().min(1).max(160).optional(),
});

if (values.help) {
  process.stdout.write(
    `npm run seats:decide -- --seats <席位凭证 JSON> [--llm-config <配置文件，默认 ${defaultLlmConfigPath}>] ` +
    "[--profiles <角色/分席模型 JSON>] [--runtime <MCP 地址>] " +
    "[--branch <分支>] [--memory <独立 SQLite>] [--concurrency <并行席数>] [--timeout-ms <毫秒>] " +
    "[--api-format " + apiFormats.join("|") + "] [--stream true|false] " +
    "[--workspace-dir <工作区目录>] [--enable-tools] [--max-tool-steps <可选步数，默认不限>] " +
    "[--enable-search] [--search-cache <SQLite>] [--search-quota <次数>] " +
    "[--ooc-feedback] [--ooc-feedback-file <JSONL>] [--dry-run]\n" +
    "也可使用 WORLDSIM_LLM_BASE_URL、WORLDSIM_LLM_MODEL、WORLDSIM_LLM_KEY_FILE 或 WORLDSIM_LLM_API_KEY 覆盖连接配置。\n",
  );
} else {
  await run();
}

async function run() {
  if (!values.seats) {
    process.stderr.write("请提供 --seats。使用 --help 查看参数。\n");
    process.exitCode = 1;
    return;
  }

  let config;
  let connection;
  try {
    config = await loadLlmConfig(values["llm-config"]);
    configureModelConcurrency(config.model_concurrency);
    connection = await readLlmConnection(config);
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : "LLM 配置读取失败。") + "\n");
    process.exitCode = 1;
    return;
  }

  let webResearch: WebResearchTool | undefined;
  try {
    const seatData = z.record(z.string(), z.string().min(1)).safeParse(JSON.parse(await readFile(values.seats, "utf8")));
    const profilesPath = values.profiles ?? config.profiles_file;
    const profileData = z.record(z.string(), profileEntrySchema)
      .safeParse(profilesPath ? JSON.parse(await readFile(profilesPath, "utf8")) : {});
    if (!seatData.success || Object.hasOwn(seatData.data, "host") || !profileData.success) {
      process.stderr.write("请使用只包含席位编号与令牌的 JSON 及有效的角色配置。\n");
      process.exitCode = 1;
      return;
    }

    if (values["enable-search"]) {
      webResearch = new WebResearchTool({
        provider: new DeepSeekSearchProvider(),
        cacheDbPath: values["search-cache"],
        maxCallsPerRound: values['search-quota'] === undefined ? undefined : Number(values['search-quota']),
      });
    }

    const seatList: DecisionAgentSeat[] = Object.entries(seatData.data).map(([id, token]) => {
      const p = profileData.data[id];
      return {
        id,
        token,
        ...(p ? {
          role: p.role,
          objective: p.objective,
          ...(p.model ? { model: p.model } : {}),
          ...(p.base_url ? { baseUrl: p.base_url } : {}),
          ...(p.api_key_env ? { apiKeyEnv: p.api_key_env } : {}),
          ...(p.api_format ? { apiFormat: p.api_format } : {}),
          ...(p.stream !== undefined ? { stream: p.stream } : {}),
          ...(p.store !== undefined ? { store: p.store } : {}),
          ...(p.country ? { country: p.country } : {}),
          ...(p.office ? { office: p.office } : {}),
        } : {}),
      };
    });

    const apiFormat = z.enum(apiFormats).optional().parse(values["api-format"] ?? process.env.WORLDSIM_LLM_API_FORMAT);
    const streamRaw = values.stream ?? process.env.WORLDSIM_LLM_STREAM;
    const stream = streamRaw === "true" || streamRaw === "1" ? true : streamRaw === "false" || streamRaw === "0" ? false : config.stream;

    const model = process.env.WORLDSIM_LLM_MODEL ?? config.model ?? "gpt-6.1-terra";
    // 老式命令行可以直连只接受生成请求的服务。环境地址替换后不自动探测新站。
    const localEndpoint = !process.env.WORLDSIM_LLM_BASE_URL || connection.baseUrl === config.base_url;
    const discover = seatList.some(seat => !seat.baseUrl &&
      (seat.apiFormat ?? apiFormat ?? (localEndpoint && (config.model_routes?.[seat.model ?? model]?.api_format ?? config.api_format))) === "auto");
    const catalog = discover ? await discoverModelRoutes(connection) : new Map();
    const routed = seatList.map(seat => ({ ...seat, ...modelRoute(seat.model ?? model, config, catalog, {
      apiFormat: seat.apiFormat ?? apiFormat, baseUrl: seat.baseUrl, stream: seat.stream ?? (streamRaw === undefined ? undefined : stream),
    }) }));
    const results = await runDecisionAgents({
      runtime: values.runtime,
      branch: values.branch,
      ...connection,
      memoryPath: values.memory,
      model,
      ...(apiFormat ? { apiFormat } : {}),
      ...(stream !== undefined ? { stream } : {}),
      timeoutMs: Number(values["timeout-ms"]),
      concurrency: Number(values.concurrency),
      dryRun: values["dry-run"],
      enableTools: values["enable-tools"] || Boolean(values["workspace-dir"] || webResearch),
      maxToolSteps: values['max-tool-steps'] === undefined ? undefined : Number(values['max-tool-steps']),
      ...(values["workspace-dir"] ? { workspaceBaseDir: values["workspace-dir"] } : {}),
      ...(webResearch ? { webResearch } : {}),
      ...(values["ooc-feedback"] ? {
        oocFeedback: {
          enabled: true,
          ...(values["ooc-feedback-file"] ? { filePath: values["ooc-feedback-file"] } : {}),
        },
      } : {}),
    }, routed);

    process.stdout.write(JSON.stringify(results, null, 2) + "\n");
    if (results.some(result => result.status === "failed")) process.exitCode = 1;
  } catch {
    // Parsing and network errors can include input data. Keep connection credentials out of diagnostics.
    process.stderr.write("决策席配置无效或本地文件无法读取。请核对地址、文件格式和数值参数。\n");
    process.exitCode = 1;
  } finally {
    webResearch?.close();
  }
}
