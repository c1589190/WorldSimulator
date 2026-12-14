import { readHostRun, waitForPilotHost, hostRunIdPattern } from "./host-wait.mjs";
import { existsSync, statSync, watch } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { RuntimeMcpClient, runtimeMcpUrl } from "@worldsim/runtime";

const { values } = parseArgs({
  allowPositionals: false,
  options: {
    url: { type: "string" },
    token: { type: "string" },
    credentials: { type: "string" },
    mode: { type: "string", default: "decision" },
    dir: { type: "string" },
    until: { type: "string", default: "any-milestone" },
    branch: { type: "string", default: "main" },
    "round-id": { type: "string" },
    "run-id": { type: "string" },
    cursor: { type: "string" },
    "after-nodes": { type: "string" },
    "timeout-ms": { type: "string", default: "600000" },
    "poll-ms": { type: "string", default: "1000" },
    pid: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});

if (values.help) {
  process.stdout.write(
    "用法 (方案 A 主持值守): --mode host --dir <pilot-dir> --run-id <id> [--cursor <JSON>]\n" +
    "用法 (MCP 服务端触发器):\n" +
    "  node scenarios/default/wait-trigger.mjs --url http://127.0.0.1:4140/mcp --credentials <credentials.json> [--mode decision|activity] [--branch main] [--round-id <id>] [--timeout-ms 600000] [--poll-ms 1000]\n" +
    "用法 (本地战役目录/Pilot 里程碑触发器):\n" +
    "  续跑时配合 --until pilot-complete --run-id <本次运行编号> 排除旧报告。\n" +
    "  node scenarios/default/wait-trigger.mjs --dir <campaign-dir> [--until all-decisions|all-activity|quarter-committed|pilot-complete|any-milestone] [--branch main] [--after-nodes N] [--pid <pid>] [--timeout-ms 600000] [--poll-ms 1000]\n",
  );
  process.exit(0);
}

function parsePositiveInt(raw, fallback, min, max, label) {
  if (raw === undefined) return fallback;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new Error(`${label} 须为 ${min}..${max} 之间的整数`);
  }
  return num;
}

const timeoutMs = parsePositiveInt(values["timeout-ms"], 600_000, 0, 3_600_000, "--timeout-ms");
const pollMs = parsePositiveInt(values["poll-ms"], 1_000, 25, 10_000, "--poll-ms");

if (Boolean(values.url) === Boolean(values.dir)) {
  process.stderr.write("必须且只能指定 --url 或 --dir 其中之一。使用 --help 查看用法。\n");
  process.exit(2);
}

if (values.mode === "host") {
  if (!values.dir || !hostRunIdPattern.test(values["run-id"] ?? "")) throw new Error("主持值守须指定 --dir 与 --run-id");
  const pid = values.pid === undefined ? undefined : parsePositiveInt(values.pid, undefined, 1, 2_147_483_647, "--pid");
  const cursor = values.cursor === undefined ? undefined : JSON.parse(values.cursor);
  const result = await waitForPilotHost({ dir: values.dir, branch: values.branch, runId: values["run-id"], cursor, pid, timeoutMs });
  process.stdout.write(JSON.stringify(result) + "\n");
} else if (values.url) {
  await runMcpTrigger();
} else {
  await runDirectoryTrigger();
}

async function runMcpTrigger() {
  const mode = values.mode;
  if (mode !== "decision" && mode !== "activity") {
    throw new Error("--mode 须为 decision 或 activity");
  }
  let token = values.token;
  if (!token && values.credentials) {
    const parsed = JSON.parse(await readFile(values.credentials, "utf8"));
    token = parsed?.host;
  }
  if (!token) token = process.env.WORLDSIM_GM_TOKEN;
  if (typeof token !== "string" || !token.trim()) {
    throw new Error("缺少主持凭证，请传入 --token、--credentials 或 WORLDSIM_GM_TOKEN");
  }

  const client = new RuntimeMcpClient(runtimeMcpUrl(values.url), token.trim(), "worldsim-wait-trigger");
  const connectTimeout = Math.max(15_000, Math.min(60_000, timeoutMs + 5_000));
  const callTimeout = Math.max(60_000, timeoutMs + 30_000);
  try {
    await client.connect(AbortSignal.timeout(connectTimeout));
    const toolName = mode === "activity" ? "gm_wait_for_activity_round" : "gm_wait_for_round";
    const args = {
      branch: values.branch,
      timeout_ms: timeoutMs,
      poll_interval_ms: pollMs,
      ...(values["round-id"]
        ? mode === "activity"
          ? { activity_round_id: values["round-id"] }
          : { round_id: values["round-id"] }
        : {}),
    };
    const result = await client.call(toolName, args, AbortSignal.timeout(callTimeout), callTimeout);
    process.stdout.write(JSON.stringify(result) + "\n");
  } finally {
    await client.close();
  }
}

function parseSeatsCount(raw) {
  try {
    const parsed = JSON.parse(String(raw ?? "[]"));
    return Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    return 0;
  }
}

function readSnapshot(dir, branch) {
  const reportPath = join(dir, "pilot-report.md");
  let reportReady = false;
  let reportRevision = null;
  try {
    const stat = statSync(reportPath);
    reportReady = stat.size > 0;
    if (reportReady) reportRevision = [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join("/");
  } catch {
    reportReady = false;
  }

  const dbPath = join(dir, "campaign.sqlite");
  const snap = {
    reportReady, reportRevision,
    nodesCount: 0, lastSettlement: 0,
    latestSimDate: null,
    activityRound: null,
    decisionRound: null,
  };
  if (!existsSync(dbPath)) return snap;

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const nodeStats = db
      .prepare(`SELECT count(*) AS count, max(CASE WHEN json_type(bundle_json, '$.bundle') = 'object' THEN ordinal END) AS settled
        FROM (SELECT bundle_json, row_number() OVER (ORDER BY rowid) AS ordinal FROM timeline_nodes WHERE branch=?)`)
      .get(branch);
    snap.nodesCount = Number(nodeStats?.count ?? 0);
    snap.lastSettlement = Number(nodeStats?.settled ?? 0);
    const latestNode = db
      .prepare("SELECT sim_date FROM timeline_nodes WHERE branch=? ORDER BY rowid DESC LIMIT 1")
      .get(branch);
    snap.latestSimDate = latestNode?.sim_date ? String(latestNode.sim_date) : null;

    const actRow = db
      .prepare("SELECT activity_round_id, turn, state, deadline, seats_json FROM activity_rounds WHERE branch=? ORDER BY rowid DESC LIMIT 1")
      .get(branch);
    if (actRow) {
      const roundId = String(actRow.activity_round_id);
      const total = parseSeatsCount(actRow.seats_json);
      const subRow = db
        .prepare("SELECT count(*) AS count FROM activity_submissions WHERE activity_round_id=?")
        .get(roundId);
      const submitted = Number(subRow?.count ?? 0);
      snap.activityRound = {
        activity_round_id: roundId,
        turn: Number(actRow.turn),
        state: String(actRow.state),
        deadline: String(actRow.deadline),
        submitted,
        total,
        pending: Math.max(0, total - submitted),
      };
    }

    const roundRow = db
      .prepare("SELECT round_id, turn, deadline, frozen_at FROM rounds WHERE branch=? ORDER BY turn DESC LIMIT 1")
      .get(branch);
    if (roundRow) {
      const roundId = String(roundRow.round_id);
      const prepRow = db.prepare("SELECT seats_json FROM round_preparations WHERE round_id=?").get(roundId);
      const total = parseSeatsCount(prepRow?.seats_json);
      const subRow = db.prepare("SELECT count(*) AS count FROM submissions WHERE round_id=?").get(roundId);
      const submitted = Number(subRow?.count ?? 0);
      snap.decisionRound = {
        round_id: roundId,
        turn: Number(roundRow.turn),
        frozen: roundRow.frozen_at !== null,
        deadline: String(roundRow.deadline),
        submitted,
        total,
        pending: Math.max(0, total - submitted),
      };
    }
  } catch {
    return snap;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error on transient SQLite lock.
    }
  }
  return snap;
}

function processExited(pid) {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH";
  }
}

async function runDirectoryTrigger() {
  const dir = values.dir;
  const branch = values.branch;
  const until = values.until;
  const expectedRun = values["run-id"];
  if (expectedRun !== undefined && (until !== "pilot-complete" || !hostRunIdPattern.test(expectedRun)))
    throw new Error("指定运行编号时请使用 --until pilot-complete 或 --mode host");
  const validUntil = new Set(["all-decisions", "all-activity", "quarter-committed", "pilot-complete", "any-milestone"]);
  if (!validUntil.has(until)) {
    throw new Error("--until 须为 all-decisions|all-activity|quarter-committed|pilot-complete|any-milestone");
  }
  const pid = values.pid !== undefined ? parsePositiveInt(values.pid, undefined, 1, 2_147_483_647, "--pid") : undefined;
  const startedAt = Date.now();
  const baseline = readSnapshot(dir, branch);
  const baselineRun = readHostRun(dir);
  const baselineNodes = values["after-nodes"] !== undefined
    ? parsePositiveInt(values["after-nodes"], 0, 0, 1_000_000, "--after-nodes")
    : baseline.nodesCount;
  const baselineActDoneKey = baseline.activityRound &&
    (baseline.activityRound.state === "closed" || (baseline.activityRound.total > 0 && baseline.activityRound.pending === 0))
    ? baseline.activityRound.activity_round_id
    : null;
  const baselineDecDoneKey = baseline.decisionRound &&
    (baseline.decisionRound.frozen || (baseline.decisionRound.total > 0 && baseline.decisionRound.pending === 0))
    ? baseline.decisionRound.round_id
    : null;

  const evaluate = () => {
    const snap = readSnapshot(dir, branch);
    const waited_ms = Date.now() - startedAt;
    const nowMs = Date.now();

    const makeResult = reason => ({ reason, waited_ms, dir, branch, until, ...snap });

    if (until === "pilot-complete") {
      const run = readHostRun(dir);
      // A prior pilot report remains available while the new run is preparing.
      if (!expectedRun || run?.run_id === expectedRun) {
        if (run?.status === "pilot_paused") return makeResult("pilot_paused");
        if (snap.reportReady && (!run || run.status === "pilot_complete"))
          return { ...makeResult("pilot_complete"), ...(run && { run_id:run.run_id }) };
      }
    }
    if (until === "quarter-committed" && snap.lastSettlement > baselineNodes) return makeResult("quarter_committed");
    if (until === "all-decisions" && snap.decisionRound) {
      if (snap.decisionRound.frozen) return makeResult("already_frozen");
      if (snap.decisionRound.total > 0 && snap.decisionRound.pending === 0) return makeResult("all_submitted");
      if (Date.parse(snap.decisionRound.deadline) <= nowMs) return makeResult("deadline_reached");
    }
    if (until === "all-activity" && snap.activityRound) {
      if (snap.activityRound.state === "closed") return makeResult("already_closed");
      if (snap.activityRound.total > 0 && snap.activityRound.pending === 0) return makeResult("all_submitted");
      if (Date.parse(snap.activityRound.deadline) <= nowMs) return makeResult("deadline_reached");
    }
    if (until === "any-milestone") {
      const currentRun = readHostRun(dir);
      if (currentRun?.status === "pilot_complete" &&
          (baselineRun?.run_id !== currentRun.run_id || baselineRun?.status === "running")) return makeResult("pilot_complete");
      if (snap.reportReady && snap.reportRevision !== baseline.reportRevision &&
          (!currentRun || currentRun.status === "pilot_complete")) return makeResult("pilot_complete");
      if (snap.lastSettlement > baselineNodes) return makeResult("quarter_committed");
      if (snap.nodesCount > baselineNodes) return makeResult("timeline_changed");
      if (
        snap.activityRound &&
        snap.activityRound.activity_round_id !== baselineActDoneKey &&
        (snap.activityRound.state === "closed" || (snap.activityRound.total > 0 && snap.activityRound.pending === 0))
      ) {
        return makeResult(snap.activityRound.state === "closed" ? "activity_closed" : "activity_all_submitted");
      }
      if (
        snap.decisionRound &&
        snap.decisionRound.round_id !== baselineDecDoneKey &&
        (snap.decisionRound.frozen || (snap.decisionRound.total > 0 && snap.decisionRound.pending === 0))
      ) {
        return makeResult(snap.decisionRound.frozen ? "decision_frozen" : "decision_all_submitted");
      }
    }
    if (processExited(pid)) return makeResult("process_exited");
    if (waited_ms >= timeoutMs) return makeResult("timeout");
    return null;
  };

  const immediate = evaluate();
  if (immediate) {
    process.stdout.write(JSON.stringify(immediate) + "\n");
    return;
  }

  const result = await new Promise(resolve => {
    let settled = false;
    let watcher;
    let timer;
    let poller;

    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      if (poller !== undefined) clearInterval(poller);
      try {
        watcher?.close();
      } catch {
        // Ignore fs.watch close failures.
      }
    };

    const check = () => {
      if (settled) return;
      if (!watcher && existsSync(dir)) {
        try {
          watcher = watch(dir, () => check());
          watcher.on("error", () => {
            try {
              watcher?.close();
            } catch {}
            watcher = undefined;
          });
        } catch {
          watcher = undefined;
        }
      }
      const next = evaluate();
      if (next) {
        settled = true;
        cleanup();
        resolve(next);
      }
    };

    if (existsSync(dir)) {
      try {
        watcher = watch(dir, () => check());
        watcher.on("error", () => {
          try {
            watcher?.close();
          } catch {}
          watcher = undefined;
        });
      } catch {
        watcher = undefined;
      }
    }
    poller = setInterval(check, pollMs);
    timer = setTimeout(check, Math.max(1, timeoutMs));
  });

  process.stdout.write(JSON.stringify(result) + "\n");
}
