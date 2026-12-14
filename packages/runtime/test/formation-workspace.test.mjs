import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { CampaignRuntime, createRuntimeServer, RuntimeMcpClient, runtimeMcpUrl } from "../dist/index.js";
import { openReviewedFixture } from "../../../scenarios/reviewed-fixture.mjs";
import { entries, opening } from "./formation-fixture.mjs";

async function setup(t) {
  const { settings, world } = opening();
  const runtime = new CampaignRuntime(":memory:");
  const host = runtime.initialize(settings, world, "1936-01-01");
  const watch = runtime.grantSpectator(host);
  const tokens = { host, watch };
  for (const id of ["east", "west"]) tokens[id] = runtime.bindSeat(host, "main", id, id, "human").active_session_token;
  const { server, close } = createRuntimeServer(runtime, { observerToken: watch });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port;
  const clients = Object.fromEntries(Object.entries(tokens).map(([id, token]) =>
    [id, new RuntimeMcpClient(runtimeMcpUrl(url), token, "formation-" + id)]));
  t.after(async () => {
    await Promise.all(Object.values(clients).map(client => client.close()));
    await close();
    runtime.close();
  });
  await Promise.all(Object.values(clients).map(client => client.connect()));
  return { gm: clients.host, runtime, host, clients, tokens, url };
}

function draft(base_node_hash, batch = entries()) {
  return { base_node_hash, reason: "按清点单核录", source: "合成档案", entries: batch };
}

test("浏览器与 MCP 共用编制账，模板缺报与实编零分开，批次失败时没有局部写入", async t => {
  const { gm, runtime, host, clients } = await setup(t);
  const tools = (await gm.list()).tools.filter(row => row.name.includes("formation"));
  assert.equal(tools.length, 4);
  for (const client of [clients.east, clients.watch]) {
    assert.deepEqual((await client.list()).tools.filter(row => row.name.includes("formation")).map(row => row.name), ["query_formations"]);
  }
  const start = (await gm.call("round_status")).node_hash;
  const initial = await gm.call("query_formations", { country_id: "A" });
  assert.equal(initial.units.length, 2);
  assert.deepEqual(initial.personnel.map(row => [row.pop_id, row.skill_tier, row.headcount]), [["cohort", "T0", 12]]);
  assert.equal(initial.goods.find(row => row.id === "goods").stock, 6);
  const preview = args => gm.call("gm_preview_formation_change", args);
  for (const [code, mutate] of [
    ["duplicate_attachment", rows => { rows[1].actual.documentId = rows[0].actual.documentId; }],
    ["duplicate_force", rows => { rows[1] = rows[0]; }],
    ["invalid_document", rows => { rows[1].actual.root.children.push(rows[1].actual.root.children[0]); }],
    ["unknown_quantity", rows => { rows[1].actual.root.personnel = { status: "unknown" }; }],
    ["equipment_mismatch", rows => { rows[0].actual.root.equipment.items[0].quantity.value = 5; }],
    ["personnel_mismatch", rows => { rows[1].actual.root.personnel.value = 7; }],
  ]) {
    const batch = entries();
    mutate(batch);
    const blocked = await preview(draft(start, batch));
    assert.equal(blocked.committable, false, code);
    assert.equal(blocked.digest, null);
    assert.ok(blocked.issues.some(issue => issue.code === code && issue.blocking), code);
    assert.equal(runtime.worldView(host, "main").node_hash, start);
  }
});

async function noActions(runtime, host) {
  openReviewedFixture(runtime, host, "main", new Date(Date.now() + 60000).toISOString(), []);
  runtime.freeze(host, "main");
  const { anchor } = runtime.adjudicationInput(host, "main");
  const review = await runtime.previewTurn(host, { ...anchor, bundle_id: "formation-next", rules_version: "dynamic-market-v2",
    frozen_submission_hashes: [], gm_mode: "human", loaded_skills: [], rulings: [], commands: [] });
  assert.equal(review.kind, "valid", JSON.stringify(review).slice(0, 128));
  runtime.commitTurn(host, "main", review.bundle_digest);
  return runtime.worldView(host, "main");
}

test("MCP 上导入、重试、导出、转隶与节点差异同账，独立节点可按原账续推", async t => {
  const { gm, runtime, host } = await setup(t);
  const start = (await gm.call("round_status")).node_hash;
  const preview = args => gm.call("gm_preview_formation_change", args);
  const commit = args => gm.call("gm_commit_formation_change", args);
  const input = draft(start);
  const review = await preview(input);
  assert.equal(review.committable, true, JSON.stringify(review.issues));
  assert.equal(review.issues.filter(issue => issue.code === "unknown_quantity" && !issue.blocking).length, 2);
  const args = { ...input, digest: review.digest };
  await assert.rejects(commit({ ...args, reason: "篡改" }), { code: "ERR_STALE_DRAFT" });
  const first = await commit(args);
  assert.equal(first.state_hash, review.state_hash);
  assert.deepEqual(await commit(args), first);
  assert.equal((await gm.call("read_chronicle", { node_hash: first.node_hash })).amendment.change.reason, input.reason);
  const saved = await gm.call("gm_export_formations");
  assert.equal(saved.entries.length, 2);
  assert.deepEqual(saved.unattached, []);
  const same = draft(first.node_hash, saved.entries);
  const unchanged = await preview(same);
  assert.equal(unchanged.unchanged, true);
  assert.equal((await commit({ ...same, digest: unchanged.digest })).node_hash, first.node_hash);
  const inspect = async query => (await gm.call("query_formations", { force_id: "east", ...query })).units[0];
  const old = await inspect({ province_id: 1 });
  assert.equal(old.actual.rows[0].totals.personnel, 6);
  assert.equal(old.actual.rows[0].totals.equipment.goods, 3);
  assert.equal(old.actual.rows.find(row => row.id === "first").totals.personnel, 4);
  assert.equal(old.actual.rows.find(row => row.id === "second").personnel.value, 0);
  assert.equal(old.ideal.rows[0].totals.personnel_complete, false);
  assert.equal(old.ideal.rows.find(row => row.id === "first").personnel.value, null);
  assert.equal(runtime.worldView(host, "main").snapshot.actors["office/east"].inventory.goods, 7);
  const move = (node_id, parent_id) => ({ force_id: "east", role: "actual", node_id, parent_id });
  const revise = { ...draft(first.node_hash, []), moves: [move("desk", "second")] };
  for (const changes of [[move("first", "desk")], [move("root", "first")], [move("desk", "ghost")]]) {
    assert.equal((await preview({ ...revise, moves: changes })).committable, false);
  }
  const reviewed = await preview(revise);
  const second = await commit({ ...revise, digest: reviewed.digest });
  await assert.rejects(preview(revise), { code: "ERR_STALE_DRAFT" });
  assert.deepEqual(await commit(args), first);
  assert.equal((await gm.call("round_status")).node_hash, second.node_hash);
  const after = await gm.call("query_formations", { force_id: "east", compare_node_hash: first.node_hash });
  assert.deepEqual(after.differences, reviewed.differences);
  assert.deepEqual(after.differences, [{ force_id: "east", role: "actual", node_id: "desk", field: "parent_id", before: "first", after: "second" }]);
  assert.equal(after.units[0].actual.rows.find(row => row.id === "second").totals.personnel, 3);
  assert.deepEqual(await inspect({ node_hash: first.node_hash }), old);
  assert.deepEqual((await gm.call("verify_replay")).map(row => row.node_hash), [start, first.node_hash, second.node_hash]);
  const standalone = new CampaignRuntime(":memory:");
  t.after(() => standalone.close());
  const imported = standalone.importNode(runtime.exportNode(host, "main"));
  assert.deepEqual(standalone.queryFormations(imported, { branch: "main", force_id: "east" }).units, after.units);
  const original = await noActions(runtime, host);
  const resumed = await noActions(standalone, imported);
  assert.equal(original.state_hash, resumed.state_hash);
  assert.equal((await gm.call("verify_replay")).at(-1).state_hash, resumed.state_hash);
});

test("视图按实发单位与当前权限取交集，旁观者、无权席和已撤权席不能读树或导出", async t => {
  const { gm, runtime, host, clients, tokens, url } = await setup(t);
  await assert.rejects(clients.east.call("query_formations"), { code: "ERR_SCOPE" });
  const input = draft((await gm.call("round_status")).node_hash);
  const previous = await gm.call("gm_preview_formation_change", input);
  const plan = runtime.prepareRound(host, "main");
  await assert.rejects(gm.call("gm_commit_formation_change", { ...input, digest: previous.digest }), { code: "ERR_STALE_DRAFT" });
  const result = await gm.call("gm_preview_formation_change", input);
  const first = await gm.call("gm_commit_formation_change", { ...input, digest: result.digest });
  assert.equal(runtime.preparation(host, "main").base_node_hash, first.node_hash);
  runtime.cancelRoundPlan(host, plan.round_id);
  openReviewedFixture(runtime, host, "main", new Date(Date.now() + 60000).toISOString());
  await assert.rejects(gm.call("gm_preview_formation_change", draft(first.node_hash)), { code: "ERR_WORKFLOW" });
  const issued = await clients.east.call("query_formations");
  assert.deepEqual(issued.units.map(unit => unit.id), ["east"]);
  assert.equal(issued.units[0].actual.rows.length, 4);
  assert.equal(issued.units[0].ideal, null);
  assert.doesNotMatch(JSON.stringify(issued), /西区|cohort|合成|未披露|list\/east|模板/u);
  for (const force_id of ["west", "not-there"]) {
    await assert.rejects(clients.east.call("query_formations", { force_id }), { code: "ERR_SCOPE" });
  }
  await assert.rejects(clients.east.call("query_formations", { compare_node_hash: input.base_node_hash }), { code: "ERR_SCOPE" });
  assert.deepEqual((await clients.west.call("query_formations")).units, []);
  const watched = await clients.watch.call("query_formations", { compare_node_hash: input.base_node_hash });
  assert.equal(watched.units.length, 2);
  assert.deepEqual(watched.differences, []);
  assert.doesNotMatch(JSON.stringify(watched), /办事处|登记室|cohort|未披露|合成|模板/u);
  const observe = await fetch(url + "/observe/query_formations", { method: "POST", body: "{}" });
  assert.equal(observe.status, 200);
  assert.deepEqual(await observe.json(), await clients.watch.call("query_formations"));
  for (const token of [tokens.east, tokens.watch]) {
    const response = await fetch(url + "/api/gm_export_formations", { method: "POST", headers: { Authorization: "Bearer " + token }, body: "{}" });
    assert.equal(response.status, 403);
  }
  runtime.restrictSeatViews(host, "east", ["map"]);
  assert.deepEqual((await clients.east.call("query_formations")).units, []);
});

test("631 节点大表按单位与节点分页，父级小计与总体目录不随分页截断", async t => {
  const { gm } = await setup(t);
  const batch = entries();
  const children = batch[0].actual.root.children;
  const empty = children[1];
  for (let i = 1; i <= 627; i++) children.push({ ...empty, nodeId: "extra-" + String(i).padStart(3, "0") });
  const change = draft((await gm.call("round_status")).node_hash, batch);
  const preview = await gm.call("gm_preview_formation_change", change);
  assert.equal(preview.committable, true);
  await gm.call("gm_commit_formation_change", { ...change, digest: preview.digest });
  const summary = await gm.call("query_formations", { detail: false, limit: 1 });
  assert.deepEqual(summary.page, { scope: "units", total: 2, offset: 0, next_offset: 1 });
  assert.equal(summary.personnel[0].headcount, 12);
  assert.equal(summary.units[0].node_count, 631);
  assert.equal(summary.units[0].actual, null);
  const page = offset => gm.call("query_formations", { force_id: "east", offset, limit: 10 });
  const first = await page(0);
  assert.deepEqual(first.page, { scope: "nodes", total: 631, offset: 0, next_offset: 10 });
  assert.equal(first.units[0].actual.rows.length, 10);
  assert.equal(first.units[0].actual.rows[0].totals.personnel, 6);
  assert.equal(first.units[0].actual.rows[0].totals.equipment.goods, 3);
  const last = await page(630);
  assert.equal(last.units[0].actual.rows[0].id, "second");
  assert.equal(last.page.next_offset, null);
});

test("分叉可独立校订模板和实编，历史节点不改写，共享模板禁止同号异义", async t => {
  const { gm } = await setup(t);
  const start = (await gm.call("round_status")).node_hash;
  const change = draft(start);
  const preview = input => gm.call("gm_preview_formation_change", input);
  const commit = async input => gm.call("gm_commit_formation_change", { ...input, digest: (await preview(input)).digest });
  const first = await commit(change);
  await gm.call("fork_branch", { from_node: first.node_hash, branch: "separate" });
  const [entry] = (await gm.call("gm_export_formations", { force_ids: ["east"] })).entries;
  const revised = { ...draft(first.node_hash, [entry]), branch: "separate" };
  entry.ideal.root.name = "东区专用";
  assert.ok((await preview(revised)).issues.some(issue => issue.code === "template_conflict" && issue.blocking));
  entry.ideal.documentId = "new-template";
  entry.actual.root.children[0].personnel.value = 2;
  entry.actual.root.personnel.value = 1;
  entry.actual.root.equipment.items[0].quantity.value = 0;
  entry.actual.root.children[1].equipment.items[0].quantity.value = 1;
  const next = await commit(revised);
  const old = await gm.call("query_formations", { force_id: "east" });
  assert.equal(old.node_hash, first.node_hash);
  assert.equal(old.units[0].ideal.document_id, "model");
  await assert.rejects(gm.call("query_formations", { compare_node_hash: next.node_hash }), { code: "ERR_SCOPE" });
  const branch = await gm.call("query_formations", { branch: "separate", compare_node_hash: first.node_hash, force_id: "east" });
  assert.equal(branch.units[0].actual.rows[0].totals.equipment.goods, 3);
  assert.equal(branch.units[0].actual.rows[0].totals.personnel, 6);
  assert.equal(branch.units[0].ideal.document_id, "new-template");
  assert.equal(branch.differences.filter(row => row.field === "personnel").length, 2);
  assert.equal(branch.differences.filter(row => row.field === "equipment").length, 2);
  assert.equal((await gm.call("verify_replay", { branch: "separate" })).at(-1).node_hash, next.node_hash);
});
