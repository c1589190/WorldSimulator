import type { CanonicalWorldSnapshot, Id } from "@worldsim/core";
import type { PopulationRow, PopulationWork } from "./contracts.js";

const total = (counts: Readonly<Record<string, number>>) => Object.values(counts).reduce((sum, value) => sum + value, 0);

export function populationRows(world: CanonicalWorldSnapshot, select: (id: Id, country: Id) => boolean): PopulationRow[] {
  const work = new Map<Id, PopulationWork[]>();
  for (const unit of Object.values(world.units)) {
    for (const binding of unit.labor_bindings) {
      const pop = world.actors[binding.pop_id];
      if (!pop || !select(pop.id, pop.country_id)) continue;
      const entries = work.get(pop.id) ?? [];
      entries.push({ unit_id: unit.id, activity: unit.name, requested: binding.requested_workers,
        approved: binding.approved_workers, hours: binding.actual_hours_worked });
      work.set(pop.id, entries);
    }
  }

  return Object.values(world.actors).flatMap(pop => {
    if (pop.actor_type !== "pop" || !select(pop.id, pop.country_id)) return [];
    const income = pop.income_history.at(-1);
    const zone = world.market_zones[pop.market_zone_id];
    const workingAge = total(pop.working_age_by_tier);
    return [{
      id: pop.id, name: pop.name, country_id: pop.country_id, market_zone_id: pop.market_zone_id,
      market: zone?.name ?? pop.market_zone_id, currency: pop.currency ?? zone?.currency ?? null, population: pop.youth + workingAge + pop.elderly_disabled,
      youth: pop.youth, working_age: workingAge, elderly_disabled: pop.elderly_disabled, military: total(pop.alloc_military),
      employed: income ? total(pop.alloc_active_labor) : null, cash: pop.cash,
      income: income ?? null, economic_class: income ? pop.derived_class : null, stratum: income ? pop.derived_stratum : null,
      subsistence: income ? pop.l1_satisfaction : null,
      ...(income && pop.l2_satisfaction !== undefined ? { l2_satisfaction: pop.l2_satisfaction } : {}),
      ...(income && pop.public_satisfaction !== undefined ? { public_satisfaction: pop.public_satisfaction } : {}),
      ...(income ? { unrest: pop.unrest } : {}),
      cash_endurance: income ? pop.cash_endurance_ticks : null,
      ...(pop.cohort_source ? { source: pop.cohort_source } : {}), work: work.get(pop.id) ?? [],
    }];
  }).sort((a, b) => a.market_zone_id.localeCompare(b.market_zone_id) || a.id.localeCompare(b.id));
}
