import assert from "node:assert/strict";
import test from "node:test";
import { newWorld } from "../dist/index.js";
import { takeBalances, verifyTurn } from "../dist/audit.js";
import { organization, zone } from "../../../scenarios/economy-crises/fixtures.mjs";

// 第 85、98 月的大额融资和偿付，缩成两笔有整数凭证、相抵后只差一个最小单位的流水。
function ledger(error = 0) {
  const world = newWorld();
  world.tick = world.economy_month = 1;
  zone(world, "zone", "A", "CUR");
  world.monetary = { reference_currency: "CUR", currencies: { CUR: { name: "CUR", decimals: 4, opening_rate: 1 } } };
  const treasury = organization(world, "treasury", "zone", 25);
  const underwriter = organization(world, "underwriter", "zone", 40000000);
  const open = takeBalances(world);
  const entry = (category, payer, payee, minor_units) => {
    const qty = minor_units / 10000;
    return { type: "money", category, payer, payee, qty, currency: "CUR", minor_units,
      payer_liquid_delta: -qty, payee_liquid_delta: qty, reference: category };
  };
  const journal = [entry("bond_purchase", "underwriter", "treasury", 200000000001),
    entry("bond_redemption", "treasury", "underwriter", 200000000000)];
  treasury.cash = 25.0001 + error;
  underwriter.cash = 39999999.9999 - error;
  return { world, open, journal };
}

test("大额融资和偿付抵消，原币最小单位逐笔相符时保留原始浮点差额", () => {
  const { world, open, journal } = ledger();
  const error = Math.abs((25.0001 - 25) - (journal[0].qty - journal[1].qty));
  assert.ok(error > 1e-9 && error < 1e-5);
  const report = verifyTurn(world, open, journal);
  assert.equal(report.actor_cf_err, error);
  assert.equal(report.actor_cf_minor_verified_residual, error);
  assert.deepEqual(verifyTurn(world, open, journal.toReversed()), report);
});

test("少一最小单位、超出中间余额浮点界限或缺整数凭证都不得通过复核", () => {
  const mismatch = { metric: "actor_cf_err", subject: '["treasury","CUR"]' };
  for (const error of [-0.0001, 0.000001]) {
    const { world, open, journal } = ledger(error);
    assert.throws(() => verifyTurn(world, open, journal), mismatch);
  }
  for (const minor_units of [undefined, 200000000000.9, 200000000000, Number.MAX_SAFE_INTEGER + 1]) {
    const { world, open, journal } = ledger();
    journal[0].minor_units = minor_units;
    assert.throws(() => verifyTurn(world, open, journal), mismatch);
  }
});

test("未发生抵消误差时不新增复核字段，普通缺账仍按原门限失败", () => {
  const { world, open } = ledger();
  world.actors.treasury.cash = 25;
  world.actors.underwriter.cash = 40000000;
  assert.equal(verifyTurn(world, open, []).actor_cf_minor_verified_residual, undefined);
  world.actors.treasury.cash += 2e-9;
  assert.throws(() => verifyTurn(world, open, []), { metric: "actor_cf_err" });
});
