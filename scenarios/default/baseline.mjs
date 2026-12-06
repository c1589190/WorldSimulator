import assert from "node:assert/strict";
import { canonicalStateHash, hashCanonicalJson } from "@worldsim/core";
import { readFile } from "node:fs/promises";
import evidence from "./evidence.json" with { type: "json" };
import geography from "./geography.json" with { type: "json" };

export const baselineFile = new URL("baseline.json", import.meta.url);

export async function packageOpening(opening) {
  return {
    format: "worldsim-opening/1",
    scenario: "default",
    ...opening,
    provenance: {
      evidence_sha256: await hashCanonicalJson(evidence),
      geography_sha256: await hashCanonicalJson(geography),
      settings_sha256: await hashCanonicalJson(opening.settings),
      profiles_sha256: await hashCanonicalJson(opening.profiles),
      state_sha256: await canonicalStateHash(opening.world),
    },
  };
}

export async function readBaseline() {
  const data = JSON.parse(await readFile(baselineFile, "utf8"));
  const { date, settings, world, profiles } = data;
  assert.equal(date, evidence.as_of);
  assert.equal(world.tick, 0);
  assert.deepEqual(data, await packageOpening({ date, settings, world, profiles }), "default 初始档来源或数据摘要不符");
  return data;
}
