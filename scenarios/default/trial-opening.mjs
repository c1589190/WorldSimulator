import { CampaignRuntime } from "@worldsim/runtime";
import { compactWorld } from "@worldsim/core";
import { readBaseline } from "./baseline.mjs";
import { personOpening } from "./decision-people.mjs";
import { writeWorldNode } from "./world-node.mjs";
import { pathToFileURL } from "node:url";

export async function prepareOpening({ world, settings, date }, directory, events) {
  const runtime = new CampaignRuntime(":memory:");
  try {
    const host = runtime.initialize(
      { ...settings, economy_rules_version: "dynamic-market-v2", months_per_turn: 1 },
      compactWorld(world),
      date,
    );
    const plan = { branch: "main", base: runtime.worldView(host, "main").node_hash, until: date, events };
    const preview = await runtime.previewHistory(host, plan);
    await runtime.commitHistory(host, plan, preview.digest);
    runtime.atlasView(host, "main");
    return await writeWorldNode(directory, runtime, host);
  } finally {
    runtime.close();
  }
}
export const crisis = {
  id: "crisis",
  title: "架空欧洲危机",
  description: "假设欧洲危机提前爆发，各政府独立决定是否谋求停火。",
  participants: ["DE", "FR", "PL"],
  locations: [],
  at: "1936-01-01",
  changes: ["PL", "FR"].map((b) => ({
    kind: "relation",
    a: "DE",
    b,
    type: "war",
    active: true,
    directional: false,
  })),
};
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  console.log(await prepareOpening(personOpening(await readBaseline()), process.argv[2], [crisis]));
