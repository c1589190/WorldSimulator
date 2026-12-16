import { logExecution } from "../execution-audit.js";
import { requireId } from "../input-validation.js";
import { activeSettlementVersions, stageTrial } from "../node-archive.js";
import { canonicalizeJson, CommandRejection, ConservationError, simulateTurn, type TurnPreview } from "@worldsim/core";
import type { TurnBundle, TurnPreviewResult, TurnRules } from "../contracts.js";
import { validateRegionalBundle } from "../regions.js";
import { matterRecipients, validateBundle } from "../adjudication.js";
import { priorAllocations, settlementBase, type SettlementInput } from "../allocation-history.js";
import { AdjudicationDocket } from "../adjudication-docket.js";
import { AdjudicationReview } from "../adjudication-review.js";
import { directiveRound } from "../directive-round.js";
import { RuntimeError } from "../visibility.js";
import { CampaignStore, digest } from "../store.js";
import { json, clone } from "../runtime-json.js";
import type { IdentityAccess } from "../identity/access.js";
import type { SettlementSources } from "./sources.js";
import type { SettlementContext } from "./context.js";
import type { SettlementCalendar } from "./calendar.js";
import type { AdjudicationWorkflow } from "../adjudication/review.js";

interface Dependencies {
  readonly store: CampaignStore;
  readonly docket: AdjudicationDocket;
  readonly mutate: <T>(run: () => T) => T;
  readonly review: AdjudicationReview;
  readonly now: () => string;
  readonly identityAccess: Pick<IdentityAccess, "host" | "mustHead">;
  readonly settlementSources: Pick<SettlementSources, "round" | "effectiveTradeAgreements">;
  readonly settlementContext: Pick<SettlementContext, "commandContext" | "frozen" | "briefings" | "offers" | "directiveRound" | "contextHash">;
  readonly settlementCalendar: Pick<SettlementCalendar, "economicWindow" | "checkCommandTime">;
  readonly adjudicationWorkflow: Pick<AdjudicationWorkflow, "reviewContext">;
}

export class SettlementPreview {
  constructor(private readonly deps: Dependencies) {}

  async previewTurn(host: string, request: TurnBundle, rules: TurnRules = {}): Promise<TurnPreviewResult> {
    try {
      const { roundId, head, bundle, contextHash, input } = this.deps.store.transaction(() => {
        this.deps.identityAccess.host(host);
        if (!request || typeof request !== "object" || !rules || typeof rules !== "object" ||
          Array.isArray(rules) || Object.keys(rules).some(key => !["substrate", "logisticsPolicy", "demographics", "policies", "unit_supply", "support_reviews", "estimate_reviews", "signal_version"].includes(key))) {
          throw new RuntimeError("ERR_INVALID_INPUT");
        }
        const bundle = clone(request);
        requireId(bundle.branch);
        const round = this.deps.settlementSources.round(bundle.branch);
        if (round.round_id !== bundle.round_id || round.base_hash !== bundle.base_node_hash || round.turn !== bundle.turn) throw new RuntimeError("ERR_STALE_ROUND");
        const roundId = String(round.round_id);
        const context = this.deps.settlementContext.commandContext(bundle.branch, roundId);
        const regional = this.deps.store.currentRegion(bundle.branch,bundle.base_node_hash);
        const frozen = this.deps.settlementContext.frozen(round);
        const packets = this.deps.settlementContext.briefings(roundId);
        validateBundle(bundle, frozen, packets, this.deps.settlementContext.offers(roundId),
          new Set(Object.keys(context.scenario_events ?? {})),matterRecipients(context));
        if (regional?.request.enabled) validateRegionalBundle(regional,bundle,frozen.map(s => s.decision));
        const head = this.deps.identityAccess.mustHead(bundle.branch);
        const window = this.deps.settlementCalendar.economicWindow(head);
        if (window.version && window.version !== bundle.rules_version) {
          throw new RuntimeError("ERR_WORKFLOW", "裁定的经济规则与本轮冻结规则不符");
        }
        const { substrate: requested, ...rulesWithoutTopology } = clone(rules);
        const topology = this.deps.store.mapTopology(head.node_hash, requested ?? this.deps.store.settings().topology);
        const dynamic = bundle.rules_version === "dynamic-market-v2";
        for (const command of bundle.commands) this.deps.settlementCalendar.checkCommandTime(command, window, dynamic);
        for (const [id, event] of Object.entries(context.scenario_events ?? {})) {
          if (!event.apply_phase) continue;
          const ruling = bundle.rulings.find(item => item.source_type === "scenario_event" && item.source_ref === id);
          if (!ruling || (ruling.command_ids.length !== 1 && !["deferred", "rejected_unauthorized"].includes(ruling.outcome))) {
            throw new RuntimeError("ERR_WORKFLOW", "已排期的事件必须单独裁定一次");
          }
        }
        const nextDate = rules.policies?.fx_market && !dynamic ? window.end : undefined;
        const prior = priorAllocations(this.deps.store, head);
        const original = Object.fromEntries(bundle.rulings.flatMap(ruling => ruling.outcome === "approved_capped" &&
          ruling.requested_qty && ruling.command_ids.length === 1 ? [[ruling.command_ids[0]!, ruling.requested_qty]] : []));
        const directive_round = this.deps.settlementContext.directiveRound(head, bundle, frozen, packets);
        const input: SettlementInput = { ...rulesWithoutTopology, ...(directive_round && { directive_round }), ...(topology ? { substrate: topology } : {}),
          ...(prior.length && { prior_allocations: prior }),
          ...(dynamic && { economy_version: "dynamic-market-v2", start_date: window.start,
            calendar_day: window.calendarDay, months: window.months }),
          commands: bundle.commands, authority: Object.keys(original).length ? { ...context, original_quantities: original } : context,
          recordRouteFlows: true, ...activeSettlementVersions,
          trade_agreements: this.deps.settlementSources.effectiveTradeAgreements(head, bundle.branch),
          ...(nextDate && { next_date: nextDate }) };
        return { roundId, head, bundle, contextHash: this.deps.settlementContext.contextHash(bundle.branch, context), input };
      });
      let preview: TurnPreview;
      try {
        preview = await simulateTurn(settlementBase(head.snapshot, input), input);
        const proven = new Set(preview.receipts.filter(receipt => receipt.status === "applied").map(receipt => receipt.cmd_id));
        const events = new Set(bundle.commands.filter(command => command.source_type === "scenario_event").map(command => command.cmd_id));
        for (const ruling of bundle.rulings) {
          const ref = ruling.condition_resolution?.evidence_ref;
          if (ref && events.has(ref) && !proven.has(ref)) {
            throw new CommandRejection(ref, "invalid_input", "条件引用的剧本事件未实际执行");
          }
        }
      } catch (error) {
        if (error instanceof CommandRejection) {
          if (this.deps.docket.config(bundle.branch)) this.deps.mutate(() => this.deps.review.rejected(roundId, bundle, error));
          throw error;
        }
        const diagnostics = {
          name: error instanceof Error ? error.name : "Error",
          message: error instanceof Error ? error.message : String(error),
          ...(error instanceof ConservationError
            ? { conservation: { metric: error.metric, subject: error.subject, delta: String(error.delta) } } : {}),
        };
        const failure = this.deps.store.row(`INSERT INTO failed_previews(round_id,bundle_json,replay_input_json,error_json,created_at)
          VALUES(?, ?, ?, ?, ?) RETURNING failure_id`,
        roundId, canonicalizeJson(bundle), canonicalizeJson(input), canonicalizeJson(diagnostics), this.deps.now())!;
        return { kind: "fault", failure_id: Number(failure.failure_id), message: diagnostics.message };
      }
      return this.deps.mutate(() => {
        const round = this.deps.settlementSources.round(bundle.branch);
        const liveContext = this.deps.settlementContext.commandContext(bundle.branch, roundId);
        if (round.round_id !== roundId || this.deps.settlementContext.contextHash(bundle.branch, liveContext) !== contextHash) {
          throw new RuntimeError("ERR_STALE_ROUND");
        }
        const bundleDigest = digest([roundId, bundle, contextHash, input, preview.preview_digest]);
        stageTrial(this.deps.store, bundleDigest, roundId, contextHash,
          canonicalizeJson(bundle), canonicalizeJson(input), canonicalizeJson(preview), this.deps.now());
        this.deps.store.run(`UPDATE intake_reviews SET current_digest=?, approved_digest=NULL, reason=NULL, approved_at=NULL
          WHERE round_id=? AND current_digest IS NOT ?`, bundleDigest, roundId, bundleDigest);
        const review = this.deps.docket.config(bundle.branch)
          ? this.deps.review.trial(this.deps.adjudicationWorkflow.reviewContext(bundle.branch), bundle, bundleDigest, rules, preview) : {};
        logExecution(this.deps.store,this.deps.now(),bundle,bundleDigest,preview);
        return { kind: "valid" as const, bundle_digest: bundleDigest, preview, ...review };
      });
    } catch (error) {
      if (error instanceof CommandRejection) {
        return { kind: "validation", code: error.code, message: error.message, command_id: error.commandId };
      }
      if (error instanceof RuntimeError) return { kind: "validation", code: error.code, message: error.message };
      throw error;
    }
  }

  previewFailure(host: string, failureId: number): unknown {
    return this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      const row = this.deps.store.row(`SELECT f.*,r.base_hash FROM failed_previews f
        JOIN rounds r ON r.round_id=f.round_id WHERE failure_id=?`, failureId);
      if (!row) throw new RuntimeError("ERR_SCOPE");
      return { base_node_hash: row.base_hash, bundle: json(row, "bundle_json"),
        replay_input: json(row, "replay_input_json"), diagnostics: json(row, "error_json") };
    });
  }
}
