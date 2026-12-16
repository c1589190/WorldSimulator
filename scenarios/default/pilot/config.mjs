import { parseArgs } from "node:util";
import { defaultLlmConfigPath, apiFormats } from "@worldsim/decision-agent";
import { resolve } from "node:path";
import { pilotOptions } from "../pilot-adjudication.mjs";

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
    "ga": { type: "boolean", default: false },
    "gm-rules": { type: "boolean", default:true },
    "gm-mode": { type: "string" },
    "gm-model": { type: "string" },
    "economy-version": { type: "string", default: "dynamic-market-v2" },
    "enable-search": { type: "boolean", default: false },
    "ooc-feedback": { type: "boolean", default: true },
    concurrency: { type: "string", default: "4" },
    "max-tool-steps": { type: "string" },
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
    "activity-max-tool-steps": { type: "string" },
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
    "[--gm-mode hybrid|llm|deterministic] [--ga] [--gm-rules] [--gm-model <GM 模型>] " +
    "[--api-format auto|responses|chat_completions|anthropic|gemini] [--gm-api-format auto|responses|chat_completions|anthropic|gemini] [--stream true|false] " +
    "[--economy-version dynamic-market-v2|fixed-v1] [--enable-search] " +
    "[--no-activity-round] [--include-political-seats none|major|all] [--max-political-per-country 2] " +
    "[--political-review] [--office-trial | --personnel-trial [--verified-deputy [--fiscal-pressure]]] [--reviewer human|llm|hybrid] [--gm-actor <主持标识>] [--mock-llm --political-fixture retain|appoint] " +
    "[--regional-config <名册文件> | --mock-llm --regional-fixture full|demand] " +
    "[--mock-llm --support-fixture withdraw|missed|delivered] [--political-model <轻量模型>] [--activity-max-tool-steps <可选步数，默认不限>] " +
    "[--no-ooc-feedback] [--concurrency 4] [--max-tool-steps <可选步数，默认不限>] [--timeout-ms 600000] [--mail-tail-ms 30000] " +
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

function optionalSteps(name, minimum) {
  if (values[name] === undefined) return undefined;
  const count = Number(values[name]);
  if (!Number.isSafeInteger(count) || count < minimum) throw new Error(`--${name} 须为不小于 ${minimum} 的整数`);
  return count;
}
const maxToolSteps = optionalSteps('max-tool-steps', 1);

const activityMaxToolSteps = optionalSteps('activity-max-tool-steps', 0);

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

const gmMode = values["gm-mode"] ?? (values["mock-llm"] ? "hybrid" : "llm");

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

export { policy, directory, port, values, rounds, validApiFormats, monthsPerTurn, economyVersion, inputProfile, successionTrial, timeoutMs, gmMode, concurrency, engineTimeoutMs, maxToolSteps, mailTailMs, activityMaxToolSteps, includePoliticalSeats, maxPoliticalPerCountry };
