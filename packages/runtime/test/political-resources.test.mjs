import assert from "node:assert/strict";
import test from "node:test";
import { supportBriefing } from "../dist/support-briefing.js";
import { certify, firm, households, position, resourceSession, resourceTurn, resources, second } from "./political-resource-fixture.mjs";

test("真实 MCP 审核政治资源资料，错误批次不发布，估计和席外信息不进入行动权", async t => {
  const {gm,seats,preview,rt,host,observer} = await resourceSession(f=>t.after(f));
  const at = await gm.call("query_politics");
  assert.deepEqual(at.support_accounts.map(a=>a.type),["state","pop","enterprises"]);
  assert.equal(at.support_accounts.find(a=>a.subject===firm).spendable,140);
  assert.equal(at.support.positions[0].origin,"opening");
  assert.equal(at.support.commitments,undefined);
  const resource = resources.resources[0];
  for (const bad of [resource,{...resource,id:"wrong",subjects:["missing"]},{...resource,id:"repeat",subjects:[firm,firm]}]) {
    const check = await preview({political:[{kind:"configure",support:{resources:[{...resource,id:"valid"},bad]}}]});
    assert.match(check.blockers[0].path,/support\/resources/);
    assert.equal(check.digest,undefined);
  }
  await assert.rejects(preview({political:[{kind:"configure",support:{estimates:[{...resources.estimates[0],contribute:true}]}}]}));
  assert.deepEqual(await gm.call("query_politics"),at);
  assert.equal(rt.queryPolitics(observer,{branch:"main"}).support_accounts,undefined);
  assert.equal((await seats.delegate.call("query_politics")).support,undefined);
  await assert.rejects(seats.delegate.call("gm_list_government_drafts"));
  await resourceTurn({gm,seats}, async (client,briefing,submission)=>{
    const {support,seat_id} = briefing;
    assert.deepEqual(support.positions.map(p=>[p.origin,p.contribute]),[["opening",undefined]]);
    assert.equal(support.resources,undefined);
    if (seat_id!=="delegate") return;
    const send = structured=>client.call("seat_submit_decision",{decision:{...submission,submission_status:"submitted",
      items:[{item_id:"spoof",raw_order:"登记决定",structured}]}});
    await assert.rejects(send(position("manager","spoof")),{code:"ERR_SCOPE"});
    await assert.rejects(send(position("delegate","spoof",{responds_to:"guess"})),{code:"ERR_SCOPE"});
  });
  const committed = await gm.call("query_politics");
  assert.equal(committed.support.positions.length,4);
  assert.deepEqual(committed.support_shortfalls.map(r=>[r.commitment,r.approved,r.applied,r.reason]),
    [["household",100,0,"insufficient_disposable_funds"]]);
  assert.equal(committed.support.commitments.length,1);
  assert.equal(rt.worldView(host,"main").snapshot.actors[households].earmarked,undefined);
});

test("同轮原单可依次登记意愿、预留、支付和送达，已核销的凭据不能在次月重用", async t=>{
  const session = await resourceSession(f=>t.after(f));
  await session.publish({political:[{kind:"configure",support:{
    resources:resources.resources.map(row=>({...row,month:1}))}}]});
  const result = await resourceTurn(session,undefined,{manager:second.manager});
  assert.equal(result.snapshot.support.outreach[0].verified_unique,5000);
  assert.deepEqual(result.snapshot.period_state.print_payments,{});
  assert.deepEqual(result.snapshot.support.resources.map(r=>r.month),[2,2]);
  await assert.rejects(resourceTurn(session,async (_client,briefing)=>{
    assert.equal(briefing.support.print_payments,undefined);
  }),{code:"ERR_SCOPE"});
  assert.equal(session.rt.worldView(session.host,"main").state_hash,result.state_hash);
});

test("具名企业出资，住户独立拒绝，政府另作决定。独立节点核销实付凭据并冻结计票",async t=>{
  const full = await resourceSession(f=>t.after(f));
  const first = await resourceTurn(full);
  const saved = full.rt.exportNode(full.host,"main");
  assert.deepEqual(saved.snapshot.period_state.print_payments,{pay:"printing"});
  assert.deepEqual(saved.snapshot.op_log,[]);
  assert.doesNotMatch(JSON.stringify(saved),/active_session_token|submission_id|briefing_id|review_digest/);
  const split = await resourceSession(f=>t.after(f),JSON.parse(JSON.stringify(saved)));
  assert.throws(()=>split.rt.getBriefing(full.tokens.manager),{code:"ERR_AUTHENTICATION"});
  const results = [];
  for (const session of [full,split]) {
    const {gm,rt,observer,host,publish,preview} = session;
    const late = await preview({date:"1912-02-01",political:[{kind:"configure",support:{
      estimates:[{...resources.estimates[0],id:"late",issue:"late"}]}}]});
    assert.match(late.blockers[0].message,/开局估计/);
    const march = await resourceTurn(session,async(client,briefing,submission)=>{
      const {support,seat_id} = briefing;
      assert.doesNotMatch(JSON.stringify(support),/主持内部访谈原文|review_id|具名排班表/);
      assert.equal(support.positions.find(p=>p.id==="offer").contribute,true);
      if (seat_id==="manager") {
        assert.deepEqual(support.print_payments,[{payment_request:"pay",commitment:"printing",position:"offer"}]);
        assert.equal(support.resources.find(r=>r.kind==="hours").capacity,5);
        assert.equal(support.commitments[0].remaining,40);
        assert.ok(support.pending.some(p=>p.reason==="review_due"));
        for (const forged of [{payment_request:"unknown"},{crew:"unknown"},{position:"guess"}]) {
          const item = second.manager[0];
          await assert.rejects(client.call("seat_submit_decision",{decision:{...submission,submission_status:"submitted",
            items:[{item_id:"forged",raw_order:"登记送达",structured:{...item,payload:{...item.payload,...forged}}}]}}),
            {code:"ERR_SCOPE"});
        }
      } else assert.doesNotMatch(JSON.stringify(support),/printing|press|print_payments/);
      if (seat_id!=="delegate") return;
      assert.ok(!support.positions.some(p=>p.id==="private"));
      const preflight=command=>client.call("seat_preflight_decision",{base_node_hash:submission.base_node_hash,command});
      const hidden = position("delegate","response",{responds_to:"private",beneficiary:"U/person/delegate"});
      assert.equal((await preflight(hidden)).status,"invalid_fields");
      await assert.rejects(client.call("seat_submit_decision",{decision:{...submission,submission_status:"submitted",
        items:[{item_id:"hidden",raw_order:"登记决定",structured:hidden}]}}),{code:"ERR_SCOPE"});
      assert.equal((await preflight(position("delegate","response",{responds_to:"offer",stance:"oppose"}))).status,"ready_for_review");
    });
    assert.equal(march.snapshot.support.resources,undefined);
    assert.deepEqual(march.snapshot.period_state.print_payments,{});
    assert.equal(march.snapshot.support.outreach[0].verified_unique,5000);
    const publicResponse = world=>supportBriefing(world,{},1).positions.find(p=>p.id==="response");
    assert.equal(publicResponse(march.snapshot).responds_to,"offer");
    const privateSource = structuredClone(march.snapshot);
    privateSource.support.positions.find(p=>p.id==="offer").visibility="subject";
    assert.equal(publicResponse(privateSource).responds_to,undefined);
    assert.deepEqual(march.snapshot.support.commitments,first.snapshot.support.commitments);
    assert.deepEqual(march.snapshot.mandates,first.snapshot.mandates);
    await publish(certify);
    const recorded = await gm.call("query_politics");
    const {positions,commitments} = recorded.support;
    assert.equal(positions.find(p=>p.responds_to==="offer").stance,"oppose");
    assert.ok(positions.some(p=>p.beneficiary==="U/bloc/league" && !p.contribute));
    assert.equal(commitments[0].paid,60);
    assert.equal(commitments[0].remaining,40);
    const poll = recorded.politics.elections.poll;
    assert.equal(poll.phase,"certified");
    assert.deepEqual(poll.ballots[0].votes,{A:5994,B:7180});
    assert.deepEqual(poll.frozen_reach.inputs[0].deliveries,["delivered"]);
    assert.deepEqual(recorded.politics.grants,first.snapshot.politics.grants);
    assert.doesNotMatch(JSON.stringify(rt.queryPolitics(observer,{branch:"main"})),/delivered|frozen_reach|printing|主持内部/);
    const certified = rt.worldView(host,"main");
    assert.equal((await gm.call("verify_replay")).at(-1).state_hash,certified.state_hash);
    results.push([march.state_hash,certified.state_hash]);
  }
  assert.deepEqual(results[0],results[1]);
});
