import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { CampaignRuntime } from "@worldsim/runtime";
import { simulateBallots } from "@worldsim/core";

const root = process.argv[2];
if (!root) throw new Error("请指定包含 withdraw、missed、delivered、resume 四个方案 A 存档的目录");

async function inspect(variant) {
  const dir = join(root, variant);
  const load = async name => JSON.parse(await readFile(join(dir, name), "utf8"));
  const { host } = await load("credentials.json");
  const tokens = await load("seat-tokens.json");
  const rt = new CampaignRuntime(join(dir, "campaign.sqlite"));
  try {
    const before = rt.deliveries(host, "main");
    const replay = await rt.replay(host, "main");
    const head = rt.worldView(host, "main");
    assert.equal(replay.at(-1).state_hash, head.state_hash);
    assert.equal(head.sim_date, "1936-05-01");
    assert.deepEqual(rt.deliveries(host, "main"), before);
    const types = before.map(d => d.kind);
    for (const kind of ["briefing","receipt"]) assert.equal(types.filter(k => k === kind).length, 4);
    assert.equal(new Set(before.map(d => d.message_id)).size, before.length);
    const rows = replay.map(r => ({ ...r, ...rt.chronicle(host, r.node_hash) })).filter(r => r.archive?.bundle);
    assert.equal(rows.length, 2);
    for (const { archive, node_hash, receipts } of rows) {
      const { adjudication, bundle } = archive;
      const checkpoint = await load("settlement-" + node_hash + ".json");
      assert.ok(checkpoint.published && checkpoint.complete);
      assert.equal(checkpoint.report.months_closed, 2);
      assert.equal(checkpoint.report.unmapped_orders, 0);
      assert.equal(adjudication.decision.decision, "approve");
      assert.equal(adjudication.review_digest, adjudication.decision.review_digest);
      assert.ok(bundle.skill_uses.some(s => s.name === "gm-politics-diplomacy" && s.stage === "initial"));
      assert.ok(adjudication.decision.skill_uses.some(s => s.name === "gm-economy-audit" && s.stage === "final"));
      assert.equal(archive.submissions.length, 2);
      for (const actor of ["firm","union"]) {
        const seat = "support:US/" + actor;
        assert.equal(before.filter(d => d.kind === "receipt" && d.base_node_hash === node_hash && d.seat_id === seat).length, 1);
        const commands = bundle.commands.filter(c => c.authority_claim.seat_id === seat);
        assert.ok(commands.every(c => c.authority_claim.principal_id === actor && c.authority_claim.target_id === actor));
        assert.equal(receipts["seat/" + seat].facts.length, commands.length);
        if (actor === "union") assert.ok(commands.every(c => c.op_type === "RecordSupport"));
      }
    }
    const prior = rows[0].archive.adjudication.support;
    assert.equal(prior.commitments[0].remaining, 100);
    assert.ok(prior.pending.some(row => row.reason === "payment_pending"));
    assert.equal(prior.positions.filter(p => p.issue === "investment" && p.stance === "support").length, 2);
    assert.deepEqual(prior.positions.filter(p => p.issue === "appointment").map(p => p.stance).sort(), ["oppose","support"]);
    const next = actor => rt.history(tokens["support:US/" + actor]).find(p => p.turn === 2);
    assert.equal(next("firm").support.commitments[0].remaining, 100);
    assert.equal(next("union").support.commitments.length, 0);
    assert.deepEqual(next("firm").support.resources.map(r => r.id).sort(), ["channel", "crew"]);
    assert.equal(next("union").support.resources, undefined);
    assert.equal(rt.history(tokens["support:US/firm"]).find(p => p.turn === 1).support?.resources, undefined);
    const world = head.snapshot;
    const { support, actors } = world;
    const op_log = rows.flatMap(row => rt.readSettlementOperations(host, "main", row.node_hash));
    assert.equal(support.commitments.length, 1);
    const c = support.commitments[0];
    const paid = variant === "withdraw" ? 0 : 60;
    const delivered = variant === "delivered" || variant === "resume";
    assert.deepEqual([c.requested,c.approved,c.reserved,c.paid,c.released,c.remaining], [100,100,100,paid,100-paid,0]);
    assert.deepEqual([actors.firm.cash,actors.press.cash], [120-paid,paid]);
    assert.equal(actors.firm.earmarked, undefined);
    assert.equal(op_log.filter(e => e.op_type === "PayCommitment").length, Number(paid > 0));
    assert.equal(op_log.filter(e => e.op_type === "ExpireCommitment" || e.op_type === "ReleaseCommitment").length, 1);
    assert.equal(support.outreach?.length ?? 0, Number(paid > 0));
    const e = world.politics.elections.poll;
    assert.equal(e.phase, "certified");
    assert.equal(e.evidence.length, 1);
    assert.equal(e.frozen_reach.version, "reach/v2");
    assert.deepEqual(e.frozen_reach.inputs.map(row => row.lower), [delivered ? 5000 : 0,0,0,0]);
    assert.deepEqual(e.ballots, simulateBallots(e));
    assert.deepEqual(e.ballots[0].votes, delivered ? { A: 6039, B: 7135 } : { A: 5624, B: 7450 });
    console.log(variant, { paid, released: c.released, ...e.ballots[0].votes, state: head.state_hash });
    return { hashes: replay.map(r => r.state_hash), facts: rows.map(r => r.receipts.host.facts),
      receipts: rows.map(r => ["firm","union"].map(id => r.receipts["seat/support:US/" + id].facts)) };
  } finally {
    rt.close();
  }
}

const withdrawn = await inspect("withdraw");
const missed = await inspect("missed");
const delivered = await inspect("delivered");
for (const other of [withdrawn, missed]) {
  assert.deepEqual(other.hashes.slice(0,2), delivered.hashes.slice(0,2));
  assert.notEqual(other.hashes.at(-1), delivered.hashes.at(-1));
}
assert.deepEqual(await inspect("resume"), delivered);
console.log("两回合账簿、签发、分席投递、计票与中断恢复一致");
