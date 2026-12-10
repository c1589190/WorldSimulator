import assert from "node:assert/strict";
import { newWorld } from "@worldsim/core";
import evidence from "./evidence.json" with { type: "json" };
import geography from "./geography.json" with { type: "json" };
import { capitals, currencyNames, goods, hubs, ports, zoneCalibration } from "./calibration.mjs";
import { openEconomy } from "./economy.mjs";
import { openPolitics } from "./politics.mjs";

const countries = Object.entries(evidence.countries).map(([id, row]) => ({
  ...row,
  id,
  currency: id === "DE" ? "RM" : row.currency,
}));

function openGeography(world) {
  const overlay = { substrate_id: geography.substrate_id, province_controls: {}, stat_regions: {}, transport_link_bindings: {} };
  const zones = new Map(Object.values(zoneCalibration).flat().map(zone => [zone.id, zone]));
  const regionSources = new Map((geography.stat_region_evidence ?? []).flatMap(({ country_id, state_ids, source }) =>
    state_ids.map(state => [`${country_id}/state/${state}`, source]),
  ));
  for (const tile of geography.territory) {
    assert.ok(zones.has(tile.zone), "地理底册含未知市场区 " + tile.zone);
    const country = tile.zone.slice(0, 2);
    const region = country + "/state/" + tile.state;
    overlay.stat_regions[region] ??= {
      id: region, name: tile.name, province_ids: [], evidence_level: "estimated", source: regionSources.get(region) ?? geography.source,
    };
    overlay.stat_regions[region].province_ids.push(tile.id);
    overlay.province_controls[tile.id] = { owner_id: country, controller_id: country, market_zone_id: tile.zone, stat_region_id: region };
  }
  for (const zone of zones.values()) {
    if (zone.anchor !== null) {
      assert.equal(overlay.province_controls[zone.anchor]?.market_zone_id, zone.id, "市场区节点必须属于本市场 " + zone.id);
    }
  }
  world.overlay = overlay;
}

function openTrade(world, fiscal) {
  const zoneAnchor = new Map(Object.values(zoneCalibration).flat().map(z => [z.id, z.anchor]));

  function connect(from, to, { capacity, cost, tariff, delay, endpoints }) {
    const id = from + "->" + to;
    if (world.transport_links[id]) return;
    const origin = world.market_zones[from];
    const destination = world.market_zones[to];
    const carrier = from + "/carrier";
    world.transport_links[id] = {
      id, from_zone_id: from, to_zone_id: to, carrier_org_id: carrier,
      customs_org_id: origin.country_id !== destination.country_id ? fiscal[destination.country_id].treasury : null,
      phys_capacity: capacity,
      unit_freight_cost: cost / origin.exchange_rate, unit_tariff: tariff / destination.exchange_rate,
      transit_delay: delay, in_transit: [], last_flow: {},
    };
    const mandate = "passage/" + id;
    world.mandates[mandate] = {
      id: mandate, principal_id: carrier, agent_id: carrier, target_ref: id,
      action: "transit_pass", active: true, starts_at_tick: 0, ends_before_tick: null, priority: 10, fee_rate: 0, params: {},
    };
    if (endpoints.every(point => point !== null && point !== undefined)) {
      world.overlay.transport_link_bindings[id] = {
        railway_ids: [], province_chain: endpoints, through_province_ids: [], mandate_id: mandate,
        required_controller_ids: { [endpoints[0]]: origin.country_id, [endpoints[1]]: destination.country_id },
      };
    }
    if (origin.country_id !== destination.country_id) {
      const tariffMandate = `econ/${destination.country_id}/tariff/${id}`;
      const dstTreasury = fiscal[destination.country_id].treasury;
      world.mandates[tariffMandate] = {
        id: tariffMandate, principal_id: dstTreasury, agent_id: dstTreasury, target_ref: id,
        action: "set_tariff", active: true, starts_at_tick: 0, ends_before_tick: null, priority: 10, fee_rate: 0, params: {},
      };
      fiscal[destination.country_id].mandates.push(tariffMandate);
    }
  }

  function connectBoth(a, b, opts) {
    connect(a, b, { ...opts, endpoints: [opts.endpoints?.[0] ?? zoneAnchor.get(a), opts.endpoints?.[1] ?? zoneAnchor.get(b)] });
    connect(b, a, { ...opts, endpoints: [opts.endpoints?.[1] ?? zoneAnchor.get(b), opts.endpoints?.[0] ?? zoneAnchor.get(a)] });
  }

  // 1. Domestic trunk links within each multi-zone country
  for (const [country, hub] of Object.entries(hubs)) {
    const hubAnchor = world.nodes[hub].province_id;
    for (const zone of zoneCalibration[country].filter(z => z.id !== hub)) {
      const cap = country === "US" ? 45000 : ["GB", "FR", "DE"].includes(country) ? 23000 : 12000;
      const cost = country === "US" ? 0.42 : 0.23;
      connectBoth(hub, zone.id, { capacity: cap, cost, tariff: 0, delay: 0, endpoints: [hubAnchor, zone.anchor] });
    }
  }

  // 2. Major-power international sea/rail corridors (GB, US, FR, DE)
  const majors = ["GB", "US", "FR", "DE"];
  for (const a of majors) {
    for (const b of majors) {
      if (a === b) continue;
      const atlantic = a === "US" || b === "US";
      connect(hubs[a], hubs[b], {
        capacity: atlantic ? 12000 : 7000,
        cost: atlantic ? 2.1 : 0.72,
        tariff: atlantic ? 0.65 : 0.40,
        delay: atlantic ? 1 : 0,
        endpoints: [ports[a], ports[b]],
      });
    }
  }

  // 3. Benelux customs union & Western European coal-steel-port rail/sea corridors
  const beneluxCorridors = [
    // Belgium-Luxembourg Economic Union (UEBL, zero tariff!)
    ["BE-WALLONIA", "LU-MINETTE", 6000, 0.25, 0.0, 0],
    // Belgium <-> Netherlands ports & Limburg
    ["BE-CENTRAL", "NL-PORT", 7500, 0.28, 0.15, 0],
    ["BE-WALLONIA", "NL-LIMBURG", 5000, 0.24, 0.15, 0],
    // Ruhr (DE-WEST) <-> Benelux coal-steel corridors
    ["DE-WEST", "NL-LIMBURG", 6500, 0.30, 0.30, 0],
    ["DE-WEST", "NL-PORT", 7000, 0.35, 0.30, 0],
    ["DE-WEST", "BE-WALLONIA", 6000, 0.35, 0.35, 0],
    ["DE-WEST", "LU-MINETTE", 4500, 0.32, 0.35, 0],
    // Lorraine/North France (FR-INDUSTRY) <-> Belgium & Luxembourg
    ["FR-INDUSTRY", "BE-WALLONIA", 6500, 0.30, 0.35, 0],
    ["FR-INDUSTRY", "LU-MINETTE", 5000, 0.28, 0.35, 0],
    ["FR-NORTH", "BE-CENTRAL", 5500, 0.35, 0.35, 0],
    // North Sea ports <-> Britain & Atlantic
    ["GB-INDUSTRY", "NL-PORT", 6500, 0.55, 0.35, 0],
    ["GB-INDUSTRY", "BE-CENTRAL", 6000, 0.55, 0.35, 0],
    ["US-EAST", "NL-PORT", 6000, 2.0, 0.55, 1],
    ["US-EAST", "BE-CENTRAL", 5000, 2.0, 0.55, 1],
  ];
  for (const [a, b, capacity, cost, tariff, delay] of beneluxCorridors) {
    connectBoth(a, b, { capacity, cost, tariff, delay });
  }

  // 4. European 1936 rail, sea, ore, coal, oil, and grain corridors (IT, SU, PL, CS, ES, AT, HU, RO, SE)
  const europeanCorridors = [
    // Central & Eastern European rail network
    ["DE-NORTH", "PL-CENTRAL", 8500, 0.42, 0.35, 0],
    ["DE-WEST", "PL-SOUTH", 8000, 0.45, 0.35, 0],
    ["DE-SOUTH", "CS-BOHEMIA", 7500, 0.35, 0.35, 0],
    ["DE-SOUTH", "AT-DANUBE", 7000, 0.34, 0.30, 0],
    ["PL-CENTRAL", "SU-CENTER", 9000, 0.65, 0.45, 0],
    ["PL-SOUTH", "CS-BOHEMIA", 6500, 0.32, 0.35, 0],
    ["PL-SOUTH", "CS-SLOVAKIA", 5500, 0.30, 0.35, 0],
    ["PL-SOUTH", "SU-UKRAINE", 8500, 0.55, 0.45, 0],
    ["CS-BOHEMIA", "AT-DANUBE", 6000, 0.28, 0.30, 0],
    ["CS-SLOVAKIA", "HU-DANUBE", 5500, 0.28, 0.30, 0],
    ["AT-DANUBE", "HU-DANUBE", 6000, 0.28, 0.25, 0],
    ["AT-DANUBE", "IT-NORTH", 7000, 0.48, 0.35, 0],
    ["HU-DANUBE", "RO-TRANSYLVANIA", 6000, 0.38, 0.35, 0],
    ["RO-SOUTH", "SU-UKRAINE", 8500, 0.48, 0.40, 0],
    // Mediterranean, Alpine & Iberian links
    ["FR-SOUTH", "IT-NORTH", 8000, 0.45, 0.35, 0],
    ["FR-SOUTH", "ES-NORTH", 6500, 0.42, 0.35, 0],
    ["GB-SOUTH", "ES-CENTRAL", 7500, 0.82, 0.40, 0],
    ["GB-SOUTH", "IT-SOUTH", 8000, 0.95, 0.40, 0],
    ["IT-SOUTH", "RO-SOUTH", 7500, 0.78, 0.35, 0],
    ["IT-SOUTH", "SU-UKRAINE", 8000, 0.85, 0.45, 0],
    ["US-EAST", "IT-NORTH", 8000, 2.20, 0.60, 1],
    ["US-EAST", "ES-NORTH", 6500, 1.95, 0.55, 1],
    // Baltic & North Sea ore-coal corridors
    ["SE-NORTH", "DE-NORTH", 8000, 0.52, 0.25, 0],
    ["SE-SOUTH", "DE-NORTH", 8500, 0.42, 0.25, 0],
    ["SE-SOUTH", "GB-INDUSTRY", 8500, 0.58, 0.30, 0],
    ["SE-SOUTH", "PL-CENTRAL", 6500, 0.45, 0.30, 0],
    ["SE-SOUTH", "SU-CENTER", 7000, 0.50, 0.35, 0],
  ];
  for (const [a, b, capacity, cost, tariff, delay] of europeanCorridors) {
    connectBoth(a, b, { capacity, cost, tariff, delay });
  }

  for (const [id, chain] of Object.entries(geography.transport_province_chains ?? {})) {
    const binding = world.overlay.transport_link_bindings[id];
    assert.ok(binding, "地理底册含未知运输通道 " + id);
    assert.equal(chain[0], binding.province_chain[0], "运输通道起点与剧本不一致 " + id);
    assert.equal(chain.at(-1), binding.province_chain.at(-1), "运输通道终点与剧本不一致 " + id);
    binding.province_chain = chain;
    binding.railway_scope = "segments";
  }
}

export function defaultOpening() {
  let world = newWorld();
  const date = evidence.as_of;
  const profiles = {};
  openGeography(world);

  for (const [id, row] of Object.entries(goods)) {
    const service = id === "services";
    world.commodities[id] = {
      id, name: row.name, base_price: row.base, tier: row.tier,
      kind: "flow", trade_access: "public", unit_transport_load: service ? 1e15 : 1,
    };
  }

  const fiscal = {};
  for (const country of countries) {
    fiscal[country.id] = openEconomy(world, country, zoneCalibration[country.id], capitals[country.id]);
  }
  openTrade(world, fiscal);

  for (const country of countries) {
    world = openPolitics(world, date, country, fiscal[country.id], profiles);
  }

  world.monetary = {
    version: "fixed-v1",
    reference_currency: "USD",
    reserves: Object.fromEntries(countries.map(country => [country.currency, fiscal[country.id].reserve])),
    currencies: Object.fromEntries(countries.map(({ currency, usd_per_currency }) => [
      currency,
      { name: currencyNames[currency], decimals: 4, opening_rate: usd_per_currency.value },
    ])),
    rates: Object.fromEntries(countries.map(({ currency, usd_per_currency }) => [
      currency,
      {
        rate: usd_per_currency.value,
        source: usd_per_currency.source + " · " + usd_per_currency.scope,
        effective_date: date,
        version: "opening/" + currency,
      },
    ])),
  };

  const settings = {
    seats: [],
    scopes: [],
    spectators_enabled: true,
    measurements: {
      account_currency: "USD",
      good_units: Object.fromEntries(Object.entries(goods).map(([id, row]) => [id, row.unit])),
      transport_load_unit: "千吨等效载荷",
    },
    topology: {
      provinces: geography.territory.map(({ id, neighbors }) => ({ id, kind: "land", neighbor_ids: neighbors })),
      railways: [],
    },
  };

  return { date, world, settings, profiles };
}
