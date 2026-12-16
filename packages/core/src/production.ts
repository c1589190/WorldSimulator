import { operationIndex } from "./state.js";
import { newClaim } from "./claims.js";
import {
  SKILL_ORDER, type Actor, type Amounts, type FundAsset, type Id, type LaborBinding, type Pop, type ProductionUnit,
  type Recipe, type SkillCounts,
} from "./domain.js";
import { marketSpendableBudget, originateLoan, payMarketObligation, requirePool, spendableMoney, transferMoney } from "./finance.js";
import type { Journal } from "./ledger.js";
import { productionStock, receiveInventory, withdrawInventoryCost } from "./inventory-accounts.js";
import { marketUnitCurrency, resolveMarketDecree } from "./market-decree.js";
import { requirePop, resetAllocations } from "./manpower.js";
import { allocateMinorUnits, exchange, liveParityPrice, quantizeMoney } from "./monetary.js";
import { compareIds, type WorldState } from "./snapshot.js";
import { countryCollectiveBargaining } from "./state-economy.js";
import { scheduledCrewHours } from "./waterborne.js";
import {
  addAmount, amount, comparePriority, finiteQuantity, lookup, orderedKeys, orderedValues, QUANTITY_EPSILON,
  population, requireEntry, setAmount, sumAmounts, zeroSkills,
} from "./state.js";

export interface UnitProduction {
  readonly id: Id;
  readonly operator: Id;
  readonly zone: Id;
  readonly installed_scale: number;
  readonly scale: number;
  readonly bottleneck: string;
  readonly outputs: Readonly<Amounts>;
  readonly inputs: Readonly<Amounts>;
  readonly market_output_value: number;
  readonly constant_price_output: number;
  readonly intermediate_value: number;
  readonly historical_input_cost?: number;
  readonly wages_accrued: number;
  readonly depreciation: number;
}

export interface ServiceOutput {
  readonly unit: Id;
  readonly good: Id;
  readonly qty: number;
  readonly embodied_inputs: Readonly<Amounts>;
}

export interface PhysicalOutput {
  readonly unit: Id;
  readonly destination: Id;
  readonly good: Id;
  readonly qty: number;
  readonly cost?: number | undefined;
  readonly node_id?: Id | undefined;
}

export function usableFunds(world: WorldState, unit: ProductionUnit, recipe: Recipe): FundAsset[] {
  return [...new Set(unit.bound_fund_ids)].sort(compareIds).flatMap(id => {
    const fund = requireEntry(world.funds, id, "生产资料");
    if (fund.fund_type !== recipe.fund_type || fund.operator_id !== unit.operator_id ||
      (fund.compatible_recipes.length && !fund.compatible_recipes.includes(recipe.id)) ||
      (fund.bound_project_id !== null && fund.bound_project_id !== unit.target_project_id)) return [];
    return [fund];
  });
}

export function installedScale(world: WorldState, unit: ProductionUnit, recipe: Recipe): number {
  if (!(recipe.fund_per_scale > 0)) throw new Error(`工艺基金系数无效 ${recipe.id}`);
  return usableFunds(world, unit, recipe).reduce((sum, fund) => sum + fund.capacity, 0) /
    recipe.fund_per_scale * unit.line_efficiency;
}

interface Allocation {
  readonly unit: ProductionUnit;
  readonly binding: LaborBinding;
  readonly pop: Pop;
  readonly bySource: SkillCounts;
  readonly requested: number;
}

export interface LaborMarketPolicy {
  readonly minimum_wages?: Readonly<Amounts>;
  readonly wage_priority_zones?: readonly Id[];
}

function marketPrice(world: WorldState, zone: Id, id: Id): number {
  return lookup(world.market_zones[zone]!.prices, id) ??
    liveParityPrice(world, zone, requireEntry(world.commodities, id, "工艺商品"));
}

export function reservationWage(world: WorldState, pop: Pop, jobRatio: number, hhiLabor = 0): number {
  const price = (good: Id) => marketPrice(world, pop.market_zone_id, good);
  const l1Basket = orderedKeys(pop.l1_per_capita).reduce((total, good) =>
    total + amount(pop.l1_per_capita, good) * price(good), 0) * population(pop);
  const hours = sumAmounts(pop.working_age_by_tier) * pop.hours_per_worker;
  if (hours <= 0 || l1Basket <= 0) return 0;
  const dynamic = world.economy_month !== undefined && Boolean(world.state_economy?.[pop.country_id]);
  const l2Basket = dynamic
    ? orderedKeys(pop.l2_per_capita).reduce((total, good) => {
        const commodity = world.commodities[good];
        const cappedPrice = commodity
          ? Math.min(price(good), liveParityPrice(world, pop.market_zone_id, commodity) * 1.5)
          : price(good);
        return total + amount(pop.l2_per_capita, good) * cappedPrice;
      }, 0) * population(pop)
    : 0;
  const basket = l1Basket + 0.35 * l2Basket;
  const effectiveHours = dynamic ? hours * Math.max(0.25, pop.participation_rate) : hours;
  const available = spendableMoney(pop, world);
  const liquidCoverage = available / Math.max(QUANTITY_EPSILON, basket);
  const ownProduction = orderedValues(world.units).filter(unit => unit.operator_id === pop.id).reduce((total, unit) => {
    const recipe = requireEntry(world.recipes, unit.active_recipe_id, "自营工艺");
    const ownedCapacity = usableFunds(world, unit, recipe).filter(fund => fund.owner_id === pop.id)
      .reduce((capacity, fund) => capacity + fund.capacity, 0);
    return total + ownedCapacity / recipe.fund_per_scale * orderedKeys(pop.l1_per_capita).reduce((value, good) =>
      value + amount(recipe.flow_outputs, good) * price(good), 0);
  }, 0);
  const selfCoverage = Math.min(1, ownProduction / l1Basket);
  const monopsony = Math.max(0, Math.min(1, hhiLabor));
  const outsideIncome = Math.max(0, Math.min(1, jobRatio)) * (1 - 0.6 * monopsony);
  const bargaining = (0.25 + 0.5 * liquidCoverage / (1 + liquidCoverage) + 0.25 * outsideIncome) * (1 - 0.25 * monopsony);
  return basket / effectiveHours * (selfCoverage + (1 - selfCoverage) * bargaining);
}

// 先按实物归集，再判断哪些合同到期。一个节点的产出不随用工绑定数重复计入。
function renewalStocks(world: WorldState) {
  const totals = new Map<string, { output: number; capacity: number }>();
  const key = (unit: ProductionUnit, good: Id) => JSON.stringify([
    unit.operator_id, unit.market_zone_id, unit.node_id, good,
  ]);
  for (const unit of orderedValues(world.units)) {
    if (unit.direct_output_to_org_id !== null) continue;
    const recipe = requireEntry(world.recipes, unit.active_recipe_id, "生产工艺");
    const installed = unit.line_state === "ACTIVE" ? installedScale(world, unit, recipe) : 0;
    for (const good of orderedKeys(recipe.flow_outputs)) {
      if (world.commodities[good]?.kind !== "flow") continue;
      const id = key(unit, good);
      const total = totals.get(id) ?? { output: 0, capacity: 0 };
      total.output += amount(unit.last_outputs, good);
      total.capacity += installed * amount(recipe.flow_outputs, good);
      totals.set(id, total);
    }
  }
  return (unit: ProductionUnit, operator: Actor, self: boolean) => {
    if (unit.direct_output_to_org_id !== null) return 0;
    const recipe = world.recipes[unit.active_recipe_id]!;
    let coverage = 0;
    for (const good of orderedKeys(recipe.flow_outputs)) {
      const total = totals.get(key(unit, good));
      if (!total) continue;
      const base = self ? total.capacity : total.output;
      if (base > 0) coverage = Math.max(coverage, productionStock(operator, unit.node_id, good) / base);
    }
    return Math.max(0, coverage - Math.max(0, unit.target_stock_periods));
  };
}

function plannedRequests(world: WorldState, unit: ProductionUnit, binding: LaborBinding,
  stocks?: ReturnType<typeof renewalStocks>): number {
  if (!renewalDue(world, binding) || (!stocks && unit.last_scale <= 0)) {
    return binding.requested_workers;
  }
  const operator = requireEntry(world.actors, unit.operator_id, "经营者");
  const target = Math.max(0, unit.target_stock_periods);
  const self = world.economy_month !== undefined && Boolean(world.state_economy?.[unit.country_id]) && unit.operator_id === binding.pop_id;
  if (stocks) {
    if (self && unit.last_scale <= 0) return binding.requested_workers;
    const excess = stocks(unit, operator, self);
    return binding.requested_workers * (self ? Math.max(0.75, 1 - excess * 0.20) : Math.max(0, 1 - excess));
  }
  if (self) {
    const recipe = world.recipes[unit.active_recipe_id];
    const baseScale = recipe ? installedScale(world, unit, recipe) : unit.last_scale;
    const overstock = recipe
      ? orderedKeys(recipe.flow_outputs).reduce((ratio, good) => {
          const capacityOut = baseScale * amount(recipe.flow_outputs, good);
          return capacityOut > 0 ? Math.max(ratio, amount(operator.inventory, good) / capacityOut - target) : ratio;
        }, 0)
      : 0;
    return binding.requested_workers * Math.max(0.75, 1 - Math.max(0, overstock) * 0.20);
  }
  const overstock = orderedKeys(unit.last_outputs).reduce((ratio, good) => {
    const output = amount(unit.last_outputs, good);
    return output > 0 ? Math.max(ratio, amount(operator.inventory, good) / output - target) : ratio;
  }, 0);
  return binding.requested_workers * Math.max(0, 1 - overstock);
}

function renewalDue(world: WorldState, binding: LaborBinding): boolean {
  if (world.economy_month === undefined) {
    return binding.renew_from_tick !== undefined && world.tick >= binding.renew_from_tick;
  }
  return binding.signed_month === undefined || world.economy_month >= binding.signed_month + (binding.contract_months ?? 3);
}

function laborEmployerHhi(world: WorldState, items: readonly Allocation[]): Map<Id, number> {
  const byPop = new Map<Id, { total: number; employers: Map<Id, number> }>();
  for (const item of items) {
    if (item.unit.operator_id === item.pop.id || item.requested <= QUANTITY_EPSILON) continue;
    const entry = byPop.get(item.pop.id) ?? { total: 0, employers: new Map<Id, number>() };
    entry.total += item.requested;
    const operator = world.actors[item.unit.operator_id];
    if (operator?.actor_type === "organization" && operator.org_kind === "enterprises") {
      for (const controllerId of orderedKeys(operator.control_blocks ?? {})) {
        const share = amount(operator.control_blocks ?? {}, controllerId);
        if (share > 0) entry.employers.set(controllerId, (entry.employers.get(controllerId) ?? 0) + item.requested * share);
      }
    } else if (operator) {
      entry.employers.set(operator.id, (entry.employers.get(operator.id) ?? 0) + item.requested);
    }
    byPop.set(item.pop.id, entry);
  }
  const hhiByPop = new Map<Id, number>();
  for (const [popId, { total, employers }] of byPop) {
    if (total <= QUANTITY_EPSILON) continue;
    let hhi = 0;
    for (const req of employers.values()) {
      const share = req / total;
      hhi += share * share;
    }
    hhiByPop.set(popId, Math.min(1, hhi));
  }
  return hhiByPop;
}

function renewalWage(
  world: WorldState, item: Allocation, recipe: Recipe, policy: LaborMarketPolicy, jobRatio: number, hhiLabor = 0,
): boolean {
  const { unit, binding, pop } = item;
  if (!renewalDue(world, binding) || unit.operator_id === pop.id) return true;
  const value = (goods: Readonly<Amounts>) => orderedKeys(goods).reduce((sum, good) =>
    sum + amount(goods, good) * marketPrice(world, unit.market_zone_id, good), 0);
  const requiredHours = sumAmounts(recipe.labor_reqs);
  const ceiling = requiredHours > 0 ? (value(recipe.flow_outputs) - value(recipe.flow_inputs)) / requiredHours : 0;
  const outside = reservationWage(world, pop, jobRatio, hhiLabor);
  const competition = Math.max(0, 1 - hhiLabor);
  let bid: number;
  if (jobRatio >= 1) {
    bid = Math.max(binding.wage_per_hour,
      Math.min(ceiling, binding.wage_per_hour + (ceiling - binding.wage_per_hour) * (1 - 1 / jobRatio) * competition));
  } else if (world.economy_month !== undefined && Boolean(world.state_economy?.[pop.country_id])) {
    const slack = Math.max(0, Math.min(1, 1 - jobRatio));
    const cutSpeed = Math.min(0.22, slack * (0.28 + 0.42 * Math.max(0, Math.min(1, hhiLabor))));
    const sticky = binding.wage_per_hour > outside
      ? binding.wage_per_hour - (binding.wage_per_hour - outside) * cutSpeed
      : outside;
    bid = Math.min(ceiling, sticky);
  } else {
    bid = outside;
  }
  const minWage = Math.max(
    amount(policy.minimum_wages ?? {}, unit.market_zone_id),
    world.market_zones[unit.market_zone_id]?.decree ? resolveMarketDecree(world, unit.market_zone_id).minimum_wage : 0,
  );
  const wage = Math.max(outside, bid, minWage);
  if (wage > ceiling + QUANTITY_EPSILON) return false;
  if (world.economy_month !== undefined) binding.signed_month = world.economy_month;
  if (wage !== binding.wage_per_hour) {
    world.op_log.push({ op_id: `LABOR/${world.tick}/${operationIndex(world)}`, tick: world.tick, actor_id: unit.operator_id,
      mandate_id: null, op_type: "WageRenewal", summary: "按现有岗位和备选生计重订工资",
      payload: { unit: unit.id, binding: binding.id, pop: pop.id, before: binding.wage_per_hour, after: wage, reservation: outside,
        job_ratio: jobRatio, hhi_labor: hhiLabor } });
    binding.wage_per_hour = wage;
  }
  return true;
}

function wageScope(unit: ProductionUnit, binding: LaborBinding): string {
  return JSON.stringify([unit.operator_id, unit.market_zone_id, unit.node_id, unit.active_recipe_id,
    unit.wage_regime, unit.credit_pool_id, unit.public_sponsor_org_id, unit.is_public_education, unit.target_project_id,
    binding.pop_id, binding.priority, binding.skill_tier, binding.is_guaranteed, binding.wage_per_hour,
    binding.signed_month, binding.contract_months]);
}

export function allocateAndPayLabor(world: WorldState, journal: Journal, policy?: LaborMarketPolicy): void {
  for (const wage of Object.values(policy?.minimum_wages ?? {})) finiteQuantity(wage, "市场最低工资");
  resetAllocations(world);
  for (const claim of orderedValues(world.claims)) {
    if (claim.rule_type === "wage_post_sale" || claim.rule_type === "wage_prepaid") claim.rate_or_amount = 0;
  }
  const employable = new Map<Id, SkillCounts>();
  for (const actor of orderedValues(world.actors)) {
    if (actor.actor_type !== "pop") continue;
    const available = zeroSkills();
    for (const tier of SKILL_ORDER) available[tier] = actor.alloc_idle_domestic[tier] * actor.participation_rate;
    let crew = actor.hours_per_worker > 0 ? scheduledCrewHours(world, actor.id) / actor.hours_per_worker : 0;
    for (const tier of SKILL_ORDER) {
      if (crew <= QUANTITY_EPSILON) break;
      const assigned = Math.min(crew, available[tier]);
      available[tier] -= assigned;
      actor.alloc_idle_domestic[tier] -= assigned;
      actor.alloc_active_labor[tier] += assigned;
      crew -= assigned;
    }
    employable.set(actor.id, available);
  }

  const stocks = policy && world.production_version === 2 ? renewalStocks(world) : undefined;
  const all: Allocation[] = [];
  for (const unit of orderedValues(world.units)) {
    const recipe = requireEntry(world.recipes, unit.active_recipe_id, "生产工艺");
    const operating = unit.line_state === "ACTIVE" && installedScale(world, unit, recipe) > 0;
    unit.last_wc_borrowed = 0;
    const ids = new Set<Id>();
    for (const binding of unit.labor_bindings) {
      if (ids.has(binding.id)) throw new Error(`用工编号重复 ${unit.id}/${binding.id}`);
      ids.add(binding.id);
      binding.approved_workers = 0;
      binding.contracted_hours = 0;
      binding.actual_hours_worked = 0;
      binding.guaranteed_pay = 0;
      binding.wage_accrued = 0;
      binding.wage_paid_stage1 = 0;
      if (!operating) continue;
      const pop = requirePop(world, binding.pop_id);
      const requested = policy ? plannedRequests(world, unit, binding, stocks) : binding.requested_workers;
      if (!policy || requested > 0) all.push({ unit, binding, pop, bySource: zeroSkills(), requested });
    }
  }

  const demand = new Map<Id, number>();
  if (policy) for (const item of all) demand.set(item.pop.id, (demand.get(item.pop.id) ?? 0) + item.requested);
  const hhiByPop = policy ? laborEmployerHhi(world, all) : new Map<Id, number>();
  const openings = policy ? all.filter(item => {
    const laborSupply = sumAmounts(employable.get(item.pop.id)!);
    if (laborSupply <= 0) return false;
    const recipe = requireEntry(world.recipes, item.unit.active_recipe_id, "生产工艺");
    const rawHhi = hhiByPop.get(item.pop.id) ?? 0;
    const zoneBargaining = world.market_zones[item.unit.market_zone_id]?.decree
      ? resolveMarketDecree(world, item.unit.market_zone_id).collective_bargaining_weight
      : countryCollectiveBargaining(world, item.pop.country_id);
    const effectiveHhi = rawHhi * (1 - zoneBargaining);
    return renewalWage(world, item, recipe, policy, (demand.get(item.pop.id) ?? 0) / laborSupply, effectiveHhi);
  }) : all;
  openings.sort((a, b) => a.binding.priority - b.binding.priority ||
    (policy ? b.binding.wage_per_hour - a.binding.wage_per_hour : 0) || compareIds(a.unit.id, b.unit.id) ||
    comparePriority(a.binding, b.binding));
  const wages = new Map<Id, Allocation[]>();
  for (const item of openings) {
    const { unit, binding, pop, bySource } = item;
    const available = employable.get(pop.id)!;
    let request = item.requested;
    for (const tier of SKILL_ORDER.slice(SKILL_ORDER.indexOf(binding.skill_tier))) {
      const qty = Math.min(request, available[tier]);
      if (qty <= 0) continue;
      available[tier] -= qty;
      pop.alloc_active_labor[tier] += qty;
      pop.alloc_idle_domestic[tier] -= qty;
      bySource[tier] += qty;
      request -= qty;
    }
    binding.approved_workers = sumAmounts(bySource);
    binding.contracted_hours = binding.approved_workers * pop.hours_per_worker;
    if (unit.operator_id !== pop.id && binding.contracted_hours > 0) {
      const scope = world.production_version === 2 ? wageScope(unit, binding) : unit.id;
      const group = wages.get(scope) ?? [];
      group.push(item);
      wages.set(scope, group);
    }
  }

  const casualWageCommitments: Amounts = {};
  for (const group of wages.values()) {
    const unit = group[0]!.unit;
    const operator = requireEntry(world.actors, unit.operator_id, "经营者");
    const bill = group.reduce((sum, item) => sum + item.binding.contracted_hours * item.binding.wage_per_hour, 0);
    if (unit.wage_regime === "post_sale" || bill === 0) continue;
    const unitZone = world.market_zones[unit.market_zone_id];
    const hasDecree = Boolean(unitZone?.decree);
    const unitCurr = unitZone ? marketUnitCurrency(unitZone) : operator.currency;
    const operatorAvail = () => {
      const raw = hasDecree ? marketSpendableBudget(world, operator, unit.market_zone_id) : spendableMoney(operator, world);
      return quantizeMoney(world, unitCurr, raw, "floor").qty;
    };
    const held = amount(casualWageCommitments, operator.id);
    let shortfall = Math.max(0, bill - operatorAvail() + held);
    if (shortfall > 0 && unit.is_public_education && unit.public_sponsor_org_id) {
      const sponsor = requireEntry(world.actors, unit.public_sponsor_org_id, "公共教育出资人");
      shortfall -= transferMoney(world, sponsor, operator, shortfall, "transfer", journal, unit.id);
    }
    if (shortfall > 0 && unit.credit_pool_id && unit.wage_regime === "working_capital") {
      const loan = originateLoan(world, requirePool(world, unit.credit_pool_id), operator, shortfall,
        { workingCapital: true }, journal)?.principal ?? 0;
      if (world.production_version === 2) {
        const parts = allocateMinorUnits(world, unitCurr, loan, group.map(item => item.binding.contracted_hours));
        group.forEach((item, i) => { item.unit.last_wc_borrowed += parts[i]!; });
      } else unit.last_wc_borrowed = loan;
    }
    const budget = Math.max(0, operatorAvail() - held);
    const ratio = Math.min(1, budget / bill);
    const payments = world.production_version === 2 ? allocateMinorUnits(world, unitCurr,
      quantizeMoney(world, unitCurr, Math.min(bill, budget)).qty,
      group.map(item => item.binding.contracted_hours)) : undefined;
    for (const [index, { unit, binding, pop, bySource }] of group.entries()) {
      binding.approved_workers *= ratio;
      binding.contracted_hours *= ratio;
      for (const tier of SKILL_ORDER) {
        const returned = bySource[tier] * (1 - ratio);
        pop.alloc_active_labor[tier] -= returned;
        pop.alloc_idle_domestic[tier] += returned;
      }

      const pay = payments?.[index] ?? quantizeMoney(world, unitCurr, binding.contracted_hours * binding.wage_per_hour, ratio < 1 ? "floor" : "round").qty;
      if (binding.is_guaranteed) {
        binding.guaranteed_pay = pay;
        binding.wage_accrued = pay;
        if (hasDecree) {
          const paid = payMarketObligation(world, operator, pop, unit.market_zone_id, pay, "wage", journal, unit.id);
          binding.wage_paid_stage1 = paid.paidInUnit;
          const wageIncome = world.monetary && unitCurr && pop.currency && pop.currency !== unitCurr
            ? (exchange(world, paid.paidInUnit, unitCurr, pop.currency) ?? paid.paidInUnit)
            : paid.paidInUnit;
          pop.tick_wage_income += wageIncome;
        } else {
          binding.wage_paid_stage1 = transferMoney(world, operator, pop, pay, "wage", journal, unit.id);
          pop.tick_wage_income += binding.wage_paid_stage1;
        }
      } else addAmount(casualWageCommitments, operator.id, pay);
    }
  }
}

function applyWages(
  world: WorldState, unit: ProductionUnit, operator: Actor, recipe: Recipe, scale: number, journal: Journal,
  cumulative: Map<string, number>,
): number {
  const bindings = [...unit.labor_bindings].sort(comparePriority);
  for (const tier of SKILL_ORDER) {
    const active = bindings.filter(binding => binding.skill_tier === tier);
    const available = active.reduce((sum, binding) =>
      sum + binding.contracted_hours * requirePop(world, binding.pop_id).labor_efficiency_mod, 0);
    const utilization = available > 0 ? Math.min(1, scale * (recipe.labor_reqs[tier] ?? 0) / available) : 0;
    for (const binding of active) binding.actual_hours_worked = binding.contracted_hours * utilization;
  }
  const unitZone = world.market_zones[unit.market_zone_id];
  const hasDecree = Boolean(unitZone?.decree);
  const unitCurr = unitZone ? marketUnitCurrency(unitZone) : operator.currency;
  let accrued = 0;
  for (const binding of bindings) {
    if (binding.pop_id === operator.id) continue;
    const pop = requirePop(world, binding.pop_id);
    const hours = binding.is_guaranteed ? binding.contracted_hours : binding.actual_hours_worked;
    const raw = hours * binding.wage_per_hour;
    let due = quantizeMoney(world, unitCurr, raw, "round").qty;
    if (world.production_version === 2) {
      if (binding.is_guaranteed && unit.wage_regime !== "post_sale") due = binding.guaranteed_pay;
      else {
        // 实做工时在生产时才确定。按累计应付差额入账，避免每行独立舍入。
        const key = wageScope(unit, binding);
        const prior = cumulative.get(key) ?? 0;
        cumulative.set(key, prior + raw);
        due = quantizeMoney(world, unitCurr, quantizeMoney(world, unitCurr, prior + raw).qty -
          quantizeMoney(world, unitCurr, prior).qty).qty;
      }
    }
    if (unit.wage_regime !== "post_sale" && !binding.is_guaranteed && !hasDecree &&
      due > spendableMoney(operator, world) + QUANTITY_EPSILON) {
      due = quantizeMoney(world, unitCurr, hours * binding.wage_per_hour, "floor").qty;
    }
    binding.wage_accrued = due;
    accrued += due;
    if (unit.wage_regime === "post_sale") {
      if (due <= 0) continue;
      const id = "WAGE/" + [unit.id, binding.id, pop.id].map(encodeURIComponent).join("/");
      const claim = world.claims[id] ?? newClaim(id, operator.id, pop.id, "wage_post_sale", unit.id);
      claim.rate_or_amount = due;
      if (hasDecree && unitCurr) claim.currency = unitCurr;
      world.claims[id] = claim;
    } else if (!binding.is_guaranteed && due > 0) {
      if (hasDecree) {
        const paid = payMarketObligation(world, operator, pop, unit.market_zone_id, due, "wage", journal, unit.id);
        const wageIncome = world.monetary && unitCurr && pop.currency && pop.currency !== unitCurr
          ? (exchange(world, paid.paidInUnit, unitCurr, pop.currency) ?? paid.paidInUnit)
          : paid.paidInUnit;
        pop.tick_wage_income += wageIncome;
      } else {
        const paid = transferMoney(world, operator, pop, due, "wage", journal, unit.id);
        if (due - paid > QUANTITY_EPSILON) throw new Error(`预付工资未按核定金额支付 ${unit.id}/${binding.id}`);
        pop.tick_wage_income += paid;
      }
    }
  }
  return accrued;
}

export function produce(
  world: WorldState, journal: Journal, train: (unit: ProductionUnit, recipe: Recipe, scale: number) => void,
  boundedInputs = false,
): { units: UnitProduction[]; services: ServiceOutput[]; direct: PhysicalOutput[] } {
  const cumulativeWages = new Map<string, number>();
  const futureInventory: PhysicalOutput[] = [];
  const direct: PhysicalOutput[] = [];
  const services: ServiceOutput[] = [];
  const units: UnitProduction[] = [];
  const remainingFunds = new Map(orderedValues(world.funds).map(fund => [fund.id, fund.capacity]));
  for (const unit of orderedValues(world.units)) {
    const operator = requireEntry(world.actors, unit.operator_id, "经营者");
    const node = requireEntry(world.nodes, unit.node_id, "生产节点");
    const zone = requireEntry(world.market_zones, unit.market_zone_id, "生产市场区");
    const recipe = requireEntry(world.recipes, unit.active_recipe_id, "生产工艺");
    const funds = usableFunds(world, unit, recipe);
    const installed = installedScale(world, unit, recipe);
    const availableFund = funds.reduce((sum, fund) => sum + remainingFunds.get(fund.id)!, 0);
    const climate = recipe.climate_sensitive ? node.climate_factor : 1;
    let scale = availableFund / recipe.fund_per_scale * unit.line_efficiency;
    let bottleneck = `fund:${recipe.fund_type}`;
    const constrain = (limit: number, constraint: string) => {
      if (limit < scale) { scale = limit; bottleneck = constraint; }
    };
    if (unit.line_state === "CONVERTING") {
      scale = 0;
      bottleneck = "converting";
    } else {
      if (world.economy_month !== undefined && unit.planned_scale !== undefined) constrain(unit.planned_scale, "market_demand");
      for (const good of orderedKeys(recipe.flow_inputs)) {
        const required = amount(recipe.flow_inputs, good);
        const stock = world.production_version === 2 ? productionStock(operator, unit.node_id, good) : amount(operator.inventory, good);
        if (required > 0) constrain(stock / required, `flow:${good}`);
      }
      for (const tier of SKILL_ORDER) {
        const required = recipe.labor_reqs[tier] ?? 0;
        if (required <= 0) continue;
        const available = unit.labor_bindings.filter(binding => binding.skill_tier === tier).sort(comparePriority)
          .reduce((sum, binding) => sum + binding.contracted_hours * requirePop(world, binding.pop_id).labor_efficiency_mod, 0);
        constrain(available / required, `labor:${tier}`);
      }
    }

    const resourceFunds = funds.filter(fund => fund.depletable_reserve !== null);
    const reserve = resourceFunds.reduce((sum, fund) => sum + fund.depletable_reserve!, 0);
    const extraction = sumAmounts(recipe.flow_outputs) * climate;
    if (resourceFunds.length && extraction > 0) constrain(reserve / extraction, "fund:reserve_depleted");
    if (scale <= 0) scale = 0;
    const outputs: Amounts = {};
    const inputs: Amounts = {};
    const wages = applyWages(world, unit, operator, recipe, scale, journal, cumulativeWages);
    let currentValue = 0;
    let realValue = 0;
    let intermediateValue = 0;
    let actualCost = 0;
    let depreciation = 0;

    if (scale > 0) {
      for (const good of orderedKeys(recipe.flow_inputs)) {
        const required = amount(recipe.flow_inputs, good) * scale;
        const available = amount(operator.inventory, good);
        const qty = boundedInputs || required > available ? Math.min(available, required) : required;
        if (qty <= 0) continue;
        actualCost += withdrawInventoryCost(world, operator, good, qty, "inventory", unit.node_id);
        addAmount(operator.inventory, good, -qty);
        setAmount(inputs, good, qty);
        intermediateValue += qty * (zone.prices[good] ?? liveParityPrice(world, zone.id, requireEntry(world.commodities, good, "投入品")));
        journal.push({ type: "flow", category: "input", good, from_zone: operator.market_zone_id,
          to_zone: null, qty, reference: unit.id });
      }
      const outputWeight = orderedKeys(recipe.flow_outputs).reduce((total, id) => total +
        amount(recipe.flow_outputs, id) * (zone.prices[id] ?? liveParityPrice(world, zone.id, world.commodities[id]!)), 0);
      for (const id of orderedKeys(recipe.flow_outputs)) {
        const good = requireEntry(world.commodities, id, "产成品");
        const qty = amount(recipe.flow_outputs, id) * scale * climate;
        if (qty <= 0) continue;
        setAmount(outputs, id, qty);
        currentValue += qty * (zone.prices[id] ?? liveParityPrice(world, zone.id, good));
        realValue += qty * good.base_price;
        const price = zone.prices[id] ?? liveParityPrice(world, zone.id, good);
        const cost = world.economy_month !== undefined && outputWeight > 0
          ? (actualCost + wages) * amount(recipe.flow_outputs, id) * price / outputWeight : undefined;
        if (good.kind === "service") {
          services.push({ unit: unit.id, good: id, qty, embodied_inputs: inputs });
        } else if (unit.direct_output_to_org_id !== null) {
          direct.push({ unit: unit.id, destination: unit.direct_output_to_org_id, good: id, qty, cost, node_id: unit.node_id });
        } else if (recipe.immediate_intra_tick_delivery) {
          receiveInventory(world, operator, id, qty, "inventory", cost, unit.node_id);
          journal.push({ type: "flow", category: "production", good: id, from_zone: null,
            to_zone: operator.market_zone_id, qty, reference: unit.id });
        } else futureInventory.push({ unit: unit.id, destination: operator.id, good: id, qty, cost, node_id: unit.node_id });
      }

      if (reserve > 0) for (const fund of resourceFunds) {
        fund.depletable_reserve = Math.max(0, fund.depletable_reserve! * (1 - extraction * scale / reserve));
      }
      let requiredFund = scale * recipe.fund_per_scale / unit.line_efficiency;
      for (const fund of funds) {
        const free = remainingFunds.get(fund.id)!;
        const used = Math.min(free, requiredFund);
        if (used <= 0) continue;
        const wear = used * fund.depreciation_rate;
        remainingFunds.set(fund.id, free - used);
        requiredFund -= used;
        fund.capacity -= wear;
        depreciation += wear * fund.valuation_per_unit;
        if (wear > 0) journal.push({
          type: "fund", fund_type: fund.fund_type, node: fund.node_id, delta: -wear, reference: unit.id,
        });
      }
      if (recipe.education) train(unit, recipe, scale);
    }
    unit.last_installed_scale = installed;
    unit.last_scale = scale;
    unit.last_outputs = outputs;
    unit.last_shortfall_scale = Math.max(0, installed - scale);
    unit.last_bottleneck = unit.line_state === "ACTIVE" && scale > 0 && unit.last_shortfall_scale < QUANTITY_EPSILON
      ? "full_capacity" : bottleneck;
    units.push({
      id: unit.id, operator: operator.id, zone: zone.id, installed_scale: installed, scale, bottleneck: unit.last_bottleneck,
      outputs, inputs, market_output_value: currentValue, constant_price_output: realValue,
      intermediate_value: intermediateValue, wages_accrued: wages, depreciation,
      ...(world.economy_month === undefined ? {} : { historical_input_cost: actualCost }),
    });
  }
  for (const output of futureInventory) creditOutput(world, output, journal);
  return { units, services, direct };
}

export function creditOutput(world: WorldState, output: PhysicalOutput, journal: Journal): void {
  const destination = requireEntry(world.actors, output.destination, "产成品收货人");
  receiveInventory(world, destination, output.good, output.qty, "inventory", output.cost, output.node_id ?? destination.node_id);
  journal.push({ type: "flow", category: "production", good: output.good, from_zone: null,
    to_zone: destination.market_zone_id, qty: output.qty, reference: output.unit });
}
