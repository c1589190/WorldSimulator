import { type CommandKind, type WorldCommand, type CommandContext } from "./contracts.js";
import { type Id } from "../domain.js";
import { dependencyOrder, DependencyError } from "../dependency-order.js";
import { type WorldState, canonicalizeJson } from "../snapshot.js";
import { lookup, QUANTITY_EPSILON } from "../state.js";
import { outreachProblem } from "../outreach.js";
import { positionProblem } from "../political-support.js";
import { isEffective } from "../authority.js";
import { commitmentProblem } from "../commitments.js";
import { sameCurrency, quantizeMoney, actorCurrency } from "../monetary.js";
import { localAllocation, allocationPaid } from "../local-allocation.js";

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

export { reject, checkControlMarket };
