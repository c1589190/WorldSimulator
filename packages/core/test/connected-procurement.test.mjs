import assert from "node:assert/strict";
import test from "node:test";
import { takeBalances, verifyTurn } from "../dist/audit.js";
import { SeasonLogistics } from "../dist/logistics.js";
import { runMarketRounds } from "../dist/rounds.js";
import { newWorld } from "../dist/state.js";
import { actor, commodity, fund, link, mandate, node, recipe, unit, zone } from "./fixtures.mjs";

function coalMarket({ localPrice = 180, localStock = 100, freight = 5, sterling = 200, delay = 0, cash = 40_000 } = {}) {
  const world = newWorld();
  world.tick = 1;
  world.commodities = { coal: commodity("coal", "L2"), steel: commodity("steel") };
  world.market_zones = {
    GB: { ...zone("GB", { coal: 1 }), currency: "GBP", exchange_rate: 145 },
    BE: { ...zone("BE", { coal: localPrice, steel: 500 }), currency: "BEF" },
  };
  world.nodes = { GB: node("GB", "GB"), BE: node("BE", "BE") };
  world.actors = {
    britishCoal: actor("britishCoal", "GB", { currency: "GBP", inventory: { coal: 400 } }),
    walloonCoal: actor("walloonCoal", "BE", { currency: "BEF", inventory: { coal: localStock } }),
    walloonSteel: actor("walloonSteel", "BE", { currency: "BEF", cash }),
    carrier: actor("carrier", "BE", { currency: "BEF" }),
    sterling: actor("sterling", "GB", { currency: "GBP", org_kind: "fx_reserve", cash: sterling }),
    francs: actor("francs", "BE", { currency: "BEF", org_kind: "fx_reserve" }),
  };
  world.monetary = {
    version: "fixed-v1", reference_currency: "BEF",
    currencies: { BEF: { name: "BEF", decimals: 2, opening_rate: 1 }, GBP: { name: "GBP", decimals: 2, opening_rate: 145 } },
    rates: {
      BEF: { rate: 1, effective_date: "1936-01-01", source: "验收参数", version: "BEF/1" },
      GBP: { rate: 145, effective_date: "1936-01-01", source: "验收参数", version: "GBP/1" },
    },
    reserves: { BEF: "francs", GBP: "sterling" },
  };
  world.transport_links.route = link("route", "GB", "BE", "carrier", { unit_freight_cost: freight, transit_delay: delay });
  world.mandates.pass = mandate("pass", "route", "transit_pass", "carrier");
  world.recipes.forge = recipe("forge", "furnace", { steel: 1 }, { flow_inputs: { coal: 1 } });
  world.funds.furnace = fund("furnace", "furnace", "BE", "walloonSteel", 100, { compatible_recipes: ["forge"] });
  world.units.forge = unit("forge", "BE", "walloonSteel", "forge", "furnace");
  return world;
}

const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} ≠ ${expected}`);

function clear(world, dynamic = true) {
  const opening = takeBalances(world);
  const journal = [];
  const logistics = new SeasonLogistics(world, journal, "net_margin");
  const markets = runMarketRounds(world, logistics, journal, dynamic ? { mode: "competitive" } : undefined);
  verifyTurn(world, opening, journal);
  return {
    imported: logistics.result.dispatches.reduce((total, batch) => total + batch.qty, 0),
    local: markets.filter(market => market.good_id === "coal" && market.zone_id === "BE")
      .flatMap(market => market.sales).reduce((total, sale) => total + sale.qty, 0),
    foreignReserve: world.actors.sterling.cash,
  };
}

test("跨区补库先选可履约的低价货源，并在低价货源缺量时使用另一来源", () => {
  const cheaperImport = coalMarket();
  assert.deepEqual(clear(cheaperImport), { imported: 100, local: 0, foreignReserve: 100 });
  assert.equal(cheaperImport.actors.walloonSteel.cash, 25_000);
  assert.equal(cheaperImport.actors.walloonCoal.inventory.coal, 100);

  const cheaperLocal = coalMarket({ localPrice: 140, localStock: 40 });
  assert.deepEqual(clear(cheaperLocal), { imported: 60, local: 40, foreignReserve: 140 });
  assert.equal(cheaperLocal.actors.walloonSteel.cash, 25_400);

  const legacy = coalMarket();
  assert.deepEqual(clear(legacy, false), { imported: 0, local: 100, foreignReserve: 200 });
});

test("本地补库与进口共享预算，结汇限额、到期条件和已发货批次均生效", () => {
  const partial = coalMarket({ sterling: 60, delay: 1 });
  const first = clear(partial);
  near(first.imported, 60);
  near(first.local, 40);
  near(partial.actors.walloonSteel.cash, 23_800);
  near(partial.actors.walloonSteel.inventory.coal, 40);
  partial.tick++;
  assert.deepEqual(clear(partial), { imported: 0, local: 0, foreignReserve: 0 });

  const unfunded = coalMarket({ sterling: 60, cash: 15_000 });
  const limited = clear(unfunded);
  near(limited.imported, 60);
  assert.ok(limited.local > 33 && limited.local < 34);
  near(unfunded.actors.walloonSteel.cash, 0);

  const late = coalMarket({ delay: 2 });
  const arrived = clear(late);
  assert.equal(arrived.imported, 0);
  assert.equal(arrived.local, 100);

  const backup = coalMarket({ delay: 2 });
  backup.transport_links.faster = link("faster", "GB", "BE", "carrier", {
    transit_delay: 1, phys_capacity: 60, unit_freight_cost: 10,
  });
  backup.mandates.faster = mandate("faster", "faster", "transit_pass", "carrier");
  assert.deepEqual(clear(backup), { imported: 60, local: 40, foreignReserve: 140 });
  assert.equal(backup.actors.walloonSteel.cash, 23_500);
});
