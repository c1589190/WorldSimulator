import assert from "node:assert/strict";
import test from "node:test";
import { allocateLocalSales, quoteLocalMarket } from "../dist/local-pricing.js";

const bid = (buyer_id, desired_qty, budget, max_price) => ({
  buyer_id, desired_qty, budget, max_price, purpose: "subsistence", priority_tier: 0, intent_seq: 0,
});
const offer = (seller_id, qty, ask, holding_cost = 0) => ({ seller_id, qty, ask, holding_cost });

test("大卖方对残余需求的最优点可以在两个折点之间", () => {
  const buyers = [bid("fixed", 2, 16, 8), bid("budget", 4, 8, 8)];
  const sellers = [offer("lead", 2, 2), offer("rival-a", 1.5, 1), offer("rival-b", 1.5, 1)];
  const strategic = quoteLocalMarket(buyers, sellers, 2, undefined, 0.01, { mode: "strategic", minimum_seller_share: 0.4 });
  const competitive = quoteLocalMarket(buyers, sellers, 2, undefined, 0.01, { mode: "competitive" });
  assert.equal(strategic.quote.price, 4);
  assert.deepEqual(strategic.listed.find(item => item.seller_id === "lead"), offer("lead", 1, 4));
  assert.equal(competitive.quote.price, 8 / 3);
  assert.equal(allocateLocalSales(competitive.listed, 5).get("lead"), 2);
});

test("法定限价挡住所有卖方时，上期成交价不触发交易", () => {
  const result = quoteLocalMarket([bid("buyer", 2, 20, 8)], [offer("seller", 2, 4)], 5, 2, 0.01, { mode: "strategic" });
  assert.deepEqual(result.quote, { price: 5, tiered: false, tradable: false });
});

test("同价卖方按可售量分配，先兑现低要价供给", () => {
  const listed = [offer("same-a", 2, 2), offer("cheaper", 2, 1), offer("same-b", 6, 2)];
  assert.deepEqual([...allocateLocalSales(listed, 6)], [["cheaper", 2], ["same-a", 1], ["same-b", 3]]);
});
