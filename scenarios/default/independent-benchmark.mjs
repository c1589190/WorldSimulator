// 同一份 default 开局逐月推进。只输出尺寸、耗时与校验结果，存档全部在内存中。
import assert from "node:assert/strict";
import { canonicalizeJson, compactWorld, simulateTurn } from "@worldsim/core";
import { CampaignRuntime } from "@worldsim/runtime";
import { readBaseline } from "./baseline.mjs";
const { world, settings, date } = await readBaseline();
const size = row => Buffer.byteLength(canonicalizeJson(row));
const start = offset => {
  const d = new Date(date);
  d.setUTCMonth(d.getUTCMonth() + offset);
  return d.toISOString().slice(0, 10);
};
const reference = process.argv.includes("--reference");
let current = compactWorld(world), legacy = world, previous = 0;
for (let month = 1; month <= (reference ? 12 : 60); month++) {
  const input = { economy_version: "dynamic-market-v2", start_date: start(month - 1), months: 1,
    transport_record_version: 1, fiscal_accounting_version: 2 };
  const result = await simulateTurn(current, input);
  current = result.snapshot;
  if (reference) {
    const control = await simulateTurn(legacy, input);
    legacy = control.snapshot;
    assert.deepEqual(result.journal, control.journal);
    assert.deepEqual(result.conservation, control.conservation);
    assert.deepEqual(current, compactWorld(legacy));
    console.log({ month, equivalent: true });
  }
  if (![1, 12, 60].includes(month)) continue;
  const rt = new CampaignRuntime(":memory:"), restored = new CampaignRuntime(":memory:");
  try {
    const host = rt.initialize({ ...settings, economy_rules_version: input.economy_version, months_per_turn: 1 }, current, start(month));
    const node = rt.exportNode(host, "main");
    const bytes = size(node);
    const begin = performance.now();
    const gm = restored.importNode(node);
    const import_ms = Math.round(performance.now() - begin);
    assert.deepEqual(restored.worldView(gm, "main").snapshot, current);
    const { snapshot, ...outcome } = result;
    console.log({ month, bytes, import_ms, delta_since_last_sample: bytes - previous, result_bytes: size(outcome),
      command_ids: current.period_state.command_ids.length, obligations: current.support?.commitments?.length ?? 0 });
    previous = bytes;
  } finally { rt.close(); restored.close(); }
}
