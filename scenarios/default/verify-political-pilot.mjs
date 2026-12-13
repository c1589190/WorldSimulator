// Offline acceptance for two independently run Scheme A branches and the restart control.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { CampaignRuntime } from "@worldsim/runtime";
import { POLITICAL_FIXTURE } from "./political-fixture.mjs";

const { values } = parseArgs({ options: Object.fromEntries(
  ["appoint", "retain", "control", "resumed"].map(name => [name, { type: "string" }])) });
if (Object.keys(values).length !== 4) throw new Error("请分别提供 --appoint、--retain、--control、--resumed 的本地验收目录");

async function inspect(dir, expected) {
  const load = async name => readFile(join(dir, name), "utf8");
  const { host } = JSON.parse(await load("credentials.json"));
  const feedback = (await load("ooc-feedback.jsonl")).trim().split("\n").map(line => JSON.parse(line));
  const summaries = (await load("gm-non-seat-updates.jsonl")).trim().split("\n").map(line => JSON.parse(line));
  const runtime = new CampaignRuntime(join(dir, "campaign.sqlite"));
  try {
    const head = runtime.worldView(host, "main");
    const before = runtime.deliveries(host, "main");
    const replay = await runtime.replay(host, "main");
    assert.equal(replay.at(-1).state_hash, head.state_hash);
    assert.equal(head.snapshot.tick, 2);
    assert.equal(head.sim_date, "1936-03-01");
    assert.deepEqual(runtime.deliveries(host, "main"), before);
    const sent = kind => before.filter(row => row.kind === kind);
    const turns = replay.map(entry => ({ ...entry, ...runtime.chronicle(host, entry.node_hash) }))
      .filter(row => row.archive?.bundle);
    assert.equal(turns.length, 2);
    assert.equal(summaries.length, 2);
    assert.equal(sent("receipt").length, 2);
    assert.equal(sent("narrative").length, 2);
    assert.equal(feedback.length, 4);
    const comparable = [];
    for (const [i, turn] of turns.entries()) {
      const { archive, node_hash, state_hash } = turn;
      const { bundle, submissions, round_id, adjudication } = archive;
      const checkpoint = JSON.parse(await load("settlement-" + node_hash + ".json"));
      assert.ok(checkpoint.complete && checkpoint.published);
      assert.equal(checkpoint.delivered.length, 2);
      assert.equal(checkpoint.report.months_closed, 1);
      assert.equal(checkpoint.report.sim_date, ["1936-02-01", "1936-03-01"][i]);
      assert.equal(checkpoint.report.state_hash, state_hash);
      assert.ok(checkpoint.report.fiscal.SU);
      assert.equal(summaries[i].node_hash, node_hash);
      assert.equal(summaries[i].countries.length, 6);
      const stages = feedback.filter(r => r.round_id === round_id).map(r => r.stage).sort();
      assert.deepEqual(stages, ["post_decision", "post_turn"]);
      assert.equal(submissions.length, 1);
      assert.equal(submissions[0].decision.seat_id, POLITICAL_FIXTURE.seat);
      assert.deepEqual(bundle.commands.map(c => c.op_type), ["SetPolicyRate"]);
      assert.equal(turn.receipts.host.facts[0].status, "applied");
      assert.equal(sent("receipt").filter(row => row.base_node_hash === node_hash).length, 1);
      comparable.push({ state_hash, fiscal: checkpoint.report.fiscal, summaries: summaries[i].countries, stages,
        facts: turn.receipts.host.facts, seatFacts: turn.receipts["seat/" + POLITICAL_FIXTURE.seat].facts });
      if (!expected) {
        assert.equal(adjudication, undefined);
        continue;
      }
      assert.equal(adjudication.decision.decision, "approve");
      assert.equal(adjudication.review_digest, adjudication.decision.review_digest);
      assert.equal(submissions[0].decision.political_identity.person, expected);
      assert.equal(adjudication.evidence.roster.find(row => row.seat_id === POLITICAL_FIXTURE.seat).person, expected);
      assert.equal(bundle.skill_uses[0].stage, "initial");
      assert.equal(adjudication.decision.skill_uses[0].stage, "final");
      const motion = adjudication.evidence.cases.find(row => row.matter === POLITICAL_FIXTURE.matter);
      assert.deepEqual(motion.sources.map(s => s.seat_id).sort(), Object.keys(POLITICAL_FIXTURE.profiles).sort());
      assert.equal(motion.government_case_id, POLITICAL_FIXTURE.case_id);
      const agenda = adjudication.evidence.agendas.find(row => row.matter === motion.matter);
      assert.equal(agenda.requests.length, 3);
      for (const { record, state } of agenda.requests) {
        assert.equal(state, "registered");
        assert.ok(sent("political").some(row => row.message_id === record.source && row.seat_id === "actor:" + record.actor));
      }
    }
    if (expected) {
      assert.equal(sent("political").length, 2);
      const appointed = expected === POLITICAL_FIXTURE.candidate;
      assert.equal(sent("handover").length, Number(appointed));
      assert.equal(sent("authority").length, 2);
      assert.equal(Boolean(head.snapshot.government.countries.SU.cases[POLITICAL_FIXTURE.case_id].applied), appointed);
      assert.equal(sent("briefing")[0].participant_id === sent("invitation")
        .find(row => row.seat_id === POLITICAL_FIXTURE.seat).participant_id, !appointed);
    }
    return comparable;
  } finally {
    runtime.close();
  }
}

for (const [key, person] of [["appoint", POLITICAL_FIXTURE.candidate], ["retain", POLITICAL_FIXTURE.incumbent]]) {
  const rows = await inspect(values[key], person);
  console.log(key, rows.map(row => row.state_hash.slice(-12)).join(" "), "offline replay ok");
}
const control = await inspect(values.control);
assert.deepEqual(await inspect(values.resumed), control);
console.log("control/resumed", control.map(row => row.state_hash.slice(-12)).join(" "), "settlements, deliveries, fiscal and feedback ok");
