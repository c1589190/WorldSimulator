import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { RuntimeMcpClient, runtimeMcpUrl } from "@worldsim/runtime";

const [address, directory] = process.argv.slice(2);
if (!address || !directory) throw new Error("用法 currency-rehearsal.mjs <runtime URL> <多币存档目录>");
const { host } = JSON.parse(await readFile(join(directory, "credentials.json"), "utf8"));
const url = runtimeMcpUrl(address);
const gm = new RuntimeMcpClient(url, host, "benelux-fx-rehearsal");
const seatId = "BE-economy";
const results = {};
try {
  await gm.connect();
  const opening = await gm.call("query_world_slice", { branch: "main" });
  assert.equal(opening.snapshot.tick, 0, "请使用新建多币存档");
  assert.equal(opening.snapshot.monetary.reference_currency, "BEF");
  assert.equal(opening.snapshot.actors["NL-state"].currency, "NLG");
  assert.equal(opening.snapshot.actors["LU-state"].currency, "LUF");
  await gm.call("fork_branch", { branch: "luf-shock", from_node: opening.node_hash });
  for (const branch of ["main", "luf-shock"]) {
    const call = (tool, args = { branch }) => gm.call(tool, args);
    const binding = await call("bind_seat", { branch, seat_id: seatId, operator_id: "fx-verification", operator_type: "caretaker" });
    const seat = new RuntimeMcpClient(url, binding.active_session_token, seatId);
    const periods = [];
    try {
      await seat.connect();
      const entry = (await call("gm_list_delivery_drafts")).filter(row =>
        row.seat_id === seatId && ["invitation", "handover"].includes(row.kind) && row.state === "draft");
      if (entry.length) {
        const versions = entry.map(({ draft_id, version, digest }) => ({ draft_id, version, digest }));
        await call("gm_approve_delivery", { versions });
        await call("gm_deliver", { versions });
      }
      for (const turn of [1, 2]) {
        const p = await call("gm_prepare_round", { branch, seat_ids: [seatId] });
        const round_id = p.round_id;
        const refs = async () => (await call("gm_list_delivery_drafts")).filter(item => item.round_id === round_id &&
          item.kind === "briefing" && item.state === "draft").map(({ draft_id, version, digest }) => ({ draft_id, version, digest }));
        let before = p.monetary.rates.LUF.rate;
        let stale = [];
        if (branch === "luf-shock" && turn === 1) {
          stale = await refs();
          const change = { kind: "exchange_rate", currency: "LUF", before, after: before * 1.25,
            source: "比荷卢可比试算", reason: "卢森堡法郎相对比利时法郎升值 25%（反事实平价调整）", effective_date: "1936-01-01" };
          const review = await call("gm_preview_preparation_amendment", { round_id, change });
          await call("gm_commit_preparation_amendment", { round_id, change, digest: review.digest });
          before = change.after;
        }
        await call("gm_lock_round_base", { round_id });
        if (stale.length) await assert.rejects(call("gm_approve_delivery", { versions: stale }));
        const versions = await refs();
        assert.equal(versions.length, 1);
        await call("gm_approve_delivery", { versions });
        await call("gm_deliver", { versions });
        await call("gm_open_intake", { round_id, deadline: new Date(Date.now() + 60000).toISOString() });
        const deliveries = await call("gm_list_deliveries");
        const packet = deliveries.find(item => item.round_id === round_id && item.kind === "briefing")?.payload.packet;
        assert.equal(packet.monetary.rates.LUF.rate, before);
        assert.equal(packet.population.length, 8);
        await seat.call("seat_submit_decision", { decision: { branch, round_id, seat_id: seatId,
          base_node_hash: packet.base_node_hash, turn, submission_id: branch + "/" + turn, submission_status: "abstained", items: [] } });
        await call("freeze_round");
        const frozen = await call("get_frozen_submissions");
        const result = await call("simulate_turn", { bundle: { ...frozen.anchor, bundle_id: branch + "/" + turn,
          rules_version: "fixed-v1", gm_mode: "human", frozen_submission_hashes: frozen.submissions.map(item => item.content_hash),
          loaded_skills: [], rulings: [], commands: [] }, rules: { demographics: true } });
        assert.equal(result.kind, "valid", result.message);
        const node = await call("commit_turn", { branch, bundle_digest: result.bundle_digest });
        periods.push({ date: node.sim_date, hash: node.node_hash, conservation: result.preview.conservation,
          settlement: result.preview.logistics.settlements, dispatches: result.preview.logistics.dispatches,
          belgianSubsistence: Object.values(node.snapshot.actors).filter(actor => actor.country_id === "BE" && actor.actor_type === "pop")
            .map(actor => ({ id: actor.id, cash: actor.cash, subsistence: actor.l1_satisfaction })) });
      }
      const replay = await call("verify_replay");
      assert.equal(replay.at(-1).node_hash, periods.at(-1).hash);
      results[branch] = { periods, replay };
    } finally {
      await seat.close();
    }
  }
  console.log(JSON.stringify(results, null, 2));
} finally {
  await gm.close();
}
