import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { RuntimeMcpClient, runtimeMcpUrl } from "@worldsim/runtime";
import { beneluxGovernment } from "./government.mjs";

const [phase, url, credentials, branch] = process.argv.slice(2);
if (!["prepare", "finish"].includes(phase) || !url || !credentials || !branch || branch === "main") {
  throw new Error("用法：government-rehearsal.mjs prepare|finish <runtime URL> <凭证文件> <演练分支>");
}
const { host } = JSON.parse(await readFile(credentials, "utf8"));
const gm = new RuntimeMcpClient(runtimeMcpUrl(url), host, "benelux-government-rehearsal");
const evidence = { source: "fixture:benelux-1936-government-rehearsal", status: "estimated" };
const ref = ({ draft_id, version }) => ({ draft_id, version });
const call = (operation, args = { branch }) => gm.call(operation, args);
const publicNode = ({ node_hash, state_hash, sim_date, snapshot }) =>
  ({ node_hash, state_hash, sim_date, tick: snapshot.tick });
const change = (country, date, mode, operations, reason) => ({ country, date, mode, operations, reason, evidence });
const save = value => call("gm_save_government_draft", { branch, change: value });
const preview = draft => call("gm_preview_government_change", ref(draft));

async function apply(value) {
  const draft = await save(value);
  const checked = await preview(draft);
  assert.deepEqual(checked.blockers, []);
  return call("gm_commit_government_change", { ...ref(draft), digest: checked.digest });
}

const ballots = (case_id, step, mode, votes) => ({ kind: "record_step", case_id, step, mode, votes });
const yes = (office, person = office) => ({ office, person, choice: "yes" });
const lookup = country => call("gm_query_government", { branch, country });

async function replayBranch(name) {
  const hashes = await call("verify_replay", { branch: name });
  const { nodes } = await call("query_atlas_timeline", { branch: name });
  assert.deepEqual(hashes.map(item => item.node_hash), nodes.map(item => item.node_hash));
  return nodes.map(({ node_hash, tick, sim_date }, index) => ({ node_hash, tick, sim_date, state_hash: hashes[index].state_hash }));
}

async function prepare(legacy) {
  assert.equal(legacy.length, 3);
  assert.equal(legacy[1].sim_date, "1936-04-01");
  assert.equal(legacy[2].sim_date, "1936-07-01");
  await call("fork_branch", { branch, from_node: legacy[1].node_hash });
  const opening = await call("query_world_slice");
  for (const country of ["BE", "NL", "LU"]) await apply(beneluxGovernment(country, opening.sim_date, opening.snapshot));

  for (const [office, operator] of [["premier", "van-zeeland-human"], ["finance", "gerard-human"]]) {
    await call("bind_seat", { branch, seat_id: "government:BE/" + office, operator_id: operator, operator_type: "human" });
  }
  const nl = await lookup("NL");
  assert.equal(nl.government.appointments["premier-opening"].person, nl.government.appointments["defence-opening"].person);
  const offices = ["premier", "defence"];
  for (const office of offices) {
    await call("bind_seat", { branch, seat_id: "government:NL/" + office, operator_id: "colijn-human", operator_type: "human" });
  }
  const nlEffects = [{ kind: "edit_node", node: "cabinet", name: "内阁议程复核" }];
  await apply(change("NL", "1936-05-10", "procedure", [{ kind: "open_case", id: "cabinet-test", title: "演练内阁议程",
    office: "premier", person: "colijn", procedure: "cabinet-agenda", effects: nlEffects }], "核对兼任与表决资格"));
  const both = await preview(await save(change("NL", "1936-05-10", "procedure", [
    ballots("cabinet-test", "cabinet-vote", "vote", offices.map(office => yes(office, "colijn"))),
  ], "重复计票拦截")));
  assert.match(both.blockers[0].message, /不同任职者/);

  const lu = await lookup("LU");
  assert.equal(lu.government.nodes.finance.name, "财政、社会保障与劳动");
  const luEffects = [{ kind: "edit_node", node: "finance", name: "财政与社会保障" }, {
    kind: "put_node", node: { id: "labour-rehearsal", name: "劳动事务署（演练）", kind: "unit",
      parent: "government", lawful: true, operational: true, evidence },
  }, {
    kind: "put_relation", relation: { id: "labour-delegation", type: "delegates", from: "finance", to: "labour-rehearsal", evidence },
  }];
  await apply(change("LU", "1936-05-12", "procedure", [
    { kind: "open_case", id: "labour-bill", title: "劳动事务承办演练", office: "premier", person: "bech",
      procedure: "ordinary-bill", effects: luEffects },
    ballots("labour-bill", "first-reading", "vote", [yes("chamber-delegate")]),
  ], "登记一读"));
  const waiting = await preview(await save(change("LU", "1936-05-12", "procedure", [
    ballots("labour-bill", "second-reading", "vote", [yes("chamber-delegate")]),
  ], "验证保留二读等待")));
  assert.match(waiting.blockers[0].message, /1936-08-12/);
  const lacking = await preview(await save(change("LU", "1936-05-12", "procedure", [
    ballots("labour-bill", "second-reading", "waive", [yes("chamber-delegate")]),
  ], "验证必须有两机关同意")));
  assert.match(lacking.blockers[0].message, /尚欠/);
  await apply(change("LU", "1936-05-12", "procedure", [
    ballots("labour-bill", "second-reading", "waive", [yes("chamber-delegate"), yes("council-delegate")]),
  ], "两机关同意免二读"));
  await apply({ ...change("LU", "1936-05-12", "enact", luEffects, "实施演练授权"), case_id: "labour-bill" });
  assert.equal((await lookup("LU")).government.relations["labour-delegation"].to, "labour-rehearsal");
  console.log(JSON.stringify({ legacy, branch, browser_next: "选择比利时并办理 1936-06-13 内阁改组",
    netherlands: both.blockers, luxembourg: [...waiting.blockers, ...lacking.blockers] }, null, 2));
}

async function finish(legacy) {
  const government = (await lookup("BE")).government;
  const published = Object.values(government.cases).find(item => item.applied === "1936-06-13");
  assert.ok(published, "需要先在工作台发布 6 月 13 日比利时改组");
  const appointment = office => Object.values(government.appointments).find(item =>
    item.office === office && item.from <= published.applied && (!item.until || item.until > published.applied));
  assert.equal(appointment("premier").person, "van-zeeland");
  const expected = { finance: "亨德里克·德曼", defence: "亨利·德尼", foreign: "保罗-亨利·斯巴克" };
  for (const [office, name] of Object.entries(expected)) assert.equal(government.people[appointment(office).person].name, name);
  const drafts = await call("gm_list_delivery_drafts");
  assert.ok(drafts.some(item => item.kind === "government" && item.seat_id === "government:BE/premier" && item.state === "draft"));
  const { round_id } = await call("gm_prepare_round", { branch, seat_ids: [] });
  await call("gm_lock_round_base", { round_id });
  await call("gm_open_intake", { round_id, deadline: new Date(Date.now() + 600_000).toISOString() });
  await call("freeze_round");
  const { anchor, submissions } = await call("get_frozen_submissions");
  const result = await call("simulate_turn", { bundle: { ...anchor, bundle_id: "government/rehearsal/t2", rules_version: "government-rehearsal",
    gm_mode: "human", loaded_skills: [], frozen_submission_hashes: submissions.map(item => item.content_hash), rulings: [], commands: [] } });
  assert.equal(result.kind, "valid");
  const settled = await call("commit_turn", { branch, bundle_digest: result.bundle_digest });
  assert.equal(settled.sim_date, legacy[2].sim_date);
  assert.equal(settled.snapshot.tick, legacy[2].tick);
  const replay = await replayBranch(branch);
  assert.deepEqual(replay.slice(0, 2), legacy.slice(0, 2));
  assert.equal(replay.at(-1).state_hash, settled.state_hash);
  assert.deepEqual(replay.at(-1), publicNode(settled));
  assert.ok(replay.slice(2, -1).every(item => item.tick === legacy[1].tick));
  console.log(JSON.stringify({ legacy, political_replay: replay,
    new_ministers: expected, notice_waiting_for_gm: true }, null, 2));
}

await gm.connect();
try {
  const legacy = await replayBranch("main");
  await (phase === "prepare" ? prepare(legacy) : finish(legacy));
} finally {
  await gm.close();
}
