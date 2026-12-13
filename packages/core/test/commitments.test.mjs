import test from "node:test";
import assert from "node:assert/strict";
import { canonicalizeJson, commitmentBudget, simulateTurn, spendableMoney } from "../dist/index.js";
import { depositCash, transferMoney, withdrawCash } from "../dist/finance.js";
import { executeCurrencyExchange, payableQuantity, settlePayments } from "../dist/settlement.js";
import { beginExpansion } from "../dist/transitions.js";
import { bank, household, organization, commodity, plant, zone } from "../../../scenarios/economy-crises/fixtures.mjs";
import { funded, draw, opts, reserve, statement } from "./support-fixture.mjs";

const run = (w, commands = [], extra = {}) => simulateTurn(w, { ...opts, commands, ...extra });
const next = { start_date: "1936-02-01" };
const later = (cmd, mode = "strict") => ({ ...cmd, quantity_policy: mode,
  authority_claim: { ...cmd.authority_claim, effective_tick: 2 } });
const book = result => result.snapshot.support.commitments[0];

test("支持不构成付款委托，错误账户、用途、受款方、超额、重复和过期请求不得占款", async () => {
  const w = funded();
  const duplicate = { ...reserve(), cmd_id: "new" };
  for (const [label, alter] of [
    ["账户", c => c.authority_claim.target_id = "other"], ["受款方", c => c.payload.recipient = "union"],
    ["用途", c => c.payload.purpose = "other"], ["超额", c => c.payload.qty = 101],
    ["币种", c => c.payload.currency = "A"], ["试图冒用判断", c => c.payload.position = "estimate"],
    ["承诺期限", c => c.payload.until_month = 1], ["剧本事件", c => c.source_type = "scenario_event"],
  ]) {
    const cmd = reserve();
    alter(cmd);
    await assert.rejects(run(w, [statement(), cmd]), { name: "CommandRejection" }, label);
  }
  await assert.rejects(run(w, [reserve()]), /支持记录/);
  await assert.rejects(run(w, [statement(), reserve(), duplicate]), /重复/);
  w.mandates.fund.ends_before_tick = 1;
  await assert.rejects(run(w, [statement(), reserve()]), /权源/);
  assert.equal(w.support.commitments, undefined);
  assert.equal(w.actors.firm.cash, 120);
});

test("预留 100 付 60，到期只释放 40，原账、重复试算、旧代表和重放", async () => {
  const w = funded();
  const bytes = canonicalizeJson(w);
  const a = await run(w, [statement(), reserve(), draw()]);
  assert.equal(canonicalizeJson(w), bytes);
  assert.equal((await run(w, [statement(), reserve(), draw()])).preview_digest, a.preview_digest);
  assert.equal(spendableMoney(a.snapshot.actors.firm, a.snapshot), 20);
  assert.equal(a.snapshot.actors.press.cash, 60);
  const copy = JSON.parse(canonicalizeJson(a.snapshot));
  await assert.rejects(run(copy, [{ ...later(draw(20)), cmd_id: "retry" }], next), /重复/);
  const revoked = structuredClone(copy);
  revoked.mandates.fund.active = false;
  await assert.rejects(run(revoked, [later(draw(20, "PayCommitment", "more"))], next), /权源/);
  assert.equal(spendableMoney(revoked.actors.firm, revoked), 20);
  const continued = await run(copy, [], { ...next, months: 2 });
  const { paid, released, remaining, closed } = book(continued);
  assert.deepEqual([paid, released, remaining, closed], [60, 40, 0, "expired"]);
  assert.equal(spendableMoney(continued.snapshot.actors.firm), 60);
  assert.equal(continued.snapshot.actors.press.cash, 60);
  assert.equal(continued.journal.filter(e => e.type === "money").length, 0);
  assert.equal(continued.snapshot.op_log.filter(e => e.op_type === "ExpireCommitment").length, 1);
  const split = await run(copy, [later(draw(10, "PayCommitment", "more")),
    later(draw(30, "ReleaseCommitment", "withdraw"))], next);
  assert.equal(book(split).paid, 70);
  assert.equal(book(split).released, 30);
  assert.equal(split.snapshot.actors.press.cash, 70);
  assert.equal(a.snapshot.actors.press.cash, 60);
  const standing = funded();
  standing.mandates.fund.commitment_terms.revocable = false;
  const hold = reserve();
  hold.payload.revocable = false;
  await assert.rejects(run(standing, [statement(), hold, draw(100, "ReleaseCommitment")]), /不可撤回/);
});

test("单个账户的转账、采购、存款、换汇和投资都只能使用未占用的 20", async () => {
  const w = funded();
  const trial = await run(w, [statement(), reserve()]);
  assert.equal(trial.snapshot.actors.press.cash, 0);
  const base = trial.snapshot;
  const payer = base.actors.firm;
  assert.equal(spendableMoney(payer, base), 20);
  assert.equal(transferMoney(base, payer, base.actors.other, 30, "transfer", []), 20);
  assert.equal(spendableMoney(payer, base), 0);
  for (const kind of ["procurement", "market_trade"]) {
    const state = (await run(funded(), [statement(), reserve()])).snapshot;
    for (const a of Object.values(state.actors)) a.currency = "b";
    state.monetary = { version: "fixed-v1", reference_currency: "b", reserves: {},
      currencies: { b: { decimals: 0 } }, rates: { b: { rate: 1 } } };
    const lines = [{ recipient: state.actors.other, category: kind, currency: "b", perUnit: 1 }];
    const fill = payableQuantity(state, state.actors.firm, lines, 30, 120);
    assert.ok(Math.abs(fill.qty - 20) < 1e-9);
    assert.equal(fill.cost, 20);
    settlePayments(state, state.actors.firm, lines, fill.qty, [], "market");
    assert.equal(state.actors.firm.cash, 100);
  }
  const state = (await run(funded(), [statement(), reserve()])).snapshot;
  for (const a of Object.values(state.actors)) a.currency = "b";
  const vault = bank(state, "bank", "home", 100);
  assert.equal(depositCash(state.actors.firm, vault, 30, [], state), 20);
  assert.equal(withdrawCash(state, state.actors.firm, vault, 20, []), 20);
  zone(state, "away", "away", "a");
  organization(state, "bx", "home", 100);
  organization(state, "ax", "away", 100);
  state.monetary = { version: "fixed-v1", reference_currency: "b", reserves: { b: "bx", a: "ax" },
    currencies: { b: { decimals: 0 }, a: { decimals: 0 } }, rates: { b: { rate: 1 }, a: { rate: 1 } } };
  const fx = structuredClone(state);
  assert.equal(executeCurrencyExchange(fx, fx.actors.firm, "b", "a", 30, [], "fx").sold, 20);
  const unit = plant(state, state.actors.firm, "steel", 1, false);
  const request = { fund_id: unit, order_id: "order", material_per_capacity: {}, cash_per_capacity: 1, qty: 30,
    payout_actor_id: "other", build_ticks: 1 };
  assert.equal(beginExpansion(state, unit, request, []), 20);
  assert.equal(state.actors.firm.cash, 100);
});

test("存款暂停后仅核销可付的原来源，不能从后到现金补足", async () => {
  const w = funded();
  for (const a of Object.values(w.actors)) a.currency = "b";
  const pool = bank(w, "bank", "home", 100);
  depositCash(w.actors.firm, pool, 60, [], w);
  const initial = (await run(w, [statement(), reserve()])).snapshot;
  const copy = structuredClone(initial);
  assert.equal(withdrawCash(copy, copy.actors.firm, copy.actors.bank, 30, []), 20);
  initial.actors.bank.liquidity_suspended = true;
  initial.actors.firm.cash += 90;
  const demand = later(draw(100));
  await assert.rejects(run(initial, [demand], next), /申请 100/);
  const partial = await run(initial, [{ ...demand, quantity_policy: "best_effort" }], next);
  assert.equal(partial.receipts[0].details.reason, "restricted_source");
  assert.equal(book(partial).remaining, 40);
  assert.equal(book(partial).paid, 60);
  assert.equal(partial.snapshot.actors.firm.cash, 90);
});

test("住户按既有消费保护口径占款，消费仍可使用保护额，不能重复抵扣", async () => {
  const w = funded();
  commodity(w, "grain", 5);
  w.market_zones.home.prices.grain = 5;
  const family = household(w, "firm", "home", 1, 120, { l1_per_capita: { grain: 1 } });
  assert.equal(commitmentBudget(w, family), 100);
  const state = (await run(w, [statement(), reserve()])).snapshot;
  assert.equal(commitmentBudget(state, state.actors.firm), 0);
  assert.equal(spendableMoney(state.actors.firm, state), 20);
  assert.equal(transferMoney(state, state.actors.firm, state.actors.other, 25, "market_trade", []), 20);
});

test("另一个授权代表不能全额投资已占用的资金，部分执行按实付入账", async () => {
  const w = funded();
  commodity(w, "steel", 1, "industrial");
  const unit = plant(w, w.actors.firm, "steel", 1, false);
  w.mandates.invest = { ...w.mandates.position, id: "invest", action: "begin_expansion", target_ref: unit };
  const invest = { cmd_id: "invest", source_ruling_id: "invite", source_type: "seat_item",
    op_type: "BeginExpansion", quantity_policy: "strict", apply_phase: "pre_stage1",
    authority_claim: { seat_id: "investor", operator_id: "second", principal_id: "firm", actor_id: "firm",
      target_id: unit, mandate_id: "invest", effective_tick: 1 },
    payload: { fund_id: unit, order_id: "capital", material_per_capacity: {}, cash_per_capacity: 1, qty: 30,
      payout_actor_id: "other", build_ticks: 2 } };
  const authority = { seats: { ...opts.authority.seats, investor: { operator_id: "second", actor_ids: ["firm"] } } };
  await assert.rejects(run(w, [statement(), reserve(), invest], { authority }), /申请 30/);
  const trial = await run(w, [statement(), reserve(), { ...invest, quantity_policy: "best_effort" }], { authority });
  assert.equal(trial.receipts[2].applied_qty, 20);
  assert.equal(trial.snapshot.actors.firm.cash, 100);
  assert.equal(trial.snapshot.actors.other.cash, 20);
});

test("受限存款不得用于预留，原币不足保留缺口，篡改占用时拒绝读档", async () => {
  const w = funded();
  for (const a of Object.values(w.actors)) a.currency = "b";
  const vault = bank(w, "bank", "home", 100);
  depositCash(w.actors.firm, vault, 60, [], w);
  vault.liquidity_suspended = true;
  await assert.rejects(run(w, [statement(), reserve()]), /申请 100/);
  const trial = await run(w, [statement(), { ...reserve(), quantity_policy: "best_effort" }]);
  assert.equal(book(trial).reserved, 60);
  assert.equal(trial.receipts.at(-1).details.reason, "insufficient_disposable_funds");
  trial.snapshot.actors.firm.earmarked.cash = 0;
  await assert.rejects(run(trial.snapshot, [], next), /账户占用/);
});

import { settleTreasuryMoney } from "../dist/policies.js";

test("本币有占用时，国库回笼按相应币种独立核对可用现金", async () => {
  const state = (await run(funded(), [statement(), reserve()])).snapshot;
  const treasury = state.actors.firm;
  Object.assign(treasury, { org_kind: "state", currency: "b", cash_by_currency: { a: 50 }, public_debt: { other: 50 } });
  const issuer = state.actors.other;
  Object.assign(issuer, { org_kind: "issuer", currency: "b", public_bonds: { firm: 50 }, issued_currency_liability: 50 });
  state.monetary = { version: "fixed-v1", reference_currency: "b", reserves: {}, currencies: { b: { decimals: 0 }, a: { decimals: 0 } } };
  state.mandates.redeem = { ...state.mandates.fund, id: "redeem", action: "currency_redeem", agent_id: "other" };
  const rules = { treasury_money: [{ operation: "redeem", amount: 50, treasury_id: "firm", mandate_id: "redeem" }] };
  assert.throws(() => settleTreasuryMoney(state, rules, []), /回笼/);
  issuer.currency = "a";
  settleTreasuryMoney(state, rules, []);
  assert.equal(treasury.cash_by_currency, undefined);
  assert.equal(treasury.cash, 120);
  assert.equal(spendableMoney(treasury), 20);
});

test("按原币分位逐来源核销，拒绝精度溢出，未用零头原路释放", async () => {
  const w = funded();
  for (const a of Object.values(w.actors)) a.currency = "b";
  w.monetary = { version: "fixed-v1", reference_currency: "b", reserves: {},
    currencies: { b: { name: "合成币", opening_rate: 1, decimals: 2 } },
    rates: { b: { rate: 1, version: "1", effective_date: "1936-01-01", source: "test" } } };
  await assert.rejects(run(w, [statement(), reserve(90.001)]), /最小单位/);
  const result = await run(w, [statement(), reserve(99.99), draw(60.01), draw(0.03, "PayCommitment", "fragment")], { months: 3 });
  const row = book(result);
  assert.equal(row.paid, 60.04);
  assert.equal(row.released, 39.95);
  assert.equal(row.remaining, 0);
  assert.deepEqual(result.journal.filter(r => r.category === "transfer").map(r => r.minor_units), [6001,3]);
});
