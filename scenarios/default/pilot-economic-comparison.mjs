import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { simulateTurn } from "@worldsim/core";

const [file, period = "1936-03-01"] = process.argv.slice(2);
if (!file) throw new Error("用法 node scenarios/default/pilot-economic-comparison.mjs 对局.sqlite [发布日]");
const db = new DatabaseSync(file, { readOnly: true });
let archive;
try {
  archive = db.prepare(`SELECT close.state_hash, close.preview_json, close.replay_input_json, close.snapshot_json AS result_snapshot, opening.snapshot_json
    FROM timeline_nodes close JOIN timeline_nodes opening ON opening.node_hash=close.parent_hash
    WHERE close.sim_date=? AND close.branch='main' AND close.preview_json IS NOT NULL ORDER BY close.rowid DESC LIMIT 1`).get(period);
} finally {
  db.close();
}
if (!archive) throw new Error("没有该发布日的已结算回合");
const opening = JSON.parse(archive.snapshot_json);
const recorded = JSON.parse(archive.preview_json);
if (recorded.archive_version === 2) recorded.snapshot = JSON.parse(archive.result_snapshot);
const options = JSON.parse(archive.replay_input_json);
const replay = await simulateTurn(opening, options);
assert.equal(replay.state_hash, archive.state_hash, "同开局、同原单重放必须还原实跑");
const control = await simulateTurn(opening, { ...options, commands: [] });
const locations = ["DE-SOUTH", "US-WEST", "FR-NORTH", "IT-CENTRAL", "CS-SLOVAKIA"];
const month0 = opening.economy_month ?? opening.tick * 3;
const sum = values => values.reduce((a, b) => a + b, 0);
const people = actor => sum(Object.values(actor.working_age_by_tier)) + actor.youth + actor.elderly_disabled;
const rounded = value => Number(value.toFixed(6));

function rows(run, id) {
  const { snapshot, period_reports: earlier } = run;
  const reports = [...earlier?.fiscal_reports ?? [], ...snapshot.fiscal_reports ?? []];
  const rates = [...earlier?.rate_history ?? [], ...snapshot.monetary?.rate_history ?? []];
  const actors = [...earlier?.sna_actor_logs ?? [], ...snapshot.sna_actor_logs];
  const breakdowns = [...earlier?.l1_breakdown_logs ?? [], ...snapshot.l1_breakdown_logs];
  const start = opening.market_zones[id];
  const now = snapshot.market_zones[id];
  assert.ok(start && now);
  const households = Object.values(opening.actors).filter(actor => actor.actor_type === "pop" && actor.market_zone_id === id);
  const householdIds = new Set(households.map(actor => actor.id));
  const weights = new Map();
  for (const pop of households) for (const basket of [pop.l1_per_capita, pop.l2_per_capita]) {
    for (const [good, qty] of Object.entries(basket)) weights.set(good, (weights.get(good) ?? 0) + people(pop) * qty);
  }
  const initialQuotes = opening.monetary?.rates ?? {};
  return Array.from({ length: options.months ?? 3 }, (_, index) => {
    const month = month0 + index + 1;
    const prices = now.price_history.at(index - (options.months ?? 3));
    const baseline = now.price_history[0] ?? start.prices;
    const ratios = Object.entries(prices).filter(([id, p]) => baseline[id] > 1e-9 && p > 1e-9)
      .map(([good, p]) => ({ good, price: p, ratio: p / baseline[good] }));
    const indexValue = sum(ratios.map(row => row.ratio)) / ratios.length;
    const fiscal = reports.find(row => row.country_id === start.country_id && row.month === month);
    const zone = fiscal.zone_satisfaction[id];
    assert.ok(Math.abs(zone.price_index - indexValue) < 0.000051, "价格指数须等于报价相对数的算术平均");
    const fx = rates.at(index - (options.months ?? 3))?.[now.currency];
    const fxRatio = fx && initialQuotes[now.currency]?.rate ? fx / initialQuotes[now.currency].rate : null;
    const marketRows = run.journal.filter(row => row.type === "flow" && row.month === month &&
      (row.from_zone === id || row.to_zone === id) && ["production", "consumption", "shipment", "arrival"].includes(row.category));
    const flowsByGood = {};
    for (const row of marketRows) {
      const good = flowsByGood[row.good] ??= {};
      good[row.category] = (good[row.category] ?? 0) + row.qty;
    }
    const l2 = new Map();
    for (const pop of households) for (const [good, perPerson] of Object.entries(pop.l2_per_capita)) {
      const consumed = sum(run.journal.filter(entry => entry.type === "flow" && entry.category === "consumption" &&
        entry.month === month && entry.reference === pop.id && entry.good === good).map(entry => entry.qty));
      const prior = l2.get(good) ?? { needed: 0, used: 0 };
      const needed = people(pop) * perPerson;
      const sharedNeed = people(pop) * (pop.l1_per_capita[good] ?? 0);
      prior.needed += needed;
      prior.used += Math.min(needed, Math.max(0, consumed - sharedNeed));
      l2.set(good, prior);
    }
    const householdLedger = actors.filter(row => row.month === month && householdIds.has(row.actor_id));
    const baselineBasket = sum([...weights].map(([good, weight]) => weight * (baseline[good] ?? 0)));
    return {
      month, currency: now.currency, quote_count: ratios.length, price_index: zone.price_index,
      top_relative_prices: ratios.sort((a, b) => b.ratio - a.ratio).slice(0, 5).map(row => ({ ...row, ratio: rounded(row.ratio) })),
      household_fixed_basket_index: baselineBasket ? rounded(sum([...weights].map(([good, weight]) => weight * (prices[good] ?? 0))) / baselineBasket) : null,
      fx_ratio_to_opening: fxRatio, l1: zone.l1_satisfaction, l2: zone.l2_satisfaction,
      l2_consumption: Object.fromEntries(l2),
      l1_shortages: breakdowns.filter(row => row.zone_id === id && row.month === month && row.shortage_cause !== "ok")
        .reduce((causes, row) => ({ ...causes, [row.shortage_cause]: (causes[row.shortage_cause] ?? 0) + 1 }), {}),
      flows_by_good: flowsByGood,
      household_wages: sum(householdLedger.map(row => row.wage_income)), opening_liquid: sum(householdLedger.map(row => row.opening_liquid)),
      closing_liquid: sum(householdLedger.map(row => row.closing_liquid)),
      goods_arrived: run.logistics.arrivals.filter(batch => batch.target_zone === id && batch.eta_tick === month).length,
    };
  });
}

console.log(JSON.stringify({
  period, same_opening: true, reproduced_actual_hash: replay.state_hash === recorded.state_hash,
  markets: locations.map(id => ({ id, actual: rows(recorded, id), control: rows(control, id) })),
  budget_checks: options.commands.filter(cmd => cmd.op_type === "UpdateBudgetLine" &&
    ["FR", "IT", "AT", "DE"].includes(cmd.authority_claim.target_id)).map(cmd => {
    const fact = recorded.receipts.find(row => row.cmd_id === cmd.cmd_id);
    return { country: cmd.authority_claim.target_id, actor: cmd.authority_claim.actor_id,
      currency: opening.actors[cmd.authority_claim.actor_id]?.currency, payload: cmd.payload, fact };
  }),
}, null, 2));
