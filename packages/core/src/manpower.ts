import { effectiveMandates } from "./authority.js";
import { SKILL_ORDER, type Id, type Pop, type SkillTier } from "./domain.js";
import { adjustForcePersonnel } from "./military-formation.js";
import type { WorldState } from "./snapshot.js";
import { compareIds } from "./snapshot.js";
import { finiteQuantity, lookup, orderedValues, QUANTITY_EPSILON, requireEntry } from "./state.js";

export function requirePop(world: WorldState, id: Id): Pop {
  const pop = requireEntry(world.actors, id, "人口群体");
  if (pop.actor_type !== "pop") throw new Error(`${id} 不是人口群体`);
  return pop;
}

export function resetAllocations(world: WorldState): void {
  const pops = orderedValues(world.actors).filter(actor => actor.actor_type === "pop");
  for (const pop of pops) {
    for (const tier of SKILL_ORDER) {
      pop.alloc_military[tier] = 0;
      pop.alloc_in_training[tier] = 0;
      pop.alloc_active_labor[tier] = 0;
    }
  }
  for (const force of orderedValues(world.military_forces)) {
    const pop = requirePop(world, force.pop_id);
    pop.alloc_military[force.skill_tier] += force.headcount;
  }
  for (const cohort of orderedValues(world.school_reservoirs)) {
    if (!cohort.from_youth && cohort.source_tier) {
      const pop = requirePop(world, cohort.pop_id);
      pop.alloc_in_training[cohort.source_tier] += cohort.headcount;
    }
  }
  for (const pop of pops) {
    for (const tier of SKILL_ORDER) {
      const idle = pop.working_age_by_tier[tier] - pop.alloc_military[tier] - pop.alloc_in_training[tier];
      if (idle < -QUANTITY_EPSILON) throw new Error(`适龄人口重复分配 ${pop.id}/${tier}`);
      pop.alloc_idle_domestic[tier] = Math.max(0, idle);
    }
  }
}

export interface RecruitmentRequest {
  readonly country_id: Id;
  readonly skill_tier: SkillTier;
  readonly headcount: number;
}

export interface RecruitmentSource {
  readonly pop_id: Id;
  readonly from: "alloc_idle_domestic" | "alloc_active_labor";
  readonly headcount: number;
}

export function planRecruitment(world: WorldState, request: RecruitmentRequest): RecruitmentSource[] {
  finiteQuantity(request.headcount, "征召量");
  const eligible = orderedValues(world.actors).filter((actor): actor is Pop => actor.actor_type === "pop" &&
    actor.country_id === request.country_id && !effectiveMandates(world, "reserved_occupation", `pop:${actor.id}`)
      .some(grant => (grant.params[request.skill_tier] ?? 0) >= 1))
    .sort((a, b) => (a.mobilization_priority ?? 0) - (b.mobilization_priority ?? 0) || compareIds(a.id, b.id));
  let remaining = request.headcount;
  const plan: RecruitmentSource[] = [];
  for (const from of ["alloc_idle_domestic", "alloc_active_labor"] as const) {
    for (const pop of eligible) {
      if (remaining <= 0) break;
      const qty = Math.min(remaining, pop[from][request.skill_tier]);
      if (qty <= 0) continue;
      plan.push({ pop_id: pop.id, from, headcount: qty });
      remaining -= qty;
    }
  }
  return plan;
}

export function applyRecruitment(
  world: WorldState, request: RecruitmentRequest, owner: Id, branch: Id, plan: readonly RecruitmentSource[],
): void {
  for (const source of plan) {
    const pop = requirePop(world, source.pop_id);
    pop[source.from][request.skill_tier] -= source.headcount;
    pop.alloc_military[request.skill_tier] += source.headcount;
    const id = "FORCE/" + [owner, branch, pop.id, request.skill_tier].map(encodeURIComponent).join("/");
    const force = lookup(world.military_forces, id);
    if (force) adjustForcePersonnel(force, source.headcount);
    else {
      world.military_forces[id] = {
        id, name: `${pop.name} ${branch}`, country_id: request.country_id, owner_org_id: owner, branch,
        pop_id: pop.id, skill_tier: request.skill_tier, headcount: source.headcount,
        equipment_stock: {}, province_id: world.nodes[pop.node_id]?.province_id ?? null,
      };
    }
  }
}
