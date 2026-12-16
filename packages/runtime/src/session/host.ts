import { WaitTriggers } from "../wait-triggers.js";
import { requireId } from "../input-validation.js";
import { type Id } from "@worldsim/core";
import { RuntimeError } from "../visibility.js";
import { CampaignStore, digest } from "../store.js";
import { beginHostRun, hostPhases, hostQuestions, hostWithdrawals, inboxState, type HostCursor, type HostEventResult, type HostRun } from "../host-events.js";
import type { IdentityAccess } from "../identity/access.js";
import type { AdjudicationWorkflow } from "../adjudication/review.js";
import type { CommunicationChannels } from "../communication/channels.js";

interface Dependencies {
  readonly store: CampaignStore;
  readonly saveIdentity: string;
  readonly waitWithTrigger: WaitTriggers["wait"];
  readonly closed: () => boolean;
  readonly clock: () => Date;
  readonly identityAccess: Pick<IdentityAccess, "host" | "mustHead">;
  readonly adjudicationWorkflow: Pick<AdjudicationWorkflow, "adjudicationEvents">;
  readonly communicationChannels: Pick<CommunicationChannels, "question">;
}

export class SessionHost {
  #hostRun?: HostRun;

  constructor(private readonly deps: Dependencies) {}

  startHostRun(host: string, branch: Id, runId: Id): void {
    requireId(runId);
    this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      this.deps.identityAccess.mustHead(branch);
      const credential = this.deps.store.row("SELECT token_hash FROM credentials WHERE role='host'")!;
      this.deps.store.ensureGmQuestionArrivals();
      this.#hostRun = beginHostRun(this.deps.store, runId, branch, digest(["host-inbox", credential.token_hash, this.deps.saveIdentity]));
    });
  }

  hostInboxState(host: string, branch: Id) {
    return this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      this.deps.identityAccess.mustHead(branch);
      return inboxState(this.deps.store, branch);
    });
  }

  waitForHostEvents(host: string, branch: Id, options: {
    readonly run_id: Id;
    readonly cursor?: HostCursor | undefined;
    readonly timeout_ms?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  }) {
    const run = this.#hostRun;
    const cursor = options.cursor;
    return this.deps.waitWithTrigger<HostEventResult>(() => {
      this.deps.identityAccess.host(host);
      this.deps.identityAccess.mustHead(branch);
      if (!run || run.id !== options.run_id || run.branch !== branch) throw new RuntimeError("ERR_STALE_ROUND");
      if (cursor && (cursor.branch !== branch || cursor.campaign !== run.campaign)) throw new RuntimeError("ERR_SCOPE");
    }, { ...options, event_only: true }, (start, timeout) => {
      if (this.deps.closed()) return { result: { reason: "runtime_closed", branch, run_id: options.run_id,
        cursor: cursor ?? null, questions: [], phases: [], milestones: [] } };
      return this.deps.store.transaction(() => {
        const active = run!;
        const input: HostCursor = {
          campaign: active.campaign, branch, run_id: active.id,
          question_after: cursor?.question_after ?? 0,
          history_through: cursor?.history_through ?? inboxState(this.deps.store, branch).question_sequence,
          history_answers_through: cursor?.history_answers_through ??
            Number(this.deps.store.row("SELECT MAX(sequence) AS sequence FROM gm_question_answers")?.sequence ?? 0),
          events: cursor?.run_id === active.id ? cursor.events : [],
        };
        const rows = hostQuestions(this.deps.store, branch, input);
        const page = rows.slice(0, 8);
        const after = Number(page.at(-1)?.arrival ?? input.question_after);
        const head = this.deps.identityAccess.mustHead(branch);
        const epoch = Number(this.deps.store.row("SELECT epoch FROM branches WHERE branch=?", branch)!.epoch);
        const phases = hostPhases(this.deps.store, active, this.deps.clock().getTime(), head.node_hash, epoch);
        const seen = new Set(input.events);
        const milestones = phases.flatMap(({ events, phase_id, phase, turn }) => events.flatMap(kind => {
          const id = phase_id + "/" + kind;
          if (seen.has(id)) return [];
          seen.add(id);
          return [{ id, kind, phase_id, phase, turn }];
        }));
        const withdrawals = hostWithdrawals(this.deps.store, active).filter(event => !seen.has(event.id));
        for (const event of withdrawals) seen.add(event.id);
        const adjudication = this.deps.adjudicationWorkflow.adjudicationEvents(host, branch, head.snapshot.tick + 1).filter(event => !seen.has(event.id));
        for (const event of adjudication) seen.add(event.id);
        const assistance = this.deps.store.rows(`SELECT e.seq,e.actor,r.round_id,r.turn FROM assistance_events e
          JOIN rounds r ON r.round_id=e.round_id JOIN intake_reviews i USING(round_id)
          WHERE r.branch=? AND r.base_hash=? AND r.epoch=? AND r.frozen_at IS NULL
          AND e.seq=(SELECT MAX(a.seq) FROM assistance_events a WHERE a.round_id=e.round_id AND a.seat=e.seat
            AND a.operator_hash=e.operator_hash AND a.topic=e.topic)`,branch,head.node_hash,epoch)
          .flatMap(row => {
            const id = 'assistance/'+row.seq;
            if (seen.has(id)) return [];
            seen.add(id);
            return [{id,kind:'assistance_'+row.actor,phase_id:String(row.round_id),phase:'decision' as const,turn:Number(row.turn)}];
          });
        const events = [...milestones, ...withdrawals, ...adjudication, ...assistance];
        if (page.length || events.length || Date.now() - start >= timeout) {
          return { result: {
            reason: page.length || events.length ? "host_events" : "wait_timeout",
            branch, run_id: active.id, node_hash: head.node_hash,
            cursor: { ...input, events: [...seen],
              question_after: rows.length > page.length ? after : Math.max(after, input.history_through) },
            questions: page.map(row => ({ sequence: Number(row.arrival), ...this.deps.communicationChannels.question(row) })),
            more_questions: rows.length > page.length,
            phases: phases.map(({ events: _events, ...status }) => status), milestones: events,
          } };
        }
        const deadlines = phases.filter(phase => phase.communication_open).map(phase => Date.parse(phase.deadline));
        return { deadlineMs: deadlines.length ? Math.min(...deadlines) : null };
      });
    });
  }
}
