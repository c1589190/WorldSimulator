import { test } from "node:test";
import assert from "node:assert/strict";
import { cheapestRoutes, SeasonLogistics } from "../dist/logistics.js";
import { clearPool, initializeMarketQuotas } from "../dist/market.js";
import { newWorld, copyWorld } from "../dist/state.js";
import { actor, commodity, link, mandate, zone } from "./fixtures.mjs";

const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-8, `${actual} != ${expected}`);
const bid = (buyer, qty, extra = {}) => ({
  buyer_id: buyer, desired_qty: qty, max_price: 100, budget: 100,
  purpose: "口粮", priority_tier: 1, intent_seq: 0, ...extra,
});
const offer = (seller, qty) => ({ seller_id: seller, qty });

function market(supply) {
  const world = newWorld();
  world.market_zones.A = zone("A");
  world.commodities.grain = commodity("grain", "L1");
  world.actors = {
    seller: actor("seller", "A", { inventory: { grain: supply } }),
    large: actor("large", "A", { cash: 100 }),
    small: actor("small", "A", { cash: 100 }),
  };
  return world;
}

test("最高愿付价跳点保留等价买单，十袋供给全部成交", () => {
  const world = market(10);
  const result = clearPool(world, "A", "grain", [offer("seller", 10)], [
    bid("large", 10, { max_price: 0.9 }), bid("small", 1, { max_price: 4 }),
  ]);
  assert.equal(result.price, 0.9);
  near(result.volume, 10);
  near(result.buys[0].bought_qty, 100 / 11);
  near(result.buys[1].bought_qty, 10 / 11);
  near(world.actors.seller.cash, result.payments);
});

test("灾年按购买力在 2 元出清，限价约束过剩和缺货报价", () => {
  const world = market(12);
  world.actors.small.cash = 4;
  const result = clearPool(world, "A", "grain", [offer("seller", 12)], [bid("large", 10), bid("small", 10, { budget: 4 })]);
  near(result.price, 2);
  near(result.buys[0].bought_qty, 10);
  near(result.buys[1].bought_qty, 2);
  world.mandates.cap = mandate("cap", "A", "price_cap", "seller");
  world.market_zones.A.price_caps.grain = 1.25;
  world.actors.seller.inventory.grain = 100;
  assert.ok(clearPool(world, "A", "grain", [offer("seller", 100)], [bid("large", 1)]).price <= 1.25);
  assert.ok(clearPool(world, "A", "grain", [], [bid("large", 1)]).price <= 1.25);
});

test("同户口粮和补种分账，同顺位换序保持价格、配给、余额和快照一致", () => {
  const world = market(5);
  world.market_zones.A.price_caps.grain = 1;
  world.mandates.cap = mandate("cap", "A", "price_cap", "seller");
  const original = copyWorld(world);
  const intents = [bid("large", 8, { budget: 8 }), bid("large", 1, { purpose: "补种", budget: 1 }),
    bid("small", 12, { budget: 0 })];
  const result = clearPool(world, "A", "grain", [offer("seller", 5)], intents);
  const reversed = clearPool(original, "A", "grain", [offer("seller", 5)], [...intents].reverse());
  assert.deepEqual(result, reversed);
  assert.deepEqual(world, original);
  near(result.volume, 5);
  const fills = Object.fromEntries(result.buys.filter(fill => fill.buyer_id === "large").map(fill => [fill.purpose, fill.bought_qty]));
  near(fills["口粮"], 40 / 9);
  near(fills["补种"], 5 / 9);
  assert.equal(world.actors.small.inventory.grain, undefined);
  near(world.actors.large.cash, 95);
});

function railwayWorld() {
  const world = market(100);
  for (const id of ["A", "B", "C", "D"]) world.market_zones[id] = zone(id, { grain: id === "A" ? 1 : 2 });
  const links = [
    link("ab-delay", "A", "B", "seller", { transit_delay: 1 }),
    link("ac", "A", "C", "seller", { unit_freight_cost: 0.12, phys_capacity: 100 }),
    link("cb", "C", "B", "seller", { unit_freight_cost: 0.12 }),
    link("bd", "B", "D", "seller", { unit_freight_cost: 0.12 }),
    link("ad", "A", "D", "seller", { unit_freight_cost: 0.70 }),
  ];
  for (const rail of links) {
    world.transport_links[rail.id] = rail;
    world.mandates[rail.id] = mandate(rail.id, rail.id, "transit_pass", "seller");
  }
  world.actors.buyerB = actor("buyerB", "B", { cash: 250 });
  world.actors.buyerD = actor("buyerD", "D", { cash: 210 });
  return world;
}

test("延迟直达与即时中转并存，路径遇容量用尽时重算", () => {
  const world = railwayWorld();
  const load = new Map(Object.values(world.transport_links).map(edge => [edge.id, edge.phys_capacity]));
  const routes = cheapestRoutes(world, "A", load);
  assert.deepEqual(routes.find(route => route.zone === "B" && route.ended_with_delay).links, ["ab-delay"]);
  assert.deepEqual(routes.find(route => route.zone === "D").links, ["ac", "cb", "bd"]);
  load.set("ac", 0);
  assert.deepEqual(cheapestRoutes(world, "A", load).find(route => route.zone === "D").links, ["ad"]);
});

test("断轨保留具名在途批次，路权恢复交付原付款收货方", () => {
  const world = railwayWorld();
  world.tick = 1;
  const ledger = [];
  const first = new SeasonLogistics(world, ledger, "net_margin");
  const result = first.clear([{ ...offer("seller", 50), good_id: "grain" }], [
    { ...bid("buyerB", 10), good_id: "grain" },
  ]);
  assert.equal(result.dispatches[0].shipper_id, "seller");
  assert.equal(result.dispatches[0].owner_id, "buyerB");
  assert.equal(result.dispatches[0].payer_id, "buyerB");
  assert.equal(result.dispatches[0].consignee_id, "buyerB");
  assert.equal(result.dispatches[0].carrier_id, "seller");
  assert.equal(result.dispatches[0].eta_tick, 2);
  world.mandates["ab-delay"].active = false;
  world.tick = 2;
  new SeasonLogistics(world, [], "net_margin").arrive();
  assert.equal(world.transport_links["ab-delay"].in_transit[0].status, "stranded");
  assert.equal(world.actors.buyerB.inventory.grain, undefined);
  world.tick = 3;
  world.mandates["ab-delay"].active = true;
  world.actors.richer = actor("richer", "B", { cash: 9000 });
  new SeasonLogistics(world, [], "net_margin").arrive();
  assert.equal(world.transport_links["ab-delay"].in_transit.length, 0);
  near(world.actors.buyerB.inventory.grain, 10);
  assert.equal(world.actors.richer.inventory.grain, undefined);
});

test("域外配额在本地和两条线路之间只扣一次并在新季重置", () => {
  const world = railwayWorld();
  Object.assign(world.actors.seller, {
    actor_type: "external_market", buy_caps: {}, sell_offers: { grain: 25 }, remaining_season_quota: {},
  });
  initializeMarketQuotas(world);
  const local = clearPool(world, "A", "grain", [offer("seller", 100)], [bid("large", 10)]);
  near(local.volume, 10);
  const rail = new SeasonLogistics(world, [], "net_margin");
  const shipped = rail.clear([{ ...offer("seller", 100), good_id: "grain", committed_local: 10 }], [
    { ...bid("buyerB", 99), good_id: "grain" }, { ...bid("buyerD", 99), good_id: "grain" },
  ]);
  assert.ok(shipped.dispatches.some(dispatch => dispatch.target_zone === "B"));
  assert.ok(shipped.dispatches.some(dispatch => dispatch.target_zone === "D"));
  assert.ok(shipped.dispatches.reduce((sum, dispatch) => sum + dispatch.qty, 0) <= 15 + 1e-8);
  near(world.actors.seller.remaining_season_quota.grain, 25 - (100 - world.actors.seller.inventory.grain));
  const followup = clearPool(world, "A", "grain", [offer("seller", 100)], [bid("small", 100)]);
  near(local.volume + shipped.dispatches.reduce((sum, dispatch) => sum + dispatch.qty, 0) + followup.volume, 25);
  near(world.actors.seller.inventory.grain, 75);
  assert.equal(shipped.diagnostics.find(row => row.zone_id === "A").committed_local, 10);
  initializeMarketQuotas(world);
  assert.equal(world.actors.seller.remaining_season_quota.grain, 25);
});
