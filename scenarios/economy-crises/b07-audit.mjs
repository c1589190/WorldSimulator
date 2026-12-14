// B07 开发验收。只读公开开局，空命令逐月结算。可将标准输出重定向至 .local/b07/。
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { canonicalStateHash, compactWorld, simulateTurn } from "@worldsim/core";
import { readBaseline } from "../default/baseline.mjs";
import { personnelEconomy, personnelTrial } from "../default/personnel-trial.mjs";

export const sum = (rows, get = x => x) => rows.reduce((total, row) => total + get(row), 0);
export function close(actual, expected, label) {
  assert.ok(Math.abs(actual - expected) < 1e-5, label + " " + actual + " / " + expected);
}

export const dateAt = months => new Date(Date.UTC(1936, months, 1)).toISOString().slice(0, 10);
export const settle = (opening, month, version = 3, signal_version = "window-v1") => simulateTurn(opening, {
  economy_version: "dynamic-market-v2", start_date: dateAt(month - 1), months: 1, commands: [],
  signal_version, transport_record_version: 2, fiscal_accounting_version: 2,
  pool_accounting_version: 2, sovereign_accounting_version: version,
});

export function checkMonth(preview, month, version = 3) {
  const { snapshot: world, months: [period] } = preview;
  assert.equal(period.month, month);
  assert.equal(period.date, dateAt(month));
  assert.equal(world.economy_month, month);
  const errors = [period.conservation, preview.conservation].flatMap(report =>
    Object.entries(report).filter(([key]) => key !== "tick"));
  assert.ok(errors.length > 0);
  for (const [key, value] of errors) close(value, 0, month + " " + key);
  assert.equal(world.fiscal_reports.length, Object.keys(world.state_economy).length);
  for (const row of world.fiscal_reports) {
    assert.equal(row.month, month);
    const regime = world.state_economy[row.country_id];
    const treasury = world.actors[regime.budget.treasury_id];
    close(row.sovereign_debt_outstanding, sum(Object.values(treasury.public_debt ?? {})), "国债负债");
    close(row.sovereign_debt_outstanding, sum(Object.values(regime.sovereign_bonds), b => b.principal), "逐券存量");
    if (version === 3) close(row.bonds_requested, row.bonds_sold_market + row.bonds_sold_cb + row.bonds_unsubscribed, "拍卖");
    assert.ok((row.bonds_ceiling_blocked ?? 0) >= 0);
  }
  return Math.max(...errors.map(([, value]) => Math.abs(value)));
}

async function pressure() {
  const { world, date } = await readBaseline();
  assert.equal(date, dateAt(0));
  const opening = compactWorld(personnelTrial(world, true, true));
  const regime = opening.state_economy.SU;
  // 锁定原试局前两月主工程额度。只排期预算，后续无人干预，不重放人事决定。
  const restored = structuredClone(regime.budget);
  restored.effective_from_month = 2;
  regime.pending_fiscal = [{ kind: "budget", month: 2, value: restored }];
  regime.budget.lines.find(line => line.kind === "public_works").monthly_cap = 200000;
  const records = {};
  for (const scenario of ["market", "ceiling", "reopen", "strike", "backstop"]) {
    const rows = records[scenario] = [];
    let before = structuredClone(opening);
    const su = before.state_economy.SU;
    if (scenario === "ceiling" || scenario === "reopen") {
      su.budget.debt_ceiling = sum(Object.values(su.sovereign_bonds), b => b.principal);
      if (scenario === "ceiling") su.pending_fiscal[0].value.debt_ceiling = su.budget.debt_ceiling;
    }
    if (scenario === "strike" || scenario === "backstop") su.sovereign_default_month = 0;
    if (scenario === "strike") su.central_bank.monetization_limit_per_quarter = 0;
    const initial = await canonicalStateHash(before);
    for (let month = 1; month <= 3; month++) {
      const preview = await settle(before, month);
      const maxError = checkMonth(preview, month);
      const { snapshot: after, journal } = preview;
      const fiscal = after.fiscal_reports.find(r => r.country_id === "SU");
      const main = personnelEconomy(after, journal);
      const bank = after.actors["SU-CENTER/bank"];
      const entries = journal.filter(e => e.type === "money" && e.currency === fiscal.currency);
      const flow = (category, payer, payee) => sum(entries.filter(e => e.category === category &&
        (payer === undefined || e.payer === payer) && (payee === undefined || e.payee === payee)), e => e.qty);
      const property = flow("property_income", undefined, main.treasury);
      const sales = flow("market_trade", undefined, main.treasury);
      const purchases = flow("bond_purchase", bank.id, main.treasury);
      const cb = flow("bond_purchase", null, main.treasury);
      const debtInterest = flow("bond_interest", main.treasury);
      const enterpriseCredit = sum(entries.filter(e => e.category === "loan_origination" &&
        after.actors[e.payee]?.actor_type === "organization" && after.actors[e.payee].country_id === "SU"), e => e.qty);
      const closing = after.actors[main.treasury].cash;
      const oldBonds = before.state_economy.SU.sovereign_bonds;
      for (const bond of Object.values(oldBonds)) {
        const entry = entries.find(e => e.category === "bond_interest" && e.reference === bond.bond_id);
        assert.equal(entry?.payee, bond.holder_id);
        close(entry.qty, Math.round(bond.principal * bond.coupon_rate * 10000) / 10000, bond.bond_id);
      }
      close(purchases, fiscal.bonds_sold_market, "本例市场认购全来自银行");
      close(cb, fiscal.bonds_sold_cb, "央行投放");
      close(debtInterest, fiscal.spend_debt_interest, "国债利息");
      close(closing, before.actors[main.treasury].cash + purchases + cb + property + sales + fiscal.fiscal_balance, "国库现金");
      close(bank.public_bonds[main.treasury], before.actors[bank.id].public_bonds[main.treasury] + purchases, "银行持债");
      assert.equal(main.cap, month === 1 ? 200000 : 380000);
      const row = { scenario, month, initial, state: preview.state_hash, maxError, currency: fiscal.currency,
        requested: fiscal.bonds_requested, blocked: fiscal.bonds_ceiling_blocked ?? 0, purchases, cb,
        unsold: fiscal.bonds_unsubscribed, debtInterest, property, sales, closing, bankCash: bank.cash,
        bankBonds: bank.public_bonds[main.treasury], enterpriseCredit, balance: fiscal.fiscal_balance,
        budgetGap: fiscal.fiscal_shortfall, works: main.works, wages: main.worksWages,
        backlog: after.administration["SU/works/backlog"] };
      rows.push(row);
      console.log(JSON.stringify(row));
      before = after;
    }
    assert.ok(sum(rows, r => r.cb) <= su.central_bank.monetization_limit_per_quarter);
  }
  const { market, strike, backstop, ceiling, reopen } = records;
  assert.equal(market[0].purchases, 6061800);
  assert.equal(ceiling[0].blocked, market[0].purchases);
  assert.equal(ceiling[0].unsold, 0);
  assert.equal(strike[0].unsold, market[0].purchases);
  assert.equal(backstop[0].cb, 2475000);
  assert.deepEqual(market.map(row => row.wages), [110000, 209000, 209000]);
  assert.deepEqual(strike.map(row => row.wages), ceiling.map(row => row.wages));
  assert.deepEqual(reopen.map(row => row.wages), [ceiling[0].wages, 209000, 209000]);
  assert.ok(reopen[1].purchases > 0 && ceiling[1].blocked > 0);
  assert.ok(ceiling[0].wages < market[0].wages);
  assert.deepEqual(market.map(r => Math.round(r.balance)), [-256619, -489808, -424367]);
  assert.deepEqual([market, ceiling, reopen, strike, backstop].map(rows => rows[2].backlog.payable),
    [12000, 192000, 72000, 192000, 12000]);
  assert.ok(market[1].debtInterest > backstop[1].debtInterest && backstop[1].debtInterest > strike[1].debtInterest);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await pressure();
