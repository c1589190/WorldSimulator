// 版本对照只切换价格锚点和收入识别的权重，不改变起始状态、消费偏好和政策。
import { compactWorld, simulateTurn } from "@worldsim/core";
import { readBaseline } from "./baseline.mjs";
import assert from "node:assert/strict";
const { date, world } = await readBaseline();
let control = compactWorld(world), experiment = control;
for (let i = 0; i < 12; i++) {
  const start = new Date(date);
  start.setUTCMonth(start.getUTCMonth() + i);
  const run = async (snapshot, signal_version) => {
    const turn = await simulateTurn(snapshot, { economy_version: "dynamic-market-v2", signal_version, months: 1,
      start_date: start.toISOString().slice(0, 10), fiscal_accounting_version: 2 });
    for (const [key, n] of Object.entries(turn.conservation)) {
      if (key.endsWith("_err") || key.startsWith("cash_err/")) assert.ok(Math.abs(n) < 1e-5, key);
    }
    return turn.snapshot;
  };
  control = await run(control, "window-v1");
  experiment = await run(experiment, "weighted-v1");
  const countries = control.fiscal_reports.map((row, j) => {
    const other = experiment.fiscal_reports[j];
    assert.equal(row.country_id, other.country_id);
    return [Math.abs(row.avg_price_index - other.avg_price_index), Math.abs(row.avg_l1_satisfaction - other.avg_l1_satisfaction)];
  });
  const changes = Object.values(control.actors).filter(row => row.actor_type === "pop" &&
    experiment.actors[row.id].derived_class !== row.derived_class);
  console.log(JSON.stringify({ month: i+1, class_changes: changes.length,
    max_price_index_delta: Math.max(...countries.map(c => c[0])), max_l1_delta: Math.max(...countries.map(c => c[1])) }));
}
