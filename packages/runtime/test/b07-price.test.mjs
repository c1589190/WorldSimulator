import assert from "node:assert/strict";
import test from "node:test";
import { newWorld } from "@worldsim/core";
import { economyAccess, economyPoint } from "../dist/economy-projection.js";
import { commodity, zone } from "../../../scenarios/economy-crises/fixtures.mjs";

const index = (snapshot, role, market) => economyPoint({ snapshot }, economyAccess(snapshot, role), "H", market).indicators.price_index;

test("价格指数以各市场本币首期为基，换面额、换汇率都不改变指数", () => {
  for (const scale of [1, 100]) {
    const world = newWorld();
    commodity(world, "grain", 1);
    commodity(world, "coal", 5);
    const north = zone(world, "N", "H", "A", { grain: 12 * scale, coal: 30 * scale });
    const south = zone(world, "S", "H", "A", { grain: 10 * scale });
    for (const role of ["host", "spectator"]) assert.equal(index(world, role), 1);
    world.tick = world.economy_month = 1;
    north.price_history.push({ ...north.prices });
    south.price_history.push({ ...south.prices });
    north.exchange_rate = 0.03;
    north.prices.grain *= 2;
    south.prices.grain *= 0.75;
    for (const role of ["host", "spectator"]) {
      assert.equal(index(world, role), 1.25);
      assert.equal(index(world, role, "N"), 1.5);
      assert.equal(index(world, role, "S"), 0.75);
    }
  }
});

test("当期财政指数只用于国家总览，缺少本期报告与同节点基期时不拼接旧报告", () => {
  const world = newWorld();
  const home = zone(world, "N", "H", "A", { grain: 20 });
  world.tick = world.economy_month = 4;
  world.fiscal_reports = [{ country_id: "H", month: 3, avg_price_index: 8 }];
  assert.equal(index(world, "host"), null);
  home.price_history.push({ grain: 10 });
  assert.equal(index(world, "host"), 2);
  world.fiscal_reports.push({ country_id: "H", month: 4, avg_price_index: 1.5 });
  assert.equal(index(world, "host"), 1.5);
  assert.equal(index(world, "host", "N"), 2);
});
