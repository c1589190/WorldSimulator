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
      "--token", host,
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
