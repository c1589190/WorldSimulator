import type { FormalOffer, RoundAnchor, VisibilityScope } from "./contracts.js";
import { digest, type Row } from "./store.js";

export function seatAudience(seat: unknown): string { return "seat/" + String(seat); }


export function intersectVisibility(issued: VisibilityScope, current: VisibilityScope): VisibilityScope {
  return { ...issued,
    owned_actor_ids: issued.owned_actor_ids.filter(id => current.owned_actor_ids.includes(id)),
    allowed_query_views: issued.allowed_query_views.filter(view => current.allowed_query_views.includes(view)),
    visible_province_ids: (issued.visible_province_ids ?? []).filter(id => current.visible_province_ids?.includes(id)),
    intel_channels: issued.intel_channels.filter(channel => current.intel_channels.some(value => digest(channel) === digest(value))),
    transport_dispatch: (issued.transport_dispatch ?? []).flatMap(grant => (current.transport_dispatch ?? []).flatMap(row => {
      if (row.resource !== grant.resource || row.resource_id !== grant.resource_id) return [];
      const from_month = Math.max(row.from_month, grant.from_month);
      const through_month = Math.min(row.through_month, grant.through_month);
      return from_month <= through_month ? [{ ...grant, from_month, through_month }] : [];
    })),
  };
}


export function formalOffer(row: Row): FormalOffer {
  return { offer_id: String(row.offer_id), sender: String(row.sender), recipient: String(row.recipient),
    proposal: String(row.proposal), response: row.response as FormalOffer["response"] };
}


export function anchor(row: Row): RoundAnchor {
  return { branch: String(row.branch), base_node_hash: String(row.base_hash), turn: Number(row.turn),
    ...(row.round_id === undefined ? {} : { round_id: String(row.round_id) }) };
}