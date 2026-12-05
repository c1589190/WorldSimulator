import assert from "node:assert/strict";
import { once } from "node:events";
import { CampaignRuntime, RuntimeMcpClient, createRuntimeServer, runtimeMcpUrl } from "@worldsim/runtime";
import { atlanticOpening } from "./scenario.mjs";
import { economies, sources } from "./history.mjs";

const sum = (items, read) => items.reduce((total, item) => total + read(item), 0);
const euroCountries = new Set(economies.filter(country => country.currency === "EUR").map(country => country.id));

async function run(options, shock = false) {
  const { world, date, settings } = atlanticOpening(options);
  const runtime = new CampaignRuntime(":memory:");
  const token = runtime.initialize(settings, world, date);
  const { server, close } = createRuntimeServer(runtime);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const gm = new RuntimeMcpClient(runtimeMcpUrl("http://127.0.0.1:" + server.address().port), token, "atlantic-fx-benchmark");
  const call = (tool, args = { branch: "main" }) => gm.call(tool, args);
  const periods = [];
  try {
    await gm.connect();
    for (const turn of [1, 2, 3]) {
      const prep = await call("gm_prepare_round", { branch: "main", seat_ids: [] });
      const round_id = prep.round_id;
      if (shock && turn === 2) {
        const before = prep.monetary.rates.USD.rate;
        const change = { kind: "exchange_rate", currency: "USD", before, after: before * 1.25,
          effective_date: prep.sim_date, source: "独立情景冲击", reason: "美元相对欧元升值 25%" };
        const report = await call("gm_preview_preparation_amendment", { round_id, change });
        await call("gm_commit_preparation_amendment", { round_id, change, digest: report.digest });
      }
      await call("gm_lock_round_base", { round_id });
      await call("gm_open_intake", { round_id, deadline: new Date(Date.now() + 60000).toISOString() });
      await call("freeze_round");
      const frozen = await call("get_frozen_submissions");
      const result = await call("simulate_turn", { bundle: { ...frozen.anchor, bundle_id: "atlantic/" + turn,
        rules_version: "fixed-v1", gm_mode: "human", frozen_submission_hashes: [], loaded_skills: [], rulings: [], commands: [] } });
      assert.equal(result.kind, "valid", result.message);
      const node = await call("commit_turn", { branch: "main", bundle_digest: result.bundle_digest });
      const batches = new Map(result.preview.logistics.dispatches.filter(batch => batch.good_id === "energy" && euroCountries.has(batch.target_zone))
        .map(batch => [batch.batch_id, batch]));
      const gross = [...batches.values()];
      const settlements = result.preview.logistics.settlements.filter(row => batches.has(row.batch_id));
      const payments = settlements.flatMap(row => row.payments.filter(payment => payment.category === "market_trade"));
      const countries = Object.fromEntries([...euroCountries].map(code => [code, {
        imported: sum(gross.filter(batch => batch.target_zone === code), batch => batch.qty),
        energy_satisfaction: node.snapshot.l1_breakdown_logs.find(row => row.tick === turn && row.country_id === code && row.good_id === "energy").satisfaction_ratio,
        food_and_energy_satisfaction: node.snapshot.actors[code + "/households"].l1_satisfaction,
      }]));
      periods.push({ turn, node: node.node_hash, date: node.sim_date, countries,
        euro_energy_imported: sum(gross, batch => batch.qty),
        uk_energy_imported: sum(gross.filter(batch => batch.origin_zone === "GB"), batch => batch.qty),
        dollar_invoiced_batches: payments.filter(line => line.invoice_currency === "USD").length,
        sterling_invoiced_batches: payments.filter(line => line.invoice_currency === "GBP").length,
        euro_energy_cost: sum(payments, line => line.paid),
        usd_reserve_A: node.snapshot.actors["reserve/A/USD"].cash,
        usd_reserve_B: node.snapshot.actors["reserve/B/USD"].cash,
        conservation: result.preview.conservation,
      });
    }
    const replay = await call("verify_replay");
    assert.equal(replay.at(-1).node_hash, periods.at(-1).node);
    return { periods, replay };
  } finally {
    await gm.close();
    await close();
    runtime.close();
  }
}

const cases = {
  baseline: await run({}),
  dollar_shortage: await run({ dollarWindow: 650 }),
  sterling_alternative: await run({ dollarWindow: 650, invoiceMode: "local" }),
  dollar_appreciation: await run({}, true),
};
assert.ok(cases.baseline.periods[0].uk_energy_imported > cases.dollar_shortage.periods[0].uk_energy_imported);
assert.ok(cases.sterling_alternative.periods[1].euro_energy_imported > cases.dollar_shortage.periods[1].euro_energy_imported);
assert.ok(cases.dollar_appreciation.periods[1].euro_energy_cost > cases.baseline.periods[1].euro_energy_cost);
console.log(JSON.stringify({ economies, sources, cases }, null, 2));
