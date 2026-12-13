import type { CampaignStore } from "./store.js";
import type { SeatQuestion } from "./contracts.js";

export interface HostRun {
  readonly id: string;
  readonly branch: string;
  readonly campaign: string;
  readonly activityAfter: number;
  readonly decisionAfter: number;
  readonly consultationAfter: number;
  readonly withdrawalAfter: number;
}

export interface HostCursor {
  readonly campaign: string;
  readonly branch: string;
  readonly question_after: number;
  readonly history_through: number;
  readonly history_answers_through: number;
  readonly run_id: string;
  readonly events: readonly string[];
}

export interface HostEventResult {
  readonly reason: "host_events" | "wait_timeout" | "runtime_closed";
  readonly branch: string;
  readonly run_id: string;
  readonly node_hash?: string;
  readonly cursor: HostCursor | null;
  readonly questions: readonly (SeatQuestion & { readonly sequence: number })[];
  readonly more_questions?: boolean;
  readonly phases: readonly Omit<ReturnType<typeof hostPhases>[number], "events">[];
  readonly milestones: readonly { id: string; kind: string; node_hash?: string; phase_id: string; phase: "activity" | "decision" | "timeline"; turn: number }[];
}

export function beginHostRun(store: CampaignStore, id: string, branch: string, campaign: string): HostRun {
  const activity = store.row(`SELECT a.rowid AS sequence FROM activity_rounds a JOIN branches b
    ON a.branch=b.branch AND a.base_hash=b.head_hash WHERE a.branch=? AND a.state='open'`, branch);
  const decision = store.currentRound(branch);
  return {
    id, branch, campaign,
    consultationAfter: Number(store.row("SELECT MAX(rowid) AS last FROM political_mail WHERE branch=? AND closed_at IS NOT NULL", branch)?.last ?? 0),
    withdrawalAfter: Number(store.row("SELECT MAX(epoch) AS epoch FROM withdrawals WHERE branch=?", branch)?.epoch ?? 0),
    activityAfter: activity ? Number(activity.sequence) - 1
      : Number(store.row("SELECT MAX(rowid) AS sequence FROM activity_rounds")?.sequence ?? 0),
    decisionAfter: decision
      ? Number(store.row("SELECT rowid AS sequence FROM rounds WHERE round_id=?", decision.round_id!)?.sequence) - 1
      : Number(store.row("SELECT MAX(rowid) AS sequence FROM rounds")?.sequence ?? 0),
  };
}

const pendingQuestion = (answerFilter = "") => `COALESCE((SELECT json_extract(content,'$.disposition') FROM gm_question_answers a
  WHERE a.question_id=q.question_id ${answerFilter} ORDER BY a.sequence DESC LIMIT 1), 'deferred') = 'deferred'`;

export function inboxState(store: CampaignStore, branch: string) {
  const row = store.row(`SELECT MAX(s.sequence) AS highest, SUM(${pendingQuestion()}) AS pending
    FROM gm_question_arrivals s JOIN gm_questions q USING(question_id) WHERE q.branch=?`, branch);
  return { question_sequence: Number(row?.highest ?? 0), unanswered_count: Number(row?.pending ?? 0) };
}

export function hostQuestions(store: CampaignStore, branch: string, cursor: HostCursor) {
  return store.rows(`SELECT q.*,s.sequence AS arrival FROM gm_question_arrivals s JOIN gm_questions q USING(question_id)
    WHERE q.branch=? AND s.sequence>? AND (s.sequence>? OR ${pendingQuestion("AND a.sequence<=?")})
    ORDER BY s.sequence LIMIT 9`, branch, cursor.question_after, cursor.history_through, cursor.history_answers_through);
}

export function hostPhases(store: CampaignStore, run: HostRun, now: number, headHash: string, epoch: number) {
  const rows = store.rows(`SELECT a.activity_round_id AS phase_id,'activity' AS phase,a.turn,a.base_hash,a.seats_json,
      a.deadline,a.closed_at AS ended,a.state,a.rowid AS ordinal,NULL AS epoch
    FROM activity_rounds a WHERE a.branch=? AND a.rowid>?
    UNION ALL
    SELECT r.round_id AS phase_id,'decision' AS phase,r.turn,r.base_hash,p.seats_json,
      r.deadline,r.frozen_at AS ended,p.state,r.rowid AS ordinal,r.epoch
    FROM rounds r JOIN round_preparations p USING(round_id) WHERE r.branch=? AND r.rowid>?
    UNION ALL
    SELECT phase_id,'decision',turn,base_hash,'[]',deadline,closed_at,'consultation',rowid,epoch
    FROM political_mail WHERE branch=? AND rowid>?
    ORDER BY turn,phase,ordinal`, run.branch, run.activityAfter, run.branch, run.decisionAfter, run.branch, run.consultationAfter);
  return rows.map(row => {
    const id = String(row.phase_id);
    const isActivity = row.phase === "activity";
    const expected: string[] = JSON.parse(String(row.seats_json));
    const participants = new Set(store.rows(isActivity
      ? "SELECT seat FROM activity_submissions WHERE activity_round_id=?"
      : `SELECT seat FROM submissions WHERE round_id=?
         AND json_extract(decision_json,'$.submission_status')!='offline_default'`, id).map(sub => String(sub.seat)));
    const submitted = expected.filter(seat => participants.has(seat)).length;
    const deadline = String(row.deadline);
    const cutoff = Date.parse(deadline);
    const invalidated = row.state === "void" || (row.ended === null &&
      (row.base_hash !== headHash || (!isActivity && row.epoch !== epoch)));
    const open = row.ended === null && !invalidated;
    const consultation = row.state === "consultation";
    const events = [consultation ? "consultation_opened" : "opened"];
    if (expected.length > 0 && submitted === expected.length) events.push("all_submitted");
    if (cutoff <= (row.ended === null ? now : Date.parse(String(row.ended))) && !invalidated) events.push("cutoff_reached");
    if (row.ended !== null) events.push(consultation ? "consultation_closed" : isActivity ? "closed" : "frozen");
    if (row.state === "committed") events.push("committed");
    if (invalidated) events.push("invalidated");
    return {
      phase_id: id, phase: isActivity ? "activity" as const : "decision" as const, turn: Number(row.turn),
      base_node_hash: String(row.base_hash), deadline, submitted_count: submitted, total_seats: expected.length,
      communication_open: open && cutoff > now, events,
    };
  });
}

export function hostWithdrawals(store: CampaignStore, run: HostRun) {
  return store.rows(`SELECT w.epoch,w.node_hash,n.world_tick,json_extract(n.bundle_json,'$.round_id') AS round_id
    FROM withdrawals w JOIN timeline_nodes n USING(node_hash) WHERE w.branch=? AND w.epoch>? ORDER BY w.epoch`,
  run.branch, run.withdrawalAfter).map(row => ({
    id: "withdrawal/" + row.epoch, kind: "withdrawn", phase_id: String(row.round_id ?? row.node_hash),
    phase: row.round_id ? "decision" as const : "timeline" as const, turn: Number(row.world_tick),
    node_hash: String(row.node_hash),
  }));
}
