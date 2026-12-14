import { applyGovernmentChange, canonicalizeJson, politicalMatterIdentity, PoliticalError,
  type PoliticalInput, type PoliticalRecord } from "@worldsim/core";
import type { DecisionModelSource, PoliticalAgenda, SeatMessage, TimelineNode } from "./contracts.js";
import { actorFromSeat, actorSeatId, politicalSeats, representedGrants } from "./government-seats.js";
import { CampaignStore, digest } from "./store.js";
import { officeStatus } from "./office-work.js";
import { RuntimeError } from "./visibility.js";

export function agendaFor(head: TimelineNode, actor: string, id: string): PoliticalAgenda | undefined {
  const state = head.snapshot.politics;
  const matter = state && Object.hasOwn(state.matters, id) ? state.matters[id] : undefined;
  if (!matter || head.sim_date > matter.deadline) return undefined;
  const { grants: available, current } = politicalMatterIdentity(head.snapshot, actor, head.sim_date, matter);
  const grants = representedGrants(head, actor, available);
  const official = politicalSeats(head).find(item => item.seat.seat_id === actorSeatId(actor));
  if (!grants.length) return undefined;
  const localIds = new Set(grants.flatMap(grant => grant.target.kind === "municipality" ? [grant.jurisdiction] : []));
  const offers = matter.offers.filter(offer => !localIds.size || localIds.has(offer.jurisdiction));
  const seats = current?.seats.filter(seat => grants.some(grant => grant.permissions.includes("vote") &&
    (grant.target.kind === "caucus" ? seat.caucus === grant.target.id : grant.target.kind === "seat" && seat.seat === grant.target.id))) ?? [];
  const matterCountry = state?.jurisdictions[matter.jurisdiction]?.country;
  // 获权议事者可核实程序进度。签收人私函、台账数额和退件理由须另有读权。
  const confirmations = matterCountry && matter.implementation?.tasks.some(t=>t.stage!=="together" && t.filing)
    ? officeStatus(head,matterCountry,matter.id).map(({task,stage,done,changed,officers})=>({
      task,stage,done,changed,
      pending_offices:done ? [] : officers.filter(o=>changed || !o.current || o.current!==o.response?.appointment ||
        o.response.choice!=="file" || o.response.returned).map(o=>o.office),
    })) : [];
  const docket = { id, actor,...(confirmations.length && {confirmations}), ...(official ? { identity: {
    office: official.office, person: official.person, appointment: official.appointment } } : {}), jurisdiction: matter.jurisdiction, title: matter.title, text: matter.text, kind: matter.kind,
    ...(matter.implementation && { implementation: matter.implementation }),
    phase: matter.phase, revision: matter.revision, deadline: matter.deadline, grants, offers, seats,
    vote_index: matter.votes.length };
  const jurisdiction = current && state?.chambers[current.rule.chamber]?.jurisdiction;
  const country = jurisdiction && state?.jurisdictions[jurisdiction]?.country;
  const people = country ? head.snapshot.government?.countries[country]?.people : undefined;
  const names = seats.flatMap(seat => {
    const name = people?.[seat.person]?.name;
    return name ? [[seat.person, name] as const] : [];
  });
  return { ...docket, ...(matterCountry ? { country: matterCountry } : {}), fingerprint: digest(docket),
    ...(names.length ? { seat_names: Object.fromEntries(names) } : {}) };
}

export interface PoliticalSubmission {
  model_source?: DecisionModelSource | undefined;
  message_id: string;
  request_id: string;
  grant: string;
  input: PoliticalInput;
}

export class PoliticalWorkspace {
  constructor(private readonly store: CampaignStore) {}

  usable(head: TimelineNode, message: SeatMessage): boolean {
    const docket = message.payload.political;
    return Boolean(docket && this.store.hasAncestor(head.node_hash, message.base_node_hash) &&
      !this.store.row("SELECT 1 AS present FROM withdrawals WHERE branch=? AND node_hash=?", head.branch, message.base_node_hash) &&
      agendaFor(head, docket.actor, docket.id)?.fingerprint === docket.fingerprint);
  }

  pending(head: TimelineNode, matter: string) {
    const state = head.snapshot.politics;
    const opened = state && Object.hasOwn(state.matters, matter) ? state.matters[matter] : undefined;
    if (!opened) throw new RuntimeError("ERR_SCOPE");
    const registered = new Set(opened.records.map(record => record.id));
    return this.store.rows(`SELECT r.*, d.base_hash FROM political_requests r
      JOIN deliveries m ON m.message_id=json_extract(r.record_json, '$.source')
      JOIN delivery_drafts d ON d.draft_id=m.draft_id AND d.version=m.version
      WHERE r.branch=? AND r.matter_id=? ORDER BY r.rowid`, head.branch, matter)
      .map(row => ({ record: JSON.parse(String(row.record_json)) as PoliticalRecord,
        fingerprint: String(row.fingerprint), base: String(row.base_hash) }))
      .map(row => ({ record: row.record,
        state: registered.has(row.record.id) ? "registered" as const :
          this.store.hasAncestor(head.node_hash, row.base) &&
          agendaFor(head, row.record.actor, matter)?.fingerprint === row.fingerprint ? "pending" as const : "stale" as const }));
  }

  publishedSubmissions(message: SeatMessage) {
    return this.store.rows(`SELECT record_json FROM political_requests WHERE branch=? AND matter_id=?
      AND json_extract(record_json, '$.source')=? ORDER BY rowid`, message.branch, message.payload.political!.id, message.message_id)
      .map(row => ({ record: JSON.parse(String(row.record_json)) as PoliticalRecord, state: "pending" as const }));
  }

  submit(head: TimelineNode, message: SeatMessage, request: PoliticalSubmission) {
    const docket = message.payload.political;
    const actor = actorFromSeat(head, message.seat_id);
    if (!actor || !docket || docket.actor !== actor.id) throw new RuntimeError("ERR_SCOPE");
    const hash = digest([docket.fingerprint, request.grant, request.input]);
    const key = [head.branch, message.participant_id, request.request_id] as const;
    const prior = this.store.row("SELECT * FROM political_requests WHERE branch=? AND participant=? AND request_id=?", ...key);
    if (prior) {
      if (prior.request_digest !== hash) throw new RuntimeError("ERR_INVALID_INPUT", "请求编号已用于其他政治动作");
      return JSON.parse(String(prior.record_json)) as PoliticalRecord;
    }
    if (!this.usable(head, message)) throw new RuntimeError("ERR_STALE_DRAFT");
    if (!docket.grants.some(grant => grant.id === request.grant && grant.permissions.includes(request.input.kind))) {
      throw new RuntimeError("ERR_SCOPE");
    }
    const record: PoliticalRecord = { id: digest(["political-request", ...key]), actor: actor.id, grant: request.grant,
      revision: docket.revision, at: head.sim_date, source: message.message_id, input: request.input };
    const pending = this.pending(head, docket.id).filter(item => item.state === "pending").map(item => item.record);
    try {
      applyGovernmentChange(head.snapshot, { country: head.snapshot.politics!.jurisdictions[docket.jurisdiction]!.country,
        date: head.sim_date, reason: "预检席位原单", evidence: { status: "verified", source: message.message_id },
        mode: "procedure", operations: [], political: [{ kind: "register_actions", matter: docket.id, records: [...pending, record] }] });
    } catch (error) {
      if (error instanceof PoliticalError) throw new RuntimeError("ERR_INVALID_INPUT", error.field + " " + error.message);
      throw error;
    }
    this.store.run("INSERT INTO political_requests VALUES(?,?,?,?,?,?,?)",
      ...key, docket.id, docket.fingerprint, hash, canonicalizeJson(record));
    return record;
  }
}
