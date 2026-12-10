import type { Id, MarketZone } from "./domain.js";
import { inventoryLocations } from "./inventory-accounts.js";
import type { Journal } from "./ledger.js";
import type { WorldState } from "./snapshot.js";
import type { MapTopology } from "./spatial.js";
import { amount, lookup, orderedKeys, orderedValues, requireEntry } from "./state.js";
import { lockedVoyageFuel } from "./waterborne.js";

export function changeController(
  world: WorldState, substrate: MapTopology | undefined, provinceId: number, controller: Id, requestedZone: Id | null,
): Id {
  if (!world.overlay) throw new Error("剧本未加载时代叠层");
  const controls = world.overlay.province_controls;
  const province = requireEntry(controls, String(provinceId), "省份实控记录");
  let zone = requestedZone !== null ? requireEntry(world.market_zones, requestedZone, "实控市场区") : undefined;
  if (zone && zone.country_id !== controller) throw new Error("市场区须属于实控方");
  if (!zone && substrate) {
    const map = new Map(substrate.provinces.map(shape => [shape.id, shape]));
    const pending = [provinceId];
    const seen = new Set(pending);
    for (let index = 0; index < pending.length && !zone; index++) {
      const shape = map.get(pending[index]!);
      if (!shape) continue;
      for (const neighbor of [...shape.neighbor_ids].sort((a, b) => a - b)) {
        if (seen.has(neighbor)) continue;
        seen.add(neighbor);
        const adjacent = lookup(controls, String(neighbor));
        if (!adjacent || adjacent.controller_id !== controller) continue;
        const market = lookup(world.market_zones, adjacent.market_zone_id);
        if (market?.country_id === controller) { zone = market; break; }
        pending.push(neighbor);
      }
    }
  }
  if (!zone) {
    const existing = lookup(world.market_zones, province.market_zone_id);
    const id = `OCC/${encodeURIComponent(controller)}/${provinceId}`;
    zone = lookup(world.market_zones, id);
    if (zone && zone.country_id !== controller) throw new Error("临时占领市场区编号冲突");
    if (!zone) {
      zone = {
        id, country_id: controller, name: `${provinceId} 占领市场区`, currency: existing?.currency ?? "b",
        exchange_rate: existing?.exchange_rate ?? 1, prices: { ...existing?.prices },
        price_caps: {}, ration_tiers: {}, price_history: [],
      } satisfies MarketZone;
      world.market_zones[id] = zone;
    }
  }
  province.controller_id = controller;
  province.market_zone_id = zone.id;
  return zone.id;
}

export function applyProvinceMarkets(world: WorldState, journal: Journal, includeTradingStock = false): void {
  if (!world.overlay) return;
  const physicalGoods = new Set(Object.values(world.freight_network?.markets ?? {}).flat());
  for (const route of orderedValues(world.waterborne?.waterways ?? {})) physicalGoods.add(route.fuel_good_id);
  const before = physicalGoods.size || Object.values(world.actors).some(actor => actor.unit_supply_stock)
    ? new Map(orderedValues(world.nodes).map(node => [node.id, node.market_zone_id])) : undefined;
  for (const node of orderedValues(world.nodes)) {
    const control = node.province_id === null ? undefined : lookup(world.overlay.province_controls, String(node.province_id));
    if (!control) continue;
    requireEntry(world.market_zones, control.market_zone_id, "实控市场区");
    node.market_zone_id = control.market_zone_id;
  }
  if (before) for (const { batch } of orderedValues(world.freight_reservations ?? {})) {
    const warehouse = batch.journey.origin_node_id;
    const from = before.get(warehouse);
    const to = world.nodes[warehouse]?.market_zone_id;
    if (from && to && from !== to) journal.push({ type: "flow", category: "transfer", good: batch.good_id,
      from_zone: from, to_zone: to, qty: batch.qty, reference: batch.batch_id });
  }
  if (before) for (const { good, qty, node, voyage } of lockedVoyageFuel(world)) {
    const from = before.get(node);
    const to = world.nodes[node]!.market_zone_id;
    if (from && from !== to) journal.push({ type: "flow", category: "transfer", good, from_zone: from, to_zone: to, qty, reference: voyage.id });
  }
  for (const actor of orderedValues(world.actors)) {
    const node = requireEntry(world.nodes, actor.node_id, "账户节点");
    const old = actor.market_zone_id;
    actor.market_zone_id = node.market_zone_id;
    if (before) for (const bucket of ["inventory", "isolated_reserves", "trading_inventory"] as const) {
      for (const good of orderedKeys(actor[bucket] ?? {})) {
        if (!physicalGoods.has(good)) continue;
        for (const [warehouse, qty] of inventoryLocations(actor, good, bucket)) {
          const from = before.get(warehouse);
          const to = world.nodes[warehouse]?.market_zone_id;
          if (!from || !to || from === to) continue;
          journal.push({ type: "flow", category: "transfer", good, from_zone: from, to_zone: to,
            qty, reference: `实控切区/${warehouse}/${actor.id}` });
        }
      }
    }
    if (before) for (const [force, stores] of Object.entries(actor.unit_supply_stock ?? {})) {
      for (const [warehouse, stock] of Object.entries(stores)) {
        const from = before.get(warehouse);
        const to = world.nodes[warehouse]?.market_zone_id;
        if (!from || !to || from === to) continue;
        for (const [good, qty] of Object.entries(stock.quantities)) if (qty > 0) journal.push({
          type: "flow", category: "transfer", good, from_zone: from, to_zone: to, qty,
          reference: `实控切区/${warehouse}/${force}`,
        });
      }
    }
    if (old === node.market_zone_id) continue;
    const stocks = [actor.inventory, actor.isolated_reserves, ...(includeTradingStock && actor.trading_inventory ? [actor.trading_inventory] : []),
      ...orderedValues(world.military_forces)
      .filter(force => force.owner_org_id === actor.id).map(force => force.equipment_stock)];
    for (const inventory of stocks) for (const good of orderedKeys(inventory)) {
      if (physicalGoods.has(good) && (inventory === actor.inventory || inventory === actor.isolated_reserves ||
        inventory === actor.trading_inventory)) continue;
      const qty = amount(inventory, good);
      if (qty <= 0) continue;
      journal.push({
        type: "flow", category: "transfer", good, from_zone: old, to_zone: node.market_zone_id, qty,
        reference: `实控切区/${node.id}/${actor.id}`,
      });
    }
  }
  for (const unit of orderedValues(world.units)) {
    unit.market_zone_id = requireEntry(world.nodes, unit.node_id, "生产节点").market_zone_id;
  }
}

export function bindRailwayPaths(world: WorldState, substrate: MapTopology | undefined): void {
  if (!substrate || !world.overlay) return;
  const railById = new Map(substrate.railways.map(rail => [rail.id, rail]));
  const provinces = new Map(substrate.provinces.map(province => [province.id, province]));
  for (const link of orderedValues(world.transport_links)) {
    const binding = lookup(world.overlay.transport_link_bindings, link.id);
    if (!binding) continue;
    const chain = new Set(binding.province_chain);
    for (const id of binding.railway_ids) {
      const rail = railById.get(id);
      if (!rail) throw new Error(`经济通道引用未定义铁路 ${link.id}/${id}`);
      if (binding.railway_scope === "segments") {
        const points = new Map(binding.province_chain.map((province, i) => [province, i]));
        if (!rail.province_ids.slice(1).some((province, i) => {
          const left = points.get(rail.province_ids[i]!);
          const right = points.get(province);
          return left !== undefined && right !== undefined && Math.abs(left - right) === 1;
        })) throw new Error(`经济通道未使用指定铁路区段 ${link.id}/${id}`);
      } else {
        for (const province of rail.province_ids) chain.add(province);
      }
    }
    for (const province of [...chain, ...binding.through_province_ids]) {
      const shape = provinces.get(province);
      if (!shape) throw new Error(`经济通道引用未定义省份 ${link.id}/${province}`);
      if (shape.kind === "land" && !lookup(world.overlay.province_controls, String(province))) {
        throw new Error(`经济通道陆地省份缺少实控记录 ${link.id}/${province}`);
      }
    }
    const bound = new Set([...chain, ...binding.through_province_ids].map(String));
    for (const province of Object.keys(binding.required_controller_ids ?? {})) {
      if (!bound.has(province) || !lookup(world.overlay.province_controls, province)) {
        throw new Error(`通道指定实控方的省份不在有效线路中 ${link.id}/${province}`);
      }
    }
    binding.province_chain = [...chain];
  }
}
