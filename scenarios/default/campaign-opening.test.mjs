import {compactWorld} from "@worldsim/core";
import test from "node:test";
import assert from "node:assert/strict";
import { CampaignRuntime } from "@worldsim/runtime";
import { campaign } from "./campaign-opening.mjs";
import { crisis } from "./trial-opening.mjs";

test("独立剧本 16 个行政首脑、首府、估计与未知、关系保密和接续", async (t) => {
  const {
    opening: { world, settings, date },
    coverage,
  } = await campaign();
  assert.equal(coverage.length, 16);
  assert.equal(
    coverage.reduce((n, c) => n + c.capitals, 0),
    1851,
  );
  assert.equal(
    coverage.reduce((n, c) => n + c.tiles, 0),
    13181,
  );
  const runtime = new CampaignRuntime(":memory:");
  t.after(() => runtime.close());
  const host = runtime.initialize(settings, compactWorld(world), date);
  const plan = { branch: "main", base: runtime.worldView(host, "main").node_hash, until: date, events: [crisis] };
  const p = await runtime.previewHistory(host, plan);
  await runtime.commitHistory(host, plan, p.digest);
  const seats = runtime.querySeatIdentities(host, "main").seats;
  const active = seats.filter((s) => s.mode === "ai_agent" && s.seat_id.startsWith("government:"));
  assert.equal(new Set(active.map((s) => s.country)).size, 16);
  const map = runtime.atlasView(host, "main").map;
  assert.equal(map.relations.length, 2);
  assert.equal(runtime.atlasView(runtime.grantSpectator(host), "main").map.relations, undefined);
  for (const region of Object.values(map.regions))
    assert.equal(map.provinces[region.capital].stat_region_id, region.id);
  for (const f of Object.values(world.military_forces)) {
    assert.ok(Object.values(f.formation.actual.nodes).some((n) => n.echelon === "营"));
    assert.equal(f.formation.ideal.nodes.root.personnel.value, null);
    assert.equal(f.formation.actual.nodes.root.equipment_coverage, "unknown");
  }
  const copy = new CampaignRuntime(":memory:");
  t.after(() => copy.close());
  const key = copy.importNode(runtime.exportNode(host, "main"));
  assert.equal(copy.worldView(key, "main").state_hash, p.state);
});
