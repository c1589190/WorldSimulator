import type { MarketDecree } from "./market-decree.js";

export type Id = string;
export type Amounts = Record<Id, number>;
export type SkillTier = "T0" | "T1" | "T2" | "T3";
export const SKILL_ORDER: readonly SkillTier[] = ["T0", "T1", "T2", "T3"];

export type SkillCounts = Record<SkillTier, number>;
export type LocationKind = "urban" | "rural" | "mixed";
export type CommodityTier = "L1" | "L2" | "L3" | "industrial" | "strategic";
export type TradeAccess = "public" | "restricted" | "non_market";
export type WageRegime = "working_capital" | "cash_prepaid" | "post_sale";
export type ResolutionRule = "collateral_seizure" | "bailout_rollover" | "bankruptcy_writeoff";

export interface Node {
  id: Id;
  name: string;
  country_id: Id;
  market_zone_id: Id;
  province_id: number | null;
  freight_location?: { kind: "province" } | { kind: "external_port"; source: string };
  urban_rural: LocationKind;
  climate_factor: number;
}

export interface MarketZone {
  id: Id;
  name: string;
  country_id: Id;
  currency: string;
  exchange_rate: number;
  prices: Amounts;
  price_caps: Amounts;
  ration_tiers: Record<Id, Amounts>;
  price_history: Amounts[];
  funded_shortfall?: Amounts;
  decree?: MarketDecree;
  price_currency?: Id;
  public_satisfaction?: number;
  l2_satisfaction?: number;
  unemployment_rate?: number;
  unrest?: number;
}

export interface TransitBatch {
  acquisition_cost?: number;
  purpose_evidence?: import("./transport-records.js").TransportPurposeEvidence;
  supply?: import("./military-supply.js").UnitSupplyAssignment;
  batch_id: Id;
  carrier_id: Id;
  shipper_id: Id;
  owner_id: Id;
  consignee_id: Id;
  payer_id: Id;
  good_id: Id;
  qty: number;
  origin_zone: Id;
  target_zone: Id;
  eta_tick: number;
  status: "in_transit" | "stranded" | "arrived";
  destination_bucket?: "inventory" | "isolated_reserves" | "trading_inventory";
  journey?: import("./node-freight.js").FreightJourney;
}

export interface TransportLink {
  id: Id;
  from_zone_id: Id;
  to_zone_id: Id;
  from_node_id?: Id;
  to_node_id?: Id;
  load_facility_id?: Id;
  unload_facility_id?: Id;
  carrier_org_id: Id;
  customs_org_id: Id | null;
  phys_capacity: number;
  unit_freight_cost: number;
  unit_tariff: number;
  ad_valorem_tariff?: number;
  good_ad_valorem_tariffs?: Amounts;
  good_unit_tariffs?: Amounts;
  transit_delay: number;
  in_transit: TransitBatch[];
  last_flow: Amounts;
}

export interface Commodity {
  id: Id;
  name: string;
  kind: "flow" | "service";
  tier: CommodityTier;
  trade_access: TradeAccess;
  unit_transport_load: number;
  base_price: number;
  storage_loss?: number;
}

export interface FundAsset {
  id: Id;
  fund_type: string;
  node_id: Id;
  owner_id: Id;
  operator_id: Id;
  capacity: number;
  spec_rating: number;
  depreciation_rate: number;
  depletable_reserve: number | null;
  compatible_recipes: Id[];
  bound_project_id: Id | null;
  valuation_per_unit: number;
  replacement_value?: number;
  maturity_month?: number;
  batch_unit_id?: Id;
  batch_cash?: number;
  control_shares?: Amounts;
  upkeep?: { contractor: Id; cost_per_capacity: number; material_per_capacity?: Amounts };
  dividend_fraction?: number;
}

export interface EducationRecipe {
  source_tier: SkillTier | null;
  target_tier: SkillTier;
  duration: number;
  tuition_per_student: number;
  military_branch: string | null;
}

export interface Recipe {
  id: Id;
  name: string;
  fund_type: string;
  fund_per_scale: number;
  flow_inputs: Amounts;
  labor_reqs: Partial<SkillCounts>;
  flow_outputs: Amounts;
  climate_sensitive: boolean;
  education: EducationRecipe | null;
  conversion_ticks: number;
  conversion_cost: number;
  base_efficiency: number;
  efficiency_ramp: number;
  immediate_intra_tick_delivery: boolean;
}

interface ActorAccount {
  /** 占用不改变资产所有权，只从对应资金来源的可支付量中扣除。 */
  earmarked?: { cash: number; deposits: Amounts };
  currency?: Id;
  cash_by_currency?: Amounts;
  foreign_wallets?: Record<Id, Id>;
  invoice_wallets?: Id[];
  trading_inventory?: Amounts;
  inventory_costs?: Partial<Record<"inventory" | "trading_inventory" | "isolated_reserves", Amounts>>;
  location_inventory_qty?: Record<Id, Partial<Record<"inventory" | "trading_inventory" | "isolated_reserves", Amounts>>>;
  location_inventory_costs?: Record<Id, Partial<Record<"inventory" | "trading_inventory" | "isolated_reserves", Amounts>>>;
  /** 部队编号、节点编号、实物和成本。本账与通用库存互斥。 */
  unit_supply_stock?: Record<Id, Record<Id, import("./military-supply.js").SupplyStock>>;
  public_bonds?: Amounts;
  public_debt?: Amounts;
  issued_currency_liability?: number;
  id: Id;
  name: string;
  country_id: Id;
  node_id: Id;
  market_zone_id: Id;
  cash: number;
  inventory: Amounts;
  isolated_reserves: Amounts;
  deposits: Amounts;
  loans: Amounts;
  tick_claim_income: number;
  tick_operating_income: number;
  tick_wage_income: number;
}

export interface IncomePeriod {
  claim_income: number;
  operating_income: number;
  wage_income: number;
}

export interface Pop extends ActorAccount {
  reinvestment_rate?: number;
  cohort_source?: string;
  market_max_prices?: Amounts;
  actor_type: "pop";
  urban_rural: LocationKind;
  youth: number;
  working_age_by_tier: SkillCounts;
  elderly_disabled: number;
  participation_rate: number;
  mobilization_priority?: number;
  hours_per_worker: number;
  l1_per_capita: Amounts;
  l2_per_capita: Amounts;
  l3_per_capita: Amounts;
  savings_propensity: number;
  preferred_credit_pool_id: Id | null;
  l1_satisfaction: number;
  l2_satisfaction?: number;
  public_satisfaction?: number;
  satisfaction_drivers?: {
    readonly l1: number;
    readonly l2: number;
    readonly employment: number;
    readonly purchasing_power: number;
    readonly financial_stability: number;
  };
  labor_efficiency_mod: number;
  unrest: number;
  derived_class: string;
  derived_stratum: string;
  cash_endurance_ticks: number;
  income_history: IncomePeriod[];
  alloc_active_labor: SkillCounts;
  alloc_in_training: SkillCounts;
  alloc_military: SkillCounts;
  alloc_idle_domestic: SkillCounts;
}

export interface Organization extends ActorAccount {
  actor_type: "organization";
  industry_id?: Id;
  control_blocks?: Record<Id, number>;
  market_min_prices?: Amounts;
  stock_spoilage_rates?: Amounts;
  org_kind: string;
  preferred_credit_pool_id: Id | null;
  reserve_spoilage_rate: number;
  tax_rate: number;
  tax_recipient_id?: Id;
  tax_cash_buffer?: number;
}

export interface LoanRecord {
  loan_id: Id;
  borrower_id: Id;
  principal: number;
  interest_rate: number;
  is_working_capital: boolean;
  originated_tick: number;
  term_ticks: number;
  amortization_rate: number;
  priority: number;
  overdue_ticks: number;
  overdue_threshold: number;
  resolution_rule: ResolutionRule;
  collateral_fund_id: Id | null;
  liquidate_collateral?: boolean;
  limited_recourse?: boolean;
  inventory_collateral?: Id;
  guarantor_id: Id | null;
}

export interface CreditPool extends ActorAccount {
  actor_type: "credit_pool";
  reserve_ratio: number;
  base_interest_rate: number;
  deposit_interest_rate: number;
  capital_equity: number;
  /** 动态银行分项保存加减法舍入的低位，不计作一笔交易。 */
  posting_residual?: { cash: number; capital_equity: number };
  min_capital_ratio: number;
  next_loan_seq: number;
  deposits_in: Amounts;
  loans_out: Record<Id, LoanRecord>;
  liquidity_suspended?: boolean;
  last_haircut_month?: number;
}

export interface ExternalMarket extends ActorAccount {
  actor_type: "external_market";
  buy_caps: Amounts;
  sell_offers: Amounts;
  remaining_season_quota: Amounts;
}

export type Actor = Pop | Organization | CreditPool | ExternalMarket;

export interface LaborBinding {
  id: Id;
  pop_id: Id;
  skill_tier: SkillTier;
  requested_workers: number;
  priority: number;
  wage_per_hour: number;
  renew_from_tick?: number;
  contract_months?: number;
  signed_month?: number;
  is_guaranteed: boolean;
  approved_workers: number;
  contracted_hours: number;
  actual_hours_worked: number;
  guaranteed_pay: number;
  wage_accrued: number;
  wage_paid_stage1: number;
}

export interface ProductionUnit {
  id: Id;
  name: string;
  country_id: Id;
  node_id: Id;
  market_zone_id: Id;
  operator_id: Id;
  active_recipe_id: Id;
  bound_fund_ids: Id[];
  labor_bindings: LaborBinding[];
  wage_regime: WageRegime;
  credit_pool_id: Id | null;
  line_state: "ACTIVE" | "CONVERTING";
  converting_to_recipe_id: Id | null;
  conversion_remaining_ticks: number;
  line_efficiency: number;
  target_stock_periods: number;
  direct_output_to_org_id: Id | null;
  target_project_id: Id | null;
  is_public_education: boolean;
  public_sponsor_org_id: Id | null;
  last_scale: number;
  last_installed_scale: number;
  last_outputs: Amounts;
  last_bottleneck: string;
  last_shortfall_scale: number;
  last_wc_borrowed: number;
  planned_scale?: number;
  expansion?: {
    contractor: Id;
    material_per_capacity: Amounts;
    cost_per_capacity: number;
    months: number;
    scale_fraction: number;
    maintenance_per_capacity: number;
    maintenance_material_per_capacity?: Amounts | undefined;
    term_months: number;
    work_per_capacity?: number | undefined;
    construction_wage?: number | undefined;
    dividend_fraction?: number | undefined;
  };
}

export interface Project {
  id: Id;
  name: string;
  country_id: Id;
  owner_id: Id;
  node_id: Id;
  slipway_fund_id: Id;
  target_fund_type: string;
  target_capacity: number;
  target_spec_rating: number;
  required_progress: number;
  accumulated_progress: number;
  invested_materials: Amounts;
  status: "IN_PROGRESS" | "COMPLETED" | "CANCELLED";
}

export interface ExpansionOrder {
  id: Id;
  started_month?: number;
  unit_id: Id;
  fund_id: Id;
  fund_type: string;
  operator_id: Id;
  delta_capacity: number;
  remaining_ticks: number;
  invested_money: number;
  invested_materials: Amounts;
  construction?: { contractor: Id; required: number; completed: number; wage: number };
}

export interface SchoolReservoir {
  id: Id;
  inst_unit_id: Id;
  pop_id: Id;
  from_youth: boolean;
  source_tier: SkillTier | null;
  target_tier: SkillTier;
  grad_tick: number;
  headcount: number;
  military_branch: string | null;
  required_ticks: number;
  completed_ticks: number;
}

export interface MilitaryForce {
  id: Id;
  name: string;
  country_id: Id;
  owner_org_id: Id;
  branch: string;
  pop_id: Id;
  skill_tier: SkillTier;
  headcount: number;
  equipment_stock: Amounts;
  province_id: number | null;
  formation?: import("./military-formation.js").MilitaryFormation;
  supply_district_id?: Id;
  supply_requirements?: Record<Id, { fixed?: number; per_person?: number }>;
}

export interface Mandate {
  commitment_terms?: import("./commitments.js").CommitmentTerms;
  /** 政府程序按签发日期生成，不能由提交者指定。 */
  commitment_from_month?: number;
  id: Id;
  principal_id: Id;
  agent_id: Id;
  target_ref: Id;
  action: string;
  active: boolean;
  starts_at_tick: number;
  ends_before_tick: number | null;
  /** 在同一权限范围内，数值较大的权源优先。 */
  priority: number;
  fee_rate: number;
  params: Amounts;
}

export interface Claim {
  id: Id;
  unit_id: Id | null;
  payer_id: Id;
  payee_id: Id;
  rule_type: string;
  currency?: Id;
  delivery_good_id?: Id;
  asset: Id;
  rate_or_amount: number;
  priority: number;
  mandate_id: Id | null;
  arrears: number;
  overdue_ticks: number;
  overdue_threshold: number;
  accrue_arrears: boolean;
  resolution_rule: ResolutionRule;
  collateral_fund_id: Id | null;
  guarantor_id: Id | null;
  allow_cross_asset: boolean;
  active: boolean;
  terminated_tick: number | null;
  termination_reason: string | null;
  last_due: number;
  last_paid: number;
  last_arrears_paid: number;
  last_current_paid: number;
  last_new_arrears: number;
}
