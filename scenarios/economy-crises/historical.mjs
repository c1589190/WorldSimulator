import assert from "node:assert/strict";
import { readBaseline } from "../major-powers-1936/baseline.mjs";
import { runComparison } from "./campaign.mjs";

export async function verifyHistoricalEconomy(periods = 12) {
  const baseline = await readBaseline();
  const industries = [];
  const construction = [];
  for (const unit of Object.values(baseline.world.units)) {
    const actor = baseline.world.actors[unit.operator_id];
    const recipe = baseline.world.recipes[unit.active_recipe_id];
    const good = Object.keys(recipe.flow_outputs)[0];
    if (actor.org_kind !== "enterprise" || !good) continue;
    industries.push({ actor_id: actor.id, industry_id: good });
    const asset = baseline.world.funds[unit.bound_fund_ids[0]];
    const cost = asset.valuation_per_unit * recipe.fund_per_scale * 3;
    if (cost > 0 && good !== "steel") construction.push({ unit_id: unit.id, terms: {
      contractor: `${unit.market_zone_id}/carrier`, material_per_capacity: { steel: recipe.fund_per_scale * 0.5 },
      cost_per_capacity: cost, months: 3, scale_fraction: 0.1, maintenance_per_capacity: cost * 0.01, term_months: 18,
      work_per_capacity: 0.15, construction_wage: Math.max(0.01, unit.labor_bindings[0]?.wage_per_hour ?? 0.01),
    } });
  }
  const amendment = { kind: "dynamic_economy", source: "英美法德 1936 冻结基线与月度换算口径",
    reason: "保留账户、产权及初始存量，登记已有的产业聚合。钢材投入、承建及固定成本使用场景估计。", industries, construction };
  const summarize = (preview, date, settlement_ms) => ({
    date, state: preview.state_hash, candidates_examined: preview.logistics.candidates_examined,
    settlement_ms, monthly_hashes: preview.months.map(month => month.state_hash),
    actors: Object.keys(preview.snapshot.actors).length,
    active_batches: Object.values(preview.snapshot.funds).filter(fund => fund.batch_unit_id && fund.capacity > 0).length,
    sale_volume: preview.markets.reduce((quantity, row) => quantity + row.volume, 0),
    international: preview.logistics.dispatches.filter(row =>
      baseline.world.market_zones[row.origin_zone].country_id !== baseline.world.market_zones[row.target_zone].country_id).length,
    rates: Object.fromEntries(Object.entries(preview.snapshot.monetary.rates).map(([code, value]) => [code, value.rate])),
  });
  const { stressed, control, stressedReplayMs, controlReplayMs, amendmentHash } = await runComparison(baseline.world, baseline.date, periods,
    { policies: { fx_market: { regime: "floating" } } }, { policies: { fx_market: { regime: "fixed" } } },
    { monthsPerTurn: 3, rulesVersion: "dynamic-market-v2", settings: baseline.settings, amendment, summarize, timeout: 300_000 });
  assert.equal(stressed.length, periods);
  assert.equal(control.length, periods);
  assert.ok(stressed.some(row => row.international > 0));
  assert.ok(control.some(row => row.international > 0));
  return { opening: baseline.provenance.state_sha256, migrated: amendmentHash, industries: industries.length,
    floating_replay_ms: stressedReplayMs, fixed_replay_ms: controlReplayMs, floating: stressed, fixed: control };
}
