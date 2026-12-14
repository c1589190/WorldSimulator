import { newClaim } from "./claims.js";
import { commitmentProblem, settleCommitment, type ReserveRequest, type DrawRequest } from "./commitments.js";
import { isEffective } from "./authority.js";
import { applyProvinceMarkets, changeController } from "./control.js";
import { SKILL_ORDER, type Amounts, type Id, type SkillTier } from "./domain.js";
import { spendableMoney, spendableMoneyInCurrency, transferMoney } from "./finance.js";
import { releaseFreightReservation } from "./freight-reservations.js";
import { inventoryAtNode, receiveInventory, withdrawInventoryCost } from "./inventory-accounts.js";
import type { Journal } from "./ledger.js";
import { allocationPaid, localAllocation } from "./local-allocation.js";
import { outreachProblem, recordOutreach, type OutreachRequest } from "./outreach.js";
import { positionProblem, recordPosition, type PositionRequest } from "./political-support.js";
import { hasFreightPassage, type SeasonLogistics } from "./logistics.js";
import { supplyStock, takeSupply, type UnitSupplyAssignment } from "./military-supply.js";
import { applyRecruitment, planRecruitment, requirePop } from "./manpower.js";
import { registeredService } from "./personnel-reform.js";
import { adjustForcePersonnel } from "./military-formation.js";
import { freightLocation, usesNodeFreight } from "./node-freight.js";
import { marketUnitCurrency, resolveMarketDecree, type MarketDecree } from "./market-decree.js";
import { actorCurrency, quantizeMoney, sameCurrency } from "./monetary.js";
import type { FxPressure } from "./portfolio-exchange.js";
import { cancelProject } from "./projects.js";
import { executeCurrencyExchange } from "./settlement.js";
import { canonicalizeJson, type JsonObject, type WorldState } from "./snapshot.js";
import type { MapTopology } from "./spatial.js";
import { addAmount, amount, economicTick, finiteQuantity, lookup, orderedValues, QUANTITY_EPSILON, requireEntry } from "./state.js";
import { beginExpansion, convertReclaimedFund, splitPop, type ExpansionRequest, type ReclaimedFundRequest } from "./transitions.js";
import { cancelVoyage, commitVoyages, firstFreightDay } from "./waterborne.js";

import { DependencyError, dependencyOrder } from "./dependency-order.js";

export type ApplyPhase = "pre_stage1" | "stage4_logistics" | "post_stage6";

type Payloads = {
  RecordSupport: PositionRequest;
  RecordOutreach: OutreachRequest;
  ReserveCommitment: ReserveRequest;
  PayCommitment: DrawRequest;
  ReleaseCommitment: DrawRequest;
  AdjustClimate: { readonly climate_factor: number };
  SetMandateActive: { readonly active: boolean };
  SetController: { readonly controller: Id; readonly market_zone_id: Id | null };
  MoveForce: { readonly province_id: number };
  OccupyProvince: { readonly force_id: Id; readonly market_zone_id: Id | null };
  TransferInventory: { readonly recipient: Id; readonly good: Id; readonly qty: number;
    readonly from_reserve?: boolean; readonly to_reserve?: boolean; readonly from_node_id?: Id; readonly to_node_id?: Id;
    readonly earliest_departure_month?: number; readonly latest_arrival_month?: number;
    readonly purpose?: "civilian" | "military"; readonly from_force_id?: Id; readonly to_force_id?: Id };
  CancelFreightReservation: { readonly reservation_id: Id };
  RedirectUnitSupply: { readonly batch_id: Id; readonly to_node_id: Id; readonly latest_arrival_month: number };
  CommitEmptyVoyage: { readonly voyage_id: Id };
  CancelVoyage: { readonly voyage_id: Id };
  ReleaseReserve: { readonly recipient: Id; readonly good: Id; readonly qty: number };
  StoreReserve: { readonly good: Id; readonly qty: number };
  TransferMoney: { readonly recipient: Id; readonly qty: number };
  SwitchRecipe: { readonly recipe: Id };
  TransferFundRight: { readonly owner: Id; readonly operator: Id };
  Recruit: { readonly owner: Id; readonly branch: Id; readonly tier: SkillTier; readonly qty: number };
  CancelProject: { readonly salvage_fraction: number };
  BeginExpansion: ExpansionRequest;
  ConvertReclaimedFund: ReclaimedFundRequest;
  SplitPop: { readonly child_id: Id; readonly qty: number };
  SetParticipation: { readonly rate: number };
  SetLaborBinding: { readonly id: Id; readonly pop_id: Id; readonly skill_tier: SkillTier; readonly requested_workers: number;
    readonly priority: number; readonly wage_per_hour: number; readonly is_guaranteed: boolean };
  RecordCasualties: { readonly killed: number; readonly disabled: number; readonly pension_per_disabled: number };
  Demobilize: { readonly qty: number };
  RecordPoliticalFriction: { readonly effect: Id; readonly ends_before_tick: number };
  SetTariff: { readonly unit_tariff?: number; readonly ad_valorem_rate?: number; readonly goods?: Amounts };
  SetPolicyRate: { readonly policy_rate: number; readonly min_reserve_ratio?: number };
  SetTaxRates: {
    readonly corporate_profit_tax?: number;
    readonly wealth_tax_rate?: number;
    readonly inventory_tax_rate?: number;
    readonly sales_tax_by_good?: Amounts;
    readonly sales_tax_by_tier?: Amounts;
  };
  UpdateBudgetLine: {
    readonly kind: "military_upkeep" | "public_service" | "social_transfer" | "procurement" | "public_works";
    readonly monthly_cap: number;
    readonly max_l1_satisfaction?: number;
    readonly per_capita_amount?: number;
    readonly good_id?: Id;
    readonly qty?: number;
    readonly max_price?: number;
    readonly pay_per_personnel?: number;
    readonly wage_share?: number;
    readonly contractor_id?: Id;
    /** Override only an existing line's ceiling, inclusive of the first effective month. */
    readonly duration_months?: number;
  };
  InjectBankCapital: { readonly qty: number };
  SetMarketDecree: Partial<MarketDecree>;
  ExchangeCurrency: { readonly from_currency: Id; readonly to_currency: Id; readonly qty: number };
};

export type CommandKind = keyof Payloads;
interface CommandBase {
  readonly cmd_id: Id;
  readonly source_ruling_id: Id;
  readonly source_type: "seat_item" | "scenario_event" | "gm_override";
  readonly apply_phase: ApplyPhase;
  readonly economic_substep?: 1 | 2 | 3;
  readonly requires_commands?: readonly Id[];
  readonly authority_claim: {
    readonly seat_id: Id | null;
    readonly operator_id: Id;
    readonly principal_id: Id;
    readonly actor_id: Id;
    readonly mandate_id: Id | null;
    readonly target_id: Id;
    readonly effective_tick: number;
  };
  readonly quantity_policy: "strict" | "best_effort";
}
export type WorldCommand = { [Kind in CommandKind]: CommandBase & {
  readonly op_type: Kind; readonly payload: Payloads[Kind];
} }[CommandKind];

export interface CommandContext {
  readonly original_quantities?: Readonly<Record<Id, number>>;
  readonly seats: Readonly<Record<Id, {
    readonly operator_id: Id;
    readonly actor_ids: readonly Id[];
    readonly mandate_ids?: readonly Id[];
  }>>;
  readonly host_operator_ids?: readonly Id[];
  readonly scenario_events?: Readonly<Record<Id, {
    readonly actor_id: Id;
    readonly operator_id: Id;
    readonly principal_id: Id;
    readonly op_type: CommandKind;
    readonly target_id: Id;
    readonly effective_tick: number;
    readonly apply_phase?: ApplyPhase;
    readonly economic_substep?: 1 | 2 | 3;
    readonly payload: Payloads[CommandKind];
  }>>;
}

export interface CommandReceipt {
  readonly cmd_id: Id;
  readonly source_ruling_id: Id;
  readonly apply_phase: ApplyPhase;
  readonly effective_tick: number;
  readonly economy_month?: number;
  readonly requested_qty: number;
  readonly approved_qty: number;
  readonly applied_qty: number;
  readonly status: "applied" | "partially_applied" | "no_effect";
  readonly details: JsonObject;
}

const actions = {
  RecordSupport: "record_support",
  RecordOutreach: "record_outreach",
  ReserveCommitment: "political_commitment", PayCommitment: "political_commitment", ReleaseCommitment: "political_commitment",
  AdjustClimate: "adjust_climate", SetMandateActive: "manage_mandate", SetController: "set_controller",
  MoveForce: "move_force", OccupyProvince: "occupy_province",
  TransferInventory: "transfer_inventory", RedirectUnitSupply: "transfer_inventory",
  CancelFreightReservation: "cancel_freight_reservation",
  CommitEmptyVoyage: "operate_voyage", CancelVoyage: "operate_voyage",
  ReleaseReserve: "reserve_release", StoreReserve: "reserve_store",
  TransferMoney: "transfer_money", SwitchRecipe: "switch_recipe", TransferFundRight: "transfer_fund_right",
  Recruit: "conscript", CancelProject: "cancel_project", BeginExpansion: "begin_expansion",
  ConvertReclaimedFund: "convert_reclaimed_fund", SplitPop: "split_pop", SetParticipation: "set_participation",
  SetLaborBinding: "set_labor_binding", RecordCasualties: "record_casualties", Demobilize: "demobilize", RecordPoliticalFriction: "record_political_friction",
  SetTariff: "set_tariff", SetPolicyRate: "set_policy_rate", SetTaxRates: "set_tax_rates",
  UpdateBudgetLine: "update_budget_line", InjectBankCapital: "inject_bank_capital",
  SetMarketDecree: "set_market_decree", ExchangeCurrency: "exchange_currency",
} satisfies Record<CommandKind, string>;

export class CommandRejection extends Error {
  constructor(
    readonly commandId: Id, readonly code: "unauthorized" | "invalid_input" | "insufficient_quantity",
    message: string,
  ) {
    super(`${commandId} ${message}`);
    this.name = "CommandRejection";
  }
}

export function orderWorldCommands(commands: readonly WorldCommand[]): WorldCommand[] {
  const stages = { pre_stage1: 1, stage4_logistics: 2, post_stage6: 3 } as const;
  const position = (command: WorldCommand) => (command.economic_substep ?? 1) * 4 + stages[command.apply_phase];
  const byId = new Map(commands.map(command => [command.cmd_id, command]));
  for (const command of commands) {
    for (const id of command.requires_commands ?? []) {
      const prior = byId.get(id);
      if (prior && position(prior) > position(command)) {
        throw new CommandRejection(command.cmd_id, "invalid_input", "前置命令不能晚于后项生效");
      }
    }
  }
  try {
    return dependencyOrder(commands, row => row.cmd_id, row => row.requires_commands)
      .sort((a, b) => position(a) - position(b));
  } catch (error) {
    if (error instanceof DependencyError) throw new CommandRejection(error.itemId, "invalid_input", error.message);
    throw error;
  }
}

function reject(command: WorldCommand, code: CommandRejection["code"], message: string): never {
  throw new CommandRejection(command.cmd_id, code, message);
}

function checkControlMarket(world: WorldState, command: WorldCommand, controller: Id, market: Id | null): void {
  if (market !== null && lookup(world.market_zones, market)?.country_id !== controller) {
    reject(command, "invalid_input", "指定市场区须存在且归实控方");
  }
}

const drawFields = { request_id: "string", commitment_id: "string", recipient: "string", purpose: "string",
  currency: "string", qty: "number" } as const;
const requiredFields = {
  RecordOutreach: { id: "string", issue: "string", election: "string", district: "string", group: "string",
    list: "string", channel: "string", crew: "string", work_record: "string", delivery_record: "string",
    hours: "number", supplied: "number", contacts: "number", unique: "number", evidence: "string", outcome: "string" },
  ReserveCommitment: { ...drawFields, position: "string", issue: "string", until_month: "number", revocable: "boolean" },
  PayCommitment: drawFields, ReleaseCommitment: drawFields,
  RecordSupport: { id: "string", issue: "string", beneficiary: "string", stance: "string", evidence: "string",
    visibility: "string", review_month: "number", until_month: "number" },
  AdjustClimate: { climate_factor: "number" },
  SetMandateActive: { active: "boolean" },
  SetController: { controller: "string", market_zone_id: "nullable_id" },
  MoveForce: { province_id: "number" },
  OccupyProvince: { force_id: "string", market_zone_id: "nullable_id" },
  TransferInventory: { recipient: "string", good: "string", qty: "number" },
  RedirectUnitSupply: { batch_id: "string", to_node_id: "string", latest_arrival_month: "number" },
  CancelFreightReservation: { reservation_id: "string" },
  CommitEmptyVoyage: { voyage_id: "string" },
  CancelVoyage: { voyage_id: "string" },
  ReleaseReserve: { recipient: "string", good: "string", qty: "number" },
  StoreReserve: { good: "string", qty: "number" },
  TransferMoney: { recipient: "string", qty: "number" },
  SwitchRecipe: { recipe: "string" },
  TransferFundRight: { owner: "string", operator: "string" },
  Recruit: { owner: "string", branch: "string", tier: "string", qty: "number" },
  CancelProject: { salvage_fraction: "number" },
  BeginExpansion: { order_id: "string", fund_id: "string", material_per_capacity: "amounts", cash_per_capacity: "number",
    payout_actor_id: "string", build_ticks: "number", qty: "number" },
  ConvertReclaimedFund: { new_fund_id: "string", target_unit_id: "string", pop_id: "string", skill_tier: "string",
    wage_per_hour: "number", max_workers: "number", consented_hours: "number", qty: "number" },
  SplitPop: { child_id: "string", qty: "number" },
  SetParticipation: { rate: "number" },
  SetLaborBinding: { id: "string", pop_id: "string", skill_tier: "string", requested_workers: "number",
    priority: "number", wage_per_hour: "number", is_guaranteed: "boolean" },
  RecordCasualties: { killed: "number", disabled: "number", pension_per_disabled: "number" },
  Demobilize: { qty: "number" },
  RecordPoliticalFriction: { effect: "string", ends_before_tick: "number" },
  SetTariff: {},
  SetPolicyRate: { policy_rate: "number" },
  SetTaxRates: {},
  UpdateBudgetLine: { kind: "string", monthly_cap: "number" },
  InjectBankCapital: { qty: "number" },
  SetMarketDecree: {},
  ExchangeCurrency: { from_currency: "string", to_currency: "string", qty: "number" },
} as const satisfies Record<CommandKind, Readonly<Record<string, string>>>;

const marketDecreeKeys = new Set([
  "unit_of_account", "tax_currencies", "settlement_policy", "fiscal_account_id", "tax_code",
  "minimum_wage", "wage_priority", "collective_bargaining_weight", "price_caps", "ration_tiers",
  "ltv_limit", "min_reserve_ratio", "deposit_insurance", "ban_inventory_investment",
  "ban_portfolio_exchange", "open_offer_shares", "public_pricing_owners", "governance_status",
]);

function validatePayload(command: WorldCommand): void {
  const data = command.payload;
  if (!data || typeof data !== "object" || Array.isArray(data)) reject(command, "invalid_input", "命令参数无效");
  if (command.op_type === "SetMarketDecree") {
    for (const key of Object.keys(data)) {
      if (!marketDecreeKeys.has(key)) reject(command, "invalid_input", `未知市场法令参数 ${key}`);
    }
    return;
  }
  const required: Readonly<Record<Id, string>> = requiredFields[command.op_type];
  const optional: Readonly<Record<Id, string>> = command.op_type === "RecordSupport"
    ? { previous: "string", contribute: "boolean", responds_to: "string" } :
    command.op_type === "RecordOutreach" ? { position: "string", offset: "number", service_record: "string", payment_request: "string" } :
    command.op_type === "TransferInventory"
    ? { from_reserve: "boolean", to_reserve: "boolean", from_node_id: "string", to_node_id: "string",
      earliest_departure_month: "number", latest_arrival_month: "number", purpose: "string",
      from_force_id: "string", to_force_id: "string" }
    : command.op_type === "SetPolicyRate"
      ? { min_reserve_ratio: "number" }
      : command.op_type === "SetTariff"
        ? { unit_tariff: "number", ad_valorem_rate: "number", goods: "amounts" }
        : command.op_type === "SetTaxRates"
          ? {
            corporate_profit_tax: "number", wealth_tax_rate: "number", inventory_tax_rate: "number",
            sales_tax_by_good: "amounts", sales_tax_by_tier: "amounts",
          }
          : command.op_type === "UpdateBudgetLine"
            ? { max_l1_satisfaction: "number", per_capita_amount: "number", good_id: "string", qty: "number", max_price: "number",
              pay_per_personnel: "number", wage_share: "number", contractor_id: "string", duration_months: "number" }
            : {};
  const values = data as Readonly<Record<Id, unknown>>;
  for (const key of Object.keys(values)) {
    if (!Object.hasOwn(required, key) && !Object.hasOwn(optional, key)) reject(command, "invalid_input", `未知命令参数 ${key}`);
  }
  for (const [key, kind] of Object.entries({ ...optional, ...required })) {
    if (!Object.hasOwn(values, key) && !Object.hasOwn(required, key)) continue;
    const value = values[key];
    const valid = kind === "nullable_id" ? value === null || typeof value === "string" && value.length > 0 :
      kind === "string" ? typeof value === "string" && value.trim().length > 0 :
      kind === "number" ? typeof value === "number" && Number.isFinite(value) && value >= 0 :
      kind === "amounts" ? typeof value === "object" && value !== null && !Array.isArray(value) &&
        Object.values(value).every(item => typeof item === "number" && Number.isFinite(item) && item >= 0)
        : typeof value === "boolean";
    if (!valid) reject(command, "invalid_input", `命令参数无效 ${key}`);
  }
}

export class CommandGate {
  static validate(world: WorldState, command: WorldCommand, context: CommandContext, allocationVersion: 1 | 2 = 2) {
    const claim = command.authority_claim;
    if (
      typeof command.cmd_id !== "string" || !command.cmd_id ||
      typeof command.source_ruling_id !== "string" || !command.source_ruling_id ||
      !claim || !Object.hasOwn(actions, command.op_type) ||
      !["pre_stage1", "stage4_logistics", "post_stage6"].includes(command.apply_phase) ||
      !["strict", "best_effort"].includes(command.quantity_policy) || claim.effective_tick !== world.tick
    ) reject(command, "invalid_input", "命令契约或生效期无效");
    validatePayload(command);
    if ((command.op_type === "RecordSupport" || command.op_type === "RecordOutreach") && claim.principal_id !== claim.target_id) {
      reject(command, "unauthorized", "正式立场和活动须由本主体委托");
    }
    if (command.op_type === "RecordOutreach") {
      if (!claim.mandate_id || command.source_type === "scenario_event") reject(command, "unauthorized", "活动登记需要正式委托");
      const problem = outreachProblem(world, claim.target_id, command.payload);
      if (problem) reject(command, "invalid_input", problem);
    }
    if (command.op_type === "RecordSupport") {
      if (!claim.mandate_id || command.source_type === "scenario_event" || world.economy_month === undefined) {
        reject(command, "unauthorized", "正式立场需要有效代表权和自然月");
      }
      const problem = positionProblem(world, claim.target_id, command.payload);
      if (problem) reject(command, "invalid_input", problem);
    }

    if (command.source_type === "scenario_event") {
      if ("request_id" in command.payload) reject(command, "unauthorized", "剧本事件不能替代主体出资授权");
      const event = lookup(context.scenario_events ?? {}, command.source_ruling_id);
      if (
        claim.seat_id !== null || !event || event.operator_id !== claim.operator_id ||
        event.actor_id !== claim.actor_id || event.principal_id !== claim.principal_id ||
        event.op_type !== command.op_type || event.target_id !== claim.target_id || event.effective_tick !== world.tick ||
        (event.apply_phase !== undefined && (command.quantity_policy !== "strict" || command.requires_commands?.length ||
          event.apply_phase !== command.apply_phase ||
          (event.economic_substep ?? 1) !== (command.economic_substep ?? 1))) ||
        canonicalizeJson(event.payload) !== canonicalizeJson(command.payload)
      ) reject(command, "unauthorized", "剧本事件授权不匹配");
      if (claim.mandate_id === null) return;
    } else if (command.source_type === "seat_item") {
      const seat = claim.seat_id ? lookup(context.seats, claim.seat_id) : undefined;
      if (!seat || seat.operator_id !== claim.operator_id || !seat.actor_ids.includes(claim.actor_id) ||
        (seat.mandate_ids !== undefined && (claim.mandate_id === null || !seat.mandate_ids.includes(claim.mandate_id)))) {
        reject(command, "unauthorized", "席位操作者与受托主体不匹配");
      }
    } else if (command.source_type !== "gm_override" || claim.seat_id !== null ||
      !context.host_operator_ids?.includes(claim.operator_id)) {
      reject(command, "unauthorized", "主持操作者未获授权");
    }

    const action = command.op_type === "TransferInventory" && command.payload.from_reserve
      ? actions.ReleaseReserve : command.op_type === "TransferInventory" && command.payload.to_reserve
        ? actions.StoreReserve : actions[command.op_type];
    const grant = claim.mandate_id ? lookup(world.mandates, claim.mandate_id) : undefined;
    if (
      !grant || !isEffective(grant, world.tick) || grant.principal_id !== claim.principal_id ||
      grant.agent_id !== claim.actor_id || grant.target_ref !== claim.target_id || grant.action !== action
    ) reject(command, "unauthorized", "行动权源、动作或客体不匹配");
    if (command.op_type === "ReserveCommitment" || command.op_type === "PayCommitment" || command.op_type === "ReleaseCommitment") {
      const original = lookup(context.original_quantities ?? {}, command.cmd_id);
      if (original !== undefined && (!Number.isFinite(original) || original < command.payload.qty)) {
        reject(command, "invalid_input", "限批不能增加原申请");
      }
      const problem = commitmentProblem(world, command, grant, original);
      if (problem) reject(command, "unauthorized", problem);
    }
    if (world.monetary && command.op_type === "TransferMoney") {
      const payer = lookup(world.actors, claim.target_id);
      const payee = lookup(world.actors, command.payload.recipient);
      if (payer && payee && !sameCurrency(world, payer, payee)) reject(command, "invalid_input", "跨币拨款须使用专门清算契约");
    }
    if (command.op_type === "TransferMoney" && grant.id.startsWith("allocation/")) {
      if (allocationVersion === 2) {
        const allocation = localAllocation(world, claim.target_id, { mandate: grant.id });
        if (!allocation || allocation.recipient.id !== command.payload.recipient) {
          reject(command, "unauthorized", "地方预算未生效或拨款受方不匹配");
        }
        const approved = quantizeMoney(world, actorCurrency(world, allocation.recipient),
          Math.min(command.payload.qty, allocation.remaining), "floor").qty;
        if (command.quantity_policy === "strict" && command.payload.qty > approved + QUANTITY_EPSILON) {
          reject(command, "insufficient_quantity", "拨款超过剩余额度或无法按货币最小单位全额支付");
        }
        return { ...allocation, approved };
      }
      const obligation = Object.values(world.politics?.matters ?? {}).flatMap(matter => matter.offers)
        .find(offer => offer.mandate === grant.id);
      const used = allocationPaid(world, grant.id);
      if (!obligation || obligation.recipient !== command.payload.recipient || used + command.payload.qty > obligation.amount + QUANTITY_EPSILON) {
        reject(command, "unauthorized", "拨款受方不匹配或超过剩余额度");
      }
    }
  }
}

export function executeCommand(
  world: WorldState, command: WorldCommand, context: CommandContext, journal: Journal,
  substrate?: MapTopology, logistics?: SeasonLogistics, fxPressures?: FxPressure[], fiscalCommandVersion?: 2,
  allocationVersion: 1 | 2 = 2, fiscalTermsVersion: 1 | 2 = 2,
): CommandReceipt {
  const allocation = CommandGate.validate(world, command, context, allocationVersion);
  const target = command.authority_claim.target_id;
  const payload = command.payload;
  const requested = "qty" in payload && typeof payload.qty === "number" ? payload.qty :
    command.op_type === "RecordCasualties" ? command.payload.killed + command.payload.disabled : 1;
  finiteQuantity(requested, "命令申请量");
  let applied = requested;
  const details: JsonObject = { ...(payload as unknown as JsonObject), target_id: target };
  switch (command.op_type) {
    case "ReserveCommitment":
    case "PayCommitment":
    case "ReleaseCommitment":
      applied = settleCommitment(world, command, journal, details, lookup(context.original_quantities ?? {}, command.cmd_id));
      break;
    case "RecordOutreach":
      Object.assign(details, recordOutreach(world, target, command.cmd_id, command.payload));
      break;
    case "RecordSupport":
      Object.assign(details, recordPosition(world, command));
      break;
    case "AdjustClimate": {
      const { climate_factor } = command.payload;
      finiteQuantity(climate_factor, "气候系数");
      if (command.apply_phase !== "pre_stage1") reject(command, "invalid_input", "气候冲击须在生产前生效");
      requireEntry(world.nodes, target, "气候节点").climate_factor = climate_factor;
      break;
    }
    case "SetMandateActive": {
      if (typeof command.payload.active !== "boolean") reject(command, "invalid_input", "授权状态无效");
      requireEntry(world.mandates, target, "授权").active = command.payload.active;
      break;
    }
    case "SetController": {
      const id = Number(target);
      if (!Number.isSafeInteger(id) || id < 0 || String(id) !== target || !command.payload.controller ||
        !lookup(world.overlay?.province_controls ?? {}, target) ||
        command.apply_phase === "stage4_logistics") reject(command, "invalid_input", "占领省号、实控方或执行阶段无效");
      checkControlMarket(world, command, command.payload.controller, command.payload.market_zone_id);
      details.market_zone_id = changeController(world, substrate, id, command.payload.controller, command.payload.market_zone_id);
      applyProvinceMarkets(world, journal);
      break;
    }
    case "MoveForce": {
      const force = lookup(world.military_forces, target);
      const destination = command.payload.province_id;
      const from = substrate?.provinces.find(item => item.id === force?.province_id);
      const to = substrate?.provinces.find(item => item.id === destination);
      if (!force || force.owner_org_id !== command.authority_claim.actor_id || force.headcount <= 0) {
        reject(command, "unauthorized", "编制归属或有效兵力不符");
      }
      if (command.apply_phase === "stage4_logistics" || from?.kind !== "land" || to?.kind !== "land" ||
        !from.neighbor_ids.includes(destination) || !lookup(world.overlay?.province_controls ?? {}, String(destination))) {
        reject(command, "invalid_input", "行军目标须是剧本中的相邻陆地省份");
      }
      details.origin_province_id = force.province_id;
      force.province_id = destination;
      break;
    }
    case "OccupyProvince": {
      const id = Number(target);
      const force = lookup(world.military_forces, command.payload.force_id);
      if (!force || force.owner_org_id !== command.authority_claim.actor_id || force.headcount <= 0 || force.province_id !== id) {
        reject(command, "unauthorized", "无获授权的在场编制");
      }
      if (String(id) !== target || command.apply_phase === "stage4_logistics" ||
        !lookup(world.overlay?.province_controls ?? {}, target) ||
        !substrate?.provinces.some(shape => shape.id === id && shape.kind === "land")) {
        reject(command, "invalid_input", "占领目标须为剧本陆地省份并在军事阶段生效");
      }
      checkControlMarket(world, command, force.country_id, command.payload.market_zone_id);
      details.market_zone_id = changeController(world, substrate, id, force.country_id, command.payload.market_zone_id);
      details.controller_id = force.country_id;
      applyProvinceMarkets(world, journal);
      break;
    }
    case "TransferInventory":
    case "ReleaseReserve":
    case "StoreReserve": {
      const args = command.payload;
      const sender = requireEntry(world.actors, target, "来源账户");
      const receiver = command.op_type === "StoreReserve" ? sender : requireEntry(world.actors, command.payload.recipient, "收货账户");
      const from = command.op_type === "ReleaseReserve" || ("from_reserve" in args && args.from_reserve)
        ? "isolated_reserves" : "inventory";
      const to = command.op_type === "StoreReserve" || ("to_reserve" in args && args.to_reserve)
        ? "isolated_reserves" : "inventory";
      const commodity = requireEntry(world.commodities, args.good, "调拨商品");
      const sourceNode = "from_node_id" in args ? args.from_node_id ?? sender.node_id : sender.node_id;
      const targetNode = "to_node_id" in args ? args.to_node_id ?? receiver.node_id : receiver.node_id;
      const originZone = requireEntry(world.nodes, sourceNode, "起运节点").market_zone_id;
      const destinationZone = requireEntry(world.nodes, targetNode, "收货节点").market_zone_id;
      const fromForce = command.op_type === "TransferInventory" ? command.payload.from_force_id : undefined;
      const toForce = command.op_type === "TransferInventory" ? command.payload.to_force_id : undefined;
      const purpose = command.op_type === "TransferInventory" ? command.payload.purpose : undefined;
      if (purpose !== undefined && purpose !== "civilian" && purpose !== "military") reject(command, "invalid_input", "货运用途无效");
      const supply: UnitSupplyAssignment | undefined = fromForce || toForce ? {
        from_force_id: fromForce ?? null, to_force_id: toForce ?? null,
      } : undefined;
      if (supply) {
        if (!logistics?.supplyEnabled || command.apply_phase !== "stage4_logistics" || from !== "inventory" || to !== "inventory" ||
            purpose === "civilian" || (fromForce && world.military_forces[fromForce]?.owner_org_id !== sender.id)) {
          reject(command, "unauthorized", "部队分仓调拨未获许可");
        }
        const force = toForce && lookup(world.military_forces, toForce);
        if (toForce && (!force || force.owner_org_id !== receiver.id || force.province_id === null ||
          world.nodes[targetNode]!.province_id !== force.province_id)) reject(command, "unauthorized", "收货部队或驻地无效");
        if (logistics.networkSupply && ((!world.freight_network && sourceNode !== targetNode) ||
          !freightLocation(world, sourceNode) || !freightLocation(world, targetNode) ||
          (force && !lookup(force.supply_requirements ?? {}, args.good)))) {
          reject(command, "invalid_input", "网络配送需要登记货源、驻地收货点及该部队的货种需求");
        }
      }
      if (commodity.kind !== "flow" || (sender.id === receiver.id && from === to && sourceNode === targetNode && fromForce === toForce)) {
        reject(command, "invalid_input", "调拨账户或商品无效");
      }
      const quota = command.authority_claim.mandate_id ? world.mandates[command.authority_claim.mandate_id]?.params.quarterly_max : undefined;
      let available = requested;
      if (world.economy_month !== undefined && quota !== undefined && command.op_type === "ReleaseReserve") {
        finiteQuantity(quota, "放储季度额度");
        const used = world.op_log.filter(op => op.tick === world.tick && op.mandate_id === command.authority_claim.mandate_id &&
          op.op_type === command.op_type).reduce((sum, op) => sum + Number(op.payload.applied_qty), 0);
        available = Math.min(available, Math.max(0, quota - used));
      }
      const explicit = "from_node_id" in args || "to_node_id" in args;
      if (explicit && !world.freight_network) reject(command, "invalid_input", "具名仓位调拨需要启用实体运输网络");
      const inPhysicalMarket = usesNodeFreight(world, args.good, originZone, destinationZone);
      const networkSupply = Boolean(supply && logistics?.networkSupply);
      const physical = explicit || inPhysicalMarket || networkSupply;
      if (supply && sourceNode !== targetNode && !physical) reject(command, "invalid_input", "异地部队补给须使用实体运输");
      const month = economicTick(world);
      let booking: { earliest: number; latest: number; mandate_id: Id | null } | undefined;
      if (command.op_type === "TransferInventory" &&
        (command.payload.earliest_departure_month !== undefined || command.payload.latest_arrival_month !== undefined)) {
        if ((!inPhysicalMarket && !networkSupply) || sourceNode === targetNode) {
          reject(command, "invalid_input", "跨期预约需要启用异地实体运输");
        }
        const earliest = command.payload.earliest_departure_month ?? month;
        const latest = command.payload.latest_arrival_month ?? month + world.freight_network!.max_months;
        if (!Number.isSafeInteger(earliest) || !Number.isSafeInteger(latest) || earliest < month || latest < earliest ||
          earliest > month + world.freight_network!.max_months) reject(command, "invalid_input", "货运预约时窗无效或超出计划视窗");
        booking = { earliest, latest, mandate_id: command.authority_claim.mandate_id };
      }
      if (physical && (!freightLocation(world, sourceNode) || !freightLocation(world, targetNode))) {
        reject(command, "invalid_input", "实体调拨缺少有锚点的发货或收货节点");
      }
      if (targetNode !== receiver.node_id && !lookup(receiver.location_inventory_qty ?? {}, targetNode) && !toForce) {
        reject(command, "unauthorized", "目标仓位未向收货账户登记");
      }
      if (physical ? sourceNode !== targetNode : sender.market_zone_id !== receiver.market_zone_id) {
        if (!logistics || command.apply_phase !== "stage4_logistics") {
          reject(command, "invalid_input", "跨区调拨须通过当期物流");
        }
        const prior = logistics.result.dispatches.length;
        const previousBookings = logistics.result.reservations?.length ?? 0;
        applied = logistics.transferStock(sender, receiver, args.good, available, from, to,
          physical ? { from: sourceNode, to: targetNode } : undefined, booking,
          supply ? { purpose: "military", source: "supply_order", reference: command.cmd_id } :
            purpose ? { purpose, source: "authorized_transfer", reference: command.cmd_id } : undefined, supply);
        details.shipments = logistics.result.dispatches.slice(prior).map(batch => ({
          batch_id: batch.batch_id, owner_id: batch.owner_id, consignee_id: batch.consignee_id,
          qty: batch.qty, eta_tick: batch.eta_tick,
        }));
        const reservations = logistics.result.reservations?.slice(previousBookings);
        if (reservations?.length) details.reservations = reservations;
      } else {
        const atNode = fromForce ? supplyStock(sender, fromForce, sourceNode, args.good) :
          physical ? inventoryAtNode(sender, sourceNode, args.good, from) : amount(sender[from], args.good);
        applied = Math.min(available, Math.max(0, atNode));
        if (applied > 0) {
          const basis = fromForce ? takeSupply(sender, fromForce, sourceNode, args.good, applied) :
            withdrawInventoryCost(world, sender, args.good, applied, from, physical ? sourceNode : undefined);
          if (!fromForce) addAmount(sender[from], args.good, -applied);
          if (toForce) logistics!.receiveSupply(receiver, toForce, targetNode, args.good, applied, basis, command.cmd_id);
          else receiveInventory(world, receiver, args.good, applied, to, basis, physical ? targetNode : undefined);
          journal.push({
            type: "flow", category: "transfer", good: args.good, from_zone: physical ? originZone : sender.market_zone_id,
            to_zone: physical ? destinationZone : receiver.market_zone_id, qty: applied, reference: command.cmd_id,
          });
        }
      }
      break;
    }
    case "RedirectUnitSupply": {
      if (!logistics?.supplyEnabled || command.apply_phase !== "stage4_logistics") {
        reject(command, "invalid_input", "改址须在启用部队补给的货运阶段执行");
      }
      const { batch_id, to_node_id, latest_arrival_month } = command.payload;
      const payer = requireEntry(world.actors, target, "改址付款账户");
      const amended = logistics.redirectUnitSupply(payer, batch_id, to_node_id, latest_arrival_month);
      if (!amended) reject(command, "invalid_input", "当前不能按要求改址");
      details.batch_id = batch_id;
      details.from_node_id = amended.from;
      details.previous_destination_id = amended.previous;
      details.to_node_id = to_node_id;
      break;
    }
    case "CancelFreightReservation": {
      if (command.apply_phase !== "pre_stage1") reject(command, "invalid_input", "货运撤销须在本月发运前执行");
      const reservation = lookup(world.freight_reservations ?? {}, command.payload.reservation_id);
      if (!reservation) reject(command, "invalid_input", "货运预约不存在或已经发运");
      if (reservation.batch.payer_id !== target) reject(command, "unauthorized", "货运预约付款账户不属于当前授权标的");
      releaseFreightReservation(world, reservation, journal);
      details.reservation_id = reservation.id;
      details.released_qty = reservation.batch.qty;
      break;
    }
    case "CommitEmptyVoyage":
    case "CancelVoyage": {
      const fleet = world.waterborne;
      const voyage = lookup(fleet?.voyages ?? {}, command.payload.voyage_id);
      if (!fleet || !voyage || command.apply_phase !== "pre_stage1") reject(command, "invalid_input", "航次操作须在月初接续前执行");
      const link = requireEntry(world.transport_links, voyage.link_id, "水运通道");
      if (target !== link.carrier_org_id) reject(command, "unauthorized", "航次不属于当前授权承运账户");
      const day = firstFreightDay(fleet.epoch_day, economicTick(world));
      if (command.op_type === "CancelVoyage") {
        if (voyage.stage !== "candidate" && voyage.stage !== "committed") reject(command, "invalid_input", "航次已发船、到港或取消");
        details.event = { ...cancelVoyage(world, voyage, day, journal, "cancelled") };
      } else if (voyage.stage !== "candidate" || voyage.departure_day < day || !hasFreightPassage(world, link) ||
        !commitVoyages(world, [voyage.id], journal, true)) reject(command, "invalid_input", "空驶航次缺少有效窗口或启航资源");
      details.voyage_id = voyage.id;
      break;
    }
    case "TransferMoney": {
      const payer = requireEntry(world.actors, target, "付款账户");
      const payee = requireEntry(world.actors, command.payload.recipient, "收款账户");
      const due = allocation?.approved ?? requested;
      if (allocation) Object.assign(details, { matter_id: allocation.matter, revision: allocation.revision,
        commitment_id: allocation.offer.id, remaining_before: allocation.remaining, month: economicTick(world) });
      applied = transferMoney(world, payer, payee, due, "transfer", journal, command.cmd_id);
      break;
    }
    case "SwitchRecipe": {
      const unit = requireEntry(world.units, target, "产线");
      const recipe = requireEntry(world.recipes, command.payload.recipe, "目标工艺");
      if (unit.line_state !== "ACTIVE" || unit.active_recipe_id === recipe.id ||
        !unit.bound_fund_ids.some(id => {
          const fund = requireEntry(world.funds, id, "生产资料");
          return fund.fund_type === recipe.fund_type &&
            (fund.compatible_recipes.length === 0 || fund.compatible_recipes.includes(recipe.id));
        })) reject(command, "invalid_input", "产线与转产工艺不兼容");
      const owner = requireEntry(world.actors, unit.operator_id, "产线经营者");
      const recipient = orderedValues(world.actors).find(actor => actor.id !== owner.id &&
        actor.actor_type === "organization" && actor.org_kind === "state" && actor.country_id === owner.country_id);
      if (recipe.conversion_cost > 0 && (!recipient || spendableMoney(owner) < recipe.conversion_cost)) {
        applied = 0;
      } else {
        if (recipient) transferMoney(world, owner, recipient, recipe.conversion_cost, "capital_spending", journal, unit.id);
        unit.line_state = "CONVERTING";
        unit.converting_to_recipe_id = recipe.id;
        unit.conversion_remaining_ticks = Math.max(1, recipe.conversion_ticks);
      }
      break;
    }
    case "TransferFundRight": {
      const fund = requireEntry(world.funds, target, "生产资料");
      requireEntry(world.actors, command.payload.owner, "新所有人");
      requireEntry(world.actors, command.payload.operator, "新经营者");
      if (fund.bound_project_id !== null) reject(command, "invalid_input", "建造占用的资产须先处理项目");
      fund.owner_id = command.payload.owner;
      fund.operator_id = command.payload.operator;
      for (const unit of orderedValues(world.units)) {
        if (unit.operator_id !== fund.operator_id) unit.bound_fund_ids = unit.bound_fund_ids.filter(id => id !== fund.id);
      }
      break;
    }
    case "Recruit": {
      const { owner, branch, tier } = command.payload;
      const actor = requireEntry(world.actors, owner, "征召方");
      if (!SKILL_ORDER.includes(tier) || actor.country_id !== target || actor.actor_type !== "organization" ||
        command.apply_phase === "stage4_logistics") reject(command, "invalid_input", "兵源范围、技能或执行阶段无效");
      const request = { country_id: target, skill_tier: tier, headcount: requested };
      const plan = planRecruitment(world, request);
      applied = plan.reduce((sum, source) => sum + source.headcount, 0);
      applyRecruitment(world, request, owner, branch, plan);
      details.sources = plan.map(source => ({ ...source }));
      break;
    }
    case "RecordPoliticalFriction": {
      const ends = command.payload.ends_before_tick;
      if (!Number.isSafeInteger(ends) || ends <= world.tick) reject(command, "invalid_input", "政治影响期限无效");
      world.political_effects ??= {};
      Object.defineProperty(world.political_effects, command.cmd_id, {
        value: { target, effect: command.payload.effect, starts_at_tick: world.tick, ends_before_tick: ends },
        enumerable: true, configurable: true, writable: true,
      });
      break;
    }
    case "BeginExpansion": {
      applied = beginExpansion(world, target, command.payload, journal);
      break;
    }
    case "ConvertReclaimedFund": {
      const result = convertReclaimedFund(world, target, command.payload);
      applied = result.applied;
      Object.assign(details, result);
      break;
    }
    case "SplitPop": {
      if (command.apply_phase === "stage4_logistics") reject(command, "invalid_input", "群体切分须在期界执行");
      applied = splitPop(world, target, command.payload.child_id, requested);
      break;
    }
    case "SetParticipation": {
      if (command.payload.rate > 1 || command.apply_phase === "stage4_logistics") {
        reject(command, "invalid_input", "劳动参与率须在期界设定为 0 至 1");
      }
      requirePop(world, target).participation_rate = command.payload.rate;
      break;
    }
    case "SetLaborBinding": {
      const unit = requireEntry(world.units, target, "用工单位");
      const request = command.payload;
      requirePop(world, request.pop_id);
      if (!SKILL_ORDER.includes(request.skill_tier) || !Number.isSafeInteger(request.priority) ||
        command.apply_phase === "stage4_logistics") reject(command, "invalid_input", "岗位技能、顺位或时间无效");
      const binding = unit.labor_bindings.find(item => item.id === request.id);
      if (binding) {
        if (binding.pop_id !== request.pop_id || binding.skill_tier !== request.skill_tier) {
          reject(command, "invalid_input", "重订劳动合同须另设编号以保留旧欠");
        }
        Object.assign(binding, request);
      } else unit.labor_bindings.push({
        ...request, approved_workers: 0, contracted_hours: 0, actual_hours_worked: 0, guaranteed_pay: 0,
        wage_accrued: 0, wage_paid_stage1: 0,
      });
      break;
    }
    case "RecordCasualties":
    case "Demobilize": {
      if (command.apply_phase === "stage4_logistics") reject(command, "invalid_input", "兵员结转须在期界执行");
      const force = requireEntry(world.military_forces, target, "兵员编制");
      const source = requirePop(world, force.pop_id);
      const tier = force.skill_tier;
      const gov = lookup(world.government?.countries ?? {},force.country_id);
      const registered = gov ? registeredService(gov,force.id) : 0;
      applied = Math.min(requested, Math.max(0,force.headcount - registered));
      if (applied <= 0) break;
      adjustForcePersonnel(force, -applied);
      source.alloc_military[tier] -= applied;
      if (command.op_type === "Demobilize") {
        source.alloc_idle_domestic[tier] += applied;
        break;
      }
      const killed = applied * (command.payload.killed / requested);
      const disabled = applied - killed;
      source.working_age_by_tier[tier] -= applied;
      source.elderly_disabled += disabled;
      journal.push({ type: "population", pop: source.id, delta: -killed, reference: command.cmd_id });
      details.killed = killed;
      details.disabled = disabled;
      if (disabled > 0 && command.payload.pension_per_disabled > 0) {
        const id = "PENSION/" + [force.owner_org_id, source.id].map(encodeURIComponent).join("/");
        const claim = lookup(world.claims, id) ?? newClaim(id, force.owner_org_id, source.id, "pension");
        claim.priority = 2;
        claim.rate_or_amount += disabled * command.payload.pension_per_disabled;
        world.claims[id] = claim;
        details.pension_claim_id = id;
      }
      break;
    }
    case "CancelProject": {
      const project = requireEntry(world.projects, target, "项目");
      const fraction = command.payload.salvage_fraction;
      if (project.status !== "IN_PROGRESS" || !(fraction >= 0 && fraction <= 1)) {
        reject(command, "invalid_input", "项目状态或回收比例无效");
      }
      cancelProject(world, project, fraction, journal);
      break;
    }
    case "SetTariff": {
      if (command.apply_phase === "stage4_logistics") reject(command, "invalid_input", "关税调整须在期界执行");
      const actor = requireEntry(world.actors, command.authority_claim.actor_id, "关税执行主体");
      const link = requireEntry(world.transport_links, target, "贸易通道");
      const dstZone = requireEntry(world.market_zones, link.to_zone_id, "入境市场区");
      if (dstZone.country_id !== actor.country_id) reject(command, "unauthorized", "只能调整入境本国通道的关税");
      const { unit_tariff, ad_valorem_rate, goods } = command.payload;
      const goodEntries = Object.entries(goods ?? {});
      if (unit_tariff === undefined && ad_valorem_rate === undefined && goodEntries.length === 0) {
        reject(command, "invalid_input", "SetTariff 须至少提供 unit_tariff、ad_valorem_rate 或 goods 之一");
      }
      if (ad_valorem_rate !== undefined && ad_valorem_rate > 2) reject(command, "invalid_input", "从价关税率不得超过 2 (200%)");
      for (const [goodId, rate] of goodEntries) {
        if (!lookup(world.commodities, goodId)) reject(command, "invalid_input", `未知关税商品 ${goodId}`);
        if (rate > 2) reject(command, "invalid_input", `商品从价关税率不得超过 2/${goodId}`);
      }
      details.before_unit = link.unit_tariff;
      if (link.ad_valorem_tariff !== undefined) details.before_ad_valorem = link.ad_valorem_tariff;
      if (unit_tariff !== undefined) link.unit_tariff = unit_tariff;
      else if (ad_valorem_rate !== undefined || goodEntries.length > 0) link.unit_tariff = 0;
      if (ad_valorem_rate !== undefined) link.ad_valorem_tariff = ad_valorem_rate;
      if (goodEntries.length > 0) link.good_ad_valorem_tariffs = { ...(link.good_ad_valorem_tariffs ?? {}), ...goods };
      if ((link.unit_tariff > 0 || (link.ad_valorem_tariff ?? 0) > 0 || Object.values(link.good_ad_valorem_tariffs ?? {}).some(r => r > 0)) && !link.customs_org_id) {
        link.customs_org_id = actor.id;
      }
      details.after_unit = link.unit_tariff;
      if (link.ad_valorem_tariff !== undefined) details.after_ad_valorem = link.ad_valorem_tariff;
      if (link.good_ad_valorem_tariffs) details.good_ad_valorem_tariffs = canonicalizeJson(link.good_ad_valorem_tariffs);
      break;
    }
    case "SetTaxRates": {
      if (command.apply_phase === "stage4_logistics") reject(command, "invalid_input", "税率调整须在期界执行");
      const actor = requireEntry(world.actors, command.authority_claim.actor_id, "财政税政主体");
      const regime = world.state_economy?.[target];
      if (!regime || target !== actor.country_id) reject(command, "unauthorized", "只能调整本国税率");
      const p = command.payload;
      if (
        p.corporate_profit_tax === undefined &&
        p.wealth_tax_rate === undefined &&
        p.inventory_tax_rate === undefined &&
        !p.sales_tax_by_good &&
        !p.sales_tax_by_tier
      ) {
        reject(command, "invalid_input", "SetTaxRates 至少须指定一项税率调整");
      }
      if (p.corporate_profit_tax !== undefined) {
        if (p.corporate_profit_tax > 0.8) reject(command, "invalid_input", "企业所得税率须在 0..0.8 之间");
        regime.tax_code.corporate_profit_tax = p.corporate_profit_tax;
      }
      if (p.wealth_tax_rate !== undefined) {
        if (p.wealth_tax_rate > 0.25) reject(command, "invalid_input", "月财富税率须在 0..0.25 之间");
        regime.tax_code.wealth_tax_rate = p.wealth_tax_rate;
      }
      if (p.inventory_tax_rate !== undefined) {
        if (p.inventory_tax_rate > 0.25) reject(command, "invalid_input", "月存货税率须在 0..0.25 之间");
        regime.tax_code.inventory_tax_rate = p.inventory_tax_rate;
      }
      if (p.sales_tax_by_good) {
        for (const [goodId, rate] of Object.entries(p.sales_tax_by_good)) {
          if (!lookup(world.commodities, goodId)) reject(command, "invalid_input", `未知流转税商品 ${goodId}`);
          if (rate > 0.8) reject(command, "invalid_input", `商品流转税率须在 0..0.8/${goodId}`);
        }
        regime.tax_code.sales_tax_by_good = { ...(regime.tax_code.sales_tax_by_good ?? {}), ...p.sales_tax_by_good };
      }
      if (p.sales_tax_by_tier) {
        for (const rate of Object.values(p.sales_tax_by_tier)) {
          if (rate > 0.8) reject(command, "invalid_input", "层级流转税率须在 0..0.8 之间");
        }
        regime.tax_code.sales_tax_by_tier = { ...(regime.tax_code.sales_tax_by_tier ?? {}), ...p.sales_tax_by_tier };
      }
      details.corporate_profit_tax = regime.tax_code.corporate_profit_tax;
      if (regime.tax_code.wealth_tax_rate !== undefined) details.wealth_tax_rate = regime.tax_code.wealth_tax_rate;
      if (regime.tax_code.inventory_tax_rate !== undefined) details.inventory_tax_rate = regime.tax_code.inventory_tax_rate;
      break;
    }
    case "UpdateBudgetLine": {
      if (command.apply_phase === "stage4_logistics") reject(command, "invalid_input", "预算调整须在期界执行");
      const actor = requireEntry(world.actors, command.authority_claim.actor_id, "财政预算主体");
      const regime = world.state_economy?.[target];
      if (!regime || target !== actor.country_id || !regime.budget) reject(command, "unauthorized", "只能调整本国常设预算");
      if (regime.budget.legislative_matter_id) reject(command, "unauthorized", "法定预算科目应经预算修订程序生效");
      const p = command.payload;
      const expanded = fiscalCommandVersion === 2 || p.pay_per_personnel !== undefined ||
        p.wage_share !== undefined || p.contractor_id !== undefined;
      const capLimit = Math.max(regime.budget.debt_ceiling * 2, spendableMoney(actor, world) * 10);
      if (p.monthly_cap > capLimit) reject(command, "invalid_input", "预算月度上限超出合法融资与财政规模边界");
      if ((p.pay_per_personnel !== undefined && p.kind !== "military_upkeep") ||
        (p.wage_share !== undefined && (p.kind !== "public_works" || p.wage_share > 1)) ||
        (p.contractor_id !== undefined && p.kind !== "public_works") ||
        ((p.good_id !== undefined || p.qty !== undefined || p.max_price !== undefined) &&
          p.kind !== "public_works" && p.kind !== "procurement") ||
        ((p.per_capita_amount !== undefined || p.max_l1_satisfaction !== undefined) && p.kind !== "social_transfer")) {
        reject(command, "invalid_input", "财政科目与参数不匹配");
      }
      if (p.good_id && !lookup(world.commodities, p.good_id)) reject(command, "invalid_input", "财政科目商品未知");
      if (p.contractor_id) {
        const contractor = lookup(world.actors, p.contractor_id);
        if (!contractor || contractor.actor_type !== "organization" || contractor.country_id !== target ||
          (fiscalTermsVersion === 2 && contractor.id === regime.budget.treasury_id) ||
          !sameCurrency(world, contractor, actor)) reject(command, "unauthorized", "承包方与预算国及币种不匹配");
      }
      const matched = regime.budget.lines.filter(line => line.kind === p.kind);
      const existing = !expanded ? matched.find(line => !p.good_id || !("good_id" in line) || line.good_id === p.good_id)
        : p.good_id ? matched.find(line => "good_id" in line && line.good_id === p.good_id) ??
        (p.kind === "public_works" && matched.length === 1 && !("good_id" in matched[0]!) ? matched[0] : undefined)
        : matched.length === 1 ? matched[0] : undefined;
      if (expanded && !p.good_id && matched.length > 1) reject(command, "invalid_input", "同类科目有多条，必须指定商品");
      if (fiscalTermsVersion === 2 && p.good_id &&
          matched.filter(line => "good_id" in line && line.good_id === p.good_id).length > 1)
        reject(command, "invalid_input", "商品对应多条预算科目，请经预算修订程序明确行号");
      if (existing?.cap_term) reject(command,"invalid_input","已有临时上限，重订前须核对原定恢复条款");
      if (p.duration_months !== undefined) {
        const month = world.economy_month;
        if (!existing || !expanded || month === undefined || fiscalTermsVersion === 1 ||
            !Number.isSafeInteger(p.duration_months) || p.duration_months < 1 || !Number.isSafeInteger(month+p.duration_months) ||
            Object.keys(p).some(k => !["kind","monthly_cap","duration_months","good_id"].includes(k)) ||
            (p.good_id !== undefined && (!("good_id" in existing) || existing.good_id !== p.good_id))) {
          reject(command,"invalid_input","临时额度仅适用于有明确期限的现有预算行，不能同时改变其他条件");
        }
        const last = month + p.duration_months - 1;
        if (month < regime.budget.effective_from_month ||
            (regime.budget.expires_after_month !== null && last > regime.budget.expires_after_month))
          reject(command,"invalid_input","临时上限超出预算有效期");
        details.last_month = last;
        details.restore_cap = existing.monthly_cap;
        existing.cap_term = {last_month:last,restore_cap:existing.monthly_cap};
      }
      if (fiscalTermsVersion === 2 && p.kind === "public_works" && p.monthly_cap > 0 &&
          !(p.contractor_id || (existing?.kind === "public_works" && existing.contractor_id !== regime.budget.treasury_id)))
        reject(command,"invalid_input","公共工程须有明确的非国库承包方，不能将预备额度视为已批准工程");
      if (existing) {
        details.before_cap = existing.monthly_cap;
        existing.monthly_cap = p.monthly_cap;
        if (existing.kind === "social_transfer") {
          if (p.max_l1_satisfaction !== undefined) existing.max_l1_satisfaction = Math.min(1, p.max_l1_satisfaction);
          if (p.per_capita_amount !== undefined) existing.per_capita_amount = p.per_capita_amount;
        } else if (existing.kind === "military_upkeep" && p.pay_per_personnel !== undefined) {
          details.before_pay_per_personnel = existing.pay_per_personnel;
          existing.pay_per_personnel = p.pay_per_personnel;
        } else if (existing.kind === "procurement" || existing.kind === "public_works") {
          if (expanded && existing.qty !== undefined) details.before_qty = existing.qty;
          if (expanded && existing.max_price !== undefined) details.before_max_price = existing.max_price;
          if (p.qty !== undefined) existing.qty = p.qty;
          if (p.max_price !== undefined) existing.max_price = p.max_price;
          if (existing.kind === "public_works") {
            if (expanded && p.good_id !== undefined) existing.good_id = p.good_id;
            if (p.contractor_id !== undefined) existing.contractor_id = p.contractor_id;
            if (p.wage_share !== undefined) {
              if (!existing.wage_transfer_pop_id) reject(command, "invalid_input", "公共工程科目未配置工资受款住户");
              details.before_wage_share = existing.wage_share ?? 0;
              existing.wage_share = p.wage_share;
            }
          }
        }
      } else if (p.kind === "social_transfer") {
        regime.budget.lines.push({
          kind: "social_transfer", priority: 4, monthly_cap: p.monthly_cap,
          max_l1_satisfaction: Math.min(1, p.max_l1_satisfaction ?? 0.92),
          per_capita_amount: p.per_capita_amount ?? 0.5,
        });
      } else if (p.kind === "public_works") {
        if (p.wage_share !== undefined) reject(command, "invalid_input", "新增公共工程科目需先配置工资受款住户");
        const defaultZone = orderedValues(world.market_zones).find(z => z.country_id === target);
        const contractor = p.contractor_id ?? (defaultZone ? world.actors[defaultZone.id + "/manufactures-operator"]?.id : undefined) ?? actor.id;
        regime.budget.lines.push({
          kind: "public_works", priority: 3, monthly_cap: p.monthly_cap,
          contractor_id: contractor,
          ...(p.good_id && lookup(world.commodities, p.good_id) ? { good_id: p.good_id, qty: p.qty ?? 1, max_price: p.max_price ?? 100 } : {}),
        });
      } else if (expanded && p.kind === "procurement" && p.good_id && p.qty !== undefined && p.max_price !== undefined) {
        regime.budget.lines.push({ kind: p.kind, priority: 2, monthly_cap: p.monthly_cap,
          good_id: p.good_id, qty: p.qty, max_price: p.max_price, delivery_months: 1 });
      } else {
        reject(command, "invalid_input", `当前预算未配置 ${p.kind} 科目`);
      }
      details.kind = p.kind;
      details.after_cap = p.monthly_cap;
      if (expanded && actor.currency) details.currency = actor.currency;
      if (expanded) {
        details.budget_id = regime.budget.budget_id;
        details.budget_line_index = existing ? regime.budget.lines.indexOf(existing) : regime.budget.lines.length - 1;
        details.treasury_id = regime.budget.treasury_id;
      }
      break;
    }
    case "SetPolicyRate": {
      if (command.apply_phase === "stage4_logistics") reject(command, "invalid_input", "政策利率调整须在期界执行");
      const actor = requireEntry(world.actors, command.authority_claim.actor_id, "央行执行主体");
      const regime = world.state_economy?.[target];
      if (!regime || target !== actor.country_id) reject(command, "unauthorized", "只能调整本国央行政策利率");
      if (command.payload.policy_rate > 0.25) reject(command, "invalid_input", "月政策利率不得超过 0.25");
      details.before = regime.central_bank.policy_rate;
      regime.central_bank.policy_rate = command.payload.policy_rate;
      details.after = regime.central_bank.policy_rate;
      if (command.payload.min_reserve_ratio !== undefined) {
        if (command.payload.min_reserve_ratio >= 1) reject(command, "invalid_input", "准备金率须小于 1");
        regime.central_bank.min_reserve_ratio = command.payload.min_reserve_ratio;
        details.min_reserve_ratio = regime.central_bank.min_reserve_ratio;
      }
      break;
    }
    case "InjectBankCapital": {
      if (command.apply_phase !== "pre_stage1") reject(command, "invalid_input", "银行资本注入须在 pre_stage1 执行");
      const actor = requireEntry(world.actors, command.authority_claim.actor_id, "注资国库");
      const pool = requireEntry(world.actors, target, "受助银行");
      if (pool.actor_type !== "credit_pool" || pool.country_id !== actor.country_id || !sameCurrency(world, actor, pool)) {
        reject(command, "invalid_input", "资本注入目标须为本国同币信用池");
      }
      const due = Math.min(command.payload.qty, spendableMoney(actor, world));
      applied = transferMoney(world, actor, pool, due, "transfer", journal, command.cmd_id);
      details.pool = pool.id;
      details.injected = applied;
      break;
    }
    case "SetMarketDecree": {
      if (command.apply_phase === "stage4_logistics") reject(command, "invalid_input", "市场法令须在期界调整");
      const actor = requireEntry(world.actors, command.authority_claim.actor_id, "法令执行主体");
      const zone = requireEntry(world.market_zones, target, "市场区");
      if (zone.country_id !== actor.country_id) reject(command, "unauthorized", "只能调整本方实控市场区的法令");
      const patch = command.payload;
      const base = resolveMarketDecree(world, target);
      const oldUnitCurr = marketUnitCurrency(zone);
      const next: MarketDecree = {
        ...base,
        ...patch,
        tax_code: patch.tax_code ? { ...base.tax_code, ...patch.tax_code } : base.tax_code,
        price_caps: patch.price_caps ? { ...patch.price_caps } : base.price_caps,
        ration_tiers: patch.ration_tiers ? structuredClone(patch.ration_tiers) : base.ration_tiers,
        open_offer_shares: patch.open_offer_shares ? { ...patch.open_offer_shares } : base.open_offer_shares,
        public_pricing_owners: patch.public_pricing_owners ? [...patch.public_pricing_owners] : base.public_pricing_owners,
        tax_currencies: patch.tax_currencies ? [...patch.tax_currencies] : base.tax_currencies,
      };
      if (!next.tax_currencies.length) reject(command, "invalid_input", "市场法令须至少指定一种纳税币种");
      if (world.monetary) {
        const known = world.monetary.currencies;
        if (!lookup(known, next.unit_of_account) || next.tax_currencies.some(code => !lookup(known, code))) {
          reject(command, "invalid_input", "市场法币或纳税币种未登记");
        }
        if (next.settlement_policy.mode === "multi_currency" && next.settlement_policy.allowed_currencies !== "any" &&
          next.settlement_policy.allowed_currencies.some(code => !lookup(known, code))) {
          reject(command, "invalid_input", "允许结算币种未登记");
        }
      }
      if (next.fiscal_account_id !== null && !lookup(world.actors, next.fiscal_account_id)) {
        reject(command, "invalid_input", "市场财政收款账户不存在");
      }
      const checkFraction = (v: number | undefined, label: string) => {
        if (v !== undefined && (!Number.isFinite(v) || v < 0 || v > 1)) reject(command, "invalid_input", `${label}须在 0 至 1 之间`);
      };
      checkFraction(next.tax_code.corporate_profit_tax, "企业利润税率");
      checkFraction(next.tax_code.wealth_tax_rate, "财产税率");
      checkFraction(next.tax_code.inventory_tax_rate, "库存税率");
      for (const r of Object.values(next.tax_code.sales_tax_by_good ?? {})) checkFraction(r, "商品流转税率");
      for (const r of Object.values(next.tax_code.sales_tax_by_tier ?? {})) checkFraction(r, "层级流转税率");
      checkFraction(next.collective_bargaining_weight, "集体协商权重");
      checkFraction(next.ltv_limit, "LTV上限");
      checkFraction(next.min_reserve_ratio, "法定准备金率");
      if (next.min_reserve_ratio >= 1) reject(command, "invalid_input", "法定准备金率须小于 1");
      if (!Number.isFinite(next.minimum_wage) || next.minimum_wage < 0) reject(command, "invalid_input", "最低工资无效");
      for (const cap of Object.values(next.price_caps)) {
        if (!Number.isFinite(cap) || cap <= 0) reject(command, "invalid_input", "限价须为正数");
      }
      if (next.unit_of_account !== oldUnitCurr && zone.price_currency === undefined && Object.keys(zone.prices).length > 0) {
        zone.price_currency = oldUnitCurr;
      }
      zone.decree = next;
      zone.currency = next.unit_of_account;
      details.market_zone_id = zone.id;
      details.before_currency = oldUnitCurr;
      details.after_currency = next.unit_of_account;
      break;
    }
    case "ExchangeCurrency": {
      if (command.apply_phase === "stage4_logistics") reject(command, "invalid_input", "显式换汇须在期界执行");
      const actor = requireEntry(world.actors, target, "换汇账户");
      const { from_currency, to_currency, qty } = command.payload;
      const result = executeCurrencyExchange(world, actor, from_currency, to_currency, qty, journal, command.cmd_id);
      applied = result.bought;
      details.from_currency = from_currency;
      details.to_currency = to_currency;
      details.sold = result.sold;
      details.bought = result.bought;
      details.month = economicTick(world);
      if (result.reason) details.unfilled_reason = result.reason;
      if (fxPressures && result.bought > QUANTITY_EPSILON) {
        fxPressures.push({
          code: to_currency,
          ...(result.reserveId ? { reserve_id: result.reserveId } : {}),
          demand: result.bought,
          supply: result.reserveId
            ? spendableMoneyInCurrency(world.actors[result.reserveId]!, to_currency, world) + result.bought
            : 0,
        });
        fxPressures.push({
          code: from_currency,
          demand: 0,
          supply: result.sold,
          source_sale: true,
        });
      }
      break;
    }
  }

  if (command.quantity_policy === "strict" && requested - applied > QUANTITY_EPSILON) {
    reject(command, "insufficient_quantity", `申请 ${requested}，可执行 ${applied}`);
  }
  const status = applied <= 0 ? "no_effect" : requested - applied > QUANTITY_EPSILON ? "partially_applied" : "applied";
  const requested_qty = "commitment_id" in payload ? lookup(context.original_quantities ?? {}, command.cmd_id) ?? requested : requested;
  const receipt: CommandReceipt = {
    cmd_id: command.cmd_id, source_ruling_id: command.source_ruling_id,
    effective_tick: world.tick, apply_phase: command.apply_phase, requested_qty,
    approved_qty: allocation?.approved ?? requested, applied_qty: applied, status, details,
  };
  world.op_log.push({
    op_id: command.cmd_id, tick: world.tick, actor_id: command.authority_claim.actor_id,
    mandate_id: command.authority_claim.mandate_id, op_type: command.op_type, summary: status,
    payload: { ...details, requested_qty, ...("commitment_id" in payload && { approved_qty: requested }), applied_qty: applied, source_ruling_id: command.source_ruling_id },
  });
  return receipt;
}
