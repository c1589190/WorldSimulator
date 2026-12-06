import assert from "node:assert/strict";
import { newWorld } from "@worldsim/core";
import { runComparison } from "./campaign.mjs";
import { bank, commodity, household, mandate, organization, plant, zone } from "./fixtures.mjs";

export async function verifySpeculation() {
  const world = newWorld();
  const local = zone(world, "town", "town", "TST", { grain: 2, seed: 1 });
  local.price_history = [{ grain: 1.78 }, { grain: 2 }];
  zone(world, "orchards", "town", "TST", { grain: 2 });
  commodity(world, "grain", 2);
  commodity(world, "seed", 1, "industrial");
  household(world, "workers", local.id, 40, 80, { l1_per_capita: { grain: 1 }, l1_satisfaction: 0.7 });
  household(world, "wealthy", local.id, 60, 600, { l1_per_capita: { grain: 1 } });
  const mill = organization(world, "mill", local.id, 0, { inventory: { grain: 90, seed: 90 } });
  const unit = plant(world, mill, "grain", 30);
  world.recipes[unit].flow_inputs.seed = 1;
  bank(world, "bank", local.id, 200);
  organization(world, "investor", local.id, 60, {
    org_kind: "inventory_investor", preferred_credit_pool_id: "bank", stock_spoilage_rates: { grain: 0.01 },
  });
  mandate(world, "stock-trading", "investor", "portfolio_inventory", "investor");
  mandate(world, "grainway", "mill", "transit_pass", "grainway");
  world.transport_links.grainway = { id: "grainway", from_zone_id: "orchards", to_zone_id: "town", carrier_org_id: "mill",
    customs_org_id: null, phys_capacity: 200, unit_freight_cost: 0, unit_tariff: 0, transit_delay: 1, last_flow: {},
    in_transit: [{ batch_id: "seasonal-arrival", carrier_id: "mill", shipper_id: "mill", owner_id: "mill", consignee_id: "mill",
      payer_id: "mill", good_id: "grain", qty: 140, origin_zone: "orchards", target_zone: "town", eta_tick: 2, status: "in_transit" }],
  };
  const local_market = { mode: "competitive" };
  const { stressed, control } = await runComparison(world, "1936-01-01", 3, { policies: { local_market, commodity_positions: [{
    investor: "investor", good: "grain", cash_fraction: 1, maximum_position: 90, credit_to_equity: 2,
    maintenance_margin: 0.35, risk_premium: 0.05,
  }] } }, { policies: { local_market } });
  const report = trail => trail.map(preview => {
    const pool = preview.markets.find(row => row.good_id === "grain" && row.zone_id === "town");
    return { price: pool.price, workers: preview.snapshot.actors.workers.l1_satisfaction,
      holdings: preview.snapshot.actors.investor.inventory.grain ?? 0,
      credit: preview.snapshot.actors.investor.loans.bank ?? 0,
      forced: preview.snapshot.op_log.some(row => row.op_type === "ForcedInventorySale" && row.tick === preview.snapshot.tick),
      positionSold: pool.sales.find(row => row.seller_id === "investor")?.qty ?? 0,
      arrived: preview.logistics.arrivals.some(row => row.batch_id === "seasonal-arrival"),
      bankEquity: preview.snapshot.actors.bank.capital_equity };
  });
  const stress = report(stressed);
  const comparison = report(control);
  assert.ok(stress[0].holdings > 0 && stress[0].credit > 0);
  assert.ok(stress[0].price > comparison[0].price && stress[0].workers < comparison[0].workers, JSON.stringify({ stress, comparison }));
  assert.equal(comparison[0].workers, 1);
  assert.ok(stress[1].arrived && stress[1].price < stress[0].price);
  assert.ok(stress[2].forced && stress[2].positionSold > 0 && stress[2].holdings < stress[1].holdings, JSON.stringify(stress));
  return { stress, control: comparison };
}
