// 在隔离目录用修复前的源码实际签发一月，随后以当前运行时打开同一 SQLite 文件。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { simulateTurn } from "@worldsim/core";
import { CampaignRuntime } from "@worldsim/runtime";
import { financingOpening } from "./b07-financing.mjs";
import { openReviewedFixture } from "../reviewed-fixture.mjs";

const revision = "515935d86f55e823b17b752c76431252c843a106";
const root = fileURLToPath(new URL("../../", import.meta.url));
const local = join(root, ".local", "b07");
mkdirSync(local, { recursive: true });
const dir = mkdtempSync(join(local, "compat-"));
const packages = ["core", "runtime"].flatMap(p => ["src", "tsconfig.json", "package.json"].map(path => "packages/" + p + "/" + path));
const input = execFileSync("git", ["archive", revision, ...packages, "tsconfig.base.json"], { cwd: root, maxBuffer: 8 << 20 });
execFileSync("tar", ["-xf", "-"], { cwd: dir, input });
const modules = join(dir, "node_modules", "@worldsim");
mkdirSync(modules, { recursive: true });
symlinkSync(join(dir, "packages", "core"), join(modules, "core"), "dir");
execFileSync(process.execPath, [join(root, "node_modules", "typescript", "bin", "tsc"), "-b", "packages/runtime"],
  { cwd: dir, stdio: "inherit" });
const prior = pkg => import(pathToFileURL(join(dir, "packages", pkg, "dist", "index.js")).href);
const { CampaignRuntime: PriorRuntime } = await prior("runtime");
const { compactWorld, simulateTurn: priorTurn } = await prior("core");
const path = join(dir, "campaign.sqlite");
const branch = "main";
const rules = "dynamic-market-v2";
const options = { economy_version: rules, start_date: "1936-01-01", months: 1 };
const tiny = financingOpening({ ceiling: 100, need: 0.004 });
const legacy = await priorTurn(tiny, options);
const revised = await simulateTurn(tiny, options);
assert.equal(legacy.snapshot.fiscal_reports[0].bonds_unsubscribed, 0.004);
assert.equal(revised.snapshot.fiscal_reports[0].bonds_unsubscribed, 0);
assert.equal(revised.snapshot.fiscal_reports[0].bonds_ceiling_blocked, undefined);
assert.equal(revised.snapshot.fiscal_reports[0].fiscal_shortfall, 0.004);
assert.deepEqual(legacy.journal, revised.journal);
assert.deepEqual(legacy, await simulateTurn(tiny, { ...options, sovereign_accounting_version: 2 }));

const before = new PriorRuntime(path);
const host = before.initialize({ seats: [], scopes: [], spectators_enabled: false, months_per_turn: 1, economy_rules_version: rules },
  compactWorld(financingOpening({ ceiling: 0 })), "1936-01-01");

const next = runtime => {
  const anchor = openReviewedFixture(runtime, host, branch, "2099-01-01T00:00:00.000Z", []);
  runtime.freeze(host, branch);
  return { ...anchor, bundle_id: "fiscal-" + anchor.turn, rules_version: rules,
    gm_mode: "human", frozen_submission_hashes: [], loaded_skills: [], rulings: [], commands: [] };
};
async function trial(runtime, bundle) {
  const result = await runtime.previewTurn(host, bundle);
  assert.equal(result.kind, "valid", result.message);
  return result;
}

async function issueOld() {
  try {
    const approved = await trial(before, next(before));
    const node = before.commitTurn(host, branch, approved.bundle_digest);
    assert.equal(node.snapshot.fiscal_reports[0].bonds_unsubscribed, 60);
    const pending = next(before);
    return { node, pending, stale: await trial(before, pending) };
  } finally {
    before.close();
  }
}

const { node, pending, stale } = await issueOld();
const db = new DatabaseSync(path, { readOnly: true });
const read = n => db.prepare("SELECT preview_json, replay_input_json FROM timeline_nodes WHERE node_hash=?").get(n.node_hash);
const original = read(node);
assert.equal(JSON.parse(original.replay_input_json).sovereign_accounting_version, 2);
const after = new CampaignRuntime(path);
try {
  assert.equal((await after.replay(host, branch)).at(-1).state_hash, node.state_hash);
  assert.throws(() => after.commitTurn(host, branch, stale.bundle_digest), { code: "ERR_STALE_DRAFT" });
  const approved = await trial(after, pending);
  const current = after.commitTurn(host, branch, approved.bundle_digest);
  assert.equal(current.snapshot.fiscal_reports[0].bonds_unsubscribed, 0);
  assert.equal(current.snapshot.fiscal_reports[0].bonds_ceiling_blocked, 60);
  assert.equal(JSON.parse(read(current).replay_input_json).sovereign_accounting_version, 3);
  const replay = await after.replay(host, branch);
  assert.deepEqual(replay.slice(1).map(r => r.state_hash), [node.state_hash, current.state_hash]);
  assert.deepEqual(read(node), original);
  console.log(JSON.stringify({ revision, v2: node.state_hash, v3: current.state_hash, replayed: replay.length }));
} finally {
  db.close();
  after.close();
}
