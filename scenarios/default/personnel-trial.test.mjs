import assert from "node:assert/strict";
import { test } from "node:test";
import { activeAppointment, effectiveGrants, staffingReport } from "@worldsim/core";
import { pilotOptions } from "./pilot-adjudication.mjs";
import { defaultOpening } from "./scenario.mjs";
import { POLITICAL_FIXTURE } from "./political-fixture.mjs";
import { personnelTrial, personnelTrialProfiles } from "./personnel-trial.mjs";

test("人事试局只复用制度，保留真实主持与三名决策人，不接入固定应答", () => {
  const opts = { "activity-round": true, "personnel-trial": true, reviewer: "llm", "gm-actor": "Codex" };
  const trial = pilotOptions(opts);
  assert.deepEqual([trial.enabled,trial.live,trial.offline,trial.actor,trial.fixture],[true,true,false,"Codex",undefined]);
  assert.throws(()=>pilotOptions({ ...opts, "mock-llm": true }), /personnel-trial/);
  assert.throws(()=>pilotOptions({ ...opts, countries:"US" }), /personnel-trial/);
  assert.throws(()=>pilotOptions({ ...opts, "regional-config":"other" }), /personnel-trial/);
  assert.throws(()=>pilotOptions({ "verified-deputy": true }), /personnel-trial/);
  assert.equal(pilotOptions({ ...opts, "verified-deputy": true }).verifiedDeputy,true);
});

test("同一人事提案有无具名合格后备均为三人，资格证明既不补岗也不代签", () => {
  const { world, date } = defaultOpening();
  const { seat, nominator, dissenter, matter, candidate, incumbent, office } = POLITICAL_FIXTURE;
  for (const verified of [false, true]) {
    const w = personnelTrial(world,verified);
    const gov = w.government.countries.SU;
    const report = staffingReport(gov,date);
    assert.equal(report.available,3);
    assert.equal(report.people.length,verified ? 3 : 2);
    assert.equal(activeAppointment(gov,office,date).person,incumbent);
    assert.equal(activeAppointment(gov,"SU/audit",date).person,candidate);
    assert.equal(report.people.find(p => p.person === candidate).assigned_hours,160);
    assert.deepEqual(w.politics.matters[matter].approvals,[]);
    assert.deepEqual(w.politics.matters[matter].records,[]);
    assert.equal(w.politics.matters[matter].text.includes("SU/person/relief"),verified);
    assert.deepEqual(effectiveGrants(w,nominator,date)[0].permissions,["propose","sign"]);
    assert.deepEqual(effectiveGrants(w,dissenter,date)[0].permissions,["amend","sign"]);
    const roles = personnelTrialProfiles(verified);
    assert.deepEqual(Object.keys(roles).sort(),[seat,"actor:"+nominator,"actor:"+dissenter].sort());
    for(const role of Object.values(roles)) assert.equal(role.objective.includes("SU/person/relief"),verified);
  }
  assert.equal(world.government.countries.SU.personnel,undefined);
  assert.equal(world.politics.matters[matter],undefined);
});

test("席位利益复用本币预算、经营者和住户，分席材料按已结算月份生成", async () => {
  const { personnelEconomy, personnelNotes } = await import("./personnel-trial.mjs");
  const { simulateTurn } = await import("@worldsim/core");
  const { world,date } = defaultOpening();
  const { seat,nominator,dissenter } = POLITICAL_FIXTURE;
  const start = personnelTrial(world,true);
  const x = personnelEconomy(start);
  assert.equal(x.works,null);
  assert.equal(x.payroll,null);
  assert.equal(start.support.positions.length,3);
  assert.equal(Object.keys(start.government.countries.SU.personnel.links).length,3);
  assert.deepEqual(start.support.positions.map(r=>r.subject),[x.contractor,x.workers,x.treasury]);
  for (const id of [x.contractor,x.workers,x.treasury]) assert.deepEqual(start.actors[id],world.actors[id]);
  const initial = personnelNotes(start,date);
  assert.ok(initial[seat].includes("共同处理"));
  assert.ok(initial["actor:"+nominator].includes("曾推荐"));
  assert.ok(!initial["actor:"+nominator].includes("据称"));
  assert.ok(initial["actor:"+dissenter].includes("据称"));
  assert.ok(!initial["actor:"+dissenter].includes("曾推荐"));
  const preview = await simulateTurn(start,{ start_date:date,months:1,economy_version:"dynamic-market-v2" });
  const after = preview.snapshot;
  const y = personnelEconomy(after);
  assert.equal(y.worksWages,null);
  assert.equal(personnelEconomy(after,[]).worksWages,0);
  const z = personnelEconomy(after,preview.journal);
  assert.equal(z.worksWages,321750);
  assert.ok(z.payroll>z.worksWages);
  assert.equal(personnelEconomy(after,preview.journal.map(r=>({...r,month:0}))).worksWages,null);
  assert.ok(y.investment>0 && y.payroll>0 && y.month===1);
  assert.equal(y.works,after.fiscal_reports.find(r=>r.country_id==="SU").spend_public_works);
  const notes = personnelNotes(after,"1936-02-01",preview.journal);
  assert.ok(Object.values(notes).every(note=>note.includes("实付工资 321750")));
  assert.ok(notes[seat].includes(String(y.works)));
  assert.ok(notes["actor:"+dissenter].includes(String(y.payroll)));
  assert.ok(notes["actor:"+nominator].includes(String(y.investment)));
  assert.equal(world.support,undefined);
});

test("附条件任免核实当前版本和经办任期，工资不足或漏补位整案失败", async () => {
  const { applyGovernmentChange, implementationFollowups } = await import("@worldsim/core");
  const { world,date }=defaultOpening();
  const base=personnelTrial(world,true,true);
  const { matter, candidate, incumbent }=POLITICAL_FIXTURE;
  const act=(w,political,operations=[],extra={})=>applyGovernmentChange(w,{
    mode:"procedure",country:"SU",date,evidence:{status:"verified",source:"核验案卷"},reason:"任免测试",
    operations,...(political?.length && {political}),...extra,
  });
  const proof=(task,office)=>({kind:"certify_task",matter,task,appointment:"SU/appointment/"+office,revision:1});
  const first=act(base,[proof("inventory","audit")]);
  const second=act(first,[{kind:"revise_matter",matter,text:"再审"}]);
  assert.equal(second.politics.matters[matter].certificates,undefined);
  assert.throws(()=>act(second,[proof("inventory","audit")]),/版本/);
  assert.throws(()=>act(base,[proof("payroll","audit")]),/经办/);
  const voters=[["nominator","finance","countersign"],["dissenter","head","approve"]];
  const records=voters.map(([name])=>({id:"sign/"+name,actor:"SU/"+name,grant:matter+"/"+name,
    source:"通知",at:date,revision:1,input:{kind:"sign"}}));
  const effects=[
    {kind:"move_person",move:{type:"dismiss",id:"dismiss",person:incumbent,from:"SU/appointment/premier"}},
    {kind:"move_person",move:{type:"transfer",id:"transfer",person:candidate,from:"SU/appointment/audit",
      to:{office:"SU/premier",id:"SU/appointment/new",hours:160},pool:"SU/central"}},
    {kind:"move_person",move:{type:"appoint",id:"relieve",person:"SU/person/relief",
      to:{office:"SU/audit",id:"SU/appointment/relief",hours:160}}},
  ];
  const pass=(w,change)=>act(w,[{kind:"register_actions",matter,records},{kind:"freeze_vote",matter},{kind:"enact_matter",matter}],
    [{kind:"open_case",id:"case",title:"换任",office:"SU/finance",person:"SU/person/finance",procedure:matter,effects:change},
      ...voters.map(([,o,step])=>({kind:"record_step",case_id:"case",step,mode:"vote",votes:[{
        office:"SU/"+o,person:"SU/person/"+o,choice:"yes"}]}))]);
  const enact=(w,change=effects)=>act(w,[],change,{mode:"enact",case_id:"case"});
  const open=pass(first,effects);
  assert.throws(()=>enact(open),/排期/);
  const ready=act(open,[proof("payroll","finance")]);
  const insufficient=structuredClone(ready);
  insufficient.state_economy.SU.budget.lines[2].monthly_cap=200000;
  assert.throws(()=>enact(insufficient),/工资预算/);
  const missing=effects.slice(0,2);
  assert.throws(()=>enact(pass(act(first,[proof("payroll","finance")]),missing),missing),/同步/);
  assert.throws(()=>act(ready,[proof("review","finance")]),/阶段/);
  const done=enact(ready);
  assert.equal(activeAppointment(done.government.countries.SU,"SU/premier",date).person,candidate);
  assert.equal(activeAppointment(open.government.countries.SU,"SU/premier",date).person,incumbent);
  assert.deepEqual(implementationFollowups(ready), []);
  assert.equal(implementationFollowups(done)[0].due, false);
  assert.equal(implementationFollowups({...done, economy_month:4})[0].due, true);
  const reviewed=act(done,[proof("review","finance")]);
  assert.equal(reviewed.politics.matters[matter].certificates.length,3);
  assert.deepEqual(implementationFollowups(reviewed), []);
});
