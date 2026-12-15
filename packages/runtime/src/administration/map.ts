import { savePeriod } from "../node-archive.js";
import { type Id, type MapEditChange } from "@worldsim/core";
import { formationView, type FormationQuery } from "../formation-projection.js";
import type { FormationChange, FormationExportQuery } from "../formation-schema.js";
import { exportFormations, previousFormationReceipt, publishFormations, reviewFormations } from "../formation-workspace.js";
import { RuntimeError } from "../visibility.js";
import { CampaignStore, digest, type Row } from "../store.js";
import { Communications } from "../communications.js";
import { MapWorkspace, type MapApprovalContext, type MapDraftRef, type MapPosition } from "../map-workspace.js";
import type { IdentityAccess } from "../identity/access.js";
import type { SettlementSources } from "../settlement/sources.js";
import type { DecisionPreparation } from "../decision/preparation.js";
import type { SettlementCalendar } from "../settlement/calendar.js";
import type { HistoryHandover } from "../history/handover.js";
import type { QueryEconomy } from "../query/economy.js";
import type { HistoryLedger } from "../history/ledger.js";
import type { CommunicationChannels } from "../communication/channels.js";

interface Dependencies {
  readonly mapWorkspace: MapWorkspace;
  readonly store: CampaignStore;
  readonly now: () => string;
  readonly mutate: <T>(run: () => T) => T;
  readonly communication: Communications;
  readonly identityAccess: Pick<IdentityAccess, "host" | "mustHead">;
  readonly settlementSources: Pick<SettlementSources, "plan" | "decodePreparation">;
  readonly decisionPreparation: Pick<DecisionPreparation, "voidPlan" | "createRoundDrafts">;
  readonly settlementCalendar: Pick<SettlementCalendar, "economicWindow">;
  readonly historyHandover: Pick<HistoryHandover, "carry">;
  readonly queryEconomy: Pick<QueryEconomy, "ledgerContext">;
  readonly historyLedger: Pick<HistoryLedger, "readAncestor">;
  readonly communicationChannels: Pick<CommunicationChannels, "politicalWindow">;
}

export class AdministrationMap {
  constructor(private readonly deps: Dependencies) {}

  mapImage(host: string, position: Parameters<MapWorkspace["image"]>[0]) {
    this.deps.identityAccess.host(host);
    return this.deps.mapWorkspace.image(position);
  }

  mapSummary(host: string, position: Parameters<MapWorkspace["summary"]>[0]) {
    return this.deps.store.transaction(() => { this.deps.identityAccess.host(host); return this.deps.mapWorkspace.summary(position); });
  }

  queryMapRegion(host: string, position: Parameters<MapWorkspace["query"]>[0]) {
    return this.deps.store.transaction(() => { this.deps.identityAccess.host(host); return this.deps.mapWorkspace.query(position); });
  }

  auditMap(host: string, position: Parameters<MapWorkspace["audit"]>[0]) {
    return this.deps.store.transaction(() => { this.deps.identityAccess.host(host); return this.deps.mapWorkspace.audit(position); });
  }

  findMapPath(host: string, position: Parameters<MapWorkspace["find"]>[0]) {
    return this.deps.store.transaction(() => { this.deps.identityAccess.host(host); return this.deps.mapWorkspace.find(position); });
  }

  queryMapInfrastructure(host: string, position: Parameters<MapWorkspace["infrastructure"]>[0]) {
    return this.deps.store.transaction(() => { this.deps.identityAccess.host(host); return this.deps.mapWorkspace.infrastructure(position); });
  }

  mapDrafts(host: string, branch: Id, limit = 30, cursor?: string) {
    return this.deps.store.transaction(() => { this.deps.identityAccess.host(host); return this.deps.mapWorkspace.list(branch, limit, cursor); });
  }

  mapDraft(host: string, reference: Parameters<MapWorkspace["get"]>[0]) {
    this.deps.identityAccess.host(host);
    return this.deps.mapWorkspace.get(reference);
  }

  saveMapDraft(host: string, position: MapPosition, change: MapEditChange, previous?: MapDraftRef) {
    return this.deps.store.transaction(() => { this.deps.identityAccess.host(host); return this.deps.mapWorkspace.save(position, change, this.deps.now(), previous); });
  }

  cancelMapDraft(host: string, reference: MapDraftRef) {
    return this.deps.store.transaction(() => { this.deps.identityAccess.host(host); return this.deps.mapWorkspace.cancel(reference); });
  }

  mapApprovalContext(branch: Id, plan: Row | undefined): MapApprovalContext {
    const branchRow = this.deps.store.row("SELECT epoch FROM branches WHERE branch=?", branch);
    if (!branchRow) throw new RuntimeError("ERR_SCOPE");
    return { epoch: Number(branchRow.epoch), plan: plan ? {
      round_id: String(plan.round_id), state: String(plan.state),
      collected: Number(this.deps.store.row("SELECT COUNT(*) AS total FROM submissions WHERE round_id=?", String(plan.round_id))!.total),
    } : null };
  }

  previewMapChange(host: string, reference: MapDraftRef) {
    return this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      const draft = this.deps.mapWorkspace.get(reference);
      return this.deps.mapWorkspace.preview(draft, this.mapApprovalContext(draft.branch, this.deps.settlementSources.plan(draft.branch))).preview;
    });
  }

  commitMapChange(host: string, reference: MapDraftRef, approval: string) {
    return this.deps.mutate(() => {
      this.deps.identityAccess.host(host);
      const committed = this.deps.mapWorkspace.committed(reference, approval);
      if (committed) return committed;
      const draft = this.deps.mapWorkspace.get(reference);
      const plan = this.deps.settlementSources.plan(draft.branch);
      const context = this.mapApprovalContext(draft.branch, plan);
      const { preview, next } = this.deps.mapWorkspace.preview(draft, context);
      if (!next || preview.digest !== approval) {
        throw new RuntimeError("ERR_STALE_DRAFT", preview.blockers[0]?.message ?? "地图变更的预览依据已改变");
      }
      if (plan) this.deps.decisionPreparation.voidPlan(plan);
      const base = this.deps.identityAccess.mustHead(draft.branch);
      const period = this.deps.settlementCalendar.economicWindow(base);
      const receipt = this.deps.mapWorkspace.publish(next, draft, preview, context, this.deps.now());
      savePeriod(this.deps.store, next.node_hash, period);
      this.deps.historyHandover.carry(base, draft.branch, next.node_hash, undefined, preview.topology_delta);
      return receipt;
    });
  }

  exportMapOverlay(host: string, position: Parameters<MapWorkspace["export"]>[0]) {
    return this.deps.store.transaction(() => { this.deps.identityAccess.host(host); return this.deps.mapWorkspace.export(position); });
  }

  queryFormations(token: string, query: FormationQuery) {
    return this.deps.store.transaction(() => {
      const access = this.deps.queryEconomy.ledgerContext(token, query.branch, query.node_hash);
      const settings = this.deps.store.settings(query.branch);
      if (access.role === "spectator" && !settings.spectators_enabled) throw new RuntimeError("ERR_SCOPE");
      const prior = query.compare_node_hash ? this.deps.queryEconomy.ledgerContext(token, query.branch, query.compare_node_hash) : undefined;
      return formationView(access, query, settings.measurements?.good_units, prior);
    });
  }

  exportFormations(host: string, query: FormationExportQuery) {
    return this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      const node = query.node_hash ? this.deps.historyLedger.readAncestor(query.branch, query.node_hash) : this.deps.identityAccess.mustHead(query.branch);
      return exportFormations(node, query);
    });
  }

  formationReview(change: FormationChange) {
    const base = this.deps.identityAccess.mustHead(change.branch);
    const plan = this.deps.settlementSources.plan(change.branch);
    if ((plan && plan.state !== "preparing") || this.deps.communicationChannels.politicalWindow(change.branch) ||
      this.deps.store.row("SELECT 1 FROM activity_rounds WHERE branch=? AND state='open'", change.branch)) {
      throw new RuntimeError("ERR_WORKFLOW", "仅可在轮次间或锁定前校订编制");
    }
    return { base, plan, review: reviewFormations(base, change, this.mapApprovalContext(change.branch, plan)) };
  }

  previewFormationChange(host: string, change: FormationChange) {
    return this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      return this.formationReview(change).review.preview;
    });
  }

  commitFormationChange(host: string, change: FormationChange, approval: string) {
    return this.deps.mutate(() => {
      this.deps.identityAccess.host(host);
      const previous = previousFormationReceipt(this.deps.store, change, approval);
      if (previous) return previous;
      const { base, plan, review } = this.formationReview(change);
      const receipt = publishFormations(this.deps.store, base, change, approval, review, this.deps.now());
      if (receipt.unchanged) return receipt;
      savePeriod(this.deps.store, receipt.node_hash, this.deps.settlementCalendar.economicWindow(base));
      this.deps.historyHandover.carry(base, change.branch, receipt.node_hash);
      if (plan) {
        const id = String(plan.round_id);
        this.deps.store.run("UPDATE round_preparations SET base_hash=? WHERE round_id=?", receipt.node_hash, id);
        this.deps.communication.invalidate("round_id=?", id);
        this.deps.decisionPreparation.createRoundDrafts(this.deps.settlementSources.decodePreparation(this.deps.settlementSources.plan(change.branch)!));
      }
      return receipt;
    });
  }
}
