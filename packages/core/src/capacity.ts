import { effectiveMandates } from "./authority.js";
import { SKILL_ORDER, type FundAsset, type Id, type ProductionUnit, type Recipe } from "./domain.js";
import { spendableMoney } from "./finance.js";
import { shippingReserveDemand } from "./settlement.js";
import { linkFees } from "./monetary.js";
import { instantaneousLinks } from "./logistics.js";
import { usableFunds } from "./production.js";
import { inputRetention } from "./rounds.js";
import type { CanonicalWorldSnapshot, WorldState } from "./snapshot.js";
import { addAmount, amount, comparePriority, copyWorld, orderedKeys, orderedValues, QUANTITY_EPSILON, requireEntry } from "./state.js";

type Mode = "contracted" | "authorized" | "converted";
type Terms = Map<string, number>;

class CapacityProblem {
  readonly #limits = new Map<string, number>();
  readonly #variables: Array<{ terms: Terms; output: number }> = [];

  limit(key: string, capacity: number): void {
    this.#limits.set(key, Math.max(0, capacity));
  }

  factor(terms: Terms, key: string, usage: number): void {
    if (usage !== 0) terms.set(key, (terms.get(key) ?? 0) + usage);
  }

  add(terms: Terms, output: number): void {
    this.#variables.push({ terms, output });
  }

  solve(): number {
    if (!this.#variables.length) return 0;
    const n = this.#variables.length;
    const used = new Set(this.#variables.flatMap(variable => [...variable.terms.keys()]));
    const rows = [...this.#limits.entries()].filter(([id]) => used.has(id)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    const m = rows.length;
    const rhs = n + m;
    const matrix = Array.from({ length: m + 1 }, () => new Float64Array(rhs + 1));
    const objective = matrix[m]!;
    const basic = rows.map((_, i) => n + i);
    for (const [i, [id, capacity]] of rows.entries()) {
      const row = matrix[i]!;
      row[n + i] = 1;
      row[rhs] = capacity;
      for (const [j, variable] of this.#variables.entries()) row[j] = variable.terms.get(id) ?? 0;
    }
    for (const [j, variable] of this.#variables.entries()) objective[j] = -variable.output;
    // 所有约束的右端都非负，零动员是可行基点。同价退化按 Bland 规则稳定换基。
    for (;;) {
      const enter = objective.findIndex((value, column) => column < rhs && value < -QUANTITY_EPSILON);
      if (enter < 0) return Math.max(0, objective[rhs]!);
      let leave = -1;
      let minimum = Infinity;
      for (let i = 0; i < m; i++) {
        const row = matrix[i]!;
        const factor = row[enter]!;
        if (factor <= QUANTITY_EPSILON) continue;
        const ratio = row[rhs]! / factor;
        if (ratio < minimum - QUANTITY_EPSILON || Math.abs(ratio - minimum) <= QUANTITY_EPSILON &&
          basic[i]! < basic[leave]!) {
          minimum = ratio;
          leave = i;
        }
      }
      if (leave < 0) throw new Error("动员规划缺少有界约束");
      const pivot = matrix[leave]!;
      const denominator = pivot[enter]!;
      for (let j = 0; j <= rhs; j++) pivot[j] = pivot[j]! / denominator;
      for (let i = 0; i <= m; i++) {
        if (i === leave) continue;
        const row = matrix[i]!;
        const ratio = row[enter]!;
        if (Math.abs(ratio) <= QUANTITY_EPSILON) continue;
        for (let j = 0; j <= rhs; j++) row[j] = row[j]! - ratio * pivot[j]!;
      }
      basic[leave] = enter;
    }
  }
}

interface Candidate {
  readonly fund: FundAsset;
  readonly recipe: Recipe;
  readonly unit: ProductionUnit | undefined;
  readonly operator: Id;
  readonly zone: Id;
  readonly efficiency: number;
}

function output(world: WorldState, candidate: Candidate, good: Id): number {
  const node = requireEntry(world.nodes, candidate.unit?.node_id ?? candidate.fund.node_id, "产能节点");
  return amount(candidate.recipe.flow_outputs, good) * (candidate.recipe.climate_sensitive ? node.climate_factor : 1);
}

function matches(fund: FundAsset, recipe: Recipe): boolean {
  return fund.fund_type === recipe.fund_type &&
    (!fund.compatible_recipes.length || fund.compatible_recipes.includes(recipe.id));
}

function lookupCapacity(
  world: WorldState, candidates: readonly Candidate[], good: Id, mode: Mode,
): number {
  const problem = new CapacityProblem();
  const id = (...parts: string[]) => JSON.stringify(parts);
  const actors = orderedValues(world.actors);
  const units = orderedValues(world.units);
  const targets = new Set(candidates.map(candidate => candidate.operator));
  const inputs = new Set(candidates.flatMap(candidate => orderedKeys(candidate.recipe.flow_inputs)));
  const geography = new Set(candidates.map(candidate => candidate.zone));
  const countryByZone = new Set([...geography].map(zone => world.market_zones[zone]!.country_id));
  const stockByActor = new Map<Id, Map<Id, number>>();

  function stock(actorId: Id, material: Id): number {
    let prepared = stockByActor.get(actorId);
    if (!prepared) { prepared = new Map(); stockByActor.set(actorId, prepared); }
    const stored = prepared.get(material);
    if (stored !== undefined) return stored;
    const actor = requireEntry(world.actors, actorId, "库存主体");
    const planned = mode === "converted" || !targets.has(actorId) ? 0 :
      units.filter(unit => unit.operator_id === actorId && amount(world.recipes[unit.active_recipe_id]!.flow_outputs, good) > 0)
        .reduce((sum, unit) => {
          const recipe = world.recipes[unit.active_recipe_id]!;
          return sum + usableFunds(world, unit, recipe).reduce((cap, fund) => cap + fund.capacity, 0) *
            unit.line_efficiency / recipe.fund_per_scale * amount(recipe.flow_inputs, material) *
            Math.min(1, unit.target_stock_periods);
        }, 0);
    const nonTargetReserve = mode === "converted" ? 0 : Math.max(0, inputRetention(world, actor, material) - planned);
    const available = Math.max(0, amount(actor.inventory, material) - nonTargetReserve);
    problem.limit(id("stock", actorId, material), available);
    prepared.set(material, available);
    return available;
  }

  const skillOrder = [...SKILL_ORDER].reverse();
  for (const candidate of candidates) {
    const { fund, recipe, unit, operator, zone, efficiency } = candidate;
    if (efficiency <= 0 || fund.capacity <= 0) continue;
    const terms: Terms = new Map();
    const facility = id("fund", fund.id);
    problem.limit(facility, fund.capacity);
    problem.factor(terms, facility, recipe.fund_per_scale / efficiency);
    if (fund.depletable_reserve !== null) {
      const reserve = id("reserve", fund.id);
      problem.limit(reserve, fund.depletable_reserve);
      problem.factor(terms, reserve, orderedKeys(recipe.flow_outputs).reduce((sum, item) => sum + output(world, candidate, item), 0));
    }
    for (const input of orderedKeys(recipe.flow_inputs)) {
      stock(operator, input);
      problem.factor(terms, id("stock", operator, input), amount(recipe.flow_inputs, input));
    }
    const binds = unit ? [...unit.labor_bindings].sort(comparePriority) : [];
    let committedHours = 0;
    let requirements = 0;
    for (const tier of skillOrder) {
      requirements += recipe.labor_reqs[tier] ?? 0;
      if (mode === "converted") {
        committedHours += actors.reduce((sum, pop) => {
          if (pop.actor_type !== "pop" || pop.market_zone_id !== zone) return sum;
          const available = Math.max(0, pop.working_age_by_tier[tier] - pop.alloc_military[tier] - pop.alloc_in_training[tier]);
          return sum + available * pop.participation_rate * pop.hours_per_worker * pop.labor_efficiency_mod;
        }, 0);
      } else {
        // 现行合同按岗位技能计提，高技能劳动已在投工时安排到具体岗位。
        committedHours = binds.filter(binding => binding.skill_tier === tier).reduce((sum, binding) => {
          const actor = world.actors[binding.pop_id];
          return sum + (actor?.actor_type === "pop" ? binding.contracted_hours * actor.labor_efficiency_mod : 0);
        }, 0);
        requirements = recipe.labor_reqs[tier] ?? 0;
      }
      const labor = id("labor", mode === "converted" ? zone : unit!.id, tier);
      problem.limit(labor, committedHours);
      problem.factor(terms, labor, requirements);
    }

    if (unit && unit.wage_regime !== "post_sale") {
      const cash = id("cash", operator);
      problem.limit(cash, spendableMoney(world.actors[operator]!));
      const wage = skillOrder.reduce((sum, tier) => {
        const jobs = binds.filter(binding => binding.skill_tier === tier && binding.pop_id !== operator);
        const hours = jobs.reduce((total, job) => total + job.contracted_hours, 0);
        return sum + (hours > 0 ? jobs.reduce((total, job) => total + job.contracted_hours * job.wage_per_hour, 0) /
          hours * (recipe.labor_reqs[tier] ?? 0) : 0);
      }, 0);
      problem.factor(terms, cash, wage);
    }
    problem.add(terms, output(world, candidate, good));
  }

  if (mode !== "contracted" && targets.size && inputs.size) {
    const links = instantaneousLinks(world);
    for (const link of links) problem.limit(id("rail", link.id), link.phys_capacity);
    for (const actor of actors) {
      if (!countryByZone.has(world.market_zones[actor.market_zone_id]?.country_id ?? "") ||
        !effectiveMandates(world, "transfer_inventory", actor.id).length) continue;
      const connected = new Set([actor.market_zone_id]);
      const queue = [actor.market_zone_id];
      for (let index = 0; index < queue.length; index++) {
        for (const link of links) {
          if (link.from_zone_id !== queue[index] || connected.has(link.to_zone_id)) continue;
          connected.add(link.to_zone_id);
          queue.push(link.to_zone_id);
        }
      }
      const destinations = [...targets].sort().filter(operator => operator !== actor.id &&
        connected.has(world.actors[operator]!.market_zone_id));
      if (!destinations.length) continue;
      const cash = id("cash", actor.id);
      problem.limit(cash, spendableMoney(actor));
      for (const input of [...inputs].sort()) {
        if (stock(actor.id, input) <= 0) continue;
        const buyers = destinations.filter(operator => candidates.some(candidate =>
          candidate.operator === operator && amount(candidate.recipe.flow_inputs, input) > 0));
        if (!buyers.length) continue;
        const balance = (zone: Id) => id("throughput", actor.id, input, zone);
        // 每个发货人和商品保留独立流量，所有流共同竞争同一线路的物理运力。
        problem.limit(balance(actor.market_zone_id), 0);
        problem.add(new Map([[id("stock", actor.id, input), 1], [balance(actor.market_zone_id), -1]]), 0);
        for (const operator of buyers) {
          const zone = world.actors[operator]!.market_zone_id;
          stock(operator, input);
          problem.limit(balance(zone), 0);
          problem.add(new Map([[balance(zone), 1], [id("stock", operator, input), -1]]), 0);
        }
        for (const link of links) {
          if (!connected.has(link.from_zone_id) || link.from_zone_id === link.to_zone_id) continue;
          const from = balance(link.from_zone_id);
          const to = balance(link.to_zone_id);
          const fee = linkFees(world, link, actor);
          if (!Number.isFinite(fee)) continue;
          problem.limit(from, 0);
          problem.limit(to, 0);
          const terms = new Map([[from, 1], [to, -1], [id("rail", link.id), world.commodities[input]!.unit_transport_load], [cash, fee]]);
          if (world.monetary) {
            const reserves = shippingReserveDemand(world, actor, link);
            if (!reserves) continue;
            for (const [reserve, rate] of reserves) {
              const budget = id("clearing", reserve);
              problem.limit(budget, spendableMoney(world.actors[reserve]!));
              terms.set(budget, rate);
            }
          }
          problem.add(terms, 0);
        }
      }
    }
  }
  return problem.solve();
}

export interface CapacityReport {
  readonly country_id: Id;
  readonly good_id: Id;
  readonly actual: number;
  readonly installed: number;
  readonly bottlenecks: Readonly<Record<Id, number>>;
  readonly mobilization: {
    readonly contracted_local: number;
    readonly authorized_immediate: number;
    readonly after_conversion: number;
  };
}

export function strategicCapacity(snapshot: CanonicalWorldSnapshot, country: Id, good: Id): CapacityReport {
  const world = copyWorld(snapshot);
  requireEntry(world.commodities, good, "目标产品");
  const recipes = orderedValues(world.recipes).filter(recipe => amount(recipe.flow_outputs, good) > 0);
  const prepared: Candidate[] = [];
  const bottlenecks: Record<Id, number> = {};
  const installedByFund = new Map<Id, number>();
  let actual = 0;
  for (const unit of orderedValues(world.units)) {
    if ((world.market_zones[unit.market_zone_id]?.country_id ?? unit.country_id) !== country) continue;
    actual += amount(unit.last_outputs, good);
    const recipe = world.recipes[unit.active_recipe_id];
    if (!recipe || amount(recipe.flow_outputs, good) <= 0) continue;
    if (unit.last_shortfall_scale > 0) addAmount(bottlenecks, unit.last_bottleneck, unit.last_shortfall_scale * amount(recipe.flow_outputs, good));
    for (const fund of usableFunds(world, unit, recipe)) {
      const candidate = { fund, recipe, unit, operator: unit.operator_id, zone: unit.market_zone_id, efficiency: unit.line_efficiency };
      const capacity = fund.capacity * candidate.efficiency / recipe.fund_per_scale * output(world, candidate, good);
      installedByFund.set(fund.id, Math.max(capacity, installedByFund.get(fund.id) ?? 0));
      if (unit.line_state === "ACTIVE") prepared.push(candidate);
    }
  }

  const convertible: Candidate[] = [...prepared];
  for (const fund of orderedValues(world.funds)) {
    const node = world.nodes[fund.node_id];
    if (!node || world.market_zones[node.market_zone_id]?.country_id !== country || fund.bound_project_id !== null) continue;
    const operator = world.actors[fund.operator_id];
    if (!operator || (operator.country_id !== country && operator.market_zone_id !== node.market_zone_id)) continue;
    for (const recipe of recipes) {
      if (!matches(fund, recipe) || prepared.some(item => item.fund.id === fund.id && item.recipe.id === recipe.id && item.efficiency === 1)) continue;
      const binding = prepared.find(item => item.fund.id === fund.id)?.unit;
      convertible.push({ fund, recipe, unit: binding, operator: fund.operator_id, zone: node.market_zone_id, efficiency: 1 });
    }
  }
  return {
    country_id: country, good_id: good, actual,
    installed: [...installedByFund.values()].reduce((sum, capacity) => sum + capacity, 0), bottlenecks,
    mobilization: {
      contracted_local: lookupCapacity(world, prepared, good, "contracted"),
      authorized_immediate: lookupCapacity(world, prepared, good, "authorized"),
      after_conversion: lookupCapacity(world, convertible, good, "converted"),
    },
  };
}
