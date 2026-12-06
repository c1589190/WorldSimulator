import { readFileSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CanonicalWorldSnapshot } from "@worldsim/core";
import type { CampaignSettings, WorkbenchMeasurements } from "./contracts.js";
import { createRuntimeServer } from "./http.js";
import { createMcpServer } from "./mcp.js";
import { CampaignRuntime } from "./service.js";
import { readMapSubstrate } from "./map-substrate.js";

function readJson<T>(file: string): T { return JSON.parse(readFileSync(file, "utf8")) as T; }

const [mode, db, first, second, third] = process.argv.slice(2);
if (!db) throw new Error("请指定 SQLite 存档路径");
const measures = process.env.WORLDSIM_WORKBENCH_MEASUREMENTS;
const map = process.env.WORLDSIM_MAP_SUBSTRATE;
const mounted = map && (mode === "serve" || mode === "mcp") ? readMapSubstrate(map) : undefined;
const runtime = new CampaignRuntime(db, undefined, measures ? readJson<WorkbenchMeasurements>(measures) : undefined, mounted);
switch (mode) {
  case "init":
    if (!first || !second || !third) throw new Error("需要剧本设置、期初快照和模拟日期");
    process.stdout.write(runtime.initialize(readJson<CampaignSettings>(first), readJson<CanonicalWorldSnapshot>(second), third) + "\n");
    runtime.close();
    break;
  case "mcp": {
    const token = process.env.WORLDSIM_TOKEN;
    const server = createMcpServer(runtime, token ? { role: runtime.credentialRole(token), token } : { role: "seat" });
    server.server.onclose = () => runtime.close();
    await server.connect(new StdioServerTransport());
    break;
  }
  case "serve": {
    const port = Number(first ?? 4140);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("端口无效");
    const origins = process.env.WORLDSIM_HTTP_ORIGINS?.split(",").map(value => value.trim()).filter(Boolean) ?? [];
    const credentials = process.env.WORLDSIM_OBSERVE_CREDENTIALS;
    const observer = credentials ? runtime.grantSpectator(readJson<{ host: string }>(credentials).host) : undefined;
    const { server, close } = createRuntimeServer(runtime, {
      origins, ...(mounted ? { substrate: mounted.substrate } : {}), ...(observer ? { observerToken: observer } : {}),
    });
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      if (address && typeof address !== "string") process.stderr.write("WorldSimulator http://127.0.0.1:" + address.port + "\n");
    });
    const shutdown = () => { void close().finally(() => runtime.close()); };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    break;
  }
  default:
    runtime.close();
    throw new Error("可用命令为 init、mcp 或 serve");
}
