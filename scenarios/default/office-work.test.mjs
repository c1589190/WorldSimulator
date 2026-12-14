import {createServer} from "node:http";
import {runActivityRound} from "@worldsim/decision-agent";
import assert from "node:assert/strict";
import {test} from "node:test";
import {CampaignRuntime,createRuntimeServer,RuntimeMcpClient,runtimeMcpUrl} from "@worldsim/runtime";
import {applyGovernmentChange} from "@worldsim/core";
import {readBaseline} from "./baseline.mjs";
import {personnelTrial,personnelTrialProfiles,auditSeat} from "./personnel-trial.mjs";
import {POLITICAL_FIXTURE as fixture} from "./political-fixture.mjs";
import {pilotOptions} from "./pilot-adjudication.mjs";

const branch="main",country="SU",agenda={branch,country};
const {seat:chair,matter}=fixture;
const finance="actor:SU/nominator",reviewer="actor:SU/dissenter";
const seats=[chair,finance,reviewer,auditSeat];
const deadline="2099-03-01T00:00:00.000Z";
async function fixtureRuntime(t) {
  const opening=await readBaseline();
  const world=personnelTrial(opening.world,true,true,true);
  const rt=new CampaignRuntime(":memory:");
  const host=rt.initialize({...opening.settings,identity_policy:"person",months_per_turn:1,economy_rules_version:"dynamic-market-v2"},world,opening.date);
  const {server,close}=createRuntimeServer(rt);
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const url=runtimeMcpUrl("http://127.0.0.1:"+server.address().port);
  const clients=[];
  const connect=async token=>{
    const client=new RuntimeMcpClient(url,token,"office-work-test");
    clients.push(client);
    await client.connect();
    return client;
  };
  t.after(async()=>{await Promise.all(clients.map(c=>c.close()));await close();rt.close()});
  const gm=await connect(host);
  const operators={},tokens={};
  for (const id of seats) {
    const binding=await gm.call("bind_seat",{branch,seat_id:id,operator_id:"agent-"+id,operator_type:"ai_agent"});
    tokens[id]=binding.active_session_token;
    operators[id]=await connect(tokens[id]);
  }
  const round=await gm.call("gm_open_activity_round",{branch,seat_ids:seats,deadline,auto_deliver:true});
  const briefing=async id=>(await operators[id].call("seat_activity_status",{branch})).briefing;
  const request=async(id,choice,other={})=>{
    const note=(await briefing(id)).office_work?.[0];
    const items=note ? [{item_id:"filing",title:"仅供核验",detail:"原件保存在活动回合",kind:"office_work",visibility:"gm_only",
      office_work:{matter:note.matter,revision:note.revision,task:note.task,appointment:note.appointment,choice,...other}}] : [];
    return {activity:{branch,seat_id:id,turn:round.turn,base_node_hash:round.base_node_hash,
      activity_round_id:round.activity_round_id,submission_id:"office-response",activity_status:items.length?"active":"quiet",items}};
  };
  const send=async(id,choice,other)=>operators[id].call("seat_submit_activity",await request(id,choice,other));
  const read=()=>gm.call("gm_query_office_work",agenda);
  const publish=async sources=>{
    const {draft_id,version}=await gm.call("gm_save_office_work",{...agenda,sources});
    const ref={draft_id,version};
    const preview=await gm.call("gm_preview_government_change",ref);
    assert.deepEqual(preview.blockers,[]);
    const approval={...ref,digest:preview.digest};
    const node=await gm.call("gm_commit_government_change",approval);
    const receipt=await gm.call("gm_commit_government_change",{...approval,receipt_only:true});
    assert.equal(receipt.node_hash,node.node_hash);
    assert.equal(receipt.state_hash,node.state_hash);
    assert.equal(receipt.snapshot,undefined);
    return node;
  };
  return {gm,operators,rt,host,read,publish,send,briefing,request,round,tokens,runtime:"http://127.0.0.1:"+server.address().port};
}

test("四人经办通过真实 HTTP MCP 实收清单和工资排期，分批签审，两人确签后才有凭证",async t=>{
  assert.equal(pilotOptions({"office-trial":true,"activity-round":true}).live,true);
  assert.deepEqual(Object.keys(personnelTrialProfiles(true,true,true)).sort(),[...seats].sort());
  const {gm,operators,rt,host,read,publish,send,briefing,request}=await fixtureRuntime(t);
  const a=(await briefing(auditSeat)).office_work[0],p=(await briefing(finance)).office_work[0];
  assert.deepEqual(a.pending_offices,["SU/audit","SU/premier"]);
  assert.equal(a.material.applications[0].pending,480000);
  assert.equal(p.material.payroll.required,200000);
  assert.equal(p.material.payroll.wage_ceiling,380000*0.55);
  assert.equal((await briefing(reviewer)).office_work,undefined);
  assert.equal((await read()).responses.length,0);
  await assert.rejects(operators[chair].call("gm_query_office_work",agenda));
  const wrong=await request(auditSeat,"file");
  wrong.activity.seat_id=reviewer;
  await assert.rejects(operators[reviewer].call("seat_submit_activity",wrong));
  const publicItem=await request(finance,"file");
  publicItem.activity.items[0].visibility="public";
  await assert.rejects(operators[finance].call("seat_submit_activity",publicItem));
  const twice=await request(finance,"file");
  twice.activity.items.push({...twice.activity.items[0],item_id:"other"});
  await assert.rejects(operators[finance].call("seat_submit_activity",twice));
  await send(auditSeat,"file");
  await send(finance,"file");
  await send(chair,"file");
  await send(reviewer);
  assert.deepEqual((await read()).responses,[]);
  await gm.call("gm_close_activity_round",{branch});
  const first=await read();
  assert.equal(first.responses.length,3);
  const get=id=>first.responses.find(r=>r.seat_id===id).action;
  const source=id=>get(id).response.source;
  await assert.rejects(gm.call("gm_save_government_draft",{branch,change:{country,operations:[],mode:"procedure",date:"1936-01-01",
    reason:"手填签字",evidence:{status:"verified",source:"manual"},political:[get(finance)]}}));
  await publish([source(finance),source(chair)]);
  const next=await read();
  assert.equal(next.status.find(s=>s.task==="inventory").done,false);
  assert.equal(next.status.find(s=>s.task==="payroll").done,true);
  assert.equal(next.responses.length,1);
  await assert.rejects(gm.call("gm_save_office_work",{...agenda,sources:[source(chair)]}));
  await publish([source(auditSeat)]);
  const last=await read();
  assert.equal(last.status.filter(r=>r.done).length,2);
  assert.equal(last.responses.length,0);
  const snapshot=rt.worldView(host,branch).snapshot;
  assert.deepEqual(snapshot.government.countries.SU.office_load["1"].offices,{"SU/audit":16,"SU/finance":8,"SU/premier":16});
  assert.doesNotMatch(JSON.stringify(snapshot),/原件保存在活动回合/);
  const q=await gm.call("gm_query_matter",{...agenda,matter});
  assert.equal(q.matter.certificates.length,2);
  assert.equal(q.rights.length,2);
  await assert.rejects(gm.call("gm_query_matter",{branch,country:"GB",matter}));
  await assert.rejects(operators[chair].call("gm_query_matter",{...agenda,matter}));
  const observer=rt.grantSpectator(host);
  const view=rt.queryPolitics(observer,{branch}).politics.matters[matter];
  assert.ok(!view.filings && !view.certificates);
  const exported=rt.exportNode(host,branch);
  const imported=new CampaignRuntime(":memory:");
  t.after(()=>imported.close());
  const key=imported.importNode(exported);
  assert.deepEqual(imported.officeWork(key,branch,country).status,last.status);
  assert.equal((await rt.replay(host,branch)).length,3);
});

test("拒绝和延期独立留存，主持不能代签或从纯文字推断凭证",async t=>{
  const {gm,rt,host,read,publish,send}=await fixtureRuntime(t);
  await send(auditSeat,"decline");
  await assert.rejects(send(finance,"defer",{revisit_month:1}));
  await send(finance,"defer",{revisit_month:3});
  await gm.call("gm_close_activity_round",{branch});
  const answers=await read();
  assert.equal(answers.responses.length,2);
  await publish(answers.responses.map(r=>r.action.response.source));
  const current=await read();
  assert.equal(current.status.filter(s=>s.done).length,0);
  assert.ok(!current.seat_tasks.some(s=>s.seat_id===finance));
  const node=rt.worldView(host,branch);
  assert.equal(node.snapshot.government.countries.SU.office_load,undefined);
  assert.throws(()=>applyGovernmentChange(node.snapshot,{country,mode:"procedure",date:node.sim_date,
    operations:[],reason:"绕开本人办理",evidence:{status:"verified",source:"ad-hoc"},
    political:[{kind:"certify_task",matter,revision:1,task:"inventory",appointment:"SU/appointment/audit"}]}),/任务/);
});
test("活动驱动给每名人物实发身份，保留模型回件的结构，普通动议不生成签收",async t=>{
  const {gm,read,tokens,runtime}=await fixtureRuntime(t);
  const inputs=[];
  const relay=createServer(async(req,res)=>{
    let raw="";
    for await (const part of req) raw+=part;
    const [,profile,context]=JSON.parse(raw).messages;
    const b=JSON.parse(context.content).activity_briefing;
    inputs.push([JSON.parse(profile.content),b]);
    const item={item_id:"i",kind:"policy_initiative",title:"交接",detail:"申请签收。",visibility:"gm_only"};
    const work=b.office_work?.[0];
    if (work && b.seat_id!==finance) {
      const {matter,revision,appointment,task}=work;
      item.kind="office_work";
      item.office_work={matter,revision,appointment,task,choice:"file"};
    }
    res.writeHead(200,{"content-type":"application/json"});
    res.end(JSON.stringify({id:"sim-"+inputs.length,choices:[{message:{content:JSON.stringify({activity_status:"active",items:[item]})}}]}));
  });
  await new Promise(resolve=>relay.listen(0,"127.0.0.1",resolve));
  t.after(()=>new Promise(resolve=>relay.close(resolve)));
  const results=await runActivityRound({runtime,baseUrl:"http://127.0.0.1:"+relay.address().port,branch,apiKey:"fixture",
    model:"fixture",stream:false,memoryPath:":memory:",timeoutMs:18000,concurrency:1,politicalAdjudication:true},
    seats.map(id=>({id,token:tokens[id],role:"复核",objective:"核对本人材料"})));
  assert.deepEqual(results.map(r=>r.status),seats.map(()=>"submitted"));
  for(const [profile,b] of inputs) {
    assert.equal(profile.current_person.office,b.political_identity.office);
    assert.equal(profile.current_person.appointment,b.political_identity.appointment);
    assert.equal(profile.current_person.person,b.political_identity.person);
    if(b.seat_id===reviewer) {
      assert.equal(profile.current_person.office,"SU/head");
      assert.equal(profile.current_person.subject,"SU/dissenter");
      assert.ok(!b.office_work);
    }
  }
  await gm.call("gm_close_activity_round",{branch});
  const {responses}=await read();
  assert.deepEqual(responses.map(r=>r.seat_id).sort(),[chair,auditSeat].sort());
  assert.ok(responses.every(r=>r.action.response.choice==="file"));
});
