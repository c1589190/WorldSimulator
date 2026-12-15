import type { CanonicalWorldSnapshot, Id, Mandate, WorldCommand } from "@worldsim/core";
import { structuredCommandAction, type BriefingPacket, type DecisionSubmission } from "@worldsim/runtime";
import type { CommandSpec, Translation } from "./gm-model.js";
type CommandKind = WorldCommand["op_type"];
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

export const DEFAULT_APPLY_PHASE: Partial<Record<CommandKind, WorldCommand["apply_phase"]>> = {
  TransferInventory: "stage4_logistics",
  RedirectUnitSupply: "stage4_logistics",
};

export function checkCap(t: Translation, commands: readonly { payload: Record<string, unknown> }[]) {
  const { quantity_cap, requested_qty, quantity_unit } = t;
  if (
    quantity_cap === undefined ||
    quantity_cap <= 0 ||
    requested_qty === undefined ||
    requested_qty <= quantity_cap ||
    !quantity_unit?.trim() ||
    !t.evidence?.trim() ||
    !commands.length
  )
    return;
  let total = 0;
  for (const { payload } of commands) {
    const qty = asPositiveNumber(payload.qty);
    if (!qty) return;
    total += qty;
  }
  if (total > quantity_cap + 1e-9) return;
  return { quantity_cap, requested_qty, quantity_unit: quantity_unit.trim() };
}

function isFiniteInRange(value: unknown, min: number, max: number, exclusiveMax = false): boolean {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= min &&
    (exclusiveMax ? value < max : value <= max)
  );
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

export function validateCommandPayload(opType: CommandKind, payload: Record<string, unknown>): boolean {
  switch (opType) {
    case "SetPolicyRate":
      return (
        typeof payload.policy_rate === "number" &&
        Number.isFinite(payload.policy_rate) &&
        payload.policy_rate >= 0 &&
        payload.policy_rate <= 0.25 &&
        (payload.min_reserve_ratio === undefined ||
          (typeof payload.min_reserve_ratio === "number" &&
            Number.isFinite(payload.min_reserve_ratio) &&
            payload.min_reserve_ratio >= 0 &&
            payload.min_reserve_ratio < 1))
      );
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
      const hasAny =
        payload.corporate_profit_tax !== undefined ||
        payload.wealth_tax_rate !== undefined ||
        payload.inventory_tax_rate !== undefined ||
        payload.sales_tax_by_good !== undefined ||
        payload.sales_tax_by_tier !== undefined;
      if (!hasAny) return false;
      if (payload.corporate_profit_tax !== undefined && !isFiniteInRange(payload.corporate_profit_tax, 0, 0.8))
        return false;
      if (payload.wealth_tax_rate !== undefined && !isFiniteInRange(payload.wealth_tax_rate, 0, 0.25))
        return false;
      if (payload.inventory_tax_rate !== undefined && !isFiniteInRange(payload.inventory_tax_rate, 0, 0.25))
        return false;
      if (payload.sales_tax_by_good !== undefined && !isRateRecordValid(payload.sales_tax_by_good, 0.8))
        return false;
      if (payload.sales_tax_by_tier !== undefined && !isRateRecordValid(payload.sales_tax_by_tier, 0.8))
        return false;
      return true;
    }
    case "UpdateBudgetLine":
      return (
        typeof payload.kind === "string" &&
        ALLOWED_BUDGET_LINE_KINDS.has(payload.kind) &&
        (payload.duration_months === undefined ||
          (typeof payload.duration_months === "number" &&
            Number.isSafeInteger(payload.duration_months) &&
            payload.duration_months >= 1)) &&
        isFiniteInRange(payload.monthly_cap, 0, Infinity)
      );
    case "InjectBankCapital":
      return typeof payload.qty === "number" && Number.isFinite(payload.qty) && payload.qty > 0;
    case "ExchangeCurrency":
      return (
        typeof payload.from_currency === "string" &&
        payload.from_currency.length > 0 &&
        typeof payload.to_currency === "string" &&
        payload.to_currency.length > 0 &&
        typeof payload.qty === "number" &&
        Number.isFinite(payload.qty) &&
        payload.qty > 0
      );
    case "TransferMoney":
      return (
        typeof payload.recipient === "string" &&
        payload.recipient.length > 0 &&
        typeof payload.qty === "number" &&
        Number.isFinite(payload.qty) &&
        payload.qty > 0
      );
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

export function normalizeCommandPayload(
  opType: CommandKind,
  rawPayload: Record<string, unknown>,
  rawTargetId: string | undefined,
  mandate: Mandate,
): Record<string, unknown> {
  switch (opType) {
    case "TransferMoney": {
      const recipient =
        asTrimmedString(rawPayload.recipient) ??
        asTrimmedString(rawPayload.to) ??
        asTrimmedString(rawPayload.recipient_id) ??
        asTrimmedString(rawPayload.target_actor_id) ??
        asTrimmedString(rawPayload.payee) ??
        (rawTargetId && rawTargetId !== mandate.target_ref && rawTargetId !== mandate.agent_id
          ? rawTargetId
          : undefined);
      const qty =
        asPositiveNumber(rawPayload.qty) ??
        asPositiveNumber(rawPayload.amount) ??
        asPositiveNumber(rawPayload.value);
      return {
        ...rawPayload,
        ...(recipient !== undefined ? { recipient } : {}),
        ...(qty !== undefined ? { qty } : {}),
      };
    }
    case "InjectBankCapital": {
      const qty =
        asPositiveNumber(rawPayload.qty) ??
        asPositiveNumber(rawPayload.amount) ??
        asPositiveNumber(rawPayload.value);
      return qty !== undefined ? { ...rawPayload, qty } : rawPayload;
    }
    case "ExchangeCurrency":
      {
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
      const pctStringFromRate =
        typeof rawPayload.rate === "string" && rawPayload.rate.includes("%")
          ? asRateDecimal(rawPayload.rate)
          : typeof rawPayload.tariff === "string" && rawPayload.tariff.includes("%")
            ? asRateDecimal(rawPayload.tariff)
            : undefined;
      const adValoremRate =
        asRateDecimal(rawPayload.ad_valorem_rate) ??
        asRateDecimal(rawPayload.ad_valorem_tariff) ??
        pctFromField ??
        pctStringFromRate;
      const unitTariff =
        adValoremRate !== undefined
          ? asNonNegativeNumber(rawPayload.unit_tariff)
          : (asNonNegativeNumber(rawPayload.unit_tariff) ??
            (pctStringFromRate === undefined
              ? (asNonNegativeNumber(rawPayload.tariff) ?? asNonNegativeNumber(rawPayload.rate))
              : undefined));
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
      const monthlyCap = disabled ? 0 : (asNonNegativeNumber(rawPayload.monthly_cap) ?? asNonNegativeNumber(cap));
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
        ...(rawPayload.duration_months !== undefined ? { duration_months: rawPayload.duration_months } : {}),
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

export function describeCommandValidationFailure(opType: CommandKind, payload: Record<string, unknown>): string {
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

export function resolveAuthorizedMandate(
  seatMandates: readonly Mandate[],
  opType: CommandKind,
  mandateId?: string,
  targetId?: string,
): Mandate | undefined {
  const requiredAction = OP_TO_MANDATE_ACTION[opType];
  if (!requiredAction) return undefined;
  if (opType === "TransferMoney" || opType === "ExchangeCurrency") {
    return seatMandates.find(
      (m) => m.active && m.action === requiredAction && (mandateId === undefined || m.id === mandateId),
    );
  }
  return seatMandates.find(
    (m) =>
      m.active &&
      m.action === requiredAction &&
      (mandateId === undefined || m.id === mandateId) &&
      (targetId === undefined || m.target_ref === targetId),
  );
}

export function matchStructuredCommand(
  item: DecisionSubmission["items"][number],
  seatMandates: readonly Mandate[],
): { readonly commandSpec: CommandSpec; readonly mandate: Mandate; readonly basis: string } | undefined {
  if (item.structured) {
    const { op_type, target_id, mandate_id, payload } = item.structured;
    const requiredAction = structuredCommandAction(item.structured);
    const mandate = seatMandates.find(
      (grant) =>
        grant.active &&
        grant.action === requiredAction &&
        grant.target_ref === target_id &&
        (!mandate_id || grant.id === mandate_id),
    );
    if (!mandate) return undefined;
    return {
      commandSpec: { op_type, target_id, mandate_id: mandate.id, payload },
      mandate,
      basis: `结构化条款匹配委托 ${mandate.id}`,
    };
  }
}

const commodityAliases = new Map([
  ["crude_oil", "crude"],
  ["refined_fuel", "fuel"],
  ["consumer_goods", "manufactures"],
]);

export function useCommodityIds(
  opType: CommandKind,
  payload: Record<string, unknown>,
  catalog: Readonly<Record<string, string>>,
) {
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

export function collectSeatMandates(world: CanonicalWorldSnapshot, briefing?: BriefingPacket): readonly Mandate[] {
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

export function buildWorldCommand(args: {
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
