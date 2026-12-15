import { canonicalizeJson } from "@worldsim/core";
import { digest, type CampaignStore, type Row } from "../store.js";
import type { TimelineNode } from "../contracts.js";
import { RuntimeError } from "../visibility.js";
import { politicalSeats } from "../government-seats.js";
import { treatyAuthority } from "../diplomacy.js";
import { eventSchema, type Plan } from "./schema.js";
export class Documents {
  constructor(
    private readonly store: CampaignStore,
    private readonly head: (branch: string) => TimelineNode,
  ) {}
  signHistory(b: Row, raw: Plan["events"][number]) {
    const event = eventSchema.parse(raw);
    const branch = String(b.branch),
      head = this.head(branch);
    const seatId = String(b.seat);
    const country = politicalSeats(head).find((s) => s.seat.seat_id === seatId)?.country;
    const signature = country && treatyAuthority(head, this.store.settings(head), seatId, country);
    if (!signature || !signature.office || !event.agreement || !event.participants.includes(signature.country))
      throw new RuntimeError("ERR_SCOPE");
    if (
      event.participants.length < 2 ||
      new Set(event.participants).size !== event.participants.length ||
      head.snapshot.chronology?.ids.includes(event.id) ||
      event.participants.some((cc) => !Object.hasOwn(head.snapshot.state_economy ?? {}, cc))
    )
      throw new RuntimeError("ERR_SCOPE");
    const doc = digest(event);
    this.store.run("INSERT OR IGNORE INTO event_documents VALUES(?,?,?)", branch, doc, canonicalizeJson(event));
    this.store.run(
      "INSERT OR REPLACE INTO event_signatures VALUES(?,?,?,?)",
      branch,
      doc,
      signature.country,
      canonicalizeJson(signature),
    );
    return { doc, signature };
  }

  #documents(branch: string, country?: string) {
    const head = this.head(branch);
    return this.store.rows("SELECT * FROM event_documents WHERE branch=? ORDER BY doc", branch).flatMap((row) => {
      const event = eventSchema.parse(JSON.parse(String(row.body)));
      if ((country && !event.participants.includes(country)) || head.snapshot.chronology?.ids.includes(event.id))
        return [];
      const signed = this.store
        .rows(
          "SELECT country,signature FROM event_signatures WHERE branch=? AND doc=? ORDER BY country",
          branch,
          String(row.doc),
        )
        .flatMap((r) => {
          const previous = JSON.parse(String(r.signature));
          const active = treatyAuthority(head, this.store.settings(head), previous.seat, String(r.country));
          return active && digest(active) === digest(previous) ? [String(r.country)] : [];
        });
      return [
        { doc: String(row.doc), event, signed, missing: event.participants.filter((c) => !signed.includes(c)) },
      ];
    });
  }

  documents(branch: string) {
    return this.#documents(branch);
  }

  seatDocuments(b: Row) {
    const branch = String(b.branch),
      head = this.head(branch);
    const seat = politicalSeats(head).find((s) => s.seat.seat_id === b.seat);
    if (!seat || !treatyAuthority(head, this.store.settings(head), seat.seat.seat_id, seat.country))
      throw new RuntimeError("ERR_SCOPE");
    return this.#documents(branch, seat.country);
  }
  signatures(plan: Plan, base: TimelineNode) {
    return plan.events
      .filter((e) => e.agreement)
      .map((e) =>
        e.participants.map((cc) => {
          const row = this.store.row(
            "SELECT signature FROM event_signatures WHERE branch=? AND doc=? AND country=?",
            plan.branch,
            digest(e),
            cc,
          );
          if (!row) throw new RuntimeError("ERR_WORKFLOW", "缺本版签署 " + cc);
          const signed = JSON.parse(String(row.signature));
          const at = { ...base, sim_date: e.at.slice(0, 10) };
          const current = treatyAuthority(at, this.store.settings(at), signed.seat, cc);
          if (!current || digest(current) !== digest(signed)) throw new RuntimeError("ERR_SCOPE", "签署职权失效");
          return current;
        }),
      );
  }
}
