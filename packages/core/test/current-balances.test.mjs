import assert from "node:assert/strict";
import test from "node:test";
import { compactWorld, simulateTurn } from "../dist/index.js";
import { allocationPaid } from "../dist/local-allocation.js";
import { funded, statement, draw, reserve, opts } from "./support-fixture.mjs";

test("折算后已付额度不恢复，同号不重付，剩余部分继续支付", async () => {
  const world = funded();
  world.op_log.push({ op_id: "automatic", actor_id: "firm", op_type: "TransferMoney", tick: 0,
    mandate_id: "allocation/budget/industry", summary: "旧拨款", payload: { applied_qty: 12 } });
  const initial = await simulateTurn(world, { ...opts, commands: [statement(), reserve(), draw()] });
  const reduced = compactWorld(initial.snapshot);
  assert.deepEqual(reduced.op_log, []);
  assert.equal(allocationPaid(reduced, "allocation/budget/industry"), 12);
  const later = draw(40, "PayCommitment", "second");
  later.authority_claim.effective_tick = 2;
  const run = (base, cmd) => simulateTurn(base, { ...opts, start_date: "1936-02-01", commands: [cmd] });
  await assert.rejects(run(reduced, { ...later, cmd_id: "first" }), /重复/);
  await assert.rejects(run(reduced, { ...later, payload: { ...later.payload, request_id: "first" } }), /重复/);
  const compact = await run(reduced, later);
  const reference = await run(initial.snapshot, later);
  assert.equal(compact.snapshot.actors.press.cash, 100);
  assert.deepEqual(compact.journal, reference.journal);
  assert.deepEqual(compact.snapshot, compactWorld(reference.snapshot));
});

import { supportReview } from "../dist/index.js";
test("延期只影响复查提醒，不能改变资金。换月不重复，新实付和到期可以再次触发", async () => {
  const base = funded();
  base.mandates.fund.commitment_terms.until_month = 6;
  const hold = reserve();
  hold.payload.until_month = 6;
  const prev = await simulateTurn(base, { ...opts, commands: [statement(), hold, draw()] });
  const id = supportReview(prev.snapshot).pending.find(r => r.commitment).review_id;
  const decision = { review_id: id, action: "defer", revisit_month: 3, evidence: "第三个月复核" };
  const next = await simulateTurn(prev.snapshot, { ...opts, start_date: "1936-02-01", support_reviews: [decision] });
  assert.equal(supportReview(next.snapshot).pending.some(r => r.commitment), false);
  assert.equal(next.snapshot.support.commitments[0].remaining, 40);
  const third = await simulateTurn(next.snapshot, { ...opts, start_date: "1936-03-01" });
  assert.equal(supportReview(third.snapshot).pending.find(r => r.commitment).review_id, id);
  const payment = draw(10, "PayCommitment", "subsequent");
  payment.authority_claim.effective_tick = 2;
  const changed = await simulateTurn(prev.snapshot, { ...opts, start_date: "1936-02-01", commands: [payment], support_reviews: [decision] });
  assert.equal(changed.snapshot.support.review_decisions, undefined);
  const amended = structuredClone(next.snapshot);
  amended.mandates.fund.params.maximum = 120;
  assert.notEqual(supportReview(amended).pending.find(r => r.commitment).review_id, id);
  assert.notEqual(supportReview(changed.snapshot).pending.find(r => r.commitment).review_id, id);
  await assert.rejects(simulateTurn(changed.snapshot, { ...opts, support_reviews: [decision] }), /复查/);
});

import { deriveClasses } from "../dist/reproduction.js";
import { recentMean } from "../dist/economic-signal.js";
import { pop, mandate } from "./fixtures.mjs";

test("收入来源突变时，近期加权改变分类，默认窗口可复现", async () => {
  assert.equal(recentMean([1, 1, 7]), 3);
  assert.equal(recentMean([1, 1, 7], "weighted-v1"), 4);
  const classify = signal_version => {
    const w = funded();
    w.signal_version = signal_version;
    w.actors.family = pop("family", "home", { T0: 1 }, {
      tick_wage_income: 100, tick_claim_income: 0, tick_operating_income: 0,
      income_history: [{ claim_income: 100, wage_income: 0, operating_income: 0 }],
    });
    w.mandates.owner = mandate("owner", "pool", "own_pool", "family", { principal_id: "family", starts_at_tick: 0 });
    deriveClasses(w);
    return w.actors.family.derived_class;
  };
  assert.equal(classify("window-v1"), "地主/资产所有者阶级");
  assert.equal(classify("weighted-v1"), "无产阶级");
  await assert.rejects(simulateTurn(funded(), { ...opts, signal_version: "auto" }), /指标版本/);
});

test("期末估计按实绩复核，重复或越权无效，转向不代替出资", async () => {
  const { supportReview } = await import("../dist/index.js");
  const w=funded();
  w.support.positions[0].review_month=1;
  const first=await simulateTurn(w,opts);
  const {review_id}=supportReview(first.snapshot).pending[0];
  const bypass={review_id,action:"close",evidence:"普通提醒关闭"};
  await assert.rejects(simulateTurn(first.snapshot,{...opts,support_reviews:[bypass]}),/复查/);
  const decision={review_id,action:"redirect",beneficiary:"other",evidence:"实际订单",revisit_month:2};
  const next=await simulateTurn(w,{...opts,estimate_reviews:[decision]});
  assert.equal(next.snapshot.support.positions[0].beneficiary,"other");
  assert.equal(next.snapshot.actors.firm.cash,first.snapshot.actors.firm.cash);
  assert.equal(supportReview(next.snapshot).pending.length,0);
  assert.equal(next.months.at(-1).state_hash,next.state_hash);
  assert.equal(w.support.positions[0].beneficiary,"union");
  await assert.rejects(simulateTurn(w,{...opts,estimate_reviews:[decision,decision]}),/复核/);
  await assert.rejects(simulateTurn(w,{...opts,estimate_reviews:[{...decision,beneficiary:"unknown"}]}),/复核/);
});

test("现金变化提前触发估计复核，不改变正式表态", async () => {
  const w = funded();
  w.support.positions[0].cash_trigger = 0.5;
  const run = qty => simulateTurn(w, { ...opts, commands: [statement(), reserve(), draw(qty)] });
  const below = await run(59);
  const at = await run(60);
  const due = result => supportReview(result.snapshot).pending.filter(row => row.reason === "review_due");
  assert.deepEqual(due(below), []);
  assert.deepEqual(due(at).map(item => item.position), ["estimate"]);
  assert.equal(at.snapshot.support.positions[1].review_month, 2);
  assert.equal(at.snapshot.actors.firm.cash, 60);
});
