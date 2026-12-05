import { canonicalizeJson, effectiveGrants, type Id } from "@worldsim/core";
import type { DeliveryDraft, DeliveryKind, DeliveryPayload, SeatMessage } from "./contracts.js";
import { CampaignStore, digest, type Row } from "./store.js";
import { actorFromSeat, politicalSeats } from "./government-seats.js";
import { agendaFor } from "./political-workspace.js";
import { RuntimeError } from "./visibility.js";

export interface Audience {
  branch: Id;
  seat: Id;
  participant: Id;
}

export function audience(binding: Row): Audience {
  const branch = String(binding.branch);
  const seat = String(binding.seat);
  return { branch, seat, participant: String(binding.participant ??
    digest([branch, seat, binding.operator_type, binding.operator_id])) };
}

interface DraftInput extends Audience {
  kind: DeliveryKind;
  base: string;
  round?: Id | undefined;
  payload: DeliveryPayload;
  series?: Id;
}

export interface DraftVersion {
  draft_id: Id;
  version: number;
  digest: string;
}

function draft(row: Row): DeliveryDraft {
  return {
    draft_id: String(row.draft_id), version: Number(row.version), kind: row.kind as DeliveryKind,
    branch: String(row.branch), seat_id: String(row.seat), participant_id: String(row.participant),
    base_node_hash: String(row.base_hash), round_id: row.round_id as string | null,
    digest: String(row.digest), state: row.state as DeliveryDraft["state"],
    payload: JSON.parse(String(row.payload_json)) as DeliveryPayload, created_at: String(row.created_at),
    approved_at: row.approved_at as string | null,
  };
}

function message(row: Row): SeatMessage {
  return { ...draft(row), message_id: String(row.message_id), sequence: Number(row.sequence),
    sent_at: String(row.sent_at), read_at: row.read_at as string | null };
}

const inboxQuery = `SELECT d.*,m.message_id,m.sequence,m.sent_at,m.read_at FROM deliveries m
  JOIN delivery_drafts d ON d.draft_id=m.draft_id AND d.version=m.version`;

// All mutations run in the enclosing runtime transaction.
export class Communications {
  constructor(private readonly store: CampaignStore, private readonly now: () => string) {}

  binding(branch: Id, seat: Id): Row | undefined {
    return this.store.row(`SELECT b.*,g.person AS political_person,g.appointment AS political_appointment,
      g.office AS political_office,g.participant FROM seat_operator_bindings b
      LEFT JOIN government_binding_subjects g ON g.token_hash=b.token_hash WHERE b.branch=? AND b.seat=?`, branch, seat);
  }

  scope(seat: Id, branch: Id): string {
    const government = politicalSeats(this.store.head(branch)).find(item => item.seat.seat_id === seat);
    const scope = this.store.settings(branch).scopes.find(item => item.seat_id === seat) ?? null;
    const head = this.store.head(branch);
    const actor = actorFromSeat(head, seat);
    if (head && actor) return digest([scope, effectiveGrants(head.snapshot, actor.id, head.sim_date).map(grant => grant.id).sort()]);
    return digest(government ? [scope, government.visible_nodes] : scope);
  }

  add(input: DraftInput): DeliveryDraft {
    const id = input.series ?? digest([input.kind, input.branch, input.seat, input.participant, input.base,
      input.round ?? null, input.payload.correction_of ?? null, input.payload.narrative?.version ?? null]);
    const last = this.store.row("SELECT * FROM delivery_drafts WHERE draft_id=? ORDER BY version DESC LIMIT 1", id);
    const version = Number(last?.version ?? 0) + 1;
    const scope = this.scope(input.seat, input.branch);
    const binding = this.binding(input.branch, input.seat);
    if (!binding) throw new RuntimeError("ERR_SCOPE");
    const bindingEpoch = Number(binding.session_epoch);
    if (last && (last.state === "draft" || last.state === "approved")) this.invalidate("draft_id=?", id);
    const hash = digest([id, version, input.branch, input.seat, input.participant, scope, bindingEpoch, input.kind,
      input.base, input.round ?? null, input.payload]);
    this.store.run(`INSERT INTO delivery_drafts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`, id, version, input.branch,
      input.seat, input.participant, scope, bindingEpoch, input.kind, input.base, input.round ?? null,
      canonicalizeJson(input.payload), hash, "draft", this.now());
    return draft(this.store.row("SELECT * FROM delivery_drafts WHERE draft_id=? AND version=?", id, version)!);
  }

  list(branch: Id): DeliveryDraft[] {
    return this.store.rows("SELECT * FROM delivery_drafts WHERE branch=? ORDER BY created_at,draft_id,version", branch).map(draft);
  }

  messages(branch: Id): SeatMessage[] {
    return this.store.rows(inboxQuery + " WHERE d.branch=? ORDER BY m.sequence", branch).map(message);
  }

  inbox(target: Audience, after = 0): SeatMessage[] {
    return this.store.rows(inboxQuery +
      " WHERE d.branch=? AND d.seat=? AND d.participant=? AND m.sequence>? ORDER BY m.sequence", target.branch,
    target.seat, target.participant, after).map(message);
  }

  known(target: Audience): { message: SeatMessage; scope: string }[] {
    return this.store.rows(inboxQuery +
      " WHERE d.branch=? AND d.seat=? AND d.participant=? ORDER BY m.sequence DESC", target.branch,
    target.seat, target.participant).map(row => ({ message: message(row), scope: String(row.scope_digest) }));
  }

  get(target: Audience, messageId: Id, markRead = false): SeatMessage {
    const filters = " WHERE d.branch=? AND d.seat=? AND d.participant=? AND m.message_id=?";
    const args = [target.branch, target.seat, target.participant, messageId] as const;
    const row = this.store.row(inboxQuery + filters, ...args);
    if (!row) throw new RuntimeError("ERR_SCOPE");
    if (!markRead || row.read_at !== null) return message(row);
    const time = this.now();
    this.store.run("UPDATE deliveries SET read_at=? WHERE message_id=? AND read_at IS NULL", time, messageId);
    return message({ ...row, read_at: time });
  }

  invalidate(condition: string, ...args: string[]): void {
    this.store.run(`UPDATE delivery_drafts SET state='stale' WHERE state IN ('draft','approved') AND (${condition})`, ...args);
  }

  private exact(ref: DraftVersion): Row {
    const row = this.store.row("SELECT * FROM delivery_drafts WHERE draft_id=? AND version=? AND digest=?",
      ref.draft_id, ref.version, ref.digest);
    if (!row) throw new RuntimeError("ERR_STALE_DRAFT");
    return row;
  }

  private check(row: Row): void {
    const { branch, seat, participant } = audience(row);
    const binding = this.binding(branch, seat);
    const correction = row.kind === "correction";
    if ((!correction && (!binding || audience(binding).participant !== participant ||
      binding.session_epoch !== row.binding_epoch)) || row.scope_digest !== this.scope(seat, branch)) {
      throw new RuntimeError("ERR_STALE_DRAFT");
    }
    if (row.kind === "political") {
      const agenda = draft(row).payload.political;
      const head = this.store.head(branch);
      if (!head || !agenda || !this.store.hasAncestor(head.node_hash, String(row.base_hash)) ||
        agendaFor(head, agenda.actor, agenda.id)?.fingerprint !== agenda.fingerprint) {
        throw new RuntimeError("ERR_STALE_DRAFT");
      }
    }
    if (row.kind === "briefing") {
      const invitation = this.store.row(`SELECT 1 AS present FROM delivery_drafts WHERE branch=? AND seat=? AND participant=?
        AND kind IN ('invitation','handover')`, branch, seat, participant);
      if (invitation && !this.known({ branch, seat, participant }).some(item => item.scope === row.scope_digest &&
        (item.message.kind === "invitation" || item.message.kind === "handover"))) throw new RuntimeError("ERR_UNDELIVERED", seat);
      const plan = this.store.row("SELECT * FROM round_preparations WHERE round_id=?", String(row.round_id));
      if (!plan || plan.state !== "locked" || plan.base_hash !== row.base_hash ||
        this.store.head(branch)?.node_hash !== row.base_hash) throw new RuntimeError("ERR_STALE_DRAFT");
    }
  }

  revise(ref: DraftVersion, note: string): DeliveryDraft {
    const row = this.exact(ref);
    if (row.state !== "draft" && row.state !== "approved") throw new RuntimeError("ERR_STALE_DRAFT");
    const previous = draft(row);
    const binding = this.binding(previous.branch, previous.seat_id);
    if (row.kind !== "correction" && (!binding || binding.session_epoch !== row.binding_epoch ||
      row.scope_digest !== this.scope(previous.seat_id, previous.branch))) throw new RuntimeError("ERR_STALE_DRAFT");
    return this.add({ ...audience(row), kind: previous.kind, base: previous.base_node_hash,
      round: previous.round_id ?? undefined, payload: { ...previous.payload, note }, series: previous.draft_id });
  }

  cancel(ref: DraftVersion): DeliveryDraft {
    const row = this.exact(ref);
    if (row.state === "cancelled") return draft(row);
    if (row.state !== "draft" && row.state !== "approved") throw new RuntimeError("ERR_STALE_DRAFT");
    this.store.run("UPDATE delivery_drafts SET state='cancelled' WHERE draft_id=? AND version=?", ref.draft_id, ref.version);
    return draft({ ...row, state: "cancelled" });
  }

  approve(ref: DraftVersion): DeliveryDraft {
    const row = this.exact(ref);
    if (row.state !== "draft" && row.state !== "approved") throw new RuntimeError("ERR_STALE_DRAFT");
    this.check(row);
    const approved = row.approved_at ?? this.now();
    this.store.run("UPDATE delivery_drafts SET state='approved',approved_at=? WHERE draft_id=? AND version=?",
      approved, ref.draft_id, ref.version);
    return draft({ ...row, state: "approved", approved_at: approved });
  }

  deliver(ref: DraftVersion): SeatMessage {
    const row = this.exact(ref);
    const existing = this.store.row(inboxQuery + " WHERE d.draft_id=? AND d.version=?", ref.draft_id, ref.version);
    if (existing) return message(existing);
    if (row.state !== "approved") throw new RuntimeError("ERR_STALE_DRAFT");
    this.check(row);
    const id = digest(["message", ref.draft_id, ref.version, ref.digest]);
    this.store.run("INSERT INTO deliveries(message_id,draft_id,version,sent_at) VALUES(?,?,?,?)",
      id, ref.draft_id, ref.version, this.now());
    this.store.run("UPDATE delivery_drafts SET state='delivered' WHERE draft_id=? AND version=?", ref.draft_id, ref.version);
    return message(this.store.row(inboxQuery + " WHERE m.message_id=?", id)!);
  }

  correct(message: SeatMessage): void {
    const { branch, seat_id: seat, participant_id: participant, base_node_hash: base, message_id: original } = message;
    if (this.store.row(`SELECT 1 AS present FROM delivery_drafts WHERE branch=? AND seat=? AND participant=?
      AND kind='correction' AND json_extract(payload_json,'$.correction_of')=?`, branch, seat, participant, original)) return;
    this.add({ branch, seat, participant, kind: "correction", base, payload: { correction_of: original } });
  }
}
