import assert from "node:assert/strict";
import { once } from "node:events";
import { performance } from "node:perf_hooks";
import { canonicalStateHash } from "@worldsim/core";
import { CampaignRuntime, RuntimeMcpClient, createRuntimeServer, runtimeMcpUrl } from "@worldsim/runtime";

export async function runComparison(world, date, periods, caseRules, controlRules,
  { monthsPerTurn = 1, rulesVersion = "economy-crises-v1", settings: suppliedSettings, amendment, timeout, includeLedger = false,
    summarize = (preview, date) => ({ ...preview, date }) } = {}) {
  const runtime = new CampaignRuntime(":memory:");
  const settings = { seats: [], scopes: [], spectators_enabled: true, ...suppliedSettings,
    months_per_turn: monthsPerTurn, economy_rules_version: rulesVersion };
  const token = runtime.initialize(settings, world, date);
  const { server, close } = createRuntimeServer(runtime);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const gm = new RuntimeMcpClient(runtimeMcpUrl("http://127.0.0.1:" + server.address().port), token, "economy-crises");
  try {
    await gm.connect();
    const [opening] = await gm.call("list_timeline", {});
    async function settle(branch, rules) {
      const recent = [];
      let amendmentHash;
      await gm.call("fork_branch", { branch, from_node: opening.node_hash });
      for (let month = 1; month <= periods; month++) {
        const { round_id } = await gm.call("gm_prepare_round", { branch, seat_ids: [] });
        if (month === 1 && amendment) {
          const args = { round_id, change: amendment };
          const proposed = await gm.call("gm_preview_preparation_amendment", args);
          await gm.call("gm_commit_preparation_amendment", { ...args, digest: proposed.digest });
          amendmentHash = proposed.state_hash;
        }
        await gm.call("gm_lock_round_base", { round_id });
        await gm.call("gm_open_intake", { round_id, deadline: new Date(Date.now() + 60000).toISOString() });
        await gm.call("freeze_round", { branch });
        const frozen = await gm.call("get_frozen_submissions", { branch });
        const started = performance.now();
        const result = await gm.call("simulate_turn", {
          bundle: { ...frozen.anchor, bundle_id: branch + "/" + month, rules_version: rulesVersion, gm_mode: "human",
            frozen_submission_hashes: [], loaded_skills: [], rulings: [], commands: [] }, rules,
        }, undefined, timeout);
        const settlementMs = performance.now() - started;
        assert.equal(result.kind, "valid", result.message);
        const node = await gm.call("commit_turn", { branch, bundle_digest: result.bundle_digest });
        const expectedDate = new Date(date);
        expectedDate.setUTCMonth(expectedDate.getUTCMonth() + month * monthsPerTurn);
        assert.equal(node.sim_date, expectedDate.toISOString().slice(0, 10));
        const ledger = includeLedger ? await gm.call("query_ledger", { branch, node_hash: node.node_hash }) : undefined;
        recent.push({ node_hash: node.node_hash, state_hash: result.preview.state_hash,
          report: summarize(result.preview, node.sim_date, settlementMs, ledger) });
      }
      const replayStarted = performance.now();
      const replay = await gm.call("verify_replay", { branch }, undefined, timeout);
      if (amendment) assert.equal(replay[1].state_hash, amendmentHash);
      assert.deepEqual(replay.slice(amendment ? 2 : 1).map(row => [row.node_hash, row.state_hash]),
        recent.map(row => [row.node_hash, row.state_hash]));
      return { reports: recent.map(row => row.report), replayMs: performance.now() - replayStarted, amendmentHash };
    }
    const stressed = await settle("stress", caseRules);
    const control = await settle("control", controlRules);
    const reference = await gm.call("verify_replay", { branch: "main" });
    assert.deepEqual(reference.map(row => row.state_hash), [await canonicalStateHash(world)]);
    assert.equal(stressed.amendmentHash, control.amendmentHash);
    return { stressed: stressed.reports, control: control.reports, stressedReplayMs: stressed.replayMs, controlReplayMs: control.replayMs,
      amendmentHash: stressed.amendmentHash };
  } finally {
    await gm.close();
    await close();
    runtime.close();
  }
}
