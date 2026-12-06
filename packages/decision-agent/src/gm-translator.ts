import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import type { CanonicalWorldSnapshot, Id, Mandate, WorldCommand } from "@worldsim/core";

type CommandKind = WorldCommand["op_type"];
import {
  resolveCondition,
  type AdjudicationInput,
  type AdjudicationRuling,
  type BriefingPacket,
  type DecisionSubmission,
  type FrozenSubmission,
  type TurnBundle,
} from "@worldsim/runtime";
import {
  modelEndpoint,
  modelFailure,
  modelUsage,
  requestModel,
  stripJsonFence,
  type ChatCompletionReply,
} from "./llm-client.js";
import type { ModelUsage } from "./memory.js";

export interface UnmappedOrderRecord {
  readonly round_id: string;
  readonly turn: number;
  readonly sim_date: string;
  readonly seat_id: string;
  readonly item_id: string;
  readonly raw_order: string;
  readonly reason: string;
  readonly suggested_capability?: string | undefined;
  readonly created_at: string;
}

export interface UnmappedOrdersReport {
  readonly generated_at: string;
  readonly total_unmapped: number;
  readonly by_seat: Readonly<Record<string, number>>;
  readonly by_reason: Readonly<Record<string, number>>;
  readonly records: readonly UnmappedOrderRecord[];
}

export class UnmappedOrdersStore {
  readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  append(record: UnmappedOrderRecord): void {
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    appendFileSync(this.filePath, JSON.stringify(record) + "\n", { encoding: "utf8", mode: 0o600 });
    chmodSync(this.filePath, 0o600);
  }

  readAll(filter?: {
    readonly roundId?: string | undefined;
    readonly seatId?: string | undefined;
  }): readonly UnmappedOrderRecord[] {
    if (!existsSync(this.filePath)) return [];
    return readFileSync(this.filePath, "utf8")
      .split(/\r?\n/u)
      .map(line => line.trim())
      .filter(Boolean)
      .map(line => JSON.parse(line) as UnmappedOrderRecord)
      .filter(rec => (!filter?.roundId || rec.round_id === filter.roundId) && (!filter?.seatId || rec.seat_id === filter.seatId));
  }

  aggregate(filter?: { readonly roundId?: string | undefined }): UnmappedOrdersReport {
    const records = this.readAll(filter);
    const bySeat: Record<string, number> = {};
    const byReason: Record<string, number> = {};
    for (const rec of records) {
      bySeat[rec.seat_id] = (bySeat[rec.seat_id] ?? 0) + 1;
      byReason[rec.reason] = (byReason[rec.reason] ?? 0) + 1;
    }
    return {
      generated_at: new Date().toISOString(),
      total_unmapped: records.length,
      by_seat: bySeat,
      by_reason: byReason,
      records,
    };
  }

  renderMarkdownReport(filter?: { readonly roundId?: string | undefined }): string {
    const report = this.aggregate(filter);
    const lines = [
      "# 未映射决策指令清单（unmapped_orders）",
      "",
      `- 生成时间: ${report.generated_at}`,
      `- 未映射总条目: ${report.total_unmapped}`,
      "",
    ];
    if (report.records.length === 0) {
      lines.push("（本范围所有提交条款均已映射或正常保留）");
      return lines.join("\n");
    }
    lines.push("| 轮次 | 席位 | 条目 | 原文摘要 | 原因 | 建议能力 |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const rec of report.records) {
      const cleanOrder = rec.raw_order.replace(/\s+/gu, " ").slice(0, 80);
      lines.push(
        `| ${rec.sim_date} (T${rec.turn}) | ${rec.seat_id} | ${rec.item_id} | ${cleanOrder} | ${rec.reason} | ${rec.suggested_capability ?? "—"} |`,
      );
    }
    return lines.join("\n");
  }
}

const OP_TO_MANDATE_ACTION: Partial<Readonly<Record<CommandKind, string>>> = {
  AdjustClimate: "adjust_climate",
  SetMandateActive: "manage_mandate",
  SetController: "set_controller",
  MoveForce: "move_force",
  OccupyProvince: "occupy_province",
  TransferInventory: "transfer_inventory",
  ReleaseReserve: "reserve_release",
  StoreReserve: "reserve_store",
  TransferMoney: "transfer_money",
  SwitchRecipe: "switch_recipe",
  TransferFundRight: "transfer_fund_right",
  Recruit: "conscript",
  CancelProject: "cancel_project",
  BeginExpansion: "begin_expansion",
  ConvertReclaimedFund: "convert_reclaimed_fund",
  SplitPop: "split_pop",
  SetParticipation: "set_participation",
  SetLaborBinding: "set_labor_binding",
  RecordCasualties: "record_casualties",
  Demobilize: "demobilize",
  RecordPoliticalFriction: "record_political_friction",
  SetTariff: "set_tariff",
  SetPolicyRate: "set_policy_rate",
  InjectBankCapital: "inject_bank_capital",
  SetMarketDecree: "set_market_decree",
  ExchangeCurrency: "exchange_currency",
};

const deterministicJsonCmdSchema = z.strictObject({
  op_type: z.string().min(1),
  target_id: z.string().min(1).optional(),
  mandate_id: z.string().min(1).optional(),
  apply_phase: z.enum(["pre_stage1", "stage4_logistics", "post_stage6"]).optional(),
  economic_substep: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
  payload: z.record(z.string(), z.unknown()),
});

const llmGmReplySchema = z.strictObject({
  translations: z.array(z.strictObject({
    item_id: z.string().min(1),
    mapped: z.boolean(),
    outcome: z.enum(["approved", "approved_capped", "rejected_unauthorized", "deferred"]).optional(),
    authority_basis: z.string().min(1).max(300).optional(),
    evidence: z.string().min(1).max(500).optional(),
    command: deterministicJsonCmdSchema.optional(),
    unmapped_reason: z.string().min(1).max(300).optional(),
    suggested_capability: z.string().min(1).max(160).optional(),
  })),
});

const GM_TRANSLATOR_SYSTEM_PROMPT = `你是 WorldSimulator 引擎的 GM 指令转译官。
你的职责是将决策席提交的自然语言决策条款（raw_order）严格转译为该席位授权范围内可执行的结构化 WorldCommand，不得越权，也不得捏造不存在的授权或实体。

规则：
1. 你会收到本席在简报中获准的委托清单（mandates，含 id、action、target_ref、agent_id、principal_id）与待转译条款（items）。
2. 若某条款能明确对应受托范围（尤其是 SetPolicyRate / SetTariff / InjectBankCapital / ExchangeCurrency / TransferMoney / SetMarketDecree 等），设 mapped=true，outcome="approved"，并给出 command（op_type、mandate_id、target_id、payload）。
3. 若条款请求的事项不在系统当前命令支持范围内、缺乏必要实体目标或参数模糊，设 mapped=false，outcome="deferred"，填写清晰的 unmapped_reason 与 suggested_capability。
4. 若条款明确超出该席授权（没有对应有效 mandate），设 mapped=false，outcome="rejected_unauthorized"，说明缺失哪类授权。

只返回 JSON：
{
  "translations": [
    {
      "item_id": "条款 ID",
      "mapped": true,
      "outcome": "approved",
      "authority_basis": "委托编号与权限依据",
      "evidence": "原文证据",
      "command": {
        "op_type": "SetPolicyRate",
        "mandate_id": "...",
        "target_id": "...",
        "payload": { "policy_rate": 0.04 }
      }
    }
  ]
}`;

function validateCommandPayload(opType: CommandKind, payload: Record<string, unknown>): boolean {
  switch (opType) {
    case "SetPolicyRate":
      return typeof payload.policy_rate === "number" && Number.isFinite(payload.policy_rate) && payload.policy_rate >= 0 && payload.policy_rate <= 1 &&
        (payload.min_reserve_ratio === undefined || (typeof payload.min_reserve_ratio === "number" && Number.isFinite(payload.min_reserve_ratio) && payload.min_reserve_ratio >= 0 && payload.min_reserve_ratio <= 1));
    case "SetTariff":
      return typeof payload.unit_tariff === "number" && Number.isFinite(payload.unit_tariff) && payload.unit_tariff >= 0;
    case "InjectBankCapital":
      return typeof payload.qty === "number" && Number.isFinite(payload.qty) && payload.qty > 0;
    case "ExchangeCurrency":
      return typeof payload.from_currency === "string" && payload.from_currency.length > 0 &&
        typeof payload.to_currency === "string" && payload.to_currency.length > 0 &&
        typeof payload.qty === "number" && Number.isFinite(payload.qty) && payload.qty > 0;
    case "TransferMoney":
      return typeof payload.recipient === "string" && payload.recipient.length > 0 &&
        typeof payload.qty === "number" && Number.isFinite(payload.qty) && payload.qty > 0;
    case "SetMarketDecree":
      return Object.keys(payload).length > 0;
    default:
      return true;
  }
}

function resolveAuthorizedMandate(
  seatMandates: readonly Mandate[],
  opType: CommandKind,
  mandateId?: string,
  targetId?: string,
): Mandate | undefined {
  const requiredAction = OP_TO_MANDATE_ACTION[opType];
  if (!requiredAction) return undefined;
  return seatMandates.find(m =>
    m.active &&
    m.action === requiredAction &&
    (mandateId === undefined || m.id === mandateId) &&
    (targetId === undefined || m.target_ref === targetId),
  );
}

function tryDeterministicTranslation(
  item: DecisionSubmission["items"][number],
  seatMandates: readonly Mandate[],
): { readonly commandSpec: z.output<typeof deterministicJsonCmdSchema>; readonly mandate: Mandate; readonly basis: string } | undefined {
  const raw = item.raw_order.trim();

  // 1. Explicit structured directive embedded by agent or test harness: CMD_JSON:{...}
  const cmdMarker = raw.match(/CMD_JSON:\s*(\{[\s\S]*\})/u);
  if (cmdMarker?.[1]) {
    try {
      const parsed = deterministicJsonCmdSchema.safeParse(JSON.parse(cmdMarker[1]));
      if (parsed.success) {
        const opType = parsed.data.op_type as CommandKind;
        const mandate = resolveAuthorizedMandate(seatMandates, opType, parsed.data.mandate_id, parsed.data.target_id);
        if (mandate && validateCommandPayload(opType, parsed.data.payload)) {
          return {
            commandSpec: parsed.data,
            mandate,
            basis: `结构化命令直接匹配委托 ${mandate.id} (${mandate.action})`,
          };
        }
      }
    } catch {
      // Fall through to natural-language patterns
    }
  }

  // 2. Policy rate directive: e.g. "policy_rate=0.04" or "政策利率调整为 4.5%"
  const rateKvMatch = raw.match(/policy_rate\s*[=:]\s*(\d+(?:\.\d+)?)/iu);
  const ratePctMatch = raw.match(/(?:央行|基准|政策|贴现)?利率[^0-9]{0,12}(\d+(?:\.\d+)?)\s*%/u);
  if (rateKvMatch?.[1] || ratePctMatch?.[1]) {
    const rate = rateKvMatch?.[1] ? Number(rateKvMatch[1]) : Number(ratePctMatch![1]) / 100;
    const mandate = resolveAuthorizedMandate(seatMandates, "SetPolicyRate");
    if (mandate && Number.isFinite(rate) && rate >= 0 && rate <= 1) {
      return {
        commandSpec: {
          op_type: "SetPolicyRate",
          mandate_id: mandate.id,
          target_id: mandate.target_ref,
          apply_phase: "pre_stage1",
          payload: { policy_rate: Number(rate.toFixed(6)) },
        },
        mandate,
        basis: `委托 ${mandate.id} 授权调整目标 ${mandate.target_ref} 货币政策利率`,
      };
    }
  }

  // 3. Tariff directive: e.g. "unit_tariff=0.25 on link:A-B"
  const tariffMatch = raw.match(/unit_tariff\s*[=:]\s*(\d+(?:\.\d+)?)/iu);
  if (tariffMatch?.[1]) {
    const tariff = Number(tariffMatch[1]);
    const matchedMandate = seatMandates.find(m => m.active && m.action === "set_tariff" && raw.includes(m.target_ref)) ??
      resolveAuthorizedMandate(seatMandates, "SetTariff");
    if (matchedMandate && Number.isFinite(tariff) && tariff >= 0) {
      return {
        commandSpec: {
          op_type: "SetTariff",
          mandate_id: matchedMandate.id,
          target_id: matchedMandate.target_ref,
          apply_phase: "pre_stage1",
          payload: { unit_tariff: tariff },
        },
        mandate: matchedMandate,
        basis: `委托 ${matchedMandate.id} 授权调整通道 ${matchedMandate.target_ref} 关税`,
      };
    }
  }

  return undefined;
}

export interface AdjudicateFrozenRoundParams {
  readonly world: CanonicalWorldSnapshot;
  readonly input: AdjudicationInput;
  readonly seatOperators: Readonly<Record<string, string>>;
  readonly mode: "hybrid" | "llm" | "deterministic";
  readonly bundleId: string;
  readonly simDate?: string | undefined;
  readonly rulesVersion?: string | undefined;
  readonly llm?: {
    readonly baseUrl: string;
    readonly apiKey: string;
    readonly model: string;
    readonly timeoutMs?: number | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly fetchImpl?: typeof fetch | undefined;
  } | undefined;
  readonly unmappedStore?: UnmappedOrdersStore | undefined;
}

export async function adjudicateFrozenRound(params: AdjudicateFrozenRoundParams): Promise<{
  readonly bundle: TurnBundle;
  readonly unmapped: readonly UnmappedOrderRecord[];
  readonly translated_count: number;
  readonly usage: readonly ModelUsage[];
}> {
  const { world, input, seatOperators, mode, bundleId } = params;
  const rulesVersion = params.rulesVersion ?? "pilot-gm/1.0";
  const roundId = input.anchor.round_id ?? `${bundleId}-round`;
  const simDate = params.simDate ?? input.briefings[0]?.sim_date ?? `tick-${input.anchor.turn}`;

  const rulings: AdjudicationRuling[] = [];
  const commands: WorldCommand[] = [];
  const unmapped: UnmappedOrderRecord[] = [];
  const usage: ModelUsage[] = [];
  let cmdSeq = 0;
  let translatedCount = 0;

  const recordUnmapped = (seatId: string, item: DecisionSubmission["items"][number], reason: string, suggested?: string): void => {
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

  for (const frozen of input.submissions) {
    const decision = frozen.decision;
    const seatId = decision.seat_id;
    const operatorId = seatOperators[seatId] ?? `agent/${seatId}`;
    const briefing = input.briefings.find(b => b.seat_id === seatId);
    const seatMandates = collectSeatMandates(world, briefing);

    const pendingForLlm: DecisionSubmission["items"][number][] = [];

    for (const item of decision.items) {
      const rulingId = `${seatId}/${item.item_id}`;
      let condRes: AdjudicationRuling["condition_resolution"] | undefined;
      if (item.conditional) {
        if (!briefing) {
          rulings.push({
            ruling_id: rulingId,
            source_type: "seat_item",
            source_ref: item.item_id,
            source_seat_id: seatId,
            outcome: "deferred",
            authority_basis: "缺少对应简报上下文",
            evidence: item.raw_order.slice(0, 120),
            command_ids: [],
          });
          continue;
        }
        condRes = resolveCondition(item.conditional, seatId, briefing, input.offers, []);
        if (condRes.chosen_branch !== "triggered") {
          rulings.push({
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
          continue;
        }
      }

      if (mode !== "llm") {
        const matched = tryDeterministicTranslation(item, seatMandates);
        if (matched) {
          cmdSeq += 1;
          const cmdId = `cmd/${input.anchor.turn}/${cmdSeq}`;
          const applyPhase = item.conditional?.eval_point === "post_stage4"
            ? "post_stage6"
            : (matched.commandSpec.apply_phase ?? "pre_stage1");
          const cmd = buildWorldCommand({
            cmdId,
            rulingId,
            seatId,
            operatorId,
            effectiveTick: input.anchor.turn,
            quantityPolicy: item.mode_hint ?? "best_effort",
            applyPhase,
            economicSubstep: matched.commandSpec.economic_substep,
            mandate: matched.mandate,
            opType: matched.commandSpec.op_type as CommandKind,
            payload: matched.commandSpec.payload,
          });
          commands.push(cmd);
          translatedCount += 1;
          rulings.push({
            ruling_id: rulingId,
            source_type: "seat_item",
            source_ref: item.item_id,
            source_seat_id: seatId,
            outcome: "approved",
            authority_basis: matched.basis,
            evidence: item.raw_order.slice(0, 200),
            command_ids: [cmdId],
            ...(condRes ? { condition_resolution: condRes } : {}),
          });
          continue;
        }
      }

      if ((mode === "hybrid" || mode === "llm") && params.llm) {
        pendingForLlm.push(item);
        continue;
      }

      const reason = "确定性规则未能将自然语言决策条款映射为已授权引擎命令";
      recordUnmapped(seatId, item, reason, "gm_llm_or_cmd_json");
      rulings.push({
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
    }

    if (pendingForLlm.length > 0 && params.llm) {
      const llmOutcome = await translateWithGmLlm({
        llm: params.llm,
        seatId,
        mandates: seatMandates,
        items: pendingForLlm,
        simDate,
      });
      if (llmOutcome.usage) usage.push(llmOutcome.usage);

      for (const item of pendingForLlm) {
        const rulingId = `${seatId}/${item.item_id}`;
        const condRes = item.conditional && briefing
          ? resolveCondition(item.conditional, seatId, briefing, input.offers, [])
          : undefined;
        const t = llmOutcome.byItemId.get(item.item_id);
        if (t?.mapped && t.command) {
          const opType = t.command.op_type as CommandKind;
          const mandate = resolveAuthorizedMandate(seatMandates, opType, t.command.mandate_id, t.command.target_id);
          if (mandate && validateCommandPayload(opType, t.command.payload)) {
            cmdSeq += 1;
            const cmdId = `cmd/${input.anchor.turn}/${cmdSeq}`;
            const applyPhase = item.conditional?.eval_point === "post_stage4"
              ? "post_stage6"
              : (t.command.apply_phase ?? "pre_stage1");
            commands.push(buildWorldCommand({
              cmdId,
              rulingId,
              seatId,
              operatorId,
              effectiveTick: input.anchor.turn,
              quantityPolicy: item.mode_hint ?? "best_effort",
              applyPhase,
              economicSubstep: t.command.economic_substep,
              mandate,
              opType,
              payload: t.command.payload,
            }));
            translatedCount += 1;
            rulings.push({
              ruling_id: rulingId,
              source_type: "seat_item",
              source_ref: item.item_id,
              source_seat_id: seatId,
              outcome: t.outcome === "approved_capped" ? "approved" : (t.outcome ?? "approved"),
              authority_basis: t.authority_basis ?? `GM 转译匹配委托 ${mandate.id}`,
              evidence: t.evidence ?? item.raw_order.slice(0, 200),
              command_ids: [cmdId],
              ...(condRes ? { condition_resolution: condRes } : {}),
            });
            continue;
          }
          const rejectReason = `GM 建议命令 ${opType} 缺少有效授权委托或参数不合法`;
          recordUnmapped(seatId, item, rejectReason, opType);
          rulings.push({
            ruling_id: rulingId,
            source_type: "seat_item",
            source_ref: item.item_id,
            source_seat_id: seatId,
            outcome: "rejected_unauthorized",
            authority_basis: rejectReason,
            evidence: item.raw_order.slice(0, 200),
            command_ids: [],
            ...(condRes ? { condition_resolution: condRes } : {}),
          });
          continue;
        }

        const reason = t?.unmapped_reason ?? "GM 转译判定当前条款尚无直接对应的引擎命令";
        recordUnmapped(seatId, item, reason, t?.suggested_capability);
        rulings.push({
          ruling_id: rulingId,
          source_type: "seat_item",
          source_ref: item.item_id,
          source_seat_id: seatId,
          outcome: t?.outcome === "rejected_unauthorized" ? "rejected_unauthorized" : "deferred",
          authority_basis: t?.authority_basis ?? reason,
          evidence: t?.evidence ?? item.raw_order.slice(0, 200),
          command_ids: [],
          ...(condRes ? { condition_resolution: condRes } : {}),
        });
      }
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
    frozen_submission_hashes: input.submissions.map(s => s.content_hash),
    loaded_skills: ["gm-turn-adjudication@0.3.0"],
    rulings,
    commands,
  };

  return { bundle, unmapped, translated_count: translatedCount, usage };
}

function collectSeatMandates(world: CanonicalWorldSnapshot, briefing?: BriefingPacket): readonly Mandate[] {
  const listed = briefing?.views.mandates ?? [];
  const resolved: Mandate[] = [];
  const seen = new Set<Id>();
  for (const row of listed) {
    if (!row || typeof row !== "object" || !("id" in row)) continue;
    const id = String((row as { id: unknown }).id);
    const mandate = world.mandates[id];
    if (mandate && !seen.has(id)) {
      seen.add(id);
      resolved.push(mandate);
    }
  }
  return resolved;
}

function buildWorldCommand(args: {
  readonly cmdId: Id;
  readonly rulingId: Id;
  readonly seatId: Id;
  readonly operatorId: Id;
  readonly effectiveTick: number;
  readonly quantityPolicy: "strict" | "best_effort";
  readonly applyPhase: "pre_stage1" | "stage4_logistics" | "post_stage6";
  readonly economicSubstep?: 1 | 2 | 3 | undefined;
  readonly mandate: Mandate;
  readonly opType: CommandKind;
  readonly payload: Record<string, unknown>;
}): WorldCommand {
  return {
    cmd_id: args.cmdId,
    source_ruling_id: args.rulingId,
    source_type: "seat_item",
    apply_phase: args.applyPhase,
    ...(args.economicSubstep !== undefined ? { economic_substep: args.economicSubstep } : {}),
    authority_claim: {
      seat_id: args.seatId,
      operator_id: args.operatorId,
      principal_id: args.mandate.principal_id,
      actor_id: args.mandate.agent_id,
      mandate_id: args.mandate.id,
      target_id: args.mandate.target_ref,
      effective_tick: args.effectiveTick,
    },
    quantity_policy: args.quantityPolicy,
    op_type: args.opType,
    payload: args.payload,
  } as unknown as WorldCommand;
}

async function translateWithGmLlm(params: {
  readonly llm: NonNullable<AdjudicateFrozenRoundParams["llm"]>;
  readonly seatId: string;
  readonly mandates: readonly Mandate[];
  readonly items: readonly DecisionSubmission["items"][number][];
  readonly simDate: string;
}): Promise<{
  readonly byItemId: Map<string, z.output<typeof llmGmReplySchema>["translations"][number]>;
  readonly usage?: ModelUsage | undefined;
}> {
  const endpointUrl = modelEndpoint(params.llm.baseUrl);
  const timeout = AbortSignal.timeout(params.llm.timeoutMs ?? 60_000);
  const signal = params.llm.signal ? AbortSignal.any([params.llm.signal, timeout]) : timeout;
  const response = await requestModel(
    endpointUrl,
    params.llm.apiKey,
    {
      model: params.llm.model,
      messages: [
        { role: "system", content: GM_TRANSLATOR_SYSTEM_PROMPT },
        {
          role: "user",
          content: JSON.stringify({
            sim_date: params.simDate,
            seat_id: params.seatId,
            mandates: params.mandates.map(m => ({
              id: m.id,
              action: m.action,
              target_ref: m.target_ref,
              agent_id: m.agent_id,
              principal_id: m.principal_id,
            })),
            items: params.items,
          }),
        },
      ],
      response_format: { type: "json_object" },
    },
    signal,
    params.llm.fetchImpl,
  );
  if (!response.ok) {
    throw await modelFailure(response, params.llm.apiKey);
  }
  const reply = await response.json() as ChatCompletionReply | null;
  const measured = modelUsage(reply?.usage);
  const content = reply?.choices?.[0]?.message?.content;
  const byItemId = new Map<string, z.output<typeof llmGmReplySchema>["translations"][number]>();
  if (typeof content === "string") {
    try {
      const parsed = llmGmReplySchema.safeParse(JSON.parse(stripJsonFence(content)));
      if (parsed.success) {
        for (const item of parsed.data.translations) byItemId.set(item.item_id, item);
      }
    } catch {
      // Leave map empty so items safely record as unmapped/deferred.
    }
  }
  return { byItemId, usage: measured };
}
