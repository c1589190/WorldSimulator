import { canonicalizeJson, type TurnPreview } from "@worldsim/core";
import { politicalSeats } from "../government-seats.js";
import type { TimelineNode } from "../contracts.js";
import type { CampaignStore } from "../store.js";
import { time, type Event } from "./schema.js";

type Payments = NonNullable<TurnPreview["scheduled_payments"]>;
export type Dispatch = { received: string; event: unknown };
export interface EventReceipt {
  events: Dispatch[];
  payments: Payments;
}

export function report(event: Event) {
  const { id, at, title, description, changes, locations, participants } = event;
  return { id, at, title, description, changes, locations, participants };
}

// 回执和节点在同一事务中发布。只给政府代表投递获准正文，第三方产权与原单引用仅存主持凭据。
export function dispatch(base: TimelineNode, node: TimelineNode, events: Event[], payments: Payments) {
  const current = node.snapshot.chronology;
  const result = new Map<string, EventReceipt>();
  if (!current) return result;
  const prior = base.snapshot.chronology;
  const before = prior?.at ?? time(base.sim_date);
  const priorIds = new Set(prior?.ids);
  const arrivals = (current.notices ?? []).filter(
    (d) => d.at <= current.at && (d.at > before || !priorIds.has(d.event)),
  );
  for (const seat of politicalSeats(node)) {
    if (seat.representation) continue;
    const cc = seat.country;
    const received: Dispatch[] = arrivals
      .filter((d) => d.country === cc)
      .map((d) => ({ received: d.at, event: JSON.parse(d.body) }));
    for (const e of events) if (!e.delivery) received.push({ received: time(e.at), event: report(e) });
    const order = new Map(current.ids.map((id, i) => [id, i]));
    received.sort(
      (a, b) =>
        a.received.localeCompare(b.received) ||
        (order.get((a.event as Event).id) ?? 0) - (order.get((b.event as Event).id) ?? 0),
    );
    const owned = payments.filter((p) => p.from === cc || p.to === cc);
    if (received.length || owned.length) result.set(seat.seat.seat_id, { events: received, payments: owned });
  }
  return result;
}

export function publishDispatches(store: CampaignStore, node: TimelineNode, issued: Map<string, EventReceipt>) {
  for (const [seat, item] of issued) {
    store.run(
      "INSERT INTO factual_receipts VALUES(?,?,?)",
      node.node_hash,
      "seat/" + seat,
      canonicalizeJson({
        node_hash: node.node_hash,
        turn: node.snapshot.tick,
        facts: [],
        ...item,
      }),
    );
  }
}

export function readDispatches(store: CampaignStore, node: TimelineNode, seat: string, country: string) {
  const history = node.snapshot.chronology;
  if (!history) return [];
  const rows = store.rows(
    `WITH RECURSIVE chain(hash,depth) AS (
 SELECT ?,0 UNION ALL SELECT n.parent_hash,c.depth+1 FROM timeline_nodes n JOIN chain c ON c.hash=n.node_hash WHERE n.parent_hash IS NOT NULL)
 SELECT receipt_json FROM chain JOIN factual_receipts ON node_hash=hash WHERE audience=? AND json_type(receipt_json,'$.events')='array' ORDER BY depth DESC`,
    node.node_hash,
    "seat/" + seat,
  );
  const items: Dispatch[] = rows.flatMap((row) => {
    const receipt = JSON.parse(String(row.receipt_json)) as EventReceipt;
    return [
      ...receipt.events,
      ...receipt.payments.map((payment) => ({ received: payment.at, event: { id: payment.id, payment } })),
    ];
  });
  // 独立节点没有祖先回执，已送达的定向通知仍由交接状态携带。
  const seen = new Set(items.map((d) => (d.event as Event).id));
  for (const d of history.notices ?? [])
    if (d.country === country && d.at <= history.at && !seen.has(d.event))
      items.push({ received: d.at, event: JSON.parse(d.body) });
  return items.sort((a, b) => a.received.localeCompare(b.received));
}
