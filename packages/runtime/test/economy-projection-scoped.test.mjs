import assert from "node:assert/strict";
import { test } from "node:test";
import { newWorld } from "@worldsim/core";
import { actor, node, zone } from "../../core/test/fixtures.mjs";
import { CampaignRuntime } from "../dist/index.js";

test("持国库权限的执行席可获取 state_economy、财政与市场报告、M1 法令及多币余额，军事旁席仍受隔离", t => {
  const world = newWorld();
  world.commodities.grain = {
    id: "grain", name: "Grain", kind: "flow", trade_access: "public",
    tier: "L1", unit_transport_load: 1, base_price: 2,
  };
  world.market_zones["A-SOUTH"] = {
    ...zone("A-SOUTH", { grain: 2 }, "A"),
    currency: "CURR_A",
    price_caps: { grain: 2.5 },
    ration_tiers: { grain: { "pop-a": 10 } },
    funded_shortfall: { grain: 3 },
    decree: {
      unit_of_account: "CURR_A",
      tax_currencies: ["CURR_A"],
      settlement_policy: { mode: "multi_currency", allowed_currencies: ["CURR_B"] },
      fiscal_account_id: "treasury-A",
      tax_code: { corporate_profit_tax: 0.2, treasury_id: "treasury-A" },
      minimum_wage: 1,
      wage_priority: true,
      collective_bargaining_weight: 0.3,
      price_caps: { grain: 2.5 },
      ration_tiers: { grain: { "pop-a": 10 } },
      min_reserve_ratio: 0.1,
      deposit_insurance: true,
      ban_inventory_investment: false,
      ban_portfolio_exchange: false,
      open_offer_shares: {},
      public_pricing_owners: [],
      governance_status: "core",
    },
  };
  world.nodes["A-SOUTH"] = node("A-SOUTH", "A-SOUTH", "A");
  world.actors["treasury-A"] = {
    ...actor("treasury-A", "A-SOUTH", { country_id: "A", org_kind: "treasury", currency: "CURR_A", cash: 500 }),
    cash_by_currency: { CURR_A: 500, CURR_B: 40 },
  };
  world.actors["pop-a"] = actor("pop-a", "A-SOUTH", { country_id: "A", currency: "CURR_A", cash: 100 });
  world.actors["military-A"] = actor("military-A", "A-SOUTH", { country_id: "A", org_kind: "military", currency: "CURR_A", cash: 60 });
  world.actors["fx-reserve-A"] = actor("fx-reserve-A", "A-SOUTH", { country_id: "A", org_kind: "fx_reserve", currency: "CURR_B", cash: 900 });

  world.state_economy = {
    A: {
      country_id: "A",
      tax_code: { corporate_profit_tax: 0.2, treasury_id: "treasury-A" },
      budget: null,
      central_bank: {
        policy_rate: 0.03,
        min_reserve_ratio: 0.1,
        deposit_insurance: true,
        lolr_facility_cap: 100,
        reserve_currency: "CURR_A",
      },
      regulation: { minimum_wages: { "A-SOUTH": 1 } },
      sovereign_bonds: {
        "bond-public": {
          bond_id: "bond-public", issuer_treasury_id: "treasury-A", holder_id: "pop-a",
          currency: "CURR_A", principal: 50, coupon_rate: 0.04, issued_month: 1, maturity_month: 13,
        },
        "bond-fx": {
          bond_id: "bond-fx", issuer_treasury_id: "treasury-A", holder_id: "fx-reserve-A",
          currency: "CURR_A", principal: 99, coupon_rate: 0.04, issued_month: 1, maturity_month: 13,
        },
      },
    },
  };
  world.fiscal_reports = [{
    country_id: "A", month: 1, currency: "CURR_A",
    tax_sales: 10, tax_corporate: 5, tax_wealth: 0, tax_inventory: 0, tax_tariff: 0, tax_total: 15,
    spend_military: 4, spend_public_service: 3, spend_social_transfer: 2, spend_procurement: 0,
    spend_public_works: 0, spend_local_grant: 0, spend_debt_interest: 1, spend_total: 10,
    fiscal_balance: 5, fiscal_shortfall: 0, bonds_requested: 0, bonds_sold_market: 0,
    bonds_sold_cb: 0, bonds_unsubscribed: 0, sovereign_debt_outstanding: 50, sovereign_defaulted: 0,
    lolr_issued: 0, suspended_banks: 0, avg_l1_satisfaction: 0.96, unemployment_rate: 0.04, avg_price_index: 1.01,
  }];
  world.market_reports = [{
    zone_id: "A-SOUTH", month: 1, unit_of_account: "CURR_A", governance_status: "core",
    assessed_tax: 15, collected_tax: 15, turnover_by_currency: { CURR_A: 120, CURR_B: 15 },
  }];

  const runtime = new CampaignRuntime(":memory:");
  t.after(() => runtime.close());
  const host = runtime.initialize({
    spectators_enabled: true,
    seats: [
      { seat_id: "exec-seat", tier: 2, actor_ids: ["treasury-A", "pop-a", "military-A"], mandate_ids: [] },
      { seat_id: "war-seat", tier: 2, actor_ids: ["military-A"], mandate_ids: [] },
    ],
    scopes: [
      { scope_id: "s-exec", seat_id: "exec-seat", owned_actor_ids: ["treasury-A", "pop-a", "military-A"],
        intel_channels: [], allowed_query_views: ["accounts", "sna", "map", "capacity"] },
      { scope_id: "s-war", seat_id: "war-seat", owned_actor_ids: ["military-A"],
        intel_channels: [], allowed_query_views: ["accounts", "forces", "map"] },
    ],
  }, world, "1936-01-01");

  const execBind = runtime.bindSeat(host, "main", "exec-seat", "agent/exec", "ai_agent");
  const warBind = runtime.bindSeat(host, "main", "war-seat", "agent/war", "ai_agent");
  const plan = runtime.prepareRound(host, "main");
  runtime.lockRoundBase(host, plan.round_id);
  const drafts = runtime.deliveryDrafts(host, "main").map(({ draft_id, version, digest }) => ({ draft_id, version, digest }));
  runtime.approveDeliveries(host, drafts);
  runtime.deliver(host, drafts);

  const execView = runtime.countryEconomyView(execBind.active_session_token, "main", "A");
  assert.ok(execView.state_economy, "exec-seat must receive state_economy");
  assert.ok(execView.state_economy.sovereign_bonds["bond-public"]);
  assert.equal(execView.state_economy.sovereign_bonds["bond-fx"], undefined, "fx_reserve bonds remain redacted for seat");
  assert.equal(execView.fiscal_reports.length, 1);
  assert.equal(execView.market_reports?.length, 1);
  assert.equal(execView.current.indicators.treasury_cash, 500);
  assert.equal(execView.current.indicators.tax, 15);
  assert.equal(execView.current.indicators.spending, 10);
  assert.equal(execView.current.indicators.fiscal_balance, 5);
  assert.equal(execView.current.indicators.public_debt, 50);
  assert.equal(execView.current.indicators.unemployment_rate, 0.04);
  assert.equal(execView.current.indicators.avg_l1_satisfaction, 0.96);
  const treasuryAccount = execView.accounts.find(a => a.id === "treasury-A");
  assert.deepEqual(treasuryAccount?.cash_by_currency, { CURR_A: 500, CURR_B: 40 });

  const execMarket = runtime.marketDetailView(execBind.active_session_token, "main", "A-SOUTH");
  assert.equal(execMarket.decree?.governance_status, "core");
  assert.equal(execMarket.market_reports?.[0]?.collected_tax, 15);
  assert.equal(execMarket.commodities[0].price_cap, 2.5);
  assert.equal(execMarket.commodities[0].funded_shortfall, 3);
  assert.deepEqual(execMarket.commodities[0].ration, { "pop-a": 10 });
  assert.equal(execMarket.regulation?.minimum_wages["A-SOUTH"], 1);

  const warView = runtime.countryEconomyView(warBind.active_session_token, "main", "A");
  assert.equal(warView.state_economy, undefined, "war-seat without treasury must not see state_economy");
  assert.deepEqual(warView.fiscal_reports, []);
  assert.equal(warView.market_reports, undefined);
  assert.equal(warView.current.indicators.treasury_cash, null);
  assert.equal(warView.current.indicators.tax, null);
  assert.equal(warView.current.indicators.unemployment_rate, null);
});
