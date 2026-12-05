import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { RuntimeMcpClient, runtimeMcpUrl } from "@worldsim/runtime";

const [address, directory] = process.argv.slice(2);
if (!address || !directory) throw new Error("用法 population-rehearsal.mjs <runtime URL> <人口演示存档目录>");
const { host } = JSON.parse(await readFile(join(directory, "credentials.json"), "utf8"));
const branch = "main";
const query = { branch, country_id: "BE" };
const url = runtimeMcpUrl(address);
const gm = new RuntimeMcpClient(url, host, "population-rehearsal");
const seats = new Map();
const call = (op, args = { branch }) => gm.call(op, args);

try {
  await gm.connect();
  const initial = await call("query_population", query);
  assert.equal(initial.tick, 0, "需要新的独立演示存档");
  assert.equal(initial.rows.length, 8);
  assert.equal(initial.rows.reduce((sum, row) => sum + row.population, 0), 8299940);
  assert.equal(initial.rows.reduce((sum, row) => sum + row.military, 0), 60000);
  assert.ok(Math.abs(initial.rows.reduce((sum, row) => sum + row.cash, 0) - 49799.64) < 1e-8);
  assert.ok(initial.rows.every(row => row.source && row.income === null && row.subsistence === null));

  for (const id of ["BE-economy", "BE-government"]) {
    const binding = await call("bind_seat", { branch, seat_id: id, operator_id: "population-verification", operator_type: "caretaker" });
    const seat = new RuntimeMcpClient(url, binding.active_session_token, id);
    seats.set(id, seat);
    await seat.connect();
  }
  await assert.rejects(seats.get("BE-economy").call("query_population", query));

  const views = [initial];
  for (const turn of [1, 2]) {
    const { round_id, base_node_hash } = await call("gm_prepare_round", { branch, seat_ids: [...seats.keys()] });
    await call("gm_lock_round_base", { round_id });
    const drafts = await call("gm_list_delivery_drafts");
    const versions = drafts.filter(draft => draft.round_id === round_id && draft.kind === "briefing" && draft.state === "draft")
      .map(({ draft_id, version, digest }) => ({ draft_id, version, digest }));
    assert.equal(versions.length, seats.size);
    await assert.rejects(seats.get("BE-economy").call("query_population", { ...query, node_hash: base_node_hash }));
    await call("gm_approve_delivery", { versions });
    await call("gm_deliver", { versions });
    await call("gm_open_intake", { round_id, deadline: new Date(Date.now() + 60000).toISOString() });
    const anchor = { branch, round_id, base_node_hash, turn };
    for (const [id, seat] of seats) {
      const delivered = await seat.call("query_population", { ...query, node_hash: base_node_hash });
      assert.equal(delivered.rows.length, id === "BE-economy" ? 8 : 0);
      assert.ok(delivered.rows.every(row => row.country_id === "BE"));
      assert.equal(delivered.previous, undefined);
      await seat.call("seat_submit_decision", { decision: {
        ...anchor, seat_id: id, submission_id: "population-demo/" + turn, submission_status: "abstained", items: [],
      } });
    }
    await call("freeze_round");
    const frozen = await call("get_frozen_submissions");
    const bundle = { ...anchor, bundle_id: "population-demo/" + turn, rules_version: "population-demo",
      gm_mode: "human", frozen_submission_hashes: frozen.submissions.map(item => item.content_hash),
      loaded_skills: [], rulings: [], commands: [] };
    const result = await call("simulate_turn", { bundle, rules: { demographics: true } });
    assert.equal(result.kind, "valid", JSON.stringify(result));
    await call("commit_turn", { branch, bundle_digest: result.bundle_digest });
    const view = await call("query_population", query);
    assert.equal(view.tick, turn);
    assert.deepEqual(view.previous.rows, views.at(-1).rows);
    assert.ok(view.rows.find(row => row.id === "BE-WALLONIA-industry").income.wage_income > 0);
    assert.ok(view.rows.find(row => row.id === "BE-WALLONIA-farmers").income.operating_income > 0);
    assert.ok(view.rows.find(row => row.id === "BE-WALLONIA-owners").income.claim_income > 0);
    views.push(view);
  }
  const replay = await call("verify_replay");
  assert.equal(replay.length, 3);
  const timeline = await call("query_atlas_timeline");
  assert.deepEqual(replay.map(node => node.node_hash), timeline.nodes.map(node => node.node_hash));
  assert.equal(replay.at(-1).state_hash, (await call("query_world_slice")).state_hash);
  console.log(JSON.stringify({ nodes: views.map(({ date, tick, rows }) => ({ date, tick, rows })), replay }, null, 2));
} finally {
  await Promise.allSettled([...seats.values()].map(seat => seat.close()));
  await gm.close();
}
