import assert from "node:assert/strict";
import test from "node:test";
import { bank, organization, zone } from "../../../scenarios/economy-crises/fixtures.mjs";
import { newWorld, simulateTurn } from "../dist/index.js";
import { takeBalances, verifyTurn } from "../dist/audit.js";
import { depositCash, poolGap, transferMoney } from "../dist/finance.js";

const id = "CS-BOHEMIA/bank";
const options = { economy_version: "dynamic-market-v2", start_date: "1936-01-01", months: 1 };

function opening() {
  const world = newWorld();
  zone(world, "home", "CS", "CSK");
  bank(world, id, "home", 44350000.02303837);
  organization(world, "client", "home", 1);
  return world;
}

test("保留第 32 月银行失衡原样本，不能靠更改审计或重置权益过关", async () => {
  // 1938 年 8 月末按账户编号汇总存款，只保留一个镜像持有人。
  const world = opening();
  const pool = world.actors[id];
  Object.assign(pool, {
    cash: 44012145.93493144, capital_equity: 23926559.476131268,
    deposits_in: { client: 25453906.726000007 }, public_bonds: { client: 5368320.2672 },
  });
  world.actors.client.deposits[id] = pool.deposits_in.client;
  world.actors.client.public_debt = { [id]: pool.public_bonds.client };
  const delta = 1.6763806343078613e-7;
  assert.equal(poolGap(pool), delta);
  await assert.rejects(simulateTurn(world, options), ({ cause }) =>
    cause?.metric === "pool_gap" && cause.subject === id && cause.delta === delta);
});

test("从第 31 月补偿后的余额重放 1938 年 8 月全部 12 笔银行收支", () => {
  const world = opening();
  world.economy_month = 32;
  const pool = world.actors[id];
  const treasury = organization(world, "treasury", "home", 100000);
  const client = world.actors.client;
  client.cash = 300000;
  client.deposits[id] = 25238432.50810001;
  treasury.public_debt = { [id]: 5267424.7982 };
  Object.assign(pool, {
    cash: 43863533.86623131, capital_equity: 23892526.15633131,
    posting_residual: { cash: 1.6815935310887653e-9, capital_equity: -2.613050645002349e-10 },
    deposits_in: { client: client.deposits[id] }, public_bonds: { treasury: treasury.public_debt[id] },
  });
  const open = takeBalances(world);
  const journal = [];
  const purchase = transferMoney(world, pool, treasury, 102177.1979, "bond_purchase", journal);
  pool.public_bonds.treasury += purchase;
  treasury.public_debt[id] += purchase;
  for (const qty of [47770.5559, 4635.8864, 163067.7756]) depositCash(client, pool, qty, journal, world);
  transferMoney(world, treasury, pool, 8.2676, "bond_interest", journal);
  const principal = transferMoney(world, treasury, pool, 1281.7289, "bond_redemption", journal);
  pool.public_bonds.treasury -= principal;
  treasury.public_debt[id] -= principal;
  for (const coupon of [1634.2735, 1258.196, 14633.6714, 3348.7937, 7338.7043, 5811.4133]) {
    transferMoney(world, treasury, pool, coupon, "bond_interest", journal);
  }
  assert.equal(journal.length, 12);
  assert.equal(pool.cash, 44012145.93493131);
  assert.equal(pool.capital_equity, 23926559.47613131);
  assert.ok(verifyTurn(world, open, journal).pool_gap < 2e-8);
});

test("动态银行多笔小额存款和利息各自补偿，读档后仍与连续记账一致", async () => {
  const start = await simulateTurn(opening(), options);
  const world = start.snapshot;
  organization(world, "issuer", "home", 1);
  const initialCash = world.actors[id].cash;
  const journal = [];
  const open = takeBalances(world);
  const post = (state, entries) => {
    const { client, [id]: pool } = state.actors;
    for (let i = 0; i < 512; ++i) {
      depositCash(client, pool, 0.0001, entries, state);
      transferMoney(state, state.actors.issuer, pool, 0.0001, "bond_interest", entries);
    }
  };
  post(world, journal);
  assert.notEqual(world.actors[id].posting_residual.cash, 0);
  assert.notEqual(world.actors[id].posting_residual.capital_equity, 0);
  const restored = JSON.parse(JSON.stringify(world));
  post(restored, []);
  post(world, journal);
  assert.deepEqual(restored, world);
  const pool = world.actors[id];
  assert.equal(pool.cash, initialCash + 0.2048);
  assert.equal(pool.capital_equity, initialCash + 0.1024);
  assert.ok(Math.abs(verifyTurn(world, open, journal).pool_gap) < 1e-8);
  const later = { ...options, start_date: "1936-02-01" };
  assert.equal((await simulateTurn(world, later)).preview_digest, (await simulateTurn(restored, later)).preview_digest);
  for (const offset of [-0.0001, 0.0001]) {
    const broken = structuredClone(world);
    broken.actors[id].capital_equity += offset;
    assert.throws(() => verifyTurn(broken, open, journal), { metric: "pool_gap", subject: id });
  }
  assert.throws(() => verifyTurn(world, open, journal.slice(1)), { metric: "actor_cf_err" });
});

test("旧版摘要可重放，拒绝未知版本、降级及异常尾差", async () => {
  const legacy = await simulateTurn(opening(), { ...options, pool_accounting_version: 1 });
  assert.equal(legacy.preview_digest, "sha256:79738d4de946ee2bbc17482d483e284585e7a46b5d982c9c764448d634b62f71");
  assert.equal(legacy.snapshot.actors[id].posting_residual, undefined);
  const { snapshot } = await simulateTurn(opening(), { ...options, pool_accounting_version: 2 });
  await assert.rejects(simulateTurn(snapshot, { ...options, pool_accounting_version: 1 }), /不能降级/);
  await assert.rejects(simulateTurn(snapshot, { ...options, pool_accounting_version: 3 }), /未知银行记账版本/);
  snapshot.actors[id].posting_residual.cash = 0.0001;
  await assert.rejects(simulateTurn(snapshot, options), /银行尾差无效/);
});
