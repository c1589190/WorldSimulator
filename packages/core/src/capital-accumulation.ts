import type { Amounts, Id } from "./domain.js";
import { lendingCapacity, originateLoan, spendableMoney, transferMoney } from "./finance.js";
import type { Journal } from "./ledger.js";
import type { UnitProduction } from "./production.js";
import type { WorldState } from "./snapshot.js";
import { amount, finiteQuantity, orderedValues, QUANTITY_EPSILON, requireEntry } from "./state.js";
import { beginExpansion } from "./transitions.js";

export interface CapitalPolicy {
  readonly construction_operators: Readonly<Record<Id, Id>>;
  readonly material_per_capacity: Readonly<Amounts>;
  readonly construction_cost: number;
  readonly maintenance_cost: number;
  readonly build_ticks: number;
  readonly expansion_fraction: number;
  readonly loan_term: number;
  readonly amortization: number;
  readonly loan_to_cash_flow: number;
}

export function payPlantMaintenance(world: WorldState, policy: CapitalPolicy, journal: Journal): ReadonlyMap<Id, number> {
  const spending = new Map<Id, number>();
  finiteQuantity(policy.maintenance_cost, "单位产能维护费");
  for (const fund of orderedValues(world.funds)) {
    const operator = requireEntry(world.actors, fund.operator_id, "设备经营者");
    const providerId = policy.construction_operators[operator.market_zone_id];
    if (!providerId || operator.id === providerId || operator.actor_type !== "organization" || operator.org_kind !== "enterprise") continue;
    const provider = requireEntry(world.actors, providerId, "维护方");
    const paid = transferMoney(world, operator, provider, fund.capacity * policy.maintenance_cost, "maintenance", journal, fund.id);
    spending.set(operator.id, (spending.get(operator.id) ?? 0) + paid);
  }
  return spending;
}

export function investInCapacity(world: WorldState, policy: CapitalPolicy, production: readonly UnitProduction[],
  maintenance: ReadonlyMap<Id, number>, journal: Journal): void {
  for (const value of [policy.construction_cost, policy.expansion_fraction, policy.loan_to_cash_flow, policy.amortization]) {
    finiteQuantity(value, "扩建投资参数");
  }
  if (!Number.isSafeInteger(policy.build_ticks) || policy.build_ticks < 1 ||
    !Number.isSafeInteger(policy.loan_term) || policy.loan_term < 1 ||
    policy.amortization <= 0 || policy.amortization > 1 || policy.expansion_fraction > 1) {
    throw new Error("扩建比例、工期或还款期限无效");
  }
  const committedFunds = new Set(orderedValues(world.expansion_orders).map(order => order.fund_id));
  const invested = new Set<Id>();
  const costs = new Map<Id, { running: number; depreciation: number }>();
  for (const row of production) {
    const cost = costs.get(row.operator) ?? { running: 0, depreciation: 0 };
    cost.running += row.intermediate_value + row.wages_accrued;
    cost.depreciation += row.depreciation;
    costs.set(row.operator, cost);
  }
  for (const row of production) {
    if (row.scale <= 0 || row.scale / row.installed_scale < 0.9 || invested.has(row.operator)) continue;
    const unit = requireEntry(world.units, row.id, "投资单位");
    const operator = requireEntry(world.actors, row.operator, "投资经营者");
    if (operator.actor_type !== "organization" || operator.org_kind !== "enterprise") continue;
    const provider = policy.construction_operators[unit.market_zone_id];
    if (!provider || provider === operator.id) continue;
    const fund = unit.bound_fund_ids.map(id => world.funds[id]).find(asset => asset?.owner_id === operator.id &&
      asset.operator_id === operator.id && asset.bound_project_id === null && !committedFunds.has(asset.id));
    if (!fund || orderedValues(world.actors).some(actor => actor.actor_type === "credit_pool" &&
      orderedValues(actor.loans_out).some(loan => loan.collateral_fund_id === fund.id))) continue;
    const cost = costs.get(operator.id)!;
    const cashFlow = operator.tick_operating_income - cost.running - (maintenance.get(operator.id) ?? 0);
    const profit = cashFlow - cost.depreciation;
    const qty = fund.capacity * policy.expansion_fraction;
    if (qty <= QUANTITY_EPSILON || profit <= 0 || Object.entries(policy.material_per_capacity).some(([good, required]) =>
      amount(operator.inventory, good) < required * qty)) continue;
    const fee = policy.construction_cost * qty;
    const borrowed = Math.max(0, fee - spendableMoney(operator));
    const poolId = unit.credit_pool_id ?? operator.preferred_credit_pool_id;
    const pool = poolId ? world.actors[poolId] : undefined;
    if (pool?.actor_type !== "credit_pool" && borrowed > QUANTITY_EPSILON) continue;
    if (pool?.actor_type === "credit_pool") {
      const outstanding = Object.values(operator.loans).reduce((total, loan) => total + loan, 0);
      if (borrowed > QUANTITY_EPSILON && (borrowed + outstanding > policy.loan_to_cash_flow * cashFlow ||
        lendingCapacity(pool, borrowed) < borrowed || profit <= borrowed * pool.base_interest_rate)) continue;
      if (borrowed > QUANTITY_EPSILON) {
        originateLoan(world, pool, operator, borrowed, { term: policy.loan_term, amortization: policy.amortization,
          overdueThreshold: 1, resolution: "collateral_seizure", collateral: fund.id, liquidateCollateral: true }, journal);
      }
    }
    const id = "CAPITAL/" + world.tick + "/" + unit.id;
    const started = beginExpansion(world, unit.id, { order_id: id, fund_id: fund.id, payout_actor_id: provider,
      material_per_capacity: policy.material_per_capacity, cash_per_capacity: policy.construction_cost,
      build_ticks: policy.build_ticks, qty }, journal);
    if (started > 0) {
      invested.add(operator.id);
      world.op_log.push({ op_id: id, tick: world.tick, actor_id: operator.id, mandate_id: null, op_type: "CapitalInvestment",
        summary: "产权人依据现金流与授信扩建", payload: { unit: unit.id, quantity: started, cash_flow: cashFlow, profit, borrowed } });
    }
  }
}
