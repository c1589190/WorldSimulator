import { uniqueIds } from "../input-validation.js";
import { readHandover } from "../independent-node.js";
import { clearTrials, savePeriod } from "../node-archive.js";
import { applyOpeningAmendment, canonicalizeJson, type CanonicalWorldSnapshot, type OpeningAmendment, type Id } from "@worldsim/core";
import type { RoundPreparation } from "../contracts.js";
import { AdjudicationDocket } from "../adjudication-docket.js";
import { RuntimeError } from "../visibility.js";
import { CampaignStore, digest, newToken, type Row } from "../store.js";
import { Communications, audience as bindingAudience } from "../communications.js";
import { actorFromSeat } from "../government-seats.js";
import { json } from "../runtime-json.js";
import type { IdentityAccess } from "../identity/access.js";
import type { BriefingBuilder } from "../briefing/builder.js";
import type { SettlementSources } from "../settlement/sources.js";
import type { CommunicationChannels } from "../communication/channels.js";
import type { AdjudicationWorkflow } from "../adjudication/review.js";
import type { SettlementCalendar } from "../settlement/calendar.js";
import type { HistoryHandover } from "../history/handover.js";

interface Dependencies {
  readonly store: CampaignStore;
  readonly communication: Communications;
  readonly mutate: <T>(run: () => T) => T;
  readonly docket: AdjudicationDocket;
  readonly now: () => string;
  readonly notifyWaiters: () => void;
  readonly identityAccess: Pick<IdentityAccess, "liveBinding" | "host" | "mustHead">;
  readonly briefingBuilder: Pick<BriefingBuilder, "packet">;
  readonly settlementSources: Pick<SettlementSources, "plan" | "decodePreparation">;
  readonly communicationChannels: Pick<CommunicationChannels, "politicalWindow">;
  readonly adjudicationWorkflow: Pick<AdjudicationWorkflow, "regionalCycle">;
  readonly settlementCalendar: Pick<SettlementCalendar, "economicWindow">;
  readonly historyHandover: Pick<HistoryHandover, "carry">;
}

export class DecisionPreparation {
  constructor(private readonly deps: Dependencies) {}

  createRoundDrafts(plan: RoundPreparation): void {
    const base = this.deps.store.lookupNode(plan.base_node_hash)!;
    for (const seat of plan.seats) {
      const binding = this.deps.communication.binding(plan.branch, seat);
      if (!binding || !this.deps.identityAccess.liveBinding(binding)) continue;
      const target = bindingAudience(binding);
      const packet = this.deps.briefingBuilder.packet(base, { branch: plan.branch, turn: plan.turn,
        round_id: plan.round_id, base_node_hash: base.node_hash }, seat);
      const existing = this.deps.store.row(`SELECT 1 AS present FROM delivery_drafts WHERE round_id=? AND base_hash=?
        AND seat=? AND participant=? AND scope_digest=? AND binding_epoch=? AND kind='briefing'
        AND state IN ('draft','approved','delivered')`, plan.round_id, base.node_hash, seat, target.participant,
      this.deps.communication.scope(seat, plan.branch), Number(binding.session_epoch));
      if (!existing) {
        this.deps.communication.add({ ...target, kind: "briefing", base: base.node_hash, round: plan.round_id, payload: { packet } });
      }
    }
  }

  prepareRound(host: string, branch: Id, seats?: readonly Id[], baseHash?: string): RoundPreparation {
    return this.deps.mutate(() => {
      this.deps.identityAccess.host(host);
      const base = this.deps.identityAccess.mustHead(branch);
      if (readHandover(this.deps.store, base)?.requires_review && !this.deps.docket.config(branch)?.confirmed) {
        throw new RuntimeError("ERR_REVIEW_REQUIRED", "请由新主持确认本期席位和审签规则");
      }
      if (baseHash !== undefined && baseHash !== base.node_hash) throw new RuntimeError("ERR_STALE_ROUND");
      const active = this.deps.settlementSources.plan(branch);
      if (active || this.deps.communicationChannels.politicalWindow(branch)) throw new RuntimeError("ERR_WORKFLOW");
      const allocation = this.deps.adjudicationWorkflow.regionalCycle(branch,base);
      const configured = this.deps.store.settings(branch).seats.filter(seat =>
        (seat.tier === 2 || allocation?.active.includes(seat.seat_id)) && !actorFromSeat(base, seat.seat_id)).map(seat => seat.seat_id);
      const participants = this.deps.docket.participants(branch);
      const selected = seats ?? configured.filter(seat => !participants || participants.includes(seat));
      if (participants && selected.some(seat => !participants.includes(seat))) throw new RuntimeError("ERR_SCOPE");
      uniqueIds(selected);
      if (!selected.every(seat => configured.includes(seat))) throw new RuntimeError("ERR_SCOPE");
      if (allocation?.request.enabled) {
        if (configured.some(seat => (!participants || participants.includes(seat)) && !selected.includes(seat))) {
          throw new RuntimeError("ERR_SCOPE","不可跳过固定收单席或当期已选代表");
        }
        const activity = this.deps.store.row("SELECT seats_json FROM activity_rounds WHERE branch=? AND base_hash=? AND state='closed' ORDER BY rowid DESC LIMIT 1",branch,base.node_hash);
        if (!activity || allocation.active.some(seat => !json<string[]>(activity,"seats_json").includes(seat))) {
          throw new RuntimeError("ERR_WORKFLOW","先完成本基点的地方交流");
        }
      }
      const id = digest(["preparation", branch, base.node_hash, newToken()]);
      const epoch = this.deps.store.row("SELECT epoch FROM branches WHERE branch=?", branch)!.epoch;
      this.deps.store.run("INSERT INTO round_preparations VALUES(?,?,?,?,'preparing',?,?)", id, branch, base.node_hash,
        Number(epoch), canonicalizeJson(selected), this.deps.now());
      const result = this.deps.settlementSources.decodePreparation(this.deps.settlementSources.plan(branch)!);
      this.createRoundDrafts(result);
      return result;
    });
  }

  lockRoundBase(host: string, roundId: Id): RoundPreparation {
    return this.deps.mutate(() => {
      this.deps.identityAccess.host(host);
      const row = this.deps.store.row("SELECT * FROM round_preparations WHERE round_id=?", roundId);
      if (!row || (row.state !== "preparing" && row.state !== "locked") ||
        this.deps.identityAccess.mustHead(String(row.branch)).node_hash !== row.base_hash) throw new RuntimeError("ERR_STALE_ROUND");
      this.deps.store.run("UPDATE round_preparations SET state='locked' WHERE round_id=?", roundId);
      const result = this.deps.settlementSources.decodePreparation({ ...row, state: "locked" });
      this.createRoundDrafts(result);
      return result;
    });
  }

  voidPlan(row: Row): void {
    const id = String(row.round_id);
    this.deps.store.run("UPDATE round_preparations SET state='void' WHERE round_id=?", id);
    clearTrials(this.deps.store, id);
    this.deps.communication.invalidate("round_id=?", id);
    for (const message of this.deps.communication.messages(String(row.branch))) {
      if (message.round_id === id && message.kind === "briefing") this.deps.communication.correct(message);
    }
  }

  cancelRoundPlan(host: string, roundId: Id): void {
    this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      const row = this.deps.store.row("SELECT * FROM round_preparations WHERE round_id=?", roundId);
      if (!row || row.state === "committed") throw new RuntimeError("ERR_STALE_ROUND");
      if (row.state === "void") return;
      this.voidPlan(row);
      this.deps.store.run("UPDATE branches SET epoch=epoch+1 WHERE branch=?", String(row.branch));
    });
    this.deps.notifyWaiters();
  }

  private amendment(roundId: string, change: OpeningAmendment) {
    const plan = this.deps.store.row("SELECT * FROM round_preparations WHERE round_id=? AND state='preparing'", roundId);
    if (!plan) throw new RuntimeError("ERR_STALE_ROUND");
    const branch = String(plan.branch);
    const base = this.deps.identityAccess.mustHead(branch);
    if (base.node_hash !== plan.base_hash) throw new RuntimeError("ERR_STALE_ROUND");
    let snapshot: CanonicalWorldSnapshot;
    try { snapshot = applyOpeningAmendment(base.snapshot, change); }
    catch (error) { throw new RuntimeError("ERR_INVALID_INPUT", error instanceof Error ? error.message : undefined); }
    return { branch, base, snapshot, stateHash: digest(snapshot),
      approval: digest([change.kind === "inventory" ? "inventory-amendment" : change.kind === "exchange_rate" ? "fx-amendment" :
        change.kind === "industry_spinout" ? "industry-spinout-amendment" : "dynamic-economy-amendment",
        roundId, base.node_hash, change, digest(snapshot)]) };
  }

  previewPreparationAmendment(host: string, roundId: Id, change: OpeningAmendment) {
    this.deps.identityAccess.host(host);
    const review = this.amendment(roundId, change);
    return { digest: review.approval, base_node_hash: review.base.node_hash, state_hash: review.stateHash,
      turn: review.base.snapshot.tick, sim_date: review.base.sim_date, change };
  }

  commitPreparationAmendment(host: string, roundId: Id, change: OpeningAmendment, approval: string): RoundPreparation {
    return this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      const prior = this.deps.store.row(`SELECT node_hash,branch FROM timeline_nodes WHERE bundle_digest=?
        AND node_hash IN (SELECT node_hash FROM preparation_amendments)`, approval);
      if (prior) {
        const plan = this.deps.settlementSources.plan(String(prior.branch));
        if (plan?.round_id === roundId && plan.base_hash === prior.node_hash) return this.deps.settlementSources.decodePreparation(plan);
        throw new RuntimeError("ERR_STALE_ROUND");
      }
      const review = this.amendment(roundId, change);
      if (approval !== review.approval) throw new RuntimeError("ERR_STALE_DRAFT");
      const hash = digest([review.branch, review.base.node_hash, review.base.sim_date, review.stateHash, approval]);
      this.deps.store.run(`INSERT INTO timeline_nodes(node_hash,branch,parent_hash,world_tick,sim_date,state_hash,snapshot_json,
        bundle_digest,created_at) VALUES(?,?,?,?,?,?,?,?,?)`, hash, review.branch, review.base.node_hash, review.snapshot.tick,
      review.base.sim_date, review.stateHash, canonicalizeJson(review.snapshot), approval, this.deps.now());
      savePeriod(this.deps.store, hash, this.deps.settlementCalendar.economicWindow(review.base));
      this.deps.historyHandover.carry(review.base, review.branch, hash);
      this.deps.store.run("INSERT INTO preparation_amendments VALUES(?,?)", hash, canonicalizeJson(change));
      this.deps.store.run("UPDATE branches SET head_hash=? WHERE branch=?", hash, review.branch);
      this.deps.store.run("UPDATE round_preparations SET base_hash=? WHERE round_id=?", hash, roundId);
      this.deps.communication.invalidate("round_id=?", roundId);
      const plan = this.deps.settlementSources.decodePreparation(this.deps.settlementSources.plan(review.branch)!);
      this.createRoundDrafts(plan);
      return plan;
    });
  }
}
