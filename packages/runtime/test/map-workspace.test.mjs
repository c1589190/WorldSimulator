import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { CampaignRuntime, RuntimeMcpClient, createRuntimeServer, runtimeMcpUrl } from "../dist/index.js";
import { mapFixture } from "../../core/test/map-fixture.mjs";

const mount = substrate => ({ substrate, substrate_id: "fixture-map" });
const settings = topology => ({
  topology, spectators_enabled: true,
  seats: [{ seat_id: "carrier", tier: 2, actor_ids: ["carrier"], mandate_ids: ["pass"] }],
  scopes: [{ scope_id: "carrier", seat_id: "carrier", owned_actor_ids: ["carrier"], allowed_query_views: ["map"], intel_channels: [] }],
});
const selected = (...province_ids) => ({ kind: "provinces", province_ids });
const refs = ({ draft_id, version }) => ({ draft_id, version });
const reason = "试修市场区与航线";
const evidence = "测试底图与叠层对账";

async function idleTurn(runtime, host, branch) {
  const { round_id } = runtime.prepareRound(host, branch, []);
  runtime.lockRoundBase(host, round_id);
  runtime.openIntake(host, round_id, new Date(Date.now() + 60000).toISOString());
  runtime.freeze(host, branch);
  const { anchor } = runtime.adjudicationInput(host, branch);
  const preview = await runtime.previewTurn(host, { ...anchor, bundle_id: branch + "/test-map", gm_mode: "human",
    rules_version: "test", frozen_submission_hashes: [], loaded_skills: [], rulings: [], commands: [] });
  assert.equal(preview.kind, "valid", JSON.stringify(preview).slice(0, 200));
  return runtime.commitTurn(host, branch, preview.bundle_digest);
}

test("地图 MCP 假定最小披露，草稿审签原子写入，陆海拓扑按祖先重放并随分支撤回", async t => {
  const { world, topology, substrate } = mapFixture();
  const dir = mkdtempSync(join(tmpdir(), "worldsim-map-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, "map.sqlite");
  const seed = new CampaignRuntime(filename);
  const host = seed.initialize(settings(topology), world, "1936-01-01");
  const begin = seed.worldView(host, "main").node_hash;
  seed.close();
  const legacy = new DatabaseSync(filename);
  legacy.exec("DROP TABLE map_changes; DROP TABLE map_drafts");
  legacy.close();

  const runtime = new CampaignRuntime(filename, undefined, undefined, mount(substrate));
  const spectator = runtime.grantSpectator(host);
  const seat = runtime.bindSeat(host, "main", "carrier", "test", "human").active_session_token;
  const { server, close } = createRuntimeServer(runtime);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  const gm = new RuntimeMcpClient(runtimeMcpUrl(base), host, "maps-test");
  const watch = new RuntimeMcpClient(runtimeMcpUrl(base), spectator, "maps-watch");
  try {
    await gm.connect();
    await watch.connect();
    const tools = (await gm.list()).tools.filter(row => /^gm_(?:map_|query_map_|audit_map_|find_map_|save_map_|list_map_|get_map_|cancel_map_|preview_map_|commit_map_|export_map_)/u.test(row.name));
    assert.equal(tools.length, 11);
    assert.ok(!(await watch.list()).tools.some(row => tools.some(tool => row.name === tool.name)));
    for (const token of [spectator, seat]) {
      const response = await fetch(base + "/api/gm_map_summary", { method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: "{}" });
      assert.equal(response.status, 403);
      assert.equal((await response.json()).code, "ERR_SCOPE");
    }
    const summary = await gm.call("gm_map_summary", {});
    assert.equal(summary.province_count, 4);
    assert.equal(summary.markets.find(row => row.id === "A-West").units, 1);
    assert.equal(summary.defects.link_path_integrity, 1);
    const page = await gm.call("gm_query_map_region", { country_id: "A", limit: 1 });
    assert.deepEqual(page.provinces.map(row => row.id), [1]);
    assert.equal(page.next_cursor, 1);
    assert.deepEqual((await gm.call("gm_query_map_region", { country_id: "A", cursor: page.next_cursor })).provinces.map(row => row.id), [5]);
    const nearby = await gm.call("gm_query_map_region", { country_id: "A", unassigned_near_hops: 1 });
    assert.deepEqual(nearby.provinces.map(row => [row.id, row.distance]), [[4, 1]]);
    assert.equal((await gm.call("gm_audit_map_topology", { kinds: ["split_states"] })).findings[0].severity, "warning");
    assert.deepEqual((await gm.call("gm_find_map_path", { from: { province_id: 1 }, to: { province_id: 2 }, mode: "maritime" })).province_chain,
      [1, 10, 3, 2]);

    const first = await gm.call("gm_save_map_draft", { reason, evidence, operations: [{ kind: "unassign_provinces", selector: selected(1) }] });
    const blocked = await gm.call("gm_preview_map_change", refs(first));
    assert.equal(blocked.committable, false);
    assert.equal(blocked.blockers[0].code, "ERR_MAP_ENTITY_ANCHORED");
    assert.equal(blocked.blockers[0].op_index, 0);
    const edits = [
      { kind: "assign_provinces", selector: selected(4), owner_id: "A", market_zone_id: "A-West" },
      { kind: "bind_transport_link", link_id: "route", auto_route: { mode: "maritime" } },
    ];
    const saved = await gm.call("gm_save_map_draft", { reason, evidence, operations: edits, previous: refs(first) });
    assert.equal(saved.version, 2);
    assert.equal((await gm.call("gm_get_map_draft", refs(first))).state, "superseded");
    assert.equal((await gm.call("gm_list_map_drafts", {})).drafts[0].operations_count, 2);
    const spare = await gm.call("gm_save_map_draft", { reason, evidence, operations: [edits[0]] });
    const obsolete = await gm.call("gm_preview_map_change", refs(spare));
    assert.equal(obsolete.committable, true);
    const cancellable = await gm.call("gm_save_map_draft", { reason, evidence, operations: [edits[0]] });
    assert.equal((await gm.call("gm_cancel_map_draft", refs(cancellable))).state, "cancelled");
    assert.equal(runtime.worldView(host, "main").node_hash, begin);
    const oldReview = await gm.call("gm_preview_map_change", refs(saved));
    const plan = runtime.prepareRound(host, "main", []);
    await assert.rejects(() => gm.call("gm_commit_map_change", { ...refs(saved), digest: oldReview.digest }), { code: "ERR_STALE_DRAFT" });
    const review = await gm.call("gm_preview_map_change", refs(saved));
    assert.equal(review.committable, true);
    assert.equal(review.void_round.round_id, plan.round_id);
    assert.deepEqual(review.diff_summary.passages[0].after.blocker, { reason: "province", province_id: 3 });
    assert.ok(review.topology_delta.provinces.some(row => row.id === 10 && row.kind === "sea"));
    await gm.call("fork_branch", { branch: "sibling", from_node: begin });
    const secondConnection = new CampaignRuntime(filename, undefined, undefined, mount(substrate));
    try {
      const commit = { ...refs(saved), digest: review.digest };
      const committed = await gm.call("gm_commit_map_change", commit);
      assert.deepEqual(secondConnection.commitMapChange(host, refs(saved), review.digest), committed);
      assert.throws(() => runtime.lockRoundBase(host, plan.round_id), { code: "ERR_STALE_ROUND" });
      await assert.rejects(() => gm.call("gm_commit_map_change", { ...refs(spare), digest: obsolete.digest }), { code: "ERR_STALE_DRAFT" });
      assert.equal((await gm.call("gm_get_map_draft", refs(spare))).state, "draft");
      const chronicle = await gm.call("read_chronicle", { node_hash: committed.node_hash });
      assert.equal(chronicle.map_change.digest, review.digest);
      assert.equal(chronicle.receipts.host.kind, "map_change");
      assert.equal(committed.tick, 0);
      const main = await gm.call("gm_export_map_overlay", {});
      const sibling = await gm.call("gm_export_map_overlay", { branch: "sibling" });
      assert.equal(main.province_controls["4"].owner_id, "A");
      assert.deepEqual(main.topology.provinces.find(row => row.id === 10).neighbor_ids, [1, 3]);
      assert.ok(!sibling.topology.provinces.some(row => row.id === 10 || row.id === 4));
      assert.equal(sibling.province_controls["4"], undefined);
      const filtered = await gm.call("gm_export_map_overlay", { country_ids: ["A"] });
      assert.ok(filtered.territory.find(row => row.id === 4).neighbors.includes(3), "部分导出保留境外边界邻接");
      await gm.call("fork_branch", { branch: "descendant", from_node: committed.node_hash });
      const next = await idleTurn(runtime, host, "descendant");
      const withoutSubstrate = new CampaignRuntime(filename);
      try {
        assert.deepEqual((await withoutSubstrate.replay(host, "descendant")).map(row => row.node_hash), [begin, committed.node_hash, next.node_hash]);
        assert.equal(withoutSubstrate.mapSummary(host, { branch: "descendant" }).coverage, "campaign");
        assert.throws(() => withoutSubstrate.queryMapRegion(host, { branch: "descendant", country_id: "A", unassigned_near_hops: 1, limit: 3 }),
          { code: "ERR_MAP_SUBSTRATE_REQUIRED" });
      } finally { withoutSubstrate.close(); }
      await gm.call("undo_turn", {});
      assert.equal(runtime.worldView(host, "main").node_hash, begin);
      assert.ok(!(await gm.call("gm_export_map_overlay", {})).topology.provinces.some(row => row.id === 10));
      assert.deepEqual((await gm.call("verify_replay", { branch: "descendant" })).map(row => row.node_hash), [begin, committed.node_hash, next.node_hash]);
      assert.deepEqual(await gm.call("gm_commit_map_change", commit), committed, "撤回后重试返回原回执，不重新发布");
      assert.equal(runtime.worldView(host, "main").node_hash, begin);
    } finally { secondConnection.close(); }
  } finally {
    await watch.close();
    await gm.close();
    await close();
    runtime.close();
  }
});

test("挂载底图不匹配时地图工具拒绝使用其几何", t => {
  const { world, topology, substrate } = mapFixture();
  const runtime = new CampaignRuntime(":memory:", undefined, undefined, { substrate, substrate_id: "different" });
  t.after(() => runtime.close());
  const host = runtime.initialize(settings(topology), world, "1936-01-01");
  assert.throws(() => runtime.mapSummary(host, { branch: "main" }), { code: "ERR_MAP_SUBSTRATE_REQUIRED" });
  assert.equal(runtime.worldView(host, "main").snapshot.overlay.substrate_id, "fixture-map");
});
