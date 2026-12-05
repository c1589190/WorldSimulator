import assert from "node:assert/strict";
import test from "node:test";
import { applyOpeningAmendment } from "../dist/index.js";
import { takeBalances, verifyTurn } from "../dist/audit.js";
import { SeasonLogistics } from "../dist/logistics.js";
import { settlePayments } from "../dist/settlement.js";
import { atlanticOpening } from "../../../scenarios/atlantic-fx/scenario.mjs";

function openShipment(funding) {
  const { world } = atlanticOpening({ dollarWindow: funding });
  world.tick = 1;
  world.actors["reserve/A/USD"].cash = funding;
  const link = world.transport_links["GB/DE"];
  link.transit_delay = 1;
  world.transport_links = { [link.id]: link };
  world.actors["GB/producers"].inventory.energy = 100;
  return world;
}

test("第三币种货款消耗中转储备，并分别按本币入账", () => {
  const world = openShipment(12);
  const journal = [];
  const baseline = takeBalances(world);
  const logistics = new SeasonLogistics(world, journal, "net_margin");
  const settlement = logistics.clear(
    [{ seller_id: "GB/producers", good_id: "energy", qty: 100 }],
    [{ buyer_id: "DE/households", good_id: "energy", desired_qty: 80, budget: 400, max_price: 8, purpose: "subsistence", priority_tier: 1, intent_seq: 0 }],
  );
  assert.equal(settlement.dispatches.length, 1);
  const payment = settlement.settlements[0].payments[0];
  assert.equal(payment.invoice_currency, "USD");
  assert.equal(payment.invoice_amount, 12);
  assert.equal(payment.payer_currency, "EUR");
  assert.equal(payment.recipient_currency, "GBP");
  assert.deepEqual(payment.conversions.map(({ from, to }) => [from, to]), [["EUR", "USD"], ["USD", "GBP"]]);
  assert.equal(world.actors["reserve/A/USD"].cash, 0);
  assert.ok(verifyTurn(world, baseline, journal).base_cash_err < 1e-9);
  const buyer = world.actors["DE/households"];
  const updated = applyOpeningAmendment(world, { kind: "exchange_rate", currency: "USD",
    before: world.monetary.rates.USD.rate, after: world.monetary.rates.USD.rate * 1.25,
    source: "验收", reason: "验证已付款批次", effective_date: "2024-04-01" });
  updated.tick = 2;
  const arrivalJournal = [];
  new SeasonLogistics(updated, arrivalJournal, "net_margin").arrive();
  assert.equal(updated.actors[buyer.id].cash, buyer.cash);
  assert.equal(updated.actors[buyer.id].inventory.energy, settlement.dispatches[0].qty);
  assert.ok(arrivalJournal.every(entry => entry.type !== "money"));
});

test("同一批的两个付款义务共享储备，失败时余额和流水保持原值", () => {
  const world = openShipment(12);
  const payer = world.actors["DE/households"];
  const recipient = world.actors["GB/producers"];
  const bill = { recipient, category: "market_trade", currency: "USD", perUnit: 7 };
  const before = structuredClone(world);
  const journal = [];
  assert.throws(() => settlePayments(world, payer, [bill, bill], 1, journal, "too-many"), /清算资金不足/);
  assert.deepEqual(world, before);
  assert.deepEqual(journal, []);
});

test("缺少指定第三币种渠道时，汇率存在仍不足以成交", () => {
  const world = openShipment(12);
  world.monetary.channels = world.monetary.channels.filter(line => line.from !== "USD" || line.to !== "GBP");
  const journal = [];
  const logistics = new SeasonLogistics(world, journal, "net_margin");
  const result = logistics.clear([{ seller_id: "GB/producers", good_id: "energy", qty: 100 }],
    [{ buyer_id: "DE/households", good_id: "energy", desired_qty: 10, budget: 100, max_price: 8, purpose: "subsistence", priority_tier: 1, intent_seq: 0 }]);
  assert.equal(result.dispatches.length, 0);
  assert.equal(result.diagnostics.find(row => row.zone_id === "GB").unshipped_reason, "missing_quote");
  assert.equal(world.actors["GB/producers"].inventory.energy, 100);
  assert.deepEqual(journal, []);
});
