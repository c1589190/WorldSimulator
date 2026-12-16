import type { Actor, Id } from "./domain.js";
import { openingPrice } from "./monetary.js";
import type { CanonicalWorldSnapshot, WorldState } from "./snapshot.js";
import { addAmount, amount, orderedKeys, orderedValues, QUANTITY_EPSILON, requireEntry, setAmount } from "./state.js";

type Bucket = "inventory" | "trading_inventory" | "isolated_reserves";
const buckets: readonly Bucket[] = ["inventory", "trading_inventory", "isolated_reserves"];

function assessedPrice(world: WorldState, actor: Actor, good: Id) {
  return world.market_zones[actor.market_zone_id]?.prices[good] ??
    openingPrice(world, actor.market_zone_id, requireEntry(world.commodities, good, "库存商品"));
}

function locationBook(
  holder: NonNullable<Actor["location_inventory_qty"]>, node: Id, bucket: Bucket,
) {
  const byBucket = holder[node] ??= {};
  return byBucket[bucket] ??= {};
}

function locationTotals(actor: Actor, bucket: Bucket, good: Id): { qty: number; cost: number; nodes: Id[] } {
  const qtyMap = actor.location_inventory_qty ?? {};
  const costMap = actor.location_inventory_costs ?? {};
  const nodes = [...new Set([...orderedKeys(qtyMap), ...orderedKeys(costMap)])].sort();
  let qty = 0;
  let cost = 0;
  for (const node of nodes) {
    qty += amount(qtyMap[node]?.[bucket] ?? {}, good);
    cost += amount(costMap[node]?.[bucket] ?? {}, good);
  }
  return { qty, cost, nodes };
}

function pruneZero(map: Record<Id, number>, good: Id): void {
  if (Math.abs(map[good] ?? 0) <= QUANTITY_EPSILON) delete map[good];
}

/** 指定仓位持有量。旧单点账户只可从自己的账户节点取货。 */
export function inventoryAtNode(actor: Pick<CanonicalWorldSnapshot["actors"][Id], Bucket | "node_id" | "location_inventory_qty">,
  nodeId: Id, good: Id, bucket: Bucket = "inventory"): number {
  const stocks = actor.location_inventory_qty ?? {};
  function at(id: Id) {
    const quantities = stocks[id]?.[bucket];
    return quantities && typeof quantities === "object" && !Array.isArray(quantities) ?
      quantities as Readonly<Record<Id, unknown>> : undefined;
  }
  const located = orderedKeys(stocks).some(id => Object.hasOwn(at(id) ?? {}, good));
  if (!located) return actor.node_id === nodeId ? amount(actor[bucket] ?? {}, good) : 0;
  const lots = at(nodeId);
  const qty = lots && Object.hasOwn(lots, good) ? lots[good] : undefined;
  return Math.min(typeof qty === "number" ? qty : 0, amount(actor[bucket] ?? {}, good));
}

// 只有本仓时沿用账户总量，避免同一存量两套浮点累加顺序改变生产瓶颈。
export function productionStock(actor: Actor, node: Id, good: Id): number {
  const locations = actor.location_inventory_qty ?? {};
  if (node === actor.node_id && !orderedKeys(locations).some(id =>
    id !== node && amount(locations[id]?.inventory ?? {}, good) > 0)) return amount(actor.inventory, good);
  return inventoryAtNode(actor, node, good);
}

export function inventoryLocations(actor: Actor, good: Id, bucket: Bucket): readonly (readonly [Id, number])[] {
  const stocks = actor.location_inventory_qty ?? {};
  const total = amount(actor[bucket] ?? {}, good);
  const located = orderedKeys(stocks).flatMap(id => {
    const qty = amount(stocks[id]?.[bucket] ?? {}, good);
    return qty > QUANTITY_EPSILON ? [[id, qty] as const] : [];
  });
  const unlocated = total - located.reduce((sum, [, qty]) => sum + qty, 0);
  if (unlocated < -QUANTITY_EPSILON) throw new Error(`分仓库存超过账户汇总 ${actor.id}/${good}`);
  if (unlocated > QUANTITY_EPSILON) located.push([actor.node_id, unlocated]);
  return located;
}

export function carryInventoryAccounts(world: WorldState): void {
  if (world.economy_month === undefined) return;
  for (const actor of orderedValues(world.actors)) for (const bucket of buckets) {
    const stock = actor[bucket];
    const books = actor.inventory_costs ??= {};
    const book = books[bucket] ??= {};
    const locQty = actor.location_inventory_qty ??= {};
    const locCosts = actor.location_inventory_costs ??= {};
    for (const good of [...new Set([...orderedKeys(book), ...orderedKeys(locQty).flatMap(n => orderedKeys(locQty[n]?.[bucket] ?? {}))])]) {
      if (amount(stock ?? {}, good) <= QUANTITY_EPSILON) {
        delete book[good];
        for (const node of orderedKeys(locQty)) delete locQty[node]?.[bucket]?.[good];
        for (const node of orderedKeys(locCosts)) delete locCosts[node]?.[bucket]?.[good];
      }
    }
    if (!stock) continue;
    for (const good of orderedKeys(stock)) {
      const totalQty = amount(stock, good);
      if (totalQty <= QUANTITY_EPSILON) continue;
      const current = locationTotals(actor, bucket, good);
      if (book[good] === undefined && current.qty <= QUANTITY_EPSILON) {
        book[good] = totalQty * assessedPrice(world, actor, good);
      }
      const totalCost = amount(book, good);
      if (Math.abs(current.qty - totalQty) > QUANTITY_EPSILON || Math.abs(current.cost - totalCost) > QUANTITY_EPSILON) {
        const homeQty = locationBook(locQty, actor.node_id, bucket);
        const homeCost = locationBook(locCosts, actor.node_id, bucket);
        const otherQty = current.qty - amount(homeQty, good);
        const otherCost = current.cost - amount(homeCost, good);
        if (otherQty > totalQty + QUANTITY_EPSILON || otherCost > totalCost + QUANTITY_EPSILON) {
          for (const node of current.nodes) {
            delete locQty[node]?.[bucket]?.[good];
            delete locCosts[node]?.[bucket]?.[good];
          }
          setAmount(homeQty, good, totalQty);
          setAmount(homeCost, good, totalCost);
        } else {
          setAmount(homeQty, good, Math.max(0, totalQty - otherQty));
          setAmount(homeCost, good, Math.max(0, totalCost - otherCost));
        }
      }
    }
  }
}

export function withdrawInventoryCost(
  world: WorldState, actor: Actor, good: Id, qty: number, bucket: Bucket = "inventory", nodeId?: Id,
): number {
  if (world.economy_month === undefined || qty <= 0) return 0;
  const onHand = amount(actor[bucket] ?? {}, good);
  const book = (actor.inventory_costs ??= {})[bucket] ??= {};
  const locQty = actor.location_inventory_qty ??= {};
  const locCosts = actor.location_inventory_costs ??= {};
  const current = locationTotals(actor, bucket, good);
  const initialized = book[good] !== undefined || current.qty > QUANTITY_EPSILON;
  const basis = initialized ? amount(book, good) : onHand * assessedPrice(world, actor, good);
  if (current.qty <= QUANTITY_EPSILON && onHand > QUANTITY_EPSILON) {
    setAmount(locationBook(locQty, actor.node_id, bucket), good, onHand);
    setAmount(locationBook(locCosts, actor.node_id, bucket), good, basis);
  }
  const nodes = locationTotals(actor, bucket, good).nodes;
  const order = nodeId && nodes.includes(nodeId)
    ? [nodeId, ...nodes.filter(node => node !== nodeId)]
    : nodes.includes(actor.node_id)
      ? [actor.node_id, ...nodes.filter(node => node !== actor.node_id)]
      : nodes;
  let remaining = Math.min(qty, onHand);
  let removed = 0;
  for (const node of order) {
    if (remaining <= QUANTITY_EPSILON) break;
    const nQtyBook = locationBook(locQty, node, bucket);
    const nCostBook = locationBook(locCosts, node, bucket);
    const avail = amount(nQtyBook, good);
    if (avail <= QUANTITY_EPSILON) continue;
    const take = Math.min(remaining, avail);
    const nBasis = amount(nCostBook, good);
    const takeCost = nBasis * Math.min(1, take / avail);
    setAmount(nQtyBook, good, Math.max(0, avail - take));
    setAmount(nCostBook, good, Math.max(0, nBasis - takeCost));
    pruneZero(nQtyBook, good);
    pruneZero(nCostBook, good);
    remaining -= take;
    removed += takeCost;
  }
  if (remaining > QUANTITY_EPSILON && onHand > QUANTITY_EPSILON) {
    removed += Math.max(0, basis - removed) * Math.min(1, remaining / onHand);
  }
  const remainingBasis = Math.max(0, basis - removed);
  setAmount(book, good, remainingBasis);
  pruneZero(book, good);
  return removed;
}

export function receiveInventory(
  world: WorldState, actor: Actor, good: Id, qty: number, bucket: Bucket = "inventory", cost?: number, nodeId?: Id,
): void {
  const stock = actor[bucket] ??= {};
  if (world.economy_month !== undefined && qty > 0) {
    const book = (actor.inventory_costs ??= {})[bucket] ??= {};
    const existingQty = amount(stock, good);
    const locQty = actor.location_inventory_qty ??= {};
    const locCosts = actor.location_inventory_costs ??= {};
    const current = locationTotals(actor, bucket, good);
    if (book[good] === undefined && existingQty > QUANTITY_EPSILON && current.qty <= QUANTITY_EPSILON) {
      book[good] = existingQty * assessedPrice(world, actor, good);
    }
    const addedCost = cost ?? qty * assessedPrice(world, actor, good);
    if (existingQty > QUANTITY_EPSILON && current.qty <= QUANTITY_EPSILON) {
      setAmount(locationBook(locQty, actor.node_id, bucket), good, existingQty);
      setAmount(locationBook(locCosts, actor.node_id, bucket), good, amount(book, good));
    }
    const targetNode = nodeId ?? actor.node_id;
    addAmount(locationBook(locQty, targetNode, bucket), good, qty);
    addAmount(locationBook(locCosts, targetNode, bucket), good, addedCost);
    addAmount(book, good, addedCost);
  }
  addAmount(stock, good, qty);
}
