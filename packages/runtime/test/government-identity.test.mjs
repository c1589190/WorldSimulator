import assert from "node:assert/strict";
import test from "node:test";
import { applyGovernmentChange, newWorld } from "@worldsim/core";
import { actor, commodity, fund, mandate, node, recipe, unit, zone } from "../../core/test/fixtures.mjs";
import { CampaignRuntime, createRuntimeServer, RuntimeMcpClient, runtimeMcpUrl } from "../dist/index.js";

const branch = "main", start = "1912-01-01";
const evidence = { source: "具名代表对照", status: "verified" };
const company = "firm", principal = "manager-seat", shareholder = "holder-seat";
const seatId = "government:A/finance";
const change = (operations, date = start, mode = "correction") => ({
  country: "A", date, operations, mode, evidence, reason: "核对法定代表和当前任期",
});
const person = id => ({ kind: "put_person", person: { id, name: "人物" + id, evidence } });
const office = (id, access, parent = null) => ({ kind: "put_node", node: {
  id, name: "职位" + id, kind: "office", parent, lawful: true, operational: true, evidence, access,
} });
const appoint = (office, person, extra = {}) => ({ kind: "assign", appointment: {
  id: office + "-term", office, person, kind: "incumbent", from: start, evidence, ...extra,
} });
const empty = { mode: "human", actor_ids: [], mandate_ids: [], query_views: [] };
const representation = (seat_id, appointment, kind) => ({ seat_id, appointment, kind,
  subject: company, from: start, source: "公司章程与股东会决议" });
const board = () => [
  person("ye"), person("wu"),
  office("management", { ...empty, actor_ids: [company], read_actor_ids: [], mandate_ids: ["pay"],
    query_views: ["accounts","mandates"], representation: representation(principal,"management-term","manager") }),
  appoint("management", "ye"),
  office("shares", { ...empty, read_actor_ids: [company], query_views: ["accounts","mandates"],
    representation: representation(shareholder,"shares-term","shareholder") }),
  appoint("shares", "wu"),
  office("finance", empty), appoint("finance", "ye"),
];
const strict = { kind: "require_person_seats" };
function opening() {
  const w = newWorld();
  w.market_zones.A = zone("A");
  w.nodes.A = node("A","A");
  w.actors.firm = actor(company,"A",{cash:100});
  w.actors.customer = actor("customer","A");
  w.mandates.pay = mandate("pay",company,"transfer_money",company,{principal_id:company});
  return w;
}
function settings(named) {
  const ids = [principal,shareholder,"unrepresented"];
  return { spectators_enabled:true, ...(named && {identity_policy:"person"}),
    seats:ids.map(seat_id => ({ seat_id, tier:2, actor_ids:[company], mandate_ids:["pay"] })),
    scopes:ids.map(seat_id => ({ seat_id, scope_id:"read/"+seat_id,owned_actor_ids:[company],
      allowed_query_views:["accounts","mandates"], intel_channels:[] })) };
}
function setup(t, world = opening(), named = true, imported) {
  const rt = new CampaignRuntime(":memory:");
  t.after(() => rt.close());
  const host = imported ? rt.importNode(imported) : rt.initialize({
    ...settings(named), months_per_turn:1, economy_rules_version:"dynamic-market-v2",
  }, world, start);
  const preview = change => rt.previewGovernmentChange(host, rt.saveGovernmentDraft(host,{branch},change));
  const enact = change => {
    const p = preview(change);
    assert.deepEqual(p.blockers, []);
    return rt.commitGovernmentChange(host,p.draft,p.digest);
  };
  const bind = (seat, operator = seat, mode = "human") => rt.bindSeat(host,branch,seat,operator,mode);
  function publish(...kinds) {
    for (const kind of kinds) {
      const drafts = rt.deliveryDrafts(host,branch).filter(d => d.state === "draft" && d.kind === kind)
        .map(({draft_id,version,digest}) => ({draft_id,version,digest}));
      if (drafts.length) { rt.approveDeliveries(host,drafts); rt.deliver(host,drafts); }
    }
  }
  const begin = seats => {
    const {round_id} = rt.prepareRound(host,branch,seats);
    rt.lockRoundBase(host,round_id);
    publish("invitation","handover","briefing");
    return rt.openIntake(host,round_id,new Date(Date.now()+60000).toISOString());
  };
  return {rt,host,bind,preview,enact,publish,begin};
}

test("具名规则禁止直接绑定只有经济账户的旧席，旧规则仍可打开原档", t=>{
  const named = setup(t);
  assert.throws(() => named.bind(principal),{code:"ERR_SCOPE"});
  const legacy = setup(t,opening(),false);
  assert.ok(legacy.bind(principal).active_session_token);
});

test("同操作者在首次邀请确认前重绑，旧会话失效且新邀请可审发", t=>{
  const world = applyGovernmentChange(opening(), change([person("ye"),office("finance",empty),appoint("finance","ye")],start,"initialize"));
  const {rt,host,bind,begin}=setup(t,world);
  const before=bind(seatId), after=bind(seatId);
  assert.equal(before.participant_id,after.participant_id);
  assert.throws(()=>rt.seatContext(before.active_session_token),{code:"ERR_AUTHENTICATION"});
  const invitations=rt.deliveryDrafts(host,branch).filter(d=>d.kind==="invitation" && d.state==="draft");
  assert.equal(invitations.length,1);
  begin([seatId]);
  assert.equal(rt.getBriefing(after.active_session_token).political_identity.person,"ye");
});

test("经理可代行企业委托，股东只能查阅实发账本，兼任职位各自独立", t=>{
  const {rt,host,bind,begin}=setup(t,applyGovernmentChange(opening(),change(board(),start,"initialize")));
  const a=bind(principal,"staff"), b=bind(shareholder,"holder"), c=bind(seatId,"staff");
  assert.equal(rt.seatContext(a.active_session_token).memory_owner_id,rt.seatContext(c.active_session_token).memory_owner_id);
  assert.notEqual(a.participant_id,c.participant_id);
  const round=begin([principal,shareholder]);
  const manager=rt.getBriefing(a.active_session_token), owner=rt.getBriefing(b.active_session_token);
  assert.equal(manager.government.representation.kind,"manager");
  assert.equal(manager.government.representation.subject,company);
  assert.equal(owner.government.representation.kind,"shareholder");
  assert.equal(owner.government.government.nodes.shares.access,undefined);
  assert.deepEqual(manager.views.accounts,[]);
  assert.deepEqual(manager.views.mandates.map(m=>m.id),["pay"]);
  assert.deepEqual(owner.views.accounts.map(m=>m.id),[company]);
  assert.deepEqual(owner.views.mandates,[]);
  const item={ item_id:"pay",raw_order:"支付货款",structured:{op_type:"TransferMoney",target_id:company,mandate_id:"pay",
    payload:{recipient:"customer",qty:3}} };
  const preflight=rt.preflightDecision(a.active_session_token,round.base_node_hash,item.structured);
  assert.equal(preflight.status,"ready_for_review");
  assert.ok(preflight.warnings.some(w=>w.includes("未获发")));
  assert.equal(rt.preflightDecision(b.active_session_token,round.base_node_hash,item.structured).status,"unpermitted_action");
  const decision={...round,seat_id:shareholder,submission_id:"test",submission_status:"submitted",items:[item]};
  for(const political_identity of [manager.political_identity,owner.political_identity])
    assert.throws(()=>rt.submit(b.active_session_token,{...decision,political_identity}),{code:"ERR_SCOPE"});
  rt.submit(a.active_session_token,{...decision,seat_id:principal,political_identity:manager.political_identity});
  assert.equal(rt.worldView(host,branch).snapshot.actors.firm.cash,100);
});

test("兼任者限期代理、转隶、撤职后仅余获准职位，企业账户保持独立",t=>{
  const ops=board();
  ops.find(o=>o.appointment?.office==="management").appointment = {
    ...appoint("management","ye").appointment,kind:"acting",powers:["propose"],until:"1912-02-01",
  };
  const {rt,host,bind,enact,begin}=setup(t,applyGovernmentChange(opening(),change(ops,start,"initialize")));
  const old=bind(principal), ongoing=bind(seatId);
  begin([principal]);
  assert.deepEqual(rt.getBriefing(old.active_session_token).views.mandates,[]);
  const moved=enact(change([{ kind:"put_node",node:{ id:"group",name:"总公司",kind:"institution",parent:null,
    operational:true,lawful:true,evidence } },{kind:"edit_node",node:"management",parent:"group"}],"1912-01-02"));
  assert.equal(moved.snapshot.government.countries.A.nodes.management.parent,"group");
  assert.equal(rt.seatContext(old.active_session_token).seat_id,principal);
  enact(change([{kind:"end_appointment",appointment:"management-term"}],"1912-01-03"));
  assert.throws(()=>rt.seatContext(old.active_session_token),{code:"ERR_AUTHENTICATION"});
  assert.throws(()=>bind(principal),{code:"ERR_SCOPE"});
  assert.equal(rt.seatContext(ongoing.active_session_token).seat_id,seatId);
  assert.equal(rt.worldView(host,branch).snapshot.actors.firm.cash,100);
});

test("代表关系核实任期、时点、主体、授权来源和原席号，坏批次不污染世界", t=>{
  const {rt,host,preview,enact} = setup(t);
  const before = rt.worldView(host,branch);
  for (const alter of [
    (a,r)=>{r.appointment="shares-term";},
    (a,r)=>{r.from="1911-12-31";},
    (a,r)=>{r.until=start;},
    (a,r)=>{r.subject="customer";},
    (a,r)=>{r.seat_id=shareholder;},
    (a,r)=>{r.seat_id="government:A/finance";},
    (a,r)=>{r.seat_id="actor:firm";},
    a=>{a.read_actor_ids=["missing"];},
  ]) {
    const ops=board();
    const access=ops.find(o=>o.node?.id === "management").node.access;
    alter(access,access.representation);
    const result=preview(change([...ops,strict],start,"initialize"));
    assert.ok(result.blockers.length);
    assert.equal(result.digest,undefined);
    assert.equal(rt.worldView(host,branch).node_hash,before.node_hash);
  }
  const after=enact(change([...board(),strict],start,"initialize"));
  assert.equal(after.snapshot.government.identity_policy,"person");
  assert.deepEqual(Object.keys(after.snapshot.government.countries.A.people).sort(),["wu","ye"]);
});

test("同人分职处理，切换真人、模型和代管只改变操作会话与私记归属",t=>{
  const {rt,host,bind,begin}=setup(t,applyGovernmentChange(opening(),change(board(),start,"initialize")));
  const openingNode=rt.worldView(host,branch);
  const other=bind(seatId,"staff"), human=bind(principal,"staff");
  const oldContext=rt.seatContext(human.active_session_token);
  const automated=bind(principal,"staff","ai_agent");
  assert.throws(()=>rt.seatContext(human.active_session_token),{code:"ERR_AUTHENTICATION"});
  assert.notEqual(rt.seatContext(automated.active_session_token).memory_owner_id,oldContext.memory_owner_id);
  const automatedContext=rt.seatContext(automated.active_session_token);
  const otherModel=bind(principal,"staff","ai_agent");
  assert.equal(otherModel.participant_id,automated.participant_id);
  assert.equal(rt.seatContext(otherModel.active_session_token).memory_owner_id,automatedContext.memory_owner_id);
  assert.throws(()=>rt.seatContext(automated.active_session_token),{code:"ERR_AUTHENTICATION"});
  const substitute=bind(principal,"alternate","caretaker");
  assert.throws(()=>rt.seatContext(otherModel.active_session_token),{code:"ERR_AUTHENTICATION"});
  assert.equal(rt.seatContext(other.active_session_token).memory_owner_id,oldContext.memory_owner_id);
  begin([principal,seatId]);
  const issued=rt.getBriefing(substitute.active_session_token);
  assert.deepEqual(issued.political_identity,{person:"ye",office:"management",appointment:"management-term"});
  assert.deepEqual(issued.views.mandates.map(row=>row.id),["pay"]);
  assert.equal(rt.worldView(host,branch).node_hash,openingNode.node_hash);
});

test("委托到期后同号旧席不能恢复，新任持有人须登记自己的代表资格",t=>{
  const ops=board();
  const access=ops.find(o=>o.node?.id==="management").node.access;
  access.representation.until="1912-01-05";
  const {rt,host,bind,enact}=setup(t,applyGovernmentChange(opening(),change(ops,start,"initialize")));
  const first=bind(principal);
  assert.equal(rt.seatContext(first.active_session_token).seat_id,principal);
  enact(change([person("qiu")],"1912-01-05"));
  assert.throws(()=>rt.seatContext(first.active_session_token),{code:"ERR_AUTHENTICATION"});
  assert.throws(()=>bind(principal),{code:"ERR_SCOPE"});
  enact(change([{kind:"end_appointment",appointment:"management-term"},
    appoint("management","qiu",{id:"next",from:"1912-01-06"})],"1912-01-06"));
  assert.throws(()=>bind(principal),{code:"ERR_SCOPE"});
  enact(change([{kind:"edit_node",node:"management",access:{...access,
    representation:{...representation(principal,"next","manager"),from:"1912-01-07"}}}],"1912-01-07"));
  const second=bind(principal);
  assert.notEqual(second.participant_id,first.participant_id);
  assert.deepEqual(rt.seatMessages(second.active_session_token),[]);
  assert.equal(rt.worldView(host,branch).snapshot.actors.firm.cash,100);
});

test("受托政治代表只收到明列委托，组织的其他权限不外借，卸任使待受理记录失效", t=>{
  const {rt,host,bind,enact}=setup(t);
  const target={kind:"office",id:"chair",appointment:"chair-term"};
  const represented={ ...empty, representation:{ kind:"political",subject:"party",seat_id:"actor:party",
    appointment:"chair-term",source:"组织决议",from:start,political_grant_ids:["request"] }};
  enact({...change([person("yu"),office("chair",represented),appoint("chair","yu")],start,"initialize"),
    political:[{kind:"configure",jurisdictions:[{id:"A",name:"甲",country:"A",parent:null}],
      actors:["party","other"].map(id=>({ id, name:id, kind:"party",mode:"human",jurisdiction:"A" })),
      chambers:[{id:"house",name:"议会",jurisdiction:"A",capacity:1}],
      grants:["request","unassigned"].map(id=>({id,actor:"party",jurisdiction:"A",target,permissions:["propose"],
        from:start,source:"议会规则"}))}]});
  assert.throws(()=>bind("actor:other"),{code:"ERR_SCOPE"});
  const session=bind("actor:party");
  enact({...change([],start,"procedure"),political:[{kind:"open_matter",matter:{id:"bill",jurisdiction:"A",
    title:"会期",text:"延长会期",kind:"bill",signers:[],deadline:"1912-01-30",
    steps:[{chamber:"house",quorum:1,basis:"capacity",numerator:1,denominator:2,strict:true}]}}]});
  const [draft]=rt.stagePoliticalAgenda(host,branch,"bill",["party"]);
  assert.deepEqual(draft.payload.political.grants.map(g=>g.id),["request"]);
  assert.deepEqual(draft.payload.political.identity,{office:"chair",appointment:"chair-term",person:"yu"});
  rt.approveDeliveries(host,[draft]);
  const [message]=rt.deliver(host,[draft]);
  const request={message_id:message.message_id,request_id:"advance",grant:"request",input:{kind:"propose",text:"延长一天"}};
  assert.throws(()=>rt.submitPolitical(session.active_session_token,{...request,grant:"unassigned"}),{code:"ERR_SCOPE"});
  const accepted=rt.submitPolitical(session.active_session_token,request);
  assert.equal(accepted.actor,"party");
  enact(change([{kind:"end_appointment",appointment:"chair-term"}],"1912-01-02"));
  assert.throws(()=>rt.seatContext(session.active_session_token),{code:"ERR_AUTHENTICATION"});
  assert.throws(()=>bind("actor:party"),{code:"ERR_SCOPE"});
  assert.equal(rt.politicalRequests(host,branch,"bill").find(row=>row.record.id===accepted.id).state,"stale");
});

test("MCP 主持迁移旧局并审签，原席号、缺位名单、两类账户范围与权限可分别复核",async t=>{
  const {rt,host,bind}=setup(t,opening(),false);
  const old=bind(principal,"unregistered");
  const before=rt.worldView(host,branch);
  const {server,close}=createRuntimeServer(rt);
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const gm=new RuntimeMcpClient(runtimeMcpUrl("http://127.0.0.1:"+server.address().port),host,"identity-migration");
  await gm.connect();
  try {
    const check=()=>gm.call("gm_query_seat_identities",{branch});
    const legacy=await check();
    assert.equal(legacy.policy,"legacy");
    assert.deepEqual(legacy.unrepresented,[shareholder,principal,"unrepresented"]);
    const {draft_id,version}=await gm.call("gm_save_government_draft",{
      branch,country:"A",change:change([...board(),strict],start,"initialize")});
    const approval=await gm.call("gm_preview_government_change",{draft_id,version});
    assert.deepEqual(approval.blockers,[]);
    assert.ok(approval.delta.some(d=>d.path==="identity/policy" && d.after==="person"));
    assert.deepEqual(approval.recipients,[principal]);
    await gm.call("gm_commit_government_change",{draft_id,version,digest:approval.digest});
    assert.throws(()=>rt.seatContext(old.active_session_token),{code:"ERR_AUTHENTICATION"});
    assert.equal((await check()).seats.find(s=>s.seat_id===principal).operator,null);
    await assert.rejects(gm.call("bind_seat",{branch,seat_id:"unrepresented",operator_id:"agent",operator_type:"human"}));
    const now=await gm.call("bind_seat",{branch,seat_id:principal,operator_id:"agent",operator_type:"ai_agent"});
    const roster=await check();
    assert.equal(roster.policy,"person");
    assert.deepEqual(roster.unrepresented,["unrepresented"]);
    const holder=roster.seats.find(s=>s.seat_id===shareholder);
    assert.deepEqual(holder.read_actor_ids,[company]);
    assert.deepEqual(holder.mandate_ids,[]);
    const manager=roster.seats.find(s=>s.seat_id===principal);
    assert.equal(manager.name,"人物ye");
    assert.deepEqual(manager.read_actor_ids,[]);
    assert.deepEqual(manager.operator,{id:"agent",type:"ai_agent"});
    assert.deepEqual(manager.mandates,[{id:"pay",principal_id:company,agent_id:company,action:"transfer_money",target_ref:company}]);
    assert.equal(manager.representation.kind,"manager");
    assert.throws(()=>rt.querySeatIdentities(now.active_session_token,branch),{code:"ERR_AUTHENTICATION"});
    assert.throws(()=>rt.querySeatIdentities(rt.grantSpectator(host),branch),{code:"ERR_AUTHENTICATION"});
    const replay=await rt.replay(host,branch);
    assert.equal(replay.at(-1).node_hash,roster.node_hash);
    assert.equal(rt.exportNode(host,branch,before.node_hash).snapshot.government,undefined);
    rt.forkBranch(host,"historical",before.node_hash);
    assert.equal(rt.querySeatIdentities(host,"historical").policy,"legacy");
    assert.ok(rt.bindSeat(host,"historical",principal,"operator","human").active_session_token);
    assert.equal((await check()).policy,"person");
  } finally {
    await gm.close();
    await close();
  }
});

test("任期在结算日结束，上一期合法原单照常结算，独立空库续推时企业不依赖经理在线",async t=>{
  const world=opening();
  world.commodities.cloth=commodity("cloth");
  world.market_zones.A.prices.cloth=1;
  world.recipes.weaving=recipe("weaving","织机",{cloth:1});
  world.funds.loom=fund("loom","织机","A",company,30,{compatible_recipes:["weaving"]});
  world.units.mill=unit("mill","A",company,"weaving","loom");
  const ops=board();
  ops.find(o=>o.appointment?.office==="management").appointment.until="1912-02-01";
  const original=setup(t,applyGovernmentChange(world,change([...ops,strict],start,"initialize")),false);
  const old=original.bind(principal,"staff");
  const saved=original.rt.exportNode(original.host,branch);
  const {rt,host,bind,begin}=setup(t,undefined,false,saved);
  assert.equal(rt.querySeatIdentities(host,branch).policy,"person");
  assert.throws(()=>rt.seatContext(old.active_session_token),{code:"ERR_AUTHENTICATION"});
  const manager=bind(principal,"staff");
  const round=begin([principal]);
  const payment={op_type:"TransferMoney",target_id:company,mandate_id:"pay",payload:{recipient:"customer",qty:3}};
  rt.submit(manager.active_session_token,{...round,seat_id:principal,submission_id:"first",submission_status:"submitted",
    political_identity:rt.getBriefing(manager.active_session_token).political_identity,
    items:[{item_id:"cash",raw_order:"依经理委托支付货款",structured:payment}]});
  const command={cmd_id:"payment",source_ruling_id:"rule",source_type:"seat_item",op_type:payment.op_type,apply_phase:"pre_stage1",
    quantity_policy:"strict",payload:payment.payload,authority_claim:{seat_id:principal,operator_id:"staff",actor_id:company,
      principal_id:company,target_id:company,mandate_id:"pay",effective_tick:round.turn}};
  const ruling={ruling_id:"rule",source_type:"seat_item",source_ref:"cash",source_seat_id:principal,outcome:"approved",
    authority_basis:"当前任期及付款委托",evidence:"原始付款单",command_ids:["payment"]};
  const bundle={...round,bundle_id:"first",frozen_submission_hashes:rt.freeze(host,branch).map(s=>s.content_hash),
    loaded_skills:[],rules_version:"dynamic-market-v2",gm_mode:"human",commands:[command],rulings:[ruling]};
  const attempt=structuredClone(bundle);
  attempt.commands[0].authority_claim.operator_id="stranger";
  assert.notEqual((await rt.previewTurn(host,attempt)).kind,"valid");
  const first=await rt.previewTurn(host,bundle);
  assert.equal(first.kind,"valid",first.message);
  const feb=rt.commitTurn(host,branch,first.bundle_digest);
  assert.equal(feb.sim_date,"1912-02-01");
  assert.equal(feb.snapshot.actors.firm.cash,97);
  assert.equal(feb.snapshot.actors.customer.cash,3);
  assert.ok(feb.snapshot.units.mill.last_outputs.cloth>0);
  assert.throws(()=>rt.seatContext(manager.active_session_token),{code:"ERR_AUTHENTICATION"});
  assert.throws(()=>bind(principal),{code:"ERR_SCOPE"});
  assert.equal((await rt.replay(host,branch)).at(-1).state_hash,feb.state_hash);
  const resumed=setup(t,undefined,false,rt.exportNode(host,branch));
  assert.throws(()=>resumed.bind(principal),{code:"ERR_SCOPE"});
  const reader=resumed.bind(shareholder,"reader");
  const next=resumed.begin([shareholder]);
  resumed.rt.submit(reader.active_session_token,{...next,seat_id:shareholder,submission_id:"next",submission_status:"abstained",
    political_identity:resumed.rt.getBriefing(reader.active_session_token).political_identity,items:[]});
  const simulated=await resumed.rt.previewTurn(resumed.host,{...bundle,...next,bundle_id:"second",
    frozen_submission_hashes:resumed.rt.freeze(resumed.host,branch).map(s=>s.content_hash),commands:[],rulings:[]});
  assert.equal(simulated.kind,"valid",simulated.message);
  const march=resumed.rt.commitTurn(resumed.host,branch,simulated.bundle_digest);
  assert.equal(march.sim_date,"1912-03-01");
  assert.ok(march.snapshot.units.mill.last_outputs.cloth>0);
  assert.equal(march.snapshot.actors.firm.cash,97);
  assert.equal((await resumed.rt.replay(resumed.host,branch)).at(-1).state_hash,march.state_hash);
});
