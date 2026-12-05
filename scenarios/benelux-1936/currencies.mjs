const source = "美联储 1935 年年报表 36，1935 年 12 月美元月均交叉报价。LUF 按 1935 年比卢法定平价。";
export const beneluxRates = { BEF: 1, NLG: 5 * 67.7696 / 16.8565, LUF: 1.25 };

export function configureBeneluxMoney(world, settings, reserveInReference = 18000) {
  const codes = { BE: "BEF", NL: "NLG", LU: "LUF" };
  const names = { BEF: "比利时法郎", NLG: "荷兰盾", LUF: "卢森堡法郎" };
  const rateOf = currency => beneluxRates[currency];
  const money = {
    version: "fixed-v1", reference_currency: "BEF",
    currencies: Object.fromEntries(Object.entries(beneluxRates).map(([code, rate]) => [code, { name: names[code], decimals: 2, opening_rate: rate }])),
    rates: Object.fromEntries(Object.entries(beneluxRates).map(([code, rate]) => [code,
      { rate, effective_date: "1936-01-01", source, version: "opening/" + code }])),
    reserves: {},
  };
  for (const zone of Object.values(world.market_zones)) {
    zone.currency = codes[zone.country_id];
    zone.exchange_rate = rateOf(zone.currency);
    for (const table of [zone.prices, zone.price_caps]) for (const good of Object.keys(table)) table[good] /= zone.exchange_rate;
  }
  for (const actor of Object.values(world.actors)) {
    actor.currency = world.market_zones[actor.market_zone_id].currency;
    actor.cash /= rateOf(actor.currency);
  }
  for (const unit of Object.values(world.units)) {
    for (const binding of unit.labor_bindings) binding.wage_per_hour /= rateOf(world.actors[unit.operator_id].currency);
  }
  for (const fund of Object.values(world.funds)) fund.valuation_per_unit /= rateOf(world.actors[fund.operator_id].currency);
  for (const claim of Object.values(world.claims)) {
    if (claim.asset === "money") claim.rate_or_amount /= rateOf(world.actors[claim.payer_id].currency);
  }
  for (const link of Object.values(world.transport_links)) {
    link.unit_freight_cost /= rateOf(world.actors[link.carrier_org_id].currency);
    if (link.customs_org_id) link.unit_tariff /= rateOf(world.actors[link.customs_org_id].currency);
  }
  for (const [country, code] of Object.entries(codes)) {
    const account = world.actors[country + "-state"];
    const id = "clearing/" + code;
    money.reserves[code] = id;
    world.actors[id] = {
      ...structuredClone(account), id, name: names[code] + "清算储备", org_kind: "fx_reserve", inventory: {},
      cash: reserveInReference / rateOf(code),
    };
  }
  settings.measurements.account_currency = "BEF";
  world.monetary = money;
}
