import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { once } from "node:events";
import { parseArgs } from "node:util";
import { createFileAgentContextProvider } from "@worldsim/decision-agent";
import { CampaignRuntime, createRuntimeServer, readMapSubstrate } from "@worldsim/runtime";
import { readBaseline } from "./baseline.mjs";
import { personOpening } from "./decision-people.mjs";
import { canonicalStateHash } from "@worldsim/core";

const { values } = parseArgs({
  options: {
    dir: { type: "string", default: ".local/default-1936" },
    port: { type: "string", default: "4140" },
    "workspace-dir": { type: "string" },
    "search-cache": { type: "string" },
    "ooc-feedback-file": { type: "string" },
  },
});
const directory = resolve(values.dir);
const port = Number(values.port);
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("运行时端口无效");
const { settings, world, date, profiles, provenance } = personOpening(await readBaseline());
const map = process.env.WORLDSIM_MAP_SUBSTRATE;
const mounted = map ? readMapSubstrate(map) : undefined;
if (mounted && mounted.substrate_id !== world.overlay?.substrate_id) throw new Error("底图与 default 剧本不匹配");
await mkdir(dirname(directory), { recursive: true });
await mkdir(directory, { mode: 0o700 });
const runtime = new CampaignRuntime(join(directory, "campaign.sqlite"), undefined, undefined, mounted);
const agentContext = createFileAgentContextProvider({
  workspaceBaseDir: resolve(values["workspace-dir"] ?? join(directory, "workspaces")),
  searchCacheDbPath: resolve(values["search-cache"] ?? join(directory, "web-research-cache.sqlite")),
  ...(values["ooc-feedback-file"] ? { oocFeedbackPath: resolve(values["ooc-feedback-file"]) } : {}),
});
try {
  const host = runtime.initialize(settings, world, date);
  await writeFile(join(directory, "credentials.json"), JSON.stringify({ host }) + "\n", { flag: "wx", mode: 0o600 });
  await writeFile(join(directory, "agent-profiles.json"), JSON.stringify(profiles, null, 2) + "\n", { flag: "wx" });
  const { server, close } = createRuntimeServer(runtime, {
    observerToken: runtime.grantSpectator(host),
    agentContext,
    allowObserverAgentContext: true,
    ...(mounted ? { substrate: mounted.substrate } : {}),
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  console.log(JSON.stringify({ scenario:"default",mcp:`http://127.0.0.1:${port}/mcp`,date,directory,
    source_sha256:provenance.state_sha256,opening_sha256:await canonicalStateHash(world) }));
  const shutdown = () => { void close().finally(() => { agentContext.close(); runtime.close(); }); };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
} catch (error) {
  agentContext.close();
  runtime.close();
  throw error;
}
