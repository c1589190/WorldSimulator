// 十年空命令对照。每个情景在开局确定制度，之后每月只把上一节点交给 simulateTurn。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { canonicalStateHash, compactWorld } from "@worldsim/core";
import { readBaseline } from "../default/baseline.mjs";
import { checkMonth, close, dateAt, settle, sum } from "./b07-audit.mjs";

const variants = ["base", "credit", "fixed", "credit-fixed", "window", "legacy"];
const floating = ["BE", "CS", "ES", "GB", "SE"];
const horizon = 120;

function configure(world, variant) {
  const firms = Object.values(world.units).filter(unit =>
    ["enterprise", "state_enterprise"].includes(world.actors[unit.operator_id].org_kind));
  assert.equal(firms.length, 237);
  if (variant.includes("credit")) for (const unit of firms) {
    const pool = world.actors[unit.operator_id].preferred_credit_pool_id;
    assert.equal(world.actors[pool]?.actor_type, "credit_pool");
    assert.equal(unit.wage_regime, "cash_prepaid");
    assert.equal(unit.credit_pool_id, null);
    unit.credit_pool_id = pool;
    unit.wage_regime = "working_capital";
  }
  const regimes = Object.values(world.state_economy).filter(r => r.central_bank.fx_regime === "floating");
  assert.deepEqual(regimes.map(r => r.country_id).sort(), floating);
  if (variant.includes("fixed")) for (const regime of regimes) {
    assert.ok(!regime.pending_fiscal?.length);
    regime.pending_fiscal = [{ kind: "bank", month: 13, value: { ...regime.central_bank, fx_regime: "fixed" } }];
  }
}

function shipping({ logistics, snapshot: world }, inTransit) {
  const { dispatches, arrivals, settlements } = logistics;
  const settled = new Set(settlements.map(s => s.batch_id));
  assert.equal(settled.size, settlements.length);
  for (const b of dispatches) {
    assert.ok(settled.delete(b.batch_id) && !inTransit.has(b.batch_id), "每批货物独立结算一次");
    inTransit.set(b.batch_id, b);
  }
  assert.equal(settled.size, 0);
  for (const b of arrivals) {
    const batch = inTransit.get(b.batch_id);
    assert.equal(batch?.good_id, b.good_id);
    assert.equal(batch.target_zone, b.target_zone);
    close(batch.qty, b.qty, "发货与收货");
    assert.equal(batch.eta_tick, world.tick);
    inTransit.delete(b.batch_id);
  }
  for (const b of inTransit.values()) assert.ok(b.eta_tick > world.tick);
  const foreign = dispatches.filter(b => world.market_zones[b.origin_zone].country_id !== world.market_zones[b.target_zone].country_id);
  return { sent: dispatches.length, received: arrivals.length, outstanding: inTransit.size, foreign: foreign.length,
    foreignAtBase: sum(foreign, b => b.qty * world.commodities[b.good_id].base_price) };
}

// 国内金额留在报告原币。跨国只合计同种实物、工时、笔数或统一基价的产出与发货。
function countryRow(preview, row, opening) {
  const { snapshot: world, journal, operations } = preview;
  const { country_id: id, currency } = row;
  const state = world.state_economy[id];
  const units = Object.values(world.units).filter(u => u.country_id === id);
  const treasury = state.budget.treasury_id;
  const cash = world.actors[treasury].cash;
  const rate = world.monetary.rates[currency].rate;
  const reports = world.sna_actor_logs.filter(r => r.actor_type === "pop" && r.country_id === id);
  assert.ok(reports.length && reports.every(r => r.currency === currency && r.month === row.month));
  const owners = reports.filter(r => r.actor_id.endsWith("/owners"));
  const liquid = sum(reports, r => r.closing_liquid);
  const firms = new Set(units.map(u => u.operator_id).filter(a => world.actors[a].actor_type === "organization"));
  const flows = journal.filter(e => e.type === "money" && e.currency === currency);
  const lending = flows.filter(e => e.category === "loan_origination" && firms.has(e.payee));
  const written = operations.filter(o => o.op_type === "BankruptcyWriteoff" && firms.has(o.payload.borrower));
  const wc = sum(units, u => u.last_wc_borrowed);
  close(wc, sum(lending, e => e.qty), "工资周转贷款与企业新增借款 " + id + " " + row.month);
  const alerts = [];
  if (row.unemployment_rate > 0.35) alerts.push("unemployment");
  if (row.avg_l1_satisfaction < 0.85) alerts.push("food");
  if (row.avg_price_index > 3 || row.avg_price_index < 0.4) alerts.push("prices");
  if (Math.abs(rate / opening.monetary.rates[currency].rate - 1) > 0.30) alerts.push("fx");
  if (cash < opening.actors[treasury].cash * 0.1) alerts.push("treasury");
  if (row.sovereign_defaulted > 0) alerts.push("default");
  if (row.suspended_banks > 0) alerts.push("banks");
  return { currency, rate, regime: state.central_bank.fx_regime, cash, debt: row.sovereign_debt_outstanding,
    blocked: row.bonds_ceiling_blocked ?? 0, unsold: row.bonds_unsubscribed,
    taxes: row.tax_total, spent: row.spend_total, interest: row.spend_debt_interest,
    market: row.bonds_sold_market, central: row.bonds_sold_cb, defaulted: row.sovereign_defaulted,
    price: row.avg_price_index, unemployment: row.unemployment_rate, food: row.avg_l1_satisfaction,
    publicSatisfaction: row.avg_public_satisfaction, unrest: row.avg_unrest,
    wages: sum(reports, r => r.wage_income), claims: sum(reports, r => r.claim_income),
    ownerShare: liquid > 0 ? sum(owners, r => r.closing_liquid) / liquid : null,
    wc, loans: lending.length, writeoffs: written.length, losses: sum(written, o => o.payload.written_off), alerts };
}

// 仅供跨版本核验，不作为归档摘要。只剔除修正的两个字段，另外对拍卖恒等式和受限月份逐项检查。
function comparableDigest({ snapshot, journal, operations, logistics, accounts, markets }) {
  const fiscal_reports = snapshot.fiscal_reports.map(({ bonds_ceiling_blocked, bonds_unsubscribed, ...r }) =>
    r.bonds_requested ? { ...r, bonds_unsubscribed } : r);
  const data = [{ ...snapshot, fiscal_reports }, journal, operations, logistics, accounts, markets];
  return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}

function steelActivity(world) {
  const plants = Object.values(world.units).filter(u => u.id.endsWith("/steel"));
  const jobs = plants.flatMap(u => u.labor_bindings);
  return { plants: plants.length, financed: plants.filter(u => u.last_wc_borrowed > 0).length,
    active: plants.filter(u => u.last_scale > 0).length,
    laborLimited: plants.filter(u => u.last_bottleneck.startsWith("labor:")).length,
    inputLimited: plants.filter(u => u.last_bottleneck.startsWith("flow:")).length,
    contracted: sum(jobs, j => j.contracted_hours), worked: sum(jobs, j => j.actual_hours_worked),
    output: sum(plants, u => u.last_outputs.steel ?? 0) };
}

async function runDecade(variant) {
  assert.ok(variants.includes(variant));
  const { world, date } = await readBaseline();
  assert.equal(date, dateAt(0));
  const opening = compactWorld(world);
  configure(opening, variant);
  const initial = await canonicalStateHash(opening);
  let before = opening;
  const version = variant === "legacy" ? 2 : 3;
  const signals = variant === "window" ? "window-v1" : "weighted-v1";
  const inTransit = new Map();
  const quarterlyPurchases = new Map();
  for (let month = 1; month <= horizon; month++) {
    const preview = await settle(before, month, version, signals);
    const maxError = checkMonth(preview, month, version);
    const verified = preview.months[0].conservation.actor_cf_minor_verified_residual;
    if (month === 61 || verified) {
      const independent = await settle(JSON.parse(JSON.stringify(before)), month, version, signals);
      assert.equal(preview.preview_digest, independent.preview_digest);
      assert.equal(preview.state_hash, independent.state_hash);
    }
    const { snapshot: after } = preview;
    const countries = Object.fromEntries(after.fiscal_reports.map(r => [r.country_id, countryRow(preview, r, opening)]));
    if ((month - 1) % 3 === 0) quarterlyPurchases.clear();
    for (const [id, report] of Object.entries(countries)) {
      const total = (quarterlyPurchases.get(id) ?? 0) + report.central;
      assert.ok(total <= after.state_economy[id].central_bank.monetization_limit_per_quarter + 1e-5, id + " 央行季度额度");
      quarterlyPurchases.set(id, total);
    }
    for (const id of floating) assert.equal(countries[id].regime, variant.includes("fixed") && month >= 13 ? "fixed" : "floating");
    const units = Object.values(after.units);
    const jobs = units.flatMap(u => u.labor_bindings);
    const maintenance = units.filter(u => u.bound_fund_ids.some(f => after.funds[f].upkeep));
    assert.ok(after.sna_unit_logs.every(r => r.constant_price_currency === "USD" && r.month === month));
    const output = Object.fromEntries(Object.keys(after.commodities).map(k => [k, sum(units, u => u.last_outputs[k] ?? 0)]));
    const example = preview.markets.find(m => m.zone_id === "US-EAST" && m.good_id === "manufactures");
    const plant = after.units["US-EAST/manufactures"];
    const data = {
      variant, month, initial, state: preview.state_hash, maxError, ...(verified && { verified }),
      ...(["legacy", "base"].includes(variant) ? { comparable: comparableDigest(preview) } : {}),
      output, grossAtBase: sum(after.sna_unit_logs, r => r.output_constant_price),
      contracted: sum(jobs, j => j.contracted_hours), worked: sum(jobs, j => j.actual_hours_worked),
      active: units.filter(u => u.last_scale > 0).length,
      missingInputs: units.filter(u => u.last_bottleneck.startsWith("flow:")).length,
      atEfficiencyFloor: maintenance.filter(u => u.line_efficiency <= 0.25).length,
      upkeepSteel: sum(preview.journal.filter(e => e.category === "input" && e.good === "steel" && e.reference?.endsWith("/upkeep")), e => e.qty),
      expansions: Object.keys(after.expansion_orders).length,
      inventoryOrders: preview.operations.filter(o => o.op_type === "HouseholdInventoryOrder").length,
      transport: shipping(preview, inTransit), countries,
      east: { quote: after.market_zones["US-EAST"].prices.manufactures, volume: example?.volume ?? 0,
        payments: example?.payments ?? 0, output: plant.last_outputs.manufactures ?? 0, constraint: plant.last_bottleneck,
        contracted: sum(plant.labor_bindings, j => j.contracted_hours), worked: sum(plant.labor_bindings, j => j.actual_hours_worked) },
    };
    // 单月反事实，隔离此前十九个月路径的影响。主线仍只接收原始结果。
    if (month === 20 && variant === "base") {
      const branch = structuredClone(before);
      configure(branch, "credit");
      const alternative = await settle(branch, month, version, signals);
      data.steelControl = { before: await canonicalStateHash(before), alternative: alternative.state_hash,
        maxError: checkMonth(alternative, month), prepaid: steelActivity(after), credit: steelActivity(alternative.snapshot) };
    }
    console.log(JSON.stringify(data));
    before = after;
  }
}

async function compare() {
  const all = {};
  for (const variant of variants) {
    const file = new URL("../../.local/b07/decade-" + variant + ".jsonl", import.meta.url);
    const rows = all[variant] = (await readFile(file, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    assert.equal(rows.length, horizon);
    rows.forEach((r, i) => {
      assert.equal(r.variant, variant);
      assert.equal(r.month, i + 1);
      assert.equal(r.initial, rows[0].initial);
      assert.ok(r.maxError < 1e-5);
    });
  }
  for (const [original, fixed] of [["base", "fixed"], ["credit", "credit-fixed"]]) {
    const observations = ({ variant, initial, state, comparable, ...r }) => r;
    assert.deepEqual(all[original].slice(0, 12).map(observations), all[fixed].slice(0, 12).map(observations));
    for (const id of floating) {
      const locked = all[fixed][11].countries[id].rate;
      assert.ok(all[fixed].slice(12).every(r => r.countries[id].rate === locked));
    }
    assert.notEqual(all[original].at(-1).countries.GB.rate, all[fixed].at(-1).countries.GB.rate);
  }
  let affected = 0;
  all.base.forEach((r, i) => {
    const legacy = all.legacy[i];
    assert.equal(r.initial, legacy.initial);
    assert.equal(r.comparable, legacy.comparable);
    const blocked = Object.values(r.countries).some(c => c.blocked > 0);
    assert.equal(r.state !== legacy.state, blocked);
    if (blocked) affected++;
  });
  console.log(JSON.stringify({ affected, same: horizon - affected }));
  assert.equal(all.base[19].steelControl.before, all.base[18].state);
  console.log(JSON.stringify(all.base[19].steelControl));
  for (const variant of variants.slice(0, -1)) {
    const rows = all[variant];
    const final = rows.at(-1);
    const reports = rows.flatMap(r => Object.values(r.countries));
    const count = condition => reports.filter(condition).length;
    const alerts = Object.fromEntries(["unemployment", "food", "prices", "fx", "treasury", "default", "banks"].map(k =>
      [k, count(c => c.alerts.includes(k))]));
    const first = rows.find(r => Object.values(r.countries).some(c => c.alerts.length));
    console.log(JSON.stringify({ variant, firstAlert: first?.month, alerts, maxError: Math.max(...rows.map(r => r.maxError)),
      verified: rows.filter(r => r.verified).map(r => [r.month, r.verified]),
      loans: sum(reports, c => c.loans), writeoffs: sum(reports, c => c.writeoffs),
      sent: sum(rows, r => r.transport.sent), foreign: sum(rows, r => r.transport.foreign),
      received: sum(rows, r => r.transport.received), outstanding: final.transport.outstanding,
      inventoryOrders: sum(rows, r => r.inventoryOrders), expansions: sum(rows, r => r.expansions),
      lastMonth: { output: final.grossAtBase, steel: final.output.steel, manufactures: final.output.manufactures,
        active: final.active, workedFraction: final.worked / final.contracted, atEfficiencyFloor: final.atEfficiencyFloor,
        foreign: final.transport.foreign, foreignAtBase: final.transport.foreignAtBase, GBP: final.countries.GB.rate },
      end: final.state }));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const variant = process.argv[2];
  if (variant === "compare") await compare();
  else await runDecade(variant);
}
