import { operationIndex } from "./state.js";
import { SKILL_ORDER, type ExpansionOrder, type Project } from "./domain.js";
import { spendableMoney, transferMoney } from "./finance.js";
import type { Journal } from "./ledger.js";
import type { ServiceOutput } from "./production.js";
import type { WorldState } from "./snapshot.js";
import { addAmount, amount, lookup, orderedKeys, orderedValues, QUANTITY_EPSILON, requireEntry } from "./state.js";

export function placeServices(world: WorldState, outputs: readonly ServiceOutput[], journal: Journal): void {
  const totals = new Map<string, number>();
  for (const output of outputs) totals.set(output.unit, (totals.get(output.unit) ?? 0) + output.qty);
  for (const output of outputs) {
    const unit = requireEntry(world.units, output.unit, "服务生产单位");
    const project = unit.target_project_id ? lookup(world.projects, unit.target_project_id) : undefined;
    const fund = project ? lookup(world.funds, project.slipway_fund_id) : undefined;
    const poured = project?.status === "IN_PROGRESS" && fund?.bound_project_id === project.id &&
      fund.spec_rating >= project.target_spec_rating && unit.bound_fund_ids.includes(fund.id)
      ? Math.min(output.qty, Math.max(0, project.required_progress - project.accumulated_progress)) : 0;
    if (project && poured > 0) {
      project.accumulated_progress += poured;
      for (const good of orderedKeys(output.embodied_inputs)) {
        addAmount(project.invested_materials, good, amount(output.embodied_inputs, good) * poured / totals.get(unit.id)!);
      }
      journal.push({ type: "project", project: project.id, delta: poured, reference: unit.id });
    }
    journal.push({ type: "flow", category: "production", good: output.good, from_zone: null,
      to_zone: unit.market_zone_id, qty: output.qty, reference: unit.id });
    if (poured > 0) journal.push({ type: "flow", category: "service", good: output.good, from_zone: unit.market_zone_id,
      to_zone: null, qty: poured, reference: project!.id });
    if (output.qty > poured) journal.push({ type: "flow", category: "service", good: output.good,
      from_zone: unit.market_zone_id, to_zone: null, qty: output.qty - poured, reference: `expired/${unit.id}` });
  }
}

function releaseSlot(world: WorldState, project: Project): void {
  const fund = lookup(world.funds, project.slipway_fund_id);
  if (fund?.bound_project_id === project.id) fund.bound_project_id = null;
}

function workOnExpansion(world: WorldState, order: ExpansionOrder, journal: Journal): boolean {
  const job = order.construction;
  if (!job) return true;
  const builder = requireEntry(world.actors, job.contractor, "施工方");
  const remaining = job.required - job.completed;
  let hours = remaining / Math.max(1, order.remaining_ticks);
  for (const actor of orderedValues(world.actors)) {
    if (actor.actor_type !== "pop" || actor.market_zone_id !== builder.market_zone_id || actor.hours_per_worker <= 0) continue;
    for (const tier of SKILL_ORDER) {
      if (hours <= QUANTITY_EPSILON) break;
      const available = Math.min(actor.alloc_idle_domestic[tier], Math.max(0,
        actor.working_age_by_tier[tier] * actor.participation_rate - actor.alloc_active_labor[tier] -
        actor.alloc_military[tier] - actor.alloc_in_training[tier])) * actor.hours_per_worker;
      const contracted = Math.min(available, hours, spendableMoney(builder, world) / job.wage);
      if (contracted <= QUANTITY_EPSILON) continue;
      const paid = transferMoney(world, builder, actor, contracted * job.wage, "wage", journal, order.id);
      const worked = paid / job.wage;
      actor.alloc_idle_domestic[tier] -= worked / actor.hours_per_worker;
      actor.alloc_active_labor[tier] += worked / actor.hours_per_worker;
      actor.tick_wage_income += paid;
      job.completed += worked;
      hours -= worked;
    }
  }
  const worked = job.completed - (job.required - remaining);
  world.op_log.push({ op_id: `CONSTRUCTION/${world.economy_month}/${order.id}`, tick: world.tick, actor_id: builder.id, mandate_id: null,
    op_type: "ConstructionWork", summary: "扩建批次已实付施工工时", payload: { batch: order.id, worked, completed: job.completed, required: job.required } });
  return job.completed + QUANTITY_EPSILON >= job.required;
}

export function changeProjects(world: WorldState, journal: Journal): void {
  for (const unit of orderedValues(world.units)) {
    if (unit.line_state === "CONVERTING") {
      unit.conversion_remaining_ticks--;
      if (unit.conversion_remaining_ticks <= 0 && unit.converting_to_recipe_id) {
        const recipe = requireEntry(world.recipes, unit.converting_to_recipe_id, "转产工艺");
        unit.active_recipe_id = recipe.id;
        unit.converting_to_recipe_id = null;
        unit.line_state = "ACTIVE";
        unit.line_efficiency = recipe.base_efficiency;
      }
    } else {
      const recipe = requireEntry(world.recipes, unit.active_recipe_id, "工艺");
      unit.line_efficiency = Math.min(1, unit.line_efficiency + recipe.efficiency_ramp);
    }
  }
  for (const project of orderedValues(world.projects)) {
    if (project.status !== "IN_PROGRESS" || project.accumulated_progress + QUANTITY_EPSILON < project.required_progress) continue;
    const id = `BUILT/${project.id}`;
    if (lookup(world.funds, id)) throw new Error(`完工资产编号冲突 ${id}`);
    world.funds[id] = {
      id, fund_type: project.target_fund_type, node_id: project.node_id, capacity: project.target_capacity,
      owner_id: project.owner_id, operator_id: project.owner_id, spec_rating: project.target_spec_rating,
      depreciation_rate: 0, depletable_reserve: null, compatible_recipes: [], bound_project_id: null,
      valuation_per_unit: 0,
    };
    releaseSlot(world, project);
    project.status = "COMPLETED";
    journal.push({ type: "fund", fund_type: project.target_fund_type, node: project.node_id,
      delta: project.target_capacity, reference: project.id });
    journal.push({ type: "project", project: project.id, delta: -project.accumulated_progress, reference: id });
    world.op_log.push({
      op_id: `AUTO/${world.tick}/${operationIndex(world)}`, tick: world.tick, actor_id: project.owner_id,
      mandate_id: null, op_type: "CompleteProject", summary: "建造项目完工转固",
      payload: { project_id: project.id, fund_id: id },
    });
  }
  for (const order of orderedValues(world.expansion_orders)) {
    if (order.started_month !== undefined && order.started_month === world.economy_month) continue;
    const finished = workOnExpansion(world, order, journal);
    order.remaining_ticks = Math.max(0, order.remaining_ticks - 1);
    if (order.remaining_ticks > 0 || !finished) continue;
    const fund = requireEntry(world.funds, order.fund_id, "扩建资产");
    fund.capacity += order.delta_capacity;
    if (fund.maturity_month !== undefined) fund.maturity_month = world.economy_month!;
    journal.push({ type: "fund", fund_type: fund.fund_type, node: fund.node_id, delta: order.delta_capacity, reference: order.id });
    delete world.expansion_orders[order.id];
    world.op_log.push({
      op_id: `AUTO/${world.tick}/${operationIndex(world)}`, tick: world.tick, actor_id: order.operator_id,
      mandate_id: null, op_type: "CompleteExpansion", summary: "扩建完工",
      payload: { order_id: order.id, fund_id: fund.id, delta_capacity: order.delta_capacity },
    });
  }
}

export function cancelProject(world: WorldState, project: Project, salvage: number, journal: Journal): void {
  const owner = requireEntry(world.actors, project.owner_id, "项目所有人");
  for (const good of orderedKeys(project.invested_materials)) {
    const recovered = amount(project.invested_materials, good) * salvage;
    if (recovered <= 0) continue;
    addAmount(owner.inventory, good, recovered);
    journal.push({ type: "flow", category: "salvage", good, from_zone: null,
      to_zone: owner.market_zone_id, qty: recovered, reference: project.id });
  }
  releaseSlot(world, project);
  project.status = "CANCELLED";
  journal.push({ type: "project", project: project.id, delta: -project.accumulated_progress, reference: project.id });
}
