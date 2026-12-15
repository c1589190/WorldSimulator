import { savePeriod } from "../node-archive.js";
import { canonicalizeJson } from "@worldsim/core";
import type { TimelineNode } from "../contracts.js";
import { AdjudicationDocket } from "../adjudication-docket.js";
import { RuntimeError } from "../visibility.js";
import { CampaignStore, digest } from "../store.js";
import { Communications, audience as bindingAudience } from "../communications.js";
import { actorSeatId, politicalSeats, representedGrants } from "../government-seats.js";
import { GovernmentWorkspace, type GovernmentDraftRef } from "../government-workspace.js";
import { PoliticalWorkspace } from "../political-workspace.js";
import type { IdentityAccess } from "../identity/access.js";
import type { AdministrationAgenda } from "./agenda.js";
import type { SettlementCalendar } from "../settlement/calendar.js";
import type { SettlementSources } from "../settlement/sources.js";
import type { DecisionPreparation } from "../decision/preparation.js";
import type { HistoryHandover } from "../history/handover.js";
import type { BriefingBuilder } from "../briefing/builder.js";

interface Dependencies {
  readonly government: GovernmentWorkspace;
  readonly docket: AdjudicationDocket;
  readonly politics: PoliticalWorkspace;
  readonly store: CampaignStore;
  readonly mutate: <T>(run: () => T) => T;
  readonly now: () => string;
  readonly communication: Communications;
  readonly identityAccess: Pick<IdentityAccess, "mustHead" | "host" | "liveBinding">;
  readonly administrationAgenda: Pick<AdministrationAgenda, "loadOfficeWork">;
  readonly settlementCalendar: Pick<SettlementCalendar, "economicWindow">;
  readonly settlementSources: Pick<SettlementSources, "plan">;
  readonly decisionPreparation: Pick<DecisionPreparation, "voidPlan">;
  readonly historyHandover: Pick<HistoryHandover, "carry">;
  readonly briefingBuilder: Pick<BriefingBuilder, "governmentDisclosure">;
}

export class AdministrationGovernment {
  constructor(private readonly deps: Dependencies) {}

  governmentPreview(reference: GovernmentDraftRef) {
    const draft = this.deps.government.get(reference);
    if (this.deps.docket.config(draft.branch) && ["initialize", "correction"].includes(draft.change.mode)) {
      throw new RuntimeError("ERR_WORKFLOW", "政治审签分支的任免须走正式程序");
    }
    const head = this.deps.identityAccess.mustHead(draft.branch);
    const filings=draft.change.political?.filter(a=>a.kind==="handle_task");
    if (filings?.length) {
      const {responses}=this.deps.administrationAgenda.loadOfficeWork(draft.branch,draft.change.country);
      if (filings.some(action=>{
        const {returned:_,...response}=action.response;
        return !responses.some(r=>digest(r.action)===digest({...action,response}));
      }))
        throw new RuntimeError("ERR_STALE_DRAFT","原经办任期、材料或原单已失效");
    }
    if (this.deps.docket.config(draft.branch)) {
      for (const action of draft.change.political ?? []) {
        if (action.kind !== "register_actions") continue;
        const requests = this.deps.politics.pending({ ...head, branch: draft.branch }, action.matter);
        if (!action.records.length || action.records.some(record => !requests.some(row =>
          row.state === "pending" && digest(record) === digest(row.record)))) {
          throw new RuntimeError("ERR_SCOPE", "议事登记须逐条引用本分支已实收的政治原单");
        }
      }
    }
    const window = this.deps.settlementCalendar.economicWindow(head);
    const plan = this.deps.settlementSources.plan(draft.branch);
    const round = this.deps.store.currentRound(draft.branch);
    const intake = plan ? { id: String(plan.round_id), state: round?.frozen_at ? "frozen" : String(plan.state),
      receipts: Number(this.deps.store.row("SELECT COUNT(*) AS total FROM submissions WHERE round_id=?", String(plan.round_id))!.total) } : undefined;
    return this.deps.government.preview(reference, window.end, window.start, window.version, intake);
  }

  previewGovernmentChange(host: string, reference: GovernmentDraftRef) {
    return this.deps.store.transaction(() => { this.deps.identityAccess.host(host); return this.governmentPreview(reference).preview; });
  }

  commitGovernmentChange(host: string, reference: GovernmentDraftRef, approval: string): TimelineNode {
    return this.deps.mutate(() => {
      this.deps.identityAccess.host(host);
      const previous = this.deps.government.committed(reference, approval);
      if (previous) return previous;
      const { preview, head, after } = this.governmentPreview(reference);
      if (!after || preview.digest !== approval) {
        const detail = preview.blockers.map(item => item.path + " " + item.message).join("，");
        throw new RuntimeError("ERR_STALE_DRAFT", detail || "政府变更的预览依据已改变");
      }
      const branch = after.branch;
      const plan = this.deps.settlementSources.plan(branch);
      if (plan) this.deps.decisionPreparation.voidPlan(plan);
      this.deps.government.publish(reference, after, approval, this.deps.now());
      savePeriod(this.deps.store, after.node_hash, this.deps.settlementCalendar.economicWindow(head));
      this.deps.historyHandover.carry(head, branch, after.node_hash);
      const country = preview.draft.change.country;
      const oldSeats = politicalSeats(head).filter(item => item.country === country);
      const newSeats = politicalSeats(after).filter(item => item.country === country);
      for (const actor of Object.values(after.snapshot.politics?.actors ?? {})) {
        const binding = this.deps.communication.binding(branch, actorSeatId(actor.id));
        if (!binding || !this.deps.identityAccess.liveBinding(binding)) continue;
        const before = representedGrants(head, actor.id);
        const current = representedGrants(after, actor.id);
        const gained = current.filter(grant => !before.some(previous => previous.id === grant.id));
        const lost = before.filter(grant => !current.some(next => next.id === grant.id));
        if (gained.length || lost.length) {
          this.deps.communication.invalidate("branch=? AND seat=? AND kind='political'", branch, actorSeatId(actor.id));
          this.deps.communication.add({ ...bindingAudience(binding), kind: "authority", base: after.node_hash,
            payload: { authority: { actor: actor.id, date: after.sim_date, gained, lost } } });
        }
      }
      const former = head.snapshot.government?.countries[country] ?? null;
      const incumbent = after.snapshot.government?.countries[country] ?? null;
      const governmentChanged = canonicalizeJson(former) !== canonicalizeJson(incumbent);
      const knownSeats = new Set(governmentChanged ? oldSeats.map(item => item.seat.seat_id) : []);
      if (head.snapshot.government?.identity_policy !== after.snapshot.government?.identity_policy) {
        for (const seat of this.deps.store.settings(head).seats) knownSeats.add(seat.seat_id);
      }
      for (const seat of incumbent?.legacy_seats ?? []) {
        if (!former?.legacy_seats.includes(seat)) knownSeats.add(seat);
      }
      for (const seat of knownSeats) {
        const binding = this.deps.communication.binding(branch, seat);
        if (!binding) continue;
        const target = bindingAudience(binding);
        const still = newSeats.find(item => item.seat.seat_id === seat && item.appointment === binding.political_appointment);
        if (still && this.deps.identityAccess.liveBinding(binding)) {
          this.deps.communication.add({ ...target, kind: "government", base: after.node_hash,
            payload: { government: this.deps.briefingBuilder.governmentDisclosure(after, still) } });
        } else {
          this.deps.communication.invalidate("branch=? AND seat=? AND kind!='correction'", branch, seat);
          for (const notice of this.deps.communication.known(target)) {
            if (notice.message.kind === "briefing" || notice.message.kind === "government") {
              this.deps.communication.correct(notice.message);
              break;
            }
          }
        }
      }
      return after;
    });
  }
}
