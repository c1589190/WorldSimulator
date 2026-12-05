import assert from "node:assert/strict";
import { once } from "node:events";
import { CampaignRuntime, RuntimeMcpClient, createRuntimeServer, runtimeMcpUrl } from "@worldsim/runtime";
import { canonicalStateHash } from "@worldsim/core";
import { readBaseline, packageOpening } from "./baseline.mjs";
import evidence from "./evidence.json" with { type: "json" };
import { historicalGoods } from "./calibration.mjs";
import { majorPowersOpening } from "./scenario.mjs";

const baseline = await readBaseline();
assert.deepEqual(baseline, await packageOpening(majorPowersOpening()), "提交的初始档与剧本不一致");
const { date, settings, world } = baseline;
const total = (items, get) => items.reduce((sum, item) => sum + get(item), 0);
const countryCounts = {};
for (const [country, row] of Object.entries(evidence.countries)) {
  const pops = Object.values(world.actors).filter(actor => actor.country_id === country && actor.actor_type === "pop");
  assert.equal(total(pops, pop => pop.youth + pop.elderly_disabled + total(Object.values(pop.working_age_by_tier), n => n)),
    row.population.value);
  const forces = Object.values(world.military_forces).filter(force => force.country_id === country);
  assert.equal(total(forces, force => force.headcount), row.defense.personnel.value);
  assert.equal(total(pops, pop => pop.alloc_military.T0), row.defense.personnel.value);
  const production = Object.values(world.units).filter(unit => unit.country_id === country);
  for (const good of historicalGoods) {
    const annualized = 4 * total(production, unit => world.recipes[unit.active_recipe_id].flow_outputs[good] ?
      total(unit.bound_fund_ids, id => world.funds[id].capacity) : 0);
    assert.ok(Math.abs(annualized - row.production[good].value) < 1e-6, country + "/" + good);
  }
  const government = world.government.countries[country];
  const senate = world.politics.chambers[country + "/upper"];
  const lower = world.politics.chambers[country + "/lower"];
  assert.equal(total(Object.values(world.politics.seats), seat => Number(seat.chamber === lower.id)), lower.capacity);
  countryCounts[country] = { people: row.population.value, military_personnel: row.defense.personnel.value, cohorts: pops.length,
    lower_house: lower.capacity, ...(senate && { senate: senate.capacity }),
    departments: Object.keys(government.nodes).length };
}

const runtime = new CampaignRuntime(":memory:");
const token = runtime.initialize(settings, world, date);
const { server, close } = createRuntimeServer(runtime);
server.listen(0, "127.0.0.1");
await once(server, "listening");
const gm = new RuntimeMcpClient(runtimeMcpUrl("http://127.0.0.1:" + server.address().port), token, "major-powers-1936-verify");
const branch = "verification";
const quarters = [];
try {
  await gm.connect();
  const map = await gm.call("query_map", { branch: "main" });
  assert.equal(Object.keys(map.provinces).length, Object.keys(world.overlay.province_controls).length);
  assert.equal(Object.keys(map.markets).length, 13);
  assert.deepEqual(new Set(map.forces.map(force => force.country_id)), new Set(Object.keys(evidence.countries)));
  const [opening] = await gm.call("list_timeline", {});
  await gm.call("fork_branch", { branch, from_node: opening.node_hash });
  for (let quarter = 1; quarter <= 2; quarter++) {
    const { round_id } = await gm.call("gm_prepare_round", { branch, seat_ids: [] });
    await gm.call("gm_lock_round_base", { round_id });
    await gm.call("gm_open_intake", { round_id, deadline: new Date(Date.now() + 60000).toISOString() });
    await gm.call("freeze_round", { branch });
    const frozen = await gm.call("get_frozen_submissions", { branch });
    const result = await gm.call("simulate_turn", { bundle: { ...frozen.anchor, bundle_id: "major-powers/verify/" + quarter,
      rules_version: "fixed-v1", gm_mode: "human", frozen_submission_hashes: [], loaded_skills: [], rulings: [], commands: [] } });
    assert.equal(result.kind, "valid", JSON.stringify(result).slice(0, 1200));
    const committed = await gm.call("commit_turn", { branch, bundle_digest: result.bundle_digest });
    const crossings = result.preview.logistics.dispatches.filter(batch =>
      world.market_zones[batch.origin_zone].country_id !== world.market_zones[batch.target_zone].country_id);
    const payments = result.preview.logistics.settlements.flatMap(row => row.payments);
    quarters.push({ node: committed.node_hash, date: committed.sim_date, state_sha256: await canonicalStateHash(committed.snapshot),
      international_shipments: crossings.length, shipment_volume: total(crossings, batch => batch.qty),
      converted_payments: payments.filter(row => row.conversions.length > 0).length });
  }
  const replay = await gm.call("verify_replay", { branch });
  assert.equal(replay.at(-1).node_hash, quarters.at(-1).node);
  const referenceChain = await gm.call("verify_replay", { branch: "main" });
  assert.deepEqual(referenceChain.map(node => node.node_hash), [opening.node_hash]);
  assert.equal(quarters.at(-1).date, "1936-07-01");
  assert.ok(quarters.some(quarter => quarter.international_shipments > 0), "没有跨国货流");
  assert.ok(quarters.some(quarter => quarter.converted_payments > 0), "没有跨币种结算");
  console.log(JSON.stringify({ opening: baseline.provenance.state_sha256, countries: countryCounts,
    markets: Object.keys(world.market_zones).length, provinces: Object.keys(world.overlay.province_controls).length,
    production_units: Object.keys(world.units).length, decision_profiles: Object.keys(baseline.profiles).length,
    quarters, replay: "verified" }, null, 2));
} finally {
  await gm.close();
  await close();
  runtime.close();
}
