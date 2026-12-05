import { newClaim } from "@worldsim/core";

const openingGroups = {
  "BE-CENTRAL": [
    ["farmers", "农业自营户", 20, 20, "rural"],
    ["farmhands", "受雇农工", 15, 9, "rural"],
    ["workers", "城市工薪户", 60, 46, "urban"],
    ["owners", "资产收益户", 5, 25, "urban"],
  ],
  "BE-WALLONIA": [
    ["farmers", "农业经营户", 12, 12, "rural"],
    ["industry", "煤钢工薪户", 43, 39, "urban"],
    ["workers", "其他工薪户", 40, 24, "mixed"],
    ["owners", "资产收益户", 5, 25, "urban"],
  ],
};
const source = "1936 比利时人口演示。分组人数、期初现金份额、用工配置和收益契约均为试局估计。";
const central = "BE-CENTRAL";
const wallonia = "BE-WALLONIA";
const skills = t0 => ({ T0: t0, T1: 0, T2: 0, T3: 0 });
const cohort = (zone, role) => zone + "-" + role;

function splitResidents(world, settings, zone, rows) {
  const oldId = zone + "-population";
  const pop = world.actors[oldId];
  const adults = pop.working_age_by_tier.T0;
  const military = pop.alloc_military.T0;
  let peopleShare = 0;
  let cashShare = 0;
  const ids = rows.map(([role, name, people, cash, residence]) => {
    const id = cohort(zone, role);
    const portion = total => Math.round(total * (peopleShare + people) / 100) - Math.round(total * peopleShare / 100);
    const working = portion(adults);
    const active = role === "workers" ? military : 0;
    world.actors[id] = {
      ...structuredClone(pop), id, name, urban_rural: residence, cohort_source: source,
      youth: portion(pop.youth), elderly_disabled: portion(pop.elderly_disabled),
      working_age_by_tier: skills(working), alloc_military: skills(active), alloc_idle_domestic: skills(working - active),
      cash: pop.cash * (cashShare + cash) / 100 - pop.cash * cashShare / 100,
    };
    peopleShare += people;
    cashShare += cash;
    return id;
  });
  if (peopleShare !== 100 || cashShare !== 100) throw new Error("人口组份额须合计为 100%");
  const replace = list => list.flatMap(id => id === oldId ? ids : [id]);
  for (const seat of settings.seats) seat.actor_ids = replace(seat.actor_ids);
  for (const scope of settings.scopes) scope.owned_actor_ids = replace(scope.owned_actor_ids);
  for (const force of Object.values(world.military_forces)) {
    if (force.pop_id === oldId) force.pop_id = cohort(zone, "workers");
  }
  delete world.actors[oldId];
}

function bind(template, unit, pop, workers, wage) {
  return { ...template, id: unit, pop_id: pop, requested_workers: workers, wage_per_hour: wage };
}

export function addBelgianCohorts(world, settings) {
  for (const [zone, rows] of Object.entries(openingGroups)) splitResidents(world, settings, zone, rows);
  const farm = world.units[central + "/grain"];
  const farmFund = world.funds[farm.bound_fund_ids[0]];
  const capacity = farmFund.capacity;
  const labor = farm.labor_bindings[0];
  const farmAccount = world.actors[farm.operator_id];
  const seedGrain = farmAccount.inventory.grain;
  for (const [zone, fraction] of [[central, 0.35], [wallonia, 0.15]]) {
    const id = zone + "/independent-grain";
    const operator = cohort(zone, "farmers");
    const share = capacity * fraction;
    const inventory = seedGrain * fraction;
    farmFund.capacity -= share;
    farmAccount.inventory.grain -= inventory;
    world.actors[operator].inventory.grain = inventory;
    world.funds[id] = { ...farmFund, id, node_id: zone, owner_id: operator, operator_id: operator, capacity: share };
    world.units[id] = {
      ...structuredClone(farm), id, name: "自营农业", node_id: zone, market_zone_id: zone, operator_id: operator,
      bound_fund_ids: [id], labor_bindings: [bind(labor, id, operator, share, 0)],
    };
  }
  farm.labor_bindings = [bind(labor, farm.id, cohort(central, "farmhands"), farmFund.capacity, 0.18)];

  for (const unit of Object.values(world.units)) {
    if (unit.operator_id !== "BE-industry") continue;
    unit.labor_bindings = unit.labor_bindings.map(entry => ({
      ...entry, pop_id: cohort(wallonia, "industry"), wage_per_hour: 0.22,
    }));
  }
  for (const [zone, label, workers] of [[central, "港口与铁路作业", 1800], [wallonia, "铁路与货场作业", 1000]]) {
    const id = zone + "/transport-labor";
    const operator = "BE-carrier";
    world.recipes[id] = {
      ...world.recipes[farm.active_recipe_id], id, name: label, fund_type: id, flow_outputs: {}, climate_sensitive: false,
    };
    world.funds[id] = { ...farmFund, id, fund_type: id, node_id: zone, owner_id: operator, operator_id: operator,
      capacity: workers, compatible_recipes: [id], valuation_per_unit: 0 };
    world.units[id] = {
      ...structuredClone(farm), id, name: label, node_id: zone, market_zone_id: zone, operator_id: operator,
      active_recipe_id: id, bound_fund_ids: [id],
      labor_bindings: [{ ...bind(labor, id, cohort(zone, "workers"), workers, 0.24), is_guaranteed: true }],
    };
  }

  for (const [fund, zone, rent] of [[farmFund, central, 110], [world.funds[wallonia + "/coal"], wallonia, 350]]) {
    const recipient = cohort(zone, "owners");
    const id = fund.id + "/rent";
    fund.owner_id = recipient;
    world.claims[id] = { ...newClaim(id, fund.operator_id, recipient, "fixed"), rate_or_amount: rent };
  }
}
