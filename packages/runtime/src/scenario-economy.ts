import { compareIds, type Amounts, type CommodityTier, type MarketZone, type MonetarySystem, type Organization,
  type Pop, type WorldState } from "@worldsim/core";
import { z } from "zod";

const goodId = z.string().regex(/^[\p{L}\p{N}_.-]{1,64}$/u).refine(id =>
  id !== "prototype" && !Object.hasOwn(Object.prototype, id), "请使用商品编号");
const amount = z.number().nonnegative();
const positive = z.number().positive();

export const industrySchema = z.strictObject({
  good: goodId.describe("商品编号，同区同商品合并为一个行业"),
  monthly_output: positive.describe("每月满产数量，实际产量取决于工时、原料、资金和需求"),
  unit: z.string().trim().min(1).max(32).optional().describe("同商品须采用同一物量单位"),
  tier: z.enum(["L1", "L2", "L3", "industrial"]).optional().describe("依次为必需品、日常消费、可选消费、工业原料"),
  unit_price: positive.optional().describe("当地开局单价，以本币计"),
  wage_per_hour: amount.optional().describe("初签时薪，以本币计"),
  inputs: z.record(goodId, positive).optional().describe("每单位成品所需的其他已登记商品数量"),
});

export const fiscalSchema = z.strictObject({
  treasury_cash: amount.optional().describe("国库期初本币余额"),
  monthly_budget: amount.optional().describe("每月社会转移预算上限，本币"),
  debt_ceiling: amount.optional().describe("本币国债存量上限"),
  corporate_profit_tax: amount.max(0.8).optional().describe("利润税率，0.1 表示 10%"),
  policy_rate: amount.max(0.25).optional().describe("央行月政策利率"),
  bank_capital: amount.optional().describe("商业银行自有现金资本，本币"),
  min_reserve_ratio: amount.lt(1).optional().describe("法定准备金率下限"),
  monetization_limit_per_quarter: amount.optional().describe("央行每季购债发行上限，本币"),
  deposit_insurance: z.boolean().optional(),
});

export const economyAssumptions = {
  units: "人口按人，产能按每月物量，未指定的单位为标准单位。价格、余额和预算按当地本币，金额精确到分，利率按月。",
  currency: "选汇率为 1 的首个国家货币为基准，无此项则按国家编号取首国并归一。开局固定汇率，同币共用一个清算账户，准备金为各使用国月产值之和的四分之一。",
  population: "每区一组住户，未成年人和老年人口分别取总人数的 30% 和 10% 向下取整。其余为劳动年龄人口，参与率 80%，每人每月 160 小时。",
  industry: "开局单价默认 1 基准币，未标明类型的商品按必需品登记。岗位按本区产值比例分配，默认工资总额为满产产值的 70%，首签三个月。企业持有两个月工资、一个月原料库存和一次补货款。",
  consumption: "各级消费品按全球满产量的 75% 平均到每人每月，工业原料不进住户消费篮。住户初始现金为一个月消费篮成本，储蓄倾向 10%。",
  fiscal: "国库和商业银行初始现金各为本国一个月满产产值，默认利润税率 10%，月政策利率 0.4%，准备金率 10%。社会转移按人口分配，默认预算、债务上限和央行购债上限为零，不启用存款保险。",
  authority: "国库受托调整本国税率、常设预算和政策利率。各国按本国制度独立管理财政、银行和信用条件。",
} as const;

type Country = { id: string; name: string; currency: string; fiscal?: z.output<typeof fiscalSchema> | undefined };
type Industry = z.output<typeof industrySchema>;
type Zone = { id: string; name: string; country: string; population: number; industries: readonly Industry[] };
type Product = { unit?: string | undefined; tier?: CommodityTier | undefined; quantity: number; base_price?: number };

const byId = (a: { id: string }, b: { id: string }) => compareIds(a.id, b.id);
const skills = (workers = 0) => ({ T0: workers, T1: 0, T2: 0, T3: 0 });
function money(value: number): number {
  const cents = Math.round(value * 100);
  if (!Number.isSafeInteger(cents)) throw new Error("本币金额超过分币记账范围，请调整物量单位、价格或货币单位");
  return cents / 100;
}

function account(zone: MarketZone, id: string, name: string, cash: number) {
  return { id, name, country_id: zone.country_id, market_zone_id: zone.id, node_id: zone.id, currency: zone.currency,
    cash: money(cash), inventory: {}, isolated_reserves: {}, deposits: {}, loans: {},
    tick_claim_income: 0, tick_wage_income: 0, tick_operating_income: 0 };
}

function organization(zone: MarketZone, id: string, name: string, type: string, cash = 0): Organization {
  return { ...account(zone, id, name, cash), actor_type: "organization", org_kind: type,
    preferred_credit_pool_id: null, reserve_spoilage_rate: 0, tax_rate: 0 };
}

function catalogue(world: WorldState, zones: readonly Zone[]) {
  const goods = new Map<string, Product>();
  for (const zone of zones) {
    const local = new Set<string>();
    for (const industry of zone.industries) {
      const { good, unit, tier, monthly_output, unit_price } = industry;
      if (!zone.population) throw new Error(`地区 ${zone.id} 没有劳动人口，不能登记生产`);
      if (local.has(good)) throw new Error(`地区 ${zone.id} 的 ${good} 重复，请合并同类产能`);
      local.add(good);
      const product: Product = goods.get(good) ?? { quantity: 0 };
      if (unit && product.unit && product.unit !== unit) throw new Error(`商品 ${good} 的物量单位冲突，请先换算`);
      if (tier && product.tier && product.tier !== tier) throw new Error(`商品 ${good} 的用途分类冲突`);
      product.unit ??= unit;
      product.tier ??= tier;
      product.quantity += monthly_output;
      if (unit_price !== undefined) product.base_price ??= unit_price * world.market_zones[zone.id]!.exchange_rate;
      goods.set(good, product);
    }
  }
  for (const [id, product] of goods) {
    world.commodities[id] = { id, name: id, tier: product.tier ?? "L1", kind: "flow", trade_access: "public",
      unit_transport_load: 1, base_price: product.base_price ?? 1 };
  }
  const population = zones.reduce((sum, z) => sum + z.population, 0);
  const baskets: Record<string, Amounts> = { L1: {}, L2: {}, L3: {} };
  for (const [id, product] of goods) {
    const basket = baskets[world.commodities[id]!.tier];
    if (basket) basket[id] = product.quantity * 0.75 / population;
  }
  return baskets;
}

function addIndustry(world: WorldState, market: MarketZone, line: Industry, workers: number, household: Pop) {
  const { good, monthly_output: capacity, inputs = {} } = line;
  const id = market.id + "/industry/" + good;
  const hours = workers * household.hours_per_worker;
  const price = market.prices[good]!;
  const wage = line.wage_per_hour ?? capacity * price * 0.7 / hours;
  const stock: Amounts = {};
  let replenish = 0;
  for (const [key, quantity] of Object.entries(inputs)) {
    if (!Object.hasOwn(world.commodities, key)) throw new Error(`地区 ${market.id} 的 ${good} 缺少原料 ${key} 的商品登记`);
    if (key === good) throw new Error(`地区 ${market.id} 的 ${good} 不能用自身作原料`);
    stock[key] = quantity * capacity;
    replenish += market.prices[key]! * stock[key]!;
  }
  const name = market.name + "·" + good;
  const firm = organization(market, id, name + "行业", "enterprises", 2 * hours * wage + replenish);
  firm.industry_id = good;
  firm.preferred_credit_pool_id = household.preferred_credit_pool_id;
  firm.inventory = stock;
  world.actors[id] = firm;
  const fund = id + "/fund", recipe = id + "/recipe", unit = id + "/plant";
  world.funds[fund] = { id: fund, fund_type: good, node_id: market.id, owner_id: id, operator_id: id, capacity,
    spec_rating: 0, depreciation_rate: 0, depletable_reserve: null, compatible_recipes: [recipe],
    bound_project_id: null, valuation_per_unit: price };
  world.recipes[recipe] = { id: recipe, name: name + "工艺", fund_type: good, fund_per_scale: 1,
    flow_inputs: { ...inputs }, flow_outputs: { [good]: 1 }, labor_reqs: { T0: hours / capacity },
    climate_sensitive: false, education: null, conversion_ticks: 0, conversion_cost: 0,
    base_efficiency: 1, efficiency_ramp: 0, immediate_intra_tick_delivery: false };
  world.units[unit] = { id: unit, name: name + "生产单位", country_id: market.country_id, node_id: market.id, market_zone_id: market.id,
    operator_id: id, bound_fund_ids: [fund], active_recipe_id: recipe, wage_regime: "working_capital",
    credit_pool_id: household.preferred_credit_pool_id, line_state: "ACTIVE", line_efficiency: 1, target_stock_periods: 1,
    converting_to_recipe_id: null, conversion_remaining_ticks: 0, direct_output_to_org_id: null,
    target_project_id: null, is_public_education: false, public_sponsor_org_id: null,
    last_scale: 0, last_installed_scale: 0, last_outputs: {}, last_bottleneck: "", last_shortfall_scale: 0, last_wc_borrowed: 0,
    labor_bindings: [{ id: id + "/workers", pop_id: household.id, skill_tier: "T0", requested_workers: workers,
      priority: 1, wage_per_hour: wage, is_guaranteed: true, signed_month: 0, contract_months: 3,
      approved_workers: 0, contracted_hours: 0, actual_hours_worked: 0, guaranteed_pay: 0, wage_accrued: 0, wage_paid_stage1: 0 }] };
}

function addZone(world: WorldState, zone: Zone, baskets: Record<string, Amounts>) {
  const market = world.market_zones[zone.id]!;
  const local = new Map(zone.industries.map(entry => [entry.good, entry.unit_price]));
  for (const product of Object.values(world.commodities)) {
    market.prices[product.id] = local.get(product.id) ?? product.base_price / market.exchange_rate;
  }
  const carrier = organization(market, zone.id + "/carrier", zone.name + "运输业", "carrier");
  world.actors[carrier.id] = carrier;
  const youth = Math.floor(zone.population * 0.3), elderly = Math.floor(zone.population * 0.1);
  const labor = zone.population - youth - elderly;
  const basketCost = Object.values(baskets).flatMap(c => Object.entries(c))
    .reduce((sum, [good, qty]) => sum + qty * market.prices[good]!, 0);
  const household: Pop = { ...account(market, zone.id + "/households", zone.name + "住户", basketCost * zone.population),
    actor_type: "pop", urban_rural: "mixed", youth, elderly_disabled: elderly, working_age_by_tier: skills(labor),
    alloc_idle_domestic: skills(labor), alloc_active_labor: skills(), alloc_in_training: skills(), alloc_military: skills(),
    l1_per_capita: { ...baskets.L1 }, l2_per_capita: { ...baskets.L2 }, l3_per_capita: { ...baskets.L3 },
    participation_rate: 0.8, hours_per_worker: 160, savings_propensity: 0.1, preferred_credit_pool_id: zone.country + "/bank",
    l1_satisfaction: 1, labor_efficiency_mod: 1, unrest: 0, derived_class: "unclassified", derived_stratum: "unclassified",
    cash_endurance_ticks: 0, income_history: [] };
  world.actors[household.id] = household;
  const value = (line: Industry) => line.monthly_output * market.prices[line.good]!;
  const industries = [...zone.industries].sort((a, b) => compareIds(a.good, b.good));
  const output = industries.reduce((sum, line) => sum + value(line), 0);
  for (const line of industries) addIndustry(world, market, line, labor * household.participation_rate * value(line) / output, household);
  return output;
}

function addCountry(world: WorldState, country: Country, home: MarketZone, output: number, population: number) {
  const { id, name, fiscal = {} } = country;
  const bank = id + "/bank", treasury = id + "/treasury", issuer = id + "/issuer";
  world.actors[treasury] = organization(home, treasury, name + "国库", "state", fiscal.treasury_cash ?? output);
  world.actors[issuer] = organization(home, issuer, name + "发行机构", "issuer");
  const cash = money(fiscal.bank_capital ?? output);
  const policy = fiscal.policy_rate ?? 0.004, reserve = fiscal.min_reserve_ratio ?? 0.1;
  world.actors[bank] = { ...account(home, bank, name + "银行", cash), actor_type: "credit_pool",
    reserve_ratio: reserve, min_capital_ratio: 0.08, base_interest_rate: policy + 0.005, deposit_interest_rate: 0,
    capital_equity: cash, next_loan_seq: 1, deposits_in: {}, loans_out: {} };
  const budget = fiscal.monthly_budget ?? 0;
  world.state_economy![id] = { country_id: id,
    tax_code: { treasury_id: treasury, corporate_profit_tax: fiscal.corporate_profit_tax ?? 0.1 },
    budget: { budget_id: id + "/budget", treasury_id: treasury, enacted_case_id: null, effective_from_month: 1,
      expires_after_month: null, debt_ceiling: fiscal.debt_ceiling ?? 0,
      lines: [{ kind: "social_transfer", priority: 1, monthly_cap: budget, max_l1_satisfaction: 1,
        per_capita_amount: population ? budget / population : 0 }] },
    central_bank: { issuer_org_id: issuer, policy_rate: policy, discount_window_enabled: false, lolr_monthly_limit: 0,
      lolr_collateral_haircut: 0.25, min_reserve_ratio: reserve, deposit_insurance: fiscal.deposit_insurance ?? false,
      monetization_limit_per_quarter: fiscal.monetization_limit_per_quarter ?? 0, fx_regime: "fixed" },
    regulation: { minimum_wages: {} }, sovereign_bonds: {} };
  for (const action of ["set_tax_rates", "update_budget_line", "set_policy_rate"]) {
    const key = id + "/" + action;
    world.mandates[key] = { id: key, principal_id: treasury, agent_id: treasury, target_ref: id,
      action, starts_at_tick: 1, ends_before_tick: null, active: true, priority: 1, fee_rate: 0, params: {} };
  }
}

/** 只接受已建立地区和节点的新世界。全部经济引用核对后再一次性置入开局副本。 */
export function assembleEconomy(world: WorldState, countries: readonly Country[], zones: readonly Zone[], openingDate: string): void {
  const ordered = [...countries].sort(byId), regions = [...zones].sort(byId);
  const rates = new Map<string, number>();
  const groups = new Map(ordered.map(country => [country.id, { country, zones: [] as Zone[] }]));
  if (!ordered.length || groups.size !== ordered.length || new Set(regions.map(zone => zone.id)).size !== regions.length) {
    throw new Error("必须登记国家，国家、地区各自的编号不能重复");
  }
  for (const region of regions) {
    const group = groups.get(region.country), zone = world.market_zones[region.id], node = world.nodes[region.id];
    if (!group || zone?.country_id !== region.country || node?.country_id !== region.country ||
      node.market_zone_id !== region.id || zone.currency !== group.country.currency) {
      throw new Error(`地区 ${region.id} 的国家、节点、市场区或币种引用不一致`);
    }
    if (!Number.isFinite(zone.exchange_rate) || zone.exchange_rate <= 0 ||
      (rates.has(zone.currency) && rates.get(zone.currency) !== zone.exchange_rate)) {
      throw new Error(`地区 ${region.id} 的 ${zone.currency} 汇率无效或与同币地区不一致`);
    }
    rates.set(zone.currency, zone.exchange_rate);
    group.zones.push(region);
  }
  const reference = (ordered.find(country => rates.get(country.currency) === 1) ?? ordered[0]!).currency;
  const monetary: MonetarySystem = { version: "fixed-v1", reference_currency: reference,
    currencies: {}, rates: {}, reserves: {} };
  const draft: WorldState = { ...world, economy_month: 0, monetary, state_economy: {}, market_zones: structuredClone(world.market_zones),
    actors: {}, commodities: {}, recipes: {}, units: {}, funds: {}, mandates: { ...world.mandates } };
  for (const zone of Object.values(draft.market_zones)) zone.exchange_rate /= rates.get(reference)!;
  const baskets = catalogue(draft, regions);
  for (const { country, zones: local } of groups.values()) {
    if (!local.length) throw new Error(`国家 ${country.id} 没有市场区，无法定位国库和银行`);
    const home = draft.market_zones[local[0]!.id]!;
    const output = local.reduce((sum, zone) => sum + addZone(draft, zone, baskets), 0);
    addCountry(draft, country, home, output, local.reduce((sum, zone) => sum + zone.population, 0));
    const code = country.currency;
    if (!Object.hasOwn(monetary.currencies, code)) {
      monetary.currencies[code] = { name: code, decimals: 2, opening_rate: home.exchange_rate };
      monetary.rates[code] = { rate: home.exchange_rate, source: "剧本开局汇率", effective_date: openingDate, version: "opening" };
      const reserve = organization(home, country.id + "/clearing", code + "清算准备金", "fx_reserve");
      draft.actors[reserve.id] = reserve;
      monetary.reserves[code] = reserve.id;
    }
    const reserve = draft.actors[monetary.reserves[code]!]!;
    reserve.cash = money(reserve.cash + output * 0.25);
  }
  Object.assign(world, draft);
}
