import { open, readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { RuntimeMcpClient, RuntimeMcpError, runtimeMcpUrl } from "./runtime-mcp-client.js";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    runtime: { type: "string", default: "http://127.0.0.1:4140/mcp" },
    credentials: { type: "string" },
    "credential-out": { type: "string" },
    list: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});

if (values.help) {
  process.stdout.write(
    "npm run gm:mcp -- [--runtime <MCP 地址>] [--credentials <本地主持凭证 JSON>] --list\n" +
    "npm run gm:mcp -- [--runtime <MCP 地址>] <工具名> ['{…}']\n" +
    "主持凭证也可通过 WORLDSIM_GM_TOKEN 提供。换绑和颁发令牌时用 --credential-out <新文件> 保存凭证。\n",
  );
} else {
  await run();
}

async function run() {
  const [tool, json] = positionals;
  try {
    if (positionals.length > 2 || (values.list ? tool !== undefined : !tool)) throw new Error("参数无效");
    const args = JSON.parse(json ?? "{}") as Record<string, unknown>;
    if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("参数须为对象");
    const token = values.credentials ? (JSON.parse(await readFile(values.credentials, "utf8")) as { host?: unknown })?.host :
      process.env.WORLDSIM_GM_TOKEN;
    if (typeof token !== "string" || !token.trim()) throw new Error("缺少主持凭证");
    const secret = tool === "bind_seat" ? "active_session_token" : tool === "grant_spectator" ? "token" : undefined;
    if (Boolean(secret) !== Boolean(values["credential-out"])) throw new Error("凭证输出路径无效");
    const client = new RuntimeMcpClient(runtimeMcpUrl(values.runtime), token, "worldsim-gm");
    try {
      const connectSignal = AbortSignal.timeout(60_000);
      await client.connect(connectSignal);
      const { tools } = await client.list(connectSignal);
      if (!tools.some(entry => entry.name === "get_frozen_submissions")) throw new RuntimeMcpError("tools/list", "ERR_SCOPE");
      if (values.list) {
        process.stdout.write(JSON.stringify(tools, null, 2) + "\n");
        return;
      }
      const credentialPath = values["credential-out"];
      const output = credentialPath ? await open(credentialPath, "wx", 0o600) : undefined;
      const callTimeoutMs = typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms) && args.timeout_ms >= 0
        ? Math.max(60_000, args.timeout_ms + 30_000)
        : 60_000;
      try {
        const result = await client.call<Record<string, unknown>>(
          tool!, args, AbortSignal.timeout(callTimeoutMs), callTimeoutMs,
        );
        if (secret && output) {
          const credential = result[secret];
          if (typeof credential !== "string") throw new RuntimeMcpError(tool!, "ERR_MCP_RESPONSE");
          await output.writeFile(tool === "bind_seat" && typeof result.inbox_token === "string" ?
            JSON.stringify({ active_session_token: credential, inbox_token: result.inbox_token }, null, 2) + "\n" : credential + "\n");
          delete result[secret];
          delete result.inbox_token;
        }
        process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      } finally {
        await output?.close();
      }
    } finally {
      await client.close();
    }
  } catch (error) {
    process.stderr.write(error instanceof RuntimeMcpError ? error.message + "\n" :
      "主持 MCP 调用失败。请核对地址、凭证、工具参数和输出路径。\n");
    process.exitCode = 1;
  }
}
