import assert from "node:assert/strict";
import { newWorld } from "@worldsim/core";
import { history } from "../benelux-1936/history.mjs";
import { runComparison } from "./campaign.mjs";
import { commodity, household, mandate, organization, plant, zone } from "./fixtures.mjs";

export async function verifyWalloniaTrade() {
  const date = "1936-01-01";
  const world = newWorld();
  const home = "BE-WALLONIA";
  const abroad = "GB-COAL";
  zone(world, home, "BE", "BEF", { coal: 4, iron: 2, steel: 12, machinery: 30 });
  zone(world, abroad, "GB", "GBP", { coal: 0.02 });
  for (const [id, price] of [["coal", 4], ["iron", 2], ["steel", 12], ["machinery", 30]]) commodity(world, id, price, "industrial");
  const annual = Object.fromEntries(history.BE.industries.filter(row => row[0] === home).map(([, id, qty]) => [id, qty]));
  const owners = household(world, "walloon-owners", home, 5, 1_000, { reinvestment_rate: 0 });
  const workers = household(world, "walloon-workers", home, 5_000, 0, { reinvestment_rate: 0 });
  const makers = {};
  for (const id of ["coal", "iron", "steel", "machinery"]) {
    const agent = organization(world, "walloon-" + id, home, 5_000, { org_kind: "enterprises", industry_id: id,
      market_min_prices: { [id]: id === "coal" ? 4 : world.market_zones[home].prices[id] * 0.65 } });
    const capacity = id === "machinery" ? 40 : annual[id] / 12;
    const unit = plant(world, agent, id, capacity, { pop_id: workers.id, requested_workers: capacity, wage_per_hour: 0.5,
      signed_month: 0, contract_months: 4 });
    world.funds[unit].owner_id = owners.id;
    makers[id] = { unit, agent };
  }
  makers.steel.agent.inventory = { coal: 20, iron: 200 };
  world.recipes[makers.steel.unit].flow_inputs = { coal: 0.5, iron: 0.5 };
  world.recipes[makers.machinery.unit].flow_inputs = { steel: 1 };
  const miner = organization(world, "british-coal", abroad, 500, { org_kind: "enterprises", industry_id: "coal",
    market_min_prices: { coal: 0.02 }, inventory: { coal: 1_000 } });
  plant(world, miner, "coal", 500);
  const buyers = organization(world, "machine-buyers", home, 6_000);
  Object.assign(buyers, { actor_type: "external_market", sell_offers: {}, buy_caps: { machinery: 30 }, remaining_season_quota: {} });
  organization(world, "be-window", home, 50_000, { org_kind: "fx_reserve" });
  organization(world, "gb-window", abroad, 500, { org_kind: "fx_reserve" });
  const carrier = organization(world, "channel-carrier", home, 0);
  world.transport_links.channel = { id: "channel", from_zone_id: abroad, to_zone_id: home, carrier_org_id: carrier.id,
    customs_org_id: null, phys_capacity: 400, unit_freight_cost: 0.25, unit_tariff: 0, transit_delay: 1, in_transit: [], last_flow: {} };
  mandate(world, "channel-passage", carrier.id, "transit_pass", "channel");
  mandate(world, "window-control", "gb-window", "fx_intervention", "gb-window");
  organization(world, "sterling-fund", abroad, 0, { org_kind: "state" });
  world.mandates["window-control"].agent_id = "sterling-fund";
  world.mandates["window-control"].params.maximum = 500;
  world.monetary = {
    version: "fixed-v1", reference_currency: "BEF", reserves: { BEF: "be-window", GBP: "gb-window" },
    currencies: { BEF: { name: "比利时法郎", opening_rate: 1, decimals: 2 }, GBP: { name: "英镑", opening_rate: 100, decimals: 3 } },
    rates: { BEF: { rate: 1, source: "受控试算平价", version: "BEF", effective_date: date },
      GBP: { rate: 100, source: "受控试算平价", version: "GBP", effective_date: date } },
  };
  const fixed = { policies: { fx_market: { regime: "fixed" } } };
  const withdraw = { policies: { fx_market: { regime: "managed", lower_rates: { GBP: 100 }, upper_rates: { GBP: 100 },
    interventions: [{ mandate_id: "window-control", operation: "withdraw", asset_account: "sterling-fund", amount: 500 }] } } };
  const { stressed: [connected], control: [foreignExchangeUnavailable] } = await runComparison(world, date, 1, fixed, withdraw,
    { monthsPerTurn: 3, rulesVersion: "dynamic-market-v2", includeLedger: true, summarize: (preview, _date, _ms, ledger) => ({ ...preview, ledger }) });
  const imports = connected.logistics.dispatches.filter(row => row.shipper_id === miner.id && row.owner_id === makers.steel.agent.id);
  assert.ok(imports.length > 0);
  assert.ok(imports.some(shipment => connected.logistics.arrivals.some(arrival => arrival.batch_id === shipment.batch_id)));
  assert.equal(foreignExchangeUnavailable.logistics.dispatches.length, 0);
  assert.equal(connected.ledger.economy_month, 3);
  assert.ok(connected.ledger.rows.every(row => row.month === 3));
  assert.equal(connected.ledger.industries.filter(row => row.country_id === "BE").length, 4);
  const crossing = connected.ledger.external_cash_flows.find(row => row.country_id === "GB" && row.currency === "GBP");
  assert.ok(crossing && crossing.inflows > 0);
  assert.equal(foreignExchangeUnavailable.ledger.external_cash_flows.length, 0);
  for (const { unit } of Object.values(makers)) assert.equal(connected.snapshot.funds[unit].owner_id, owners.id);
  const wages = preview => preview.journal.filter(row => row.type === "money" && row.category === "wage" && row.payee === workers.id)
    .reduce((sum, line) => sum + line.qty, 0);
  const downstream = preview => preview.snapshot.sna_unit_logs.filter(row => row.unit_id === makers.machinery.unit)
    .reduce((sum, row) => sum + Number(row.output_qty.machinery ?? 0), 0);
  const coalOrders = preview => preview.markets.filter(row => row.good_id === "coal").flatMap(row => row.buys)
    .filter(row => row.buyer_id === makers.steel.agent.id).reduce((order, row) => ({
      qty: order.qty + row.bought_qty, paid: order.paid + row.paid_money,
    }), { qty: 0, paid: 0 });
  assert.ok(downstream(connected) > 0 && wages(connected) > 0);
  const traded = coalOrders(connected);
  const domestic = coalOrders(foreignExchangeUnavailable);
  assert.ok(domestic.qty > 0 && traded.paid / traded.qty < domestic.paid / domestic.qty);
  return { imports: imports.reduce((sum, row) => sum + row.qty, 0), household_wages: wages(connected),
    control_wages: wages(foreignExchangeUnavailable), downstream_output: downstream(connected),
    control_downstream_output: downstream(foreignExchangeUnavailable),
    import_cost_per_unit: traded.paid / traded.qty, domestic_cost_per_unit: domestic.paid / domestic.qty };
}
