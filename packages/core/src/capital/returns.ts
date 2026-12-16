import { type WorldState } from "../snapshot.js";
import { type UnitProduction, installedScale } from "../production.js";
import { type SeasonLogistics } from "../logistics.js";
import { type Journal } from "../ledger.js";
import { amount, QUANTITY_EPSILON, orderedKeys, addAmount, orderedValues } from "../state.js";
import { inputRetention } from "../rounds.js";
import { transferMoney, spendableMoney } from "../finance.js";
import { productionStock, withdrawInventoryCost } from "../inventory-accounts.js";
import { type Id } from "../domain.js";

export function updateIndustryResults(world: WorldState, production: readonly UnitProduction[], logistics: SeasonLogistics,
  journal: Journal): void {
  const sales = new Map<string, { qty: number; paid: number }>();
  for (const fill of logistics.filledOrders) {
    const key = JSON.stringify([fill.seller_id, fill.bid.good_id]);
    const entry = sales.get(key) ?? { qty: 0, paid: 0 };
    entry.qty += fill.qty;
    entry.paid += fill.seller_received;
    sales.set(key, entry);
  }
  for (const receipt of logistics.deferredSaleReceipts) {
    const key = JSON.stringify([receipt.seller_id, receipt.good_id]);
    const entry = sales.get(key) ?? { qty: 0, paid: 0 };
    entry.paid += receipt.seller_received;
    sales.set(key, entry);
  }
  const outputByOperator = new Map<string, number>();
  const capacityByOperator = new Map<string, number>();
  const nodeOutput = new Map<string, number>();
  const nodeCapacity = new Map<string, number>();
  const zoneCapacityByGood = new Map<string, number>();
  for (const row of production) {
    const recipe = world.recipes[world.units[row.id]!.active_recipe_id]!;
    for (const [good, coeff] of Object.entries(recipe.flow_outputs)) {
      const key = JSON.stringify([row.operator, good]);
      outputByOperator.set(key, (outputByOperator.get(key) ?? 0) + amount(row.outputs, good));
      capacityByOperator.set(key, (capacityByOperator.get(key) ?? 0) + row.installed_scale * coeff);
      if (world.production_version === 2) {
        const nodeKey = JSON.stringify([row.operator, world.units[row.id]!.node_id, good]);
        nodeOutput.set(nodeKey, (nodeOutput.get(nodeKey) ?? 0) + amount(row.outputs, good));
        nodeCapacity.set(nodeKey, (nodeCapacity.get(nodeKey) ?? 0) + row.installed_scale * coeff);
      }
      const zoneKey = JSON.stringify([row.zone, good]);
      zoneCapacityByGood.set(zoneKey, (zoneCapacityByGood.get(zoneKey) ?? 0) + row.installed_scale * coeff);
    }
  }
  for (const row of production) {
    const unit = world.units[row.id]!;
    const recipe = world.recipes[unit.active_recipe_id]!;
    const operator = world.actors[row.operator]!;
    let revenue = 0;
    const scales: number[] = [];
    for (const [good, coefficient] of Object.entries(recipe.flow_outputs)) {
      if (world.commodities[good]?.kind !== "flow" || coefficient <= 0 || operator.actor_type === "pop") continue;
      const key = JSON.stringify([row.operator, good]);
      const sold = sales.get(key);
      const output = outputByOperator.get(key) ?? 0;
      const capacity = capacityByOperator.get(key) ?? 0;
      const share = output > 0 ? amount(row.outputs, good) / output : capacity > 0 ? row.installed_scale * coefficient / capacity : 0;
      revenue += (sold?.paid ?? 0) * share;
      const regional = world.production_version === 2;
      const onHand = regional ? productionStock(operator, unit.node_id, good) : amount(operator.inventory, good);
      const stock = Math.max(0, onHand - inputRetention(world, operator, good, regional ? unit.node_id : undefined));
      let stockShare = share;
      if (regional) {
        const nodeKey = JSON.stringify([row.operator, unit.node_id, good]);
        const localOutput = nodeOutput.get(nodeKey) ?? 0;
        const localCapacity = nodeCapacity.get(nodeKey) ?? 0;
        stockShare = localOutput > 0 ? amount(row.outputs, good) / localOutput :
          localCapacity > 0 ? row.installed_scale * coefficient / localCapacity : 0;
      }
      const zoneShortfall = Math.max(0, amount(world.market_zones[unit.market_zone_id]?.funded_shortfall ?? {}, good));
      const zoneCap = zoneCapacityByGood.get(JSON.stringify([unit.market_zone_id, good])) ?? 0;
      const zoneCapShare = zoneCap > QUANTITY_EPSILON ? (row.installed_scale * coefficient) / zoneCap : 0;
      const unmetDemand = stock <= QUANTITY_EPSILON ? zoneShortfall * zoneCapShare : 0;
      const baseDemand = sold?.qty ? sold.qty * share : row.scale * coefficient * (stock > 0 ? 0.75 : 1.15);
      const demand = baseDemand + unmetDemand;
      scales.push(Math.max(0, demand * 1.1 - stock * stockShare * 0.3) / coefficient);
    }
    const installedAssets = unit.bound_fund_ids.reduce((sum, id) => sum + (world.funds[id]?.capacity ?? 0), 0);
    for (const id of unit.bound_fund_ids) {
      const fund = world.funds[id];
      if (!fund || fund.capacity <= 0) continue;
      const operating = Math.max(0, revenue - (row.historical_input_cost ?? row.intermediate_value) - row.wages_accrued) *
        fund.capacity / installedAssets;
      const upkeep = fund.upkeep ?? (unit.expansion && {
        contractor: unit.expansion.contractor,
        cost_per_capacity: unit.expansion.maintenance_per_capacity,
        ...(unit.expansion.maintenance_material_per_capacity ? { material_per_capacity: unit.expansion.maintenance_material_per_capacity } : {}),
      });
      const provider = upkeep && world.actors[upkeep.contractor];
      const due = (upkeep?.cost_per_capacity ?? 0) * fund.capacity;
      const paid = provider ? transferMoney(world, operator, provider,
        Math.min(due, fund.batch_unit_id ? operating : Infinity), "maintenance", journal, fund.id) : 0;
      let materialCost = 0;
      let materialFulfillment = 1;
      const upkeepMaterials = upkeep?.material_per_capacity;
      if (upkeepMaterials && operator.actor_type === "organization") {
        for (const goodId of orderedKeys(upkeepMaterials)) {
          const req = amount(upkeepMaterials, goodId) * fund.capacity;
          if (req <= QUANTITY_EPSILON) continue;
          const available = world.production_version === 2 ? productionStock(operator, unit.node_id, goodId) : amount(operator.inventory, goodId);
          const used = Math.min(req, available);
          if (used > QUANTITY_EPSILON) {
            materialCost += withdrawInventoryCost(world, operator, goodId, used, "inventory", unit.node_id);
            addAmount(operator.inventory, goodId, -used);
            journal.push({
              type: "flow", category: "input", good: goodId, from_zone: operator.market_zone_id, to_zone: null,
              qty: used, reference: `${fund.id}/upkeep`,
            });
          }
          materialFulfillment = Math.min(materialFulfillment, used / req);
        }
      }
      const realized = Math.max(0, operating - paid - materialCost);
      if (fund.batch_unit_id) fund.batch_cash = Math.min(spendableMoney(operator, world), realized);
      if (due > QUANTITY_EPSILON && paid < due) unit.line_efficiency = Math.max(0.25, unit.line_efficiency - 0.025 * (1 - paid / due));
      if (upkeepMaterials && materialFulfillment < 1 - QUANTITY_EPSILON) {
        unit.line_efficiency = Math.max(0.25, unit.line_efficiency - 0.025 * (1 - materialFulfillment));
      } else if (upkeepMaterials && materialFulfillment >= 1 - QUANTITY_EPSILON && (due <= QUANTITY_EPSILON || paid >= due - QUANTITY_EPSILON)) {
        unit.line_efficiency = Math.min(1, unit.line_efficiency + 0.01);
      }
      if (operator.actor_type === "organization") {
        const anchor = fund.replacement_value ?? unit.expansion?.cost_per_capacity ?? fund.valuation_per_unit;
        if (fund.replacement_value === undefined && anchor > 0) fund.replacement_value = anchor;
        if (anchor > 0) {
          const perCapacityIncome = realized / Math.max(fund.capacity, QUANTITY_EPSILON);
          const incomeValue = perCapacityIncome * 6;
          const target = Math.max(0.2 * anchor, Math.min(5 * anchor, (anchor + incomeValue) * 0.5));
          fund.valuation_per_unit = 0.5 * fund.valuation_per_unit + 0.5 * target;
        }
      }
    }
    if (scales.length) {
      const installed = installedScale(world, unit, recipe);
      unit.planned_scale = Math.min(installed, Math.max(0.05 * installed, ...scales));
    }
  }
}

export function refreshIndustryControl(world: WorldState): void {
  for (const operator of orderedValues(world.actors)) {
    if (operator.actor_type !== "organization" || operator.org_kind !== "enterprises") continue;
    const funds = orderedValues(world.funds).filter(fund => fund.operator_id === operator.id && fund.capacity > 0);
    const capacity = funds.reduce((total, fund) => total + fund.capacity, 0);
    if (capacity <= 0) continue;
    const shares: Record<Id, number> = {};
    for (const fund of funds) {
      if (fund.control_shares === undefined && !fund.batch_unit_id) {
        fund.control_shares = operator.control_blocks ? { ...operator.control_blocks } : {};
      }
      if (fund.batch_unit_id) {
        if (fund.owner_id !== operator.id) addAmount(shares, fund.owner_id, fund.capacity / capacity);
      } else for (const [id, share] of Object.entries(fund.control_shares ?? {})) addAmount(shares, id, share * fund.capacity / capacity);
    }
    if (funds.length || operator.control_blocks) operator.control_blocks = shares;
  }
}
