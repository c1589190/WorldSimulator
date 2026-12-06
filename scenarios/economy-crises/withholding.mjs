import assert from "node:assert/strict";
import { newWorld } from "@worldsim/core";
import { runComparison } from "./campaign.mjs";
import calibration from "./withholding.json" with { type: "json" };

const skills = count => ({ T0: count, T1: 0, T2: 0, T3: 0 });
const cash = world => Object.values(world.actors).reduce((total, actor) => total + actor.cash, 0);

function opening({ initial_stock, holding_cost }) {
  const zone = "grain-basin";
  const world = newWorld();
  world.nodes[zone] = { id: zone, name: "粮食市场区", country_id: "TEST", market_zone_id: zone,
    province_id: null, urban_rural: "mixed", climate_factor: 1 };
  world.market_zones[zone] = { id: zone, name: "粮食市场区", country_id: "TEST", currency: "TST", exchange_rate: 1,
    prices: { grain: 2 }, price_history: [], price_caps: {}, ration_tiers: {} };
  world.commodities.grain = { id: "grain", name: "口粮", kind: "flow", tier: "L1", trade_access: "public",
    base_price: 2, unit_transport_load: 1 };
  function account(id, name, balance) {
    return { id, name, country_id: "TEST", node_id: zone, market_zone_id: zone, cash: balance,
      inventory: {}, isolated_reserves: {}, deposits: {}, loans: {}, preferred_credit_pool_id: null,
      tick_claim_income: 0, tick_operating_income: 0, tick_wage_income: 0 };
  }
  world.actors.stockholder = { ...account("stockholder", "粮食经营者", 0), actor_type: "organization",
    org_kind: "enterprise", inventory: { grain: initial_stock }, reserve_spoilage_rate: 0, tax_rate: 0,
    market_min_prices: { grain: calibration.seller_ask }, stock_spoilage_rates: { grain: holding_cost / 2 } };
  for (const [id, name, income] of [
    ["high", "高购买力住户", calibration.high_income],
    ["low", "低购买力住户", calibration.low_income],
  ]) {
    world.actors[id] = { ...account(id, name, income.cash), actor_type: "pop", urban_rural: "mixed",
      youth: 0, elderly_disabled: 0, working_age_by_tier: skills(income.people), hours_per_worker: 1,
      alloc_idle_domestic: skills(income.people), alloc_active_labor: skills(0), alloc_military: skills(0), alloc_in_training: skills(0),
      participation_rate: 0, l1_per_capita: { grain: 1 }, l2_per_capita: {}, l3_per_capita: {},
      market_max_prices: { grain: income.max_price }, savings_propensity: 0, l1_satisfaction: 1, labor_efficiency_mod: 1,
      unrest: 0, derived_class: "unclassified", derived_stratum: "unclassified", cash_endurance_ticks: 0, income_history: [] };
  }
  return world;
}

function outcome(preview) {
  const market = preview.markets.find(entry => entry.good_id === "grain");
  assert.ok(market);
  const listing = market.listings[0];
  const sale = market.sales.find(entry => entry.seller_id === listing.seller_id);
  const receipts = preview.journal.filter(entry => entry.type === "money" && entry.category === "market_trade");
  assert.equal(market.payments, receipts.reduce((total, entry) => total + entry.qty, 0));
  assert.equal(preview.snapshot.actors.stockholder.cash, market.payments);
  return {
    price: market.price,
    held_off_market: listing.available - listing.offered,
    low_income_shortfall: 1 - preview.snapshot.actors.low.l1_satisfaction,
    high_income_shortfall: 1 - preview.snapshot.actors.high.l1_satisfaction,
    remaining_stock: preview.snapshot.actors.stockholder.inventory.grain,
    spoiled: preview.journal.filter(row => row.type === "flow" && row.category === "spoilage").reduce((sum, row) => sum + row.qty, 0),
    receipts: market.payments,
    sold: sale.qty,
  };
}

async function verify(variant) {
  const world = opening(variant);
  const { stressed: [strategic], control: [competitive] } = await runComparison(world, calibration.date, 1,
    { policies: { local_market: { mode: "strategic" } } }, { policies: { local_market: { mode: "competitive" } } });
  const shortage = outcome(strategic);
  const comparison = outcome(competitive);
  assert.ok(strategic.snapshot.tick <= calibration.deadline);
  assert.ok(variant.initial_stock > calibration.high_income.people + calibration.low_income.people);
  assert.ok(shortage.low_income_shortfall >= calibration.minimum_shortfall_share);
  assert.equal(shortage.high_income_shortfall, 0);
  assert.equal(shortage.held_off_market, variant.initial_stock - shortage.sold);
  assert.equal(shortage.remaining_stock + shortage.spoiled, shortage.held_off_market);
  assert.equal(comparison.low_income_shortfall, 0);
  assert.equal(comparison.held_off_market, 0);
  assert.ok(shortage.receipts > comparison.receipts);
  for (const [preview, result] of [[strategic, shortage], [competitive, comparison]]) {
    assert.equal(cash(preview.snapshot), cash(world));
    assert.equal(result.sold + result.remaining_stock + result.spoiled, variant.initial_stock);
    assert.equal(preview.conservation.base_cash_err, 0);
    assert.equal(preview.conservation.flow_err, 0);
  }
  return { scenario: variant.id, initial_stock: variant.initial_stock, holding_cost: variant.holding_cost, shortage, comparison, replay: "verified" };
}

export async function verifyWithholding() {
  const variants = [{ ...calibration, id: "baseline" }, ...calibration.variations];
  const outcomes = [];
  for (const variant of variants) outcomes.push(await verify(variant));
  return outcomes;
}

export async function verifyDynamicWithholding() {
  const results = [];
  for (const variant of [{ ...calibration, id: "baseline" }, ...calibration.variations]) {
    const world = opening(variant);
    const seller = world.actors.stockholder;
    Object.assign(seller, { org_kind: "enterprises", industry_id: "grain", control_blocks: { high: 1 } });
    world.mandates["market-supervision"] = { id: "market-supervision", principal_id: seller.id, agent_id: seller.id,
      target_ref: seller.id, action: "open_offer", active: true, starts_at_tick: 1, ends_before_tick: null,
      priority: 10, fee_rate: 0, params: {} };
    const { stressed: [strategic], control: [publicOffer] } = await runComparison(world, calibration.date, 1, {},
      { policies: { open_offer: [{ mandate_id: "market-supervision", competitive_share: 1 }] } }, { rulesVersion: "dynamic-market-v2" });
    const summary = branch => ({ price: branch.markets[0].price, sales: branch.markets[0].volume,
      shortfall: 1 - branch.snapshot.actors.low.l1_satisfaction, retained: branch.snapshot.actors.stockholder.inventory.grain });
    const free = summary(strategic);
    const control = summary(publicOffer);
    assert.ok(free.shortfall >= calibration.minimum_shortfall_share);
    assert.ok(control.shortfall < free.shortfall && control.sales > free.sales && control.price < free.price);
    assert.equal(publicOffer.snapshot.actors.stockholder.control_blocks.high, 1);
    results.push({ variant: variant.id, free, control });
  }
  return results;
}

// Hold the same grain, buyer budgets and production costs while varying seller concentration.
export async function verifyOligopoly() {
  const { commodity, household, mandate, organization, plant, zone } = await import("./fixtures.mjs");
  async function run(shares, supervised = false) {
    const world = newWorld();
    const market = zone(world, "grain-basin", "grain-basin", "TST", { grain: 2, seed: 1 });
    commodity(world, "grain", 2);
    commodity(world, "seed", 1, "industrial");
    household(world, "high", market.id, 60, 360, { l1_per_capita: { grain: 1 } });
    household(world, "low", market.id, 40, 80, { l1_per_capita: { grain: 1 } });
    for (const [index, stock] of shares.entries()) {
      const seller = organization(world, "merchant-" + index, market.id, 0, {
        inventory: { grain: stock, seed: 1 }, stock_spoilage_rates: { grain: 0.025 },
      });
      const unit = plant(world, seller, "grain", 3 / shares.length);
      world.recipes[unit].flow_inputs.seed = 1;
    }
    if (supervised) {
      market.price_caps.grain = 2;
      mandate(world, "price-cap", "merchant-0", "price_cap", market.id);
    }
    const { stressed: [result], control: [comparison] } = await runComparison(world, calibration.date, 1,
      { policies: { local_market: { mode: "strategic" } } }, { policies: { local_market: { mode: "competitive" } } });
    const metrics = preview => {
      const grain = preview.markets.find(row => row.good_id === "grain");
      const lost = preview.journal.filter(row => row.type === "flow" && row.category === "spoilage" && row.good === "grain");
      return { price: grain.price, offered: grain.listings.reduce((sum, row) => sum + row.offered, 0),
        low_satisfaction: preview.snapshot.actors.low.l1_satisfaction, spoiled: lost.reduce((sum, row) => sum + row.qty, 0) };
    };
    return { active: metrics(result), control: metrics(comparison), total: shares.reduce((a, b) => a + b, 0) + 3 };
  }
  const dispersed = await run(Array.from({ length: 20 }, () => 5.85));
  const concentrated = await run([40, 41, 36]);
  const capped = await run([40, 41, 36], true);
  assert.ok(Math.abs(concentrated.total - dispersed.total) < 1e-7);
  assert.ok(concentrated.active.offered < concentrated.total - 1);
  assert.ok(concentrated.active.price > dispersed.active.price && concentrated.active.price > 1);
  assert.ok(concentrated.active.low_satisfaction < 0.5);
  assert.ok(concentrated.active.spoiled > 0);
  assert.ok(Math.abs(dispersed.active.offered - dispersed.total) < 1e-7);
  assert.equal(dispersed.active.low_satisfaction, 1);
  assert.ok(capped.active.low_satisfaction > concentrated.active.low_satisfaction);
  return { concentrated, dispersed, capped };
}
