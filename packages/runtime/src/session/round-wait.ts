import { WaitTriggers } from "../wait-triggers.js";
import { requireId } from "../input-validation.js";
import { type Id } from "@worldsim/core";
import type { SeatLetter, SeatMailSignal, ActivityRoundWaitResult, RoundWaitResult, WaitTriggerReason } from "../contracts.js";
import { CampaignStore } from "../store.js";
import { Communications, audience as bindingAudience } from "../communications.js";
import { ActivityWorkspace } from "../activity-workspace.js";
import type { IdentityAccess } from "../identity/access.js";
import type { CommunicationWindows } from "../communication/windows.js";
import type { CommunicationQuestions } from "../communication/questions.js";
import type { DecisionRoundStatus } from "../decision/round-status.js";

interface Dependencies {
  readonly waitWithTrigger: WaitTriggers["wait"];
  readonly closed: () => boolean;
  readonly communication: Communications;
  readonly store: CampaignStore;
  readonly clock: () => Date;
  readonly activity: ActivityWorkspace;
  readonly identityAccess: Pick<IdentityAccess, "host" | "mustHead" | "liveBinding" | "binding">;
  readonly communicationWindows: Pick<CommunicationWindows, "mailWindow">;
  readonly communicationQuestions: Pick<CommunicationQuestions, "consultedActivity">;
  readonly decisionRoundStatus: Pick<DecisionRoundStatus, "roundStatus">;
}

export class SessionRoundWait {
  constructor(private readonly deps: Dependencies) {}

  waitForSeatLetters(host: string, branch: Id, options: { readonly phase_id: Id; readonly after: number; readonly after_answer?: number | undefined;
    readonly timeout_ms?: number | undefined; readonly signal?: AbortSignal | undefined }): Promise<SeatMailSignal> {
    return this.deps.waitWithTrigger<SeatMailSignal>(() => { this.deps.identityAccess.host(host); this.deps.identityAccess.mustHead(branch); },
      { ...options, event_only: true }, (start, timeout) => {
      if (this.deps.closed()) return { result: { reason: "runtime_closed", recipients: [] } };
      const window = this.deps.communicationWindows.mailWindow(branch);
      if (!window || window.id !== options.phase_id) return { result: { reason: "no_active_round", recipients: [] } };
      const recipients = this.deps.communication.pendingLetters(branch, options.after).flatMap(row => {
        const target = this.deps.communication.binding(branch, String(row.recipient_seat));
        return target && this.deps.identityAccess.liveBinding(target) && bindingAudience(target).participant === row.recipient_participant
          ? [{ seat_id: String(row.recipient_seat), sequence: Number(row.sequence) }] : [];
      });
      const answers = options.after_answer === undefined ? [] : this.deps.store.rows(`SELECT q.seat,q.participant,MAX(a.sequence) AS sequence
        FROM gm_questions q JOIN gm_question_answers a ON q.question_id=a.question_id
        WHERE q.branch=? AND q.phase_id IN (?,?) AND a.sequence>? GROUP BY q.seat,q.participant`,
        branch, window.id, this.deps.communicationQuestions.consultedActivity(branch, window.id), options.after_answer)
        .flatMap(row => {
          const binding = this.deps.communication.binding(branch, String(row.seat));
          return binding && this.deps.identityAccess.liveBinding(binding) && bindingAudience(binding).participant === row.participant
            ? [{ seat_id: String(row.seat), sequence: Number(row.sequence) }] : [];
        });
      if (recipients.length || answers.length) return { result: { reason: "letters_pending", recipients, ...(answers.length ? { answers } : {}) } };
      if (Date.now() - start >= timeout) return { result: { reason: "timeout", recipients: [] } };
      return { deadlineMs: Date.parse(window.deadline) };
    });
  }

  waitForOwnLetters(token: string, options: { readonly phase_id: Id; readonly after: number;
    readonly timeout_ms?: number | undefined; readonly signal?: AbortSignal | undefined }): Promise<SeatLetter[]> {
    const target = bindingAudience(this.deps.identityAccess.binding(token));
    return this.deps.waitWithTrigger<SeatLetter[]>(() => { this.deps.identityAccess.binding(token); }, { ...options, event_only: true }, (start, timeout) => {
      if (this.deps.closed()) return { result: [] };
      this.deps.identityAccess.binding(token);
      const received = this.deps.communication.letters(target, options.after, true);
      if (received.length) return { result: received };
      const window = this.deps.communicationWindows.mailWindow(target.branch);
      if (!window || window.id !== options.phase_id || Date.now() - start >= timeout) return { result: [] };
      return { deadlineMs: Date.parse(window.deadline) };
    });
  }

  waitForRound(
    host: string,
    branch: Id,
    options: {
      readonly round_id?: Id | undefined;
      readonly timeout_ms?: number | undefined;
      readonly poll_interval_ms?: number | undefined;
      readonly signal?: AbortSignal | undefined;
    } = {},
  ): Promise<RoundWaitResult> {
    if (options.round_id !== undefined) requireId(options.round_id);
    return this.deps.waitWithTrigger<RoundWaitResult>(() => { this.deps.identityAccess.host(host); this.deps.identityAccess.mustHead(branch); }, options, (startedAt, timeoutMs) => {
      const waited_ms = Date.now() - startedAt;
      if (this.deps.closed()) {
        return {
          result: {
            reason: "runtime_closed", waited_ms, branch, round_id: null, turn: null,
            submitted_count: 0, total_seats: 0, pending_seats: [], status: null,
          },
        };
      }
      const status = this.deps.decisionRoundStatus.roundStatus(host, branch);
      if (!status.round || (options.round_id !== undefined && status.round.round_id !== options.round_id)) {
        return {
          result: {
            reason: "no_active_round", waited_ms, branch,
            round_id: status.round?.round_id ?? null, turn: status.round?.turn ?? null,
            submitted_count: 0, total_seats: 0, pending_seats: [], status,
          },
        };
      }
      const total = status.round.states.length;
      const pending = status.round.states.filter(s => s.status === "pending").map(s => s.seat_id);
      const submitted = total - pending.length;
      const deadlineMs = Date.parse(status.round.deadline);
      let reason: WaitTriggerReason | undefined;
      if (status.round.frozen) reason = "already_frozen";
      else if (pending.length === 0) reason = "all_submitted";
      else if (deadlineMs <= this.deps.clock().getTime()) reason = "deadline_reached";
      else if (waited_ms >= timeoutMs) reason = "timeout";
      if (reason) {
        return {
          result: {
            reason, waited_ms, branch,
            round_id: status.round.round_id ?? null, turn: status.round.turn,
            submitted_count: submitted, total_seats: total, pending_seats: pending, status,
          },
        };
      }
      return { deadlineMs };
    });
  }

  waitForActivityRound(
    host: string,
    branch: Id,
    options: {
      readonly activity_round_id?: Id | undefined;
      readonly timeout_ms?: number | undefined;
      readonly poll_interval_ms?: number | undefined;
      readonly signal?: AbortSignal | undefined;
    } = {},
  ): Promise<ActivityRoundWaitResult> {
    if (options.activity_round_id !== undefined) requireId(options.activity_round_id);
    return this.deps.waitWithTrigger<ActivityRoundWaitResult>(() => { this.deps.identityAccess.host(host); this.deps.identityAccess.mustHead(branch); }, options, (startedAt, timeoutMs) => {
      const waited_ms = Date.now() - startedAt;
      if (this.deps.closed()) {
        return {
          result: {
            reason: "runtime_closed", waited_ms, branch, activity_round_id: null, turn: null,
            submitted_count: 0, total_seats: 0, pending_seats: [], round: null,
          },
        };
      }
      const round = this.deps.store.transaction(() => {
        this.deps.identityAccess.host(host);
        this.deps.identityAccess.mustHead(branch);
        const row = options.activity_round_id
          ? this.deps.store.row("SELECT * FROM activity_rounds WHERE activity_round_id=? AND branch=?", options.activity_round_id, branch)
          : this.deps.store.row("SELECT * FROM activity_rounds WHERE branch=? AND state='open' ORDER BY rowid DESC LIMIT 1", branch);
        return row ? this.deps.activity.activityRoundSummary(row) : null;
      });
      if (!round) {
        return {
          result: {
            reason: "no_active_round", waited_ms, branch, activity_round_id: null, turn: null,
            submitted_count: 0, total_seats: 0, pending_seats: [], round: null,
          },
        };
      }
      const submittedSet = new Set(round.submitted_seats);
      const pending = round.seats.filter(s => !submittedSet.has(s));
      const submitted = round.seats.length - pending.length;
      const deadlineMs = Date.parse(round.deadline);
      let reason: WaitTriggerReason | undefined;
      if (round.state === "closed") reason = "already_closed";
      else if (pending.length === 0) reason = "all_submitted";
      else if (deadlineMs <= this.deps.clock().getTime()) reason = "deadline_reached";
      else if (waited_ms >= timeoutMs) reason = "timeout";
      if (reason) {
        return {
          result: {
            reason, waited_ms, branch, activity_round_id: round.activity_round_id, turn: round.turn,
            submitted_count: submitted, total_seats: round.seats.length, pending_seats: pending, round,
          },
        };
      }
      return { deadlineMs };
    });
  }
}
