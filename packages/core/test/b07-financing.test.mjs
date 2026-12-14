import assert from "node:assert/strict";
import test from "node:test";
import { simulateTurn } from "../dist/index.js";
import { financingOpening } from "../../../scenarios/economy-crises/b07-financing.mjs";

const january = { economy_version: "dynamic-market-v2", start_date: "1936-01-01", months: 1 };
const run = (opening, version) => simulateTurn(financingOpening(opening), { ...january, sovereign_accounting_version: version });

test("债限耗尽时不发生拍卖或流拍，历史主权核算摘要仍可重放", async () => {
  const previous = await run({ ceiling: 0 }, 2);
  // 修复前 515935d8 的试算。不能用新实现生成的摘要自证旧档兼容。
  assert.equal(previous.state_hash, "sha256:8b28874b8402247b9aaef10e1f07480946eab9c0f449c640764ed54b851dab9c");
  assert.equal(previous.preview_digest, "sha256:7b4450ce35466d9187520d0ab4cd24cef319edbf74600cea008c546d8a691bf7");
  for (const version of [1, 2]) {
    const [legacy] = (await run({ ceiling: 0 }, version)).snapshot.fiscal_reports;
    assert.equal(legacy.bonds_unsubscribed, 60);
    assert.equal(legacy.bonds_ceiling_blocked, undefined);
  }
  const current = await run({ ceiling: 0 });
  const [row] = current.snapshot.fiscal_reports;
  assert.equal(row.bonds_ceiling_blocked, 60);
  assert.equal(row.bonds_requested, 0);
  assert.equal(row.bonds_unsubscribed, 0);
  assert.equal(row.bonds_sold_market + row.bonds_sold_cb, 0);
  assert.equal(row.sovereign_debt_outstanding, 0);
  assert.equal(row.spend_debt_interest, 0);
  assert.equal(row.spend_social_transfer, 0);
  assert.equal(row.fiscal_shortfall, 60);
  assert.ok(!current.snapshot.op_log.some(op => op.op_type === "SovereignBondAuction"));
  assert.deepEqual(current.journal, previous.journal);
  assert.deepEqual(current.snapshot.actors, previous.snapshot.actors);
  assert.equal(current.state_hash, (await run({ ceiling: 0 }, 3)).state_hash);
  await assert.rejects(run({}, 4), /未知拨款或国债核算版本/);
});

test("部分债限和流拍同时出现，市场、央行实购与债务镜像逐一匹配", async () => {
  const current = await run({});
  const previous = await run({}, 2);
  const [row] = current.snapshot.fiscal_reports;
  assert.equal(row.bonds_ceiling_blocked, 20);
  assert.equal(row.bonds_requested, 40);
  assert.equal(row.bonds_sold_market, 12);
  assert.equal(row.bonds_sold_cb, 8);
  assert.equal(row.bonds_unsubscribed, 20);
  assert.equal(row.sovereign_debt_outstanding, 20);
  const { treasury, bank, issuer } = current.snapshot.actors;
  assert.deepEqual(treasury.public_debt, { bank: 12, issuer: 8 });
  assert.equal(bank.public_bonds.treasury, 12);
  assert.equal(issuer.public_bonds.treasury, 8);
  assert.equal(issuer.issued_currency_liability, 8);
  assert.deepEqual(current.journal, previous.journal);
  assert.deepEqual(current.snapshot.actors, previous.snapshot.actors);
  const february = await simulateTurn(current.snapshot, { ...january, start_date: "1936-02-01" });
  assert.deepEqual(february.journal.filter(e => e.category === "bond_interest").map(e => e.qty), [0.14, 0.1]);
  assert.equal(february.snapshot.fiscal_reports.at(-1).bonds_sold_cb, 0);
});

test("债限约束按本币最小单位计算，无约束且金额在记账格上时新旧结果相同", async () => {
  const partial = await run({ ceiling: 39.999, need: 60.004 });
  assert.equal(partial.snapshot.fiscal_reports[0].bonds_ceiling_blocked, 20.01);
  assert.equal(partial.snapshot.fiscal_reports[0].bonds_requested, 39.99);
  const tiny = await run({ ceiling: 0, need: 0.004 });
  assert.equal(tiny.snapshot.fiscal_reports[0].bonds_ceiling_blocked, undefined);
  assert.equal(tiny.snapshot.fiscal_reports[0].bonds_unsubscribed, 0);
  const full = await run({ ceiling: 100 }, 3);
  assert.equal(full.snapshot.fiscal_reports[0].bonds_ceiling_blocked, undefined);
  assert.deepEqual(full, await run({ ceiling: 100 }, 2));
});

test("相同国债融资下，银行购债是否挤出企业工资贷由实际准备金和授信决定", async () => {
  for (const [reserveRatio, afterPurchase] of [[1, 40], [0.8, 50], [0.5, 80]]) {
    for (const recentDefault of [false, true]) {
      const result = await run({ bankCash: 100, ceiling: 120, backstop: 60, reserveRatio, recentDefault, payroll: 80 });
      const [row] = result.snapshot.fiscal_reports;
      const { bank, firm } = result.snapshot.actors;
      const unit = result.snapshot.units["firm-plant"];
      const paid = recentDefault ? 80 : afterPurchase;
      const flow = kind => result.journal.filter(e => e.category === kind).reduce((total, e) => total + e.qty, 0);
      assert.equal(row.bonds_sold_market, recentDefault ? 0 : 60);
      assert.equal(row.bonds_sold_cb, recentDefault ? 60 : 0);
      assert.equal(row.sovereign_debt_outstanding, 60);
      assert.equal(row.spend_social_transfer, 59.28);
      assert.equal(row.spend_debt_interest, 0);
      assert.equal(unit.last_wc_borrowed, paid);
      assert.equal(flow("loan_origination"), paid);
      assert.equal(flow("wage"), paid);
      assert.equal(unit.last_outputs.grain, paid / 8);
      assert.equal(row.unemployment_rate, 1 - paid / 80);
      assert.equal(flow("loan_repayment"), paid);
      assert.equal(flow("loan_interest"), Math.round(paid * bank.base_interest_rate * 100) / 100);
      assert.deepEqual(firm.loans, {});
      assert.deepEqual(bank.loans_out, {});
    }
  }
});
