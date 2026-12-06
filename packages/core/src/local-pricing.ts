import type { Id } from "./domain.js";
import type { BuyIntent } from "./market.js";
import { compareIds } from "./snapshot.js";
import { QUANTITY_EPSILON } from "./state.js";

export interface LocalMarketPolicy {
  readonly mode: "competitive" | "strategic";
  readonly minimum_seller_share?: number;
}

export interface LocalOffer {
  readonly seller_id: Id;
  readonly qty: number;
  readonly ask: number;
  readonly holding_cost: number;
  readonly forced?: boolean;
  readonly competitive_only?: boolean;
}

interface MarketQuote {
  readonly price: number;
  readonly tiered: boolean;
  readonly tradable: boolean;
}

export function atPrice(intent: BuyIntent, price: number, strict = false): number {
  if (price > intent.max_price || (strict && price === intent.max_price)) return 0;
  return Math.min(intent.desired_qty, intent.budget / price);
}

function saleable(offers: readonly LocalOffer[], price: number): number {
  return offers.reduce((total, offer) => total + (offer.ask <= price ? offer.qty : 0), 0);
}

function demandAt(buyers: readonly BuyIntent[], price: number): number {
  return buyers.reduce((total, buyer) => total + atPrice(buyer, price), 0);
}

// Between buyer limit prices and budget breakpoints, demand has the form a + b / p.
function demandSegment(buyers: readonly BuyIntent[], price: number) {
  let fixed = 0;
  let budgets = 0;
  for (const buyer of buyers) {
    if (price > buyer.max_price) continue;
    if (buyer.desired_qty <= buyer.budget / price) fixed += buyer.desired_qty;
    else budgets += buyer.budget;
  }
  return { fixed, budgets };
}

function pricePoints(
  buyers: readonly BuyIntent[], offers: readonly LocalOffer[], minimum: number, ceiling: number,
): number[] {
  const points = [minimum, ceiling, ...offers.map(offer => offer.ask)];
  for (const buyer of buyers) {
    points.push(buyer.max_price, buyer.budget / buyer.desired_qty);
  }
  return [...new Set(points.filter(price => price >= minimum && price <= ceiling))].sort((a, b) => a - b);
}

function addInterior(points: Set<number>, price: number, lo: number, hi: number): void {
  if (price > lo && price < hi) points.add(price);
}

function competitiveQuote(
  buyers: readonly BuyIntent[], offers: readonly LocalOffer[], previous: number, cap: number | undefined, tick: number,
): MarketQuote {
  const ceiling = Math.min(cap ?? Infinity, buyers.reduce((max, buyer) => Math.max(max, buyer.max_price), 0));
  if (!ceiling || !offers.length) return { price: previous, tiered: false, tradable: false };
  if (cap === ceiling && saleable(offers, cap) > 0 && demandAt(buyers, cap) > saleable(offers, cap)) {
    return { price: cap, tiered: true, tradable: true };
  }
  const edges = pricePoints(buyers, offers, Math.min(tick, ceiling), ceiling);
  const points = new Set(edges);
  for (let index = 1; index < edges.length; index++) {
    const lo = edges[index - 1]!;
    const hi = edges[index]!;
    const sample = lo + (hi - lo) / 2;
    const { fixed, budgets } = demandSegment(buyers, sample);
    addInterior(points, budgets / (saleable(offers, sample) - fixed), lo, hi);
  }

  let best = { price: previous, volume: 0, shortage: Infinity };
  for (const price of points) {
    const supply = saleable(offers, price);
    const demand = demandAt(buyers, price);
    const volume = Math.min(supply, demand);
    if (volume <= 0) continue;
    const shortage = Math.max(0, demand - supply);
    if (volume > best.volume + QUANTITY_EPSILON ||
      (Math.abs(volume - best.volume) <= QUANTITY_EPSILON &&
        (shortage < best.shortage - QUANTITY_EPSILON ||
          (Math.abs(shortage - best.shortage) <= QUANTITY_EPSILON && price < best.price)))) {
      best = { price, volume, shortage };
    }
  }
  return { price: best.price, tiered: false, tradable: best.volume > 0 };
}

export function allocateLocalSales(offers: readonly LocalOffer[], volume: number): Map<Id, number> {
  const byAsk = new Map<number, LocalOffer[]>();
  for (const offer of offers) {
    const group = byAsk.get(offer.ask);
    if (group) group.push(offer);
    else byAsk.set(offer.ask, [offer]);
  }
  const sales = new Map<Id, number>();
  let remaining = volume;
  for (const ask of [...byAsk.keys()].sort((a, b) => a - b)) {
    const offersAtPrice = byAsk.get(ask)!;
    const offered = offersAtPrice.reduce((total, offer) => total + offer.qty, 0);
    const sold = Math.min(remaining, offered);
    for (const offer of offersAtPrice) sales.set(offer.seller_id, offer.qty * (sold / offered));
    remaining -= sold;
    if (remaining <= 0) break;
  }
  return sales;
}

export function quoteLocalMarket(
  input: readonly BuyIntent[], offers: readonly LocalOffer[], previous: number, cap: number | undefined, tick: number,
  policy: LocalMarketPolicy,
): { quote: MarketQuote; listed: readonly LocalOffer[] } {
  const buyers = input.filter(buyer => buyer.budget > 0 && buyer.desired_qty > 0 && buyer.max_price > 0);
  const quote = (listed: readonly LocalOffer[]) => competitiveQuote(buyers, listed, previous, cap, tick);
  if (policy.mode === "competitive" || !buyers.length) return { quote: quote(offers), listed: offers };

  const supply = offers.reduce((total, offer) => total + offer.qty, 0);
  const strategic = offers.filter(offer => !offer.forced && !offer.competitive_only && offer.qty / supply >= (policy.minimum_seller_share ?? 0.10))
    .sort((a, b) => b.qty - a.qty || compareIds(a.seller_id, b.seller_id)).slice(0, 8);
  if (!strategic.length) return { quote: quote(offers), listed: offers };

  let listed = offers;
  for (let pass = 0; pass < 3; pass++) {
    for (const seller of strategic) {
      const rivals = listed.filter(offer => offer.seller_id !== seller.seller_id);
      const response = bestResponse(buyers, seller, rivals, previous, cap, tick);
      listed = response;
    }
  }
  return { quote: quote(listed), listed };
}

function bestResponse(
  buyers: readonly BuyIntent[], seller: LocalOffer, rivals: readonly LocalOffer[],
  previous: number, cap: number | undefined, tick: number,
): readonly LocalOffer[] {
  const quote = (listed: readonly LocalOffer[]) => competitiveQuote(buyers, listed, previous, cap, tick);
  const offers = [...rivals, seller];
  const ceiling = Math.min(cap ?? Infinity, buyers.reduce((max, buyer) => Math.max(max, buyer.max_price), 0));
  const edges = pricePoints(buyers, offers, Math.max(seller.ask, Math.min(tick, ceiling)), ceiling);
  const prices = new Set(edges);
  const opportunityCost = seller.ask - seller.holding_cost;
  for (let index = 1; index < edges.length; index++) {
    const lo = edges[index - 1]!;
    const hi = edges[index]!;
    const sample = lo + (hi - lo) / 2;
    const { fixed, budgets } = demandSegment(buyers, sample);
    const residualFixed = fixed - saleable(rivals, sample);
    // Include both capacity boundaries and the stationary point of
    // (p - opportunityCost) * (residualFixed + budgets / p).
    addInterior(prices, budgets / (seller.qty - residualFixed), lo, hi);
    addInterior(prices, budgets / -residualFixed, lo, hi);
    addInterior(prices, Math.sqrt(-budgets * opportunityCost / residualFixed), lo, hi);
    addInterior(prices, hi - tick, lo, hi);
  }

  let best = { quote: quote(rivals), listed: rivals, payoff: 0, ownSales: 0 };
  function consider(offer: LocalOffer): void {
    if (offer.qty <= 0) return;
    const listed = [...rivals, offer];
    const result = quote(listed);
    const eligible = listed.filter(item => result.tradable && item.ask <= result.price);
    const volume = Math.min(saleable(eligible, result.price), demandAt(buyers, result.price));
    const ownSales = allocateLocalSales(eligible, volume).get(offer.seller_id) ?? 0;
    const payoff = ownSales * (result.price - opportunityCost);
    if (payoff > best.payoff + QUANTITY_EPSILON ||
      (Math.abs(payoff - best.payoff) <= QUANTITY_EPSILON &&
        (ownSales > best.ownSales + QUANTITY_EPSILON ||
          (ownSales > 0 && Math.abs(ownSales - best.ownSales) <= QUANTITY_EPSILON && result.price < best.quote.price)))) {
      best = { quote: result, listed, payoff, ownSales };
    }
  }

  consider(seller);
  for (const price of prices) {
    if (price < seller.ask) continue;
    const qty = Math.min(seller.qty, demandAt(buyers, price) - saleable(rivals, price));
    consider({ ...seller, qty, ask: price });
  }
  return best.listed;
}
