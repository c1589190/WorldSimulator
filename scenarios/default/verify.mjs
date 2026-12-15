import assert from "node:assert/strict";
import { once } from "node:events";
import { CampaignRuntime, RuntimeMcpClient, createRuntimeServer, runtimeMcpUrl } from "@worldsim/runtime";
import { canonicalStateHash, simulateTurn } from "@worldsim/core";
import { readBaseline, packageOpening } from "./baseline.mjs";
import evidence from "./evidence.json" with { type: "json" };
import { historicalGoods } from "./calibration.mjs";
import { gmManagedCountries } from "./politics.mjs";
import { defaultOpening } from "./scenario.mjs";

const baseline = await readBaseline();
assert.deepEqual(baseline, await packageOpening(defaultOpening()), "提交的 default 初始档与剧本不一致");
const { date, settings, world } = baseline;
const total = (items, get) => items.reduce((sum, item) => sum + get(item), 0);
const countryCounts = {};

const { province_controls: controls, stat_regions: regions, transport_link_bindings: bindings } = world.overlay;
const provinces = new Map(settings.topology.provinces.map(province => [province.id, province]));
for (const state of [495, 567, 1782, 1788, 2714]) {
  const expectedMarket = state === 2714 ? "DE-NORTH" : "DE-SOUTH";
  const ids = regions[`DE/state/${state}`].province_ids;
  assert.ok(ids.length > 1);
  for (const id of ids) assert.equal(controls[id].market_zone_id, expectedMarket, `德国统计区 ${state} 的省份 ${id} 划区不符`);
}
for (const id of [13586, 13620]) {
  assert.equal(controls[id].stat_region_id, "DE/state/1788");
  assert.ok(provinces.get(20793).neighbor_ids.includes(id), `贝希特斯加登缺少邻接 ${id}`);
}
for (const id of [7715, 8755, 10998, 19617, 19934, 19936, 20101, 20467]) {
  assert.equal(controls[id], undefined, `开局待考或剧本范围外地块 ${id} 被占用`);
}
for (const [market, anchor] of [["DE-SOUTH", 3476], ["DE-WEST", 5650]]) {
  const forward = bindings[`DE-NORTH->${market}`];
  const reverse = bindings[`${market}->DE-NORTH`];
  const chain = forward.province_chain;
  assert.equal(chain[0], 6184);
  assert.equal(chain.at(-1), anchor);
  assert.deepEqual(reverse.province_chain, [...chain].reverse());
  for (const [offset, id] of chain.entries()) {
    assert.equal(controls[id].controller_id, "DE", `国内运输线经过其他国家地块 ${id}`);
    if (offset > 0) assert.ok(provinces.get(chain[offset - 1]).neighbor_ids.includes(id), `国内运输线断开于 ${id}`);
  }
}

for (const [country, row] of Object.entries(evidence.countries)) {
  const pops = Object.values(world.actors).filter(actor => actor.country_id === country && actor.actor_type === "pop");
  assert.equal(
    total(pops, pop => pop.youth + pop.elderly_disabled + total(Object.values(pop.working_age_by_tier), n => n)),
    row.population.value,
    country + " 人口对账失败",
  );
  const forces = Object.values(world.military_forces).filter(force => force.country_id === country);
  for (const force of forces) {
    assert.ok(force.formation?.actual,force.id+" 缺实编");
    assert.ok(Object.values(world.government.countries[country].powers).some(p => p.role==="command" && p.subject===force.id));
    assert.equal(world.mandates["service/move/"+force.id].target_ref,force.id);
  }
  assert.equal(total(forces, force => force.headcount), row.defense.personnel.value, country + " 兵力对账失败");
  assert.equal(total(pops, pop => pop.alloc_military.T0), row.defense.personnel.value, country + " 军役人口划拨对账失败");
  const production = Object.values(world.units).filter(unit => unit.country_id === country);
  for (const good of historicalGoods) {
    const annualized = 4 * total(production, unit => world.recipes[unit.active_recipe_id].flow_outputs[good]
      ? total(unit.bound_fund_ids, id => world.funds[id].capacity)
      : 0);
    assert.ok(Math.abs(annualized - row.production[good].value) < 1e-6, `${country}/${good}: ${annualized} vs ${row.production[good].value}`);
  }
  const government = world.government.countries[country];
  assert.ok(government, country + " 缺少政府编制");
  assert.ok(world.state_economy?.[country], country + " 缺少 state_economy 制度配置");
  const lower = world.politics.chambers[country + "/lower"];
  const senate = world.politics.chambers[country + "/upper"];
  assert.ok(lower, country + " 缺少下院/单院");
  if (country !== "BE") {
    assert.equal(total(Object.values(world.politics.seats), seat => Number(seat.chamber === lower.id)), lower.capacity);
  }
  countryCounts[country] = {
    people: row.population.value,
    currency: country === "DE" ? "RM" : row.currency,
    military_personnel: row.defense.personnel.value,
    cohorts: pops.length,
    lower_house_capacity: lower.capacity,
    ...(senate ? { upper_house_capacity: senate.capacity } : {}),
    departments: Object.keys(government.nodes).length,
    procedures: Object.keys(government.procedures).length,
  };
}

// 1. Verify GM MCP fixed-v1 two-quarter simulation & deterministic replay
const runtime = new CampaignRuntime(":memory:");
const token = runtime.initialize(settings, world, date);
const { server, close } = createRuntimeServer(runtime);
server.listen(0, "127.0.0.1");
await once(server, "listening");
const gm = new RuntimeMcpClient(runtimeMcpUrl("http://127.0.0.1:" + server.address().port), token, "default-verify");
const branch = "verification";
const quarters = [];
try {
  await gm.connect();
  const map = await gm.call("query_map", { branch: "main" });
  assert.equal(Object.keys(map.provinces).length, Object.keys(world.overlay.province_controls).length);
  assert.equal(Object.keys(map.markets).length, Object.keys(world.market_zones).length);
  assert.deepEqual(new Set(map.forces.map(force => force.country_id)), new Set(Object.keys(evidence.countries)));
  const [opening] = await gm.call("list_timeline", {});
  await gm.call("fork_branch", { branch, from_node: opening.node_hash });
  for (let quarter = 1; quarter <= 2; quarter++) {
    const { round_id } = await gm.call("gm_prepare_round", { branch, seat_ids: [] });
    await gm.call("gm_lock_round_base", { round_id });
    await gm.call("gm_open_intake", { round_id, deadline: new Date(Date.now() + 60000).toISOString() });
    await gm.call("freeze_round", { branch });
    const frozen = await gm.call("get_frozen_submissions", { branch });
    const result = await gm.call("simulate_turn", {
      bundle: {
        ...frozen.anchor,
        bundle_id: "default/verify/" + quarter,
        rules_version: "fixed-v1",
        gm_mode: "human",
        frozen_submission_hashes: [],
        loaded_skills: [],
        rulings: [],
        commands: [],
      },
    });
    assert.equal(result.kind, "valid", JSON.stringify(result).slice(0, 1200));
    const committed = await gm.call("commit_turn", { branch, bundle_digest: result.bundle_digest });
    const crossings = result.preview.logistics.dispatches.filter(batch =>
      world.market_zones[batch.origin_zone].country_id !== world.market_zones[batch.target_zone].country_id);
    const payments = result.preview.logistics.settlements.flatMap(row => row.payments);
    quarters.push({
      node: committed.node_hash,
      date: committed.sim_date,
      state_sha256: await canonicalStateHash(committed.snapshot),
      international_shipments: crossings.length,
      shipment_volume: Number(total(crossings, batch => batch.qty).toFixed(2)),
      converted_payments: payments.filter(row => row.conversions.length > 0).length,
    });
  }
  const replay = await gm.call("verify_replay", { branch });
  assert.equal(replay.at(-1).node_hash, quarters.at(-1).node);
  const referenceChain = await gm.call("verify_replay", { branch: "main" });
  assert.deepEqual(referenceChain.map(node => node.node_hash), [opening.node_hash]);
  assert.equal(quarters.at(-1).date, "1936-07-01");
  assert.ok(quarters.some(quarter => quarter.international_shipments > 0), "没有跨国货流");
  assert.ok(quarters.some(quarter => quarter.converted_payments > 0), "没有跨币种结算");
} finally {
  await gm.close();
  await close();
  runtime.close();
}

// 2. Verify dynamic-market-v2 (3 monthly steps with persistent state_economy & strict SFC conservation)
const dynamicOptions = {
  economy_version: "dynamic-market-v2",
  start_date: date,
  months: 3,
};
const dynPreview = await simulateTurn(world, dynamicOptions);
const recordedPreview = await simulateTurn(world, { ...dynamicOptions, transport_record_version: 2, recordRouteFlows: true });
assert.ok(Array.isArray(recordedPreview.logistics.transport_operations));
assert.deepEqual(recordedPreview.conservation, dynPreview.conservation);
assert.deepEqual(recordedPreview.accounts, dynPreview.accounts);
assert.deepEqual(recordedPreview.journal, dynPreview.journal);
for (const month of dynPreview.months) {
  for (const metric of ["base_cash_err", "flow_err", "contract_err", "net_fin_err", "actor_cf_err", "pool_gap"]) {
    assert.ok(Math.abs(month.conservation[metric] ?? 0) < 1e-5, `dynamic ${month.date} ${metric}=${month.conservation[metric]}`);
  }
}
assert.equal(
  dynPreview.snapshot.fiscal_reports?.length,
  Object.keys(evidence.countries).length * 3,
  `应生成全部 ${Object.keys(evidence.countries).length} 国 3 个月共 ${Object.keys(evidence.countries).length * 3} 条财政报告`,
);
for (const country of Object.keys(evidence.countries)) {
  const countryProfiles = Object.keys(baseline.profiles).filter(
    k => k.startsWith(`government:${country}/`) || k.startsWith(`actor:${country}/`),
  );
  if (gmManagedCountries.has(country)) {
    assert.equal(countryProfiles.length, 0, `${country} 为 GM 代管国家，不应存在 AI 决策席位档案`);
  } else {
    const execSeat = countryProfiles.find(k => k.startsWith(`government:${country}/${country}/`));
    assert.ok(execSeat, `${country} 缺少行政决策人档案`);
  }
  assert.ok(
    Object.values(world.mandates).some(m => m.id.startsWith(`econ/${country}/set_` ) || m.id.startsWith(`econ/${country}/policy_rate`)),
    `${country} 缺少经济政策授权`,
  );
}

console.log(JSON.stringify({
  scenario: "default",
  opening: baseline.provenance.state_sha256,
  countries: countryCounts,
  gm_managed_countries: [...gmManagedCountries].sort(),
  currencies: Object.keys(world.monetary.currencies),
  markets: Object.keys(world.market_zones).length,
  provinces: Object.keys(world.overlay.province_controls).length,
  production_units: Object.keys(world.units).length,
  transport_links: Object.keys(world.transport_links).length,
  decision_profiles: Object.keys(baseline.profiles).length,
  fixed_v1_quarters: quarters,
  dynamic_v2_months: dynPreview.months.map(m => ({ date: m.date, state_hash: m.state_hash })),
  fiscal_reports_count: dynPreview.snapshot.fiscal_reports.length,
  replay: "verified",
}, null, 2));
