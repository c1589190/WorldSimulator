import { openingPrice, priceFloor } from "./monetary.js";
import { effectiveMandates } from "./authority.js";
import { CommandGate, executeCommand, type ApplyPhase, type WorldCommand } from "./commands.js";
import type { Amounts, Id, Mandate, Pop } from "./domain.js";
import { lendingCapacity, originateLoan, spendableMoney, transferMoney } from "./finance.js";
import type { Journal } from "./ledger.js";
import type { SeasonLogistics } from "./logistics.js";
import { inputRetention, referencePrice } from "./rounds.js";
import { compareIds, type WorldState } from "./snapshot.js";
import { amount, finiteQuantity, orderedKeys, orderedValues, population, QUANTITY_EPSILON, requireEntry } from "./state.js";

export interface ReservePolicy {
  readonly mandate_id: Id;
  readonly good_id: Id;
  readonly trigger_satisfaction: number;
  readonly trigger_price_ratio: number;
  readonly maximum_release: number;
  readonly share: number;
}

export interface ExpansionPolicy {
  readonly mandate_id: Id;
  readonly fund_id: Id;
  readonly payout_actor_id: Id;
  readonly material_per_capacity: Readonly<Amounts>;
  readonly cash_per_capacity: number;
  readonly build_ticks: number;
  readonly minimum_utilization: number;
  readonly maximum_inventory_cycles: number;
  readonly minimum_margin_ratio: number;
  readonly growth_fraction: number;
  readonly maximum_capacity: number;
}

export interface EconomyPolicies {
  readonly reserves?: readonly ReservePolicy[];
  readonly expansion?: readonly ExpansionPolicy[];
  readonly distress_credit?: boolean;
}

const policyAuthority = { seats: {}, host_operator_ids: ["economic-policy"] } as const;

function commandBase(world: WorldState, grant: Mandate, phase: ApplyPhase, tag: string) {
  return {
    cmd_id: `POLICY/${world.tick}/${tag}/${grant.id}`, source_ruling_id: grant.id,
    source_type: "gm_override", apply_phase: phase, quantity_policy: "strict",
    authority_claim: {
      seat_id: null, operator_id: "economic-policy", principal_id: grant.principal_id, actor_id: grant.agent_id,
      mandate_id: grant.id, target_id: grant.target_ref, effective_tick: world.tick,
    },
  } as const;
}

function validatedFraction(value: number, label: string) {
  finiteQuantity(value, label);
  if (value > 1) throw new RangeError(`${label}不得大于 1`);
}

export function settleOperatingTaxes(world: WorldState, journal: Journal): void {
  for (const actor of orderedValues(world.actors)) {
    if (actor.actor_type !== "organization" || actor.tax_rate <= 0 || !actor.tax_recipient_id) continue;
    const recipient = requireEntry(world.actors, actor.tax_recipient_id, "财税接收方");
    const base = Math.min(Math.max(0, spendableMoney(actor) - (actor.tax_cash_buffer ?? 0)),
      Math.max(0, actor.tick_operating_income * 0.5));
    const paid = transferMoney(world, actor, recipient, base * actor.tax_rate, "tax", journal, actor.id);
    recipient.tick_claim_income += paid;
  }
}

export function releaseAdaptiveReserves(
  world: WorldState, rules: readonly ReservePolicy[], journal: Journal, logistics: SeasonLogistics,
): void {
  for (const rule of rules) {
    validatedFraction(rule.share, "放储比例");
    validatedFraction(rule.trigger_satisfaction, "放储口粮阈值");
    finiteQuantity(rule.maximum_release, "放储上限");
    finiteQuantity(rule.trigger_price_ratio, "放储价格阈值");
    const grant = requireEntry(world.mandates, rule.mandate_id, "放储授权");
    const holder = requireEntry(world.actors, grant.target_ref, "储备账户");
    if (!effectiveMandates(world, "reserve_release", holder.id).some(item => item.id === grant.id)) continue;
    const good = requireEntry(world.commodities, rule.good_id, "储备品");
    const localPop = orderedValues(world.actors).filter((actor): actor is Pop => actor.actor_type === "pop" && actor.market_zone_id === holder.market_zone_id);
    const people = localPop.reduce((sum, pop) => sum + population(pop), 0);
    const satisfaction = people > 0 ? localPop.reduce((sum, pop) => sum + population(pop) * pop.l1_satisfaction, 0) / people : 1;
    const priceRatio = referencePrice(world, holder.market_zone_id, rule.good_id) / Math.max(priceFloor(world, holder.market_zone_id), openingPrice(world, holder.market_zone_id, good));
    if (priceRatio < rule.trigger_price_ratio && satisfaction >= rule.trigger_satisfaction) continue;
    const qty = Math.min(rule.maximum_release, amount(holder.isolated_reserves, rule.good_id) * rule.share);
    if (qty <= QUANTITY_EPSILON) continue;
    // 自动规则只释放本地储备。跨区调拨仍使用显式运输指令及共享运力。
    executeCommand(world, { ...commandBase(world, grant, "stage4_logistics", rule.good_id), op_type: "ReleaseReserve",
      payload: { recipient: holder.id, good: rule.good_id, qty } }, policyAuthority, journal, undefined, logistics);
  }
}

export function offerDistressCredit(world: WorldState, journal: Journal): void {
  for (const pop of orderedValues(world.actors)) {
    if (pop.actor_type !== "pop" || pop.l1_satisfaction >= 0.70 || !pop.preferred_credit_pool_id) continue;
    const pool = requireEntry(world.actors, pop.preferred_credit_pool_id, "救急信用池");
    if (pool.actor_type !== "credit_pool") continue;
    const gap = population(pop) * (1 - pop.l1_satisfaction) * orderedKeys(pop.l1_per_capita).reduce((sum, good) =>
      sum + amount(pop.l1_per_capita, good) * Math.min(4, referencePrice(world, pop.market_zone_id, good)), 0);
    const securedFunds = new Set(orderedValues(pool.loans_out).map(loan => loan.collateral_fund_id));
    const collateral = orderedValues(world.funds).find(fund =>
      fund.owner_id === pop.id && fund.capacity > 0 && !securedFunds.has(fund.id));
    const limit = collateral ? collateral.capacity * collateral.valuation_per_unit * 0.6 :
      Math.min(25, Math.max(5, (pop.tick_wage_income + pop.tick_operating_income) * 0.5));
    const requested = Math.min(gap, Math.max(0, limit - amount(pop.loans, pool.id)));
    if (requested <= QUANTITY_EPSILON) continue;
    originateLoan(world, pool, pop, requested, collateral
      ? { resolution: "collateral_seizure", collateral: collateral.id, overdueThreshold: 1 }
      : { resolution: "bankruptcy_writeoff", overdueThreshold: 2 }, journal);
  }
}

export function startAdaptiveExpansions(world: WorldState, rules: readonly ExpansionPolicy[], journal: Journal): void {
  if (world.tick < 2) return;
  for (const rule of [...rules].sort((a, b) => compareIds(a.mandate_id, b.mandate_id))) {
    for (const qty of [rule.cash_per_capacity, rule.maximum_capacity, rule.minimum_margin_ratio,
      rule.maximum_inventory_cycles]) finiteQuantity(qty, "扩建规则参数");
    validatedFraction(rule.minimum_utilization, "扩建开工阈值");
    validatedFraction(rule.growth_fraction, "扩建比例");
    if (!Number.isSafeInteger(rule.build_ticks) || rule.build_ticks < 1) throw new Error("扩建工期无效");
    const grant = requireEntry(world.mandates, rule.mandate_id, "扩建授权");
    if (!effectiveMandates(world, "begin_expansion", grant.target_ref).some(item => item.id === grant.id)) continue;
    const unit = requireEntry(world.units, grant.target_ref, "扩建单位");
    const fund = requireEntry(world.funds, rule.fund_id, "扩建资产");
    const operator = requireEntry(world.actors, unit.operator_id, "扩建经营者");
    if (unit.line_state !== "ACTIVE" || unit.last_installed_scale <= 0 || unit.last_scale <= 0 ||
      !unit.bound_fund_ids.includes(fund.id) || unit.last_scale / unit.last_installed_scale < rule.minimum_utilization ||
      fund.bound_project_id !== null || orderedValues(world.expansion_orders).some(order => order.unit_id === unit.id)) continue;
    const recipe = requireEntry(world.recipes, unit.active_recipe_id, "现行工艺");
    if (recipe.education || operator.actor_type !== "organization") continue;
    if (orderedKeys(unit.last_outputs).some(good =>
      amount(operator.inventory, good) > amount(unit.last_outputs, good) * rule.maximum_inventory_cycles)) continue;
    const capacity = Math.min(rule.maximum_capacity, fund.capacity * rule.growth_fraction);
    if (capacity <= 0.25) continue;
    let materialValue = 0;
    let feasible = true;
    for (const good of orderedKeys(rule.material_per_capacity)) {
      const needed = amount(rule.material_per_capacity, good) * capacity;
      finiteQuantity(needed, "扩建物料");
      if (amount(operator.inventory, good) - inputRetention(world, operator, good) < needed) feasible = false;
      materialValue += needed * referencePrice(world, unit.market_zone_id, good);
    }
    if (!feasible) continue;
    const revenue = orderedKeys(recipe.flow_outputs).reduce((sum, good) =>
      sum + amount(recipe.flow_outputs, good) * referencePrice(world, unit.market_zone_id, good), 0);
    const cost = orderedKeys(recipe.flow_inputs).reduce((sum, good) =>
      sum + amount(recipe.flow_inputs, good) * referencePrice(world, unit.market_zone_id, good), 0);
    const wage = unit.labor_bindings.reduce((sum, binding) => sum + binding.wage_accrued, 0) / unit.last_scale;
    const depreciation = fund.capacity * fund.depreciation_rate * fund.valuation_per_unit / unit.last_installed_scale;
    const fee = rule.cash_per_capacity * capacity;
    const poolId = unit.credit_pool_id ?? operator.preferred_credit_pool_id;
    const pool = poolId ? world.actors[poolId] : undefined;
    const borrowed = Math.max(0, fee - spendableMoney(operator));
    const interest = pool?.actor_type === "credit_pool"
      ? (materialValue + fee) * pool.base_interest_rate * recipe.fund_per_scale / capacity : 0;
    if (revenue - cost - wage - depreciation - interest < rule.minimum_margin_ratio * Math.max(cost + wage, 1)) continue;
    const command: WorldCommand = { ...commandBase(world, grant, "post_stage6", "expansion"), op_type: "BeginExpansion",
      payload: { order_id: `EXP/${world.tick}/${unit.id}`, fund_id: fund.id, payout_actor_id: rule.payout_actor_id,
        material_per_capacity: rule.material_per_capacity, cash_per_capacity: rule.cash_per_capacity,
        build_ticks: rule.build_ticks, qty: capacity } };
    CommandGate.validate(world, command, policyAuthority);
    if (borrowed > QUANTITY_EPSILON) {
      if (pool?.actor_type !== "credit_pool" || lendingCapacity(pool, borrowed) < borrowed) continue;
      originateLoan(world, pool, operator, borrowed, { workingCapital: false, term: 6, amortization: 0.20, overdueThreshold: 3 }, journal);
    }
    executeCommand(world, command, policyAuthority, journal);
  }
}
