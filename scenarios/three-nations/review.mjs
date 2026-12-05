import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { CampaignRuntime } from "@worldsim/runtime";
import { firstRoundBundle, priorities, submitFirstRoundExamples } from "./first-round.mjs";
import { openReviewedFixture } from "../reviewed-fixture.mjs";
import { preparePilot } from "./workflow.mjs";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { dir: { type: "string" } } });
const [mode, arg] = positionals;
const directory = resolve(values.dir ?? ".local/three-nations-review");
const database = join(directory, "campaign.sqlite");
const credentialPath = join(directory, "credentials.json");
const branch = "main";

function print(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + "\n");
}

function previewSummary(priority, result) {
  if (result.kind !== "valid") return { priority, ...result };
  const { preview, bundle_digest } = result;
  const { tick, ...residuals } = preview.conservation;
  return {
    priority, bundle_digest, turn: tick, state_hash: preview.state_hash,
    maximum_conservation_error: Math.max(...Object.values(residuals)),
    receipts: preview.receipts.map(receipt => ({
      cmd_id: receipt.cmd_id, status: receipt.status, requested_qty: receipt.requested_qty, applied_qty: receipt.applied_qty,
      ...(receipt.details.shipments?.length ? { shipments: receipt.details.shipments } : {}),
    })),
  };
}

async function main() {
  if (!["prepare", "status", "brief", "review", "publish"].includes(mode) ||
    (mode === "brief" || mode === "publish") !== (arg !== undefined) || positionals.length > 2) {
    throw new Error("用法为 review.mjs [--dir 存档目录] prepare | status | brief 席位 | review | publish 提交摘要");
  }
  if (mode === "prepare") {
    await mkdir(dirname(directory), { recursive: true });
    await mkdir(directory, { mode: 0o700 });
    const runtime = new CampaignRuntime(database);
    try {
      const { host, seats, baseline_hash } = await preparePilot(runtime);
      await writeFile(credentialPath, JSON.stringify({ host, seats, baseline_hash }) + "\n", { flag: "wx", mode: 0o600 });
      const cutoff = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
      const round = openReviewedFixture(runtime, host, branch, cutoff);
      print({ directory, baseline_hash, round, seats: Object.keys(seats), deadline: cutoff });
    } finally {
      runtime.close();
    }
    return;
  }

  const credentials = JSON.parse(await readFile(credentialPath, "utf8"));
  const runtime = new CampaignRuntime(database);
  const { host, seats } = credentials;
  try {
    if (mode === "status") {
      print(runtime.roundStatus(host, branch));
    } else if (mode === "brief") {
      if (!Object.hasOwn(seats, arg)) throw new Error("试桌席位无效");
      print(runtime.getBriefing(seats[arg]));
    } else if (mode === "review") {
      const status = runtime.roundStatus(host, branch);
      if (status.tick !== 4 || status.round?.turn !== 5) throw new Error("首轮审签需要开放的 T5 决策窗口");
      if (!status.round.frozen) {
        submitFirstRoundExamples(runtime, seats);
        runtime.freeze(host, branch);
      }
      const input = runtime.adjudicationInput(host, branch);
      const head = runtime.worldView(host, branch);
      const reviews = [];
      for (const priority of priorities) {
        const bundle = firstRoundBundle(head.snapshot, input, priority);
        reviews.push(previewSummary(priority, await runtime.previewTurn(host, bundle, { demographics: true })));
      }
      print({ anchor: input.anchor, submissions: input.submissions.map(record => record.decision), reviews });
      if (reviews.some(result => !result.bundle_digest)) process.exitCode = 1;
    } else if (mode === "publish") {
      if (!/^sha256:[0-9a-f]{64}$/u.test(arg)) throw new Error("请提供审签通过的提交摘要");
      const node = runtime.commitTurn(host, branch, arg);
      print({ tick: node.snapshot.tick, node_hash: node.node_hash, state_hash: node.state_hash });
    }
  } finally {
    runtime.close();
  }
}

try {
  await main();
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
  process.exitCode = 1;
}
