import assert from "node:assert/strict";
import test from "node:test";
import { deadline, diplomacySession, offices } from "../../runtime/test/diplomatic-fixture.mjs";
import { adjudicateFrozenRound } from "../dist/gm-translator.js";
import { AgentToolkit } from "../dist/tools.js";

test("两轮工具实发照会和回信，原单仅引用本席已发事实，禁止伪造、重寄或附执行命令", async t => {
  const {gm,start,seats:{a,b,c},submit} = await diplomacySession(t,{options:{payment:false}});
  async function send(call, key, phase, mode, input) {
    const toolkit = new AgentToolkit({branch:"main",seatId:offices[key],roundId:phase,mode,mailEnabled:true,dryRun:false,callMcp:call});
    await toolkit.refreshCapabilities(call);
    const sendTool = toolkit.definitions().find(t => t.function.name === "world_send_letter");
    assert.ok(sendTool.function.description.includes(input.recipient));
    const result = await toolkit.execute("world_send_letter",JSON.stringify(input));
    assert.ok(result.ok,result.output);
    return JSON.parse(result.output).result;
  }
  const {activity_round_id} = await gm("gm_open_activity_round",{deadline});
  const ask = await send(a,"a",activity_round_id,"activity",{recipient:offices.b,request_id:"ask",text:"能否协商贷款？"});
  assert.equal((await b("seat_list_letters",{pending:true}))[0].message_id,ask.message_id);
  await gm("gm_close_activity_round",{activity_round_id});
  const {round_id} = await start();
  const answer = {recipient:offices.a,request_id:"reply",text:"愿意商议，尚未签约",reply_to:ask.message_id};
  const reply = await send(b,"b",round_id,"decision",answer);
  assert.equal((await send(b,"b",round_id,"decision",answer)).message_id,reply.message_id);
  assert.equal((await a("seat_list_letters")).length,1);
  assert.equal((await b("seat_list_letters"))[0].handling,"replied");
  assert.deepEqual(await c("seat_list_letters"),[]);
  const cited = {item_id:"reply",raw_order:"已回复对方商谈意向，未签约",sent_letter_id:reply.message_id};
  await assert.rejects(submit("c",[cited]),{code:"ERR_SCOPE"});
  await assert.rejects(submit("b",[{...cited,structured:{op_type:"TransferMoney",target_id:"XB/treasury",payload:{recipient:"XA/treasury",qty:1}}}]),{code:"ERR_INVALID_INPUT"});
  const first = await submit("b",[cited]);
  assert.deepEqual(await submit("b",[cited]),first);
  await submit("a",[{item_id:"ask",raw_order:"已发照会",sent_letter_id:ask.message_id}]);
  await submit("c");
  await gm("freeze_round");
  const input = await gm("get_frozen_submissions");
  const world = (await gm("query_world_slice")).snapshot;
  for(const mode of ["deterministic","hybrid","llm"]) {
    const {bundle,unmapped} = await adjudicateFrozenRound({world,input,seatOperators:{},mode,bundleId:"letters",politicalAdjudication:mode!=="deterministic"});
    assert.deepEqual(unmapped,[]);
    assert.deepEqual(bundle.commands,[]);
    assert.equal(bundle.rulings.length,2);
    assert.ok(bundle.rulings.every(r=>r.authority_basis.includes("已发") && [reply.message_id,ask.message_id].includes(r.evidence)));
    if(mode==="deterministic") {
      const tampered = structuredClone(bundle);
      tampered.rulings[0].command_ids = ["invented"];
      const bad = await gm("simulate_turn",{bundle:tampered});
      assert.equal(bad.code,"ERR_WORKFLOW");
      assert.match(bad.message,/已发照会/);
      assert.equal((await gm("simulate_turn",{bundle})).kind,"valid");
    }
  }
  assert.deepEqual(await gm("list_trade_agreements"),[]);
  assert.equal((await a("seat_list_letters")).length,1);
});

test("显式待寄且无投递凭据的回函留为待办，拒绝空批准，下一轮本人核对后才寄发",async t=>{
  const {gm,publish,start,seats:{a,b},submit} = await diplomacySession(t,{options:{payment:false}});
  await start();
  await submit("a",[{item_id:"send",pending_letter:true,raw_order:"向对方正式回复，建议推迟还款。"}]);
  await submit("b",[{item_id:"send",pending_letter:true,raw_order:"请就贷款向山地政府发函。"}]);
  await submit("c");
  await gm("freeze_round");
  const input = await gm("get_frozen_submissions");
  const world = (await gm("query_world_slice")).snapshot;
  const results = await Promise.all(["deterministic","hybrid","llm"].map(mode=>
    adjudicateFrozenRound({world,input,seatOperators:{},mode,bundleId:"drafts",politicalAdjudication:mode!=="deterministic"})));
  for (const {bundle} of results) {
    assert.equal(bundle.rulings.length,2);
    assert.ok(bundle.rulings.every(r=>r.outcome==="deferred" && r.authority_basis.includes("投递凭据")));
  }
  const {bundle} = results[1];
  const tampered = structuredClone(bundle);
  tampered.rulings[0].outcome = "approved";
  const denied = await gm("simulate_turn",{bundle:tampered});
  assert.match(denied.message,/尚无本人投递凭据/);
  const trial = await gm("simulate_turn",{bundle});
  assert.equal(trial.kind,"valid");
  await gm("commit_turn",{bundle_digest:trial.bundle_digest});
  await publish();
  assert.deepEqual(await a("seat_list_letters"),[]);
  assert.deepEqual(await b("seat_list_letters"),[]);
  const [carry] = await a("seat_carry_items");
  assert.equal(carry.pending_letter,true);
  const {round_id} = await start();
  const sent = await a("seat_send_letter",{request_id:"send",phase_id:round_id,recipient:offices.b,text:"请商谈改期。"});
  await submit("a",[{item_id:"sent",raw_order:"已寄发",sent_letter_id:sent.message_id,
    carried_from:{receipt_node:carry.receipt_node,item_id:carry.intent.item_id}}]);
  assert.equal((await b("seat_list_letters")).length,1);
});

test("待寄状态只取显式字段，原文不触发投递",async ()=>{
  const {pendingLetter} = await import("@worldsim/runtime/decision-intent");
  for (const raw_order of ["等待河口政府正式回复","收到对方回函","请勿致电政府","暂不主动回复","未获书面答复","Do not reply to this letter"]) {
    assert.equal(pendingLetter({item_id:"x",raw_order}),false,raw_order);
  }
  for (const raw_order of ["请向河口首相回函","收到来信，向对方正式答复","致电对方确认意向","Send a letter to the premier"]) {
    assert.equal(pendingLetter({item_id:"x",raw_order}),false,raw_order);
    assert.equal(pendingLetter({item_id:"x",raw_order,pending_letter:true}),true,raw_order);
  }
});
