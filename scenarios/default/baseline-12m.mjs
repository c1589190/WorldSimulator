import assert from "node:assert/strict";
import { simulateTurn } from "@worldsim/core";
import { readBaseline } from "./baseline.mjs";
import evidence from "./evidence.json" with { type: "json" };

function addMonths(isoDate, offset) {
  const value = new Date(isoDate + "T00:00:00Z");
  value.setUTCMonth(value.getUTCMonth() + offset, 1);
  return value.toISOString().slice(0, 10);
}

function round(n, digits = 4) {
  return Number((n ?? 0).toFixed(digits));
}

const { date, world } = await readBaseline();
const transportRecordVersion = process.argv.includes("--transport-v2") ? 2 : 1;
const countryIds = Object.keys(evidence.countries);

const opening = {};
for (const country of countryIds) {
  const currency = country === "DE" ? "RM" : evidence.countries[country].currency;
  const treasuryId = world.state_economy[country].tax_code.treasury_id;
  opening[country] = {
    currency,
    openingFx: world.monetary.rates[currency].rate,
    treasuryId,
    openingTreasuryCash: world.actors[treasuryId].cash,
  };
}

let current = world;
let maxConservationErr = 0;
const internationalDispatchesByMonth = [];

const history = Object.fromEntries(countryIds.map(country => [country, {
  fx: [opening[country].openingFx],
  treasuryCash: [opening[country].openingTreasuryCash],
  fiscal: [],
  minPopL1: [],
  maxPopUnrest: [],
  outputs: [],
  bottlenecksM12: {},
}]));

const coreMetrics = new Set(["base_cash_err", "flow_err", "contract_err", "net_fin_err", "actor_cf_err", "pool_gap"]);

function assertConservation(conservation, label) {
  for (const [key, val] of Object.entries(conservation ?? {})) {
    if (coreMetrics.has(key) || key.startsWith("cash_err/")) {
      const absErr = Math.abs(val ?? 0);
      assert.ok(absErr < 1e-5, `${label} ${key}=${val}`);
      if (absErr > maxConservationErr) maxConservationErr = absErr;
    }
  }
}

for (let m = 0; m < 12; m++) {
  const preview = await simulateTurn(current, {
    economy_version: "dynamic-market-v2",
    start_date: addMonths(date, m),
    months: 1,
    transport_record_version: transportRecordVersion,
    fiscal_accounting_version: 2,
  });
  assertConservation(preview.conservation, `month ${m + 1}`);
  for (const entry of preview.months ?? []) {
    assertConservation(entry.conservation, `month ${m + 1} (${entry.date})`);
  }
  current = preview.snapshot;

  const intlCount = (preview.logistics?.dispatches ?? []).filter(batch => {
    const o = current.market_zones[batch.origin_zone]?.country_id;
    const t = current.market_zones[batch.target_zone]?.country_id;
    return o && t && o !== t;
  }).length;
  internationalDispatchesByMonth.push(intlCount);

  for (const country of countryIds) {
    const info = opening[country];
    const h = history[country];
    h.fx.push(current.monetary.rates[info.currency].rate);
    h.treasuryCash.push(current.actors[info.treasuryId].cash);

    const fiscalRow = (current.fiscal_reports ?? []).find(
      row => row.month === m + 1 && row.country_id === country,
    );
    assert.ok(fiscalRow, `缺少 ${country} 第 ${m + 1} 月财政报告`);
    h.fiscal.push(fiscalRow);

    const pops = Object.values(current.actors).filter(
      a => a.country_id === country && a.actor_type === "pop",
    );
    let minL1 = Infinity;
    let maxUnrest = 0;
    for (const pop of pops) {
      if ((pop.l1_satisfaction ?? 1) < minL1) minL1 = pop.l1_satisfaction ?? 1;
      if ((pop.unrest ?? 0) > maxUnrest) maxUnrest = pop.unrest ?? 0;
    }
    h.minPopL1.push(minL1 === Infinity ? 1 : minL1);
    h.maxPopUnrest.push(maxUnrest);

    const outputs = { grain: 0, coal: 0, steel: 0, manufactures: 0 };
    const bottleneckCounts = {};
    for (const unit of Object.values(current.units)) {
      if (unit.country_id !== country) continue;
      for (const good of Object.keys(outputs)) {
        outputs[good] += unit.last_outputs?.[good] ?? 0;
      }
      if (m === 11 && unit.last_bottleneck) {
        bottleneckCounts[unit.last_bottleneck] = (bottleneckCounts[unit.last_bottleneck] ?? 0) + 1;
      }
    }
    h.outputs.push(outputs);
    if (m === 11) h.bottlenecksM12 = bottleneckCounts;
  }
}

const fxTrajectory = {};
const countries = {};
const anomalies = [];

for (const country of countryIds) {
  const info = opening[country];
  const h = history[country];
  const openFx = h.fx[0];
  const m12Fx = h.fx[12];
  const fxPct = ((m12Fx - openFx) / openFx) * 100;
  fxTrajectory[info.currency] = {
    opening: round(openFx, 6),
    m3: round(h.fx[3], 6),
    m6: round(h.fx[6], 6),
    m9: round(h.fx[9], 6),
    m12: round(m12Fx, 6),
    pct_change: round(fxPct, 2),
  };

  const sumField = key => h.fiscal.reduce((acc, r) => acc + (r[key] ?? 0), 0);
  const f1 = h.fiscal[0];
  const f6 = h.fiscal[5];
  const f12 = h.fiscal[11];

  const sovereignDefaultedTotal = sumField("sovereign_defaulted");
  const maxSuspendedBanks = Math.max(...h.fiscal.map(r => r.suspended_banks ?? 0));
  const out1 = h.outputs[0];
  const out12 = h.outputs[11];

  const topBottlenecksM12 = Object.entries(h.bottlenecksM12)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([reason, units]) => ({ reason, units }));

  const summary = {
    currency: info.currency,
    fx_pct_change: round(fxPct, 2),
    treasury_cash: {
      opening: round(h.treasuryCash[0], 2),
      m6: round(h.treasuryCash[6], 2),
      m12: round(h.treasuryCash[12], 2),
    },
    fiscal_12m: {
      tax_total: round(sumField("tax_total"), 2),
      spend_total: round(sumField("spend_total"), 2),
      fiscal_balance: round(sumField("fiscal_balance"), 2),
      fiscal_shortfall: round(sumField("fiscal_shortfall"), 2),
      bonds_sold_market: round(sumField("bonds_sold_market"), 2),
      bonds_sold_cb: round(sumField("bonds_sold_cb"), 2),
      bonds_unsubscribed: round(sumField("bonds_unsubscribed"), 2),
      sovereign_debt_m12: round(f12.sovereign_debt_outstanding ?? 0, 2),
      sovereign_defaulted_total: round(sovereignDefaultedTotal, 2),
      lolr_issued_total: round(sumField("lolr_issued"), 2),
      max_suspended_banks: maxSuspendedBanks,
    },
    price_index: {
      m1: round(f1.avg_price_index, 4),
      m6: round(f6.avg_price_index, 4),
      m12: round(f12.avg_price_index, 4),
    },
    l1_satisfaction: {
      m1: round(f1.avg_l1_satisfaction, 4),
      m6: round(f6.avg_l1_satisfaction, 4),
      m12: round(f12.avg_l1_satisfaction, 4),
      min_pop_m12: round(h.minPopL1[11], 4),
    },
    l2_satisfaction: {
      m1: round(f1.avg_l2_satisfaction ?? 1, 4),
      m6: round(f6.avg_l2_satisfaction ?? 1, 4),
      m12: round(f12.avg_l2_satisfaction ?? 1, 4),
    },
    public_satisfaction: {
      m1: round(f1.avg_public_satisfaction ?? 1, 4),
      m6: round(f6.avg_public_satisfaction ?? 1, 4),
      m12: round(f12.avg_public_satisfaction ?? 1, 4),
    },
    unemployment_rate: {
      m1: round(f1.unemployment_rate, 4),
      m6: round(f6.unemployment_rate, 4),
      m12: round(f12.unemployment_rate, 4),
    },
    max_pop_unrest_m12: round(h.maxPopUnrest[11], 4),
    outputs_m1_vs_m12: {
      grain: [round(out1.grain, 2), round(out12.grain, 2)],
      coal: [round(out1.coal, 2), round(out12.coal, 2)],
      steel: [round(out1.steel, 2), round(out12.steel, 2)],
      manufactures: [round(out1.manufactures, 2), round(out12.manufactures, 2)],
    },
    top_bottlenecks_m12: topBottlenecksM12,
  };
  countries[country] = summary;

  if (sovereignDefaultedTotal > 0) {
    anomalies.push({ country, kind: "sovereign_default", detail: `sovereign_defaulted_total=${summary.fiscal_12m.sovereign_defaulted_total}` });
  }
  if (maxSuspendedBanks > 0) {
    anomalies.push({ country, kind: "bank_suspension", detail: `max_suspended_banks=${maxSuspendedBanks}` });
  }
  if (summary.l1_satisfaction.m12 < 0.85) {
    anomalies.push({ country, kind: "low_l1_satisfaction", detail: `l1_satisfaction.m12=${summary.l1_satisfaction.m12}` });
  }
  if (summary.unemployment_rate.m12 > 0.35) {
    anomalies.push({ country, kind: "high_unemployment", detail: `unemployment_rate.m12=${summary.unemployment_rate.m12}` });
  }
  if (summary.price_index.m12 > 3.0 || summary.price_index.m12 < 0.4) {
    anomalies.push({ country, kind: "extreme_price_index", detail: `price_index.m12=${summary.price_index.m12}` });
  }
  if (Math.abs(fxPct) > 30) {
    anomalies.push({ country, kind: "large_fx_move", detail: `fx_pct_change=${summary.fx_pct_change}%` });
  }
  if (h.treasuryCash[12] < info.openingTreasuryCash * 0.1) {
    anomalies.push({ country, kind: "treasury_depletion", detail: `m12=${summary.treasury_cash.m12} < 10% of opening=${round(info.openingTreasuryCash, 2)}` });
  }
}

console.log(JSON.stringify({
  scenario: "default",
  months_simulated: 12,
  start_date: date,
  end_date: addMonths(date, 12),
  max_conservation_err: maxConservationErr,
  international_dispatches_by_month: internationalDispatchesByMonth,
  fx_trajectory: fxTrajectory,
  countries,
  anomalies,
}, null, 2));
