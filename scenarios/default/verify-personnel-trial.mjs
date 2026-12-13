import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { CampaignRuntime } from "@worldsim/runtime";
import { activeAppointment } from "@worldsim/core";
import { personnelEconomy } from "./personnel-trial.mjs";
import { POLITICAL_FIXTURE } from "./political-fixture.mjs";

const dir = process.argv[2];
if (!dir) throw new Error("请指定已完成的人事试局目录");
const read = file => readFile(join(dir,file),"utf8");
const json = async file => JSON.parse(await read(file));
const { host } = await json("credentials.json");
const policy = await json("pilot-policy.json");
assert.ok([1,2].includes(policy.personnel_trial));
const rt = new CampaignRuntime(join(dir,"campaign.sqlite"));
const branch = "main";
const { seat, nominator, dissenter, office, candidate, incumbent, matter } = POLITICAL_FIXTURE;
const voters = [nominator,dissenter].map(id=>"actor:"+id).sort();
try {
  const head = rt.worldView(host,branch);
  const sent = rt.deliveries(host,branch);
  const replay = await rt.replay(host,branch);
  assert.equal(replay.at(-1).state_hash,head.state_hash);
  assert.deepEqual(rt.deliveries(host,branch),sent);
  const turns = head.snapshot.tick;
  assert.ok(turns >= 1);
  const monthly = [];
  for (const row of replay) {
    const { archive: period } = rt.chronicle(host,row.node_hash);
    if (!period?.bundle) continue;
    const node = rt.readArchivedNode(host,branch,row.node_hash);
    const { snapshot: w, sim_date } = node;
    const summary = personnelEconomy(w,rt.readSettlementJournal(host,branch,row.node_hash));
    assert.equal(period.adjudication.decision.decision,"approve");
    assert.equal(period.adjudication.decision.review_digest,period.adjudication.review_digest);
    assert.equal(period.submissions.length,1);
    assert.equal(period.submissions[0].decision.seat_id,seat);
    assert.notEqual(period.submissions[0].decision.submission_status,"offline_default");
    assert.equal(period.bundle.skill_uses[0].stage,"initial");
    assert.equal(period.adjudication.decision.skill_uses[0].stage,"final");
    const chair = activeAppointment(w.government.countries.SU,office,sim_date)?.person;
    assert.equal(period.submissions[0].decision.political_identity.person,chair);
    const done = await json("settlement-"+row.node_hash+".json");
    assert.ok(done.complete && done.published);
    if (policy.personnel_trial===2) {
      assert.equal(summary.month,w.economy_month);
      assert.ok([summary.works,summary.investment,summary.payroll,summary.worksWages].every(Number.isFinite));
      assert.ok(summary.worksWages<=summary.payroll && summary.worksWages<=summary.works);
      const notices = sent.filter(d=>d.kind==="activity" && d.payload.activity?.turn===w.tick);
      assert.deepEqual(notices.map(d=>d.seat_id).sort(),[seat,...voters].sort());
      if (monthly.length) for (const d of notices) assert.ok(d.payload.note.includes(String(monthly.at(-1).works)));
    }
    monthly.push({date:sim_date,chair,works:summary.works,investment:summary.investment,payroll:summary.payroll,
      worksWages:summary.worksWages, commands:period.bundle.commands.map(c=>c.op_type),
      signed:w.politics.matters[matter].approvals.length});
  }
  assert.equal(monthly.length,turns);
  const end = await json("settlement-" + head.node_hash + ".json");
  assert.ok(end.complete && end.published);
  const { archive } = rt.chronicle(host,head.node_hash);
  const { adjudication, submissions, bundle } = archive;
  assert.equal(adjudication.decision.decision,"approve");
  assert.equal(adjudication.decision.review_digest,adjudication.review_digest);
  assert.equal(bundle.skill_uses[0].stage,"initial");
  assert.equal(adjudication.decision.skill_uses[0].stage,"final");
  assert.deepEqual(submissions.map(s=>s.decision.seat_id),[seat]);
  assert.equal(submissions[0].decision.submission_status === "offline_default",false);
  const activity = rt.listActivityRounds(host,branch);
  assert.equal(activity.length,turns);
  const expected = [...voters,seat].sort();
  activity.sort((a,b)=>a.turn-b.turn);
  const attempts = (await read("seat-attempts.jsonl")).trim().split("\n").map(line=>JSON.parse(line));
  const submitted = activity[0].submitted_seats;
  const missing = expected.filter(id=>!submitted.includes(id));
  for (const round of activity) {
    assert.deepEqual(round.seats.slice().sort(),expected);
    assert.ok(round.submitted_seats.length);
    for (const id of expected) {
      if (!round.submitted_seats.includes(id)) assert.ok(attempts.some(r=>r.phase==="activity" &&
        r.round_id===round.activity_round_id && r.seat_id===id && r.status==="failed" && r.failure?.category));
    }
  }
  for (const id of voters) {
    assert.ok(attempts.some(r=>r.phase==="political" && r.seat_id===id && r.status==="political"));
  }
  assert.ok(submitted.length && submitted.length + missing.length === expected.length);
  const recipients = kind => sent.filter(s=>s.kind===kind).map(s=>s.seat_id).sort();
  assert.deepEqual([...new Set(recipients("political"))],voters);
  assert.deepEqual(recipients("briefing"),Array(turns).fill(seat));
  assert.deepEqual(recipients("receipt"),Array(turns).fill(seat));
  const agenda = head.snapshot.politics.matters[matter];
  for (const record of agenda.records) {
    assert.ok(sent.some(d=>d.kind==="political" && d.message_id===record.source && d.seat_id==="actor:"+record.actor));
  }
  const gov = head.snapshot.government.countries.SU;
  const current = id => activeAppointment(gov,id,head.sim_date)?.person;
  assert.equal(submissions[0].decision.political_identity.person,current(office));
  assert.equal(rt.queryPersonnel(host,{branch,country:"SU"}).available,3);
  if (current(office)===candidate) {
    assert.ok(agenda.records.some(r=>r.actor===nominator && r.input.kind==="propose"));
    for(const actor of [nominator,dissenter]) assert.ok(agenda.records.some(r=>r.actor===actor && r.input.kind==="sign"));
    assert.ok(gov.personnel.events.some(e=>e.person===candidate && e.type==="transfer" && gov.cases[e.case_id]?.applied));
    if(policy.verified_deputy) assert.equal(current("SU/audit"),"SU/person/relief");
  } else {
    assert.equal(current(office),incumbent);
    assert.equal(current("SU/audit"),candidate);
  }
  const metrics = (await read("seat-request-metrics.jsonl")).trim().split("\n").map(row=>JSON.parse(row));
  const calls = metrics.filter(r=>r.kind==="model");
  const questions = rt.gmQuestions(host,branch);
  const answers = questions.flatMap(q=>q.answers);
  const received = answers.filter(a=>a.model_inputs?.length);
  console.log(JSON.stringify({
    monthly, questions:questions.length,answers:answers.length,received:received.length,
    received_at_consultation:received.filter(a=>a.model_inputs.some(i=>i.phase_id.startsWith("consult/"))).length,
    unanswered:rt.hostInboxState(host,branch).unanswered_count,
    activity_by_turn:activity.map(a=>[a.turn,a.submitted_seats.length,a.stats.gm_initiatives]),
    verified_deputy: Boolean(policy.verified_deputy), date: head.sim_date, replay:"verified", nodes:replay.length,
    submitted_activity:submitted.length, missing_activity:missing, motions:activity[0].stats.gm_initiatives,
    letters:metrics.filter(r=>r.operation==="seat_send_letter" && r.ok).length,
    requests:agenda.records.map(r=>[r.actor,r.input.kind]), chair:current(office), audit:current("SU/audit"),
    policy_rate:head.snapshot.state_economy.SU.central_bank.policy_rate, commands:bundle.commands.map(c=>c.op_type),
    observed_by_phase:Object.fromEntries([...new Set(calls.map(r=>r.phase))].map(phase=>[phase,calls.filter(r=>r.phase===phase).length])),
    missing_usage:calls.filter(r=>!r.usage).length,
  }));
} finally { rt.close(); }
