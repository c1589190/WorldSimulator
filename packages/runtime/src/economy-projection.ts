import { passageBlocker, transportLinkCapacity, type CanonicalWorldSnapshot, type Id, type LogisticsResult } from "@worldsim/core";
import type {
  BriefingPacket, EconomyAccount, EconomyBank, EconomyGood, EconomyMarket, EconomyTimePoint, EconomyUnit, MapLink,
  TimelineNode, VisibilityScope, WorkbenchCurrency, WorkbenchMap, WorkbenchMeasurements,
} from "./contracts.js";
import type { TurnPreview } from "@worldsim/core";
import { currenciesAt } from "./currency-view.js";
import { populationRows } from "./population.js";
import { transportActivity } from "./transport-activity.js";

type World = CanonicalWorldSnapshot;
type Account = World["actors"][Id];
const sum = (values: Iterable<number>) => {
  let total = 0;
  for (const value of values) total += value;
  return total;
};
const numeric = (value: unknown) => typeof value === "number" ? value : null;
const amounts = (values: Readonly<Record<Id, number>> | undefined) => Object.values(values ?? {});
const currentRows = (rows: World["sna_unit_logs"], world: World) =>
  rows.filter(row => row.tick === world.tick && (world.economy_month === undefined || row.month === world.economy_month));
export const fxReserve = (actor: Account) => actor.actor_type === "organization" && actor.org_kind === "fx_reserve";
export const privateSettlementAccount = (actor: Account) => actor.actor_type === "organization" &&
  (actor.org_kind === "fx_reserve" || actor.org_kind === "freight_escrow");

interface Access {
  actors: readonly Account[];
  accounts: boolean;
  sna: boolean;
  production: boolean;
  money: WorkbenchCurrency | undefined;
  permit: (actor: Account) => boolean;
  packet: BriefingPacket | undefined;
  scoped: boolean;
  spectator: boolean;
  market: (id: Id) => boolean;
  country: (id: Id) => boolean;
  fiscal: (countryId: Id) => boolean;
  marketFiscal: (zoneId: Id) => boolean;
}

export function economyAccess(world: World, role: WorkbenchMap["audience"], scope?: VisibilityScope, packet?: BriefingPacket): Access {
  const owned = new Set(scope?.owned_actor_ids);
  const permit = (actor: Account) => (role === "host" || !privateSettlementAccount(actor)) && (!scope || owned.has(actor.id));
  const actors = Object.values(world.actors).filter(permit);
  const accounts = !scope || scope.allowed_query_views.includes("accounts");
  const sna = !scope || scope.allowed_query_views.includes("sna");
  const production = sna || Boolean(scope?.allowed_query_views.includes("capacity"));
  const markets = new Set<Id>(Object.keys(packet?.map?.markets ?? {}));
  if (scope && (accounts || production)) for (const actor of actors) markets.add(actor.market_zone_id);
  const money = scope ? packet?.monetary : currenciesAt(world);
  const scoped = Boolean(scope);
  const market = (id: Id) => (!scope || markets.has(id));
  const fiscal = (countryId: Id) => {
    if (!scoped) return true;
    if (!accounts && !sna) return false;
    const treasuryId = world.state_economy?.[countryId]?.tax_code.treasury_id;
    const treasury = treasuryId ? world.actors[treasuryId] : undefined;
    return Boolean(treasury && permit(treasury));
  };
  const marketFiscal = (zoneId: Id) => {
    if (!scoped) return true;
    if (!market(zoneId)) return false;
    const zone = world.market_zones[zoneId];
    if (!zone) return false;
    if (fiscal(zone.country_id)) return true;
    const fiscalAccountId = zone.decree?.fiscal_account_id;
    const fiscalActor = fiscalAccountId ? world.actors[fiscalAccountId] : undefined;
    return Boolean(fiscalActor && permit(fiscalActor));
  };
  return { actors, accounts, sna, production, money, permit, packet, scoped, spectator: role === "spectator",
    market,
    country: (id: Id) => actors.some(actor => actor.country_id === id) ||
      Object.values(world.market_zones).some(zone => zone.country_id === id && (!scope || markets.has(zone.id))),
    fiscal,
    marketFiscal };
}

function currencyRate(currency: Id | null, money?: WorkbenchCurrency) {
  if (!money) return 1;
  if (!currency) return null;
  return currency === money.reference ? 1 : money.rates[currency]?.rate ?? null;
}

export function marketSummary(world: World, zone: World["market_zones"][Id], access: Access): EconomyMarket {
  const seen = access.packet?.map?.markets[zone.id];
  const prices = access.scoped ? seen?.prices : zone.prices;
  const quotes = access.scoped ? seen?.exchange_rate : world.monetary
    ? currencyRate(zone.currency, access.money) : zone.exchange_rate;
  const rate = prices && (access.money ? currencyRate(zone.currency, access.money) : quotes ?? null);
  const provinces = access.scoped ? access.packet?.map?.provinces : world.overlay?.province_controls;
  return { id: zone.id, name: zone.name, country_id: zone.country_id, currency: zone.currency,
    province_count: Object.values(provinces ?? {}).filter(item => item.market_zone_id === zone.id).length,
    ...(quotes == null ? {} : { exchange_rate: quotes }), ...(prices ? { prices } : {}),
    ...(zone.decree ? { decree: zone.decree } : {}),
    ...(zone.public_satisfaction !== undefined ? { public_satisfaction: zone.public_satisfaction } : {}),
    ...(zone.l2_satisfaction !== undefined ? { l2_satisfaction: zone.l2_satisfaction } : {}),
    ...(zone.unemployment_rate !== undefined ? { unemployment_rate: zone.unemployment_rate } : {}),
    ...(zone.unrest !== undefined ? { unrest: zone.unrest } : {}),
    reference_prices: rate == null ? {} : Object.fromEntries(Object.entries(prices ?? {}).map(([id, price]) => [id, price * rate])) };
}

const selectActors = (access: Access, country: Id, market?: Id) => access.actors.filter(actor =>
  (market ? actor.market_zone_id === market : actor.country_id === country) && access.market(actor.market_zone_id));
const selectUnits = (world: World, access: Access, country: Id, market?: Id) => access.production
  ? Object.values(world.units).filter(unit => (market ? unit.market_zone_id === market :
      (world.market_zones[unit.market_zone_id]?.country_id ?? unit.country_id) === country) && access.market(unit.market_zone_id) &&
      world.actors[unit.operator_id] && access.permit(world.actors[unit.operator_id]!)) : [];

// 跨币种不能用本币报价除以统一参考价。节点自带各市场的首期价格，席位收到的报价不含这份历史。
function localPriceIndex(world: World, markets: EconomyMarket[], scoped: boolean) {
  const opening = world.tick === 0 && !world.economy_month;
  const ratios = markets.flatMap(zone => {
    const first = scoped ? undefined : world.market_zones[zone.id]?.price_history[0];
    return Object.entries(zone.prices ?? {}).flatMap(([id, price]) => {
      const base = first?.[id] ?? (opening ? price : 0);
      return base > 1e-9 && price > 1e-9 ? [price / base] : [];
    });
  });
  return ratios.length ? sum(ratios) / ratios.length : null;
}

export function economyPoint(node: TimelineNode, access: Access, country: Id, market?: Id): EconomyTimePoint {
  const world = node.snapshot;
  const actors = selectActors(access, country, market);
  const markets = Object.values(world.market_zones).filter(zone => zone.country_id === country &&
    (!market || zone.id === market) && access.market(zone.id)).map(zone => marketSummary(world, zone, access));
  const units = selectUnits(world, access, country, market);
  const output = new Map<Id, number>();
  for (const unit of units) for (const [id, qty] of Object.entries(unit.last_outputs)) {
    output.set(id, (output.get(id) ?? 0) + qty);
  }
  const unitIds = new Set(units.map(unit => unit.id));
  const unitRows = access.sna ? currentRows(world.sna_unit_logs, world).filter(row => unitIds.has(String(row.unit_id))) : [];
  const canReadFiscal = access.fiscal(country);
  const fiscal = canReadFiscal ? world.fiscal_reports?.filter(row => row.country_id === country).at(-1) : undefined;
  const nationalIndex = !market && fiscal && fiscal.month === world.economy_month ? numeric(fiscal.avg_price_index) : null;
  const fiscalRate = currencyRate(typeof fiscal?.currency === "string" ? fiscal.currency : null, access.money);
  const fiscalValue = (key: string) => numeric(fiscal?.[key]) === null || fiscalRate === null ? null : Number(fiscal?.[key]) * fiscalRate;
  const treasuryId = world.state_economy?.[country]?.tax_code.treasury_id;
  const treasury = canReadFiscal ? actors.find(actor => actor.id === treasuryId) : undefined;
  const rates = actors.flatMap(actor => actor.actor_type === "credit_pool" && access.accounts ? [{
    actor, loans: sum(Object.values(actor.loans_out).map(loan => loan.principal)) * (currencyRate(actor.currency ?? null, access.money) ?? 0),
    deposits: sum(amounts(actor.deposits_in)) * (currencyRate(actor.currency ?? null, access.money) ?? 0),
  }] : []);
  const weightedRate = (kind: "loans" | "deposits", field: "base_interest_rate" | "deposit_interest_rate") => {
    const weight = sum(rates.map(entry => entry[kind]));
    if (weight) return sum(rates.map(entry => entry[kind] * entry.actor[field])) / weight;
    return rates.length ? sum(rates.map(entry => entry.actor[field])) / rates.length : null;
  };
  const cash = (actor: Account) => {
    const rate = currencyRate(actor.currency ?? null, access.money);
    return rate === null ? null : rate * actor.cash;
  };
  const balances = access.accounts ? actors.map(cash) : [];
  return { node: { node_hash: node.node_hash, branch: node.branch, sim_date: node.sim_date, tick: world.tick },
    currency: access.money?.reference ?? null, output: Object.fromEntries(output), markets,
    bank_rates: Object.fromEntries(rates.map(({ actor }) => [actor.id, { loan: actor.base_interest_rate, deposit: actor.deposit_interest_rate }])),
    indicators: {
      cash: balances.length && balances.every(value => value !== null) ? sum(balances as number[]) : null,
      treasury_cash: treasury ? cash(treasury) : null,
      output_at_base_prices: unitRows.length ? sum(unitRows.map(row => numeric(row.output_constant_price) ?? 0)) : null,
      tax: fiscalValue("tax_total"), spending: fiscalValue("spend_total"), fiscal_balance: fiscalValue("fiscal_balance"),
      public_debt: fiscalValue("sovereign_debt_outstanding"), price_index: nationalIndex ?? localPriceIndex(world, markets, access.scoped),
      loan_rate: weightedRate("loans", "base_interest_rate"), deposit_rate: weightedRate("deposits", "deposit_interest_rate"),
      unemployment_rate: numeric(fiscal?.unemployment_rate),
      avg_l1_satisfaction: numeric(fiscal?.avg_l1_satisfaction),
      ...(numeric(fiscal?.avg_l2_satisfaction) !== null ? { avg_l2_satisfaction: numeric(fiscal?.avg_l2_satisfaction) } : {}),
      ...(numeric(fiscal?.avg_public_satisfaction) !== null ? { avg_public_satisfaction: numeric(fiscal?.avg_public_satisfaction) } : {}),
      ...(numeric(fiscal?.avg_unrest) !== null ? { avg_unrest: numeric(fiscal?.avg_unrest) } : {}),
      fiscal_shortfall: fiscalValue("fiscal_shortfall"),
      suspended_banks: numeric(fiscal?.suspended_banks),
      lolr_issued: fiscalValue("lolr_issued"),
    },
  };
}

export function economyUnits(world: World, access: Access, country: Id, market?: Id,
  journal?: TurnPreview["journal"]): EconomyUnit[] {
  const rows = new Map(currentRows(world.sna_unit_logs, world).map(row => [row.unit_id, row]));
  const projects = Object.values(world.expansion_orders);
  const paid = new Map<Id, number>();
  const used = new Map<Id, Map<Id, number>>();
  for (const entry of journal ?? []) {
    if ("month" in entry && entry.month !== world.economy_month) continue;
    if (entry.type === "money" && entry.category === "maintenance" && entry.reference) {
      paid.set(entry.reference, (paid.get(entry.reference) ?? 0) + entry.qty);
    } else if (entry.type === "flow" && entry.category === "input" && entry.reference?.endsWith("/upkeep")) {
      const id = entry.reference.slice(0, -"/upkeep".length);
      const materials = used.get(id) ?? new Map<Id, number>();
      materials.set(entry.good, (materials.get(entry.good) ?? 0) + entry.qty);
      used.set(id, materials);
    }
  }
  return selectUnits(world, access, country, market).map(unit => {
    const operator = world.actors[unit.operator_id]!;
    const recipe = world.recipes[unit.active_recipe_id] ?? null;
    const bound = [...new Set(unit.bound_fund_ids)].flatMap(id => world.funds[id] ? [world.funds[id]!] : []);
    const accounts = access.sna ? rows.get(unit.id) ?? null : null;
    const installed = accounts ? unit.last_installed_scale : recipe?.fund_per_scale
      ? sum(bound.filter(fund => fund.fund_type === recipe.fund_type && fund.operator_id === unit.operator_id &&
        (!fund.compatible_recipes.length || fund.compatible_recipes.includes(recipe.id)) &&
        (fund.bound_project_id === null || fund.bound_project_id === unit.target_project_id)).map(fund => fund.capacity)) *
          unit.line_efficiency / recipe.fund_per_scale : 0;
    const local = operator.location_inventory_qty;
    const buckets = access.accounts ? (local ? Object.values(local[unit.node_id] ?? {}) :
      [operator.inventory, operator.trading_inventory, operator.isolated_reserves]) : [];
    const inventory = new Map<Id, number>();
    for (const bucket of buckets) for (const [good, qty] of Object.entries(bucket ?? {})) {
      inventory.set(good, (inventory.get(good) ?? 0) + qty);
    }
    const { id, name, market_zone_id, line_state, last_scale, last_outputs, last_bottleneck, last_shortfall_scale,
      last_wc_borrowed, wage_regime } = unit;
    return { unit: { id, name, market_zone_id, line_state, last_scale, last_outputs, last_bottleneck, last_shortfall_scale,
      last_wc_borrowed: access.accounts ? last_wc_borrowed : 0, wage_regime },
    operator: { id: operator.id, name: operator.name, ...(operator.actor_type === "organization" && operator.industry_id
      ? { industry_id: operator.industry_id } : {}) },
    recipe, currency: operator.currency ?? world.market_zones[market_zone_id]?.currency ?? null,
    installed_scale: installed, utilization: world.tick > 0 && installed > 0 ? last_scale / installed : null,
    labor: access.sna ? unit.labor_bindings.flatMap(binding => {
      const pop = world.actors[binding.pop_id];
      return pop && access.permit(pop) ? [{ ...binding, name: pop.name }] : [];
    }) : [],
    accounts, inventory: Object.fromEntries(inventory), inventory_scope: local ? "location" : "operator",
    funds: bound.map(({ id, fund_type, capacity, spec_rating, depreciation_rate, depletable_reserve, valuation_per_unit, upkeep }) => {
      const terms = upkeep ?? (unit.expansion ? {
        contractor: unit.expansion.contractor, cost_per_capacity: unit.expansion.maintenance_per_capacity,
        ...(unit.expansion.maintenance_material_per_capacity ? { material_per_capacity: unit.expansion.maintenance_material_per_capacity } : {}),
      } : undefined);
      return { id, fund_type, capacity, spec_rating, depreciation_rate, depletable_reserve, valuation_per_unit,
        maintenance_paid: journal ? paid.get(id) ?? 0 : null, maintenance_materials: Object.fromEntries(used.get(id) ?? []),
        ...(terms && (!access.scoped || (world.actors[terms.contractor] && access.permit(world.actors[terms.contractor]!)))
          ? { upkeep: terms } : {}) };
    }),
    orders: access.accounts ? projects.filter(order => order.unit_id === unit.id).map(order => {
      if (!order.construction || !access.scoped || (world.actors[order.construction.contractor] &&
        access.permit(world.actors[order.construction.contractor]!))) return order;
      const { construction: _private, ...rest } = order;
      return rest;
    }) : [],
    };
  });
}

export function economyBanks(world: World, access: Access, country: Id, market?: Id): EconomyBank[] {
  if (!access.accounts) return [];
  return selectActors(access, country, market).flatMap(actor => {
    if (actor.actor_type !== "credit_pool") return [];
    const loans = Object.values(actor.loans_out);
    const loanTotal = sum(loans.map(loan => loan.principal));
    const deposits = sum(amounts(actor.deposits_in));
    return [{ id: actor.id, name: actor.name, market_zone_id: actor.market_zone_id, currency: actor.currency ?? null,
      cash: actor.cash, deposits, loans: loanTotal,
      overdue: sum(loans.filter(loan => loan.overdue_ticks > 0).map(loan => loan.principal)),
      nonperforming: sum(loans.filter(loan => loan.overdue_ticks > 0 && loan.overdue_ticks >= loan.overdue_threshold).map(loan => loan.principal)),
      equity: actor.capital_equity, reserve_ratio: actor.reserve_ratio, cash_to_deposits: deposits > 0 ? actor.cash / deposits : null,
      capital_ratio: loanTotal > 0 ? actor.capital_equity / loanTotal : null, min_capital_ratio: actor.min_capital_ratio,
      deposit_rate: actor.deposit_interest_rate, loan_rate: actor.base_interest_rate, suspended: actor.liquidity_suspended ?? false,
      ...(actor.cash_by_currency && Object.keys(actor.cash_by_currency).length > 0 ? { cash_by_currency: { ...actor.cash_by_currency } } : {}),
      depositors: Object.entries(actor.deposits_in).flatMap(([id, amount]) => {
        const owner = world.actors[id];
        return owner && access.permit(owner) ? [{ id, name: owner.name, amount }] : [];
      }),
      borrowers: loans.flatMap(({ collateral_fund_id: _fund, guarantor_id: _guarantor, ...loan }) => {
        const borrower = world.actors[loan.borrower_id];
        return borrower && access.permit(borrower) ? [{ id: borrower.id, name: borrower.name, loan }] : [];
      }),
    }];
  });
}

export function economyAccounts(world: World, access: Access, country: Id): EconomyAccount[] {
  if (!access.accounts && !access.sna) return [];
  const rows = new Map(currentRows(world.sna_actor_logs, world).map(row => [row.actor_id, row]));
  return selectActors(access, country).flatMap(actor => {
    const statement = access.sna ? rows.get(actor.id) ?? null : null;
    if (!access.accounts && !statement) return [];
    return [{ id: actor.id, name: actor.name, kind: actor.actor_type, market_zone_id: actor.market_zone_id,
      currency: actor.currency ?? null, cash: actor.cash,
      ...(access.accounts && actor.cash_by_currency && Object.keys(actor.cash_by_currency).length > 0
        ? { cash_by_currency: { ...actor.cash_by_currency } } : {}),
      deposits: sum(amounts(actor.deposits)), loans: sum(amounts(actor.loans)), statement }];
  });
}

export function economyGoods(world: World, ids: Iterable<Id>, measures?: WorkbenchMeasurements): EconomyGood[] {
  return [...new Set(ids)].sort().map(id => {
    const unit = measures?.good_units?.[id];
    return { id, name: world.commodities[id]?.name ?? id, ...(unit ? { unit } : {}) };
  });
}

export function marketPopulation(world: World, access: Access, market: Id) {
  if (!access.sna) return [];
  return populationRows(world, id => {
    const actor = world.actors[id];
    return Boolean(actor && actor.market_zone_id === market && access.permit(actor));
  }).map(row => ({ ...row, work: row.work.filter(work => {
    const operator = world.actors[world.units[work.unit_id]?.operator_id ?? ""];
    return operator && access.permit(operator);
  }) }));
}

export function marketLinks(node: TimelineNode, access: Access, market: Id, report?: LogisticsResult, prior?: World): MapLink[] {
  const connects = (link: { from_zone_id: Id; to_zone_id: Id }) => link.from_zone_id === market || link.to_zone_id === market;
  if (access.scoped) return (access.packet?.map?.links ?? []).filter(link => connects(link) &&
    access.market(link.from_zone_id) && access.market(link.to_zone_id));
  const world = node.snapshot;
  const activity = report ? transportActivity(world, report, prior) : undefined;
  return Object.values(world.transport_links).filter(link => connects(link) &&
    !(access.spectator && Object.hasOwn(world.waterborne?.waterways ?? {}, link.id))).map(link => {
    const geometry = world.overlay?.transport_link_bindings[link.id];
    const blocker = passageBlocker(world, link.id);
    const flows = activity?.get(link.id);
    return { id: link.id, from_zone_id: link.from_zone_id, to_zone_id: link.to_zone_id, as_of_turn: world.tick,
      passable: !blocker, capacity: blocker ? 0 : transportLinkCapacity(world, link.id), ...(blocker ? { blocker } : {}),
      province_chain: geometry?.province_chain ?? [], railway_ids: geometry?.railway_ids ?? [],
      through_province_ids: geometry?.through_province_ids ?? [],
      batches: link.in_transit.filter(batch => !access.spectator || !batch.journey?.legs.some(leg => leg.voyage_id))
        .map(batch => ({ id: batch.batch_id, good_id: batch.good_id, qty: batch.qty,
        eta_tick: batch.eta_tick, status: batch.status })), ...(flows ? { activity: flows } : {}),
    };
  });
}
