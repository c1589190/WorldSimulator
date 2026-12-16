import { validateDecision } from "../input-validation.js";
import { canonicalizeJson, type Id } from "@worldsim/core";
import type { DecisionSubmission, FrozenSubmission, RoundAnchor, SeatMessage, SeatAttemptFailure } from "../contracts.js";
import { validateRegionalDecision } from "../regions.js";
import { receivedOutreach, receivedPosition } from "../support-briefing.js";
import { AdjudicationDocket } from "../adjudication-docket.js";
import { pendingLetter } from "../decision-intent.js";
import { structuredCommandAction } from "../decision-preflight.js";
import { validateDirectiveItems } from "../directive-round.js";
import { RuntimeError } from "../visibility.js";
import { CampaignStore, digest } from "../store.js";
import { Communications, audience as bindingAudience } from "../communications.js";
import { politicalSeats } from "../government-seats.js";
import { json, clone } from "../runtime-json.js";
import type { IdentityAccess } from "../identity/access.js";
import type { SettlementSources } from "../settlement/sources.js";
import type { BriefingMessages } from "../briefing/messages.js";
import type { CommunicationDelivery } from "../communication/delivery.js";
import type { BriefingBuilder } from "../briefing/builder.js";
import type { BriefingAccess } from "../briefing/access.js";
import type { HistorySeatArchive } from "../history/seat-archive.js";
import type { SettlementContext } from "../settlement/context.js";
import type { IdentityAssignments } from "../identity/assignments.js";
import { anchor } from "../projection-helpers.js";

interface Dependencies {
  readonly store: CampaignStore;
  readonly now: () => string;
  readonly communication: Communications;
  readonly notifyWaiters: () => void;
  readonly docket: AdjudicationDocket;
  readonly identityAccess: Pick<IdentityAccess, "host" | "mustHead" | "liveBinding" | "withSeat">;
  readonly settlementSources: Pick<SettlementSources, "decodePreparation">;
  readonly briefingMessages: Pick<BriefingMessages, "notice" | "effectivePayloads">;
  readonly communicationDelivery: Pick<CommunicationDelivery, "inboxAudience">;
  readonly briefingBuilder: Pick<BriefingBuilder, "politicalIdentity">;
  readonly briefingAccess: Pick<BriefingAccess, "readBriefing">;
  readonly historySeatArchive: Pick<HistorySeatArchive, "carryItems">;
  readonly settlementContext: Pick<SettlementContext, "frozen">;
  readonly identityAssignments: Pick<IdentityAssignments, "rotateSeat">;
}

export class DecisionIntake {
  constructor(private readonly deps: Dependencies) {}

  private visibleLetter(target: ReturnType<typeof bindingAudience>, base: string, id: string) {
    const letter=this.deps.store.row(`SELECT base_hash FROM seat_letters WHERE branch=? AND message_id=? AND
      ((sender_seat=? AND sender_participant=?) OR (recipient_seat=? AND recipient_participant=?))`,
      target.branch,id,target.seat,target.participant,target.seat,target.participant);
    return !!letter && this.deps.store.hasAncestor(base,String(letter.base_hash));
  }

  checkReferences(token:string,roundId:string,refs:readonly string[]) {
    return this.deps.identityAccess.withSeat(token,binding=>{
      const target=bindingAudience(binding);
      const packet=this.deps.briefingMessages.notice(binding,roundId)?.payload.packet;
      if (!packet || packet.round_id!==roundId) throw new RuntimeError('ERR_STALE_ROUND');
      const visible=new Set(this.deps.briefingMessages.effectivePayloads(target).map(e=>e.message_id));
      for (const row of this.deps.historySeatArchive.carryItems(binding)) visible.add(row.reference);
      return {invalid:refs.flatMap((ref,i)=>visible.has(ref) || this.visibleLetter(target,packet.base_node_hash,ref) ? [] : [i])};
    });
  }

  openRound(host: string, _branch: Id, _cutoff: string): RoundAnchor {
    this.deps.identityAccess.host(host);
    throw new RuntimeError("ERR_REVIEW_REQUIRED");
  }

  openIntake(host: string, roundId: Id, cutoff: string): RoundAnchor {
    const result = this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      const row = this.deps.store.row("SELECT * FROM round_preparations WHERE round_id=?", roundId);
      if (!row || (row.state !== "locked" && row.state !== "accepting") ||
        this.deps.identityAccess.mustHead(String(row.branch)).node_hash !== row.base_hash) throw new RuntimeError("ERR_STALE_ROUND");
      const plan = this.deps.settlementSources.decodePreparation(row);
      const parsed = new Date(cutoff);
      if (!Number.isFinite(parsed.valueOf()) || !/Z$/.test(cutoff)) throw new RuntimeError("ERR_INVALID_INPUT");
      const deadline = parsed.toISOString();
      if (row.state === "accepting") {
        const previous = this.deps.store.row("SELECT previous_deadline FROM phase_cutoffs WHERE phase_id=?", roundId)?.previous_deadline;
        const live = this.deps.store.currentRound(plan.branch)?.deadline;
        if (live === undefined || (previous ?? live) !== deadline) throw new RuntimeError("ERR_WORKFLOW");
        return anchor({ ...row, turn: plan.turn });
      }
      if (deadline <= this.deps.now()) throw new RuntimeError("ERR_WORKFLOW");
      const missing: Id[] = [];
      const notices: SeatMessage[] = [];
      for (const seat of plan.seats) {
        const binding = this.deps.communication.binding(plan.branch, seat);
        const message = binding && this.deps.identityAccess.liveBinding(binding) ? this.deps.briefingMessages.notice(binding, roundId) : undefined;
        if (message) notices.push(message);
        else missing.push(seat);
      }
      if (missing.length) throw new RuntimeError("ERR_UNDELIVERED", missing.join("、"));
      this.deps.store.run("INSERT INTO rounds VALUES(?,?,?,?,?,?,NULL)", roundId, plan.branch, plan.base_node_hash,
        Number(row.epoch), plan.turn, deadline);
      for (const notice of notices) {
        this.deps.store.run("INSERT INTO briefings VALUES(?,?,?,?)", roundId, notice.seat_id,
          canonicalizeJson(notice.payload.packet), notice.sent_at);
      }
      this.deps.store.run("UPDATE round_preparations SET state='accepting' WHERE round_id=?", roundId);
      return anchor({ ...row, turn: plan.turn });
    });
    this.deps.notifyWaiters();
    return result;
  }

  ownSubmission(token: string, roundId: Id): { submission_id: Id; content_hash: string } | null {
    return this.deps.store.transaction(() => {
      const target = this.deps.communicationDelivery.inboxAudience(token);
      const row = this.deps.store.row(`SELECT s.submission_id,s.content_hash FROM submissions s
        JOIN submission_participants p ON p.round_id=s.round_id AND p.seat=s.seat
        JOIN rounds r ON r.round_id=s.round_id
        WHERE s.round_id=? AND s.seat=? AND p.participant=? AND r.branch=?`,
      roundId, target.seat, target.participant, target.branch);
      return row ? { submission_id: String(row.submission_id), content_hash: String(row.content_hash) } : null;
    });
  }

  intakeReview(host: string, branch: Id) {
    this.deps.identityAccess.host(host);
    const round = this.deps.store.currentRound(branch);
    if (!round) throw new RuntimeError("ERR_STALE_ROUND");
    const rows = this.deps.store.rows(`SELECT seat,content_hash,decision_json FROM submissions WHERE round_id=? ORDER BY seat`, String(round.round_id));
    return rows.map(row => {
      const confirmed = this.deps.store.row(`SELECT seq,operator_hash,topic FROM assistance_events WHERE round_id=?
        AND seat=? AND actor='confirmed' AND json_extract(body,'$.content_hash')=?`,String(round.round_id),String(row.seat),String(row.content_hash));
      const originals = confirmed && this.deps.store.rows(`SELECT body FROM assistance_events WHERE round_id=? AND seat=?
        AND operator_hash=? AND topic=? AND actor='dm' AND seq<? ORDER BY seq`,String(round.round_id),String(row.seat),
        String(confirmed.operator_hash),String(confirmed.topic),Number(confirmed.seq)).map(r=>json<{text:string}>(r,'body').text);
      return { content_hash: String(row.content_hash), decision: json<DecisionSubmission>(row, 'decision_json'),
        ...(originals && {originals}) };
    });
  }

  returnSubmission(host: string, branch: Id, roundId: Id, seat: Id, hash: string, reason: string) {
    this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      this.returnBound(branch,roundId,seat,hash,reason);
    });
    this.deps.notifyWaiters();
    return { returned: hash };
  }

  withdrawSubmission(token: string, roundId: Id, hash: string, reason: string) {
    this.deps.identityAccess.withSeat(token,binding=>{
      const {branch, seat, participant} = bindingAudience(binding);
      const author = this.deps.store.row(`SELECT participant FROM submission_participants WHERE round_id=? AND seat=?
        UNION SELECT participant FROM decision_returns WHERE round_id=? AND seat=? AND content_hash=?`,roundId,seat,roundId,seat,hash);
      if (author?.participant!==participant) throw new RuntimeError('ERR_SCOPE');
      this.returnBound(branch,roundId,seat,hash,'本人撤回 · '+reason.trim());
    });
    this.deps.notifyWaiters();
    return {withdrawn:hash};
  }

  private returnBound(branch: Id, roundId: Id, seat: Id, hash: string, reason: string) {
      const store = this.deps.store;
      const round = store.currentRound(branch);
      if (round?.round_id !== roundId) throw new RuntimeError("ERR_STALE_ROUND");
      const now = this.deps.now();
      if (round.frozen_at !== null || now >= String(round.deadline)) throw new RuntimeError("ERR_FROZEN");
      if (!reason.trim() || reason.length > 2000) throw new RuntimeError("ERR_INVALID_INPUT");
      const prior = store.row(`SELECT reason FROM decision_returns WHERE round_id=? AND seat=? AND content_hash=?`, roundId, seat, hash);
      if (prior?.reason === reason) return;
      const count = store.run(`INSERT INTO decision_returns
        SELECT s.round_id,s.seat,p.participant,s.submission_id,s.content_hash,s.decision_json,?,?
        FROM submissions s JOIN submission_participants p USING(round_id,seat)
        WHERE s.round_id=? AND s.seat=? AND s.content_hash=? AND s.frozen_at IS NULL`, reason, now, roundId, seat, hash);
      if (count !== 1) throw new RuntimeError("ERR_WORKFLOW");
      store.run("DELETE FROM submission_participants WHERE round_id=? AND seat=?", roundId, seat);
      store.run("DELETE FROM submissions WHERE round_id=? AND seat=?", roundId, seat);
  }

  returnedSubmissions(token: string, roundId: Id) {
    return this.deps.identityAccess.withSeat(token, binding => {
      const { branch, seat, participant } = bindingAudience(binding);
      return this.deps.store.rows(`SELECT d.* FROM decision_returns d JOIN rounds r USING(round_id)
        WHERE r.branch=? AND d.round_id=? AND d.seat=? AND d.participant=? ORDER BY d.rowid`, branch, roundId, seat, participant)
        .map(row => ({ content_hash: String(row.content_hash), reason: String(row.reason), returned_at: String(row.returned_at),
          decision: json<DecisionSubmission>(row, "decision_json") }));
    });
  }

  submit(token: string, decision: DecisionSubmission): string {
    const contentHash = this.deps.identityAccess.withSeat(token, binding => this.submitBound(binding, decision));
    this.deps.notifyWaiters();
    return contentHash;
  }

  submitBound(binding: import("../store.js").Row, decision: DecisionSubmission): string {
      validateDecision(decision);
      if (binding.seat !== decision.seat_id || binding.branch !== decision.branch) throw new RuntimeError("ERR_SCOPE");
      if (decision.model_source && binding.operator_type === "human") throw new RuntimeError("ERR_SCOPE");
      const local = this.deps.store.currentRegion(decision.branch,decision.base_node_hash);
      if (local?.active.includes(decision.seat_id)) validateRegionalDecision(local,decision);
      const round = this.deps.store.currentRound(decision.branch);
      const notice = round && this.deps.briefingMessages.notice(binding, String(round.round_id));
      if (!round || round.round_id !== decision.round_id || round.base_hash !== decision.base_node_hash || round.turn !== decision.turn ||
        !notice) {
        throw new RuntimeError("ERR_STALE_ROUND");
      }
      // 只认本席、本人、本期的已发事实。来信编号和私人历史不能替代送达。
      for (const item of decision.items) {
        if (!item.sent_letter_id) continue;
        const letter = this.deps.store.row(`SELECT base_hash FROM seat_letters
          WHERE branch=? AND sender_seat=? AND sender_participant=? AND message_id=?`,
          decision.branch, decision.seat_id, bindingAudience(binding).participant, item.sent_letter_id);
        if (!letter || !this.deps.store.hasAncestor(decision.base_node_hash,String(letter.base_hash)) ||
            this.deps.store.lookupNode(String(letter.base_hash))?.snapshot.tick !== this.deps.identityAccess.mustHead(decision.branch).snapshot.tick) {
          throw new RuntimeError("ERR_SCOPE");
        }
      }
      const sources: NonNullable<FrozenSubmission['prior_matters']>[number][] = [];
      const used = new Set<string>();
      if (decision.items.some(item=>item.references?.length)) {
        const audience = bindingAudience(binding);
        const issued = new Map(this.deps.briefingMessages.effectivePayloads(audience).map(m=>[m.message_id,m.payload]));
        const carry = this.deps.historySeatArchive.carryItems(binding);
        for (const item of decision.items) {
          const notices=(item.references ?? []).flatMap(message_id=>{
            const payload=issued.get(message_id);
            return payload?.matter_notice ? [{message_id,matter_id:payload.matter_notice.matter_id,
              source_seat:payload.matter_notice.source_seat,note:payload.note ?? ''}] : [];
          });
          if (notices.length) sources.push({item_id:item.item_id,matters:[],notices});
        }
        for (const item of decision.items) for (const ref of item.references ?? []) {
          if (issued.has(ref) || this.visibleLetter(audience,decision.base_node_hash,ref)) continue;
          const pending = carry.find(entry=>entry.reference===ref);
          if (!pending || used.has(ref) || item.references?.filter(r=>carry.some(c=>c.reference===r)).length !== 1) throw new RuntimeError('ERR_SCOPE');
          if (pending.effective_month && (item.effective_month ?? notice.payload.packet?.sim_date.slice(0,7) ?? '') < pending.effective_month) throw new RuntimeError('ERR_SCOPE');
          if (item.carried_from) throw new RuntimeError('ERR_SCOPE');
          if (pending.matters?.length) sources.push({item_id:item.item_id,matters:pending.matters});
          used.add(ref);
        }
      }
      if (decision.model_source?.message_ids?.length) {
        const audience = bindingAudience(binding);
        // Submission provenance can cite material the participant actually received, even after a correction.
        // Active authority and carried items are verified independently below.
        const issued = new Set(this.deps.communication.inbox(audience).flatMap(message => [
          message.message_id, ...(message.payload.inherited ?? []).map(entry => entry.message_id),
        ]));
        if (decision.model_source.message_ids.some(id => !issued.has(id))) throw new RuntimeError("ERR_SCOPE");
      }
      const head = this.deps.identityAccess.mustHead(decision.branch);
      for (const { structured } of decision.items) {
        if (structured?.op_type === "RecordSupport" && !receivedPosition(notice.payload.packet, structured.payload, structured.target_id)) {
          throw new RuntimeError("ERR_SCOPE");
        }
        if (structured?.op_type === "RecordOutreach" && structured.payload.position &&
            !receivedOutreach(notice.payload.packet, structured.target_id, structured.payload,
              decision.items.flatMap(item => item.structured ? [item.structured] : []))) throw new RuntimeError("ERR_SCOPE");
      }
      if (decision.items.some(item => item.directive)) {
        const other = decision.items.some(item => item.directive && "directive_id" in item.directive) ?
          this.deps.store.rows("SELECT decision_json FROM submissions WHERE round_id=? AND seat!=?", String(round.round_id), decision.seat_id)
            .map(row => json<DecisionSubmission>(row, "decision_json")) : [];
        validateDirectiveItems(head, decision, this.deps.briefingMessages.notice(binding, String(round.round_id))?.payload.packet, other);
      }
      const political = politicalSeats(head).find(item => item.seat.seat_id === decision.seat_id);
      if (political) {
        const declared = decision.political_identity;
        const current = this.deps.briefingBuilder.politicalIdentity(political);
        if (!declared || declared.office !== current.office || declared.person !== current.person ||
          declared.appointment !== current.appointment) throw new RuntimeError("ERR_SCOPE");
        if (political.representation || this.deps.store.settings(head).identity_policy === "person") {
          for (const item of decision.items) {
            const command = item.structured;
            if (!command || (item.intent && item.intent.kind !== "execute")) continue;
            if (!political.seat.mandate_ids.some(id => {
              const grant = head.snapshot.mandates[id];
              return grant && (!command.mandate_id || command.mandate_id === id) &&
                grant.action === structuredCommandAction(command) && grant.target_ref === command.target_id;
            })) throw new RuntimeError("ERR_SCOPE");
          }
        }
        if (declared.case_id !== undefined) {
          const packet = this.deps.briefingAccess.readBriefing(binding);
          if (!packet.government?.government.cases?.[declared.case_id]) throw new RuntimeError("ERR_SCOPE");
        }
      } else if (decision.political_identity) throw new RuntimeError("ERR_SCOPE");
      const now = this.deps.now();
      const roundId = String(round.round_id);
      const contentHash = digest(clone(decision));
      const prior = this.deps.store.row("SELECT content_hash FROM submissions WHERE round_id=? AND seat=?", roundId, decision.seat_id);
      if (prior) {
        const author = this.deps.store.row("SELECT participant FROM submission_participants WHERE round_id=? AND seat=?",
          roundId, decision.seat_id);
        if (author?.participant === bindingAudience(binding).participant && prior.content_hash === contentHash) return contentHash;
        throw new RuntimeError("ERR_WORKFLOW");
      }
      if (round.frozen_at !== null || now >= String(round.deadline)) throw new RuntimeError("ERR_FROZEN");
      const revisions = this.deps.store.rows(`SELECT participant,submission_id FROM decision_returns WHERE round_id=? AND seat=?`, roundId, decision.seat_id);
      if (revisions.some(row => row.participant !== bindingAudience(binding).participant)) throw new RuntimeError("ERR_SCOPE");
      if (revisions.some(row => row.submission_id === decision.submission_id)) throw new RuntimeError("ERR_WORKFLOW");
      for (const item of decision.items) {
        if (!item.carried_from) continue;
        const carry = this.deps.historySeatArchive.carryItems(binding).find(row => row.receipt_node === item.carried_from!.receipt_node &&
          row.intent.item_id === item.carried_from!.item_id);
        const openingMonth = notice.payload.packet?.sim_date.slice(0, 7);
        if (!carry || used.has(carry.reference) || item.sent_letter_id && !pendingLetter(carry.intent) ||
          (carry.effective_month && (item.effective_month ?? openingMonth ?? "") < carry.effective_month)) throw new RuntimeError("ERR_SCOPE");
        used.add(carry.reference);
        if (carry.matters?.length) sources.push({item_id:item.item_id,matters:carry.matters});
      }
      this.deps.docket.recordUses({ ...this.deps.identityAccess.mustHead(decision.branch), branch: decision.branch }, decision.seat_id,
        "decision", roundId, decision.model_source);
      this.deps.store.run("INSERT INTO submissions VALUES(?, ?, ?, ?, ?, NULL)", roundId, decision.seat_id,
        decision.submission_id, canonicalizeJson(decision), contentHash);
      if (sources.length) {
        const merged = new Map<string,typeof sources[number]>();
        for (const source of sources) merged.set(source.item_id,{...merged.get(source.item_id),...source});
        this.deps.store.run('INSERT INTO submission_matter_sources VALUES(?,?)',contentHash,canonicalizeJson([...merged.values()]));
      }
      this.deps.store.run("INSERT INTO submission_participants VALUES(?,?,?)", roundId, decision.seat_id, bindingAudience(binding).participant);
      return contentHash;
  }

  freeze(host: string, branch: Id, closeDeferred = false, closeAbsent = false): readonly FrozenSubmission[] {
    const frozen = this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      const round = this.deps.store.currentRound(branch);
      if (!round) throw new RuntimeError("ERR_STALE_ROUND");
      const roundId = String(round.round_id);
      if (round.frozen_at !== null) return this.deps.settlementContext.frozen(round);
      const already = new Set(this.deps.store.rows("SELECT seat FROM submissions WHERE round_id=?", roundId).map(row => row.seat));
      const selected = json<Id[]>(this.deps.store.row("SELECT seats_json FROM round_preparations WHERE round_id=?", roundId)!, "seats_json");
      const absent = this.deps.store.settings(branch).seats.filter(seat => selected.includes(seat.seat_id) && !already.has(seat.seat_id));
      const now = this.deps.now();
      if (absent.length > 0 && !closeAbsent && now < String(round.deadline)) throw new RuntimeError("ERR_WORKFLOW");
      if (!closeDeferred && absent.some(seat => seat.offline_behavior === "defer")) throw new RuntimeError("ERR_WORKFLOW");
      for (const missing of absent) {
        if (missing.offline_behavior === "caretaker") {
          const binding = this.deps.store.row("SELECT operator_type FROM seat_operator_bindings WHERE branch=? AND seat=?", branch, missing.seat_id);
          if (binding?.operator_type !== "caretaker") {
            this.deps.identityAssignments.rotateSeat(branch, missing.seat_id, "caretaker/" + missing.seat_id, "caretaker", now);
          }
        }
        const decision: DecisionSubmission = {
          ...anchor(round), seat_id: missing.seat_id, submission_status: "offline_default",
          submission_id: digest(["default", roundId, missing.seat_id]), items: [],
        };
        this.deps.store.run("INSERT INTO submissions VALUES(?, ?, ?, ?, ?, NULL)", roundId, missing.seat_id,
          decision.submission_id, canonicalizeJson(decision), digest(decision));
      }
      this.deps.store.run("UPDATE submissions SET frozen_at=? WHERE round_id=? AND frozen_at IS NULL", now, roundId);
      this.deps.store.run("UPDATE rounds SET frozen_at=? WHERE round_id=? AND frozen_at IS NULL", now, roundId);
      this.deps.store.run("UPDATE round_preparations SET state='frozen' WHERE round_id=?", roundId);
      const submissions = this.deps.settlementContext.frozen({ ...round, frozen_at: now });
      this.deps.docket.collectFrozen(branch, submissions);
      return submissions;
    });
    this.deps.notifyWaiters();
    return frozen;
  }

  recordSeatAttemptFailure(host: string, roundId: Id, seat: Id, failure: SeatAttemptFailure): void {
    this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      const round = this.deps.store.row(`SELECT r.frozen_at, p.seats_json FROM rounds r
        JOIN round_preparations p USING (round_id) WHERE r.round_id=?`, roundId);
      if (!round || round.frozen_at !== null || !json<Id[]>(round, "seats_json").includes(seat)) {
        throw new RuntimeError("ERR_STALE_ROUND");
      }
      const { stage, category, tool } = failure;
      if (!["setup", "model", "submit"].includes(stage) ||
        !["transport_disconnect", "provider_rate_limit", "provider_error", "scope_denied", "schema_invalid",
          "step_exhausted", "round_closed", "runtime_error", "timeout", "unknown"].includes(category) ||
        (tool !== undefined && !/^[a-z_]{1,80}$/u.test(tool))) throw new RuntimeError("ERR_INVALID_INPUT");
      this.deps.store.run(`INSERT INTO seat_attempt_failures VALUES(?,?,?) ON CONFLICT(round_id, seat)
        DO UPDATE SET failure_json=excluded.failure_json`, roundId, seat, canonicalizeJson({ stage, category, ...(tool ? { tool } : {}) }));
    });
  }
}
