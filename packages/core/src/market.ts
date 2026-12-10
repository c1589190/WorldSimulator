import { effectiveMandates, effectivePriceCap } from "./authority.js";
import type { Actor, Commodity, Id } from "./domain.js";
import { openingPrice, priceFloor } from "./monetary.js";
import { spendableMoney, transferMoney } from "./finance.js";
import type { Journal } from "./ledger.js";
import { allocateLocalSales, atPrice, quoteLocalMarket, type LocalMarketPolicy } from "./local-pricing.js";
import { compareIds, type WorldState } from "./snapshot.js";
import {
  addAmount, amount, finiteQuantity, lookup, orderedValues, QUANTITY_EPSILON, requireEntry, setAmount,
} from "./state.js";

export interface BuyIntent {
  readonly buyer_id: Id;
  readonly purpose: Id;
  readonly priority_tier: number;
  readonly intent_seq: number;
  readonly desired_qty: number;
  readonly budget: number;
  readonly max_price: number;
}

export interface SellOffer {
  readonly seller_id: Id;
  readonly qty: number;
  readonly forced?: boolean;
  readonly stock_bucket?: "trading_inventory";
}

export interface Fill extends BuyIntent {
  readonly affordable_qty: number;
  readonly bought_qty: number;
  readonly paid_money: number;
}

export interface MarketClearing {
  readonly economy_month?: number;
  readonly zone_id: Id;
  readonly good_id: Id;
  readonly price: number;
  readonly supply: number;
  readonly volume: number;
  readonly payments: number;
  readonly buys: readonly Fill[];
  readonly sales: readonly SellOffer[];
  readonly listings?: readonly { seller_id: Id; available: number; offered: number; ask: number | null }[];
}

export function compareIntents(a: BuyIntent, b: BuyIntent): number {
  return a.priority_tier - b.priority_tier || compareIds(a.buyer_id, b.buyer_id) ||
    compareIds(a.purpose, b.purpose) || a.intent_seq - b.intent_seq;
}

export { atPrice };

function totalDemand(buyers: readonly BuyIntent[], price: number, strict = false): number {
  return buyers.reduce((total, buyer) => total + atPrice(buyer, price, strict), 0);
}

interface PriceQuote {
  readonly price: number;
  readonly tiered: boolean;
}

function quote(
  buyers: readonly BuyIntent[], supply: number, base: number, previous: number,
  cap: number | undefined, signalStockout: boolean, floor: number,
): PriceQuote {
  const active = buyers.filter(buyer => buyer.desired_qty > 0 && buyer.budget > 0 && buyer.max_price > 0);
  const ceiling = cap ?? Infinity;
  const past = Math.min(previous, ceiling);
  if (!active.length) return { price: past, tiered: false };
  const willingness = active.reduce((max, buyer) => Math.max(max, buyer.max_price), 0);
  if (supply <= 0) {
    const higher = Math.min(willingness, 12 * base, ceiling, previous * 1.28);
    const price = signalStockout && totalDemand(active, past) > 0 ? Math.max(past, higher) : past;
    return { price, tiered: false };
  }
  if (cap !== undefined && totalDemand(active, cap) > supply) return { price: cap, tiered: true };
  if (totalDemand(active, past) === supply) return { price: past, tiered: false };

  const lower = Math.min(Math.max(0.4 * base, floor), ceiling);
  const upper = Math.max(lower, Math.min(12 * base, willingness, Math.max(previous * 2.5, 4 * base), ceiling));
  const lowerDemand = totalDemand(active, lower);
  if (lowerDemand <= supply) {
    const softened = previous > base && totalDemand(active, base) <= supply
      ? Math.max(0.55 * base, Math.min(1.05 * base, 0.72 * previous))
      : Math.max(0.50 * base, previous * 0.90);
    let price = Math.min(softened, ceiling);
    if (totalDemand(active, price) === 0 && lowerDemand > 0) price = Math.min(price, Math.max(lower, willingness));
    return { price, tiered: false };
  }

  const breakpoints = [...new Set(active.map(buyer => buyer.max_price).filter(price => price >= lower && price <= upper))];
  breakpoints.sort((a, b) => a - b);
  // 搜索第一个右侧已不短缺的断点，再在相邻两个断点之间解连续需求。
  let first = 0;
  let last = breakpoints.length;
  while (first < last) {
    const mid = Math.floor((first + last) / 2);
    if (totalDemand(active, breakpoints[mid]!, true) <= supply) last = mid;
    else first = mid + 1;
  }
  let lo = first > 0 ? breakpoints[first - 1]! : lower;
  let hi = breakpoints[first] ?? upper;
  if (totalDemand(active, hi) >= supply) {
    return { price: hi, tiered: first < breakpoints.length };
  }
  for (let step = 0; step < 56; step++) {
    const mid = lo + (hi - lo) / 2;
    if (mid === lo || mid === hi) break;
    if (totalDemand(active, mid) > supply) lo = mid;
    else hi = mid;
  }
  return { price: hi, tiered: false };
}

export function initializeMarketQuotas(world: WorldState): void {
  for (const actor of orderedValues(world.actors)) {
    if (actor.actor_type === "external_market") actor.remaining_season_quota = { ...actor.sell_offers };
  }
}

export function offerLimit(actor: Actor, good: Id, bucket: "inventory" | "trading_inventory" = "inventory"): number {
  const stock = amount(actor[bucket] ?? {}, good);
  if (actor.actor_type === "external_market" && lookup(actor.sell_offers, good) !== undefined) {
    return Math.max(0, Math.min(stock, amount(actor.remaining_season_quota, good)));
  }
  return Math.max(0, stock);
}

export function debitSale(seller: Actor, good: Id, qty: number, bucket: "inventory" | "trading_inventory" = "inventory"): void {
  if (qty <= 0) return;
  if (qty > offerLimit(seller, good, bucket) + QUANTITY_EPSILON) throw new Error(`销售超过库存或配额 ${seller.id}/${good}`);
  const stock = seller[bucket] ??= {};
  setAmount(stock, good, Math.max(0, amount(stock, good) - qty));
  if (seller.actor_type === "external_market" && lookup(seller.sell_offers, good) !== undefined) {
    setAmount(seller.remaining_season_quota, good, Math.max(0, amount(seller.remaining_season_quota, good) - qty));
  }
}

export function canBuy(world: WorldState, actor: Actor, good: Commodity): boolean {
  if (good.kind !== "flow" || good.trade_access === "non_market") return false;
  if (good.trade_access === "public") return true;
  if (actor.actor_type === "pop" || actor.actor_type === "credit_pool") return false;
  return effectiveMandates(world, "arms_buy", good.id).some(grant => grant.agent_id === actor.id) ||
    effectiveMandates(world, "arms_buy", actor.market_zone_id).some(grant => grant.agent_id === actor.id) ||
    effectiveMandates(world, "arms_buy", actor.country_id).some(grant => grant.agent_id === actor.id);
}

export function clearPool(
  world: WorldState, zoneId: Id, goodId: Id, offers: readonly SellOffer[], intents: readonly BuyIntent[],
  journal?: Journal, signalStockout = true, policy?: LocalMarketPolicy, costs?: ReadonlyMap<Id, number>,
): MarketClearing {
  const zone = requireEntry(world.market_zones, zoneId, "市场区");
  const good = requireEntry(world.commodities, goodId, "商品");
  if (good.kind !== "flow" || good.trade_access === "non_market") throw new Error(`商品不能进入市场池 ${goodId}`);

  const budgetByActor = new Map<Id, number>();
  const buyers: BuyIntent[] = [];
  let prior: BuyIntent | undefined;
  for (const intent of [...intents].sort(compareIntents)) {
    if (prior && compareIntents(prior, intent) === 0) throw new Error(`重复购买意向 ${intent.buyer_id}/${intent.purpose}`);
    prior = intent;
    for (const qty of [intent.desired_qty, intent.budget, intent.max_price]) finiteQuantity(qty, "购买意向");
    if (!Number.isSafeInteger(intent.intent_seq) || intent.intent_seq < 0 ||
      !Number.isSafeInteger(intent.priority_tier) || intent.priority_tier < 0) throw new Error("购买意向顺位无效");
    const buyer = requireEntry(world.actors, intent.buyer_id, "买方");
    if (buyer.market_zone_id !== zoneId) throw new Error(`买方不在出清市场区 ${buyer.id}`);
    const remaining = budgetByActor.get(buyer.id) ?? spendableMoney(buyer, world);
    const budget = (!world.monetary || buyer.currency === zone.currency) && canBuy(world, buyer, good) ? Math.max(0, Math.min(remaining, intent.budget)) : 0;
    budgetByActor.set(buyer.id, remaining - budget);
    buyers.push({ ...intent, budget });
  }

  const offered = new Map<Id, number>();
  const forced = new Set<Id>();
  for (const offer of offers) {
    finiteQuantity(offer.qty, "出售意向");
    offered.set(offer.seller_id, (offered.get(offer.seller_id) ?? 0) + offer.qty);
    if (offer.forced) forced.add(offer.seller_id);
  }
  const available = [...offered.entries()].sort(([a], [b]) => compareIds(a, b)).map(([id, qty]) => {
    const seller = requireEntry(world.actors, id, "卖方");
    if (seller.market_zone_id !== zoneId) throw new Error(`卖方不在出清市场区 ${id}`);
    return { seller, qty: world.monetary && seller.currency !== zone.currency ? 0 : Math.min(qty, offerLimit(seller, goodId)) };
  }).filter(offer => offer.qty > 0);
  const floor = priceFloor(world, zoneId);
  const base = Math.max(floor, openingPrice(world, zoneId, good));
  const cap = effectivePriceCap(world, zoneId, goodId);
  const listed = policy && quoteLocalMarket(buyers, available.map(({ seller, qty }) => ({
    seller_id: seller.id, qty,
    ask: forced.has(seller.id) ? 0 : Math.max(costs?.get(seller.id) ?? 0,
      seller.actor_type === "organization" ? amount(seller.market_min_prices ?? {}, goodId) : 0),
    ...(forced.has(seller.id) && { forced: true }),
    holding_cost: seller.actor_type === "organization" ?
      amount(seller.stock_spoilage_rates ?? {}, goodId) * (lookup(zone.prices, goodId) ?? base) : 0,
  })), lookup(zone.prices, goodId) ?? base, cap,
  10 ** -(world.monetary?.currencies[zone.currency]?.decimals ?? 6), policy);
  const eligible = listed?.listed.filter(offer => listed.quote.tradable && offer.ask <= listed.quote.price);
  const supply = eligible?.reduce((sum, offer) => sum + offer.qty, 0) ?? available.reduce((sum, seller) => sum + seller.qty, 0);
  const { price, tiered } = listed?.quote ??
    quote(buyers, supply, base, Math.max(floor, lookup(zone.prices, goodId) ?? base), cap, signalStockout, floor);
  const demand = buyers.map(buyer => atPrice(buyer, price));
  const tierDemand = new Map<number, number>();
  for (const [index, buyer] of buyers.entries()) {
    const tier = tiered ? buyer.priority_tier : 0;
    tierDemand.set(tier, (tierDemand.get(tier) ?? 0) + demand[index]!);
  }
  const ratios = new Map<number, number>();
  let remaining = supply;
  for (const [tier, qty] of tierDemand) {
    ratios.set(tier, qty > 0 ? Math.min(1, remaining / qty) : 0);
    remaining = Math.max(0, remaining - qty);
  }
  const buys: Fill[] = buyers.map((buyer, index) => {
    const affordable = demand[index]!;
    const qty = affordable * (ratios.get(tiered ? buyer.priority_tier : 0) ?? 0);
    return { ...buyer, affordable_qty: affordable, bought_qty: qty, paid_money: qty * price };
  });

  const volume = buys.reduce((sum, buy) => sum + buy.bought_qty, 0);
  const accepted = eligible && allocateLocalSales(eligible, volume);
  const sales = available.map(({ seller, qty }) => ({
    seller_id: seller.id, qty: accepted ? accepted.get(seller.id) ?? 0 : volume / supply * qty,
  }))
    .filter(sale => sale.qty > 0);
  const cashTolerance = Math.max(QUANTITY_EPSILON,
    Number.EPSILON * volume * price * (buyers.length + sales.length + 2));
  let sellIndex = 0;
  let sellerRemaining = (sales[0]?.qty ?? 0) * price;
  for (const buy of buys) {
    const buyer = requireEntry(world.actors, buy.buyer_id, "买方");
    let due = buy.paid_money;
    while (due > 0 && sellIndex < sales.length) {
      const seller = requireEntry(world.actors, sales[sellIndex]!.seller_id, "卖方");
      const chunk = Math.min(due, sellerRemaining);
      if (buyer.id !== seller.id) {
        const paid = transferMoney(world, buyer, seller, chunk, "market_trade", journal, goodId);
        if (chunk - paid > cashTolerance) throw new Error(`市场清算余额不足 ${buyer.id}/${goodId}`);
        seller.tick_operating_income += paid;
      }
      due -= chunk;
      sellerRemaining -= chunk;
      if (sellerRemaining <= 0) sellerRemaining = (sales[++sellIndex]?.qty ?? 0) * price;
    }
    if (due > cashTolerance) throw new Error(`市场货款未完全分配 ${buyer.id}/${goodId}，差额 ${due}`);
  }
  for (const sale of sales) debitSale(requireEntry(world.actors, sale.seller_id, "卖方"), goodId, sale.qty);
  for (const buy of buys) {
    if (buy.bought_qty > 0) addAmount(requireEntry(world.actors, buy.buyer_id, "买方").inventory, goodId, buy.bought_qty);
  }
  setAmount(zone.prices, goodId, price);
  const bySeller = listed && new Map(listed.listed.map(offer => [offer.seller_id, offer]));
  return {
    zone_id: zoneId, good_id: goodId, price, supply, volume, payments: volume * price, buys, sales,
    ...(bySeller && { listings: available.map(({ seller, qty }) => {
      const listing = bySeller.get(seller.id);
      return { seller_id: seller.id, available: qty, offered: listing?.qty ?? 0, ask: listing?.ask ?? null };
    }) }),
  };
}
