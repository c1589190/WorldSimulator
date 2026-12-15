import assert from "node:assert/strict";
import { test } from "node:test";
import { activeAppointment, canonicalizeJson, effectiveGrants, politicalCaseStatus, politicalMatterIdentity } from "@worldsim/core";
import { CampaignRuntime } from "@worldsim/runtime";
import { attachGmSkills, loadProjectSkills } from "@worldsim/decision-agent";
import { openReviewedFixture } from "../reviewed-fixture.mjs";
import { defaultOpening } from "./scenario.mjs";
import { createPoliticalFixture, fixtureInitiative, fixturePoliticalReply, POLITICAL_FIXTURE, resolveFixture, stageFixtureAgenda } from "./political-fixture.mjs";

const { world, date, settings } = defaultOpening();
const { nominator, dissenter, matter, case_id, office, candidate, incumbent, seat } = POLITICAL_FIXTURE;
const synthetic = createPoliticalFixture(world);
const actors = [nominator, dissenter];

test("合成提名只赋予持有有效任职委托的一人，默认开局可复现", () => {
  assert.equal(world.politics.matters[matter], undefined);
  assert.equal(world.government.countries.SU.people[candidate], undefined);
  assert.equal(canonicalizeJson(world), canonicalizeJson(defaultOpening().world));
  assert.equal(synthetic.politics.actors[nominator].party, synthetic.politics.actors[dissenter].party);
  const proposing = Object.keys(synthetic.politics.actors).filter(id =>
    politicalMatterIdentity(synthetic, id, date, synthetic.politics.matters[matter]).grants.some(g => g.permissions.includes("propose")));
  assert.deepEqual(proposing, [nominator]);
  for (const actor of actors) {
    const { target } = effectiveGrants(synthetic, actor, date)[0];
    assert.equal(activeAppointment(synthetic.government.countries.SU, target.id, date).id, target.appointment);
    assert.equal(fixtureInitiative({ seat_id: "actor:" + actor, turn: 1 }).items[0].target_seat_id, seat);
    assert.equal(fixtureInitiative({ seat_id: "actor:" + actor, turn: 2 }).activity_status, "quiet");
  }
});

for (const appoint of [false, true]) test(appoint ? "实发提名与独立签署换任后交接，程序节点中断可重入" : "复核方明确拒绝后原任留任", async t => {
  const runtime = new CampaignRuntime(":memory:");
  t.after(() => runtime.close());
  const host = runtime.initialize(settings, synthetic, date);
  const bind = id => runtime.bindSeat(host, "main", id, "pilot-" + id, "ai_agent").active_session_token;
  const previous = runtime.bindSeat(host, "main", seat, "pilot-" + seat, "ai_agent");
  const original = previous.active_session_token;
  const tokens = actors.map(actor => bind("actor:" + actor));
  runtime.configureAdjudication(host, { branch: "main", confirmed: true, skills: loadProjectSkills(), gm_mode: "human",
    participants: [seat, ...Object.keys(POLITICAL_FIXTURE.profiles)].map(seat_id => ({ seat_id, goal: "任免复核" })) });
  assert.throws(() => runtime.saveGovernmentDraft(host, { branch: "main" }, {
    country: "SU", date, mode: "correction", reason: "尝试跳过程序", evidence: { status: "estimated", source: "test" },
    operations: [{ kind: "end_appointment", appointment: "SU/appointment/premier" }],
  }), { code: "ERR_WORKFLOW" });
  assert.throws(() => stageFixtureAgenda(runtime, host), { code: "ERR_SCOPE" });
  const { activity_round_id, turn, base_node_hash, branch } = runtime.openActivityRound(host, "main", {
    deadline: new Date(Date.now() + 60_000).toISOString(),
  });
  for (const [i, actor] of actors.entries()) {
    const seat_id = "actor:" + actor;
    runtime.submitActivity(tokens[i], { activity_round_id, branch, turn, base_node_hash, seat_id,
      submission_id: "first", ...fixtureInitiative({ turn, seat_id }) });
  }
  runtime.closeActivityRound(host, branch, { activity_round_id });
  const [first, second] = runtime.adjudicationStatus(host, branch).cases;
  runtime.routeCase(host, { branch, action: "open", case_id: first.case_id, version: 1, reason: "正式审议继任", matter });
  runtime.routeCase(host, { branch, action: "link", case_id: second.case_id, version: 1,
    target_case_id: first.case_id, reason: "同案办理" });
  const linked = runtime.adjudicationStatus(host, branch).cases.find(row => row.action === "open");
  assert.equal(linked.sources.length, 2);
  assert.notEqual(linked.sources[0].source_id, linked.sources[1].source_id);
  const messages = stageFixtureAgenda(runtime, host);
  assert.equal(messages.length, 2);
  assert.deepEqual(stageFixtureAgenda(runtime, host), []);
  const reply = messages.map(({ payload }) => fixturePoliticalReply(payload.political, appoint));
  assert.throws(() => runtime.submitPolitical(tokens[1], { message_id: messages[1].message_id,
    request_id: "wrong", grant: reply[1].actions[0].grant, input: reply[0].actions[0].input }), { code: "ERR_SCOPE" });
  for (const [i, plan] of reply.entries()) {
    for (const [index, action] of plan.actions.entries()) {
      runtime.submitPolitical(tokens[i], { message_id: messages[i].message_id, request_id: "test/" + index, ...action });
    }
    if (i === 0) {
      const pending = resolveFixture(runtime, host);
      assert.equal(pending.status, "retained");
      assert.equal(pending.case_id, undefined);
      assert.equal(runtime.seatMessages(tokens[0]).filter(item => item.kind === "authority").length, 0);
    }
  }
  let before;
  if (appoint) {
    // Publish a political change after a valid administrative trial. The original
    // participant still owns their submission, but it is no longer executable.
    const old = openReviewedFixture(runtime, host, branch, "2099-01-01T00:00:00.000Z", [seat]);
    const raw = { ...old, submission_id: "outgoing", seat_id: seat, submission_status: "submitted",
      political_identity: runtime.getBriefing(original).political_identity,
      items: [{ item_id: "old", raw_order: "暂不调整税率" }] };
    const hash = runtime.submit(original, raw);
    runtime.freeze(host, branch);
    const checklist = stage => runtime.prepareChecklist(host, { branch, stage, actor_id: "fixture",
      skills: ["gm-turn-adjudication", "gm-economy-audit", "gm-politics-diplomacy"] });
    const initial = runtime.confirmChecklist(host, { branch, checklist_digest: checklist("initial").checklist_digest,
      reference: "before-appointment" });
    const order = attachGmSkills({ ...old, bundle_id: "outgoing", frozen_submission_hashes: [hash],
      commands: [], rules_version: "dynamic-market-v2", rulings: [{ ruling_id: "old", source_type: "seat_item",
        source_seat_id: seat, source_ref: "old", intent:{kind:"maintain",basis:"暂不调整税率"}, outcome: "approved", authority_basis: "维持原状",
        evidence: raw.items[0].raw_order, command_ids: [] }] }, initial.skill_uses, "human");
    const preview = await runtime.previewTurn(host, order);
    assert.equal(preview.kind, "valid", preview.message);
    assert.deepEqual(preview.issues, []);
    runtime.reviewTurn(host, { branch, decision: "approve", reason: "本期维持原状",
      review_digest: preview.review_digest, checklist_digest: checklist("final").checklist_digest,
      reference: "approval-before-appointment" });
    before = { old, hash, preview, raw };
    const commit = runtime.commitGovernmentChange.bind(runtime);
    runtime.commitGovernmentChange = (...args) => {
      const node = commit(...args);
      if (node.snapshot.government.countries.SU.cases[case_id]) throw new Error("中断");
      return node;
    };
    assert.throws(() => resolveFixture(runtime, host), /中断/);
    runtime.commitGovernmentChange = commit;
  }
  const result = resolveFixture(runtime, host);
  assert.equal(result.status, appoint ? "appointed" : "retained");
  assert.equal(result.records.length, 3);
  assert.deepEqual(resolveFixture(runtime, host), result);
  const { snapshot, sim_date, state_hash } = runtime.worldView(host, "main");
  assert.equal(snapshot.tick, 0);
  const government = snapshot.government.countries.SU;
  assert.equal(politicalCaseStatus(government.cases[case_id], sim_date), appoint ? "applied" : "rejected");
  assert.equal(activeAppointment(government, office, sim_date).person, appoint ? candidate : incumbent);
  for (const token of tokens) {
    assert.equal(runtime.seatPoliticalInbox(token).length, 0);
    const notices = runtime.seatMessages(token).filter(item => item.kind === "authority");
    assert.equal(notices.length, 1);
    assert.ok(notices[0].payload.note.includes(result.reason));
  }
  if (appoint) {
    assert.throws(() => runtime.seatContext(original), { code: "ERR_AUTHENTICATION" });
    const successor = bind(seat);
    assert.deepEqual(runtime.seatMessages(successor), []);
    const handover = runtime.deliveryDrafts(host, "main").find(row => row.kind === "handover" && row.state === "draft");
    assert.equal(handover.payload.government.government.people[candidate].id, candidate);
    assert.equal(runtime.ownSubmission(previous.inbox_token, before.old.round_id).content_hash, before.hash);
    const newRound = openReviewedFixture(runtime, host, branch, "2099-01-01T00:00:00.000Z", [seat]);
    assert.notEqual(newRound.base_node_hash, before.old.base_node_hash);
    assert.equal(newRound.turn, before.old.turn);
    assert.equal(runtime.getBriefing(successor).political_identity.person, candidate);
    assert.throws(() => runtime.submit(successor, before.raw));
    assert.throws(() => runtime.commitTurn(host, branch, before.preview.bundle_digest));
    assert.equal(runtime.roundStatus(host, branch).round.states[0].status, "pending");
    assert.equal(runtime.worldView(host, branch).snapshot.tick, 0);
  } else {
    assert.equal(runtime.seatContext(original).seat_id, seat);
  }
  assert.equal((await runtime.replay(host, "main")).at(-1).state_hash, state_hash);
});
