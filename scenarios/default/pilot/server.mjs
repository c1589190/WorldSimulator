import { join } from "node:path";
import { createFileAgentContextProvider } from "@worldsim/decision-agent";
import { createRuntimeServer, CampaignRuntime, readMapSubstrate } from "@worldsim/runtime";
import { policy, directory, port } from "./config.mjs";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { installedSubstrate } from "../scenario-studio.mjs";
import { once } from "node:events";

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

export { runServeOnly, existingOpening, createPilotContextProvider, openPilotRuntimeServer };
