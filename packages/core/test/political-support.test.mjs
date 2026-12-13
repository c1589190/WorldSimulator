import test from "node:test";
import assert from "node:assert/strict";
import { simulateBallots } from "../dist/index.js";

function election(spending = 0, source = "初始记录") {
  return {
    id: "poll", seed: "1936", rule: { kind: "plurality" }, districts: [{ id: "d" }],
    candidates: ["A", "B"].map(id => ({ id, list: id, district: "d" })),
    groups: [1000, 700].map((A, i) => ({ id: "g" + i, district: "d", eligible: 10000, turnout_bp: 6500,
      preferences: { A, B: 2000 - A }, sensitivity: { A: 0, B: 0 } })),
    signals: [{ district: "d", list: "A", policy: 0, spending, source }],
  };
}

test("旧模拟保留 1936 固定种子下的两组计票及来源标签对照", () => {
  for (const [spending, A] of [[0, 5624], [500, 7127]]) {
    const result = simulateBallots(election(spending));
    assert.equal(result[0].source, "aggregate/v1");
    assert.deepEqual(result[0].votes, { A, B: 13074 - A });
    assert.deepEqual(simulateBallots(election(spending, "改名")), result);
  }
});

import { currentPositions, simulateTurn } from "../dist/index.js";
import { opening, order, opts, stance } from "./support-fixture.mjs";

test("同一企业分议题表态，换代表不转移产权、支付权限和原决定", async () => {
  const base = opening();
  const invest = order("fund", "RecordSupport", stance("invest"));
  const oppose = order("veto", "RecordSupport", stance("against", "appointment", "oppose"));
  const a = await simulateTurn(base, { ...opts, commands: [invest, oppose] });
  assert.deepEqual(currentPositions(a.snapshot).map(p => [p.origin, p.issue, p.stance]), [
    ["opening", "investment", "support"], ["decision", "investment", "support"], ["decision", "appointment", "oppose"]]);
  const updated = { ...opts, start_date: "1936-02-01", authority: { seats: { delegate: {
    operator_id: "successor", actor_ids: ["firm"] } } } };
  const b = await simulateTurn(a.snapshot, updated);
  assert.deepEqual(b.snapshot.support, a.snapshot.support);
  assert.deepEqual(b.snapshot.mandates, base.mandates);
  assert.deepEqual(b.snapshot.funds, base.funds);
  assert.equal(b.snapshot.politics, undefined);
  await assert.rejects(simulateTurn(base, { ...opts, commands: [
    order("fake", "TransferMoney", { qty: 1, recipient: "union" })] }), /权源/);
  await assert.rejects(simulateTurn(base, { ...opts, commands: [invest, { ...invest, cmd_id: "dup" }] }), /重复/);
});

import { freezeReach } from "../dist/index.js";
import { funded, statement, reserve, draw } from "./support-fixture.mjs";
import { mandate } from "./fixtures.mjs";

function campaign() {
  const w = funded();
  w.mandates.out = mandate("out", "firm", "record_outreach", "firm", { principal_id: "firm" });
  w.support.resources = ["print", "volunteer", "hours"].map(kind => ({
    id: kind, kind, capacity: kind === "hours" ? 4 : 5000, subjects: ["firm"], month: 1, source: "roster",
    ...(kind === "print" ? { provider: "press" } : {}), contacts_per_hour: 1000,
  }));
  w.politics = { elections: { poll: { ...election(), ballots: [], reach: {
    version: "reach/v2", issue: "investment", cutoff_month: 1, responses: [] } } } };
  return w;
}
function visit(id, overrides = {}) {
  return order(id, "RecordOutreach", { id, issue: "investment", election: "poll", district: "d", group: "g0",
    list: "A", crew: "hours", channel: "volunteer", work_record: "time/" + id, delivery_record: "delivery/" + id,
    hours: 1, supplied: 1000, contacts: 1000, unique: 1000, evidence: "roster", outcome: "delivered", ...overrides }, "out");
}
const print = visit("printed", { payment_request: "first", service_record: "receipt", channel: "print", offset: 0 });
const buy = [statement(), reserve(), draw()];
const campaignTurn = commands => simulateTurn(campaign(), { ...opts, commands });
test("印刷须有实际支付，志愿服务争用同一批人，重叠去重并保留未知区间", async () => {
  await assert.rejects(campaignTurn([...buy.slice(0, 2), print]), /实付/);
  await assert.rejects(campaignTurn([...buy, print, visit("dup", { delivery_record: "delivery/printed" })]), /重复/);
  await assert.rejects(campaignTurn([visit("first"), visit("next", { work_record: "time/first" })]), /重复/);
  const { snapshot } = await campaignTurn([...buy, print, visit("walk", { offset: 500 }), visit("unknown"),
    visit("short", { hours: 3, contacts: 2000, supplied: 5000 }), visit("exhausted")]);
  const rows = snapshot.support.outreach;
  assert.deepEqual(rows.map(r => r.applied_hours), [1,1,1,1,0]);
  assert.deepEqual(rows.map(r => r.applied_units), [1000,1000,1000,3000,0]);
  const result = freezeReach(snapshot, snapshot.politics.elections.poll).inputs;
  assert.deepEqual(result.map(r => [r.lower, r.upper]), [[1500,2500],[0,0],[0,0],[0,0]]);
  assert.equal(rows[3].verified_unique, 0);
  assert.equal(rows[4].verified_contacts, 0);
  for (const outcome of ["failed","unverified"]) {
    const failed = await campaignTurn([...buy, visit("printed", { ...print.payload, outcome })]);
    assert.equal(failed.snapshot.support.outreach[0].verified_unique, 0);
    assert.equal(failed.snapshot.actors.press.cash, 60);
  }
});

test("reach/v2 分离参与与偏好，未覆盖或无响应不加分，来源改名和迟到材料不改冻结票", async () => {
  const { snapshot: world } = await campaignTurn([visit("first", { offset: 0 })]);
  const e = world.politics.elections.poll;
  const base = simulateBallots(election())[0].votes;
  const count = (turnout_bp, preference) => {
    e.reach.responses = turnout_bp === undefined ? [] : [{ group: "g0", list: "A", turnout_bp, preference }];
    e.frozen_reach = freezeReach(world, e);
    return simulateBallots(e)[0].votes;
  };
  assert.deepEqual(count(), base);
  assert.ok(e.frozen_reach.inputs[0].missing_response);
  assert.deepEqual(count(0,0), base);
  assert.equal(e.frozen_reach.inputs[0].missing_response, false);
  const turnout = count(1000,0);
  assert.equal(turnout.A + turnout.B, 13174);
  assert.equal(e.frozen_reach.inputs[0].preference_delta, 0);
  const vote = count(0,5000);
  assert.ok(vote.A > base.A);
  assert.equal(vote.A + vote.B, 13074);
  assert.deepEqual(e.frozen_reach.inputs.map(r => r.preference_delta), [500,0,0,0]);
  world.support.outreach[0].subject = "renamed";
  world.support.outreach.push({ ...world.support.outreach[0], month: 2, offset: 1000 });
  assert.deepEqual(count(0,5000), vote);
  world.support.outreach.length = 0;
  assert.deepEqual(simulateBallots(e)[0].votes, vote);
  assert.deepEqual(count(1000,5000), base);
  e.signals[0].spending = 10;
  assert.throws(() => count(0,1), /竞选分值/);
  assert.throws(() => simulateBallots(e), /竞选分值/);
});

import { supportReview } from "../dist/index.js";
test("复查依原决定链延续、改变、撤回，控制权失效不自动改写支持或账簿", async () => {
  const commands = [statement(), reserve(), draw(), ...[
    ["extend","support","yes"],["switch","oppose","extend"],["stop","withdraw","switch"],
  ].map(([id, choice, previous]) => order(id, "RecordSupport", { ...stance(id, "investment", choice), previous }))];
  const { snapshot } = await simulateTurn(funded(), { ...opts, commands });
  assert.deepEqual(currentPositions(snapshot).map(r => r.id), ["estimate","stop"]);
  assert.equal(supportReview(snapshot).pending[0].reason, "partly_paid");
  assert.equal(snapshot.support.commitments[0].remaining, 40);
  const revised = structuredClone(snapshot);
  revised.mandates.fund.active = false;
  assert.equal(supportReview(revised).pending[0].reason, "authority_changed");
  const { snapshot: next } = await simulateTurn(snapshot, { ...opts, start_date: "1936-02-01", months: 2 });
  assert.deepEqual(supportReview(next).pending.map(r => r.reason), ["review_due","expired_balance"]);
  assert.equal(next.support.commitments[0].paid, 60);
  assert.equal(next.support.commitments[0].remaining, 0);
});

test("两个组织共用同一工时池，不能重复登记名册、送达或重复提供资源", async () => {
  const w = campaign();
  for (const r of w.support.resources) r.subjects.push("union");
  w.mandates.joint = mandate("joint", "union", "record_outreach", "union", { principal_id: "union" });
  const authority = { seats: { ...opts.authority.seats, labor: { operator_id: "official", actor_ids: ["union"] } } };
  const first = visit("enterprise", { hours: 3 });
  const second = { ...visit("labor", { hours: 3 }), authority_claim: { seat_id: "labor", operator_id: "official",
    principal_id: "union", actor_id: "union", mandate_id: "joint", target_id: "union", effective_tick: 1 } };
  const run = command => simulateTurn(w, { ...opts, authority, commands: [first, command] });
  const result = await run(second);
  assert.deepEqual(result.snapshot.support.outreach.map(row => row.applied_hours), [3,1]);
  for (const key of ["delivery_record","work_record"]) {
    await assert.rejects(run({ ...second, payload: { ...second.payload, [key]: first.payload[key] } }), /重复/);
  }
  w.support.resources.push({ ...w.support.resources[0] });
  await assert.rejects(run(second), /重复/);
});
