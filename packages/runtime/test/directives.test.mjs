import assert from "node:assert/strict";
import test from "node:test";
import * as core from "@worldsim/core";
import { directive, instructions, payment, react, respond, session } from "./directive-session.mjs";
import { attachGmSkills, loadProjectSkills } from "../../decision-agent/dist/decision-agents.js";
import { change, date, fixture, identity, operations, order, power, prepared, seat } from "./directive-fixture.mjs";

test("任职、实编与明列授权共同确定上下级，独立、保留和代理例外逐项生效", async () => {
  let { world } = await fixture();
  const permitted = (from, to, day = date) => !!core.directiveAuthority(world, "A", order(from, to), day);
  assert.ok(permitted("first", "first"));
  assert.ok(permitted("first", "desk"));
  assert.ok(permitted("chief", "first") && permitted("chief", "second"));
  assert.equal(permitted("first", "second"), false);
  assert.equal(permitted("finance", "second"), false);
  assert.equal(core.directiveAuthority(world, "A", { ...order("first","desk"), recipient: identity("second") }, date), undefined);
  assert.equal(core.directiveAuthority(world, "A", { ...order("chief","desk"), force_id: "west" }, date), undefined);
  world = core.applyGovernmentChange(world, change([power("chief", "root", { reserved_node_ids: ["first"] })]));
  assert.equal(permitted("chief", "desk"), false);
  assert.ok(permitted("chief", "second"));
  world = core.applyGovernmentChange(world, change([power("chief", "root"), power("first", "first", { independent: true })]));
  assert.equal(permitted("chief", "desk"), false);
  assert.equal(permitted("chief", "first"), false);
  assert.ok(permitted("first", "desk"));
  const ops = operations();
  const term = ops.find(row => row.appointment?.office === "first").appointment;
  Object.assign(term, { kind: "acting", powers: ["execute"], until: "1936-03-01" });
  const start = (await prepared()).world;
  world = core.applyGovernmentChange(start, change(ops, date, "initialize"));
  assert.equal(permitted("first", "desk"), false);
  term.powers = ["command"];
  world = core.applyGovernmentChange(start, change(ops, date, "initialize"));
  assert.ok(permitted("first", "desk"));
  assert.equal(permitted("first", "desk", "1936-03-01"), false);
  assert.throws(() => core.applyGovernmentChange(world, change([power("first","unknown")])));
  assert.throws(() => core.applyGovernmentChange(world, change([power("first","first", { reserved_node_ids:["unknown"] })])));
});

async function start(t, archive) {
  const data = await session(archive);
  t.after(() => data.close());
  return data;
}

test("真实 HTTP MCP 单席兼任，拒绝伪造任期和旁观泄露，代管人只能在本级或下级发令", async t => {
  const s = await start(t);
  const { gm, watch, agents, query } = s;
  const visible = async who => (await who.list()).tools.some(row => row.name === "query_directives");
  assert.ok(await visible(gm));
  assert.equal(await visible(watch), false);
  const round = await s.begin(["finance", "first", "outsider"]);
  const first = await query(agents.first);
  assert.deepEqual(first.orders.map(o => o.node_id).sort(), ["desk", "first"]);
  assert.ok(await visible(agents.finance));
  const view = await query(agents.finance);
  assert.deepEqual(view.actors, [identity("finance"),identity("chief")]);
  assert.ok(view.orders.find(o => o.node_id === "second"));
  assert.equal(view.orders.some(o => o.force_id === "west"), false);
  assert.equal((await query(agents.outsider)).orders.length, 0);
  const reject = (id, item) => assert.rejects(s.submit(round, id, [item]), { code: "ERR_SCOPE" });
  await reject("first", directive("x", "催对方报送", order("first", "second")));
  await reject("first", directive("x", "借用上司身份", order("chief", "desk")));
  await reject("first", payment);
  await reject("finance", directive("x", "伪造任期", { ...order("chief", "first"), actor: { ...identity("chief"), appointment: "old" } }));
  await reject("outsider", directive("x", "猜测收件人", { kind: "request", actor: identity("outsider"), recipient: identity("first") }));
  await assert.rejects(s.submit(round, "finance", [{ ...payment, directive: order("chief", "first") }]));
  await s.submit(round, "first", [
    directive("desk", "请核实本月名册", order("first", "desk")),
    directive("ask", "能否分享另一份登记表", { kind: "request", actor: identity("first"), recipient: identity("second") }),
  ]);
  const received = await s.submit(round, "finance", instructions());
  assert.deepEqual(await s.submit(round, "finance", instructions()), received);
  const bundle = await s.freeze();
  assert.equal(bundle.commands.length, 1);
  const forged = structuredClone(bundle);
  const transfer = forged.rulings.find(row => row.source_ref === "pay");
  const ask = forged.rulings.find(row => row.source_ref === "talk");
  transfer.command_ids = [];
  ask.command_ids = [forged.commands[0].cmd_id];
  forged.commands[0].source_ruling_id = ask.ruling_id;
  assert.equal((await gm.call("simulate_turn", { bundle: forged })).kind, "validation");
  const node = await s.publish(bundle);
  assert.equal(node.snapshot.actors["office/east"].cash, 97);
  assert.equal(node.snapshot.actors["office/west"].cash, 3);
  const records = await s.records();
  assert.equal(Object.keys(records).length, 5);
  assert.equal(records.ask.kind, "request");
  assert.equal(records.talk.kind, "negotiation");
  assert.deepEqual(records.register.authority.path, ["first", "root"]);
  assert.equal(records.register.status, "undelivered");
  assert.equal((await gm.call("commit_turn", { bundle_digest: node.bundle_digest })).node_hash, node.node_hash);
  for (const record of [await watch.call("query_atlas"), await watch.call("gm_query_government", { country: "A" })]) {
    assert.doesNotMatch(JSON.stringify(record), /如愿意支持|核对本月名册|能否分享|command-chief|combined_offices/);
  }
  assert.equal((await s.rt.replay(s.host,"main")).at(-1).state_hash, node.state_hash);
});

async function issue(t, items = instructions()) {
  const s = await start(t);
  const round = await s.begin(["finance"]);
  await s.submit(round, "finance", items);
  await s.publish();
  return s;
}

test("同节点分支未送达、沉默、异议、拒绝、无力与接受相互独立，实际投递前不得代答", async t => {
  const primary = await issue(t);
  const { register, check } = await primary.records();
  const archive = primary.save();
  const noReceipt = await start(t, archive);
  await noReceipt.begin(["second"]);
  await noReceipt.publish();
  const unopened = await noReceipt.records();
  assert.equal(unopened.register.status, "undelivered");
  assert.equal(unopened.check.status, "delivered");
  assert.equal(unopened.check.responses.length, 0);
  for (const choice of ["object", "refuse", "unable", "accept"]) {
    const s = await start(t, archive);
    const roundId = await s.prepare(["first", "inspector", "outsider"]);
    await assert.rejects(s.query(s.agents.first), { code: "ERR_SCOPE" });
    assert.equal((await s.records()).register.status, "undelivered");
    const round = await s.deliver(roundId);
    const visible = (await s.query(s.agents.first)).records;
    assert.equal(visible.length, 1);
    assert.equal(visible[0].status, "delivered");
    assert.equal((await s.records()).register.status, "delivered");
    assert.deepEqual(visible[0].respond_as, identity("first"));
    assert.equal(visible[0].observers, undefined);
    assert.equal((await s.query(s.agents.inspector)).records.length, 0);
    await assert.rejects(s.query(s.agents.outsider, { directive_id: register.directive_id }), { code: "ERR_SCOPE" });
    await assert.rejects(s.submit(round, "first", [respond("first", check, "accept", "冒领其他单位")]), { code: "ERR_SCOPE" });
    await assert.rejects(s.submit(round, "inspector", [react("inspector", register, "wait")]), { code: "ERR_SCOPE" });
    const reason = "申请两份，只能办理一份";
    const shortage = { requested: 2, available: 1, unit: "份" };
    await assert.rejects(s.submit(round, "first", [respond("first", register, "unable", reason, { ...shortage, available: 2 })]),
      { code: "ERR_INVALID_INPUT" });
    const item = respond("first", register, choice, choice === "unable" ? reason : "独立选择 " + choice, choice === "unable" ? shortage : undefined);
    await assert.rejects(s.submit(round, "first", [item, { ...item, item_id: "twice" }]));
    await s.submit(round, "first", [item]);
    const bundle = await s.freeze();
    const altered = structuredClone(bundle);
    altered.rulings[0].outcome = "deferred";
    assert.equal((await s.gm.call("simulate_turn", { bundle: altered })).kind, "validation");
    const second = await s.publish(bundle);
    const result = (await s.records()).register;
    assert.equal(result.status, choice);
    assert.deepEqual(result.delivered, { date: "1936-02-01", turn: 2 });
    assert.equal(result.responses[0].text, item.raw_order);
    assert.equal(result.responses[0].source.date, "1936-02-01");
    assert.deepEqual(result.responses[0].capacity, choice === "unable" ? shortage : undefined);
    assert.deepEqual(result.reactions, []);
    assert.equal(second.snapshot.actors["office/east"].cash, 97);
    assert.equal(second.snapshot.government.countries.A.appointments["first-term"].until, undefined);
    assert.equal((await s.rt.replay(s.host, "main")).at(-1).state_hash, second.state_hash);
    if (choice === "object") {
      const after = await s.begin(["first","inspector"]);
      await s.submit(after, "first", [respond("first", register, "refuse", "异议未解，明确拒绝")]);
      await s.submit(after, "inspector", [react("inspector", register, "wait")]);
      await s.publish();
      assert.deepEqual((await s.records()).register.responses.map(r => r.choice), ["object","refuse"]);
      const again = await s.begin(["inspector"]);
      await s.submit(again, "inspector", [react("inspector", register, "report")]);
      await s.publish();
      assert.deepEqual((await s.records()).register.reactions.map(r => [r.response_turn, r.choice]), [[2,"wait"],[3,"report"]]);
      const unchanged = await s.begin(["inspector"]);
      await assert.rejects(s.submit(unchanged, "inspector", [react("inspector", register, "oppose")]), { code:"ERR_SCOPE" });
    }
    if (choice === "accept") {
      const after = await primary.begin(["first", "inspector", "outsider"]);
      await primary.submit(after, "first", [item]);
      const complete = await primary.publish();
      assert.equal(complete.state_hash, second.state_hash);
    }
  }
});

test("受邀知情人分开报告、观望、表态，政治条件可拒绝，另一方同意亦不颁布预算", async t => {
  const s = await issue(t);
  const { register, talk } = await s.records();
  const archive = s.save();
  const first = await s.begin(["first", "west"]);
  await s.submit(first, "first", [respond("first", register, "refuse", "拒绝提交")]);
  await s.submit(first, "west", [respond("west", talk, "refuse", "不接受条件")]);
  await s.publish();
  assert.equal((await s.records()).talk.status, "refuse");
  const next = await s.begin(["finance", "first", "inspector", "deputy", "reviewer", "outsider"]);
  const people = { inspector: "report", deputy: "wait", reviewer: "oppose" };
  for (const [who, choice] of Object.entries(people)) {
    const rows = (await s.query(s.agents[who])).records;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].responses[0].choice, "refuse");
    assert.deepEqual(rows[0].react_as, identity(who));
    await s.submit(next, who, [react(who, register, choice)]);
  }
  await assert.rejects(s.submit(next, "outsider", [react("outsider", register, "support")]), { code: "ERR_SCOPE" });
  await assert.rejects(s.submit(next, "first", [respond("first", register, "accept", "代改")]), { code: "ERR_SCOPE" });
  await s.publish();
  const result = (await s.records()).register;
  assert.deepEqual(Object.fromEntries(result.reactions.map(r => [r.actor.office,r.choice])), people);
  assert.equal(result.status, "refuse");
  await s.begin(["finance", "inspector", "outsider"]);
  const shown = (await s.query(s.agents.finance, { directive_id: register.directive_id })).records[0];
  assert.deepEqual(shown.reactions.map(r => r.choice), ["report"]);
  assert.equal((await s.query(s.agents.outsider)).records.length, 0);
  await s.publish();
  const other = await start(t, archive);
  const alt = await other.begin(["west"]);
  await other.submit(alt, "west", [respond("west", talk, "accept", "同意另行议事")]);
  const node = await other.publish();
  assert.equal((await other.records()).talk.status, "accept");
  assert.deepEqual(node.snapshot.government.countries.A.cases, {});
  assert.equal(node.snapshot.state_economy?.A?.budget, undefined);
  assert.equal(node.snapshot.actors["office/east"].cash, 97);
});

test("转隶复核未执行命令，调回原处也不能继续办理，原单和其他在任职务保留", async t => {
  const s = await issue(t, [directive("desk", "登记与汇总", order("chief", "desk"))]);
  const old = (await s.records()).desk;
  const round = await s.begin(["desk"]);
  await s.submit(round, "desk", [respond("desk", old, "accept", "愿意登记")]);
  const original = await s.publish();
  assert.equal((await s.records()).desk.status, "accept");
  async function move(to) {
    const input = { base_node_hash: (await s.gm.call("round_status")).node_hash, reason: "核定下属", source: "转隶批准记录",
      moves: [{ force_id: "east", role: "actual", node_id: "desk", parent_id: to }] };
    const p = await s.gm.call("gm_preview_formation_change", input);
    assert.equal(p.committable, true);
    return s.gm.call("gm_commit_formation_change", { ...input, digest: p.digest });
  }
  await move("second");
  assert.equal((await s.records()).desk.status, "invalidated");
  const shifted = await s.query();
  const canOrder = from => shifted.mandates[0].orders.some(o => o.actor.office === from && o.node_id === "desk");
  assert.equal(canOrder("first"), false);
  assert.ok(canOrder("second") && canOrder("chief"));
  const back = await move("first");
  assert.equal((await s.records()).desk.status, "invalidated");
  assert.equal((await s.query(s.gm, { node_hash: original.node_hash })).records[0].status, "accept");
  assert.equal((await s.rt.replay(s.host,"main")).at(-1).state_hash, back.state_hash);
  const resumed = await start(t, s.save());
  assert.equal((await resumed.records()).desk.status,"invalidated");
  const after = await resumed.begin(["desk"]);
  await assert.rejects(resumed.submit(after, "desk", [respond("desk", old, "accept", "不能复活")]));
  await resumed.publish();
});

test("核实拒令后经独立审签撤职，命令权与政府任期分别保留，任职变更后旧单失效", async t => {
  const s = await issue(t);
  const old = (await s.records()).register;
  const round = await s.begin(["first"]);
  await s.submit(round, "first", [respond("first", old, "refuse", "拒绝提交")]);
  await s.publish();
  const date = "1936-03-02";
  const effects = [{ kind: "end_appointment", appointment: "first-term" }];
  const file = who => ({ kind: "open_case", id: "review-first", office: who, person: identity(who).person,
    title: "审查拒绝提交的程序及任职资格", procedure: "review", effects });
  const vote = who => ({ kind: "record_step", case_id: "review-first", mode: "vote", step: "sign",
    votes: [{ office: who, person: identity(who).person, choice: "yes" }] });
  assert.ok((await s.preview(change([file("chief")], date, "procedure"))).blockers.length);
  await s.enact(change([file("finance")], date, "procedure"));
  const enactment = { ...change(effects, date, "enact"), case_id: "review-first" };
  assert.ok((await s.preview(enactment)).blockers.length);
  assert.ok((await s.preview(change([vote("chief")], date, "procedure"))).blockers.length);
  await s.enact(change([vote("reviewer")], date, "procedure"));
  const signed = await s.preview(enactment);
  assert.ok(signed.delta.some(delta => delta.path === "directive/" + old.directive_id));
  await s.enact(enactment);
  assert.equal((await s.records()).register.responses[0].choice, "refuse");
  assert.equal((await s.records()).register.status, "invalidated");
  assert.throws(() => s.rt.seatContext(s.tokens.first), { code: "ERR_AUTHENTICATION" });
  await s.enact(change([{ kind:"end_appointment",appointment:"chief-term" }], "1936-03-03"));
  const later = await s.begin(["finance"]);
  assert.deepEqual((await s.query(s.agents.finance)).actors, [identity("finance")]);
  await assert.rejects(s.submit(later, "finance", [instructions()[2]]), { code: "ERR_SCOPE" });
  await s.submit(later, "finance", [payment]);
  const end = await s.publish();
  assert.equal(end.snapshot.actors["office/east"].cash, 94);
  assert.equal((await s.rt.replay(s.host,"main")).at(-1).state_hash, end.state_hash);
});

test("冻结后同人更换操作者使旧试算失效，保留原令，重新核对后独立发布一次", async t => {
  const s = await start(t);
  const round = await s.begin(["finance"]);
  await s.submit(round, "finance", [instructions()[1]]);
  const before = await s.freeze();
  const p = await s.gm.call("simulate_turn", { bundle: before });
  assert.equal(p.kind, "valid");
  const old = s.tokens.finance;
  await s.bind("finance", "new-operator", "ai_agent");
  assert.throws(() => s.rt.seatContext(old), { code: "ERR_AUTHENTICATION" });
  await assert.rejects(s.gm.call("commit_turn", { bundle_digest: p.bundle_digest }), { code: "ERR_STALE_ROUND" });
  await assert.rejects(s.query(s.agents.finance), { code: "ERR_SCOPE" });
  const end = await s.publish(before);
  assert.equal(end.state_hash, p.preview.state_hash);
  assert.equal((await s.query()).records.length, 1);
  const next = await s.begin(["first"]);
  const { register } = await s.records();
  await s.submit(next, "first", [respond("first", register, "refuse", "本人不同意")]);
  const after = await s.freeze();
  await s.bind("first", "another", "human");
  assert.equal((await s.records()).register.status, "delivered");
  await s.publish(after);
  const carried = (await s.records()).register;
  assert.equal(carried.status, "refuse");
  assert.equal(carried.responses.length, 1);
  assert.equal(carried.source.submission_id, "finance-1");
});

test("同人兼任与单列职务同时获发时，仅一次独立回应能进入受理", async t => {
  const s = await start(t);
  const access = operations().find(op => op.node?.id === "first").node.access;
  await s.enact(change([{ kind: "edit_node", node: "chief", access }]));
  const first = await s.begin(["first"]);
  await s.submit(first, "first", [directive("ask", "请核实报表", { kind: "request", actor: identity("first"), recipient: identity("chief") })]);
  await s.publish();
  const { ask } = await s.records();
  const second = await s.begin(["finance", "chief"]);
  await s.submit(second, "finance", [respond("chief", ask, "refuse", "明确拒绝")]);
  await assert.rejects(s.submit(second, "chief", [respond("chief", ask, "accept", "重复表态")]), { code: "ERR_SCOPE" });
  await s.submit(second, "chief");
  await s.publish();
  assert.equal((await s.records()).ask.status, "refuse");
});

test("届满后同编号重新授予不能复活旧命令，伪造未收先答不生效", async t => {
  const s = await start(t);
  const grant = power("chief", "root");
  grant.power.until = "1936-02-01";
  await s.enact(change([grant]));
  const first = await s.begin(["finance"]);
  assert.equal((await s.query(s.agents.finance)).powers[0].until, "1936-02-01");
  await s.submit(first, "finance", [instructions()[1]]);
  const published = await s.publish();
  const expired = (await s.records()).register;
  assert.equal(expired.status, "invalidated");
  assert.match(expired.reason, /到期/);
  await s.enact(change([power("chief", "root")], "1936-02-02"));
  const original = (await s.records()).register;
  assert.equal(original.status, "invalidated");
  assert.ok(original.invalidated);
  const next = await s.begin(["finance", "first"]);
  assert.equal((await s.query(s.agents.first)).records.length, 0);
  await assert.rejects(s.submit(next, "first", [respond("first", original, "accept", "重新激活")]), { code: "ERR_SCOPE" });
  await s.submit(next, "finance", [instructions()[1]]);
  await s.publish();
  assert.deepEqual((await s.query()).records.map(r => r.status).sort(), ["invalidated", "undelivered"]);
  const data = structuredClone(published.snapshot);
  const record = data.government.countries.A.directives[original.directive_id];
  record.responses.push({ actor: record.recipient, choice: "accept", source: record.source, text: "伪造愿意执行" });
  assert.equal(core.directiveStatus(data, "A", record, date), "invalidated");
  assert.throws(() => core.validateOpening(data), /原单、收件/);
});


test("正式审签原单经初裁、退回重算和终裁后才进入可发账，旧摘要不能发布", async t => {
  const s = await start(t);
  const { gm } = s;
  await s.bind("finance");
  await gm.call("gm_configure_adjudication", { confirmed: true, gm_mode: "human", skills: loadProjectSkills(),
    participants: [{ seat_id: seat("finance"), goal: "兼任身份按实编核对登记" }] });
  await gm.call("gm_open_activity_round", { deadline: new Date(Date.now() + 60000).toISOString(), seat_ids: [seat("finance")] });
  await gm.call("gm_close_activity_round");
  const round = await s.begin(["finance"]);
  await s.submit(round, "finance", [instructions()[1]]);
  const frozen = await s.freeze();
  const inspect = stage => gm.call("gm_prepare_checklist", { stage, actor_id: "gm", skills: ["gm-turn-adjudication"] });
  const first = await inspect("initial");
  assert.ok(JSON.stringify(first.materials).includes("chief-term"));
  const { skill_uses } = await gm.call("gm_confirm_checklist", { checklist_digest: first.checklist_digest, reference: "核对任职和原单" });
  const bundle = attachGmSkills(frozen, skill_uses, "human");
  const run = async candidate => {
    const result = await gm.call("simulate_turn", { bundle: candidate });
    assert.equal(result.kind, "valid", JSON.stringify(result).slice(0, 560));
    return result.bundle_digest;
  };
  const review = async decision => {
    const final = await inspect("final");
    return gm.call("gm_review_turn", { decision, review_digest: final.materials.review_digest, checklist_digest: final.checklist_digest,
      reason: decision === "approve" ? "原单及授权核对通过" : "补充授权部分", reference: "核对原单和摘要" });
  };
  const stale = await run(bundle);
  await review("return");
  await assert.rejects(gm.call("commit_turn", { bundle_digest: stale }));
  assert.equal((await s.query()).records.length, 0);
  const revision = { ...bundle, bundle_id: "rechecked", rulings: bundle.rulings.map(r => ({ ...r, authority_basis: "核实首长任期与下级实际归属" })) };
  const approved = await run(revision);
  await review("approve");
  await assert.rejects(gm.call("commit_turn", { bundle_digest: stale }));
  const complete = await gm.call("commit_turn", { bundle_digest: approved });
  assert.equal((await s.records()).register.status, "undelivered");
  assert.equal((await s.rt.replay(s.host, "main")).at(-1).state_hash, complete.state_hash);
});
