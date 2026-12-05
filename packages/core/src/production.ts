import { newClaim } from "./claims.js";
import {
  SKILL_ORDER, type Actor, type Amounts, type FundAsset, type Id, type LaborBinding, type Pop, type ProductionUnit,
  type Recipe, type SkillCounts,
} from "./domain.js";
import { originateLoan, requirePool, spendableMoney, transferMoney } from "./finance.js";
import type { Journal } from "./ledger.js";
import { requirePop, resetAllocations } from "./manpower.js";
import { openingPrice } from "./monetary.js";
import { compareIds, type WorldState } from "./snapshot.js";
import {
  addAmount, amount, comparePriority, orderedKeys, orderedValues, QUANTITY_EPSILON,
  requireEntry, setAmount, sumAmounts, zeroSkills,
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
}

export function allocateAndPayLabor(world: WorldState, journal: Journal): void {
  resetAllocations(world);
  for (const claim of orderedValues(world.claims)) {
    if (claim.rule_type === "wage_post_sale" || claim.rule_type === "wage_prepaid") claim.rate_or_amount = 0;
  }
  const employable = new Map<Id, SkillCounts>();
  for (const actor of orderedValues(world.actors)) {
    if (actor.actor_type !== "pop") continue;
    const available = zeroSkills();
    for (const tier of SKILL_ORDER) available[tier] = actor.alloc_idle_domestic[tier] * actor.participation_rate;
    employable.set(actor.id, available);
  }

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
      if (operating) all.push({ unit, binding, pop: requirePop(world, binding.pop_id), bySource: zeroSkills() });
    }
  }

  all.sort((a, b) => a.binding.priority - b.binding.priority || compareIds(a.unit.id, b.unit.id) ||
    comparePriority(a.binding, b.binding));
  const wages = new Map<Id, Allocation[]>();
  for (const item of all) {
    const { unit, binding, pop, bySource } = item;
    const available = employable.get(pop.id)!;
    let request = binding.requested_workers;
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
      const group = wages.get(unit.id) ?? [];
      group.push(item);
      wages.set(unit.id, group);
    }
  }

  const casualWageCommitments: Amounts = {};
  for (const group of wages.values()) {
    const unit = group[0]!.unit;
    const operator = requireEntry(world.actors, unit.operator_id, "经营者");
    const bill = group.reduce((sum, item) => sum + item.binding.contracted_hours * item.binding.wage_per_hour, 0);
    if (unit.wage_regime === "post_sale" || bill === 0) continue;
    const held = amount(casualWageCommitments, operator.id);
    let shortfall = Math.max(0, bill - spendableMoney(operator) + held);
    if (shortfall > 0 && unit.is_public_education && unit.public_sponsor_org_id) {
      const sponsor = requireEntry(world.actors, unit.public_sponsor_org_id, "公共教育出资人");
      shortfall -= transferMoney(world, sponsor, operator, shortfall, "transfer", journal, unit.id);
    }
    if (shortfall > 0 && unit.credit_pool_id && unit.wage_regime === "working_capital") {
      unit.last_wc_borrowed = originateLoan(world, requirePool(world, unit.credit_pool_id), operator, shortfall,
        { workingCapital: true }, journal)?.principal ?? 0;
    }
    const ratio = Math.min(1, Math.max(0, spendableMoney(operator) - held) / bill);
    for (const { binding, pop, bySource } of group) {
      binding.approved_workers *= ratio;
      binding.contracted_hours *= ratio;
      for (const tier of SKILL_ORDER) {
        const returned = bySource[tier] * (1 - ratio);
        pop.alloc_active_labor[tier] -= returned;
        pop.alloc_idle_domestic[tier] += returned;
      }

      const pay = binding.contracted_hours * binding.wage_per_hour;
      if (binding.is_guaranteed) {
        binding.guaranteed_pay = pay;
        binding.wage_accrued = pay;
        binding.wage_paid_stage1 = transferMoney(world, operator, pop, pay, "wage", journal, unit.id);
        pop.tick_wage_income += binding.wage_paid_stage1;
      } else addAmount(casualWageCommitments, operator.id, pay);
    }
  }
}

function applyWages(
  world: WorldState, unit: ProductionUnit, operator: Actor, recipe: Recipe, scale: number, journal: Journal,
): number {
  const bindings = [...unit.labor_bindings].sort(comparePriority);
  for (const tier of SKILL_ORDER) {
    const active = bindings.filter(binding => binding.skill_tier === tier);
    const available = active.reduce((sum, binding) =>
      sum + binding.contracted_hours * requirePop(world, binding.pop_id).labor_efficiency_mod, 0);
    const utilization = available > 0 ? Math.min(1, scale * (recipe.labor_reqs[tier] ?? 0) / available) : 0;
    for (const binding of active) binding.actual_hours_worked = binding.contracted_hours * utilization;
  }
  let accrued = 0;
  for (const binding of bindings) {
    if (binding.pop_id === operator.id) continue;
    const pop = requirePop(world, binding.pop_id);
    const hours = binding.is_guaranteed ? binding.contracted_hours : binding.actual_hours_worked;
    const due = hours * binding.wage_per_hour;
    binding.wage_accrued = due;
    accrued += due;
    if (unit.wage_regime === "post_sale") {
      if (due <= 0) continue;
      const id = "WAGE/" + [unit.id, binding.id, pop.id].map(encodeURIComponent).join("/");
      const claim = world.claims[id] ?? newClaim(id, operator.id, pop.id, "wage_post_sale", unit.id);
      claim.rate_or_amount = due;
      world.claims[id] = claim;
    } else if (!binding.is_guaranteed && due > 0) {
      const paid = transferMoney(world, operator, pop, due, "wage", journal, unit.id);
      if (due - paid > QUANTITY_EPSILON) throw new Error(`预付工资未按核定金额支付 ${unit.id}/${binding.id}`);
      pop.tick_wage_income += paid;
    }
  }
  return accrued;
}

export function produce(
  world: WorldState, journal: Journal, train: (unit: ProductionUnit, recipe: Recipe, scale: number) => void,
): { units: UnitProduction[]; services: ServiceOutput[]; direct: PhysicalOutput[] } {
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
      for (const good of orderedKeys(recipe.flow_inputs)) {
        const required = amount(recipe.flow_inputs, good);
        if (required > 0) constrain(amount(operator.inventory, good) / required, `flow:${good}`);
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
    const wages = applyWages(world, unit, operator, recipe, scale, journal);
    let currentValue = 0;
    let realValue = 0;
    let intermediateValue = 0;
    let depreciation = 0;

    if (scale > 0) {
      for (const good of orderedKeys(recipe.flow_inputs)) {
        const qty = amount(recipe.flow_inputs, good) * scale;
        if (qty <= 0) continue;
        addAmount(operator.inventory, good, -qty);
        setAmount(inputs, good, qty);
        intermediateValue += qty * (zone.prices[good] ?? openingPrice(world, zone.id, requireEntry(world.commodities, good, "投入品")));
        journal.push({ type: "flow", category: "input", good, from_zone: operator.market_zone_id,
          to_zone: null, qty, reference: unit.id });
      }
      for (const id of orderedKeys(recipe.flow_outputs)) {
        const good = requireEntry(world.commodities, id, "产成品");
        const qty = amount(recipe.flow_outputs, id) * scale * climate;
        if (qty <= 0) continue;
        setAmount(outputs, id, qty);
        currentValue += qty * (zone.prices[id] ?? openingPrice(world, zone.id, good));
        realValue += qty * good.base_price;
        if (good.kind === "service") {
          services.push({ unit: unit.id, good: id, qty, embodied_inputs: inputs });
        } else if (unit.direct_output_to_org_id !== null) {
          direct.push({ unit: unit.id, destination: unit.direct_output_to_org_id, good: id, qty });
        } else if (recipe.immediate_intra_tick_delivery) {
          addAmount(operator.inventory, id, qty);
          journal.push({ type: "flow", category: "production", good: id, from_zone: null,
            to_zone: operator.market_zone_id, qty, reference: unit.id });
        } else futureInventory.push({ unit: unit.id, destination: operator.id, good: id, qty });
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
    });
  }
  for (const output of futureInventory) creditOutput(world, output, journal);
  return { units, services, direct };
}

export function creditOutput(world: WorldState, output: PhysicalOutput, journal: Journal): void {
  const destination = requireEntry(world.actors, output.destination, "产成品收货人");
  addAmount(destination.inventory, output.good, output.qty);
  journal.push({ type: "flow", category: "production", good: output.good, from_zone: null,
    to_zone: destination.market_zone_id, qty: output.qty, reference: output.unit });
}
