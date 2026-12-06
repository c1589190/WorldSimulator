import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { once } from "node:events";
import { parseArgs } from "node:util";
import { CampaignRuntime, createRuntimeServer, readMapSubstrate } from "@worldsim/runtime";
import { readBaseline } from "./baseline.mjs";

const { values } = parseArgs({
  options: {
    dir: { type: "string", default: ".local/default-1936" },
    port: { type: "string", default: "4140" },
  },
});
const directory = resolve(values.dir);
const port = Number(values.port);
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("运行时端口无效");
const { settings, world, date, profiles, provenance } = await readBaseline();
const map = process.env.WORLDSIM_MAP_SUBSTRATE;
const mounted = map ? readMapSubstrate(map) : undefined;
if (mounted && mounted.substrate_id !== world.overlay?.substrate_id) throw new Error("底图与 default 剧本不匹配");
await mkdir(dirname(directory), { recursive: true });
await mkdir(directory, { mode: 0o700 });
const runtime = new CampaignRuntime(join(directory, "campaign.sqlite"), undefined, undefined, mounted);
try {
  const host = runtime.initialize(settings, world, date);
  await writeFile(join(directory, "credentials.json"), JSON.stringify({ host }) + "\n", { flag: "wx", mode: 0o600 });
  await writeFile(join(directory, "agent-profiles.json"), JSON.stringify(profiles, null, 2) + "\n", { flag: "wx" });
  const { server, close } = createRuntimeServer(runtime, { observerToken: runtime.grantSpectator(host),
    ...(mounted ? { substrate: mounted.substrate } : {}) });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  console.log(JSON.stringify({ scenario: "default", mcp: `http://127.0.0.1:${port}/mcp`, date, directory, opening_sha256: provenance.state_sha256 }));
  const shutdown = () => { void close().finally(() => runtime.close()); };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
} catch (error) {
  runtime.close();
  throw error;
}
