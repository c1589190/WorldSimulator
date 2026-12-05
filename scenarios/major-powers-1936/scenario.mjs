import assert from "node:assert/strict";
import { newWorld } from "@worldsim/core";
import evidence from "./evidence.json" with { type: "json" };
import geography from "./geography.json" with { type: "json" };
import { capitals, goods, hubs, ports, zoneCalibration } from "./calibration.mjs";
import { openEconomy } from "./economy.mjs";
import { openPolitics } from "./politics.mjs";

const countries = Object.entries(evidence.countries).map(([id, row]) => ({
  ...row, id, currency: id === "DE" ? "RM" : row.currency,
}));
const currencyNames = { GBP: "英镑", USD: "美元", FRF: "法国法郎", RM: "帝国马克" };

function openGeography(world) {
  const overlay = { substrate_id: geography.substrate_id, province_controls: {}, stat_regions: {}, transport_link_bindings: {} };
  const zones = new Map(Object.values(zoneCalibration).flat().map(zone => [zone.id, zone]));
  for (const tile of geography.territory) {
    assert.ok(zones.has(tile.zone), "地理底册含未知市场区 " + tile.zone);
    const country = tile.zone.slice(0, 2);
    const region = country + "/state/" + tile.state;
    overlay.stat_regions[region] ??= { id: region, name: tile.name, province_ids: [], evidence_level: "estimated", source: geography.source };
    overlay.stat_regions[region].province_ids.push(tile.id);
    overlay.province_controls[tile.id] = { owner_id: country, controller_id: country, market_zone_id: tile.zone, stat_region_id: region };
  }
  for (const zone of zones.values()) if (zone.anchor !== null) {
    assert.equal(overlay.province_controls[zone.anchor]?.market_zone_id, zone.id, "市场区节点必须属于本市场");
  }
  world.overlay = overlay;
}

function openTrade(world, fiscal) {
  const pairs = Object.entries(hubs);
  function connect(from, to, { capacity, cost, tariff, delay, endpoints }) {
    const id = from + "->" + to;
    const origin = world.market_zones[from];
    const destination = world.market_zones[to];
    const carrier = from + "/carrier";
    world.transport_links[id] = { id, from_zone_id: from, to_zone_id: to, carrier_org_id: carrier,
      customs_org_id: tariff ? fiscal[destination.country_id].treasury : null, phys_capacity: capacity,
      unit_freight_cost: cost / origin.exchange_rate, unit_tariff: tariff / destination.exchange_rate,
      transit_delay: delay, in_transit: [], last_flow: {} };
    const mandate = "passage/" + id;
    world.mandates[mandate] = { id: mandate, principal_id: carrier, agent_id: carrier, target_ref: id,
      action: "transit_pass", active: true, starts_at_tick: 0, ends_before_tick: null, priority: 10, fee_rate: 0, params: {} };
    if (endpoints.every(point => point !== null)) world.overlay.transport_link_bindings[id] = {
      railway_ids: [], province_chain: endpoints, through_province_ids: [], mandate_id: mandate,
      required_controller_ids: { [endpoints[0]]: origin.country_id, [endpoints[1]]: destination.country_id },
    };
  }
  for (const [country, hub] of pairs) {
    const node = world.nodes[hub];
    for (const zone of zoneCalibration[country].filter(zone => zone.id !== hub)) {
      const config = { capacity: country === "US" ? 45000 : 23000, cost: country === "US" ? 0.42 : 0.23, tariff: 0, delay: 0 };
      connect(hub, zone.id, { ...config, endpoints: [node.province_id, zone.anchor] });
      connect(zone.id, hub, { ...config, endpoints: [zone.anchor, node.province_id] });
    }
    for (const [partner, destination] of pairs) {
      if (partner === country) continue;
      const atlantic = [country, partner].includes("US");
      const config = { capacity: atlantic ? 12000 : 7000, cost: atlantic ? 2.1 : 0.72, tariff: atlantic ? 0.65 : 0.40,
        delay: atlantic ? 1 : 0, endpoints: [ports[country], ports[partner]] };
      connect(hub, destination, config);
    }
  }
}

export function majorPowersOpening() {
  let world = newWorld();
  const date = evidence.as_of;
  const profiles = {};
  openGeography(world);
  for (const [id, row] of Object.entries(goods)) {
    const service = id === "services";
    world.commodities[id] = { id, name: row.name, base_price: row.base, tier: row.tier,
      kind: service ? "service" : "flow", trade_access: service ? "non_market" : "public", unit_transport_load: 1 };
  }
  const fiscal = {};
  for (const country of countries) fiscal[country.id] = openEconomy(world, country, zoneCalibration[country.id], capitals[country.id]);
  openTrade(world, fiscal);
  for (const country of countries) world = openPolitics(world, date, country, fiscal[country.id].treasury, profiles);
  world.monetary = {
    version: "fixed-v1", reference_currency: "USD", reserves: Object.fromEntries(countries.map(country => [country.currency, fiscal[country.id].reserve])),
    currencies: Object.fromEntries(countries.map(({ currency, usd_per_currency }) =>
      [currency, { name: currencyNames[currency], decimals: 4, opening_rate: usd_per_currency.value }])),
    rates: Object.fromEntries(countries.map(({ currency, usd_per_currency }) => [currency,
      { rate: usd_per_currency.value, source: usd_per_currency.source + " · " + usd_per_currency.scope,
        effective_date: date, version: "opening/" + currency }])),
  };
  const settings = { seats: [], scopes: [], spectators_enabled: true,
    measurements: { account_currency: "USD", good_units: Object.fromEntries(Object.entries(goods).map(([id, row]) => [id, row.unit])),
      transport_load_unit: "千吨等效载荷" },
    topology: { provinces: geography.territory.map(({ id, neighbors }) => ({ id, kind: "land", neighbor_ids: neighbors })), railways: [] },
  };
  return { date, world, settings, profiles };
}
