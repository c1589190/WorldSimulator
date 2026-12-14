import assert from "node:assert/strict";
import test from "node:test";
import { passageAvailable } from "@worldsim/core";
import { CampaignRuntime } from "../dist/index.js";
import { sealNode } from "../dist/independent-node.js";
import { advance, diplomacySession, evidence, offices, political, riverTreaty, sign } from "./diplomatic-fixture.mjs";

const list = "list_trade_agreements";
const hidden = /hidden-credit|hidden-ban|河口过桥贷款|逾期暂停|treaty_payment|operator-|首相私信/;
const propose = (a,request_id,terms=riverTreaty(),recipient=offices.b) =>
  a("seat_propose_trade_agreement",{request_id,recipient,terms});
const signature = (call,agreement_id)=>call("seat_sign_trade_agreement",{agreement_id});
const approve = (gm,agreement_id)=>gm("gm_approve_trade_agreement",{agreement_id});

test("HTTP MCP 核对双签、正式意向、秘密附款、权源变动与发布前后实绩",async t=>{
  const session = await diplomacySession(t);
  const {gm,watch,seats:{a,b,c},start,runtime,host} = session;
  assert.ok((await watch.list()).tools.some(tool=>tool.name===list));
  assert.ok(!(await watch.list()).tools.some(tool=>tool.name.startsWith("seat_sign")));
  await start();
  const offer = await a("seat_make_offer",{recipient:offices.b,request_id:"offer",proposal:"就贷款开展磋商"});
  await b("seat_respond",{offer_id:offer.offer_id,response:"accepted"});
  assert.deepEqual(await gm(list),[]);
  await assert.rejects(propose(c,"wrong"),{code:"ERR_SCOPE"});
  await assert.rejects(propose(a,"wrong-country",riverTreaty(),offices.c),{code:"ERR_SCOPE"});
  const draft = await propose(a,"pact");
  assert.deepEqual(await propose(a,"pact"),draft);
  await assert.rejects(propose(a,"pact",{...riverTreaty(),through_month:6}),{code:"ERR_WORKFLOW"});
  const id = draft.agreement_id;
  assert.deepEqual(await c(list),[]);
  assert.deepEqual(await watch(list),[]);
  assert.equal((await b(list))[0].terms.clauses.length,3);
  await assert.rejects(signature(c,id),{code:"ERR_SCOPE"});
  await signature(a,id);
  await assert.rejects(approve(gm,id),{code:"ERR_REVIEW_REQUIRED"});
  await signature(b,id);
  assert.deepEqual(runtime.exportNode(host,"main").handover.agreements,[]);
  const ratified = await approve(gm,id);
  assert.deepEqual(await approve(gm,id),ratified);
  const secret = await sign(session,{...riverTreaty(),visibility:"secret",clauses:undefined},"confidential");
  for (const party of [a,b,gm]) {
    const rows = await party(list);
    assert.equal(rows.length,2);
    assert.equal(rows.find(r=>r.agreement_id===id).signatures.length,2);
    assert.match(JSON.stringify(rows),/河口过桥贷款/);
  }
  for (const recipient of [watch,c]) {
    const rows = await recipient(list);
    assert.equal(rows.length,1);
    assert.equal(rows[0].terms.clauses[0].kind,"aid");
    assert.ok(!JSON.stringify(rows).includes(secret.agreement_id));
    assert.doesNotMatch(JSON.stringify(rows),hidden);
  }
  assert.equal((await gm("query_world_slice")).snapshot.actors["XA/treasury"].cash,300);
  const {node,trial} = await advance(session);
  const rows = await a(list);
  const paid = rows.find(r=>r.agreement_id===id).performance;
  assert.equal(paid[1].credit,50);
  assert.equal(paid[1].mandate,"XA/treaty_payment");
  assert.deepEqual(trial.preview.snapshot.trade_agreements,node.snapshot.trade_agreements);
  for (const recipient of [watch,c]) {
    const [publicRow] = await recipient(list);
    assert.equal(publicRow.performance.length,1);
    assert.equal(publicRow.performance[0].paid,10);
    assert.doesNotMatch(JSON.stringify(publicRow),hidden);
    for(const method of ["query_atlas","query_ledger"]) {
      const value = await recipient(method);
      assert.doesNotMatch(JSON.stringify(value),/hidden-credit|hidden-ban|河口过桥贷款|逾期暂停/);
    }
  }
  assert.equal((await gm("verify_replay")).at(-1).state_hash,node.state_hash);
});

test("只有贸易签约权的职务不得代国库承诺贷款，支付授权也不随意向产生",async t=>{
  const {gm,start,seats:{a}} = await diplomacySession(t,{options:{payment:false}});
  await start();
  await assert.rejects(propose(a,"credit"),{code:"ERR_SCOPE"});
  assert.deepEqual(await gm(list),[]);
});

test("程序换届，旧会话失效，履约失败触发制裁，重谈改期及独立重放不重复放款",async t=>{
  const full = await diplomacySession(t);
  const {gm,seats,start,runtime,host,bind} = full;
  const {round_id} = await start();
  await seats.a("seat_send_letter",{phase_id:round_id,request_id:"private",recipient:offices.b,text:"首相私信"});
  const {agreement_id} = await sign(full);
  const one = await advance(full);
  const date = "1901-02-03",person = "XB/person/next",office = "XB/office/other",appointment = "XB/term/next";
  await political(full,date,"cabinet","XB/person/other",[
    {kind:"put_person",person:{id:person,name:"沈丁",evidence}},
    {kind:"end_appointment",appointment:"XB/term/other"},
    {kind:"assign",appointment:{id:appointment,person,office,kind:"incumbent",from:date,evidence}},
    {kind:"revoke_mandate",mandate:"XB/treaty_payment"},
  ]);
  assert.throws(()=>runtime.tradeAgreements(seats.b.token,"main"),{code:"ERR_AUTHENTICATION"});
  seats.b = await bind("b","next");
  await start();
  assert.deepEqual(await seats.b("seat_list_letters"),[]);
  const [inherited] = await seats.b(list);
  assert.equal(inherited.signatures.find(s=>s.country==="XB").person,"XB/person/other");
  assert.equal(inherited.performance.length,2);
  const {node} = await advance(full);
  const pact = node.snapshot.trade_agreements[0];
  assert.equal(pact.performance[2].status,"breach");
  assert.equal(pact.performance[2].reason,"authority");
  assert.equal(pact.performance[2].due,110);
  assert.equal(pact.performance[2].paid,0);
  assert.ok(!passageAvailable(node.snapshot,"AX"));
  assert.ok(passageAvailable(one.node.snapshot,"AX"));
  assert.deepEqual((await seats.b(list))[0].sanctions,["hidden-ban"]);
  assert.deepEqual((await full.watch(list))[0].sanctions,[]);
  await political(full,"1901-03-03","powers",person,[{kind:"issue_mandate",office,mandate:{
    id:"XB/treaty_payment",action:"treaty_payment",principal_id:"XB/treasury",agent_id:"XB/treasury",target_ref:"XB/treasury",
    active:true,starts_at_tick:3,ends_before_tick:null,priority:10,fee_rate:0,params:{},
  }}]);
  await start();
  const next = {...riverTreaty(),replaces:agreement_id};
  next.clauses[1].repay_month = 4;
  const wrong = structuredClone(next);
  wrong.clauses[1].amount = 1;
  await assert.rejects(propose(seats.a,"wrong",wrong),{code:"ERR_INVALID_INPUT"});
  await assert.rejects(propose(seats.a,"deleted",{...next,clauses:[next.clauses[0]]}),{code:"ERR_INVALID_INPUT"});
  const rival = await propose(seats.a,"rival",next);
  await signature(seats.a,rival.agreement_id);
  await signature(seats.b,rival.agreement_id);
  const replacement = await sign(full,next,"revised");
  await assert.rejects(approve(gm,rival.agreement_id),{code:"ERR_SCOPE"});
  assert.equal((await seats.a(list)).length,1);
  const saved = runtime.exportNode(host,"main");
  assert.doesNotMatch(JSON.stringify(saved),/首相私信|operator-|participant|session_epoch|rival/);
  assert.equal(saved.handover.agreements.length,1);
  assert.equal(saved.handover.agreements[0].agreement_id,replacement.agreement_id);
  // 按主机间实际传递的 JSON 复制，确保两份副本不共享对象引用。
  const {checksum,...tampered} = JSON.parse(JSON.stringify(saved));
  tampered.handover.agreements[0].performance[1].paid += 1;
  const quarantine = new CampaignRuntime(":memory:");
  try {
    assert.throws(()=>quarantine.importNode(sealNode(tampered)),{code:"ERR_INVALID_INPUT"});
  } finally { quarantine.close(); }
  const remote = await diplomacySession(t,{saved});
  await remote.start();
  assert.equal((await remote.seats.b(list))[0].performance[2].status,"rescheduled");
  assert.deepEqual(await remote.seats.b("seat_list_letters"),[]);
  assert.doesNotMatch(JSON.stringify(await remote.watch(list)),hidden);
  for (const month of [3,4,5]) {
    if(month>3) { await full.start(); await remote.start(); }
    const left = await advance(full);
    const right = await advance(remote);
    assert.equal(left.node.state_hash,right.node.state_hash);
    const sfc = Math.max(...left.trial.preview.months.flatMap(m=>Object.entries(m.conservation)
      .filter(([metric])=>metric!=="tick").map(([,v])=>Math.abs(v))));
    assert.ok(sfc < 1e-5);
    t.diagnostic("第 " + month + " 月，两库同状态 " + left.node.state_hash + "，守恒最大绝对误差 " + sfc);
    const [row] = left.node.snapshot.trade_agreements;
    assert.equal(row.performance.filter(p=>p.kind==="loan").length,1);
    assert.equal(row.agreement_id,replacement.agreement_id);
    assert.ok(passageAvailable(left.node.snapshot,"AX"));
    assert.equal(row.performance[2].paid,month===3 ? 0 : 110);
    if(month>=4) assert.equal(row.performance[2].appointment,appointment);
    if(month===5) {
      assert.equal((await gm("verify_replay")).at(-1).state_hash,left.node.state_hash);
      assert.equal((await remote.gm("verify_replay")).at(-1).state_hash,right.node.state_hash);
    }
  }
});

test("换绑同一人物须重新确认，失效批签不能由主持代签",async t=>{
  const s = await diplomacySession(t);
  const {gm,seats,bind} = s;
  await s.start();
  const draft = await propose(seats.a,"epoch");
  assert.doesNotMatch(JSON.stringify(draft),/participant|epoch|operator-/);
  const {agreement_id} = draft;
  await signature(seats.a,agreement_id);
  await signature(seats.b,agreement_id);
  const old = seats.b;
  seats.b = await bind("b");
  await assert.rejects(approve(gm,agreement_id),{code:"ERR_REVIEW_REQUIRED"});
  const [held] = await gm(list);
  assert.equal(held.status,"awaiting_parties");
  assert.equal(held.approvals.length,1);
  assert.equal((await seats.a(list))[0].can_sign,false);
  assert.equal((await seats.b(list))[0].can_sign,true);
  assert.throws(()=>s.runtime.tradeAgreements(old.token,"main"),{code:"ERR_AUTHENTICATION"});
  assert.deepEqual(await s.watch(list),[]);
  await signature(seats.b,agreement_id);
  await approve(gm,agreement_id);
  assert.equal((await s.watch(list)).length,1);
});

test("过期后仅留未偿义务，不以过期列表泄露秘密欠款，仍可重谈",async t=>{
  const s = await diplomacySession(t);
  await s.start();
  const terms = {...riverTreaty(),through_month:2};
  terms.clauses[1].interest = 900;
  const {agreement_id} = await sign(s,terms);
  const first = await advance(s);
  for (const month of [2,3]) {
    await s.start();
    await advance(s);
  }
  await s.start();
  const [expired] = await s.seats.b(list);
  assert.equal(expired.status,"expired");
  assert.equal(expired.performance[2].status,"breach");
  assert.equal(expired.performance[2].reason,"funds");
  assert.equal(expired.performance[2].due,1000);
  assert.deepEqual(expired.sanctions,[]);
  assert.deepEqual(await s.watch(list),[]);
  assert.deepEqual(await s.seats.c(list),[]);
  const [past] = await s.watch(list,{node_hash:first.node.node_hash});
  assert.equal(past.performance.length,1);
  assert.doesNotMatch(JSON.stringify(past),hidden);
  const saved = s.runtime.exportNode(s.host,"main");
  const other = await diplomacySession(t,{saved});
  await other.start();
  assert.deepEqual(await other.seats.a(list),[expired]);
  assert.deepEqual(await other.watch(list),[]);
  const revision = {...terms,through_month:6,replaces:agreement_id};
  revision.clauses[1].repay_month = 6;
  await sign(other,revision,"postponed");
  const [changed] = await other.seats.a(list);
  assert.equal(changed.performance[2].status,"rescheduled");
  assert.equal(changed.performance[2].due,1000);
});

test("两国粮食供需不等，秘密币种条款促成实物交割，逾期制裁封停同线后续贸易",async t=>{
  const session = await diplomacySession(t,{options:{eastOutput:500}});
  const {gm,watch,seats,start} = session;
  await start();
  const terms = {...riverTreaty(),visibility:"secret",
    clearing:{buyer:"East/households",seller:"West/industry/grain",currency:"B",goods:["grain"]}};
  terms.clauses[1].interest = 900;
  const {agreement_id} = await sign(session,terms,"trade");
  const first = await advance(session);
  const shipments = first.trial.preview.logistics;
  assert.deepEqual(shipments.dispatches.map(row=>row.qty),[100]);
  const [bill] = shipments.settlements[0].payments;
  assert.equal(bill.agreement_id,agreement_id);
  assert.deepEqual([bill.invoice_currency,bill.invoice_amount,bill.recipient_currency,bill.received],["B",35,"A",70]);
  assert.ok(JSON.stringify(await gm("query_ledger")).includes(agreement_id));
  for (const party of [watch,seats.c]) {
    assert.deepEqual(await party(list),[]);
    for (const method of ["query_ledger","query_atlas"]) {
      assert.ok(!JSON.stringify(await party(method)).includes(agreement_id));
    }
  }
  assert.ok(!JSON.stringify(await watch("query_country_economy",{country_id:"XA"})).includes(agreement_id));
  await start();
  const second = await advance(session);
  assert.deepEqual(second.trial.preview.logistics.dispatches,[]);
  assert.deepEqual((await seats.b(list))[0].sanctions,["hidden-ban"]);
  assert.ok(!passageAvailable(second.node.snapshot,"AX"));
  const control = await diplomacySession(t,{options:{eastOutput:500}});
  await control.start();
  await sign(control,{...terms,clauses:terms.clauses.slice(0,2)},"trade");
  await advance(control);
  await control.start();
  const other = await advance(control);
  const quantity = other.trial.preview.logistics.dispatches.reduce((n,row)=>n+row.qty,0);
  assert.ok(quantity>0);
  t.diagnostic("次月有制裁 0，对照 " + quantity);
});
