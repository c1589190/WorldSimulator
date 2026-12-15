import { uniqueIds } from "../input-validation.js";
import { type GovernmentChange, type Id } from "@worldsim/core";
import type { SeatMessage } from "../contracts.js";
import { AdjudicationDocket } from "../adjudication-docket.js";
import { RuntimeError } from "../visibility.js";
import { CampaignStore, digest } from "../store.js";
import { Communications, audience as bindingAudience } from "../communications.js";
import { actorSeatId } from "../government-seats.js";
import { GovernmentWorkspace, type GovernmentDraftRef, type GovernmentPosition } from "../government-workspace.js";
import { collectOfficeWork } from "../office-work.js";
import { agendaFor, PoliticalWorkspace, type PoliticalSubmission } from "../political-workspace.js";
import type { IdentityAccess } from "../identity/access.js";
import type { CommunicationChannels } from "../communication/channels.js";
import type { BriefingMessages } from "../briefing/messages.js";
import type { SettlementCalendar } from "../settlement/calendar.js";

interface Dependencies {
  readonly mutate: <T>(run: () => T) => T;
  readonly docket: AdjudicationDocket;
  readonly store: CampaignStore;
  readonly communication: Communications;
  readonly politics: PoliticalWorkspace;
  readonly government: GovernmentWorkspace;
  readonly now: () => string;
  readonly notifyWaiters: () => void;
  readonly identityAccess: Pick<IdentityAccess, "host" | "mustHead" | "liveBinding" | "withSeat">;
  readonly communicationChannels: Pick<CommunicationChannels, "politicalWindow">;
  readonly briefingMessages: Pick<BriefingMessages, "currentMessages">;
  readonly settlementCalendar: Pick<SettlementCalendar, "economicWindow">;
}

export class AdministrationAgenda {
  constructor(private readonly deps: Dependencies) {}

  stagePoliticalAgenda(host: string, branch: Id, matter: Id, actors: readonly Id[]) {
    return this.deps.mutate(() => {
      this.deps.identityAccess.host(host);
      uniqueIds(actors);
      const head = this.deps.identityAccess.mustHead(branch);
      const participants = this.deps.docket.participants(branch);
      if (participants && !this.deps.docket.cases(branch).some(row => row.action === "open" && row.matter === matter &&
        this.deps.store.hasAncestor(head.node_hash, row.base_node_hash))) throw new RuntimeError("ERR_SCOPE");
      return actors.map(actor => {
        if (participants && !participants.includes(actorSeatId(actor))) throw new RuntimeError("ERR_SCOPE");
        const docket = agendaFor(head, actor, matter);
        const binding = this.deps.communication.binding(branch, actorSeatId(actor));
        if (!docket || !binding || !this.deps.identityAccess.liveBinding(binding)) throw new RuntimeError("ERR_SCOPE", actor);
        const audience = bindingAudience(binding);
        return this.deps.communication.add({ ...audience, kind: "political", base: head.node_hash, payload: { political: docket },
          series: digest(["political-agenda", branch, audience.participant, matter, docket.fingerprint]) });
      });
    });
  }

  politicalRequests(host: string, branch: Id, matter: Id) {
    this.deps.identityAccess.host(host);
    return this.deps.politics.pending({ ...this.deps.identityAccess.mustHead(branch), branch }, matter);
  }

  savePoliticalIntake(host: string, branch: Id, matter: Id, selected: readonly Id[], previous?: GovernmentDraftRef) {
    return this.deps.mutate(() => {
      this.deps.identityAccess.host(host);
      uniqueIds(selected);
      if (this.deps.communicationChannels.politicalWindow(branch)) throw new RuntimeError("ERR_WORKFLOW");
      const head = this.deps.identityAccess.mustHead(branch);
      const records = this.deps.politics.pending({ ...head, branch }, matter).filter(item =>
        item.state === "pending" && selected.includes(item.record.id)).map(item => item.record);
      if (records.length !== selected.length) throw new RuntimeError("ERR_STALE_DRAFT");
      const state = head.snapshot.politics!;
      const country = state.jurisdictions[state.matters[matter]!.jurisdiction]!.country;
      return this.deps.government.save({ branch }, { country, date: head.sim_date, mode: "procedure", operations: [],
        reason: "登记获准的议事原单", evidence: { status: "verified", source: "seat-political-intake" },
        political: [{ kind: "register_actions", matter, records }] }, this.deps.now(), previous);
    });
  }

  seatPoliticalInbox(token: string) {
    return this.deps.identityAccess.withSeat(token, binding => {
      const target = bindingAudience(binding);
      const active = new Map<string, SeatMessage>();
      const messages = this.deps.briefingMessages.currentMessages(target);
      for (const message of messages) {
        const agenda = message.payload.political;
        if (agenda && !messages.some(next => next.sequence > message.sequence && next.payload.authority?.actor === agenda.actor &&
          next.payload.authority.lost.some(lost => agenda.grants.some(grant => grant.id === lost.id)))) active.set(agenda.id, message);
      }
      return [...active.values()].map(message => ({ message, submissions: this.deps.politics.publishedSubmissions(message) }));
    });
  }

  submitPolitical(token: string, request: PoliticalSubmission) {
    const result = this.deps.identityAccess.withSeat(token, binding => {
      const target = bindingAudience(binding);
      const message = this.deps.briefingMessages.currentMessages(target).find(item => item.message_id === request.message_id);
      if (!message) throw new RuntimeError("ERR_SCOPE");
      const head = { ...this.deps.identityAccess.mustHead(target.branch), branch: target.branch };
      const record = this.deps.politics.submit(head, message, request);
      this.deps.docket.recordUses(head, target.seat, "political", record.id, request.model_source);
      return record;
    });
    this.deps.notifyWaiters();
    return result;
  }

  governmentDrafts(host: string, branch: Id) {
    this.deps.identityAccess.host(host);
    return this.deps.government.list(branch);
  }

  governmentDraft(host: string, reference: Pick<GovernmentDraftRef, "draft_id"> & { version?: number | undefined }) {
    this.deps.identityAccess.host(host);
    return this.deps.government.get(reference);
  }

  loadOfficeWork(branch:Id,country:Id) {
    const head = this.deps.identityAccess.mustHead(branch);
    return collectOfficeWork(this.deps.store,{...head,branch},this.deps.settlementCalendar.economicWindow(head).start,country);
  }

  officeWork(host:string,branch:Id,country:Id) {
    this.deps.identityAccess.host(host);
    return this.loadOfficeWork(branch,country);
  }

  saveOfficeWork(host:string,branch:Id,country:Id,sources:readonly Id[],previous?:GovernmentDraftRef,returnReason?:string) {
    return this.deps.mutate(()=>{
      this.deps.identityAccess.host(host);
      uniqueIds(sources);
      if (!sources.length || this.deps.communicationChannels.politicalWindow(branch)) throw new RuntimeError("ERR_WORKFLOW","请先结束活动和议事收单");
      const {responses}=this.loadOfficeWork(branch,country);
      const political=responses.filter(r=>sources.includes(r.action.response.source)).map(r=>r.action);
      if (political.length!==sources.length) throw new RuntimeError("ERR_STALE_DRAFT","原单已办理、材料或任期已改变");
      if (returnReason!==undefined) {
        if (!returnReason.trim() || political.some(a=>a.response.choice!=="file")) throw new RuntimeError("ERR_INVALID_INPUT","只可退回本人签办的条款");
        for (const action of political) action.response.returned=returnReason.trim();
      }
      return this.deps.government.save({branch},{country,date:this.deps.identityAccess.mustHead(branch).sim_date,mode:"procedure",operations:[],
        evidence:{source:"office-intake",status:"verified"},reason:"按本人原单登记经办、会签与复办安排",political},this.deps.now(),previous);
    });
  }

  saveGovernmentDraft(host: string, position: GovernmentPosition, change: GovernmentChange, previous?: GovernmentDraftRef) {
    return this.deps.mutate(() => {
      this.deps.identityAccess.host(host);
      if (change.political?.some(action=>action.kind==="handle_task"))
        throw new RuntimeError("ERR_SCOPE","经办回复须从本人已交的活动原单选取");
      if (this.deps.docket.config(position.branch) && ["initialize", "correction"].includes(change.mode)) {
        throw new RuntimeError("ERR_WORKFLOW", "政治审签分支的任免须走正式程序");
      }
      return this.deps.government.save(position, change, this.deps.now(), previous);
    });
  }

  cancelGovernmentDraft(host: string, reference: GovernmentDraftRef) {
    return this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      return this.deps.government.cancel(reference);
    });
  }
}
