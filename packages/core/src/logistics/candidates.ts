import { type FreightOffer, type FreightBid, type Route } from "./contracts.js";
import { type Actor, type Id } from "../domain.js";
import { type Payment } from "../settlement.js";
import { compareIds } from "../snapshot.js";
import { compareIntents } from "../market.js";
import { compareRoute } from "./routes.js";

type AvailableOffer = { readonly request: FreightOffer; readonly seller: Actor; remaining: number };

type AvailableBid = { readonly request: FreightBid; readonly buyer: Actor; remaining: number; budget: number };

interface Candidate {
  readonly offer: AvailableOffer;
  readonly bid: AvailableBid;
  readonly route: Route;
  readonly quantity: number;
  readonly originPrice: number;
  readonly rank: number;
  readonly score: number;
  readonly score_currency?: Id;
  readonly corridor: string;
  readonly payment?: readonly Payment[];
  readonly origin_node_id?: Id;
  readonly destination_node_id?: Id;
}

function compareCandidates(a: Candidate, b: Candidate): number {
  const aRestock = a.bid.request.restock_within_ticks !== undefined;
  const bRestock = b.bid.request.restock_within_ticks !== undefined;
  return a.rank - b.rank || compareIds(a.score_currency ?? "", b.score_currency ?? "") || b.score - a.score ||
    compareIntents(a.bid.request, b.bid.request) || Number(aRestock) - Number(bRestock) ||
    (aRestock ? Number(a.route.ended_with_delay) - Number(b.route.ended_with_delay) || a.route.links.length - b.route.links.length : 0) ||
    compareIds(a.offer.seller.id, b.offer.seller.id) ||
    compareIds(a.offer.request.good_id, b.offer.request.good_id) || compareRoute(a.route, b.route);
}

export { type Candidate, type AvailableOffer, type AvailableBid, compareCandidates };
