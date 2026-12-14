import assert from "node:assert/strict";
import test from "node:test";
import { passageAvailable, simulateTurn, validateOpening } from "@worldsim/core";
import { diplomaticOpening, offices } from "./diplomatic-fixture.mjs";

function agreement() {
  return {agreement_id:"river",countries:["XA","XB"],from_month:1,through_month:3,corridors:["AX"],visibility:"public",
    signatures:["XA","XB"].map((country,i)=>({
      country,seat:offices[i?"b":"a"],mandate:country+"/trade",payment:country+"/treaty_payment",
      office:country+"/office/"+(i?"other":"head"),appointment:country+"/term/"+(i?"other":"head"),
      person:country+"/person/"+(i?"other":"head"),
    })),
    clauses:[
      {id:"grant",kind:"aid",text:"山地援助",due_month:1,payer:"XA",currency:"A",amount:10},
      {id:"credit",kind:"loan",text:"密约贷款",secret:true,due_month:1,repay_month:2,payer:"XA",currency:"A",amount:100,interest:10},
      {id:"ban",kind:"sanction",text:"逾期暂停",secret:true,from_month:2,corridors:["AX"],if_breach:"credit"},
    ]};
}
const run = (opening, pact, months=3) => simulateTurn(opening.world, {
  economy_version:"dynamic-market-v2",months,start_date:opening.date,trade_agreements:[pact],substrate:opening.settings.topology,
});
const paid = result => result.snapshot.trade_agreements[0].performance;
const residual = result => Math.max(...result.months.flatMap(m=>Object.entries(m.conservation).filter(([k])=>k!=="tick").map(([,n])=>Math.abs(n))));

test("同轮三个月沿用上一子步的履约实绩，国库支付换汇并按放款本金偿还，账本守恒", async ()=>{
  const {opening} = await diplomaticOpening({months:3});
  const terms = agreement();
  const trial = await run(opening,terms);
  assert.equal(terms.performance,undefined);
  assert.deepEqual(paid(trial).map(p=>[p.kind,p.month,p.paid,p.debit,p.credit,p.debit_currency,p.credit_currency]),
    [["aid",1,10,10,5,"A","B"],["loan",1,100,100,50,"A","B"],["repayment",2,110,55,110,"B","A"]]);
  assert.ok(passageAvailable(trial.snapshot,"AX"));
  assert.ok(residual(trial)<1e-5);
  const vs = await run(opening,{...terms,clauses:[]});
  assert.equal(trial.snapshot.actors["XA/treasury"].cash,vs.snapshot.actors["XA/treasury"].cash);
  assert.equal(trial.snapshot.actors["XB/treasury"].cash,vs.snapshot.actors["XB/treasury"].cash);
  const first = await run(opening,terms,1);
  const firstVs = await run(opening,vs.snapshot.trade_agreements[0],1);
  assert.equal(first.snapshot.actors["XA/treasury"].cash,firstVs.snapshot.actors["XA/treasury"].cash-110);
  assert.equal(first.snapshot.actors["XB/treasury"].cash,firstVs.snapshot.actors["XB/treasury"].cash+55);
  const replay = await run(opening,terms);
  assert.equal(replay.state_hash,trial.state_hash);
  assert.deepEqual(replay.journal,trial.journal);
});

test("撤销支付委托、到期卸任、余额不足、外汇渠道中断分别留证，违约制裁优先于原通行许可", async ()=>{
  for (const cause of ["mandate","vacant","funds","clearing"]) {
    const {opening} = await diplomaticOpening(cause==="vacant"?{deadlineB:"1901-02-01"}:{});
    const terms = agreement();
    if(cause==="mandate") opening.world.mandates["XB/treaty_payment"].active = false;
    if(cause==="funds") terms.clauses[1].interest = 1000;
    if(cause==="clearing") opening.world.monetary.channels = [];
    const trial = await run(opening,terms);
    const failed = paid(trial).filter(p=>p.status==="breach" && p.clause_id==="credit");
    assert.equal(failed.length,1,cause);
    assert.equal(failed[0].paid,0);
    assert.equal(failed[0].reason,["mandate","vacant"].includes(cause)?"authority":cause);
    assert.equal(failed[0].kind,cause==="clearing"?"loan":"repayment");
    assert.equal(paid(trial).filter(p=>p.kind==="repayment").length,cause==="clearing"?0:1);
    assert.equal(passageAvailable(trial.snapshot,"AX"),false);
    assert.ok(residual(trial)<1e-5);
  }
});

test("金额小于最小币值、错引币种、重复编号、制裁条件泄密或伪造实付均被拒绝", async ()=>{
  const {opening} = await diplomaticOpening();
  for (const change of [{amount:1.001},{id:"grant"},{currency:"B"},{repay_month:1},{payer:"XC"}]) {
    const terms = agreement();
    Object.assign(terms.clauses[1],change);
    await assert.rejects(run(opening,terms),/条约|条款/);
  }
  const bad = agreement();
  bad.clauses[2].secret = false;
  await assert.rejects(run(opening,bad),/制裁/);
  const trial = await run(opening,agreement());
  const copied = structuredClone(trial.snapshot);
  copied.trade_agreements[0].performance[1].paid += 1;
  assert.throws(()=>validateOpening(copied),/实绩/);
});
