import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { pendingLetter, budgetTermConflict, classificationSchema, decisionEffectiveMonth, decisionSubstep, suggestDecisionIntent, policyHold } from "@worldsim/runtime/decision-intent";
import { loadProjectSkills } from "./project-skills.js";
import { dependencyOrder, type CanonicalWorldSnapshot, type Id, type Mandate, type WorldCommand } from "@worldsim/core";

type CommandKind = WorldCommand["op_type"];
import {
  resolveCondition,
  structuredCommandAction,
  type AdjudicationInput,
  type AdjudicationRuling,
  type BriefingPacket,
  type DecisionSubmission,
  type DecisionIntent,
  type SubmissionItem,
  type TurnBundle,
} from "@worldsim/runtime";
import {
  buildPromptCacheKey,
  callModel,
  stripJsonFence,
  type LlmApiFormat,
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
  RedirectUnitSupply: "transfer_inventory",
  CancelFreightReservation: "cancel_freight_reservation",
  CommitEmptyVoyage: "operate_voyage",
  CancelVoyage: "operate_voyage",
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
  SetTaxRates: "set_tax_rates",
  UpdateBudgetLine: "update_budget_line",
  SetPolicyRate: "set_policy_rate",
  InjectBankCapital: "inject_bank_capital",
  SetMarketDecree: "set_market_decree",
  ExchangeCurrency: "exchange_currency",
};

const DEFAULT_APPLY_PHASE: Partial<Record<CommandKind, WorldCommand["apply_phase"]>> = {
  TransferInventory: "stage4_logistics", RedirectUnitSupply: "stage4_logistics",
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
    intent: classificationSchema.optional(),
    quantity_cap: z.number().optional(),
    requested_qty: z.number().optional(),
    quantity_unit: z.string().max(160).optional(),
    authority_basis: z.string().min(1).max(300).optional(),
    evidence: z.string().min(1).max(500).optional(),
    command: deterministicJsonCmdSchema.optional(),
    commands: z.array(deterministicJsonCmdSchema).min(1).max(6).optional(),
    unmapped_reason: z.string().min(1).max(300).optional(),
    suggested_capability: z.string().min(1).max(160).optional(),
  })),
});

type Translation = z.output<typeof llmGmReplySchema>["translations"][number];

// 原单不改写。独立核对否定、条件与办理请求，避免数值匹配直接产生反向命令。
function reviewIntent(item: SubmissionItem, translation?: Translation): DecisionIntent {
  const inferred = suggestDecisionIntent(item);
  const original = item.intent ?? inferred;
  const conflicts = [
    original.ambiguity,
    inferred.kind !== "unclear" && inferred.kind !== original.kind && `原文提示 ${inferred.kind}，原单声明 ${original.kind}`,
    item.structured && original.kind !== "execute" && "结构化执行命令与原意不符",
    translation?.intent?.ambiguity,
    original.target_id && translation?.intent?.target_id && original.target_id !== translation.intent.target_id &&
      "转译建议的办理对象与原单不符",
    translation?.intent && translation.intent.kind !== original.kind &&
      `转译建议 ${translation.intent.kind}（${translation.intent.basis}），与原意 ${original.kind} 不符`,
  ].filter(Boolean);
  if (conflicts.length) return { ...original, ambiguity: conflicts.join("。").slice(0, 8000) };
  // 解释留在原单。对一致的立场或维持意图用原话作裁定依据，避免把席位的动机当作引文。
  if ((original.kind === "maintain" || original.kind === "stance") && inferred.kind === original.kind)
    return { ...original, basis: item.raw_order.trim().slice(0,8000) };
  return original;
}

function checkCap(t: Translation, commands: readonly { payload: Record<string, unknown> }[]) {
  const { quantity_cap, requested_qty, quantity_unit } = t;
  if (quantity_cap === undefined || quantity_cap <= 0 || requested_qty === undefined || requested_qty <= quantity_cap ||
    !quantity_unit?.trim() || !t.evidence?.trim() || !commands.length) return;
  let total = 0;
  for (const { payload } of commands) {
    const qty = asPositiveNumber(payload.qty);
    if (!qty) return;
    total += qty;
  }
  if (total > quantity_cap + 1e-9) return;
  return { quantity_cap, requested_qty, quantity_unit: quantity_unit.trim() };
}

const GM_TRANSLATOR_SYSTEM_PROMPT = `你是 WorldSimulator 引擎的 GM 指令转译官。
你的职责是将决策席提交的自然语言决策条款（raw_order）严格转译为该席位授权范围内可执行的结构化 WorldCommand，不得越权，也不得捏造不存在的授权或实体。

各可执行命令的精确格式与约束：
1. SetPolicyRate（央行月政策利率；硬上限 0.25，典型范围 0.001–0.015，如 0.005≈年化6%；若原文给出年利率 X%，须折算为 X/100/12）：
   - target_id: <国家代码，如 "DE">（对应 action="set_policy_rate" 的 mandate.target_ref）
   - payload: { "policy_rate": 0.005, "min_reserve_ratio": 0.1 }（min_reserve_ratio 可选，须在 [0, 1)）
2. TransferMoney（财政拨款/单笔转账）：
   - target_id: <付款国库 actor_id，即 transfer_money 授权中的 target_ref，如 "ES-CENTRAL/treasury">
   - payload: { "recipient": "<收款方 actor_id，如 ES-CENTRAL/workers>", "qty": <正数金额> }
3. SetTariff（调整入境贸易通道关税；支持从价税率、分商品从价税率或从量关税）：
   - target_id: <入境运输通道 ID，如 "FR-SOUTH->ES-NORTH">（对应 action="set_tariff" 的 mandate.target_ref；A->B 表示由 B 所在国对从 A 进入 B 的进口货物征税）
   - payload: 若原文为百分比关税（如 5% / 从价 5%），优先使用 { "ad_valorem_rate": 0.05 }（小数 0..2，可附带 "goods": { "steel": 0.1 }）；仅在原文明确给出单位从量金额时使用 { "unit_tariff": <非负实数> }（可与 ad_valorem_rate/goods 并存，未指定 unit_tariff 时会自动清零旧从量关税）。分商品税率的键必须使用 commodity_catalog 内的商品编号。
4. InjectBankCapital（向本国同币商业银行信用池注资）：
   - target_id: <受助信用池 actor_id，如 "ES-CENTRAL/bank">
   - payload: { "qty": <正数金额> }
5. ExchangeCurrency（外汇兑换）：
   - target_id: <国库 actor_id，即 exchange_currency 授权中的 target_ref>
   - payload: { "from_currency": "<卖出币种代码>", "to_currency": "<买入币种代码>", "qty": <正数金额> }
6. SetMarketDecree（市场调节法令，限价/税率）：
   - target_id: <市场区 ID，如 "ES-CENTRAL">
   - payload: Partial<MarketDecree>，常用字段 {"price_caps":{"grain":10},"tax_code":{"corporate_profit_tax":0.2}}
7. SetTaxRates（调整国家宏观税率；对应 action="set_tax_rates" 的授权）：
   - target_id: <国家代码，如 "ES">
   - payload: { "corporate_profit_tax"?: <0..0.8>, "wealth_tax_rate"?: <0..0.25>, "inventory_tax_rate"?: <0..0.25>, "sales_tax_by_good"?: { "<good_id>": <0..0.8> }, "sales_tax_by_tier"?: { "L1"|"L2"|"industrial"|"strategic": <0..0.8> } }
8. UpdateBudgetLine（调整常设财政预算科目上限或参数；对应 action="update_budget_line" 的授权）：
   - target_id: <国家代码，如 "ES">
   - payload: { "kind": "public_service"|"military_upkeep"|"public_works"|"social_transfer"|"procurement", "monthly_cap": <非负上限，0 表示停用>, "good_id"?: "<good>", "qty"?: <数量>, "max_price"?: <上限价>, "pay_per_personnel"?: <每名人员每月本币金额>, "wage_share"?: <工资份额 0..1>, "contractor_id"?: "<同国承包方>", "per_capita_amount"?: <人均金额>, "max_l1_satisfaction"?: <0..1> }
   - 临时调整现有科目上限，加 duration_months 为含起始月的月数，只保留 kind、monthly_cap 和可选的商品标识。期满自动恢复。新工程必须有实际承包方，不能把应急预备金当作承包付款。补件前暂缓。
9. TransferInventory（实物调拨及跨期预约；对应 action="transfer_inventory" 的授权）：
   - target_id 为发货账户，apply_phase 使用 "stage4_logistics"。
   - payload 包含 recipient、good、qty。仅在已启用实体履约、资料明确时填写 from_node_id、to_node_id、earliest_departure_month 和 latest_arrival_month。月份采用剧本自开局起的经济月编号。
10. CancelFreightReservation（撤销待发预约；对应 action="cancel_freight_reservation" 的授权）：
   - target_id 为预约付款账户，apply_phase 使用 "pre_stage1"。payload 包含 reservation_id，使用席位回执中的预约编号。
11. CommitEmptyVoyage / CancelVoyage（确认空驶或取消未发航次；对应 action="operate_voyage" 的授权）：
   - target_id 为承运账户，apply_phase 使用 "pre_stage1"，payload 包含已知的 voyage_id。

规则：
- 你会收到本席在简报中获准的委托清单（mandates，含 id、action、target_ref、agent_id、principal_id）与待转译条款（items）。
- 若单条条款包含多项独立且均已获权的可执行操作（例如同时向两个地区转账），可返回 "commands": [cmd1, cmd2, ...]（最多 6 条）；单个操作返回 "command" 即可。
- 若某条款明确是“维持现状 / 暂不调整 / 保持当前参数 / 否决提案”等无需改动世界状态的合规决策，设 mapped=true, outcome="approved"，不要输出 command/commands，并在 authority_basis 中写明确认维持现状的依据。
- 如果需要尚未完成的议事或双边条款审签，或者缺少相应权源、目标或量纲，设 mapped=false，outcome="deferred" 或 "rejected_unauthorized"，明确填写 unmapped_reason 与 suggested_capability。预算额度和采购数量是上限，实际支出与成交由结算给出。

只返回单个 JSON 对象，示例：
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
        "payload": { "policy_rate": 0.005 }
      }
    }
  ]
}`;

function isFiniteInRange(value: unknown, min: number, max: number, exclusiveMax = false): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= min && (exclusiveMax ? value < max : value <= max);
}

function isRateRecordValid(raw: unknown, max: number): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const entries = Object.entries(raw as Record<string, unknown>);
  return entries.length > 0 && entries.every(([, v]) => isFiniteInRange(v, 0, max));
}

const ALLOWED_BUDGET_LINE_KINDS = new Set([
  "public_service",
  "military_upkeep",
  "public_works",
  "social_transfer",
  "procurement",
]);

function validateCommandPayload(opType: CommandKind, payload: Record<string, unknown>): boolean {
  switch (opType) {
    case "SetPolicyRate":
      return typeof payload.policy_rate === "number" && Number.isFinite(payload.policy_rate) && payload.policy_rate >= 0 && payload.policy_rate <= 0.25 &&
        (payload.min_reserve_ratio === undefined || (typeof payload.min_reserve_ratio === "number" && Number.isFinite(payload.min_reserve_ratio) && payload.min_reserve_ratio >= 0 && payload.min_reserve_ratio < 1));
    case "SetTariff": {
      const hasUnit = payload.unit_tariff !== undefined;
      const hasAdVal = payload.ad_valorem_rate !== undefined;
      const hasGoods = payload.goods !== undefined;
      if (!hasUnit && !hasAdVal && !hasGoods) return false;
      if (hasUnit && !isFiniteInRange(payload.unit_tariff, 0, Infinity)) return false;
      if (hasAdVal && !isFiniteInRange(payload.ad_valorem_rate, 0, 2)) return false;
      if (hasGoods && !isRateRecordValid(payload.goods, 2)) return false;
      return true;
    }
    case "SetTaxRates": {
      const hasAny = payload.corporate_profit_tax !== undefined ||
        payload.wealth_tax_rate !== undefined ||
        payload.inventory_tax_rate !== undefined ||
        payload.sales_tax_by_good !== undefined ||
        payload.sales_tax_by_tier !== undefined;
      if (!hasAny) return false;
      if (payload.corporate_profit_tax !== undefined && !isFiniteInRange(payload.corporate_profit_tax, 0, 0.8)) return false;
      if (payload.wealth_tax_rate !== undefined && !isFiniteInRange(payload.wealth_tax_rate, 0, 0.25)) return false;
      if (payload.inventory_tax_rate !== undefined && !isFiniteInRange(payload.inventory_tax_rate, 0, 0.25)) return false;
      if (payload.sales_tax_by_good !== undefined && !isRateRecordValid(payload.sales_tax_by_good, 0.8)) return false;
      if (payload.sales_tax_by_tier !== undefined && !isRateRecordValid(payload.sales_tax_by_tier, 0.8)) return false;
      return true;
    }
    case "UpdateBudgetLine":
      return typeof payload.kind === "string" && ALLOWED_BUDGET_LINE_KINDS.has(payload.kind) &&
        (payload.duration_months === undefined ||
          typeof payload.duration_months === "number" && Number.isSafeInteger(payload.duration_months) && payload.duration_months >= 1) &&
        isFiniteInRange(payload.monthly_cap, 0, Infinity);
    case "InjectBankCapital":
      return typeof payload.qty === "number" && Number.isFinite(payload.qty) && payload.qty > 0;
    case "ExchangeCurrency":
      return typeof payload.from_currency === "string" && payload.from_currency.length > 0 &&
        typeof payload.to_currency === "string" && payload.to_currency.length > 0 &&
        typeof payload.qty === "number" && Number.isFinite(payload.qty) && payload.qty > 0;
    case "TransferMoney":
      return typeof payload.recipient === "string" && payload.recipient.length > 0 &&
        typeof payload.qty === "number" && Number.isFinite(payload.qty) && payload.qty > 0;
    case "CancelFreightReservation":
      return typeof payload.reservation_id === "string" && payload.reservation_id.length > 0;
    case "CommitEmptyVoyage":
    case "CancelVoyage":
      return typeof payload.voyage_id === "string" && payload.voyage_id.length > 0;
    case "SetMarketDecree":
      return Object.keys(payload).length > 0;
    default:
      return true;
  }
}

function asTrimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asPositiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function asNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function normalizeCommandPayload(
  opType: CommandKind,
  rawPayload: Record<string, unknown>,
  rawTargetId: string | undefined,
  mandate: Mandate,
): Record<string, unknown> {
  switch (opType) {
    case "TransferMoney": {
      const recipient = asTrimmedString(rawPayload.recipient)
        ?? asTrimmedString(rawPayload.to)
        ?? asTrimmedString(rawPayload.recipient_id)
        ?? asTrimmedString(rawPayload.target_actor_id)
        ?? asTrimmedString(rawPayload.payee)
        ?? (rawTargetId && rawTargetId !== mandate.target_ref && rawTargetId !== mandate.agent_id ? rawTargetId : undefined);
      const qty = asPositiveNumber(rawPayload.qty) ?? asPositiveNumber(rawPayload.amount) ?? asPositiveNumber(rawPayload.value);
      return {
        ...rawPayload,
        ...(recipient !== undefined ? { recipient } : {}),
        ...(qty !== undefined ? { qty } : {}),
      };
    }
    case "InjectBankCapital": {
      const qty = asPositiveNumber(rawPayload.qty) ?? asPositiveNumber(rawPayload.amount) ?? asPositiveNumber(rawPayload.value);
      return qty !== undefined ? { ...rawPayload, qty } : rawPayload;
    }
    case "ExchangeCurrency": {
      const fromCurrency = asTrimmedString(rawPayload.from_currency) ?? asTrimmedString(rawPayload.from);
      const toCurrency = asTrimmedString(rawPayload.to_currency) ?? asTrimmedString(rawPayload.to);
      const qty = asPositiveNumber(rawPayload.qty) ?? asPositiveNumber(rawPayload.amount);
      return {
        ...rawPayload,
        ...(fromCurrency !== undefined ? { from_currency: fromCurrency } : {}),
        ...(toCurrency !== undefined ? { to_currency: toCurrency } : {}),
        ...(qty !== undefined ? { qty } : {}),
      };
    }
function asRateDecimal(value: unknown, pctUnit = false): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return pctUnit ? value / 100 : value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    const pctMatch = trimmed.match(/^(\d+(?:\.\d+)?)\s*%$/u);
    if (pctMatch?.[1]) return Number(pctMatch[1]) / 100;
    if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
      const n = Number(trimmed);
      return pctUnit ? n / 100 : n;
    }
  }
  return undefined;
}

function normalizeRateRecord(raw: unknown): Record<string, number> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const rate = asRateDecimal(v);
    if (rate === undefined) return undefined;
    out[k] = rate;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

    case "SetTariff": {
      const pctFromField = asRateDecimal(rawPayload.ad_valorem_pct, true);
      const pctStringFromRate = typeof rawPayload.rate === "string" && rawPayload.rate.includes("%")
        ? asRateDecimal(rawPayload.rate)
        : typeof rawPayload.tariff === "string" && rawPayload.tariff.includes("%")
          ? asRateDecimal(rawPayload.tariff)
          : undefined;
      const adValoremRate = asRateDecimal(rawPayload.ad_valorem_rate)
        ?? asRateDecimal(rawPayload.ad_valorem_tariff)
        ?? pctFromField
        ?? pctStringFromRate;
      const unitTariff = adValoremRate !== undefined
        ? asNonNegativeNumber(rawPayload.unit_tariff)
        : (asNonNegativeNumber(rawPayload.unit_tariff)
          ?? (pctStringFromRate === undefined ? (asNonNegativeNumber(rawPayload.tariff) ?? asNonNegativeNumber(rawPayload.rate)) : undefined));
      const goods = normalizeRateRecord(rawPayload.goods ?? rawPayload.good_ad_valorem_tariffs);
      return {
        ...(unitTariff !== undefined ? { unit_tariff: unitTariff } : {}),
        ...(adValoremRate !== undefined ? { ad_valorem_rate: adValoremRate } : {}),
        ...(goods !== undefined ? { goods } : {}),
      };
    }
    case "SetTaxRates": {
      const corp = asRateDecimal(rawPayload.corporate_profit_tax);
      const wealth = asRateDecimal(rawPayload.wealth_tax_rate);
      const inv = asRateDecimal(rawPayload.inventory_tax_rate);
      const byGood = normalizeRateRecord(rawPayload.sales_tax_by_good);
      const byTier = normalizeRateRecord(rawPayload.sales_tax_by_tier);
      return {
        ...(corp !== undefined ? { corporate_profit_tax: corp } : {}),
        ...(wealth !== undefined ? { wealth_tax_rate: wealth } : {}),
        ...(inv !== undefined ? { inventory_tax_rate: inv } : {}),
        ...(byGood !== undefined ? { sales_tax_by_good: byGood } : {}),
        ...(byTier !== undefined ? { sales_tax_by_tier: byTier } : {}),
      };
    }
    case "UpdateBudgetLine": {
      const { enabled, cap } = rawPayload;
      const disabled = enabled === false;
      const monthlyCap = disabled
        ? 0
        : (asNonNegativeNumber(rawPayload.monthly_cap) ?? asNonNegativeNumber(cap));
      const kind = asTrimmedString(rawPayload.kind);
      const maxL1 = asNonNegativeNumber(rawPayload.max_l1_satisfaction);
      const perCapita = asNonNegativeNumber(rawPayload.per_capita_amount);
      const goodId = asTrimmedString(rawPayload.good_id);
      const qty = asNonNegativeNumber(rawPayload.qty);
      const maxPrice = asNonNegativeNumber(rawPayload.max_price);
      const pay = asNonNegativeNumber(rawPayload.pay_per_personnel);
      const wageShare = asRateDecimal(rawPayload.wage_share);
      const contractor = asTrimmedString(rawPayload.contractor_id);
      return {
        ...(kind !== undefined ? { kind } : {}),
        ...(monthlyCap !== undefined ? { monthly_cap: monthlyCap } : {}),
        ...(rawPayload.duration_months !== undefined ? {duration_months:rawPayload.duration_months} : {}),
        ...(maxL1 !== undefined ? { max_l1_satisfaction: maxL1 } : {}),
        ...(perCapita !== undefined ? { per_capita_amount: perCapita } : {}),
        ...(goodId !== undefined ? { good_id: goodId } : {}),
        ...(qty !== undefined ? { qty } : {}),
        ...(maxPrice !== undefined ? { max_price: maxPrice } : {}),
        ...(pay !== undefined ? { pay_per_personnel: pay } : {}),
        ...(wageShare !== undefined ? { wage_share: wageShare } : {}),
        ...(contractor !== undefined ? { contractor_id: contractor } : {}),
      };
    }
    case "SetPolicyRate": {
      const rate = asNonNegativeNumber(rawPayload.policy_rate) ?? asNonNegativeNumber(rawPayload.rate);
      return rate !== undefined ? { ...rawPayload, policy_rate: rate } : rawPayload;
    }
    default:
      return rawPayload;
  }
}

function describeCommandValidationFailure(opType: CommandKind, payload: Record<string, unknown>): string {
  switch (opType) {
    case "TransferMoney":
      return `TransferMoney 缺少合法 recipient 或正数 qty（实际收到键: ${Object.keys(payload).join(",") || "空"}）`;
    case "SetPolicyRate":
      return `SetPolicyRate 要求月利率 policy_rate 在 [0, 0.25] 之间且 min_reserve_ratio < 1（当前 policy_rate=${String(payload.policy_rate)}）`;
    case "SetTariff":
      return `SetTariff 要求合法的非负 unit_tariff、从价税率 ad_valorem_rate (0..2) 或 goods 映射`;
    case "SetTaxRates":
      return `SetTaxRates 要求至少一项合法税率字段 (corporate_profit_tax<=0.8, wealth/inventory<=0.25, sales_tax_*)`;
    case "UpdateBudgetLine":
      return `UpdateBudgetLine 要求合法预算科目 kind 与非负 monthly_cap`;
    case "InjectBankCapital":
      return `InjectBankCapital 要求正数 qty（当前 ${String(payload.qty)}）`;
    case "ExchangeCurrency":
      return "ExchangeCurrency 要求有效的 from_currency、to_currency 与正数 qty";
    case "SetMarketDecree":
      return "SetMarketDecree payload 不能为空";
    default:
      return `${opType} payload 参数校验未通过`;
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
  if (opType === "TransferMoney" || opType === "ExchangeCurrency") {
    return seatMandates.find(m =>
      m.active &&
      m.action === requiredAction &&
      (mandateId === undefined || m.id === mandateId),
    );
  }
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
  mode: "hybrid" | "llm" | "deterministic",
): { readonly commandSpec: z.output<typeof deterministicJsonCmdSchema>; readonly mandate: Mandate; readonly basis: string } | undefined {
  const raw = item.raw_order.trim();
  if (item.structured) {
    const { op_type, target_id, mandate_id, payload } = item.structured;
    const requiredAction = structuredCommandAction(item.structured);
    const mandate = seatMandates.find(grant => grant.active && grant.action === requiredAction &&
      grant.target_ref === target_id && (!mandate_id || grant.id === mandate_id));
    if (!mandate) return undefined;
    return { commandSpec: { op_type, target_id, mandate_id: mandate.id, payload },
      mandate, basis: `结构化条款匹配委托 ${mandate.id}` };
  }

  // 1. Explicit structured directive embedded by agent or test harness: CMD_JSON:{...}
  const cmdMarker = raw.match(/CMD_JSON:\s*(\{[\s\S]*\})/u);
  if (cmdMarker?.[1]) {
    try {
      const parsed = deterministicJsonCmdSchema.safeParse(JSON.parse(cmdMarker[1]));
      if (parsed.success) {
        const opType = parsed.data.op_type as CommandKind;
        const mandate = resolveAuthorizedMandate(seatMandates, opType, parsed.data.mandate_id, parsed.data.target_id);
        if (mandate) {
          const normalized = normalizeCommandPayload(opType, parsed.data.payload, parsed.data.target_id, mandate);
          if (validateCommandPayload(opType, normalized)) {
            return {
              commandSpec: { ...parsed.data, payload: normalized },
              mandate,
              basis: `结构化命令直接匹配委托 ${mandate.id} (${mandate.action})`,
            };
          }
        }
      }
    } catch {
      // Fall through to natural-language patterns
    }
  }

  // 2. Policy rate directive: "policy_rate=0.005" or "月利率 0.5%" / "年利率 6%"
  const rateKvMatch = raw.match(/policy_rate\s*[=:]\s*(\d+(?:\.\d+)?)/iu);
  const ratePctMatch = raw.match(/(?:央行|基准|政策|贴现|月|年)?利率[^0-9]{0,12}(\d+(?:\.\d+)?)\s*%/u);
  let parsedRate: number | undefined;
  let ratePeriodNote = "月政策利率";
  if (rateKvMatch?.[1]) {
    parsedRate = Number(rateKvMatch[1]);
  } else if (ratePctMatch?.[1]) {
    const pct = Number(ratePctMatch[1]);
    if (/(?:年利率|年化|annual|apr)/iu.test(raw)) {
      parsedRate = pct / 100 / 12;
      ratePeriodNote = `由年化利率 ${pct}% 折算为月政策利率`;
    } else if (/(?:月利率|月息|monthly)/iu.test(raw) || pct <= 2.5 || mode === "deterministic") {
      parsedRate = pct / 100;
    }
  }
  if (parsedRate !== undefined) {
    const mandate = resolveAuthorizedMandate(seatMandates, "SetPolicyRate");
    if (mandate && Number.isFinite(parsedRate) && parsedRate >= 0 && parsedRate <= 0.25) {
      return {
        commandSpec: {
          op_type: "SetPolicyRate",
          mandate_id: mandate.id,
          target_id: mandate.target_ref,
          apply_phase: "pre_stage1",
          payload: { policy_rate: Number(parsedRate.toFixed(6)) },
        },
        mandate,
        basis: `委托 ${mandate.id} 授权调整目标 ${mandate.target_ref} ${ratePeriodNote}`,
      };
    }
  }

  // 3. Tariff directive: e.g. "unit_tariff=0.25 on link:A-B" or "ad_valorem_rate=0.05" / "5% 关税"
  const adValMatch = raw.match(/ad_valorem_rate\s*[=:]\s*(\d+(?:\.\d+)?)\s*(%)?/iu)
    ?? raw.match(/(?:从价(?:关税)?|关税|tariff)[^\d%\n]{0,16}(\d+(?:\.\d+)?)\s*(%)/iu);
  if (adValMatch?.[1]) {
    const rawNum = Number(adValMatch[1]);
    const adValRate = adValMatch[2] === "%" ? rawNum / 100 : rawNum;
    const matchedMandate = seatMandates.find(m => m.active && m.action === "set_tariff" && raw.includes(m.target_ref)) ??
      resolveAuthorizedMandate(seatMandates, "SetTariff");
    if (matchedMandate && Number.isFinite(adValRate) && adValRate >= 0 && adValRate <= 2) {
      return {
        commandSpec: {
          op_type: "SetTariff",
          mandate_id: matchedMandate.id,
          target_id: matchedMandate.target_ref,
          apply_phase: "pre_stage1",
          payload: { ad_valorem_rate: adValRate },
        },
        mandate: matchedMandate,
        basis: `委托 ${matchedMandate.id} 授权调整通道 ${matchedMandate.target_ref} 从价关税 (${(adValRate * 100).toFixed(2)}%)`,
      };
    }
  }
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
  readonly politicalAdjudication?: boolean | undefined;
  readonly world: CanonicalWorldSnapshot;
  readonly input: AdjudicationInput;
  readonly seatOperators: Readonly<Record<string, string>>;
  readonly mode: "hybrid" | "llm" | "deterministic";
  readonly bundleId: string;
  readonly simDate?: string | undefined;
  readonly rulesVersion?: string | undefined;
  readonly concurrency?: number | undefined;
  readonly llm?: {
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
  if (input.economy_rules_version && params.rulesVersion && params.rulesVersion !== input.economy_rules_version) {
    throw new Error("转译规则与已冻结的经济规则不一致");
  }
  const rulesVersion = input.economy_rules_version ?? params.rulesVersion ?? "pilot-gm/1.0";
  const roundId = input.anchor.round_id ?? `${bundleId}-round`;
  const simDate = params.simDate ?? input.briefings[0]?.sim_date ?? `tick-${input.anchor.turn}`;
  const llmConcurrency = Math.max(1, params.concurrency ?? 4);
  const commodityCatalog = Object.fromEntries(Object.entries(world.commodities).map(([id, good]) => [id, good.name]));

  const rulings: AdjudicationRuling[] = [];
  const commands: WorldCommand[] = [];
  // 旧式登记仅提供授权。由主持明确排入阶段的独立事件才参与自动编译。
  for (const [id, event] of Object.entries(input.scenario_events ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    if (!event.apply_phase) continue;
    const cmdId = `event/${input.anchor.turn}/${id}`;
    commands.push({
      cmd_id: cmdId, source_type: "scenario_event", source_ruling_id: id, quantity_policy: "strict",
      apply_phase: event.apply_phase, ...(event.economic_substep && { economic_substep: event.economic_substep }),
      authority_claim: { seat_id: null, operator_id: event.operator_id, actor_id: event.actor_id, principal_id: event.principal_id,
        mandate_id: null, target_id: event.target_id, effective_tick: event.effective_tick },
      op_type: event.op_type, payload: event.payload,
    } as WorldCommand);
    rulings.push({ ruling_id: id, source_type: "scenario_event", source_ref: id, outcome: "approved",
      command_ids: [cmdId], authority_basis: "主持在冻结前登记的独立剧本事件", evidence: id });
  }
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

  interface PreResolvedItem {
    readonly item: DecisionSubmission["items"][number];
    readonly condRes?: AdjudicationRuling["condition_resolution"] | undefined;
    readonly status: "awaiting_letter" | "deferred_condition" | "deterministic" | "needs_llm" | "unmapped_deterministic" | "no_action";
    readonly deterministic?: NonNullable<ReturnType<typeof tryDeterministicTranslation>> | undefined;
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
    const briefing = input.briefings.find(b => b.seat_id === seatId);
    const seatMandates = collectSeatMandates(world, briefing);

    const resolvedItems: PreResolvedItem[] = [];
    const pendingForLlm: DecisionSubmission["items"][number][] = [];

    for (const item of dependencyOrder(decision.items, row => row.item_id, row => row.depends_on)) {
      if (item.directive || item.sent_letter_id) {
        resolvedItems.push({ item, status: "no_action" });
        continue;
      }
      const month = decisionEffectiveMonth(item) ??
        (briefing?.economy_start_date && rulesVersion === "dynamic-market-v2" ? briefing.sim_date.slice(0, 7) : undefined);
      const step = month ? decisionSubstep(month, briefing ?? { sim_date: simDate }, rulesVersion) : 1;
      const condRes = item.conditional && briefing
        ? resolveCondition(item.conditional, seatId, briefing, input.offers, commands, step ?? 0) : undefined;
      if (month && !step) {
        resolvedItems.push({ item, condRes, status: "deferred_condition", hold: `计划生效月份 ${month} 不在本次结算内，请在适用轮次重新确认` });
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
        resolvedItems.push({ item, condRes, status:"awaiting_letter" });
        continue;
      }
      if (item.structured && policyHold(item)) {
        resolvedItems.push({ item,condRes,status:"deferred_condition",hold:"原文要求维持政策，结构化条款却要求赋值，请移除调整命令或明确新值" });
        continue;
      }
      const intent = params.politicalAdjudication || item.intent?.kind === "maintain" ? reviewIntent(item) : undefined;
      if (intent && !intent.ambiguity && (intent.kind === "stance" || intent.kind === "maintain") && mode !== "llm") {
        resolvedItems.push({ item, condRes, status: "no_action" });
        continue;
      }
      if ((!intent || intent.kind === "execute" && !intent.ambiguity) && (mode !== "llm" || item.structured)) {
        const matched = tryDeterministicTranslation(item, seatMandates, mode);
        if (matched) {
          if (policyHold(item,matched.commandSpec.op_type)) {
            resolvedItems.push({ item,condRes,status:"no_action" });
            continue;
          }
          const budgetProblem = matched.commandSpec.op_type === "UpdateBudgetLine" &&
            budgetTermConflict(item,matched.commandSpec.payload);
          if (budgetProblem) {
            resolvedItems.push({item,condRes,status:"deferred_condition",hold:budgetProblem});
            continue;
          }
          resolvedItems.push({ item, condRes, status: "deterministic", deterministic: matched, substep });
          continue;
        }
      }
      if (item.structured) {
        resolvedItems.push({ item, condRes, status: "deferred_condition", hold: intent?.ambiguity ?? "结构化条款缺少同客体的已发授权" });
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
  const llmSeats = preparedSeats.filter(s => s.pendingForLlm.length > 0 && params.llm);
  const guide = llmSeats.length && !params.politicalAdjudication ? loadProjectSkills(["gm-turn-adjudication"])[0] : undefined;
  const llmOutcomes = new Map<string, Awaited<ReturnType<typeof translateWithGmLlm>>>();
  if (llmSeats.length > 0 && params.llm) {
    let nextIdx = 0;
    const workers = Math.max(1, Math.min(llmConcurrency, llmSeats.length));
    await Promise.all(Array.from({ length: workers }, async () => {
      while (nextIdx < llmSeats.length) {
        const seatPlan = llmSeats[nextIdx++]!;
        const outcome = await translateWithGmLlm({
          llm: params.llm!,
          politicalAdjudication: params.politicalAdjudication,
          ...(guide && { guide:guide.content }),
          seatId: seatPlan.seatId,
          mandates: seatPlan.seatMandates,
          items: seatPlan.pendingForLlm,
          simDate,
          commodityCatalog,
        });
        llmOutcomes.set(seatPlan.seatId, outcome);
      }
    }));
  }

  for (const seatPlan of preparedSeats) {
    const { seatId, operatorId, briefing, seatMandates } = seatPlan;
    const llmOutcome = llmOutcomes.get(seatId);
    if (llmOutcome?.usage) usage.push(llmOutcome.usage);

    for (const entry of seatPlan.items) {
      const { item, condRes } = entry;
      const rulingId = `${seatId}/${item.item_id}`;
      const t = entry.status === "needs_llm" ? llmOutcome?.byItemId.get(item.item_id) : undefined;
      const intent = params.politicalAdjudication ? reviewIntent(item, t) : undefined;
      const addRuling = (ruling: AdjudicationRuling) => rulings.push(intent ? { intent, ...ruling } : ruling);
      const holdForReview = (reason: string) => {
        recordUnmapped(seatId, item, reason);
        addRuling({ ruling_id: rulingId, source_type: "seat_item", source_ref: item.item_id, source_seat_id: seatId,
          outcome: "deferred", authority_basis: reason, evidence: item.raw_order.slice(0, 200), command_ids: [],
          ...(intent ? { intent: { ...intent, ambiguity: reason } } : {}),
          ...(condRes ? { condition_resolution: condRes } : {}) });
      };
      const needed = (item.depends_on ?? []).map(id => rulings.find(ruling => ruling.source_seat_id === seatId &&
        ruling.source_ref === id)?.command_ids ?? []);
      const dependencies = [...new Set(needed.flat())];
      const holdReason = entry.hold ?? (needed.some(ids => !ids.length) ? "前置条款尚未获准执行" : undefined);
      if (holdReason) {
        recordUnmapped(seatId, item, holdReason);
        addRuling({
          ruling_id: rulingId, source_type: "seat_item", source_ref: item.item_id, source_seat_id: seatId, outcome: "deferred",
          authority_basis: holdReason, evidence: item.raw_order.slice(0, 160), command_ids: [],
          ...(condRes ? { condition_resolution: condRes } : {}),
        });
        continue;
      }

      if (entry.status === "awaiting_letter") {
        addRuling({ ruling_id: rulingId, source_type: "seat_item", source_ref: item.item_id, source_seat_id: seatId,
          outcome: "deferred", authority_basis: "拟发照会缺少投递凭据，请本席核对往来并用 world_send_letter 寄发",
          evidence: item.raw_order.slice(0,200), command_ids: [], ...(condRes ? { condition_resolution: condRes } : {}) });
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

      const declined = t && !t.mapped && (t.outcome === "deferred" || t.outcome === "rejected_unauthorized") &&
        (t.unmapped_reason?.trim() || t.authority_basis?.trim()) && !t.commands?.length && !t.command;
      if (!declined && (intent?.ambiguity || intent?.kind === "unclear")) {
        holdForReview(intent.ambiguity ?? "意图待主持核实");
        continue;
      }
      if (entry.status === "no_action") {
        addRuling({ ruling_id: rulingId, source_type: "seat_item", source_ref: item.item_id, source_seat_id: seatId,
          outcome: "approved", authority_basis: item.sent_letter_id ? "已发照会，仅核对送达，无签约或付款效力" :
            item.directive ? "仅登记组织公务与独立表态，按任期复核" : intent?.kind === "stance" ? "原单仅表明立场" : "原单要求维持现状",
          evidence: item.sent_letter_id ?? item.raw_order, command_ids: [], ...(condRes ? { condition_resolution: condRes } : {}) });
        continue;
      }
      if (entry.status === "deterministic" && entry.deterministic) {
        const matched = entry.deterministic;
        const opType = matched.commandSpec.op_type as CommandKind;
        cmdSeq += 1;
        const cmdId = `cmd/${input.anchor.turn}/${cmdSeq}`;
        const applyPhase = item.conditional?.eval_point === "post_stage4"
          ? "post_stage6"
          : (matched.commandSpec.apply_phase ?? DEFAULT_APPLY_PHASE[opType] ?? "pre_stage1");
        commands.push(buildWorldCommand({
          cmdId,
          rulingId,
          seatId,
          operatorId,
          effectiveTick: input.anchor.turn,
          quantityPolicy: item.execution === "atomic" ? "strict" : item.mode_hint ?? "best_effort",
          applyPhase,
          economicSubstep: entry.substep ?? matched.commandSpec.economic_substep,
          dependencies,
          mandate: matched.mandate,
          opType,
          payload: useCommodityIds(opType, matched.commandSpec.payload, commodityCatalog),
        }));
        translatedCount += 1;
        addRuling({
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

      if (entry.status === "unmapped_deterministic") {
        const reason = "确定性规则未能将自然语言决策条款映射为已授权引擎命令";
        recordUnmapped(seatId, item, reason, "gm_llm_or_cmd_json");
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
      const termProblem = specList.flatMap(spec => spec.op_type === "UpdateBudgetLine"
        ? [budgetTermConflict(item,spec.payload)] : []).find(issue => !!issue);
      if (termProblem) {
        holdForReview(termProblem);
        continue;
      }
      if (specList.some(spec => policyHold(item,spec.op_type))) {
        holdForReview("转译建议与原单不调整政策的要求冲突");
        continue;
      }
      if (intent && specList.length && (intent.kind !== "execute" || t?.outcome === "deferred" ||
        t?.outcome === "rejected_unauthorized" || t?.commands && t.command)) {
        holdForReview("转译命令与原单意图或裁定不符，需主持核实");
        continue;
      }
      if (intent && t?.outcome === "approved_capped" && (!t.mapped || !specList.length)) {
        holdForReview("限批缺少可执行命令，需主持核实");
        continue;
      }
      const mixesFundingAndPurchase = specList.some(spec => spec.op_type === "TransferMoney") &&
        specList.some(spec => spec.op_type === "UpdateBudgetLine" && ["procurement", "public_works", "military_upkeep"]
          .includes(String(spec.payload.kind)));
      if (mixesFundingAndPurchase || item.execution === "atomic" && specList.length > 1) {
        const reason = mixesFundingAndPurchase ? "一条指令同时生成拨款与采购科目，请分别明确资金来源和采购授权，避免重复占用预算" :
          "整体成立的条款需要一个原子引擎动作，当前转译拆成了多条";
        recordUnmapped(seatId, item, reason);
        addRuling({ ruling_id: rulingId, source_type: "seat_item", source_ref: item.item_id, source_seat_id: seatId,
          outcome: "deferred", authority_basis: reason, evidence: item.raw_order.slice(0, 200), command_ids: [],
          ...(condRes ? { condition_resolution: condRes } : {}) });
        continue;
      }
      if (t?.mapped && specList.length > 0) {
        const builtSpecs: {
          readonly opType: CommandKind;
          readonly mandate: Mandate;
          readonly payload: Record<string, unknown>;
          readonly spec: z.output<typeof deterministicJsonCmdSchema>;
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
          builtSpecs.push({ opType, mandate, payload: normalized, spec });
        }

        if (!rejectReason && builtSpecs.length === specList.length) {
          const cap = intent && t.outcome === "approved_capped" ? checkCap(t, builtSpecs) : undefined;
          if (intent && t.outcome === "approved_capped" && !cap) {
            holdForReview("限批须核对申请量、上限、单位、原文证据和命令合计量，请主持复核");
            continue;
          }
          const itemCmdIds: string[] = [];
          for (const built of builtSpecs) {
            cmdSeq += 1;
            const cmdId = `cmd/${input.anchor.turn}/${cmdSeq}`;
            const applyPhase = item.conditional?.eval_point === "post_stage4"
              ? "post_stage6"
              : (built.spec.apply_phase ?? DEFAULT_APPLY_PHASE[built.opType] ?? "pre_stage1");
            commands.push(buildWorldCommand({
              cmdId,
              rulingId,
              seatId,
              operatorId,
              effectiveTick: input.anchor.turn,
              quantityPolicy: item.execution === "atomic" ? "strict" : item.mode_hint ?? "best_effort",
              applyPhase,
              economicSubstep: entry.substep ?? built.spec.economic_substep,
              dependencies,
              mandate: built.mandate,
              opType: built.opType,
              payload: useCommodityIds(built.opType, built.payload, commodityCatalog),
            }));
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
            authority_basis: t.authority_basis ?? `GM 转译匹配委托 ${builtSpecs.map(b => b.mandate.id).join(", ")}`,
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
          authority_basis: missing ? reason : t.authority_basis ?? "决策项经裁定维持现状或无需引擎指令变更",
          evidence: t.evidence ?? item.raw_order.slice(0, 200),
          command_ids: [],
          ...(condRes ? { condition_resolution: condRes } : {}),
        });
        continue;
      }

      const reason = t?.unmapped_reason ?? "GM 转译判定当前条款尚无直接对应的引擎命令";
      recordUnmapped(seatId, item, reason, t?.suggested_capability);
      addRuling({
        ruling_id: rulingId,
        source_type: "seat_item",
        source_ref: item.item_id,
        source_seat_id: seatId,
        outcome: t?.outcome === "rejected_unauthorized" ? "rejected_unauthorized" : "deferred",
        authority_basis: t?.authority_basis && t.authority_basis !== reason
          ? `${t.authority_basis}（${reason}）`
          : reason,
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
    frozen_submission_hashes: input.submissions.map(s => s.content_hash),
    loaded_skills: guide ? [guide.name+"@"+guide.version] : [],
    rulings,
    commands,
  };

  return { bundle, unmapped, translated_count: translatedCount, usage };
}

const commodityAliases = new Map([["crude_oil", "crude"], ["refined_fuel", "fuel"], ["consumer_goods", "manufactures"]]);

function useCommodityIds(opType: CommandKind, payload: Record<string, unknown>, catalog: Readonly<Record<string, string>>) {
  const field = opType === "SetTariff" ? "goods" : opType === "SetTaxRates" ? "sales_tax_by_good" : undefined;
  if (!field || !payload[field]) return payload;
  const rates = payload[field] as Record<string, number>;
  const normalized = new Map<string, number>();
  for (const [id, rate] of Object.entries(rates)) {
    const alias = commodityAliases.get(id);
    const key = !Object.hasOwn(catalog, id) && alias && Object.hasOwn(catalog, alias) ? alias : id;
    if (normalized.has(key) && normalized.get(key) !== rate) return payload;
    normalized.set(key, rate);
  }
  return { ...payload, [field]: Object.fromEntries(normalized) };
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
  readonly dependencies: readonly Id[];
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
    ...(args.dependencies.length ? { requires_commands: args.dependencies } : {}),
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
  readonly politicalAdjudication?: boolean | undefined;
  readonly llm: NonNullable<AdjudicateFrozenRoundParams["llm"]>;
  readonly guide?: string;
  readonly seatId: string;
  readonly mandates: readonly Mandate[];
  readonly items: readonly DecisionSubmission["items"][number][];
  readonly simDate: string;
  readonly commodityCatalog: Readonly<Record<string, string>>;
}): Promise<{
  readonly byItemId: Map<string, z.output<typeof llmGmReplySchema>["translations"][number]>;
  readonly usage?: ModelUsage | undefined;
}> {
  const timeout = AbortSignal.timeout(params.llm.timeoutMs ?? 60_000);
  const signal = params.llm.signal ? AbortSignal.any([params.llm.signal, timeout]) : timeout;
  const reply = await callModel({
    baseUrl: params.llm.baseUrl,
    apiKey: params.llm.apiKey,
    signal,
    fetchImpl: params.llm.fetchImpl,
    observe: params.llm.observe,
    request: {
      model: params.llm.model,
      messages: [
        { role: "system", content: (params.guide ? params.guide+"\n\n" : "") + GM_TRANSLATOR_SYSTEM_PROMPT + (params.politicalAdjudication ? `
你只提出候选转译。可用 intent 给出分类建议，kind 选 execute、case、report、stance、maintain 或 unclear，basis 引用原文，ambiguity 标注待核实内容。
任免、调查和补报交主持核实受理去向。不得虚构案号或用无关命令代替。限批须返回 approved_capped、requested_qty、quantity_cap、quantity_unit 和 evidence，命令合计量不得超过上限。` : "") },
        {
          role: "user",
          content: JSON.stringify({
            sim_date: params.simDate,
            seat_id: params.seatId,
            commodity_catalog: params.commodityCatalog,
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
      jsonObject: true,
      apiFormat: params.llm.apiFormat,
      stream: params.llm.stream,
      store: params.llm.store,
      promptCacheKey: params.llm.promptCacheKey ?? buildPromptCacheKey(["ws-gm-trans", params.llm.model]),
    },
  });
  const measured = reply.usage;
  const content = reply.content;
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
