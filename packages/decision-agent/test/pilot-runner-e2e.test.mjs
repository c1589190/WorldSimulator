import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const tempDirs = [];

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

test("Scheme A reads the default local LLM connection without provider flags or variables", async () => {
  const cwd = makeTempDir("ws-pilot-llm-config-");
  mkdirSync(join(cwd, ".local"));
  writeFileSync(join(cwd, ".local/key.txt"), "fixture-key\n", { mode: 0o600 });
  let request;
  const relay = createServer((req, res) => {
    request = { path: req.url, authorization: req.headers.authorization };
    res.writeHead(401).end();
  });
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  try {
    writeFileSync(join(cwd, ".local/llm.json"), JSON.stringify({
      version: 1,
      base_url: `http://127.0.0.1:${relay.address().port}/v1`,
      api_key_file: "key.txt",
    }));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("WORLDSIM_")));
    await assert.rejects(execFileAsync(process.execPath, [join(repoRoot, "scenarios/default/pilot-runner.mjs")], { cwd, env }),
      /中转站连通性预检失败: HTTP 401/u);
    assert.deepEqual(request, { path: "/v1/models", authorization: "Bearer fixture-key" });
    assert.equal(existsSync(join(cwd, ".local/pilot-1936")), false);
  } finally {
    await new Promise(resolveClose => relay.close(resolveClose));
  }
});

test("Scheme A preserves an unfrozen round on multiple invalid model responses and defaults only with host override", async () => {
  const dir = makeTempDir("ws-pilot-freeze-guard-");
  let modelRequests = 0;
  const relay = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url.endsWith("/models")) return res.end(JSON.stringify({ data: [] }));
    modelRequests++;
    req.resume();
    res.end(JSON.stringify({ choices: [{ message: { content: "{}" } }] }));
  });
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  const configPath = join(dir, "llm.json");
  writeFileSync(join(dir, "key.txt"), "fixture-key\n", { mode: 0o600 });
  writeFileSync(configPath, JSON.stringify({ version: 1, base_url: `http://127.0.0.1:${relay.address().port}/v1`,
    api_key_file: "key.txt", model: "mock", api_format: "chat_completions", stream: false }));
  const args = ["scenarios/default/pilot-runner.mjs", "--dir", dir, "--llm-config", configPath, "--countries", "DE,GB",
    "--rounds", "1", "--no-activity-round", "--no-ooc-feedback", "--gm-mode", "deterministic", "--mail-tail-ms", "0"];
  const options = { cwd: repoRoot, env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("WORLDSIM_"))) };
  try {
    await assert.rejects(execFileAsync(process.execPath, args, options), /正式收单暂停冻结：2\/2/u);
    assert.equal(modelRequests, 4);
    const read = db => {
      const sqlite = new DatabaseSync(join(dir, "campaign.sqlite"), { readOnly: true });
      try { return db(sqlite); } finally { sqlite.close(); }
    };
    const pending = read(db => db.prepare("SELECT deadline, frozen_at FROM rounds").get());
    assert.equal(pending.frozen_at, null);
    assert.equal(read(db => db.prepare("SELECT count(*) AS n FROM phase_cutoffs").get().n), 0);
    const attempts = readFileSync(join(dir, "seat-attempts.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
    assert.deepEqual(attempts.map(row => [row.attempt, row.failure.stage, row.failure.category]),
      [[1, "model", "schema_invalid"], [1, "model", "schema_invalid"]]);
    await execFileAsync(process.execPath, [...args, "--resume", "--allow-offline-defaults"], options);
    const receipts = read(db => db.prepare("SELECT receipt_json FROM factual_receipts WHERE audience LIKE 'seat/%'").all());
    assert.equal(receipts.length, 2);
    for (const { receipt_json } of receipts) {
      const receipt = JSON.parse(receipt_json);
      assert.equal(receipt.submission_status, "offline_default");
      assert.deepEqual(receipt.submission_failure, { stage: "model", category: "schema_invalid" });
    }
  } finally {
    await new Promise(resolveClose => relay.close(resolveClose));
  }
});

test("Scheme A runs one two-month mock round with mixed models and supports wait-trigger and --serve-only", async () => {
  const dir = makeTempDir("ws-pilot-e2e-");
  const configPath = join(dir, "llm.json");
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    base_url: "http://127.0.0.1:1",
    api_key_file: "missing-key.txt",
    profiles_file: relative(dir, join(repoRoot, "scenarios/default/pilot-profiles.example.json")),
  }));
  const { stdout } = await execFileAsync(
    process.execPath,
    [
      "scenarios/default/pilot-runner.mjs",
      "--mock-llm",
      "--countries",
      "DE,GB",
      "--rounds",
      "1",
      "--months-per-turn",
      "2",
      "--llm-config",
      configPath,
      "--include-political-seats",
      "major",
      "--max-political-per-country",
      "1",
      "--dir",
      dir,
    ],
    { cwd: repoRoot, maxBuffer: 10 * 1024 * 1024 },
  );

  const summary = JSON.parse(stdout);
  assert.equal(summary.ok, true);
  assert.deepEqual(summary.countries, ["DE", "GB"]);
  assert.equal(summary.quarters.length, 1);
  assert.equal(summary.quarters[0].sim_date, "1936-03-01");
  assert.equal(summary.quarters[0].months_closed, 2);
  assert.equal(summary.quarters[0].activity_round.participants, 4);
  assert.equal(summary.quarters[0].activity_round.active_seats, 4);
  assert.equal(summary.quarters[0].submitted_seats, 2);
  assert.equal(summary.quarters[0].translated_commands, 2);
  assert.equal(summary.quarters[0].unmapped_orders, 2);
  const gmMetrics = readFileSync(join(dir, "seat-request-metrics.jsonl"), "utf8")
    .trim().split("\n").map(JSON.parse).filter(row => row.role === "gm" && row.phase === "translation");
  assert.equal(gmMetrics.length, 2);
  assert.ok(gmMetrics.every(row => row.turn === 1 && row.outcome === "completed" && row.request_id));
  assert.doesNotMatch(JSON.stringify(gmMetrics), /raw_order|api_key|content|base_url/);
  assert.ok(existsSync(join(dir, "pilot-report.md")));
  assert.ok(readFileSync(join(dir, "pilot-report.md"), "utf8").includes("1936 默认世界多代理实跑报告"));

  const { stdout: waitStdout } = await execFileAsync(
    process.execPath,
    ["scenarios/default/wait-trigger.mjs", "--dir", dir, "--until", "pilot-complete", "--timeout-ms", "5000"],
    { cwd: repoRoot },
  );
  const waitJson = JSON.parse(waitStdout.trim());
  assert.equal(waitJson.reason, "pilot_complete");
  assert.equal(waitJson.reportReady, true);
  assert.equal(waitJson.nodesCount, 2);

  const child = spawn(
    process.execPath,
    ["scenarios/default/pilot-runner.mjs", "--serve-only", "--llm-config", join(dir, "missing-config.json"), "--dir", dir, "--port", "0"],
    { cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"] },
  );
  let serveOut = "";
  let serveErr = "";
  child.stderr.on("data", chunk => { serveErr += chunk.toString("utf8"); });
  try {
    const startup = await new Promise((resolveStart, rejectStart) => {
      const timer = setTimeout(() => rejectStart(new Error(`--serve-only startup timeout: ${serveOut} ${serveErr}`)), 10_000);
      child.stdout.on("data", chunk => {
        serveOut += chunk.toString("utf8");
        const jsonLine = serveOut.split(/\r?\n/u).find(line => line.trim().startsWith("{"));
        if (jsonLine) {
          clearTimeout(timer);
          resolveStart(JSON.parse(jsonLine));
        }
      });
      child.once("exit", code => {
        clearTimeout(timer);
        rejectStart(new Error(`--serve-only exited early (${code}): ${serveErr}`));
      });
    });

    assert.equal(startup.ok, true);
    assert.equal(startup.mode, "serve-only");
    assert.notEqual(new URL(startup.runtime).port, "4140");

    const seatsRes = await fetch(`${startup.runtime}/observe/agent-context/seats`);
    assert.equal(seatsRes.status, 200);
    const seatsJson = await seatsRes.json();
    assert.equal(seatsJson.available, true);
    assert.ok(seatsJson.seats.includes("government:DE/DE/head"));

    const statusRes = await fetch(`${startup.runtime}/observe/round_status`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ branch: "main" }),
    });
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.branch, "main");
    assert.equal(statusJson.sim_date, "1936-03-01");
  } finally {
    child.kill("SIGTERM");
    const exitCode = await new Promise(resolveExit => child.once("exit", resolveExit));
    assert.equal(exitCode, 0);
  }
});
