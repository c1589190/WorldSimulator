import assert from "node:assert/strict";
import test from "node:test";
import { applyGovernmentChange, compactWorld, freezeReach, simulateBallots, simulateTurn } from "../dist/index.js";
import { mandate } from "./fixtures.mjs";
import { draw, funded, opts, order, reserve, statement } from "./support-fixture.mjs";

const source = "合成分发记录", issue = "investment";
const electorate = {
  id: "e", phase: "announced", seed: "1936", ballots: [], signals: [], rule: { kind: "plurality" },
  districts: [{ id: "d" }], candidates: ["union","other"].map(id => ({ id, person: id, district: "d" })),
  groups: [{ id: "g", district: "d", eligible: 10000, turnout_bp: 6500, preferences: { union: 1000, other: 1000 } }],
  reach: { version: "reach/v2", cutoff_month: 1, issue, responses: [{ group: "g", list: "union", turnout_bp: 200, preference: 500 }] },
};
function opening({ cash = 120, hours = 5, strength = 5, response = true } = {}) {
  const w = funded();
  w.economy_month = 0;
  w.actors.firm.cash = cash;
  w.support.positions[0].strength = strength;
  w.mandates.work = mandate("work","firm","record_outreach","firm",{principal_id:"firm"});
  const configured = applyGovernmentChange(w, { country: "home", date: opts.start_date, mode: "procedure",
    operations: [], evidence: { status: "estimated", source }, reason: source, political: [{ kind: "configure",
      support: { resources: [
        { id: "crew", kind: "hours", capacity: hours, month: 1, subjects: ["firm"], source },
        { id: "print", kind: "print", provider: "press", capacity: 5000, contacts_per_hour: 1000, month: 1, subjects: ["firm"], source },
        { id: "visit", kind: "volunteer", capacity: 5000, contacts_per_hour: 1000, month: 1, subjects: ["firm"], source },
      ] },
    }] });
  const election = structuredClone(electorate);
  if (!response) election.reach.responses = [];
  configured.politics.elections.e = election;
  return compactWorld(configured);
}
function support(contribute) {
  const item = statement();
  item.payload.contribute = contribute;
  return item;
}
function visit(payload = {}) {
  return order("outreach","RecordOutreach",{ id:"dispatch", position:"yes", issue, election:"e", district:"d", group:"g",
    list:"union", channel:"visit", crew:"crew", work_record:"hours", delivery_record:"mail", hours:5, supplied:5000,
    contacts:5000, unique:5000, offset:0, outcome:"delivered", evidence:source, ...payload },"work");
}
const print = visit({ channel:"print", payment_request:"first", service_record:"service" });
const settle = async (world, commands) => (await simulateTurn(world,{ ...opts, commands })).snapshot;

test("同一支持意愿对照余额、工时和送达，单改 GM 判断不改变选票或权源", async () => {
  const rows = [];
  for (const setting of [{}, { cash:20 }, { hours:2 }, { refuse:true }, { response:false }, { strength:1 }]) {
    const base = opening(setting);
    const active = !setting.refuse;
    const cap = { ...reserve(), quantity_policy:"best_effort" };
    const snapshot = await settle(base, [support(active), ...(active ? [cap, draw(Math.min(setting.cash ?? 120,60)), print] : [])]);
    const election = { ...snapshot.politics.elections.e, frozen_reach: freezeReach(snapshot,snapshot.politics.elections.e) };
    const input = election.frozen_reach.inputs.find(row => row.list === "union");
    const funding = snapshot.support.commitments?.[0];
    const outreach = snapshot.support.outreach?.[0];
    rows.push([funding?.reserved ?? 0, funding?.paid ?? 0, outreach?.applied_hours ?? 0,
      outreach?.verified_unique ?? 0, input.turnout_delta, input.preference_delta, simulateBallots(election)[0].votes.union]);
    assert.equal(snapshot.support.resources,undefined);
    assert.deepEqual(snapshot.mandates,base.mandates);
    assert.deepEqual(snapshot.politics.grants,{});
    assert.equal(snapshot.support.positions[1].stance,"support");
    assert.equal(snapshot.support.positions[1].contribute,active);
    assert.equal(snapshot.actors.press.cash,funding?.paid ?? 0);
    assert.equal(input.missing_response,setting.response === false);
    if (setting.hours) assert.equal(outreach.reason,"capacity_shortfall");
    if (setting.refuse) assert.equal(snapshot.actors.firm.earmarked,undefined);
  }
  // 预留、实付、实际工时、可核实的去重人数、参与基点增量、偏好权重增量、得票。
  assert.deepEqual(rows, [
    [100,60,5,5000,100,250,3679], [20,20,5,5000,100,250,3679], [100,60,2,0,0,0,3266],
    [0,0,0,0,0,0,3266], [100,60,5,5000,0,0,3266], [100,60,5,5000,100,250,3679],
  ]);
});

test("估计、拒绝、旧决定、错候选对象、错委托均不能动用资金或工时，失败不污染原账", async () => {
  const base = opening();
  const wrong = statement();
  wrong.authority_claim.principal_id = "other";
  const spoof = structuredClone(base);
  spoof.mandates.position.principal_id = "other";
  await assert.rejects(settle(spoof,[wrong]),/本主体委托/);
  for (const commands of [
    [visit({position:"estimate"})], [{...reserve(), payload:{...reserve().payload,position:"estimate"}}],
    [support(false), reserve()], [support(false), visit()], [statement(),visit()],
    [support(true), visit({list:"other"})], [support(true), visit({position:"estimate"})],
    [support(true), {...visit(), payload: Object.fromEntries(Object.entries(visit().payload).filter(([key])=>key!=="position"))}],
    [support(true), order("replace","RecordSupport",{...support(false).payload,previous:"yes",id:"later"}), visit()],
  ]) await assert.rejects(settle(base,commands),/支持|拒绝/);
  assert.deepEqual(base,opening());
  const declared = await settle(base,[support(true)]);
  assert.equal(declared.support.commitments,undefined);
  assert.equal(declared.support.outreach,undefined);
  assert.equal(declared.actors.firm.cash,120);
  assert.equal(declared.actors.press.cash,0);
  const positive = await settle(base,[support(true),visit()]);
  assert.equal(positive.support.outreach[0].verified_unique,5000);
  assert.equal(positive.actors.firm.cash,120);
});
