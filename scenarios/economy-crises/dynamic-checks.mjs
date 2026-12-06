import assert from "node:assert/strict";
import { applyOpeningAmendment, newWorld, simulateTurn } from "@worldsim/core";
import { runComparison } from "./campaign.mjs";
import { bank, commodity, household, mandate, organization, zone } from "./fixtures.mjs";

const date = "1936-01-01";
const version = "dynamic-market-v2";

function opening() {
  const world = newWorld();
  zone(world, "home", "HOME", "A", { food: 5 });
  zone(world, "abroad", "ABROAD", "B", { food: 1 });
  commodity(world, "food", 1);
  world.monetary = { version: "fixed-v1", reference_currency: "A", reserves: { A: "window-a", B: "window-b" },
    currencies: Object.fromEntries(["A", "B"].map(code => [code, { name: code, decimals: 2, opening_rate: 1 }])),
    rates: Object.fromEntries(["A", "B"].map(code => [code, { rate: 1, effective_date: date, version: code, source: "开局平价" }])),
  };
  organization(world, "window-a", "home", 0, { org_kind: "fx_reserve" });
  organization(world, "window-b", "abroad", 0, { org_kind: "fx_reserve" });
  organization(world, "seller", "abroad", 0, { inventory: { food: 100 }, market_min_prices: { food: 1 } });
  organization(world, "carrier", "home", 0);
  world.transport_links.channel = { id: "channel", from_zone_id: "abroad", to_zone_id: "home", carrier_org_id: "carrier",
    customs_org_id: null, phys_capacity: 100, unit_freight_cost: 0, unit_tariff: 0, transit_delay: 0, in_transit: [], last_flow: {} };
  mandate(world, "trade", "carrier", "transit_pass", "channel");
  return world;
}

export async function verifyWalletPriority() {
  const world = opening();
  household(world, "residents", "home", 4, 4, { l1_per_capita: { food: 1 }, foreign_wallets: { B: "wallet" }, reinvestment_rate: 0 });
  organization(world, "wallet", "home", 2, { org_kind: "foreign_wallet", currency: "B" });
  world.actors["window-b"].cash = 1;
  const { stressed: [month], control: [otherReport] } = await runComparison(world, date, 1, { policies: { fx_market: { regime: "fixed" } } },
    { policies: { fx_market: { regime: "fixed", reporting_currency: "B" } } }, { rulesVersion: version });
  const paid = month.logistics.settlements.flatMap(row => row.payments);
  assert.equal(paid.length, 2);
  assert.equal(paid[0].payer_currency, "B");
  assert.equal(paid[0].paid, 2);
  assert.equal(paid[0].conversions.length, 0);
  assert.equal(paid[1].payer_currency, "A");
  assert.equal(paid[1].paid, 1);
  assert.equal(paid[1].conversions[0].bought, 1);
  assert.equal(month.snapshot.actors.seller.cash, 3);
  assert.equal(month.snapshot.actors.wallet.cash, 0);
  assert.equal(month.snapshot.actors.residents.cash, 3);
  assert.ok(Math.abs(month.snapshot.actors.residents.l1_satisfaction - 0.75) < 1e-6);
  assert.equal(month.months[0].conservation.base_cash_err, 0);
  assert.deepEqual(month.snapshot.actors, otherReport.snapshot.actors);
  assert.deepEqual(month.logistics.settlements, otherReport.logistics.settlements);
  assert.equal(otherReport.accounts.actors.find(row => row.actor_id === "seller").reporting_currency, "B");
}

export async function verifyTreasuryOperations() {
  const world = opening();
  organization(world, "treasury", "home", 12, { org_kind: "state" });
  organization(world, "issuer", "home", 0, { org_kind: "issuer" });
  organization(world, "vendor", "home", 0, { inventory: { food: 200 }, market_min_prices: { food: 1 } });
  mandate(world, "issue", "treasury", "currency_issue", "treasury");
  world.mandates.issue.agent_id = "issuer";
  world.mandates.issue.params.maximum = 5;
  mandate(world, "redeem", "treasury", "currency_redeem", "treasury");
  world.mandates.redeem.agent_id = "issuer";
  world.mandates.redeem.params.maximum = 2;
  mandate(world, "public-order", "treasury", "public_procurement", "food");
  world.mandates["public-order"].params.maximum = 3;
  const rules = { policies: { treasury_money: [
    { mandate_id: "issue", operation: "issue", treasury_id: "treasury", amount: 5 },
    { mandate_id: "redeem", operation: "redeem", treasury_id: "treasury", amount: 2 },
  ], procurement: [{ mandate_id: "public-order", qty: 2, budget: 2, max_price: 5, delivery_months: 0 }] } };
  const { stressed: [period], control: [baseline] } = await runComparison(world, date, 1, rules, {},
    { monthsPerTurn: 3, rulesVersion: version });
  assert.equal(period.snapshot.actors.treasury.public_debt.issuer, 3);
  assert.equal(period.snapshot.actors.issuer.public_bonds.treasury, 3);
  assert.equal(period.snapshot.actors.issuer.issued_currency_liability, 3);
  const orders = period.snapshot.op_log.filter(row => row.op_type === "PublicProcurement");
  const paid = orders.reduce((sum, row) => sum + row.payload.paid, 0);
  assert.ok(paid > 0 && paid <= 3);
  assert.equal(period.snapshot.actors.vendor.cash, paid);
  assert.equal(period.snapshot.actors.treasury.cash, 12 + 3 - paid);
  assert.equal(baseline.snapshot.actors.vendor.cash, 0);
  assert.ok(period.months.every(month => month.conservation.base_cash_err === 0 && month.conservation.contract_err === 0));
}

export async function verifyDynamicFx() {
  const cases = [];
  for (const openingReserve of [1, 1.25, 1.5]) {
    const world = opening();
    household(world, "residents", "home", 4, 40, { l1_per_capita: { food: 1 }, reinvestment_rate: 0 });
    world.actors["window-b"].cash = openingReserve;
    const publicAssets = organization(world, "public-assets", "abroad", 20, { org_kind: "state" });
    mandate(world, "fx-support", publicAssets.id, "fx_intervention", "window-b");
    world.mandates["fx-support"].params.maximum = 10;
    const { stressed: [thin], control: [supported] } = await runComparison(world, date, 1,
      { policies: { fx_market: { regime: "floating" } } },
      { policies: { fx_market: { regime: "managed", lower_rates: { B: 1 }, upper_rates: { B: 1 },
        interventions: [{ mandate_id: "fx-support", asset_account: publicAssets.id, operation: "supply", amount: 10 }] } } },
      { monthsPerTurn: 3, rulesVersion: version });
    const consume = branch => branch.snapshot.l1_breakdown_logs.filter(row => row.pop_id === "residents").map(row => row.consumed_qty);
    assert.ok(consume(thin)[0] <= openingReserve + 1e-6 && consume(thin)[1] < 1e-6);
    assert.ok(consume(supported).every(qty => qty >= 2));
    assert.equal(supported.snapshot.actors[publicAssets.id].cash, 10);
    assert.ok(thin.snapshot.monetary.rates.B.rate > 2);
    assert.equal(supported.snapshot.monetary.rates.B.rate, 1);
    cases.push({ openingReserve, imports: consume(thin), managed: consume(supported), float: thin.snapshot.monetary.rates.B.rate });
  }
  const counterflow = opening();
  counterflow.actors["window-b"].cash = 20;
  counterflow.actors["window-a"].cash = 100;
  commodity(counterflow, "fuel", 1, "L2");
  counterflow.market_zones.home.prices.fuel = counterflow.market_zones.abroad.prices.fuel = 1;
  const exporter = organization(counterflow, "fuel-seller", "home", 0, { market_min_prices: { fuel: 1 }, inventory: { fuel: 20 } });
  counterflow.transport_links.return = { ...counterflow.transport_links.channel, id: "return", from_zone_id: "home", to_zone_id: "abroad" };
  mandate(counterflow, "return-trade", "carrier", "transit_pass", "return");
  household(counterflow, "residents", "home", 4, 15, { l1_per_capita: { food: 1 }, reinvestment_rate: 0 });
  household(counterflow, "fuel-users", "abroad", 12, 20, { l2_per_capita: { fuel: 1 }, reinvestment_rate: 0 });
  const { stressed: [bilateral] } = await runComparison(counterflow, date, 1, {}, { policies: { fx_market: { regime: "fixed" } } },
    { rulesVersion: version });
  assert.ok(bilateral.logistics.dispatches.some(row => row.shipper_id === exporter.id));
  assert.ok(bilateral.snapshot.monetary.rates.B.rate < 1);
  counterflow.actors["fuel-users"].cash = 1_000;
  counterflow.actors["residents"].cash = 100;
  const { stressed: [depreciating], control: [parity] } = await runComparison(counterflow, date, 1, {},
    { policies: { fx_market: { regime: "fixed" } } }, { monthsPerTurn: 3, rulesVersion: version });
  const fuelUnitCost = branch => branch.markets.filter(row => row.good_id === "fuel" && row.zone_id === "abroad" && row.volume > 0)
    .map(row => row.payments / row.volume);
  const costs = fuelUnitCost(depreciating);
  assert.ok(costs.length >= 2 && costs[1] > costs[0] && costs[1] > fuelUnitCost(parity)[1]);
  return { cases, counterflow: bilateral.snapshot.monetary.order_book };
}

export async function verifyUnifiedUses() {
  for (const purpose of ["L1", "L2", "L3", "portfolio", "procurement"]) {
    const world = opening();
    world.actors["window-b"].cash = 100;
    organization(world, "dear-local", "home", 0, { inventory: { food: 30 }, market_min_prices: { food: 4 } });
    const policies = { fx_market: { regime: "fixed" } };
    if (purpose === "procurement") {
      organization(world, "buyer", "home", 20, { org_kind: "state" });
      mandate(world, "procurement", "buyer", "public_procurement", "food");
      world.mandates.procurement.params.maximum = 20;
      policies.procurement = [{ mandate_id: "procurement", qty: 4, budget: 20, max_price: 6, delivery_months: 1 }];
    } else if (purpose === "portfolio") {
      world.market_zones.home.price_history = [{ food: 2 }, { food: 5 }];
      world.commodities.food.tier = "industrial";
      household(world, "buyer", "home", 1, 20, { reinvestment_rate: 1 });
    } else {
      world.commodities.food.tier = purpose;
      household(world, "buyer", "home", 4, 20, { [purpose.toLowerCase() + "_per_capita"]: { food: 1 }, reinvestment_rate: 0 });
    }
    const { stressed: [traded] } = await runComparison(world, date, 1, { policies }, { policies }, { rulesVersion: version });
    assert.ok(traded.logistics.dispatches.some(row => row.owner_id === "buyer" && row.shipper_id === "seller"), purpose);
    assert.equal(traded.snapshot.actors["dear-local"].inventory.food, 30);
    assert.ok(traded.snapshot.actors.seller.cash > 0);
    if (purpose === "portfolio") assert.ok(traded.snapshot.actors.buyer.trading_inventory.food > 0);
  }
}

export async function verifyHouseholdCurrencyChoice() {
  const world = opening();
  world.actors["window-b"].cash = 100;
  world.monetary.rate_history = [{ A: 1, B: 0.5 }, { A: 1, B: 1 }];
  bank(world, "bank", "home", 50);
  world.actors.bank.deposit_interest_rate = 0.02;
  household(world, "investing-pop", "home", 1, 20, { preferred_credit_pool_id: "bank", reinvestment_rate: 0.5 });
  const { stressed: [foreign], control: [saving] } = await runComparison(world, date, 1, {},
    { policies: { ban_portfolio_exchange: true } }, { rulesVersion: version });
  const first = foreign.snapshot.actors["investing-pop"];
  const second = saving.snapshot.actors["investing-pop"];
  assert.equal(first.cash, 10);
  assert.equal(foreign.snapshot.actors[first.foreign_wallets.B].cash, 10);
  assert.equal(second.cash, 10);
  assert.equal(second.deposits.bank, 10);
  assert.equal(saving.snapshot.actors.bank.deposits_in[second.id], 10);
  assert.ok(foreign.snapshot.op_log.some(row => row.actor_id === first.id && row.op_type === "HouseholdExchange"));
}

export async function verifyQuarterScheduling() {
  const world = opening();
  organization(world, "treasury", "home", 0, { org_kind: "state", isolated_reserves: { food: 5 } });
  mandate(world, "release", "treasury", "reserve_release", "treasury");
  world.mandates.release.params.quarterly_max = 3;
  const release = { cmd_id: "scheduled-release", source_type: "gm_override", source_ruling_id: "release",
    apply_phase: "stage4_logistics", economic_substep: 2, op_type: "ReleaseReserve", quantity_policy: "strict",
    authority_claim: { seat_id: null, operator_id: "host", principal_id: "treasury", actor_id: "treasury", mandate_id: "release",
      target_id: "treasury", effective_tick: 1 }, payload: { recipient: "treasury", good: "food", qty: 2 } };
  const options = { economy_version: version, start_date: date, months: 3, authority: { host_operator_ids: ["host"], seats: {} } };
  const result = await simulateTurn(world, { ...options, commands: [release,
    { ...release, cmd_id: "april-release", economic_substep: 3, quantity_policy: "best_effort" }] });
  assert.deepEqual(result.receipts.map(row => [row.effective_tick, row.economy_month, row.applied_qty]), [[1, 2, 2], [1, 3, 1]]);
  assert.equal(result.snapshot.actors.treasury.isolated_reserves.food, 2);
  assert.equal(world.actors.treasury.isolated_reserves.food, 5);
  await assert.rejects(simulateTurn(world, { ...options, commands: [release, { ...release, economic_substep: 3 }] }), /编号重复/u);
  await assert.rejects(simulateTurn(world, { ...options, months: 1, commands: [release] }), /月度生效期/u);
}

export async function verifyLegacyPortfolioTransfer() {
  const world = opening();
  const partner = household(world, "legal-owner", "home", 2, 7, { reinvestment_rate: 0 });
  const legacy = organization(world, "old-subaccount", "home", 10, { org_kind: "inventory_investor",
    inventory: { food: 3 }, foreign_wallets: { B: "wallet" } });
  organization(world, "wallet", "home", 8, { org_kind: "foreign_wallet", currency: "B" });
  const lender = bank(world, "bank", "home", 50);
  lender.deposits_in[legacy.id] = legacy.deposits[lender.id] = 4;
  lender.capital_equity -= 4;
  const amendment = { kind: "dynamic_economy", source: "专户登记的受益人", reason: "把商业持仓确权给真实住户",
    industries: [], portfolio_transfers: [{ account_id: legacy.id, owner_id: partner.id }] };
  const changed = applyOpeningAmendment(world, amendment);
  assert.equal(changed.actors[partner.id].cash, 17);
  assert.equal(changed.actors[partner.id].trading_inventory.food, 3);
  assert.equal(changed.actors[partner.id].foreign_wallets.B, "wallet");
  assert.equal(changed.actors[lender.id].deposits_in[partner.id], 4);
  assert.equal(changed.actors[legacy.id].cash, 0);
  assert.equal(world.actors[legacy.id].cash, 10);
  const rules = { policies: { fx_market: { regime: "fixed" }, ban_inventory_investment: true } };
  const { stressed: [settled] } = await runComparison(world, date, 1, rules, rules, { rulesVersion: version, amendment });
  assert.equal(settled.snapshot.actors[partner.id].foreign_wallets.B, "wallet");
  assert.equal(settled.conservation.contract_err, 0);
}
