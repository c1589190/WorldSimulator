import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { CampaignRuntime, createRuntimeServer } from "@worldsim/runtime";
import { openBenelux } from "./scenario.mjs";

const { values } = parseArgs({ options: {
  dir: { type: "string", default: ".local/benelux-1936" },
  map: { type: "string", default: "local_maps/compiled/europe/substrate.json" },
  history: { type: "string", default: "../WorldSimulator_old/runtime/scenario-1936/dsh-research" },
  port: { type: "string", default: "4142" },
  currencies: { type: "boolean", default: false },
  "population-demo": { type: "boolean", default: false },
} });
const port = Number(values.port);
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("运行时端口无效");
const { world, settings, profiles, estate } = await openBenelux(values.map, values.history, { populationDemo: values["population-demo"], currencies: values.currencies });
const directory = resolve(values.dir);
await mkdir(dirname(directory), { recursive: true });
await mkdir(directory, { mode: 0o700 });
const runtime = new CampaignRuntime(join(directory, "campaign.sqlite"));
try {
  const host = runtime.initialize(settings, world, "1936-01-01");
  await writeFile(join(directory, "credentials.json"), JSON.stringify({ host }) + "\n", { flag: "wx", mode: 0o600 });
  await writeFile(join(directory, "agent-profiles.json"), JSON.stringify(profiles, null, 2) + "\n", { flag: "wx" });
  await writeFile(join(directory, "opening-evidence.json"), JSON.stringify(estate, null, 2) + "\n", { flag: "wx" });
  const { server, close } = createRuntimeServer(runtime, { observerToken: runtime.grantSpectator(host) });
  server.listen(port, "127.0.0.1", () => console.log(JSON.stringify({ mcp: `http://127.0.0.1:${port}/mcp`, directory, ...estate })));
  const shutdown = () => { void close().finally(() => runtime.close()); };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
} catch (error) {
  runtime.close();
  throw error;
}
