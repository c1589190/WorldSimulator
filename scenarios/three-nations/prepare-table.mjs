import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { CampaignRuntime } from "@worldsim/runtime";
import { preparePilot } from "./workflow.mjs";

const path = resolve(process.argv[2] ?? ".local/three-nations-table.sqlite");
await mkdir(dirname(path), { recursive: true });
const runtime = new CampaignRuntime(path);
try {
  const { host, seats, baseline_hash, node_hash } = await preparePilot(runtime);
  console.log(JSON.stringify({ database: path, baseline_hash, node_hash, host, seats }, null, 2));
} finally {
  runtime.close();
}
