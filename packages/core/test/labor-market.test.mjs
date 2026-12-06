import test from "node:test";
import assert from "node:assert/strict";
import { newWorld, simulateTurn } from "../dist/index.js";
import { reservationWage } from "../dist/production.js";
import { commodity, household, organization, plant, zone } from "../../../scenarios/economy-crises/fixtures.mjs";

test("保留工资响应口粮所需资金、现金耐受和自营生产资料", () => {
  const world = newWorld();
  zone(world, "town", "town", "TST", { grain: 4 });
  commodity(world, "grain", 4);
  const group = household(world, "families", "town", 10, 240, { l1_per_capita: { grain: 1 } });
  const backed = reservationWage(world, group, 0.6);
  group.cash = 8;
  const exposed = reservationWage(world, group, 0.6);
  assert.ok(backed > exposed * 1.5);
  plant(world, group, "grain", 10);
  assert.ok(reservationWage(world, group, 0.6) > exposed);
  assert.ok(reservationWage(world, group, 0.9) >= reservationWage(world, group, 0.4));
});

test("同一批工人面对超额岗位时重订工资不会下跌，也不会重复分配工时", async () => {
  const world = newWorld();
  zone(world, "town", "town", "TST", { goods: 6 });
  commodity(world, "goods", 6, "L2");
  household(world, "workers", "town", 10, 0);
  for (const name of ["a", "b"]) {
    const firm = organization(world, name, "town", 70);
    plant(world, firm, "goods", 10, { pop_id: "workers", requested_workers: 10, wage_per_hour: 3, renew_from_tick: 1 });
  }
  const result = await simulateTurn(world, { policies: { labor_market: {} } });
  const bindings = Object.values(result.snapshot.units).flatMap(unit => unit.labor_bindings);
  assert.ok(bindings.every(binding => binding.wage_per_hour > 3));
  assert.equal(bindings.reduce((sum, binding) => sum + binding.contracted_hours, 0), 10);
});
