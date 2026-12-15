import { type PositionRequest } from "../political-support.js";
import { type OutreachRequest } from "../outreach.js";
import { type ReserveRequest, type DrawRequest } from "../commitments.js";
import { type Id, type SkillTier, type Amounts } from "../domain.js";
import { type ExpansionRequest, type ReclaimedFundRequest } from "../transitions.js";
import { type MarketDecree } from "../market-decree.js";
import { type JsonObject } from "../snapshot.js";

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
