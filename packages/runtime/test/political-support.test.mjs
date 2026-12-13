import { test } from "node:test";
import assert from "node:assert/strict";
import { CampaignRuntime } from "../dist/index.js";
import { opening, order, stance } from "../../core/test/support-fixture.mjs";
import { openReviewedFixture } from "../../../scenarios/reviewed-fixture.mjs";

test("判断、代管、私信和正式拒绝分别保留，拒绝不占款，旁观者看不到内部材料", async t => {
  const rt = new CampaignRuntime(":memory:");
  t.after(() => rt.close());
  const world = opening();
  const ids = ["delegate", "recipient", "outsider"];
  const host = rt.initialize({ months_per_turn: 1, spectators_enabled: true,
    seats: ids.map((seat_id, i) => ({ seat_id, tier: 2, actor_ids: i ? [] : ["firm"], mandate_ids: i ? [] : ["position"] })),
    scopes: ids.map((seat_id, i) => ({ scope_id: seat_id, seat_id, owned_actor_ids: i ? [] : ["firm"],
      intel_channels: [], allowed_query_views: ["accounts", "mandates"] })),
  }, world, "1936-01-01");
  const [delegate, recipient, outsider] = ids.map(id => rt.bindSeat(host, "main", id,
    id === "delegate" ? "representative" : id, "human").active_session_token);
  const spectator = rt.grantSpectator(host);
  const anchor = openReviewedFixture(rt, host, "main", "2099-01-01T00:00:00.000Z");
  const letter = rt.sendSeatLetter(delegate, { request_id: "doubt", phase_id: anchor.round_id, recipient: "recipient", text: "私下犹豫" });
  assert.equal(rt.readSeatLetter(recipient, letter.message_id).text, "私下犹豫");
  assert.throws(() => rt.readSeatLetter(outsider, letter.message_id), { code: "ERR_SCOPE" });
  for (const [i, token] of [delegate, recipient, outsider].entries()) rt.submit(token, {
    ...anchor, seat_id: ids[i], submission_id: "submit-" + i, submission_status: i ? "abstained" : "submitted",
    items: i ? [] : [{ item_id: "refuse", raw_order: "登记本次拒绝提供出资", structured: { op_type: "RecordSupport", target_id: "firm", mandate_id: "position", payload: stance("no", "investment", "decline") } }],
  });
  const frozen = rt.freeze(host, "main");
  const refusal = order("refuse", "RecordSupport", stance("no", "investment", "decline"));
  const managed = order("managed", "RecordSupport", stance("managed", "personnel", "oppose"), "position",
    { source_type: "gm_override", authority_claim: { ...refusal.authority_claim, seat_id: null, operator_id: "host" } });
  const commands = [refusal, managed];
  const trial = await rt.previewTurn(host, { ...anchor, bundle_id: "approve", rules_version: "dynamic-market-v2", gm_mode: "human",
    frozen_submission_hashes: frozen.map(row => row.content_hash), loaded_skills: [], commands,
    rulings: commands.map(row => ({ ruling_id: row.cmd_id, source_ref: row.cmd_id, source_type: row.source_type,
      outcome: "approved", authority_basis: "主体代表权", evidence: "书面决定", command_ids: [row.cmd_id] })) });
  assert.equal(trial.kind, "valid", trial.message);
  const result = rt.commitTurn(host, "main", trial.bundle_digest);
  const history = rt.queryPolitics(host, { branch: "main" }).support;
  assert.deepEqual(history.positions.map(item => item.origin), ["opening", "decision", "custodian"]);
  assert.equal(history.commitments, undefined);
  assert.equal(result.snapshot.actors.firm.cash, 120);
  assert.doesNotMatch(JSON.stringify(result.snapshot), /私下犹豫/);
  assert.equal(rt.queryPolitics(outsider, { branch: "main" }).support, undefined);
  assert.equal(rt.queryPolitics(spectator, { branch: "main" }).support, undefined);
  assert.throws(() => rt.worldView(spectator, "main"), { code: "ERR_SCOPE" });
  assert.equal((await rt.replay(host, "main")).at(-1).state_hash, result.state_hash);
});

import { funded, statement, reserve, draw } from "../../core/test/support-fixture.mjs";
import { publishFixtureDrafts } from "../../../scenarios/reviewed-fixture.mjs";

test("部分履行后从同一节点分叉，继续支付和撤回余款分别投递、独立重放", async t => {
  const rt = new CampaignRuntime(":memory:");
  t.after(() => rt.close());
  const host = rt.initialize({ spectators_enabled: false, months_per_turn: 1,
    seats: [{ seat_id: "delegate", tier: 2, actor_ids: ["firm"], mandate_ids: ["position","fund"] }],
    scopes: [{ scope_id: "local", seat_id: "delegate", owned_actor_ids: ["firm"], allowed_query_views: ["accounts","mandates"], intel_channels: [] }],
  }, funded(), "1936-01-01");
  const bind = branch => rt.bindSeat(host, branch, "delegate", "representative", "human").active_session_token;
  const main = bind("main");
  const settle = async (branch, token, orders) => {
    const anchor = openReviewedFixture(rt, host, branch, "2099-01-01T00:00:00.000Z");
    const commands = orders.map(c => ({ ...c, authority_claim: { ...c.authority_claim, effective_tick: anchor.turn } }));
    const items = commands.map(c => ({ item_id: c.cmd_id, raw_order: "办理原单 " + c.cmd_id, structured:
      { op_type: c.op_type, target_id: "firm", mandate_id: c.authority_claim.mandate_id, payload: c.payload } }));
    rt.submit(token, { ...anchor, seat_id: "delegate", submission_id: "order/" + anchor.turn, submission_status: "submitted", items });
    const frozen = rt.freeze(host, branch);
    const trial = await rt.previewTurn(host, { ...anchor, bundle_id: "approved/" + anchor.turn, gm_mode: "human",
      frozen_submission_hashes: frozen.map(row => row.content_hash), rules_version: "dynamic-market-v2", loaded_skills: [], commands,
      rulings: commands.map(row => ({ ruling_id: row.cmd_id, source_ref: row.cmd_id, source_type: row.source_type,
        outcome: "approved", authority_basis: "原主体授权", evidence: "对照", command_ids: [row.cmd_id] })) });
    assert.equal(trial.kind, "valid", trial.message);
    const node = rt.commitTurn(host, branch, trial.bundle_digest);
    publishFixtureDrafts(rt, host, branch);
    return node;
  };
  const split = await settle("main", main, [statement(), reserve(), draw()]);
  assert.equal(split.snapshot.support.commitments[0].remaining, 40);
  rt.forkBranch(host, "stop", split.node_hash);
  const stop = bind("stop");
  const paid = await settle("main", main, [draw(40, "PayCommitment", "remainder")]);
  const released = await settle("stop", stop, [draw(40, "ReleaseCommitment", "remainder")]);
  for (const [branch, node, total] of [["main", paid, 100],["stop", released, 60]]) {
    assert.equal(node.snapshot.actors.press.cash, total);
    assert.equal(node.snapshot.support.commitments[0].released, 100 - total);
    assert.equal(node.snapshot.support.commitments[0].remaining, 0);
    assert.equal((await rt.replay(host, branch)).at(-1).state_hash, node.state_hash);
    assert.equal(rt.deliveries(host, branch).filter(r => r.kind === "receipt" && r.base_node_hash === node.node_hash).length, 1);
  }
});
