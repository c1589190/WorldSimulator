import { logExecution } from "../execution-audit.js";
import { decisionItems } from "../decision-projection.js";
import { dispatch, publishDispatches } from "../history/receipts.js";
import { activeSettlementVersions, archiveResult, clearTrials, loadTrial, savePeriod } from "../node-archive.js";
import { canonicalizeJson, type Id, type TurnPreview } from "@worldsim/core";
import type { SeatReceipt, TimelineNode, TurnBundle, WorkbenchMeasurements, SeatAttemptFailure } from "../contracts.js";
import { validateRegionalBundle } from "../regions.js";
import { matterRecipients, validateBundle } from "../adjudication.js";
import { type SettlementInput } from "../allocation-history.js";
import { AdjudicationDocket } from "../adjudication-docket.js";
import { AdjudicationReview } from "../adjudication-review.js";
import { settlementsAt } from "../currency-view.js";
import { directiveRound } from "../directive-round.js";
import { projectFacts, RuntimeError } from "../visibility.js";
import { CampaignStore, digest } from "../store.js";
import { Communications, audience as bindingAudience } from "../communications.js";
import { json } from "../runtime-json.js";
import type { IdentityAccess } from "../identity/access.js";
import type { HistoryLedger } from "../history/ledger.js";
import type { SettlementSources } from "./sources.js";
import type { SettlementContext } from "./context.js";
import type { AdjudicationWorkflow } from "../adjudication/review.js";
import type { SettlementCalendar } from "./calendar.js";
import type { HistoryHandover } from "../history/handover.js";
import type { BriefingMessages } from "../briefing/messages.js";
import type { BriefingBuilder } from "../briefing/builder.js";
import { seatAudience } from "../projection-helpers.js";

interface Dependencies {
  readonly store: CampaignStore;
  readonly docket: AdjudicationDocket;
  readonly review: AdjudicationReview;
  readonly now: () => string;
  readonly measurements: () => WorkbenchMeasurements | undefined;
  readonly communication: Communications;
  readonly notifyWaiters: () => void;
  readonly identityAccess: Pick<IdentityAccess, "host" | "mustHead" | "liveBinding">;
  readonly historyLedger: Pick<HistoryLedger, "readAncestor">;
  readonly settlementSources: Pick<SettlementSources, "round">;
  readonly settlementContext: Pick<SettlementContext, "commandContext" | "contextHash" | "frozen" | "briefings" | "directiveRound" | "offers">;
  readonly adjudicationWorkflow: Pick<AdjudicationWorkflow, "reviewContext">;
  readonly settlementCalendar: Pick<SettlementCalendar, "economicWindow">;
  readonly historyHandover: Pick<HistoryHandover, "carry">;
  readonly briefingMessages: Pick<BriefingMessages, "notice">;
  readonly briefingBuilder: Pick<BriefingBuilder, "packet">;
}

export class SettlementCommit {
  constructor(private readonly deps: Dependencies) {}

  approveTrial(host: string, branch: Id, bundleDigest: string, reason: string) {
    return this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      const round = this.deps.settlementSources.round(branch);
      const roundId = String(round.round_id);
      if (!reason.trim() || reason.length > 2000) throw new RuntimeError('ERR_INVALID_INPUT');
      if (!round.frozen_at || !loadTrial(this.deps.store,bundleDigest,roundId) || !this.deps.store.run(
        `UPDATE intake_reviews SET approved_digest=?,reason=?,approved_at=? WHERE round_id=? AND current_digest=?
         AND (approved_digest IS NULL OR reason=?)`,bundleDigest,reason,this.deps.now(),roundId,bundleDigest,reason)) {
        throw new RuntimeError('ERR_STALE_DRAFT');
      }
      return {bundle_digest:bundleDigest};
    });
  }

  commitTurn(host: string, branch: Id, bundleDigest: string): TimelineNode {
    const committedNode = this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      const committed = this.deps.store.row("SELECT node_hash FROM timeline_nodes WHERE branch=? AND bundle_digest=?", branch, bundleDigest);
      if (committed) return this.deps.historyLedger.readAncestor(branch, String(committed.node_hash));
      const round = this.deps.settlementSources.round(branch);
      const roundId = String(round.round_id);
      const signing = this.deps.store.row('SELECT * FROM intake_reviews WHERE round_id=?',roundId);
      if (signing && (signing.current_digest !== bundleDigest || signing.approved_digest !== bundleDigest)) {
        throw new RuntimeError('ERR_REVIEW_REQUIRED');
      }
      const ticket = loadTrial(this.deps.store, bundleDigest, roundId);
      const context = this.deps.settlementContext.commandContext(branch, roundId);
      if (round.frozen_at === null || !ticket || ticket.context_hash !== this.deps.settlementContext.contextHash(branch, context)) {
        throw new RuntimeError("ERR_STALE_ROUND");
      }
      const head = this.deps.identityAccess.mustHead(branch);
      const bundle = json<TurnBundle>(ticket, "bundle_json");
      const preview = json<TurnPreview>(ticket, "preview_json");
      const submissions = this.deps.settlementContext.frozen(round);
      const adjudication = this.deps.docket.config(branch) ? this.deps.review.approved(this.deps.adjudicationWorkflow.reviewContext(branch), bundleDigest) : undefined;
      const input = json<SettlementInput>(ticket, "replay_input_json");
      const packets = this.deps.settlementContext.briefings(roundId);
      if (digest(input.directive_round ?? null) !== digest(this.deps.settlementContext.directiveRound(head, bundle, submissions, packets) ?? null)) {
        throw new RuntimeError("ERR_STALE_DRAFT", "组织原单、任职或投递已变更");
      }
      if (Object.entries(activeSettlementVersions).some(([key,v]) => input[key as keyof typeof activeSettlementVersions] !== v)) {
        throw new RuntimeError("ERR_STALE_DRAFT", "结算规则已更新，请重新试算并审核");
      }
      if ((adjudication || signing) && digest([roundId, bundle, ticket.context_hash, input, preview.preview_digest]) !== bundleDigest) {
        throw new RuntimeError("ERR_STALE_DRAFT", "试算输入与摘要不符");
      }
      const regional = this.deps.store.currentRegion(branch,head.node_hash);
      if (regional?.request.enabled) validateRegionalBundle(regional,bundle,submissions.map(s => s.decision));
      const owners = validateBundle(bundle, submissions, packets, this.deps.settlementContext.offers(roundId),
        new Set(Object.keys(context.scenario_events ?? {})),matterRecipients(context));
      const { end: simDate, calendarDay } = this.deps.settlementCalendar.economicWindow(head);
      const nodeHash = digest([branch, head.node_hash, simDate, preview.state_hash, bundleDigest]);
      const now = this.deps.now();
      this.deps.store.run("INSERT INTO timeline_nodes VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        nodeHash, branch, head.node_hash, preview.snapshot.tick, simDate, preview.state_hash, canonicalizeJson(preview.snapshot),
        bundleDigest, canonicalizeJson({ bundle, submissions, round_id: roundId, ...(regional && { regional }), ...(adjudication ? { adjudication } : {}) }), archiveResult(preview),
        String(ticket.replay_input_json), now);
      logExecution(this.deps.store,now,bundle,bundleDigest,preview,nodeHash);
      savePeriod(this.deps.store, nodeHash, { start: simDate, calendarDay });
      clearTrials(this.deps.store, roundId);
      if (regional) this.deps.store.run("UPDATE regional_plans SET result_hash=? WHERE branch=? AND base_hash=?",nodeHash,branch,head.node_hash);
      if (adjudication) for (const { source, ruling, receipts } of adjudication.items) {
        this.deps.docket.recordResult(branch, { source_id: source.source_id, node_hash: nodeHash,
          review_digest: adjudication.review_digest, ruling, receipts });
      }
      this.deps.historyHandover.carry(head, branch, nodeHash, preview);
      const settled = this.deps.store.lookupNode(nodeHash)!;
      const issued = dispatch(head,settled,[],preview.scheduled_payments??[]);
      this.deps.store.run("INSERT INTO factual_receipts VALUES(?, 'host', ?)", nodeHash,
        canonicalizeJson({ node_hash: nodeHash, turn: bundle.turn, archive_version: 2 }));
      for (const submission of submissions) {
        const seat = submission.decision.seat_id;
        const commandIds = new Set([...owners].filter(([, owner]) => owner === seat).map(([id]) => id));
        const baseScope = this.deps.store.settings({ ...head,branch }).scopes.find(item => item.seat_id === seat);
        const scope = baseScope && { ...baseScope, ...this.deps.store.transportOverride(branch, seat) };
        const settlements = scope?.allowed_query_views.includes("logistics") && preview.snapshot.monetary
          ? settlementsAt(preview.snapshot, preview.logistics, new Set(scope.owned_actor_ids)) : [];
        const facts = projectFacts(preview.receipts, commandIds, this.deps.measurements()?.good_units, preview.markets);
        const endOfPeriod = (nextDate: string) =>
          new Date(Date.parse(nextDate + "T00:00:00Z") - 86_400_000).toISOString().slice(0, 10);
        const failure = submission.decision.submission_status === "offline_default"
          ? this.deps.store.row("SELECT failure_json FROM seat_attempt_failures WHERE round_id=? AND seat=?", roundId, seat) : undefined;
        const receipt: SeatReceipt = {
          ...(settlements.length ? { settlements } : {}),
          ...(failure ? { submission_failure: json<SeatAttemptFailure>(failure, "failure_json") } : {}),
          ...issued.get(seat),
          node_hash: nodeHash, turn: bundle.turn, submission_status: submission.decision.submission_status,
          facts, decisions: decisionItems(submission.decision, { bundle, submissions }, preview.receipts, facts),
          period: { from: head.sim_date, through: endOfPeriod(simDate), published_at: simDate,
            months: (preview.months ?? []).map(row => endOfPeriod(row.date).slice(0, 7)) },
        };
        this.deps.store.run("INSERT INTO factual_receipts VALUES(?, ?, ?)", nodeHash, seatAudience(seat), canonicalizeJson(receipt));
        issued.delete(seat);
        const binding = this.deps.communication.binding(branch, seat);
        const briefed = binding && this.deps.identityAccess.liveBinding(binding) ? this.deps.briefingMessages.notice(binding, roundId) : undefined;
        const handover = binding && this.deps.identityAccess.liveBinding(binding) && this.deps.communication.inbox(bindingAudience(binding)).some(message =>
          message.kind === "handover" && message.base_node_hash === head.node_hash);
        if (binding && (briefed || handover)) {
          const node = this.deps.store.lookupNode(nodeHash)!;
          // 本期原单及凭据已留存。新节点的简报只能按发布日仍有效的任期投递。
          if (binding.political_appointment && !this.deps.identityAccess.liveBinding(binding, node)) continue;
          this.deps.communication.add({ ...bindingAudience(binding), kind: "receipt", base: nodeHash, round: roundId,
            payload: { receipt, decisions: receipt.decisions!,
              packet: this.deps.briefingBuilder.packet(node, { branch, base_node_hash: nodeHash, turn: node.snapshot.tick }, seat) } });
        }
      }
      for (const ruling of bundle.rulings) {
        for (const [index,matter] of (ruling.matters ?? []).entries()) {
          if (!matter.assignment || !ruling.source_seat_id) continue;
          const {seat_id,notice,reply_to}=matter.assignment;
          const binding=this.deps.communication.binding(branch,seat_id);
          if (!binding || !this.deps.identityAccess.liveBinding(binding,this.deps.store.lookupNode(nodeHash)!)) {
            throw new RuntimeError('ERR_SCOPE');
          }
          const reference=digest({receipt_node:nodeHash,item_id:ruling.source_ref});
          const parent=reply_to && submissions.find(s=>s.decision.seat_id===ruling.source_seat_id)?.prior_matters
            ?.find(source=>source.item_id===ruling.source_ref)?.notices?.find(n=>n.message_id===reply_to);
          if (reply_to && !parent) throw new RuntimeError('ERR_SCOPE');
          const matter_id=parent ? parent.matter_id : matter.matter_id ?? digest([reference,index]);
          this.deps.communication.add({...bindingAudience(binding),kind:'narrative',base:nodeHash,
            series:digest(['matter',branch,nodeHash,ruling.ruling_id,index,matter_id]),
            payload:{matter_notice:{matter_id,source_seat:ruling.source_seat_id,...(reply_to && {reply_to})},note:notice}});
        }
      }
      publishDispatches(this.deps.store,settled,issued);
      if (this.deps.store.run("UPDATE branches SET head_hash=? WHERE branch=? AND head_hash=? AND epoch=?",
        nodeHash, branch, head.node_hash, Number(round.epoch)) !== 1) throw new RuntimeError("ERR_STALE_ROUND");
      this.deps.store.run("UPDATE round_preparations SET state='committed' WHERE round_id=?", roundId);
      return this.deps.store.lookupNode(nodeHash)!;
    });
    this.deps.notifyWaiters();
    return committedNode;
  }
}
