import { WaitTriggers } from "../wait-triggers.js";
import { readHandover } from "../independent-node.js";
import { canonicalizeJson, type Id } from "@worldsim/core";
import type { TimelineNode } from "../contracts.js";
import { regionalStatus, decideRegions, regionalNotice, type RegionalRequest } from "../regions.js";
import { AdjudicationDocket, summarizeConfig, type ConfigureAdjudication, type RouteCase } from "../adjudication-docket.js";
import { AdjudicationReview, type PrepareChecklist, type ConfirmChecklist, type ReviewTurn } from "../adjudication-review.js";
import { RuntimeError } from "../visibility.js";
import { CampaignStore, digest } from "../store.js";
import { type HostEventResult } from "../host-events.js";
import { Communications, audience as bindingAudience } from "../communications.js";
import type { IdentityAccess } from "../identity/access.js";
import type { SettlementSources } from "../settlement/sources.js";
import type { SettlementContext } from "../settlement/context.js";
import type { AdministrationAgenda } from "../administration/agenda.js";
import type { CommunicationChannels } from "../communication/channels.js";

interface Dependencies {
  readonly docket: AdjudicationDocket;
  readonly store: CampaignStore;
  readonly mutate: <T>(run: () => T) => T;
  readonly now: () => string;
  readonly communication: Communications;
  readonly review: AdjudicationReview;
  readonly waitWithTrigger: WaitTriggers["wait"];
  readonly closed: () => boolean;
  readonly identityAccess: Pick<IdentityAccess, "mustHead" | "host">;
  readonly settlementSources: Pick<SettlementSources, "round" | "preparation">;
  readonly settlementContext: Pick<SettlementContext, "frozen" | "contextHash" | "commandContext">;
  readonly administrationAgenda: Pick<AdministrationAgenda, "loadOfficeWork">;
  readonly communicationChannels: Pick<CommunicationChannels, "politicalWindow">;
}

export class AdjudicationWorkflow {
  constructor(private readonly deps: Dependencies) {}

  adjudicationHead(branch: Id) {
    return { ...this.deps.identityAccess.mustHead(branch), branch };
  }

  adjudicationSkills(host:string,branch:Id) {
    this.deps.identityAccess.host(host);
    const config=this.deps.docket.config(branch);
    if (!config?.confirmed) throw new RuntimeError("ERR_WORKFLOW","当前分支未确认规程");
    return config.skills;
  }

  reviewContext(branch: Id) {
    const round = this.deps.settlementSources.round(branch);
    if (!this.deps.docket.config(branch)?.confirmed || !round.frozen_at) throw new RuntimeError("ERR_WORKFLOW");
    const round_id = String(round.round_id);
    return { round_id, head: this.adjudicationHead(branch), submissions: this.deps.settlementContext.frozen(round),
      context_hash: this.deps.settlementContext.contextHash(branch, this.deps.settlementContext.commandContext(branch, round_id)) };
  }

  regionalCycle(branch: Id, head: TimelineNode) {
    if (!this.deps.store.settings({ ...head, branch }).regions) return null;
    const current = this.deps.store.currentRegion(branch,head.node_hash);
    if (!current && this.deps.store.priorRegion(head.node_hash)?.request.enabled !== false) {
      throw new RuntimeError("ERR_REVIEW_REQUIRED","请在活动前核准大区名单和代管范围");
    }
    return current;
  }

  confirmRegionalPlan(host: string, request: RegionalRequest) {
    return this.deps.mutate(() => {
      this.deps.identityAccess.host(host);
      const { branch } = request;
      const head = this.adjudicationHead(branch);
      if (this.deps.store.settings(head).identity_policy === "person") throw new RuntimeError("ERR_SCOPE","具名分支须按人物和有效任期登记委托");
      const plan = decideRegions(this.deps.store,head,request,this.deps.now());
      if (this.deps.store.currentRegion(branch,head.node_hash)) return plan;
      const config = this.deps.docket.config(branch);
      const previous = this.deps.store.priorRegion(head.node_hash);
      if (config && !config.confirmed) throw new RuntimeError("ERR_REVIEW_REQUIRED");
      for (const id of plan.active) {
        if (!this.deps.communication.binding(branch,id) ||
          (config && !config.participants.some(p => p.seat_id === id))) throw new RuntimeError("ERR_SCOPE","代表尚未绑定或未进入主持名册");
      }
      this.deps.store.run("INSERT INTO regional_plans VALUES(?,?,?,NULL)",branch,head.node_hash,canonicalizeJson(plan));
      for (const seat of new Set([...previous?.active ?? [],...plan.active])) {
        const tasks = regionalNotice(plan,seat);
        if (digest(tasks) === digest(regionalNotice(previous,seat)) && head.branch === this.deps.identityAccess.mustHead(branch).branch) continue;
        this.deps.communication.invalidate("branch=? AND seat=? AND kind IN ('invitation','handover','briefing')",branch,seat);
        const binding = this.deps.communication.binding(branch,seat);
        if (binding && tasks.length) {
          this.deps.communication.add({ ...bindingAudience(binding),kind:"handover",base:head.node_hash,
            payload:{ note: "本期承接事项 " + tasks.map(t=>t.task).join("、") } });
        }
      }
      return plan;
    });
  }

  configureAdjudication(host: string, input: ConfigureAdjudication) {
    return this.deps.mutate(() => {
      this.deps.identityAccess.host(host);
      const head = this.adjudicationHead(input.branch);
      const confirmed = this.deps.docket.config(input.branch)?.confirmed;
      const summary = this.deps.docket.configure(head, input);
      if (input.confirmed && !confirmed) {
        const prior = readHandover(this.deps.store, head);
        for (const item of prior?.cases ?? []) {
          const record = { ...item, branch: input.branch, base_node_hash: head.node_hash };
          if ((item.action === "refer" || item.action === "defer") && item.assignee && item.revisit &&
              input.participants.some(p => p.seat_id === item.assignee)) {
            const binding = this.deps.communication.binding(input.branch, item.assignee);
            if (binding) {
              const audience = bindingAudience(binding);
              const draft = this.deps.communication.add({ ...audience, base: head.node_hash, kind: "narrative",
                payload: { case_notice: { case_id: item.case_id, version: item.version, action: item.action, revisit: item.revisit },
                  note: "移交未结公务 " + item.case_id + "，复核条件 " + item.revisit } });
              record.draft_id = draft.draft_id;
              record.participant_id = audience.participant;
            }
          }
          this.deps.store.run("INSERT INTO adjudication_cases VALUES(?,?,?,?,?)", input.branch, item.case_id, item.version,
            canonicalizeJson(record), digest(record));
        }
      }
      return summary;
    });
  }

  routeCase(host: string, input: RouteCase) {
    return this.deps.mutate(() => {
      this.deps.identityAccess.host(host);
      return this.deps.docket.route(this.adjudicationHead(input.branch), input);
    });
  }

  routeCases(host:string,branch:string,items:readonly Omit<RouteCase,"branch">[]) {
    return this.deps.mutate(()=>{
      this.deps.identityAccess.host(host);
      if (!items.length || items.length>100 || new Set(items.map(r=>r.case_id)).size!==items.length)
        throw new RuntimeError("ERR_INVALID_INPUT","每批须有 1 至 100 件且案件不得重复");
      const head=this.adjudicationHead(branch);
      const advances=new Map<string,number>();
      // 操作者只填分流前读到的版本。先合并再续办时，目标版本随已成功的合并逐项前进。
      return items.map(entry=>{
        const next=this.deps.docket.route(head,{...entry,branch,version:entry.version+(advances.get(entry.case_id)??0)});
        if(entry.action==="link" && entry.target_case_id) {
          const key=entry.target_case_id;
          advances.set(key,(advances.get(key)??0)+1);
        }
        return {case_id:next.case_id,version:next.version,action:next.action,draft_id:next.draft_id};
      });
    });
  }

  prepareChecklist(host: string, input: PrepareChecklist) {
    return this.deps.mutate(() => {
      this.deps.identityAccess.host(host);
      return this.deps.review.prepare(this.reviewContext(input.branch), input);
    });
  }

  confirmChecklist(host: string, input: ConfirmChecklist) {
    return this.deps.mutate(() => {
      this.deps.identityAccess.host(host);
      return this.deps.review.confirm(this.reviewContext(input.branch), input);
    });
  }

  reviewTurn(host: string, input: ReviewTurn) {
    return this.deps.mutate(() => {
      this.deps.identityAccess.host(host);
      return this.deps.review.decide(this.reviewContext(input.branch), input);
    });
  }

  currentAdjudication(host: string, branch: Id) {
    this.deps.identityAccess.host(host);
    const head = this.adjudicationHead(branch);
    const config = this.deps.docket.config(branch);
    const preparation = this.deps.settlementSources.preparation(host, branch);
    const round = preparation?.state === "frozen" && config?.confirmed ? this.reviewContext(branch) : null;
    const review = round ? this.deps.review.current(round) : null;
    const pending = this.deps.store.rows(`SELECT draft_id,version,digest,state,kind,seat FROM delivery_drafts
      WHERE branch=? AND state IN ('approved','draft') ORDER BY rowid`, branch);
    const regional = regionalStatus(this.deps.store, head);
    const countries=new Set(Object.values(head.snapshot.politics?.matters??{}).flatMap(m=>
      m.implementation?.tasks.some(t=>t.stage!=="together" && t.filing)
        ? [head.snapshot.politics!.jurisdictions[m.jurisdiction]!.country] : []));
    const office_work=[...countries].flatMap(country=>{
      const {responses}=this.deps.administrationAgenda.loadOfficeWork(branch,country);
      return responses.length ? [{country,sources:responses.map(row=>row.action.response.source)}] : [];
    });
    const state = { node_hash: head.node_hash, preparation, pending, ...(regional && { regional }),office_work,
      config: config ? summarizeConfig(config) : null, ...this.deps.docket.evidence(head),
      checklists: round ? this.deps.review.checklists(round, review) : [], review };
    return { ...state, revision: digest(state) };
  }

  adjudicationStatus(host: string, branch: Id) {
    return this.deps.store.transaction(() => this.currentAdjudication(host, branch));
  }

  waitForAdjudication(host: string, branch: Id, revision: string, timeoutMs = 600_000) {
    return this.deps.waitWithTrigger<{ reason: "changed" | "runtime_closed" | "wait_timeout" }>(
      () => { this.deps.identityAccess.host(host); this.deps.identityAccess.mustHead(branch); }, { timeout_ms: timeoutMs, event_only: true }, (start, timeout) => {
        if (this.deps.closed()) return { result: { reason: "runtime_closed" } };
        if (this.adjudicationStatus(host, branch).revision !== revision) return { result: { reason: "changed" } };
        if (Date.now() - start >= timeout) return { result: { reason: "wait_timeout" } };
        return { deadlineMs: null };
      });
  }

  adjudicationEvents(host: string, branch: string, turn: number) {
    if (!this.deps.docket.config(branch)) return [];
    const state = this.currentAdjudication(host, branch);
    const events: HostEventResult["milestones"][number][] = [];
    const add = (kind: string, phase_id: string, evidence: unknown) => {
      events.push({ kind, phase_id, turn, node_hash: state.node_hash, phase: "timeline", id: kind + "/" + digest(evidence) });
    };
    if (!state.config?.confirmed) add("pending_configuration", branch, state.config);
    else if (state.regional?.enabled && !state.regional.current) {
      add("pending_regional_plan", state.node_hash, [state.node_hash, state.regional.tasks]);
    }
    const pending = state.cases.filter(item => !item.stale && item.action === "pending" && !item.results);
    for (const item of state.office_work) add("pending_office_work",item.country,item.sources);
    if (pending.length) add("pending_triage", pending[0]!.case_id, pending.map(item => [item.case_id, item.version]));
    for (const agenda of state.agendas) {
      if (this.deps.communicationChannels.politicalWindow(branch)?.matter === agenda.matter) continue;
      const requests = agenda.requests.filter(row => row.state === "pending");
      if (requests.length) add("pending_political_intake", agenda.matter, requests.map(row => row.record.id));
    }
    const initial = state.checklists.find(entry => entry.stage === "initial");
    if (initial && (!initial.skill_uses || initial.stale)) add("pending_initial",
      initial.checklist_digest, [initial.checklist_digest, initial.stale]);
    const review = state.review;
    const final = state.checklists.find(entry => entry.stage === "final");
    if (review && (!review.decision || review.decision.decision === "pending" || review.stale)) {
      add("pending_review", review.review_digest, [review.review_digest, final?.checklist_digest ?? null, review.stale]);
    }
    if (state.pending.length) add("pending_handover", String(state.pending[0]!.draft_id), state.pending);
    return events;
  }
}
