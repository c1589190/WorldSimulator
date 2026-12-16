import {
  pendingLetter,
  budgetTermConflict,
  decisionEffectiveMonth,
  decisionSubstep,
  suggestDecisionIntent,
  policyHold,
} from "@worldsim/runtime/decision-intent";
import { translateWithGmLlm, type CommandSpec, type Translation } from "./gm-model.js";
import {
  DEFAULT_APPLY_PHASE,
  checkCap,
  validateCommandPayload,
  normalizeCommandPayload,
  describeCommandValidationFailure,
  resolveAuthorizedMandate,
  matchStructuredCommand,
  useCommodityIds,
  collectSeatMandates,
  buildWorldCommand,
} from "./gm-command.js";
import type { UnmappedOrderRecord, UnmappedOrdersStore } from "./unmapped-orders.js";
import type { callModel, LlmApiFormat } from "./llm-client.js";
import { loadProjectSkills } from "./project-skills.js";
import { inspectBudgetLine, dependencyOrder, type CanonicalWorldSnapshot, type Mandate, type WorldCommand } from "@worldsim/core";
import {
  resolveCondition,
  type AdjudicationInput,
  type AdjudicationRuling,
  type BriefingPacket,
  type DecisionSubmission,
  type DecisionIntent,
  type SubmissionItem,
  type TurnBundle,
} from "@worldsim/runtime";
import type { ModelUsage } from "./memory.js";
export * from "./unmapped-orders.js";

type CommandKind = WorldCommand["op_type"];
function reviewIntent(item: SubmissionItem, translation?: Translation): DecisionIntent {
  const inferred = suggestDecisionIntent(item);
  const original: DecisionIntent =
    item.intent ??
    translation?.intent ??
    (translation?.command || translation?.commands?.length
      ? { kind: "execute", basis: item.raw_order }
      : inferred);
  const conflicts = [
    original.ambiguity,
    item.structured && original.kind !== "execute" && "结构化执行命令与原意不符",
    translation?.intent?.ambiguity,
    original.target_id &&
      translation?.intent?.target_id &&
      original.target_id !== translation.intent.target_id &&
      "转译建议的办理对象与原单不符",
    translation?.intent &&
      translation.intent.kind !== original.kind &&
      `转译建议 ${translation.intent.kind}（${translation.intent.basis}），与原意 ${original.kind} 不符`,
  ].filter(Boolean);
  if (conflicts.length) return { ...original, ambiguity: conflicts.join("。").slice(0, 8000) };
  // 解释留在原单。对一致的立场或维持意图用原话作裁定依据，避免把席位的动机当作引文。
  if ((original.kind === "maintain" || original.kind === "stance") && inferred.kind === original.kind)
    return { ...original, basis: item.raw_order.trim().slice(0, 8000) };
  return original;
}

export interface AdjudicateFrozenRoundParams {
  readonly politicalAdjudication?: boolean | undefined;
  readonly world: CanonicalWorldSnapshot;
  readonly input: AdjudicationInput;
  readonly seatOperators: Readonly<Record<string, string>>;
  readonly mode: "hybrid" | "llm" | "deterministic";
  readonly bundleId: string;
  readonly simDate?: string | undefined;
  readonly rulesVersion?: string | undefined;
  readonly concurrency?: number | undefined;
  readonly llm?:
    | {
        readonly baseUrl: string;
        readonly apiKey: string;
        readonly model: string;
        readonly apiFormat?: LlmApiFormat | undefined;
        readonly stream?: boolean | undefined;
        readonly store?: boolean | undefined;
        readonly promptCacheKey?: string | undefined;
        readonly timeoutMs?: number | undefined;
        readonly signal?: AbortSignal | undefined;
        readonly fetchImpl?: typeof fetch | undefined;
        readonly observe?: Parameters<typeof callModel>[0]["observe"];
      }
    | undefined;
  readonly unmappedStore?: UnmappedOrdersStore | undefined;
}

export async function adjudicateFrozenRound(params: AdjudicateFrozenRoundParams): Promise<{
  readonly bundle: TurnBundle;
  readonly unmapped: readonly UnmappedOrderRecord[];
  readonly translated_count: number;
  readonly usage: readonly ModelUsage[];
}> {
  const { world, input, seatOperators, mode, bundleId } = params;
  if (input.economy_rules_version && params.rulesVersion && params.rulesVersion !== input.economy_rules_version) {
    throw new Error("转译规则与已冻结的经济规则不一致");
  }
  const rulesVersion = input.economy_rules_version ?? params.rulesVersion ?? "pilot-gm/1.0";
  const roundId = input.anchor.round_id ?? `${bundleId}-round`;
  const simDate = params.simDate ?? input.briefings[0]?.sim_date ?? `tick-${input.anchor.turn}`;
  const llmConcurrency = Math.max(1, params.concurrency ?? 4);
  const commodityCatalog = Object.fromEntries(
    Object.entries(world.commodities).map(([id, good]) => [id, good.name]),
  );

  const rulings: AdjudicationRuling[] = [];
  const commands: WorldCommand[] = [];
  // 旧式登记仅提供授权。由主持明确排入阶段的独立事件才参与自动编译。
  for (const [id, event] of Object.entries(input.scenario_events ?? {}).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    if (!event.apply_phase) continue;
    const cmdId = `event/${input.anchor.turn}/${id}`;
    commands.push({
      cmd_id: cmdId,
      source_type: "scenario_event",
      source_ruling_id: id,
      quantity_policy: "strict",
      apply_phase: event.apply_phase,
      ...(event.economic_substep && { economic_substep: event.economic_substep }),
      authority_claim: {
        seat_id: null,
        operator_id: event.operator_id,
        actor_id: event.actor_id,
        principal_id: event.principal_id,
        mandate_id: null,
        target_id: event.target_id,
        effective_tick: event.effective_tick,
      },
      op_type: event.op_type,
      payload: event.payload,
    } as WorldCommand);
    rulings.push({
      ruling_id: id,
      source_type: "scenario_event",
      source_ref: id,
      outcome: "approved",
      command_ids: [cmdId],
      authority_basis: "主持在冻结前登记的独立剧本事件",
      evidence: id,
    });
  }
  const unmapped: UnmappedOrderRecord[] = [];
  const usage: ModelUsage[] = [];
  let cmdSeq = 0;
  let translatedCount = 0;

  const recordUnmapped = (
    seatId: string,
    item: DecisionSubmission["items"][number],
    reason: string,
    suggested?: string,
  ): void => {
    const rec: UnmappedOrderRecord = {
      round_id: roundId,
      turn: input.anchor.turn,
      sim_date: simDate,
      seat_id: seatId,
      item_id: item.item_id,
      raw_order: item.raw_order,
      reason,
      ...(suggested ? { suggested_capability: suggested } : {}),
      created_at: new Date().toISOString(),
    };
    unmapped.push(rec);
    params.unmappedStore?.append(rec);
  };

  interface PreResolvedItem {
    readonly item: DecisionSubmission["items"][number];
    readonly condRes?: AdjudicationRuling["condition_resolution"] | undefined;
    readonly status:
      | "review_structured"
      | "awaiting_letter"
      | "deferred_condition"
      | "deterministic"
      | "needs_llm"
      | "unmapped_deterministic"
      | "no_action";
    readonly deterministic?: NonNullable<ReturnType<typeof matchStructuredCommand>> | undefined;
    readonly substep?: 1 | 2 | 3 | undefined;
    readonly hold?: string | undefined;
  }

  interface PreparedSeatPlan {
    readonly seatId: string;
    readonly operatorId: string;
    readonly briefing: BriefingPacket | undefined;
    readonly seatMandates: readonly Mandate[];
    readonly items: readonly PreResolvedItem[];
    readonly pendingForLlm: readonly DecisionSubmission["items"][number][];
  }

  const preparedSeats: PreparedSeatPlan[] = [];
  for (const frozen of input.submissions) {
    const decision = frozen.decision;
    const seatId = decision.seat_id;
    const operatorId = seatOperators[seatId] ?? `agent/${seatId}`;
    const briefing = input.briefings.find((b) => b.seat_id === seatId);
    const seatMandates = collectSeatMandates(world, briefing);

    const resolvedItems: PreResolvedItem[] = [];
    const pendingForLlm: DecisionSubmission["items"][number][] = [];

    for (const item of dependencyOrder(
      decision.items,
      (row) => row.item_id,
      (row) => row.depends_on,
    )) {
      if (item.directive || item.sent_letter_id) {
        resolvedItems.push({ item, status: "no_action" });
        continue;
      }
      const month =
        decisionEffectiveMonth(item) ??
        (briefing?.economy_start_date && rulesVersion === "dynamic-market-v2"
          ? briefing.sim_date.slice(0, 7)
          : undefined);
      const step = month ? decisionSubstep(month, briefing ?? { sim_date: simDate }, rulesVersion) : 1;
      const condRes =
        item.conditional && briefing
          ? resolveCondition(item.conditional, seatId, briefing, input.offers, commands, step ?? 0)
          : undefined;
      if (month && !step) {
        resolvedItems.push({
          item,
          condRes,
          status: "deferred_condition",
          hold: `计划生效月份 ${month} 不在本次结算内，请在适用轮次重新确认`,
        });
        continue;
      }
      const substep = month && rulesVersion === "dynamic-market-v2" ? step : undefined;
      if (item.conditional) {
        if (!condRes) {
          resolvedItems.push({ item, status: "deferred_condition" });
          continue;
        }
        if (condRes.chosen_branch !== "triggered") {
          resolvedItems.push({ item, condRes, status: "deferred_condition" });
          continue;
        }
      }

      if (pendingLetter(item)) {
        resolvedItems.push({ item, condRes, status: "awaiting_letter" });
        continue;
      }
      if (item.structured && policyHold(item)) {
        resolvedItems.push({
          item,
          condRes,
          status: "deferred_condition",
          hold: "结构化意图为维持或表态，不能同时提交执行命令",
        });
        continue;
      }
      if (item.structured?.op_type === "UpdateBudgetLine") {
        const {payload, target_id} = item.structured;
        const budget = world.state_economy?.[target_id]?.budget;
        const issue = budget && inspectBudgetLine(budget,payload).issue;
        if (issue) {
          resolvedItems.push({ item, condRes, status: "deferred_condition", hold: issue.issue });
          continue;
        }
      }
      const intent = item.intent || item.structured ? reviewIntent(item) : undefined;
      if (
        intent &&
        !intent.ambiguity &&
        (intent.kind === "stance" || intent.kind === "maintain") &&
        mode !== "llm"
      ) {
        resolvedItems.push({ item, condRes, status: "no_action" });
        continue;
      }
      if ((!intent || (intent.kind === "execute" && !intent.ambiguity)) && (mode !== "llm" || item.structured)) {
        const matched = matchStructuredCommand(item, seatMandates);
        if (matched) {
          if (mode === "llm") {
            pendingForLlm.push(item);
            resolvedItems.push({ item, condRes, status: "review_structured", deterministic: matched, substep });
          } else resolvedItems.push({ item, condRes, status: "deterministic", deterministic: matched, substep });
          continue;
        }
      }
      if (item.structured) {
        resolvedItems.push({
          item,
          condRes,
          status: "deferred_condition",
          hold: intent?.ambiguity ?? "结构化条款缺少同客体的已发授权",
        });
        continue;
      }

      if ((mode === "hybrid" || mode === "llm") && params.llm) {
        resolvedItems.push({ item, condRes, status: "needs_llm", substep });
        pendingForLlm.push(item);
        continue;
      }

      resolvedItems.push({ item, condRes, status: "unmapped_deterministic" });
    }

    preparedSeats.push({ seatId, operatorId, briefing, seatMandates, items: resolvedItems, pendingForLlm });
  }

  // Run GM LLM translations concurrently across seats with pending items, preserving submission order downstream.
  const llmSeats = preparedSeats.filter((s) => s.pendingForLlm.length > 0 && params.llm);
  const guide =
    llmSeats.length && !params.politicalAdjudication ? loadProjectSkills(["gm-turn-adjudication"])[0] : undefined;
  const llmOutcomes = new Map<string, Awaited<ReturnType<typeof translateWithGmLlm>>>();
  if (llmSeats.length > 0 && params.llm) {
    let nextIdx = 0;
    const workers = Math.max(1, Math.min(llmConcurrency, llmSeats.length));
    await Promise.all(
      Array.from({ length: workers }, async () => {
        while (nextIdx < llmSeats.length) {
          const seatPlan = llmSeats[nextIdx++]!;
          const request = {
            llm: params.llm!,
            politicalAdjudication: params.politicalAdjudication,
            ...(guide && { guide: guide.content }),
            seatId: seatPlan.seatId,
            mandates: seatPlan.seatMandates,
            items: seatPlan.pendingForLlm,
            recipients: input.matter_recipients?.[seatPlan.seatId] ?? [],
            prior: input.submissions.find(s=>s.decision.seat_id===seatPlan.seatId)?.prior_matters,
            simDate,
            commodityCatalog,
          };
          const outcome = await translateWithGmLlm(request);
          if (outcome.errors.size) {
            const repair = await translateWithGmLlm({...request,
              guide:`${request.guide ?? ''}\n仅修正缺失、重复或格式错误的条款，每条返回一次。`,
              items:request.items.filter(item=>outcome.errors.has(item.item_id))});
            for (const [id,fixed] of repair.byItemId) {
              outcome.byItemId.set(id,fixed);
              outcome.errors.delete(id);
            }
            if (repair.usage) usage.push(repair.usage);
          }
          llmOutcomes.set(seatPlan.seatId, outcome);
        }
      }),
    );
  }

  for (const seatPlan of preparedSeats) {
    const { seatId, operatorId, briefing, seatMandates } = seatPlan;
    const llmOutcome = llmOutcomes.get(seatId);
    if (llmOutcome?.usage) usage.push(llmOutcome.usage);

    for (const entry of seatPlan.items) {
      const { item, condRes } = entry;
      const rulingId = `${seatId}/${item.item_id}`;
      const t =
        entry.status === "needs_llm" || entry.status === "review_structured"
          ? llmOutcome?.byItemId.get(item.item_id)
          : undefined;
      const intent =
        params.politicalAdjudication || t?.intent || (item.intent && mode === "llm") || item.intent?.kind === "stance"
          ? reviewIntent(item, t)
          : undefined;
      const addRuling = (ruling: AdjudicationRuling) => rulings.push({
        ...(intent && {intent}), ...(t?.matters && {matters:t.matters}), ...ruling,
      });
      const holdForReview = (reason: string) => {
        recordUnmapped(seatId, item, reason);
        addRuling({
          ruling_id: rulingId,
          source_type: "seat_item",
          source_ref: item.item_id,
          source_seat_id: seatId,
          outcome: "deferred",
          authority_basis: reason,
          evidence: item.raw_order.slice(0, 200),
          command_ids: [],
          ...(intent ? { intent: { ...intent, ambiguity: reason } } : {}),
          ...(condRes ? { condition_resolution: condRes } : {}),
        });
      };
      const needed = (item.depends_on ?? []).map(
        (id) =>
          rulings.find((ruling) => ruling.source_seat_id === seatId && ruling.source_ref === id)?.command_ids ??
          [],
      );
      const dependencies = [...new Set(needed.flat())];
      const holdReason = entry.hold ?? (needed.some((ids) => !ids.length) ? "前置条款尚未获准执行" : undefined);
      if (holdReason) {
        recordUnmapped(seatId, item, holdReason);
        addRuling({
          ruling_id: rulingId,
          source_type: "seat_item",
          source_ref: item.item_id,
          source_seat_id: seatId,
          outcome: "deferred",
          authority_basis: holdReason,
          evidence: item.raw_order.slice(0, 160),
          command_ids: [],
          ...(condRes ? { condition_resolution: condRes } : {}),
        });
        continue;
      }

      if (entry.status === "awaiting_letter") {
        addRuling({
          ruling_id: rulingId,
          source_type: "seat_item",
          source_ref: item.item_id,
          source_seat_id: seatId,
          outcome: "deferred",
          authority_basis: "拟发照会缺少投递凭据，请本席核对往来并用 world_send_letter 寄发",
          evidence: item.raw_order.slice(0, 200),
          command_ids: [],
          ...(condRes ? { condition_resolution: condRes } : {}),
        });
        continue;
      }
      if (entry.status === "deferred_condition") {
        if (!condRes) {
          addRuling({
            ruling_id: rulingId,
            source_type: "seat_item",
            source_ref: item.item_id,
            source_seat_id: seatId,
            outcome: "deferred",
            authority_basis: "缺少对应简报上下文",
            evidence: item.raw_order.slice(0, 120),
            command_ids: [],
          });
        } else {
          addRuling({
            ruling_id: rulingId,
            source_type: "seat_item",
            source_ref: item.item_id,
            source_seat_id: seatId,
            outcome: "deferred",
            authority_basis: `条件分支判定为 ${condRes.chosen_branch}`,
            evidence: item.raw_order.slice(0, 120),
            command_ids: [],
            condition_resolution: condRes,
          });
        }
        continue;
      }

      const declined =
        t &&
        !t.mapped &&
        (t.outcome === "deferred" || t.outcome === "rejected_unauthorized") &&
        (t.unmapped_reason?.trim() || t.authority_basis?.trim()) &&
        !t.commands?.length &&
        !t.command;
      if (!declined && (intent?.ambiguity || intent?.kind === "unclear")) {
        holdForReview(intent.ambiguity ?? "意图待主持核实");
        continue;
      }
      if (entry.status === "no_action") {
        addRuling({
          ruling_id: rulingId,
          source_type: "seat_item",
          source_ref: item.item_id,
          source_seat_id: seatId,
          outcome: "approved",
          authority_basis: item.sent_letter_id
            ? "已发照会，仅核对送达，无签约或付款效力"
            : item.directive
              ? "仅登记组织公务与独立表态，按任期复核"
              : intent?.kind === "stance"
                ? "原单仅表明立场"
                : "原单要求维持现状",
          evidence: item.sent_letter_id ?? item.raw_order,
          command_ids: [],
          ...(condRes ? { condition_resolution: condRes } : {}),
        });
        continue;
      }
      if (
        entry.status === "review_structured" &&
        (!t?.mapped ||
          t.outcome !== "approved" ||
          t.command ||
          t.commands ||
          (t.intent && (t.intent.kind !== "execute" || t.intent.ambiguity)) ||
          !t.authority_basis?.trim())
      ) {
        if (declined) {
          const reason = t.unmapped_reason ?? t.authority_basis!;
          recordUnmapped(seatId, item, reason);
          addRuling({
            ruling_id: rulingId,
            source_type: "seat_item",
            source_ref: item.item_id,
            source_seat_id: seatId,
            outcome: t.outcome!,
            authority_basis: reason,
            evidence: t.evidence ?? item.raw_order,
            command_ids: [],
            ...(condRes ? { condition_resolution: condRes } : {}),
          });
        } else holdForReview(llmOutcome?.errors.get(item.item_id) ?? "GM 未明确批准原结构化条款，禁止替换参数或默认放行");
        continue;
      }
      if (entry.deterministic) {
        const matched = entry.deterministic;
        const opType = matched.commandSpec.op_type as CommandKind;
        cmdSeq += 1;
        const cmdId = `cmd/${input.anchor.turn}/${cmdSeq}`;
        const applyPhase =
          item.conditional?.eval_point === "post_stage4"
            ? "post_stage6"
            : (matched.commandSpec.apply_phase ?? DEFAULT_APPLY_PHASE[opType] ?? "pre_stage1");
        commands.push(
          buildWorldCommand({
            cmdId,
            rulingId,
            seatId,
            operatorId,
            effectiveTick: input.anchor.turn,
            quantityPolicy: item.execution === "atomic" ? "strict" : (item.mode_hint ?? "best_effort"),
            applyPhase,
            economicSubstep: entry.substep ?? matched.commandSpec.economic_substep,
            dependencies,
            mandate: matched.mandate,
            opType,
            payload: useCommodityIds(opType, matched.commandSpec.payload, commodityCatalog),
          }),
        );
        translatedCount += 1;
        addRuling({
          ruling_id: rulingId,
          source_type: "seat_item",
          source_ref: item.item_id,
          source_seat_id: seatId,
          outcome: "approved",
          authority_basis: t?.authority_basis ?? matched.basis,
          evidence: item.raw_order.slice(0, 200),
          command_ids: [cmdId],
          ...(condRes ? { condition_resolution: condRes } : {}),
        });
        continue;
      }

      if (entry.status === "unmapped_deterministic") {
        const reason = "等待 GM 审核原单并提交结构化裁定，未调用模型";
        recordUnmapped(seatId, item, reason, "dm_review");
        addRuling({
          ruling_id: rulingId,
          source_type: "seat_item",
          source_ref: item.item_id,
          source_seat_id: seatId,
          outcome: "deferred",
          authority_basis: reason,
          evidence: item.raw_order.slice(0, 200),
          command_ids: [],
          ...(condRes ? { condition_resolution: condRes } : {}),
        });
        continue;
      }

      const specList = t?.commands ?? (t?.command ? [t.command] : []);
      const termProblem = specList
        .flatMap((spec) => (spec.op_type === "UpdateBudgetLine" ? [budgetTermConflict(item, spec.payload)] : []))
        .find((issue) => !!issue);
      if (termProblem) {
        holdForReview(termProblem);
        continue;
      }
      if (specList.length && (policyHold(item) || (item.intent && item.intent.kind !== "execute"))) {
        holdForReview("与原单意图或裁定不符，声明维持或表态时不得生成命令");
        continue;
      }
      if (
        specList.length &&
        (!t?.mapped ||
          (intent && intent.kind !== "execute") ||
          (t?.intent && t.intent.kind !== "execute") ||
          t?.outcome === "deferred" ||
          t?.outcome === "rejected_unauthorized" ||
          (t?.commands && t.command))
      ) {
        holdForReview("转译命令与原单意图或裁定不符，需主持核实");
        continue;
      }
      if (t?.outcome === "approved_capped" && (!t.mapped || !specList.length)) {
        holdForReview("限批缺少可执行命令，需主持核实");
        continue;
      }
      const mixesFundingAndPurchase =
        specList.some((spec) => spec.op_type === "TransferMoney") &&
        specList.some(
          (spec) =>
            spec.op_type === "UpdateBudgetLine" &&
            ["procurement", "public_works", "military_upkeep"].includes(String(spec.payload.kind)),
        );
      if (mixesFundingAndPurchase || (item.execution === "atomic" && specList.length > 1)) {
        const reason = mixesFundingAndPurchase
          ? "一条指令同时生成拨款与采购科目，请分别明确资金来源和采购授权，避免重复占用预算"
          : "整体成立的条款需要一个原子引擎动作，当前转译拆成了多条";
        recordUnmapped(seatId, item, reason);
        addRuling({
          ruling_id: rulingId,
          source_type: "seat_item",
          source_ref: item.item_id,
          source_seat_id: seatId,
          outcome: "deferred",
          authority_basis: reason,
          evidence: item.raw_order.slice(0, 200),
          command_ids: [],
          ...(condRes ? { condition_resolution: condRes } : {}),
        });
        continue;
      }
      if (t?.mapped && specList.length > 0) {
        const builtSpecs: {
          readonly opType: CommandKind;
          readonly mandate: Mandate;
          readonly payload: Record<string, unknown>;
          readonly spec: CommandSpec;
        }[] = [];
        let rejectReason: string | undefined;
        let rejectCap: string | undefined;

        for (const spec of specList) {
          const opType = spec.op_type as CommandKind;
          const mandate = resolveAuthorizedMandate(seatMandates, opType, spec.mandate_id, spec.target_id);
          if (!mandate) {
            rejectReason = `GM 建议命令 ${opType} 缺少有效授权委托 (mandate_id=${spec.mandate_id ?? "未指定"}, target_id=${spec.target_id ?? "未指定"})`;
            rejectCap = opType;
            break;
          }
          const normalized = normalizeCommandPayload(opType, spec.payload, spec.target_id, mandate);
          if (!validateCommandPayload(opType, normalized)) {
            rejectReason = describeCommandValidationFailure(opType, normalized);
            rejectCap = opType;
            break;
          }
          const budget = opType === 'UpdateBudgetLine' && world.state_economy?.[mandate.target_ref]?.budget;
          if (budget) {
            const issue = inspectBudgetLine(budget,normalized).issue;
            if (issue) { rejectReason = issue.issue; break; }
          }
          builtSpecs.push({ opType, mandate, payload: normalized, spec });
        }

        if (!rejectReason && builtSpecs.length === specList.length) {
          const cap = t.outcome === "approved_capped" ? checkCap(t, builtSpecs) : undefined;
          if (t.outcome === "approved_capped" && !cap) {
            holdForReview("限批须核对申请量、上限、单位、原文证据和命令合计量，请主持复核");
            continue;
          }
          const itemCmdIds: string[] = [];
          for (const built of builtSpecs) {
            cmdSeq += 1;
            const cmdId = `cmd/${input.anchor.turn}/${cmdSeq}`;
            const applyPhase =
              item.conditional?.eval_point === "post_stage4"
                ? "post_stage6"
                : (built.spec.apply_phase ?? DEFAULT_APPLY_PHASE[built.opType] ?? "pre_stage1");
            commands.push(
              buildWorldCommand({
                cmdId,
                rulingId,
                seatId,
                operatorId,
                effectiveTick: input.anchor.turn,
                quantityPolicy: item.execution === "atomic" ? "strict" : (item.mode_hint ?? "best_effort"),
                applyPhase,
                economicSubstep: entry.substep ?? built.spec.economic_substep,
                dependencies,
                mandate: built.mandate,
                opType: built.opType,
                payload: useCommodityIds(built.opType, built.payload, commodityCatalog),
              }),
            );
            itemCmdIds.push(cmdId);
            translatedCount += 1;
          }
          addRuling({
            ruling_id: rulingId,
            source_type: "seat_item",
            source_ref: item.item_id,
            source_seat_id: seatId,
            outcome: t.outcome === "approved_capped" && !cap ? "approved" : (t.outcome ?? "approved"),
            ...cap,
            authority_basis:
              t.authority_basis ?? `GM 转译匹配委托 ${builtSpecs.map((b) => b.mandate.id).join(", ")}`,
            evidence: t.evidence ?? item.raw_order.slice(0, 200),
            command_ids: itemCmdIds,
            ...(condRes ? { condition_resolution: condRes } : {}),
          });
          continue;
        }

        recordUnmapped(seatId, item, rejectReason!, rejectCap);
        addRuling({
          ruling_id: rulingId,
          source_type: "seat_item",
          source_ref: item.item_id,
          source_seat_id: seatId,
          outcome: "rejected_unauthorized",
          authority_basis: rejectReason!,
          evidence: item.raw_order.slice(0, 200),
          command_ids: [],
          ...(condRes ? { condition_resolution: condRes } : {}),
        });
        continue;
      }

      if (t?.mapped && t.outcome === "approved" && specList.length === 0) {
        const missing = intent && intent.kind !== "maintain" && intent.kind !== "stance";
        const reason = "空批准缺少有效执行命令或受理记录，请主持逐项补充办理依据、驳回或暂缓";
        // 保留模型原建议，明确标出不可提交的缺项。只有主持可补办案引用或改判。
        if (missing) recordUnmapped(seatId, item, reason);
        addRuling({
          ruling_id: rulingId,
          source_type: "seat_item",
          source_ref: item.item_id,
          source_seat_id: seatId,
          outcome: "approved",
          authority_basis: missing ? reason : (t.authority_basis ?? "决策项经裁定维持现状或无需引擎指令变更"),
          evidence: t.evidence ?? item.raw_order.slice(0, 200),
          command_ids: [],
          ...(condRes ? { condition_resolution: condRes } : {}),
        });
        continue;
      }

      const reason =
        t?.unmapped_reason ??
        t?.authority_basis ??
        (t ? "GM 未给出可执行裁定" : llmOutcome?.errors.get(item.item_id) ?? "GM 未返回本项裁定，需复核");
      recordUnmapped(seatId, item, reason, t?.suggested_capability);
      addRuling({
        ruling_id: rulingId,
        source_type: "seat_item",
        source_ref: item.item_id,
        source_seat_id: seatId,
        outcome: t?.outcome === "rejected_unauthorized" ? "rejected_unauthorized" : "deferred",
        authority_basis:
          t?.authority_basis && t.authority_basis !== reason ? `${t.authority_basis}（${reason}）` : reason,
        evidence: t?.evidence ?? item.raw_order.slice(0, 200),
        command_ids: [],
        ...(condRes ? { condition_resolution: condRes } : {}),
      });
    }
  }

  const bundle: TurnBundle = {
    branch: input.anchor.branch,
    turn: input.anchor.turn,
    base_node_hash: input.anchor.base_node_hash,
    ...(input.anchor.round_id ? { round_id: input.anchor.round_id } : {}),
    bundle_id: bundleId,
    rules_version: rulesVersion,
    gm_mode: mode === "deterministic" ? "hybrid" : mode,
    frozen_submission_hashes: input.submissions.map((s) => s.content_hash),
    loaded_skills: guide ? [guide.name + "@" + guide.version] : [],
    rulings,
    commands,
  };

  return { bundle, unmapped, translated_count: translatedCount, usage };
}
