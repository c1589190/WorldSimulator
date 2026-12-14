import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { compactWorld, simulateTurn } from "@worldsim/core";
import { CampaignRuntime, RuntimeMcpClient, createRuntimeServer, runtimeMcpUrl } from "../dist/index.js";
import { financingOpening } from "../../../scenarios/economy-crises/b07-financing.mjs";
import { openReviewedFixture } from "../../../scenarios/reviewed-fixture.mjs";

const branch = "main";
const rules = "dynamic-market-v2";
const seats = ["treasury", "workers"].map(id => ({ seat_id: id, tier: 2, actor_ids: [id], mandate_ids: [] }));
const settings = {
  seats, spectators_enabled: false, months_per_turn: 1, economy_rules_version: rules,
  scopes: seats.map(({ seat_id, actor_ids }) => ({
    seat_id, scope_id: "scope-" + seat_id, owned_actor_ids: actor_ids, allowed_query_views: ["accounts", "map"], intel_channels: [],
  })),
};
const bundle = anchor => ({ ...anchor, bundle_id: "fiscal-" + anchor.turn, rules_version: rules,
  gm_mode: "human", frozen_submission_hashes: [], loaded_skills: [], rulings: [], commands: [] });

async function advance(runtime, host) {
  const anchor = openReviewedFixture(runtime, host, branch, "2099-01-01T00:00:00.000Z", []);
  runtime.freeze(host, branch);
  const trial = await runtime.previewTurn(host, bundle(anchor));
  assert.equal(trial.kind, "valid", trial.message);
  return runtime.commitTurn(host, branch, trial.bundle_digest);
}

test("GM MCP 审发受债限约束与流拍额，可独立导入续算，普通住户席读不到国库月报", async t => {
  const runtime = new CampaignRuntime(":memory:");
  const detached = new CampaignRuntime(":memory:");
  t.after(() => { runtime.close(); detached.close(); });
  const host = runtime.initialize(settings, compactWorld(financingOpening()), "1936-01-01");
  const { server, close } = createRuntimeServer(runtime);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const gm = new RuntimeMcpClient(runtimeMcpUrl("http://127.0.0.1:" + server.address().port), host, "bond-audit");
  try {
    await gm.connect();
    const { round_id } = await gm.call("gm_prepare_round", { branch, seat_ids: [] });
    await gm.call("gm_lock_round_base", { round_id });
    await gm.call("gm_open_intake", { round_id, deadline: "2099-01-01T00:00:00.000Z" });
    await gm.call("freeze_round", { branch });
    const { anchor } = await gm.call("get_frozen_submissions", { branch });
    const trial = await gm.call("simulate_turn", { bundle: bundle(anchor) });
    assert.equal(trial.kind, "valid", trial.message);
    const node = await gm.call("commit_turn", { branch, bundle_digest: trial.bundle_digest });
    const report = await gm.call("query_country_economy", { branch, country_id: "H", node_hash: node.node_hash });
    const [row] = report.fiscal_reports;
    assert.equal(row.bonds_ceiling_blocked, 20);
    assert.equal(row.bonds_requested, 40);
    assert.equal(row.bonds_unsubscribed, 20);
    assert.equal(report.current.indicators.price_index, row.avg_price_index);
    assert.equal((await gm.call("verify_replay", { branch })).at(-1).state_hash, trial.preview.state_hash);

    const fresh = detached.importNode(runtime.exportNode(host, branch));
    const imported = detached.countryEconomyView(fresh, branch, "H");
    assert.equal(imported.series.length, 1);
    assert.equal(imported.current.indicators.price_index, report.current.indicators.price_index);
    const [full, isolated] = await Promise.all([advance(runtime, host), advance(detached, fresh)]);
    assert.equal(full.state_hash, isolated.state_hash);
    assert.deepEqual(full.snapshot.fiscal_reports, isolated.snapshot.fiscal_reports);
    assert.equal(full.snapshot.fiscal_reports.at(-1).bonds_sold_cb, 0);
    const tokens = seats.map(({ seat_id }) => runtime.bindSeat(host, branch, seat_id, "reader/" + seat_id, "human").active_session_token);
    openReviewedFixture(runtime, host, branch, "2099-01-01T00:00:00.000Z", seats.map(s => s.seat_id));
    const [treasury, workers] = tokens.map(token => runtime.countryEconomyView(token, branch, "H"));
    assert.deepEqual(treasury.fiscal_reports, full.snapshot.fiscal_reports);
    assert.ok(treasury.fiscal_reports.at(-1).bonds_ceiling_blocked > 0);
    assert.equal(treasury.current.indicators.price_index, treasury.fiscal_reports.at(-1).avg_price_index);
    assert.deepEqual(workers.fiscal_reports, []);
    assert.equal(workers.state_economy, undefined);
    assert.deepEqual(workers.current.markets[0].prices, full.snapshot.market_zones.home.prices);
    assert.equal(workers.current.indicators.price_index, null);
  } finally {
    await gm.close();
    await close();
  }
});

test("带入第 2 版月报后原数值保持，新月份独立分列债限", async t => {
  const runtime = new CampaignRuntime(":memory:");
  t.after(() => runtime.close());
  const { snapshot } = await simulateTurn(financingOpening({ ceiling: 0 }), {
    economy_version: rules, start_date: "1936-01-01", months: 1, sovereign_accounting_version: 2,
  });
  const host = runtime.initialize(settings, snapshot, "1936-02-01");
  const original = runtime.worldView(host, branch);
  await advance(runtime, host);
  const view = hash => runtime.countryEconomyView(host, branch, "H", hash).fiscal_reports.at(-1);
  assert.deepEqual(view(original.node_hash), snapshot.fiscal_reports[0]);
  assert.equal(view(original.node_hash).bonds_unsubscribed, 60);
  assert.equal(view().bonds_unsubscribed, 0);
  assert.equal(view().bonds_ceiling_blocked, 60);
});
