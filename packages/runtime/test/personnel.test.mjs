import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  activeAppointment, applyGovernmentChange, canonicalizeJson, effectiveGrants, formationTotals,
  importMilitaryFormation, newWorld, personnelHistory, simulateTurn, staffingReport,
} from "@worldsim/core";
import { actor, mandate, node, pop, zone } from "../../core/test/fixtures.mjs";
import { funded, draw, opts, reserve, statement } from "../../core/test/support-fixture.mjs";
import { CampaignRuntime, createRuntimeServer, RuntimeMcpClient, runtimeMcpUrl } from "../dist/index.js";

const evidence = { status: "verified", source: "合成干部名册" };
const opening = "1936-01-01", feb = "1936-02-01";
const change = (mode, operations, date = opening) => ({ mode, operations, country:"A", date, evidence, reason:"人员流动对照" });
const gov = world => world.government.countries.A;
const pool = (id, department, available, extra = {}) => ({ kind:"register_pool",
  pool:{ id, department, region:"北区", grade:"科级", training:"财务", experience_months:36, available, ...extra } });
const identify = (person, pool = "alpha") => ({ kind:"identify_person", pool, person, monthly_hours:160 });
const move = (type, id, extra = {}) => ({ kind:"move_person", move:{ type,id,person:"p3", ...extra } });
const group = (type,id,count,extra = {}) => ({ kind:"move_group", move:{ type,id,count,pool:"alpha",...extra } });
const promote = move("transfer","promotion",{ from:"t3", to:{ office:"o9",id:"chief",hours:160 }, pool:"beta" });

function initialization() {
  const operations = [];
  for (const id of ["a","b",...Array.from({length:10},(_,i)=>"o"+(i+1))]) {
    const office = id.startsWith("o");
    operations.push({ kind:"put_node",node:{ id, name:id, kind:office?"office":"institution",
      parent:office ? id === "o9" ? "b" : "a" : null, lawful:true, operational:true,evidence,
      ...(["o3","o9","o1"].includes(id) && {access:{mode:"human",actor_ids:[],mandate_ids:[],query_views:[]}}) } });
  }
  for (let n=1;n<=9;n++) {
    const person = n===9 ? null : n===8 ? "p4" : "p"+n;
    if (n<=7) operations.push({kind:"put_person",person:{id:person,name:"干部"+n,evidence}});
    operations.push({ kind:"assign", appointment:{ id:"t"+n, office:"o"+n, person, from:opening,
      kind:n===9?"vacant":n>6?"acting":"incumbent", evidence,
      ...(person && {hours:person==="p4"?80:160}), ...(n===7 || n===8 ? {until:"1936-03-01",powers:["approve"]} : {}) } });
  }
  for (const [node,role] of [["o1","propose"],["o2","approve"]]) operations.push({
    kind:"put_power",power:{ id:role,node,role,subject:"appointments",evidence },
  });
  operations.push({kind:"put_procedure",procedure:{id:"procedure",subject:"appointments",evidence,
    steps:[{id:"sign",role:"approve",body:"o2",threshold:1,quorum:1}]}},
    pool("alpha","a",10), pool("beta","b",1), ...Array.from({length:7},(_,i)=>identify("p"+(i+1))));
  return { ...change("initialize",operations), political:[{kind:"configure",
    jurisdictions:[{id:"A",name:"A",country:"A",parent:null}],
    actors:[{id:"party",name:"政团",kind:"party",jurisdiction:"A",mode:"rule"}],
    grants:[{id:"delegate",actor:"party",jurisdiction:"A",target:{kind:"office",id:"o3",appointment:"t3"},
      permissions:["propose"],from:opening,source:evidence.source}]}] };
}

const init = () => applyGovernmentChange(newWorld(),initialization());
const proposal = (effects,id="case",date=feb) => change("procedure",[
  {kind:"open_case",id,title:"按清单调动",office:"o1",person:"p1",procedure:"procedure",effects},
  {kind:"record_step",case_id:id,step:"sign",mode:"vote",votes:[{office:"o2",person:"p2",choice:"yes"}]},
],date);
const enact = (effects,id="case",date=feb) => ({...change("enact",effects,date),case_id:id});
function pass(world, effects, id, date) {
  const approved = applyGovernmentChange(world,proposal(effects,id,date));
  return applyGovernmentChange(approved,enact(effects,id,date));
}

test("分议题、日期和来源查人物关系，猜测和指控不授予或撤销法定权限",()=>{
  const world = init();
  const link = (id,relation,basis,issue,extra={}) => ({kind:"record_connection",link:{
    id,source_person:"p3",target:"p1",target_kind:"person",from:opening,relation,basis,issue,
    evidence:basis==="fact"?evidence:{status:"unknown",source:"未核实陈述"},...extra,
  }});
  const links = [link("nom","recommend","fact","appointments"),link("rumor","disagree","allegation","finance"),
    link("view","support","assessment","finance",{target_kind:"actor",target:"party"}),
    link("work","colleague","fact","finance",{until:feb})];
  const next = applyGovernmentChange(world,change("correction",links));
  const sameChange = initialization();
  sameChange.operations.push(...links);
  assert.deepEqual(gov(applyGovernmentChange(newWorld(),sameChange)).personnel.links,gov(next).personnel.links);
  const history = (p,date,issue) => personnelHistory(next,"A",p,date,issue).connections.map(c=>c.id);
  assert.deepEqual(history("p3",opening,"finance"),["rumor","view","work"]);
  assert.deepEqual(history("p1",feb,"finance"),["rumor"]);
  assert.deepEqual(history("p1",feb,"appointments"),["nom"]);
  const ended = applyGovernmentChange(next,change("correction",[{kind:"end_connection",link:"nom"}],feb));
  assert.equal(personnelHistory(ended,"A","p3",feb,"appointments").connections.length,0);
  assert.equal(gov(ended).personnel.links.nom.end_evidence.source,evidence.source);
  assert.deepEqual(gov(ended).powers,gov(world).powers);
  assert.deepEqual(effectiveGrants(ended,"party",feb),effectiveGrants(world,"party",feb));
  assert.throws(()=>applyGovernmentChange(world,change("correction",[
    link("false","recommend","fact","appointments",{evidence:{source:"传闻",status:"unknown"}})])),/证据等级/);
  assert.throws(()=>applyGovernmentChange(world,change("correction",[
    link("ghost","support","fact","x",{target:"ghost"})])),/关系对象/);
});

test("两条人物关系引用同一笔承诺，按议题核实已支付与剩余金额且不重复入账",async()=>{
  const {snapshot} = await simulateTurn(funded(),{...opts,commands:[statement(),reserve(),draw()]});
  const world = applyGovernmentChange(snapshot,initialization());
  const link = (id,target,issue="investment") => ({kind:"record_connection",link:{
    id,source_person:"p3",target,target_kind:"person",from:feb,issue,relation:"support",
    basis:"fact",evidence,commitment:"print-a",
  }});
  const next = applyGovernmentChange(world,change("correction",[link("one","p1"),link("two","p2")],feb));
  const history = personnelHistory(next,"A","p3",feb,"investment");
  assert.equal(history.connections.length,2);
  assert.deepEqual(history.commitments.map(c=>[c.id,c.reserved,c.paid,c.remaining]),[["print-a",100,60,40]]);
  assert.deepEqual(next.support,snapshot.support);
  assert.deepEqual(personnelHistory(next,"A","p3",feb,"tax").commitments,[]);
  assert.throws(()=>applyGovernmentChange(world,change("correction",[link("wrong","p2","tax")],feb)),/与本议题不符/);
});

test("十岗八项在任七个人，具名人物、未具名人员和兼职工时分别核对",()=>{
  const world = init();
  const r = staffingReport(gov(world),feb);
  assert.deepEqual([r.offices,r.incumbent,r.acting,r.vacant,r.unknown,r.holders,r.coverage],[10,6,2,1,1,7,0.9]);
  assert.deepEqual([r.available,r.pools[0].available,r.pools[0].named,r.untracked_holders],[11,3,7,0]);
  const two = r.people.find(p=>p.person==="p4");
  assert.deepEqual([two.assignments,two.assigned_hours,two.service_days],[2,160,31]);
  const march = staffingReport(gov(world),"1936-03-01");
  assert.deepEqual([march.unknown,march.vacant,march.acting],[3,1,0]);
  for (const hours of [81,undefined,-1]) {
    const data = initialization();
    data.operations.find(o=>o.appointment?.id==="t8").appointment.hours = hours;
    if (hours===undefined) delete data.operations.find(o=>o.appointment?.id==="t8").appointment.hours;
    assert.throws(()=>applyGovernmentChange(newWorld(),data),/工时/);
  }
  const invalid = initialization();
  invalid.operations.find(o=>o.appointment?.id==="t9").appointment.hours=1;
  assert.throws(()=>applyGovernmentChange(newWorld(),invalid),/工时/);
  assert.throws(()=>applyGovernmentChange(world,change("correction",[identify("p4")])),/具名登记/);
  assert.throws(()=>applyGovernmentChange(world,change("correction",[pool("empty","ghost",0)])),/部门/);
});

test("同日升迁、暂离、复职，旧授权失效，履职记录可复核",()=>{
  const world = init();
  const original = canonicalizeJson(world);
  assert.throws(()=>applyGovernmentChange(world,change("correction",[promote],feb)),/先经批准/);
  const awaiting = applyGovernmentChange(world,proposal([promote]));
  assert.throws(()=>applyGovernmentChange(awaiting,enact([move("leave","different")])),/相同变更事项/);
  const next = applyGovernmentChange(awaiting,enact([promote]));
  assert.equal(canonicalizeJson(world),original);
  const status = staffingReport(gov(next),feb);
  assert.equal(status.available,11);
  assert.equal(status.vacant,1);
  assert.equal(activeAppointment(gov(next),"o3",feb).kind,"vacant");
  assert.equal(activeAppointment(gov(next),"o9",feb).person,"p3");
  assert.equal(status.seats.find(s=>s.office==="o9").days,0);
  const swap = structuredClone(next);
  const profiles = gov(swap).personnel.profiles;
  [profiles.p1.pool,profiles.p3.pool] = [profiles.p3.pool,profiles.p1.pool];
  assert.throws(()=>applyGovernmentChange(swap,change("correction",[{kind:"edit_node",node:"a",name:"甲"}],feb)),/最近变动/);
  const p = status.people.find(p=>p.person==="p3");
  assert.deepEqual([p.pool,p.service_days,p.prior_months],["beta",31,36]);
  assert.equal(effectiveGrants(world,"party",feb).length,1);
  assert.deepEqual(effectiveGrants(next,"party",feb),[]);
  assert.equal(personnelHistory(next,"A","p1",feb,"appointments").proposed[0].applied,feb);
  assert.equal(personnelHistory(next,"A","p2",feb,"appointments").votes[0].choice,"yes");
  const suspended = pass(next,[move("leave","absent")],"temporary");
  assert.equal(staffingReport(gov(suspended),feb).available,10);
  assert.equal(activeAppointment(gov(suspended),"o9",feb).kind,"vacant");
  const resumed = pass(suspended,[move("reinstate","return")],"restoration");
  assert.equal(activeAppointment(gov(resumed),"o9",feb).kind,"vacant");
  const filled = pass(resumed,[move("appoint","again",{to:{office:"o9",id:"new-term",hours:160}})],"hiring");
  const history = personnelHistory(filled,"A","p3",feb);
  assert.deepEqual(history.events.slice(1).map(e=>[e.sequence,e.case_id]),[[1,"case"],[2,"temporary"],[3,"restoration"],[4,"hiring"]]);
  assert.equal(history.appointments.find(t=>t.id==="chief").until,feb);
  assert.equal(staffingReport(gov(filled),"1936-03-01").people.find(p=>p.person==="p3").service_days,60);
  const dismissed = pass(filled,[move("dismiss","dismiss",{from:"new-term"})],"dismissal");
  assert.equal(staffingReport(gov(dismissed),feb).available,11);
  const retired = pass(dismissed,[move("retire","exit")],"retirement");
  assert.equal(staffingReport(gov(retired),feb).available,10);
  assert.throws(()=>pass(retired,[move("reinstate","never")],"failed"),/退出/);
  assert.throws(()=>applyGovernmentChange(retired,change("correction",[{ kind:"assign", appointment:{
    id:"ghost",person:"p3",office:"o10",kind:"incumbent",from:feb,evidence } }],feb)),/不能在任/);
});

test("组阁和直选就任同样核对资格与工时，拒绝后保留旧任期",()=>{
  const retiree = pass(init(),[move("retire","bye",{person:"p4"})]);
  const appoint = (snapshot,person,kind,hours=80) => {
    // 从表决已通过或结果已认证的节点起算，独立验证两条就任路径。
    const world = structuredClone(snapshot);
    if (kind === "enact_matter") {
      world.politics.matters.new = { id:"new", jurisdiction:"A", kind:"formation", phase:"passed", signers:[],
        formation:{ country:"A", appointments:[{office:"o9",appointment:"cabinet",person,hours}], grants:[], revoke:[] } };
    } else {
      world.politics.elections.new = { id:"new", jurisdiction:"A", revision:1, phase:"certified", takes_office:feb,
        target:{kind:"office",id:"o9"}, results:[{person}], candidates:[{person}] };
    }
    return applyGovernmentChange(world,{...change("procedure",[],feb),
      political:[kind==="enact_matter"?{kind,matter:"new"}:{kind,election:"new"}]});
  };
  for (const kind of ["enact_matter","seat_election"]) {
    assert.throws(()=>appoint(retiree,"p4",kind),/不能在任/);
    assert.throws(()=>appoint(retiree,"p3",kind),/工时/);
  }
  assert.equal(activeAppointment(gov(retiree),"o9",feb).kind,"vacant");
  const free = pass(init(),[move("dismiss","dismiss",{person:"p4",from:"t8"})]);
  const hired = appoint(free,"p4","enact_matter");
  assert.equal(staffingReport(gov(hired),feb).people.find(p=>p.person==="p4").assigned_hours,160);
  assert.throws(()=>appoint(free,"p4","enact_matter",81),/工时/);
});

test("兼任者暂离结束两项职务，调任受阻不留下半份更改",()=>{
  const world = init();
  const absent = pass(world,[move("leave","both",{person:"p4"})]);
  assert.deepEqual(gov(absent).personnel.events.at(-1).ended,["t4","t8"]);
  assert.equal(staffingReport(gov(absent),feb).vacant,3);
  const before = canonicalizeJson(world);
  for (const invalid of [
    move("transfer","occupied",{from:"t3",to:{id:"new",office:"o1",hours:160}}),
    move("dismiss","wrong",{from:"t2"}),
    move("appoint","excess",{to:{office:"o9",id:"second",hours:1}}),
    move("reinstate","invalid"),
  ]) assert.throws(()=>pass(world,[invalid]));
  assert.equal(canonicalizeJson(world),before);
});

test("两人调入调出相抵，毕业和回流分开，重复及超额均整批拒绝",()=>{
  const world = init();
  const movement = group("transfer","move-two",2,{to:"beta"});
  const next = pass(world,[movement]);
  const report = state => staffingReport(gov(state),feb);
  assert.deepEqual(report(next).pools.map(p=>p.total_available),[8,3]);
  assert.equal(report(next).available,11);
  const changed = pass(next,[group("graduate","school",3),group("leave","away",4),
    group("reinstate","back",2),group("retire","done",1)],"follow");
  assert.deepEqual([report(changed).available,report(changed).on_leave],[11,2]);
  const balance = report(changed).pools[0].balance;
  assert.deepEqual(balance,{opening:10,incoming:0,outgoing:2,graduated:3,leave:4,reinstated:2,
    retired:1,deceased:0,exited_on_leave:0,available:8,on_leave:2});
  const corrupt = structuredClone(changed);
  gov(corrupt).personnel.pools.alpha.available++;
  assert.throws(()=>applyGovernmentChange(corrupt,change("correction",[identify("p3")],feb)),/具名登记/);
  assert.throws(()=>applyGovernmentChange(corrupt,change("correction",[{kind:"edit_node",node:"a",name:"甲"}],feb)),/历史流量/);
  const leaveThenExit = pass(world,[move("leave","rest"),move("retire","departure")]);
  assert.deepEqual([report(leaveThenExit).available,report(leaveThenExit).on_leave,
    report(leaveThenExit).pools[0].balance.exited_on_leave],[10,0,1]);
  assert.throws(()=>pass(world,[movement,movement]),/调出超过|重复/);
  assert.throws(()=>pass(next,[group("graduate","move-two",1)],"duplicate"),/重复/);
  assert.throws(()=>pass(next,[group("transfer","many",2,{to:"beta"})],"invalid"),/调出超过/);
  assert.throws(()=>pass(world,[group("reinstate","ghost",1)]),/超过暂离/);
  assert.throws(()=>pass(next,[group("graduate","negative",-1)],"negative"),/正整数/);
  assert.throws(()=>pass(world,[group("transfer","same",1,{to:"alpha"})]),/另一干部组/);
  assert.deepEqual(report(next).pools.map(p=>p.total_available),[8,3]);
});

test("同一现役来源内调任不改人数，退役回原人口组，死亡扣减实际人口和实编",async()=>{
  const base = newWorld();
  base.nodes.A = node("A","A");
  base.market_zones.A = zone("A");
  base.actors.admin = actor("admin","A");
  const cohort = base.actors.cohort = pop("cohort","A",{T0:20});
  cohort.alloc_military.T0=12;
  cohort.alloc_idle_domestic.T0=8;
  base.military_forces.unit = { id:"unit",country_id:"A",owner_org_id:"admin",name:"行政编制",
    branch:"land",pop_id:"cohort",skill_tier:"T0",headcount:12,equipment_stock:{},province_id:null };
  base.mandates.demob = mandate("demob","unit","demobilize","admin",{principal_id:"admin"});
  const imported = await importMilitaryFormation(base,{ force_id:"unit",equipment_map:{},actual:{
    format:"orbat-native-v1",role:"actual",documentId:"sample",
    root:{nodeId:"root",name:"行政人员",personnel:{value:12,status:"known",source:"试验名册",confidence:1},
      equipment:{coverage:"complete",items:[],evidence:{status:"known",source:"空表"}}},
  }});
  assert.equal(imported.status,"imported");
  const openingData = initialization();
  for (const op of openingData.operations) if (op.kind==="register_pool") op.pool.force_id="unit";
  const world = applyGovernmentChange(imported.snapshot,openingData);
  const transferred = pass(world,[promote,group("transfer","across",2,{to:"beta"})]);
  const counts = w => {
    const f = w.military_forces.unit, p=w.actors.cohort;
    return [f.headcount,formationTotals(f.formation.actual).personnel,p.alloc_military.T0,p.working_age_by_tier.T0,p.alloc_idle_domestic.T0];
  };
  assert.deepEqual(counts(transferred),[12,12,12,20,8]);
  const retired = pass(transferred,[move("retire","exit")],"retire");
  assert.deepEqual(counts(retired),[11,11,11,20,9]);
  const next = pass(retired,[group("death","died",1)],"loss");
  assert.deepEqual(counts(next),[10,10,10,19,9]);
  assert.equal(gov(next).personnel.events.at(-1).exit.pop,"cohort");
  const left = pass(next,[move("death","remove",{person:"p4"})],"named");
  assert.deepEqual(counts(left),[9,9,9,18,9]);
  assert.equal(gov(left).personnel.profiles.p4.status,"dead");
  const cannotPayTwice = {authority:{seats:{},host_operator_ids:["gm"]},
    commands:[{cmd_id:"demob",source_ruling_id:"test",source_type:"gm_override",op_type:"Demobilize",
      apply_phase:"pre_stage1",quantity_policy:"strict",payload:{qty:2},
      authority_claim:{seat_id:null,operator_id:"gm",principal_id:"admin",actor_id:"admin",
        mandate_id:"demob",target_id:"unit",effective_tick:1}}]};
  await assert.rejects(simulateTurn(left,cannotPayTwice));
  cannotPayTwice.commands[0].payload.qty=1;
  const turn = await simulateTurn(left,cannotPayTwice);
  assert.equal(turn.snapshot.military_forces.unit.headcount,8);
  assert.equal(turn.snapshot.actors.cohort.alloc_military.T0,8);
  await simulateTurn(turn.snapshot);
  assert.throws(()=>pass(world,[group("graduate","double",2)]),/实编/);
  const invalid = structuredClone(imported.snapshot);
  invalid.actors.cohort.alloc_military.T0--;
  assert.throws(()=>applyGovernmentChange(invalid,openingData),/实编/);
});

const settings = {seats:[], scopes:[],spectators_enabled:true};
function deliver(rt,host) {
  for (const kind of ["invitation","handover","government","briefing"]) {
    const refs = rt.deliveryDrafts(host,"main").filter(r=>r.kind===kind && r.state==="draft")
      .map(({draft_id,version,digest})=>({draft_id,version,digest}));
    if (refs.length) {
      rt.approveDeliveries(host,refs);
      rt.deliver(host,refs);
    }
  }
}

test("政府草稿和实际 MCP 核对履历，隔离在席视角，签发重试、重启和分叉不重复调动",async t=>{
  const dir = mkdtempSync(join(tmpdir(),"personnel-"));
  const file = join(dir,"world.sqlite");
  let rt = new CampaignRuntime(file);
  t.after(()=>{rt.close(); rmSync(dir,{recursive:true,force:true});});
  const host = rt.initialize(settings,newWorld(),opening);
  const branch = "main", at = {branch,country:"A",person:"p3"};
  const save = input => rt.saveGovernmentDraft(host,{branch},input);
  const apply = draft => {
    const preview = rt.previewGovernmentChange(host,draft);
    assert.deepEqual(preview.blockers,[]);
    return rt.commitGovernmentChange(host,draft,preview.digest);
  };
  const setup = initialization();
  setup.operations.push({kind:"record_connection",link:{id:"hidden",source_person:"p3",target_kind:"person",target:"p2",
    issue:"appointments",relation:"support",basis:"assessment",from:opening,
    evidence:{status:"unknown",source:"主持独知的未证实意见"}}});
  const root = apply(save(setup));
  const old = rt.bindSeat(host,branch,"government:A/o3","incumbent","human").active_session_token;
  const peer = rt.bindSeat(host,branch,"government:A/o1","colleague","human").active_session_token;
  deliver(rt,host);
  assert.throws(()=>rt.queryPersonnel(old,at),{code:"ERR_AUTHENTICATION"});
  assert.throws(()=>save(change("correction",[{kind:"move_group",move:{type:"leave",id:"bad",pool:"alpha",count:-1}}])),
    {code:"ERR_INVALID_INPUT"});
  const restricted = rt.queryGovernment(old,{branch,country:"A"});
  assert.ok(restricted.government.appointments.t3);
  assert.doesNotMatch(JSON.stringify(restricted),/主持独知|personnel|p2/);
  assert.equal(rt.queryPersonnel(host,at).history.connections.length,1);
  assert.equal(rt.queryPersonnel(host,{...at,issue:"finance"}).history.connections.length,0);
  const requests = [promote,group("transfer","move-two",2,{to:"beta"})];
  const blocked = rt.previewGovernmentChange(host,save(change("correction",requests,feb)));
  assert.match(blocked.blockers[0].message,/先经批准/);
  apply(save(proposal(requests)));
  const draft = save(enact(requests));
  const preview = rt.previewGovernmentChange(host,draft);
  assert.deepEqual(preview.blockers,[]);
  for (const path of ["pool/alpha","pool/beta","profile/p3","appointment/t3","appointment/chief","personnel/promotion"]) {
    assert.ok(preview.delta.some(d=>d.path===path),path);
  }
  assert.equal(rt.queryPersonnel(host,at).history.appointments.length,1);
  assert.throws(()=>rt.commitGovernmentChange(host,draft,"bad"),{code:"ERR_STALE_DRAFT"});
  const next = rt.commitGovernmentChange(host,draft,preview.digest);
  assert.throws(()=>rt.getBriefing(old),{code:"ERR_AUTHENTICATION"});
  assert.ok(rt.queryGovernment(peer,{branch,country:"A"}).node_hash!==next.node_hash);
  deliver(rt,host);
  assert.doesNotMatch(JSON.stringify(rt.queryGovernment(peer,{branch,country:"A"})),/主持独知|personnel|move-two/);
  rt.close();
  rt = new CampaignRuntime(file);
  assert.equal(rt.commitGovernmentChange(host,draft,preview.digest).node_hash,next.node_hash);
  rt.forkBranch(host,"before",root.node_hash);
  rt.forkBranch(host,"after",next.node_hash);
  assert.deepEqual(rt.queryPersonnel(host,{...at,branch:"before"}).pools.map(p=>p.total_available),[10,1]);
  assert.deepEqual(rt.queryPersonnel(host,{...at,branch:"after"}).pools.map(p=>p.total_available),[7,4]);
  assert.equal(rt.queryPersonnel(host,{...at,date:"1936-01-31"}).history.appointments.length,1);
  assert.throws(()=>rt.queryPersonnel(host,{...at,branch:"before",node_hash:next.node_hash}),{code:"ERR_SCOPE"});
  for(const name of [branch,"before","after"]) {
    assert.equal((await rt.replay(host,name)).at(-1).state_hash,rt.worldView(host,name).state_hash);
  }
  const {server,close} = createRuntimeServer(rt);
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const gm = new RuntimeMcpClient(runtimeMcpUrl("http://127.0.0.1:"+server.address().port),host,"staffing-test");
  try {
    await gm.connect();
    const visible = await gm.call("gm_query_personnel",{...at,issue:"appointments"});
    assert.deepEqual(visible,rt.queryPersonnel(host,{...at,issue:"appointments"}));
    assert.equal(visible.history.events.at(-1).started,"chief");
    assert.equal(visible.history.connections[0].id,"hidden");
  } finally { await gm.close(); await close(); }
});

test("旧编制不补人员、不推断空缺，未登记人员的工时保持未知",async t=>{
  const data = initialization();
  data.operations = data.operations.filter(op=>!["register_pool","identify_person"].includes(op.kind));
  for (const op of data.operations) if (op.appointment) delete op.appointment.hours;
  const world = applyGovernmentChange(newWorld(),data);
  assert.ok(!Object.hasOwn(gov(world),"personnel"));
  const rt = new CampaignRuntime(":memory:");
  t.after(()=>rt.close());
  const host = rt.initialize(settings,world,opening);
  const query = rt.queryPersonnel(host,{branch:"main",country:"A"});
  assert.equal(query.untracked_holders,7);
  assert.equal(query.unknown,1);
  assert.equal(query.seats[0].hours,null);
  assert.deepEqual(rt.worldView(host,"main").snapshot,world);
  assert.equal((await rt.replay(host,"main")).length,1);
});
