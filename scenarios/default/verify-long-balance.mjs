// 先运行 tsc -b。默认顺序运行两种节奏，或分别加 --cadence=1、--cadence=3，
// 将标准输出保存到 .local/ 下，再用 --compare <单月.jsonl> <季度.jsonl> 对照。
// --legacy 要求旧版在原日期、原银行和原差额中止。
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { simulateTurn } from "@worldsim/core";
import { readBaseline } from "./baseline.mjs";

const bank = "CS-BOHEMIA/bank";
const emit = record => console.log(JSON.stringify(record));
const endDate = n => new Date(Date.UTC(1936, n, 1)).toISOString().slice(0, 10);

// 2 的幂只移动指数，保留本样本输入的二进制尾数（包括开局的非整分余额）。
// 若未来样本精度超出此范围，BigInt 会拒绝非整数，不会静默量化。
const scale = 2 ** 80;
const exact = amount => BigInt(amount * scale);
const units = value => Number(value) / scale;

function bankBook(pool) {
  assert.equal(pool.currency, "CSK");
  const book = {
    cash: exact(pool.cash), capital_equity: exact(pool.capital_equity),
    public_bonds: exact(pool.public_bonds["CS-BOHEMIA/treasury"]),
    loans_receivable: 0n, deposits_payable: 0n, deposits: 0n, loans_payable: 0n, public_debt: 0n,
  };
  const gap = () => book.cash + book.public_bonds + book.loans_receivable - book.deposits_payable - book.capital_equity;
  const openingGap = gap();
  return (row, entries, closingEquity) => {
    for (const entry of entries) {
      const qty = exact(entry.qty);
      const incoming = entry.payee === bank ? exact(entry.payee_liquid_delta) : 0n;
      const outgoing = entry.payer === bank ? exact(entry.payer_liquid_delta) : 0n;
      book.cash += incoming + outgoing;
      // 同行存款支付本金或利息时，实际库现流入小于付款总额，差额冲减应付存款。
      if (entry.payee === bank) book.deposits_payable += incoming - qty;
      switch (entry.category) {
        case "bond_purchase": book.public_bonds += qty; break;
        case "bond_redemption": book.public_bonds -= qty; break;
        case "deposit_placement": book.deposits_payable += qty; break;
        case "deposit_withdrawal": book.deposits_payable -= qty; break;
        case "deposit_interest": book.deposits_payable += qty; book.capital_equity -= qty; break;
        case "loan_origination": book.loans_receivable += qty; book.deposits_payable += qty; break;
        case "loan_repayment": book.loans_receivable -= qty; break;
        case "bond_interest":
        case "loan_interest": book.capital_equity += qty; break;
        default: assert.fail(`银行复算缺少 ${entry.category} 的处理规则`);
      }
      assert.equal(gap(), openingGap, entry.reference);
    }
    const balances = {};
    for (const [field, amount] of Object.entries(book)) {
      // 季中月报未单列权益，保留流水复算值，在每个回合末与实际权益核对。
      const actual = field === "capital_equity" ? closingEquity : row[field];
      if (actual !== undefined) {
        const delta = units(exact(actual) - amount);
        assert.ok(Math.abs(delta) < 1e-5, `第 ${row.month} 月 ${bank} ${field} 流水偏差 ${delta}`);
      }
      balances[field] = actual ?? units(amount);
    }
    return { balances, equity_from_journal: units(book.capital_equity), exact_gap: units(gap()) };
  };
}

async function run(cadence, legacy) {
  const { world, settings, date } = await readBaseline();
  assert.equal(date, endDate(0));
  const reconcile = bankBook(world.actors[bank]);
  const version = legacy ? 1 : 2;
  const records = [];
  let snapshot = world;
  let used = {};
  for (let offset = 0; offset < 65; offset += cadence) {
    const months = Math.min(65 - offset, cadence);
    let preview;
    try {
      preview = await simulateTurn(snapshot, {
        economy_version: "dynamic-market-v2", commands: [], months, start_date: endDate(offset),
        substrate: settings.topology, recordRouteFlows: true, transport_record_version: 2,
        fiscal_command_version: 2, fiscal_accounting_version: 2, pool_accounting_version: version,
        allocation_version: version, sovereign_accounting_version: version,
      });
    } catch (error) {
      if (!legacy || offset !== (cadence === 1 ? 31 : 30)) throw error;
      assert.match(error.message, /1938-09-01/);
      assert.equal(error.cause?.metric, "pool_gap");
      assert.equal(error.cause.subject, bank);
      assert.equal(error.cause.delta, 1.6763806343078613e-7);
      emit({ cadence, reproduced_month: 32, error: error.message });
      return records;
    }
    snapshot = preview.snapshot;
    assert.equal(preview.months.length, months);
    const rows = snapshot.sna_actor_logs.filter(row => row.tick === snapshot.tick);
    for (const { month, date, state_hash, conservation } of preview.months) {
      assert.equal(month, records.length + 1);
      assert.equal(date, endDate(month));
      const quarterStart = (month - 1) % 3 === 0;
      if (quarterStart) used = {};
      const accounts = new Map(rows.filter(row => row.month === month).map(row => [row.actor_id, row]));
      const bankEntries = preview.journal.filter(e => e.month === month && e.type === "money" &&
        (e.payer === bank || e.payee === bank || e.reference === bank || e.reference?.startsWith("LN-" + bank + "-")));
      const last = month === snapshot.economy_month;
      const ledger = reconcile(accounts.get(bank), bankEntries, last ? snapshot.actors[bank].capital_equity : undefined);
      const errors = Object.entries(conservation).filter(([key]) => key !== "tick").map(([, value]) => Math.abs(value));
      const maxError = Math.max(...errors);
      assert.ok(maxError < 1e-5, `${date} SFC ${maxError}`);
      const fiscal = {};
      const anomalies = [];
      for (const row of snapshot.fiscal_reports.filter(item => item.month === month)) {
        const country = row.country_id;
        const regime = snapshot.state_economy[country];
        const limit = regime.central_bank.monetization_limit_per_quarter;
        const treasury = accounts.get(regime.tax_code.treasury_id);
        const debt = treasury.public_debt;
        const debtError = row.sovereign_debt_outstanding - debt;
        used[country] = (used[country] ?? 0) + row.bonds_sold_cb;
        fiscal[country] = { debt, debtError, cb: row.bonds_sold_cb, quarterUsed: used[country], limit, report: row };
        if (!legacy) {
          assert.ok(Math.abs(debtError) < 1e-5, `${date} ${country} 国债报告偏差 ${debtError}`);
          assert.ok(used[country] <= limit + 1e-5, `${date} ${country} 央行购债超过自然季额度`);
        }
        // 逐月使用基线的七项观察阈值。季中月的期末汇率即下一月期初报价。
        const fx = last ? snapshot.monetary.rates[row.currency].rate : snapshot.monetary.rate_history[month + 1][row.currency];
        assert.ok(Number.isFinite(fx) && Number.isFinite(treasury.cash));
        if (Math.abs(fx / world.monetary.rates[row.currency].rate - 1) > 0.3) anomalies.push([country, "large_fx_move"]);
        if (treasury.cash < world.actors[treasury.actor_id].cash * 0.1) anomalies.push([country, "treasury_depletion"]);
        if (row.sovereign_defaulted > 0) anomalies.push([country, "sovereign_default"]);
        if (row.suspended_banks > 0) anomalies.push([country, "bank_suspension"]);
        if (row.avg_l1_satisfaction < 0.85) anomalies.push([country, "low_l1_satisfaction"]);
        if (row.unemployment_rate > 0.35) anomalies.push([country, "high_unemployment"]);
        if (row.avg_price_index > 3 || row.avg_price_index < 0.4) anomalies.push([country, "extreme_price_index"]);
      }
      assert.equal(Object.keys(fiscal).length, Object.keys(snapshot.state_economy).length);
      const record = { cadence, month, date, quarterStart, state_hash, conservation, maxError, anomalies, fiscal,
        ...ledger, bankEntries, ...(last && { preview_digest: preview.preview_digest }) };
      records.push(record);
      emit(record);
    }
  }
  assert.ok(!legacy, "旧版未复现原失败");
  assert.equal(records.at(-1).date, "1941-06-01");
  emit({ cadence, months: records.length, turns: snapshot.tick, end: records.at(-1).date,
    maxError: Math.max(...records.map(r => r.maxError)), anomalyMonths: records.filter(r => r.anomalies.length).length });
  return records;
}

function compare(monthly, quarterly) {
  for (const [records, cadence] of [[monthly, 1], [quarterly, 3]]) {
    assert.equal(records.length, 65);
    for (const [index, row] of records.entries()) {
      assert.equal(row.cadence, cadence);
      assert.equal(row.date, endDate(index + 1));
    }
  }
  for (const [i, left] of monthly.entries()) {
    const right = quarterly[i];
    for (const key of ["bankEntries", "equity_from_journal", "fiscal", "anomalies"]) {
      assert.deepEqual(left[key], right[key], left.date + " " + key);
    }
    for (const [field, value] of Object.entries(left.balances)) {
      assert.ok(Math.abs(value - right.balances[field]) < 1e-5, left.date + " " + field);
    }
  }
  emit({ compared_months: monthly.length, end: monthly.at(-1).date, bank, fiscal: "matched" });
}

const { values, positionals } = parseArgs({
  options: { legacy: { type: "boolean" }, cadence: { type: "string" }, compare: { type: "boolean" } },
  allowPositionals: true,
});
if (values.compare) {
  assert.equal(positionals.length, 2);
  const load = async path => (await readFile(path, "utf8")).trim().split("\n").map(line => JSON.parse(line)).filter(r => r.month);
  compare(await load(positionals[0]), await load(positionals[1]));
} else if (values.cadence) {
  assert.ok(["1", "3"].includes(values.cadence));
  await run(Number(values.cadence), values.legacy);
} else {
  const monthly = await run(1, values.legacy);
  const quarterly = await run(3, values.legacy);
  if (!values.legacy) compare(monthly, quarterly);
}
