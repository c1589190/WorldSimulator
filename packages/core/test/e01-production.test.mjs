import assert from 'node:assert/strict';
import test from 'node:test';
import { readBaseline } from '../../../scenarios/default/baseline.mjs';
import { simulateTurn } from '../dist/index.js';
import { coupledOpening } from '../../../scenarios/economy-crises/coupled.mjs';
import { inputBids } from '../dist/market/bids.js';
import { allocateAndPayLabor, produce } from '../dist/production.js';

const { world: opening } = await readBaseline();
const id = 'DE-NORTH/manufactures';
function split(n, history = true) {
  const world = structuredClone(opening);
  world.economy_month = 4;
  const original = world.units[id], asset = world.funds[id];
  const operator = world.actors[original.operator_id];
  operator.inventory.manufactures = 1800;
  const rows = [];
  for (let i = 0; i < n; i++) {
    const key = i ? `${id}/${i}` : id;
    const unit = structuredClone(original);
    world.funds[key] = { ...asset, id: key, capacity: asset.capacity / n };
    Object.assign(unit, { id: key, bound_fund_ids: [key], last_installed_scale: asset.capacity / n,
      last_scale: history ? 1800 / n : 0, last_outputs: history ? { manufactures: 1800 / n } : {} });
    const [binding] = unit.labor_bindings;
    binding.signed_month = 1;
    binding.requested_workers /= n;
    world.units[key] = unit;
    rows.push(unit);
  }
  return { world, rows, operator };
}
function run({ world, rows, operator }, version = 2) {
  const journal = [];
  world.production_version = version;
  allocateAndPayLabor(world, journal, {});
  produce(world, journal, () => {}, true);
  const sum = fn => rows.reduce((s, u) => s + fn(u, u.labor_bindings[0]), 0);
  return [sum((u,b) => b.contracted_hours), sum((u,b) => b.actual_hours_worked),
    sum(u => u.last_scale), sum((u,b) => b.wage_accrued), operator.cash, operator.inventory.coal ?? 0,
    operator.inventory.steel ?? 0, operator.inventory.manufactures];
}
function close(actual, expected) {
  expected.forEach((x,i) => assert.ok(Math.abs(actual[i] - x) < 1e-6, `${actual} vs ${expected}`));
}
test('E01 旧版保留蓝图 2.2 的续约拆分偏差', () => {
  const result = [1,2,4].map(n => run(split(n), 1).slice(0,4));
  assert.deepEqual(result.map(row => row.map(x => +x.toFixed(4))), [
    [3563222, 3206899.6344, 1860.1506, 155623.8873],
    [534483.3, 534483.3, 310.0251, 23061.504], [0,0,0,0],
  ]);
});
for (const history of [false,true]) test(`E01 ${history ? '续约' : '无历史'} 记录拆分不改变经营总量`, () => {
  const single = run(split(1,history));
  for (const n of [2,4]) {
    const fixture = split(n,history);
    fixture.world.units = Object.fromEntries(Object.entries(fixture.world.units).reverse());
    close(run(fixture), single);
  }
});

test('E01 联产品逐项比较，未到期部分继续履约，严重积压可停产', () => {
  const fixture = split(2);
  const { world, operator, rows } = fixture;
  world.recipes[id].flow_outputs.grain = 0.5;
  for (const row of rows) row.last_outputs.grain = 450;
  operator.inventory.grain = 1800;
  rows[1].labor_bindings[0].signed_month = 3;
  close(run(fixture), [3563222 * (1 + 0.15) / 2]);
  assert.equal(rows[1].labor_bindings[0].signed_month, 3);
  const glut = split(4);
  glut.operator.inventory.manufactures = 4500;
  close(run(glut), [0,0,0,0]);
});

test('E01 异地或隔离库存不压低本地续约，异地原料不可直接投产', () => {
  const fixture = split(2);
  const { operator } = fixture;
  operator.inventory.manufactures = 9000;
  operator.isolated_reserves.manufactures = 9000;
  operator.location_inventory_qty = {
    'DE-NORTH': { inventory: { manufactures: 1800 } },
    remote: { inventory: { manufactures: 7200, coal: operator.inventory.coal } },
  };
  close(run(fixture), [3563222,0,0,0]);
  close([operator.inventory.coal], [2046.16566]);
});

test('E01 同质生产的下期投入订单只占一次可购量', () => {
  function orders(n) {
    const fixture = split(n);
    const { world, operator } = fixture;
    run(fixture);
    const supplier = world.actors['DE-NORTH/coal-operator'];
    supplier.inventory.coal = 110;
    supplier.inventory.steel = 100;
    const bids = inputBids(world, [world.commodities.coal, world.commodities.steel], [supplier, operator]);
    return bids.filter(b => b.buyer_id === operator.id).map(b => [b.good_id,b.desired_qty,b.budget,b.max_price]);
  }
  const single = orders(1);
  assert.deepEqual(single.map(([good,qty]) => [good,Math.round(qty)]), [['coal',110],['steel',20]]);
  for (const n of [2,4]) {
    const bids = orders(n);
    assert.deepEqual(bids.map(row => row[0]), single.map(row => row[0]));
    bids.forEach((row,i) => close(row.slice(1), single[i].slice(1)));
  }
});

test('E01 现金紧张时同质用工按共享预算缩减，按合计工资舍入', () => {
  for (const guaranteed of [false,true]) {
    const results = [1,2,4].map(n => {
      const fixture = split(n);
      fixture.operator.cash = 80123.4567;
      for (const unit of fixture.rows) unit.labor_bindings[0].is_guaranteed = guaranteed;
      return run(fixture);
    });
    assert.ok(results[0][0] > 0 && results[0][0] < 3563222);
    for (const result of results.slice(1)) close(result,results[0]);
  }
});

test('E01 同质拆分连续三次月结保持生产、工资、库存和计划一致', async () => {
  async function trajectory(n) {
    let world = coupledOpening();
    const key = 'steel-plant';
    const unit = world.units[key], fund = world.funds[key];
    delete unit.expansion;
    unit.labor_bindings[0].requested_workers /= n;
    fund.capacity /= n;
    for (let i = 1; i < n; i++) {
      const part = `${key}-${i}`;
      world.units[part] = { ...structuredClone(unit), id: part, bound_fund_ids: [part] };
      world.funds[part] = { ...structuredClone(fund), id: part };
    }
    const observations = [];
    for (const month of [1,2,3]) {
      const result = await simulateTurn(world, { economy_version: 'dynamic-market-v2', production_version: 2,
        start_date: `1936-0${month}-01`, months: 1 });
      world = result.snapshot;
      const rows = Object.values(world.units).filter(u => u.operator_id === 'steel');
      const sum = fn => rows.reduce((s,u) => s + fn(u, u.labor_bindings[0]), 0);
      const firm = world.actors.steel;
      observations.push([sum(u => u.last_scale),sum(u => u.planned_scale),sum((u,b) => b.contracted_hours),
        sum((u,b) => b.actual_hours_worked),sum((u,b) => b.wage_accrued),firm.cash,firm.inventory.materials ?? 0,
        firm.inventory.steel ?? 0,world.actors.workers.cash]);
    }
    return observations;
  }
  const single = await trajectory(1);
  assert.ok(single.every(row => row[0] > 0));
  for (const n of [2,4]) (await trajectory(n)).forEach((row,i) => close(row, single[i]));
});

test('E01 扩建不重复工时工资，独立节点沿用生产版本并重放', async () => {
  const options = { economy_version: 'dynamic-market-v2', start_date: '1936-01-01', months: 1 };
  const old = await simulateTurn(coupledOpening(), options);
  assert.equal(old.snapshot.production_version, undefined);
  const first = await simulateTurn(coupledOpening(), { ...options, production_version: 2 });
  const batches = Object.values(first.snapshot.units).filter(u => u.id.startsWith('BATCH/'));
  assert.ok(batches.length > 0);
  for (const batch of batches) {
    const [binding] = batch.labor_bindings;
    assert.ok(binding.requested_workers > 0);
    assert.deepEqual([binding.actual_hours_worked,binding.contracted_hours,binding.wage_accrued,binding.wage_paid_stage1], [0,0,0,0]);
  }
  assert.deepEqual(first.journal, old.journal);
  const next = { ...options, start_date: '1936-02-01', months: 2 };
  const resumed = await simulateTurn(first.snapshot, next);
  const replay = await simulateTurn(JSON.parse(JSON.stringify(first.snapshot)), next);
  assert.equal(resumed.snapshot.production_version, 2);
  assert.equal(resumed.state_hash, replay.state_hash);
  assert.equal(resumed.preview_digest, replay.preview_digest);
  assert.ok(batches.some(b => resumed.snapshot.units[b.id].last_installed_scale > 0));
  for (const { conservation } of [...first.months, ...resumed.months]) {
    for (const [key,value] of Object.entries(conservation)) if (key !== 'tick') assert.ok(Math.abs(value) < 1e-5, key);
  }
});
