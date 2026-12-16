import { WaitTriggers } from "../wait-triggers.js";
import { canonicalizeJson, type Id } from "@worldsim/core";
import type { SeatQuestion, SeatQuestionInput, SeatQuestionResolution, ActivitySubmission } from "../contracts.js";
import { RuntimeError } from "../visibility.js";
import { CampaignStore, digest } from "../store.js";
import { Communications, audience as bindingAudience, type Audience } from "../communications.js";
import { json } from "../runtime-json.js";
import type { IdentityAccess } from "../identity/access.js";
import type { CommunicationChannels } from "./channels.js";
import type { CommunicationWindows } from "./windows.js";
import type { BriefingMessages } from "../briefing/messages.js";

interface Dependencies {
  readonly store: CampaignStore;
  readonly communication: Communications;
  readonly now: () => string;
  readonly notifyWaiters: () => void;
  readonly waitWithTrigger: WaitTriggers["wait"];
  readonly closed: () => boolean;
  readonly identityAccess: Pick<IdentityAccess, "withSeat" | "binding" | "host" | "mustHead">;
  readonly communicationChannels: Pick<CommunicationChannels, "question" | "budgetProposer">;
  readonly communicationWindows: Pick<CommunicationWindows, "mailWindow">;
  readonly briefingMessages: Pick<BriefingMessages, "publishedNode" | "currentMessages">;
}

export class CommunicationQuestions {
  constructor(private readonly deps: Dependencies) {}

  askGm(token: string, question: SeatQuestionInput): SeatQuestion {
    let inserted = false;
    const result = this.deps.identityAccess.withSeat(token, binding => {
      const target = bindingAudience(binding);
      const content = canonicalizeJson(question);
      const id = "gm-question/" + digest([target.branch, target.seat, target.participant, question.request_id]);
      const prior = this.deps.store.row("SELECT * FROM gm_questions WHERE question_id=?", id);
      if (prior) {
        if (prior.content !== content) throw new RuntimeError("ERR_WORKFLOW");
        return this.deps.communicationChannels.question(prior);
      }
      const phase = this.deps.communicationWindows.mailWindow(target.branch);
      if (!phase || phase.id !== question.phase_id) throw new RuntimeError("ERR_STALE_ROUND");
      if (question.category === "budget" && phase.id.startsWith("consult/")) throw new RuntimeError("ERR_SCOPE");
      if ((question.category === "budget") !== Boolean(question.budget)) throw new RuntimeError("ERR_INVALID_INPUT");
      const published = question.budget ? this.deps.briefingMessages.publishedNode(target) : undefined;
      if (question.budget && (!published || !this.deps.communicationChannels.budgetProposer(published, target.seat))) throw new RuntimeError("ERR_SCOPE");
      const reference = question.message_id ? this.deps.communication.get(target, question.message_id, false) : undefined;
      this.deps.store.ensureGmQuestionArrivals();
      this.deps.store.run("INSERT INTO gm_questions VALUES(?,?,?,?,?,?,?,?,?)", id, target.branch, phase.id, phase.phase,
        target.seat, target.participant, reference?.base_node_hash ?? phase.base, content, this.deps.now());
      this.deps.store.run("INSERT INTO gm_question_arrivals(question_id) VALUES(?)", id);
      inserted = true;
      return this.deps.communicationChannels.question(this.deps.store.row("SELECT * FROM gm_questions WHERE question_id=?", id)!);
    });
    if (inserted) this.deps.notifyWaiters();
    return result;
  }

  questionsForAudience({ branch, seat, participant }: Audience, after: number, phaseId?: Id): SeatQuestion[] {
    return this.deps.store.rows(`SELECT q.* FROM gm_questions q WHERE q.branch=? AND q.seat=? AND q.participant=?
      AND (? IS NULL OR q.phase_id=?)
      AND (?=0 OR EXISTS(SELECT 1 FROM gm_question_answers a WHERE a.question_id=q.question_id AND a.sequence>?))
      ORDER BY q.opened_at, q.question_id`, branch, seat, participant, phaseId ?? null, phaseId ?? null, after, after)
      .map(row => this.deps.communicationChannels.question(row));
  }

  seatQuestions(token: string, after = 0, phaseId?: Id): SeatQuestion[] {
    return this.deps.identityAccess.withSeat(token, binding => this.questionsForAudience(bindingAudience(binding), after, phaseId));
  }

  consultationContext(token: string) {
    return this.deps.identityAccess.withSeat(token, binding => {
      const audience = bindingAudience(binding);
      const { branch, seat, participant } = audience;
      const activities = this.deps.store.rows(`SELECT s.submission_json FROM activity_submissions s
        JOIN activity_rounds a USING(activity_round_id) WHERE a.branch=? AND s.seat=? AND s.participant=?
        AND a.state!='void' ORDER BY a.rowid DESC LIMIT 2`, branch, seat, participant)
        .map(row => {
          const { turn, items, summary } = json<ActivitySubmission>(row, "submission_json");
          return { turn, summary, items: items.map(({ item_id, kind, title, detail }) =>
            ({ item_id, kind, title, detail: detail.slice(0, 1800) })) };
        });
      const letters = this.deps.store.rows(`SELECT sequence,message_id,sender_seat,recipient_seat,reply_to,phase_id,
        substr(body,1,1600) AS text,handled_at IS NOT NULL AS handled FROM seat_letters WHERE branch=? AND
        ((sender_seat=? AND sender_participant=?) OR (recipient_seat=? AND recipient_participant=?))
        ORDER BY sequence DESC LIMIT 16`, branch, seat, participant, seat, participant).reverse();
      const questions = this.deps.store.rows(`SELECT q.* FROM gm_questions q WHERE q.branch=? AND q.seat=? AND q.participant=?
        ORDER BY COALESCE((SELECT MAX(answered_at) FROM gm_question_answers a WHERE a.question_id=q.question_id),q.opened_at)
        DESC,q.rowid DESC LIMIT 12`, branch, seat, participant).reverse().map(row => this.deps.communicationChannels.question(row));
      const materials = this.deps.briefingMessages.currentMessages(audience).flatMap(message =>
        message.payload.note && ["activity", "narrative", "handover", "correction", "government", "authority"].includes(message.kind)
          ? [{ message_id: message.message_id, kind: message.kind, note: message.payload.note }] : []).slice(-5);
      return { activities, letters, questions, ...(materials.length ? { materials } : {}) };
    });
  }

  confirmAnswers(token: string, phaseId: Id, sequences: readonly number[]) {
    return this.deps.identityAccess.withSeat(token, binding => {
      const { branch, seat, participant } = bindingAudience(binding);
      if (!this.deps.store.row(`SELECT 1 FROM political_mail WHERE branch=? AND phase_id=?
        UNION ALL SELECT 1 FROM activity_rounds WHERE branch=? AND activity_round_id=?
        UNION ALL SELECT 1 FROM rounds WHERE branch=? AND round_id=?`, branch, phaseId, branch, phaseId, branch, phaseId))
        throw new RuntimeError("ERR_SCOPE");
      for (const sequence of sequences) {
        if (!this.deps.store.row(`SELECT 1 FROM gm_question_answers JOIN gm_questions USING(question_id)
          WHERE sequence=? AND branch=? AND seat=? AND participant=?`, sequence, branch, seat, participant)) throw new RuntimeError("ERR_SCOPE");
        this.deps.store.run("INSERT OR IGNORE INTO gm_answer_inputs VALUES(?,?,?)", sequence, phaseId, this.deps.now());
      }
      return { phase_id: phaseId, sequences };
    });
  }

  waitForGmAnswer(token: string, options: { phase_id: Id; question_id: Id; after: number; timeout_ms: number; signal?: AbortSignal | undefined }) {
    return this.deps.waitWithTrigger<SeatQuestion | null>(() => { this.deps.identityAccess.binding(token); },
      { ...options, event_only: true }, (start, timeout) => {
        if (this.deps.closed()) return { result: null };
        const { branch, seat, participant } = bindingAudience(this.deps.identityAccess.binding(token));
        const row = this.deps.store.row("SELECT * FROM gm_questions WHERE question_id=? AND branch=? AND seat=? AND participant=?",
          options.question_id, branch, seat, participant);
        if (!row) throw new RuntimeError("ERR_SCOPE");
        const window = this.deps.communicationWindows.mailWindow(branch);
        if (window?.id !== options.phase_id) return { result: null };
        const question = this.deps.communicationChannels.question(row);
        if (question.answers.some(answer => answer.sequence > options.after)) return { result: question };
        if (Date.now() - start >= timeout) return { result: null };
        return { deadlineMs: Date.parse(window.deadline) };
      });
  }

  // 议事已开始时，主持仍可能在补答同回合活动动议。只联接其原活动轮。
  consultedActivity(branch: Id, phaseId: Id): Id | null {
    if (!phaseId.startsWith("consult/")) return null;
    const row = this.deps.store.row(`SELECT a.activity_round_id FROM political_mail p JOIN activity_rounds a
      ON a.branch=p.branch AND a.turn=p.turn WHERE p.branch=? AND p.phase_id=? AND a.state='closed'
      ORDER BY a.rowid DESC LIMIT 1`, branch, phaseId);
    return row ? String(row.activity_round_id) : null;
  }

  seatModelInbox(token: string, phaseId: Id, after: number) {
    return this.deps.identityAccess.withSeat(token, binding => {
      const audience = bindingAudience(binding);
      const active = this.deps.communicationWindows.mailWindow(audience.branch)?.id === phaseId;
      const earlier = active && this.consultedActivity(audience.branch, phaseId);
      const phases = earlier ? [earlier, phaseId] : [phaseId];
      return {
        pending: this.deps.communication.letters(audience, 0, true),
        questions: active ? this.questionsForAudience(audience, after)
          .filter(question => question.answers.some(answer => answer.sequence > after &&
            (phases.includes(question.phase_id) || answer.request_id === `revisit/${phaseId}`))) : [],
      };
    });
  }

  gmAnswerTiming(host: string, branch: Id) {
    return this.gmQuestions(host, branch).map(q => {
      const submitted = q.phase === "activity" && this.deps.store.row(
        "SELECT submitted_at FROM activity_submissions WHERE activity_round_id=? AND seat=?", q.phase_id, q.seat_id);
      const at = submitted ? String(submitted.submitted_at) : null;
      return { question_id: q.question_id, seat: q.seat_id, phase: q.phase, opened_at: q.opened_at,
        submitted_at: at, answers: q.answers.map(a => {
          const first = a.model_inputs?.[0]?.received_at ?? null;
          return { answered_at: a.answered_at, first_confirmed: first,
            before_activity_submission: at && first ? first < at : null };
        }) };
    });
  }

  gmQuestions(host: string, branch: Id): SeatQuestion[] {
    this.deps.identityAccess.host(host);
    this.deps.identityAccess.mustHead(branch);
    return this.deps.store.rows("SELECT * FROM gm_questions WHERE branch=? ORDER BY opened_at, question_id", branch)
      .map(row => this.deps.communicationChannels.question(row));
  }

  resolveGmQuestion(host: string, id: Id, resolution: SeatQuestionResolution): SeatQuestion {
    const result = this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      const row = this.deps.store.row("SELECT * FROM gm_questions WHERE question_id=?", id);
      if (!row) throw new RuntimeError("ERR_SCOPE");
      const content = canonicalizeJson(resolution);
      const prior = this.deps.store.row("SELECT content FROM gm_question_answers WHERE question_id=? AND request_id=?", id, resolution.request_id);
      if (prior) {
        if (prior.content !== content) throw new RuntimeError("ERR_WORKFLOW");
        return this.deps.communicationChannels.question(row);
      }
      if (resolution.source && (resolution.source.date > this.deps.identityAccess.mustHead(String(row.branch)).sim_date ||
        (resolution.source.revisit && resolution.source.revisit < resolution.source.date))) throw new RuntimeError("ERR_INVALID_INPUT");
      if (resolution.disposition === "forwarded") {
        const draft = this.deps.store.row("SELECT 1 AS present FROM delivery_drafts WHERE draft_id=? AND branch=? AND seat=? AND participant=?",
          resolution.draft_id ?? "", String(row.branch), String(row.seat), String(row.participant));
        if (!draft) throw new RuntimeError("ERR_SCOPE");
      } else if (resolution.draft_id) throw new RuntimeError("ERR_INVALID_INPUT");
      this.deps.store.run("INSERT INTO gm_question_answers(question_id,request_id,content,answered_at) VALUES(?,?,?,?)",
        id, resolution.request_id, content, this.deps.now());
      return this.deps.communicationChannels.question(row);
    });
    this.deps.notifyWaiters();
    return result;
  }
}
