import { SKILL_ORDER, type FundAsset, type Id, type SkillTier } from "./domain.js";
import { spendableMoney, transferMoney } from "./finance.js";
import type { Journal } from "./ledger.js";
import { requirePop } from "./manpower.js";
import { installedScale } from "./production.js";
import { withdrawInventoryCost } from "./inventory-accounts.js";
import type { JsonObject, WorldState } from "./snapshot.js";
import { addAmount, amount, finiteQuantity, lookup, orderedKeys, orderedValues, population, requireEntry, zeroSkills } from "./state.js";

export function splitPop(world: WorldState, id: Id, childId: Id, requested: number): number {
  const source = requirePop(world, id);
  if (lookup(world.actors, childId) || !childId || source.id === childId) throw new Error("新群体编号须全局唯一");
  const cohorts = orderedValues(world.school_reservoirs).filter(cohort => cohort.pop_id === source.id && cohort.from_youth);
  const youth = Math.max(0, source.youth - cohorts.reduce((sum, cohort) => sum + cohort.headcount, 0));
  const idle = { ...source.alloc_idle_domestic };
  const eligible = youth + source.elderly_disabled + Object.values(idle).reduce((sum, qty) => sum + qty, 0);
  const qty = Math.min(requested, eligible);
  if (qty <= 0 || eligible <= 0) return 0;
  const ratio = qty / eligible;
  const child = {
    ...source, id: childId, name: childId,
    youth: youth * ratio, elderly_disabled: source.elderly_disabled * ratio,
    working_age_by_tier: zeroSkills(), alloc_idle_domestic: zeroSkills(), alloc_active_labor: zeroSkills(),
    alloc_military: zeroSkills(), alloc_in_training: zeroSkills(),
    l1_per_capita: { ...source.l1_per_capita }, l2_per_capita: { ...source.l2_per_capita }, l3_per_capita: { ...source.l3_per_capita },
    cash: 0, inventory: {}, deposits: {}, loans: {}, isolated_reserves: {}, income_history: [],
    tick_claim_income: 0, tick_operating_income: 0, tick_wage_income: 0, cash_endurance_ticks: 0,
  };
  delete child.foreign_wallets;
  delete child.earmarked;
  delete child.invoice_wallets;
  delete child.trading_inventory;
  delete child.inventory_costs;
  delete child.public_bonds;
  delete child.public_debt;
  source.youth -= child.youth;
  source.elderly_disabled -= child.elderly_disabled;
  for (const tier of SKILL_ORDER) {
    const people = idle[tier] * ratio;
    source.working_age_by_tier[tier] -= people;
    source.alloc_idle_domestic[tier] -= people;
    child.working_age_by_tier[tier] = people;
    child.alloc_idle_domestic[tier] = people;
  }
  Object.defineProperty(world.actors, childId, { value: child, enumerable: true, configurable: true, writable: true });
  return population(child);
}

export interface ExpansionRequest {
  readonly order_id: Id;
  readonly fund_id: Id;
  readonly material_per_capacity: Readonly<Record<Id, number>>;
  readonly cash_per_capacity: number;
  readonly payout_actor_id: Id;
  readonly build_ticks: number;
  readonly qty: number;
}

export function beginExpansion(
  world: WorldState, target: Id, request: ExpansionRequest, journal: Journal,
): number {
  const unit = requireEntry(world.units, target, "扩建单位");
  const fund = requireEntry(world.funds, request.fund_id, "扩建资产");
  const operator = requireEntry(world.actors, fund.operator_id, "扩产经营者");
  const payee = requireEntry(world.actors, request.payout_actor_id, "扩建收款人");
  if (operator.id !== unit.operator_id || operator.id === payee.id ||
    !Number.isSafeInteger(request.build_ticks) || request.build_ticks < 1 ||
    !request.order_id || lookup(world.expansion_orders, request.order_id) || !unit.bound_fund_ids.includes(fund.id)) {
    throw new Error("扩产合同的资产、收款方、工期或编号无效");
  }
  const cashCost = request.cash_per_capacity;
  let qty = cashCost > 0 ? Math.min(request.qty, spendableMoney(operator, world) / cashCost) : request.qty;
  for (const key of orderedKeys(request.material_per_capacity)) {
    const cost = amount(request.material_per_capacity, key);
    finiteQuantity(cost, "单位扩建用料");
    if (requireEntry(world.commodities, key, "扩建材料").kind !== "flow") throw new Error("扩建用料须为可囤积实物");
    if (cost > 0) qty = Math.min(qty, amount(operator.inventory, key) / cost);
  }
  if (qty <= 0) return 0;
  const invested: Record<Id, number> = {};
  for (const key of orderedKeys(request.material_per_capacity)) {
    const cost = amount(request.material_per_capacity, key) * qty;
    withdrawInventoryCost(world, operator, key, cost);
    addAmount(operator.inventory, key, -cost);
    addAmount(invested, key, cost);
    journal.push({ type: "flow", category: "input", good: key, from_zone: operator.market_zone_id,
      to_zone: null, qty: cost, reference: request.order_id });
  }
  const money = transferMoney(world, operator, payee, qty * cashCost, "capital_spending", journal, request.order_id);
  Object.defineProperty(world.expansion_orders, request.order_id, {
    value: { id: request.order_id, unit_id: unit.id, fund_id: fund.id, fund_type: fund.fund_type, operator_id: operator.id,
      delta_capacity: qty, remaining_ticks: request.build_ticks, invested_money: money, invested_materials: invested },
    enumerable: true, configurable: true, writable: true,
  });
  return qty;
}

export interface ReclaimedFundRequest {
  readonly new_fund_id: Id;
  readonly target_unit_id: Id;
  readonly pop_id: Id;
  readonly skill_tier: SkillTier;
  readonly wage_per_hour: number;
  readonly max_workers: number;
  readonly consented_hours: number;
  readonly qty: number;
}

export function convertReclaimedFund(world: WorldState, id: Id, request: ReclaimedFundRequest): JsonObject & { applied: number } {
  const source = requireEntry(world.funds, id, "待配资产");
  const unit = requireEntry(world.units, request.target_unit_id, "承接单位");
  const recipe = requireEntry(world.recipes, unit.active_recipe_id, "承接工艺");
  const operator = requireEntry(world.actors, unit.operator_id, "承接经营者");
  const pop = requirePop(world, request.pop_id);
  if (source.owner_id !== source.operator_id || source.bound_project_id !== null ||
    source.fund_type !== recipe.fund_type || (source.compatible_recipes.length && !source.compatible_recipes.includes(recipe.id)) ||
    source.depletable_reserve !== null || !request.new_fund_id || lookup(world.funds, request.new_fund_id) ||
    !SKILL_ORDER.includes(request.skill_tier) || !(pop.hours_per_worker > 0) || unit.line_efficiency <= 0) {
    throw new Error("待配资产、承接工艺或劳动条目无效");
  }
  if (orderedValues(world.units).some(other => other.bound_fund_ids.includes(id))) {
    throw new Error("源资产仍有生产绑定");
  }
  const laborPerScale = recipe.labor_reqs[request.skill_tier] ?? 0;
  if (!(laborPerScale > 0)) throw new Error("工艺须声明新增岗位的工时");
  const scalePerCapacity = unit.line_efficiency / recipe.fund_per_scale;
  let area = Math.min(request.qty, source.capacity);
  const otherUnits = orderedValues(world.units).filter(other => other.operator_id === operator.id);
  for (const good of orderedKeys(recipe.flow_inputs)) {
    const used = otherUnits.reduce((sum, other) => {
      const otherRecipe = requireEntry(world.recipes, other.active_recipe_id, "在用工艺");
      return sum + installedScale(world, other, otherRecipe) * amount(otherRecipe.flow_inputs, good);
    }, 0);
    const inputPerCapacity = amount(recipe.flow_inputs, good) * scalePerCapacity;
    if (inputPerCapacity > 0) area = Math.min(area, Math.max(0, amount(operator.inventory, good) - used) / inputPerCapacity);
  }
  const hoursPerCapacity = laborPerScale * scalePerCapacity;
  const stillOperating = orderedValues(world.units).filter(other => {
    const activeRecipe = requireEntry(world.recipes, other.converting_to_recipe_id ?? other.active_recipe_id, "在用工艺");
    return installedScale(world, other, activeRecipe) > 0;
  });
  const engaged = stillOperating.flatMap(other => other.labor_bindings)
    .filter(binding => binding.pop_id === pop.id && binding.skill_tier === request.skill_tier)
    .reduce((total, binding) => total + binding.requested_workers, 0);
  const payroll = stillOperating.filter(other => other.operator_id === operator.id)
    .flatMap(other => other.labor_bindings).filter(binding => binding.pop_id !== operator.id)
    .reduce((sum, binding) => sum + binding.requested_workers * binding.wage_per_hour *
      requirePop(world, binding.pop_id).hours_per_worker, 0);
  const availablePeople = Math.max(0, (pop.working_age_by_tier[request.skill_tier] - pop.alloc_military[request.skill_tier] -
    pop.alloc_in_training[request.skill_tier]) * pop.participation_rate - engaged);
  const wageBudget = Math.max(0, spendableMoney(operator, world) - payroll);
  const hired = Math.floor(Math.min(request.max_workers, availablePeople,
    request.consented_hours / pop.hours_per_worker, area * hoursPerCapacity / pop.hours_per_worker,
    request.wage_per_hour > 0 ? wageBudget / (request.wage_per_hour * pop.hours_per_worker) : Infinity) + 1e-9);
  const applied = Math.min(area, hired * pop.hours_per_worker / hoursPerCapacity);
  if (applied > 0) {
    const newFund: FundAsset = { ...source, id: request.new_fund_id, operator_id: operator.id, capacity: applied,
      compatible_recipes: [...source.compatible_recipes] };
    source.capacity -= applied;
    Object.defineProperty(world.funds, newFund.id, { value: newFund, enumerable: true, configurable: true, writable: true });
    unit.bound_fund_ids.push(newFund.id);
    unit.labor_bindings.push({
      id: `job/${newFund.id}`, pop_id: pop.id, skill_tier: request.skill_tier, requested_workers: hired, priority: 1,
      wage_per_hour: request.wage_per_hour, is_guaranteed: true, approved_workers: 0, contracted_hours: 0,
      actual_hours_worked: 0, guaranteed_pay: 0, wage_accrued: 0, wage_paid_stage1: 0,
    });
  }
  return { applied, hired, retained_capacity: source.capacity, contracted_hours: hired * pop.hours_per_worker };
}
