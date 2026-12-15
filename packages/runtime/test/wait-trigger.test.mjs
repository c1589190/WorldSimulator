import { openReviewedFixture } from "../../../scenarios/reviewed-fixture.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { newWorld } from "@worldsim/core";
import { actor, commodity, link, mandate, node, zone } from "../../core/test/fixtures.mjs";
import { CampaignRuntime, RuntimeMcpClient, RuntimeMcpError, createRuntimeServer, runtimeMcpUrl } from "../dist/index.js";

const cutoff = "2026-12-05T12:00:00.000Z";
const seatIds = ["war", "treasury", "rail", "export"];

test("续跑等候须绑定本次运行，保留的旧报告不能使新 GM 提前放行", async t => {
  const dir = mkdtempSync(join(tmpdir(), "wait-report-"));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  writeFileSync(join(dir,"pilot-report.md"), "上一轮");
  const check = async (run_id,status) => {
    writeFileSync(join(dir,"host-run.json"),JSON.stringify({run_id,status}));
    const res = await runWaitCli(["--dir",dir,"--until","pilot-complete","--run-id","new","--timeout-ms","0"]);
    return JSON.parse(res.stdout);
  };
  assert.equal((await check("old","pilot_complete")).reason,"timeout");
  assert.equal((await check("new","running")).reason,"timeout");
  assert.equal((await check("new","pilot_paused")).reason,"pilot_paused");
  const result = await check("new","pilot_complete");
  assert.equal(result.reason,"pilot_complete");
  assert.equal(result.run_id,"new");
});

function world() {
  const state = newWorld();
  for (const id of ["A", "B", "C"]) {
    state.market_zones[id] = zone(id, { fuel: 1 });
    state.nodes[id] = node(id, id);
  }
  state.commodities.fuel = commodity("fuel");
  state.actors.marshal = actor("marshal", "A", { cash: 10, inventory: { fuel: 8.98 } });
  state.actors.finance = actor("finance", "A", { cash: 12, inventory: { fuel: 50 } });
  state.actors.carrier = actor("carrier", "B", { cash: 10 });
  state.actors.supplier = actor("supplier", "C", { inventory: { fuel: 9471 } });
  state.transport_links.track = link("track", "A", "B", "carrier", { transit_delay: 1 });
  state.mandates.pass = mandate("pass", "track", "transit_pass", "carrier");
  state.mandates.ship = mandate("ship", "marshal", "transfer_inventory", "marshal");
  state.mandates.finance = mandate("finance", "finance", "transfer_inventory", "finance");
  return state;
}

function config() {
  const actors = ["marshal", "finance", "carrier", "supplier"];
  const mandates = [["ship"], ["finance"], ["pass"], []];
  return {
    seats: seatIds.map((id, i) => ({
      seat_id: id, tier: 2, actor_ids: [actors[i]], mandate_ids: mandates[i],
    })),
    scopes: seatIds.map((id, i) => ({
      seat_id: id, scope_id: "scope/" + id,
      owned_actor_ids: [actors[i]], allowed_query_views: ["accounts", "mandates"],
      intel_channels: [],
    })),
    spectators_enabled: true,
  };
}

function harness(t) {
  const directory = mkdtempSync(join(tmpdir(), "worldsim-wait-"));
  const dbPath = join(directory, "campaign.sqlite");
  let now = "2026-12-04T12:00:00.000Z";
  const clock = () => new Date(now);
  const runtime = new CampaignRuntime(dbPath, clock);
  t.after(() => {
    runtime.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const host = runtime.initialize(config(), world(), "1936-01-31");
  const tokens = Object.fromEntries(
    seatIds.map(seat => [seat, runtime.bindSeat(host, "main", seat, seat, "human").active_session_token]),
  );
  return { directory, runtime, host, tokens, setNow: value => { now = value; } };
}

function quietOrder(anchor, seat) {
  return {
    ...anchor,
    seat_id: seat,
    submission_id: "sub-" + seat,
    submission_status: "abstained",
    items: [],
  };
}

function runWaitCli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["scenarios/default/wait-trigger.mjs", ...args], {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => { stdout += String(chunk); });
    child.stderr.on("data", chunk => { stderr += String(chunk); });
    child.on("error", reject);
    child.on("close", code => resolve({ code, stdout, stderr }));
  });
}

test("waitForRound 覆盖无轮次、全员提交即时唤醒、截止时间、超时与已冻结状态", async t => {
  const { runtime, host, tokens, setNow } = harness(t);

  const idle = await runtime.waitForRound(host, "main", { timeout_ms: 500 });
  assert.equal(idle.reason, "no_active_round");
  assert.equal(idle.round_id, null);

  const anchor = openReviewedFixture(runtime, host, "main", cutoff);

  const timedOut = await runtime.waitForRound(host, "main", { timeout_ms: 60, poll_interval_ms: 25 });
  assert.equal(timedOut.reason, "timeout");
  assert.equal(timedOut.pending_seats.length, 4);

  const waiter = runtime.waitForRound(host, "main", { timeout_ms: 10_000, poll_interval_ms: 500 });
  await delay(30);
  for (const seat of seatIds) {
    runtime.submit(tokens[seat], quietOrder(anchor, seat));
  }
  const done = await waiter;
  assert.equal(done.reason, "all_submitted");
  assert.equal(done.submitted_count, 4);
  assert.equal(done.total_seats, 4);
  assert.deepEqual(done.pending_seats, []);
  assert.ok(done.waited_ms < 2000);

  runtime.freeze(host, "main");
  const frozen = await runtime.waitForRound(host, "main", { timeout_ms: 500 });
  assert.equal(frozen.reason, "already_frozen");

  await assert.rejects(() => runtime.waitForRound(tokens.war, "main"), err => err?.code === "ERR_AUTHENTICATION");

  const second = harness(t);
  const nextDeadline = "2026-12-06T12:00:00.000Z";
  openReviewedFixture(second.runtime, second.host, "main", nextDeadline);
  const deadlineWait = second.runtime.waitForRound(second.host, "main", { timeout_ms: 5_000, poll_interval_ms: 30 });
  await delay(40);
  second.setNow(nextDeadline);
  const reached = await deadlineWait;
  assert.equal(reached.reason, "deadline_reached");
  assert.equal(reached.pending_seats.length, 4);
});

test("waitForActivityRound 支持全员提交即时唤醒与关闭唤醒", async t => {
  const { runtime, host, tokens } = harness(t);
  const round = runtime.openActivityRound(host, "main", {
    deadline: cutoff,
    seat_ids: seatIds,
    auto_deliver: true,
  });

  const waitSubmit = runtime.waitForActivityRound(host, "main", {
    activity_round_id: round.activity_round_id,
    timeout_ms: 10_000,
    poll_interval_ms: 500,
  });
  await delay(25);
  for (const seat of seatIds) {
    runtime.submitActivity(tokens[seat], {
      activity_round_id: round.activity_round_id,
      branch: "main",
      base_node_hash: round.base_node_hash,
      turn: round.turn,
      seat_id: seat,
      submission_id: "act-" + seat,
      activity_status: "quiet",
      items: [],
    });
  }
  const done = await waitSubmit;
  assert.equal(done.reason, "all_submitted");
  assert.equal(done.submitted_count, 4);
  assert.deepEqual(done.pending_seats, []);
  assert.ok(done.waited_ms < 2000);

  runtime.closeActivityRound(host, "main", { activity_round_id: round.activity_round_id });
  const closed = await runtime.waitForActivityRound(host, "main", {
    activity_round_id: round.activity_round_id,
    timeout_ms: 500,
  });
  assert.equal(closed.reason, "already_closed");
});

test("MCP 与 CLI wait-trigger 端到端测试（decision 与 pilot-complete 模式）", async t => {
  const { directory, runtime, host, tokens } = harness(t);
  const httpServer = createRuntimeServer(runtime);
  await new Promise(resolve => httpServer.server.listen(0, "127.0.0.1", resolve));
  const { port } = httpServer.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const mcpUrl = `${baseUrl}/mcp`;

  // 1) MCP: gm_wait_for_activity_round + gm_wait_for_round + seat ERR_SCOPE
  const gmClient = new RuntimeMcpClient(runtimeMcpUrl(mcpUrl), host, "gm-test");
  const seatClient = new RuntimeMcpClient(runtimeMcpUrl(mcpUrl), tokens.war, "seat-test");
  await gmClient.connect();
  await seatClient.connect();
  try {
    await assert.rejects(
      () => seatClient.call("gm_wait_for_round", { branch: "main" }),
      err => err instanceof RuntimeMcpError,
    );

    const forbiddenRes = await fetch(`${baseUrl}/api/gm_wait_for_round`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokens.war}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ branch: "main" }),
    });
    assert.equal(forbiddenRes.status, 403);
    const forbiddenJson = await forbiddenRes.json();
    assert.equal(forbiddenJson.code, "ERR_SCOPE");
    await assert.rejects(seatClient.call("seat_read_events", { private_note: "席位私信" }));
    const rejected = await gmClient.call("gm_operation_log", { after: 0 });
    const invalid = rejected.filter(row => row.operation === "seat_read_events");
    assert.equal(invalid.length, 1);
    assert.equal(invalid[0].status, "invalid");
    assert.equal(invalid[0].role, "seat");
    assert.equal(invalid[0].seat, "war");
    assert.equal(invalid[0].branch, "main");
    assert.ok(!JSON.stringify(rejected).includes(tokens.war));
    assert.ok(!JSON.stringify(rejected).includes("席位私信"));

    const actRound = runtime.openActivityRound(host, "main", { deadline: cutoff, seat_ids: ["war", "treasury"] });
    const mcpActPromise = gmClient.call("gm_wait_for_activity_round", {
      branch: "main",
      activity_round_id: actRound.activity_round_id,
      timeout_ms: 10_000,
      poll_interval_ms: 500,
    });
    await delay(40);
    for (const seat of ["war", "treasury"]) {
      runtime.submitActivity(tokens[seat], {
        activity_round_id: actRound.activity_round_id,
        branch: "main",
        base_node_hash: actRound.base_node_hash,
        turn: actRound.turn,
        seat_id: seat,
        submission_id: "mcp-act-" + seat,
        activity_status: "quiet",
        items: [],
      });
    }
    const mcpActResult = await mcpActPromise;
    assert.equal(mcpActResult.reason, "all_submitted");
    runtime.closeActivityRound(host, "main", { activity_round_id: actRound.activity_round_id });

    // 2) CLI --url --mode decision
    const anchor = openReviewedFixture(runtime, host, "main", cutoff);
    const cliUrlPromise = runWaitCli([
      "--url", mcpUrl,
      "--token=" + host,
      "--mode", "decision",
      "--timeout-ms", "10000",
      "--poll-ms", "200",
    ]);
    await delay(60);
    for (const seat of seatIds) {
      runtime.submit(tokens[seat], quietOrder(anchor, seat));
    }
    const cliUrlRes = await cliUrlPromise;
    assert.equal(cliUrlRes.code, 0, cliUrlRes.stderr);
    const parsedUrl = JSON.parse(cliUrlRes.stdout.trim());
    assert.equal(parsedUrl.reason, "all_submitted");
    assert.equal(parsedUrl.submitted_count, 4);

    // 3) CLI --dir --until pilot-complete
    const cliDirPromise = runWaitCli([
      "--dir", directory,
      "--until", "pilot-complete",
      "--timeout-ms", "10000",
      "--poll-ms", "100",
    ]);
    await delay(80);
    writeFileSync(join(directory, "pilot-report.md"), "# Pilot Complete\n", "utf8");
    const cliDirRes = await cliDirPromise;
    assert.equal(cliDirRes.code, 0, cliDirRes.stderr);
    const parsedDir = JSON.parse(cliDirRes.stdout.trim());
    assert.equal(parsedDir.reason, "pilot_complete");
    assert.equal(parsedDir.reportReady, true);
  } finally {
    await gmClient.close().catch(() => {});
    await seatClient.close().catch(() => {});
    await httpServer.close();
  }
});

test("主持等待合并问题与阶段进度，重试无丢失，确认后继续等通信", async t => {
  const { runtime, host, tokens, setNow } = harness(t);
  const run_id = "first-run";
  runtime.startHostRun(host, "main", run_id);
  const idle = runtime.waitForHostEvents(host, "main", { run_id, timeout_ms: 1000 });
  const activity = runtime.openActivityRound(host, "main", { seat_ids: ["war"], deadline: cutoff });
  const phase_id = activity.activity_round_id;
  const opened = await idle;
  assert.deepEqual(opened.milestones.map(event => event.kind), ["opened"]);
  await assert.rejects(runtime.waitForHostEvents(tokens.war, "main", { run_id, timeout_ms: 0 }), { code: "ERR_AUTHENTICATION" });
  await assert.rejects(runtime.waitForHostEvents(host, "main", { run_id: "previous", timeout_ms: 0 }), { code: "ERR_STALE_ROUND" });

  const ask = request_id => runtime.askGm(tokens.war, { phase_id, request_id, text: "规则问题", category: "rules" });
  const pending = runtime.waitForHostEvents(host, "main", { run_id, cursor: opened.cursor, timeout_ms: 1000 });
  const original = ask("one");
  assert.equal((await pending).questions[0].question_id, original.question_id);
  assert.equal(ask("one").question_id, original.question_id);
  assert.throws(() => runtime.askGm(tokens.war, { phase_id: "wrong", request_id: "unsaved", text: "规则", category: "rules" }),
    { code: "ERR_STALE_ROUND" });
  runtime.submitActivity(tokens.war, {
    branch: "main", base_node_hash: activity.base_node_hash, turn: activity.turn, activity_round_id: phase_id,
    seat_id: "war", submission_id: "quiet", activity_status: "quiet", items: [],
  });
  const both = await runtime.waitForHostEvents(host, "main", { run_id, cursor: opened.cursor, timeout_ms: 0 });
  assert.equal(both.questions.length, 1);
  assert.deepEqual(both.milestones.map(event => event.kind), ["all_submitted"]);
  const replay = await runtime.waitForHostEvents(host, "main", { run_id, cursor: opened.cursor, timeout_ms: 0 });
  assert.deepEqual(replay, both);
  assert.equal((await runtime.waitForHostEvents(host, "main", { run_id, cursor: both.cursor, timeout_ms: 10 })).reason, "wait_timeout");

  for (let i = 0; i < 10; i++) ask("page-" + i);
  const page = await runtime.waitForHostEvents(host, "main", { run_id, cursor: both.cursor, timeout_ms: 0 });
  assert.equal(page.questions.length, 8);
  assert.equal(page.more_questions, true);
  const concurrent = ask("after-page");
  const next = await runtime.waitForHostEvents(host, "main", { run_id, cursor: page.cursor, timeout_ms: 0 });
  assert.deepEqual(next.questions.map(row => row.question.request_id), ["page-8", "page-9", "after-page"]);
  assert.deepEqual(runtime.seatQuestions(tokens.export), []);
  setNow(cutoff);
  const expired = await runtime.waitForHostEvents(host, "main", { run_id, cursor: next.cursor, timeout_ms: 0 });
  assert.deepEqual(expired.milestones.map(row => row.kind), ["cutoff_reached"]);
  assert.equal((await runtime.waitForHostEvents(host, "main", { run_id, cursor: expired.cursor, timeout_ms: 5 })).reason, "wait_timeout");
  const abort = new AbortController();
  const cancelled = runtime.waitForHostEvents(host, "main", { run_id, cursor: expired.cursor, signal: abort.signal });
  abort.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  runtime.closeActivityRound(host, "main", { activity_round_id: phase_id });
  const decision = openReviewedFixture(runtime, host, "main", "2026-12-06T12:00:00.000Z", ["war"]);
  const progress = await runtime.waitForHostEvents(host, "main", { run_id, cursor: expired.cursor, timeout_ms: 0 });
  assert.deepEqual(progress.milestones.map(row => row.kind), ["closed", "opened"]);
  assert.equal(progress.milestones[1].phase_id, decision.round_id);

  runtime.resolveGmQuestion(host, concurrent.question_id, { request_id: "r", disposition: "answered", text: "答复" });
  runtime.startHostRun(host, "main", "resumed");
  const history = await runtime.waitForHostEvents(host, "main", { run_id: "resumed", cursor: page.cursor, timeout_ms: 0 });
  assert.equal(history.questions.at(-1).question_id, concurrent.question_id);
  assert.ok(history.milestones.every(event => event.phase === "decision"));
  const invalidation = runtime.waitForHostEvents(host, "main", { run_id: "resumed", cursor: history.cursor, timeout_ms: 1000 });
  runtime.cancelRoundPlan(host, decision.round_id);
  assert.deepEqual((await invalidation).milestones.map(event => event.kind), ["invalidated"]);
});

test("本次运行的主持 CLI 忽略旧报告并通过 MCP 拿到两阶段提问", async t => {
  const { directory, runtime, host, tokens } = harness(t);
  const { publishHostRun } = await import("../../../scenarios/default/host-wait.mjs");
  const server = createRuntimeServer(runtime);
  server.server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise(resolve => server.server.once("listening", resolve));
  const mcp = "http://127.0.0.1:" + server.server.address().port + "/mcp";
  writeFileSync(join(directory, "credentials.json"), JSON.stringify({ host }), { mode: 0o600 });
  writeFileSync(join(directory, "pilot-report.md"), "上次的结果");
  await publishHostRun(directory, { run_id: "old", mcp }, { status: "pilot_complete" });
  const common = ["--dir", directory, "--mode", "host", "--run-id", "current", "--timeout-ms", "3000"];
  const wait = async cursor => {
    const result = await runWaitCli([...common, ...(cursor ? ["--cursor", JSON.stringify(cursor)] : [])]);
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const starting = wait();
  runtime.startHostRun(host, "main", "current");
  await publishHostRun(directory, { run_id: "current", mcp }, { status: "running" });
  const activity = runtime.openActivityRound(host, "main", { seat_ids: ["war"], deadline: cutoff });
  const phase = activity.activity_round_id;
  const question = runtime.askGm(tokens.war, { phase_id: phase, request_id: "a", text: "活动问题", category: "rules" });
  const first = await starting;
  assert.equal(first.reason, "host_events");
  assert.equal(first.questions[0].question_id, question.question_id);
  runtime.resolveGmQuestion(host, question.question_id, { request_id: "a", text: "活动答复", disposition: "answered" });
  assert.equal(runtime.seatQuestions(tokens.war)[0].answers[0].text, "活动答复");
  runtime.closeActivityRound(host, "main", { activity_round_id: phase });
  const round = openReviewedFixture(runtime, host, "main", cutoff, ["war"]);
  const formal = runtime.askGm(tokens.war, { phase_id: round.round_id, request_id: "d", text: "正式问题", category: "briefing" });
  const second = await wait(first.cursor);
  assert.equal(second.questions[0].question_id, formal.question_id);
  assert.ok(second.milestones.some(event => event.phase_id === round.round_id));
  await publishHostRun(directory, { run_id: "current", mcp }, { status: "pilot_complete" });
  assert.equal((await wait(second.cursor)).reason, "pilot_complete");
  await publishHostRun(directory, { run_id: "current", mcp }, { status: "pilot_paused" });
  assert.equal((await wait(second.cursor)).reason, "pilot_paused");
  const dead = spawn(process.execPath, ["-e", ""]);
  await new Promise(resolve => dead.once("exit", resolve));
  writeFileSync(join(directory, "host-run.json"), JSON.stringify({ run_id: "current", mcp, status: "running", pid: dead.pid }));
  const exited = await wait(second.cursor);
  assert.equal(exited.reason, "process_exited");
  assert.equal(exited.recovery_needed, true);
  const finalMilestone = { id: round.round_id + "/frozen", kind: "frozen", phase_id: round.round_id, phase: "decision", turn: round.turn };
  writeFileSync(join(directory, "host-run.json"), JSON.stringify({ run_id: "current", mcp: "http://127.0.0.1:1/mcp",
    status: "pilot_complete", pid: dead.pid, milestones: [finalMilestone], question_sequence: second.cursor.question_after + 1,
    cursor: { ...second.cursor, events: [], question_after: 0 } }));
  const recovered = await wait(second.cursor);
  assert.equal(recovered.reason, "pilot_complete");
  assert.equal(recovered.recovery_needed, true);
  assert.deepEqual(recovered.milestones, [finalMilestone]);
  assert.equal(recovered.cursor.question_after, second.cursor.question_after);
  const wrong = await wait({ ...second.cursor, campaign: "sha256:" + "f".repeat(64), question_after: 1000 });
  assert.equal(wrong.recovery_needed, true);
  assert.equal(wrong.cursor.campaign, second.cursor.campaign);
  assert.equal(wrong.cursor.question_after, 0);
  writeFileSync(join(directory, "host-run.json"), JSON.stringify({ run_id: "current", mcp: "http://127.0.0.1:1/mcp",
    status: "pilot_complete", pid: dead.pid, milestones: [finalMilestone], question_sequence: 2 }));
  const legacy = await wait({ ...second.cursor, question_after: 50 });
  assert.equal(legacy.recovery_needed, true);
  assert.equal(legacy.cursor, null);
  runtime.freeze(host, "main", true, true);
  runtime.resolveGmQuestion(host, formal.question_id, { request_id: "late-answer", text: "此答复仅留档", disposition: "answered" });
  assert.deepEqual(runtime.seatModelInbox(tokens.war, round.round_id, 0).questions, []);
  assert.equal(runtime.seatQuestions(tokens.war, 0, round.round_id)[0].answers[0].text, "此答复仅留档");
});

test("旧主持问题只在写运行启动时回填，问题和答复不改写", async t => {
  const { directory, runtime, host, tokens } = harness(t);
  const round = openReviewedFixture(runtime, host, "main", cutoff, ["war"]);
  const initial = runtime.askGm(tokens.war, { phase_id: round.round_id, request_id: "first", text: "旧问题", category: "rules" });
  runtime.resolveGmQuestion(host, initial.question_id, { request_id: "defer", text: "下步处理", disposition: "deferred" });
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(directory, "campaign.sqlite"));
  t.after(() => db.close());
  db.exec("DROP TABLE gm_question_arrivals");
  assert.equal(runtime.gmQuestions(host, "main")[0].answers[0].disposition, "deferred");
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='gm_question_arrivals'").get(), undefined);
  runtime.startHostRun(host, "main", "upgraded");
  const inbox = await runtime.waitForHostEvents(host, "main", { run_id: "upgraded", timeout_ms: 0 });
  assert.equal(inbox.questions[0].sequence, 1);
  assert.equal(inbox.questions[0].question_id, initial.question_id);
  assert.equal(inbox.questions[0].answers[0].text, "下步处理");
});

test("历史待答分页按首次快照的答复高水位稳定续读", async t => {
  const { runtime, host, tokens } = harness(t);
  runtime.startHostRun(host, "main", "history");
  const activity = runtime.openActivityRound(host, "main", { seat_ids: ["war"], deadline: cutoff });
  const questions = Array.from({ length: 9 }, (_, i) => runtime.askGm(tokens.war, {
    phase_id: activity.activity_round_id, request_id: "history-" + i, text: "旧问题", category: "tool",
  }));
  const first = await runtime.waitForHostEvents(host, "main", { run_id: "history", timeout_ms: 0 });
  assert.equal(first.questions.length, 8);
  runtime.resolveGmQuestion(host, questions[8].question_id, {
    request_id: "resolved-after-snapshot", text: "已处理", disposition: "answered",
  });
  const second = await runtime.waitForHostEvents(host, "main", { run_id: "history", cursor: first.cursor, timeout_ms: 0 });
  assert.deepEqual(second.questions.map(question => question.question_id), [questions[8].question_id]);
  assert.equal(second.questions[0].answers[0].disposition, "answered");
});
