import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { z } from "zod";
import { runDecisionAgents } from "./decision-agents.js";

const { values } = parseArgs({ options: {
  "seats": { type: "string" },
  "profiles": { type: "string" },
  "runtime": { type: "string", default: "http://127.0.0.1:4140/mcp" },
  "branch": { type: "string", default: "main" },
  "concurrency": { type: "string", default: "5" },
  "timeout-ms": { type: "string", default: "120000" },
  "memory": { type: "string", default: ".local/decision-agent.sqlite" },
  "dry-run": { type: "boolean", default: false },
  "help": { type: "boolean", short: "h" },
} });

if (values.help) {
  process.stdout.write(
    "npm run seats:decide -- --seats <席位凭证 JSON> [--profiles <角色 JSON>] [--runtime <MCP 地址>] " +
    "[--branch <分支>] [--memory <独立 SQLite>] [--concurrency <并行席数>] [--timeout-ms <毫秒>] [--dry-run]\n" +
    "模型通过 WORLDSIM_LLM_BASE_URL、WORLDSIM_LLM_MODEL、WORLDSIM_LLM_KEY_FILE 或 WORLDSIM_LLM_API_KEY 配置。\n",
  );
} else {
  await run();
}

async function run() {
  const baseUrl = process.env.WORLDSIM_LLM_BASE_URL;
  const keyFile = process.env.WORLDSIM_LLM_KEY_FILE;
  if (!values.seats || !baseUrl || (!keyFile && !process.env.WORLDSIM_LLM_API_KEY)) {
    process.stderr.write("请提供 --seats、WORLDSIM_LLM_BASE_URL 和模型凭据。使用 --help 查看参数。\n");
    process.exitCode = 1;
    return;
  }
  try {
    const seatData = z.record(z.string(), z.string().min(1)).safeParse(JSON.parse(await readFile(values.seats, "utf8")));
    const profileData = z.record(z.string(), z.strictObject({ role: z.string().min(1).max(200), objective: z.string().min(1).max(3000) }))
      .safeParse(values.profiles ? JSON.parse(await readFile(values.profiles, "utf8")) : {});
    if (!seatData.success || Object.hasOwn(seatData.data, "host") || !profileData.success) {
      process.stderr.write("请使用只包含席位编号与令牌的 JSON 及有效的角色配置。\n");
      process.exitCode = 1;
      return;
    }
    const apiKey = keyFile ? (await readFile(keyFile, "utf8")).trim() : process.env.WORLDSIM_LLM_API_KEY!.trim();
    const results = await runDecisionAgents({
      runtime: values.runtime, branch: values.branch, baseUrl, apiKey, memoryPath: values.memory,
      model: process.env.WORLDSIM_LLM_MODEL ?? "gpt-6.1-terra",
      timeoutMs: Number(values["timeout-ms"]), concurrency: Number(values.concurrency), dryRun: values["dry-run"],
    }, Object.entries(seatData.data).map(([id, token]) => ({ id, token, ...profileData.data[id] })));
    process.stdout.write(JSON.stringify(results, null, 2) + "\n");
    if (results.some(result => result.status === "failed")) process.exitCode = 1;
  } catch {
    // Parsing and network errors can include input data. Keep connection credentials out of diagnostics.
    process.stderr.write("决策席配置无效或本地文件无法读取。请核对地址、文件格式和数值参数。\n");
    process.exitCode = 1;
  }
}
