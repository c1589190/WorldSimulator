"""Core orthogonal domain data models aligned with OpenSpec `general-multi-industry-model`."""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum
from typing import Dict, List, Optional, Tuple


class SkillTier(str, Enum):
    T0 = "T0"  # Unskilled physical labor / basic infantry
    T1 = "T1"  # Skilled / literate workers, assembly, standard technical troops
    T2 = "T2"  # Specialists, engineers, teachers, pilots, officers
    T3 = "T3"  # Top researchers, senior command, university faculty


SKILL_ORDER: Tuple[SkillTier, ...] = (SkillTier.T0, SkillTier.T1, SkillTier.T2, SkillTier.T3)


class CommodityKind(str, Enum):
    FLOW = "flow"          # Storable physical flow good
    SERVICE = "service"    # Non-storable per-period service flow (e.g., shipbuilding_work)


class CommodityTier(str, Enum):
    L1 = "L1"              # Subsistence necessities
    L2 = "L2"              # Regular consumer goods
    L3 = "L3"              # Luxury goods
    INDUSTRIAL = "industrial"
    STRATEGIC = "strategic"


class TradeAccess(str, Enum):
    PUBLIC = "public"          # Open civilian/commercial market pool
    RESTRICTED = "restricted"  # Restricted buyer pool (e.g., arms procurement Mandate required)
    NON_MARKET = "non_market"  # Direct allocation / non-traded service


class LineState(str, Enum):
    ACTIVE = "ACTIVE"
    CONVERTING = "CONVERTING"


class WageRegime(str, Enum):
    WORKING_CAPITAL = "working_capital"  # Stage 1 working-capital loan -> prepaid wages
    CASH_PREPAID = "cash_prepaid"        # Stage 1 cash-only prepaid -> downscale if short
    POST_SALE = "post_sale"              # Stage 5 post-sale deferred wages (with arrears/bailout)


class ResolutionRule(str, Enum):
    COLLATERAL_SEIZURE = "collateral_seizure"
    BAILOUT_ROLLOVER = "bailout_rollover"
    BANKRUPTCY_WRITEOFF = "bankruptcy_writeoff"


@dataclass
class Node:
    id: str
    name: str
    country_id: str
    market_zone_id: str
    urban_rural: str = "mixed"  # urban / rural / mixed
    climate_factor: float = 1.0


@dataclass
class MarketZone:
    id: str
    name: str
    country_id: str
    currency: str = "b"
    prices: Dict[str, float] = field(default_factory=dict)
    price_caps: Dict[str, float] = field(default_factory=dict)  # good -> max price when capped
    # For price-capped rationing: good -> {actor_id: tier_int (0 highest)}
    ration_tiers: Dict[str, Dict[str, int]] = field(default_factory=dict)
    # Historical log per tick
    price_history: List[Dict[str, float]] = field(default_factory=list)


@dataclass
class TransportLink:
    id: str
    from_zone_id: str
    to_zone_id: str
    carrier_org_id: str
    customs_org_id: Optional[str]
    phys_capacity: float
    unit_freight_cost: float
    unit_tariff: float = 0.0
    transit_delay: int = 0  # 0 = same tick arrival, >=1 = stored in in_transit buckets
    # in_transit[(good_id, arrival_tick)] = volume
    in_transit: Dict[Tuple[str, int], float] = field(default_factory=dict)
    # Per-tick telemetry
    last_flow: Dict[str, float] = field(default_factory=dict)


@dataclass
class Commodity:
    id: str
    name: str
    kind: CommodityKind = CommodityKind.FLOW
    tier: CommodityTier = CommodityTier.INDUSTRIAL
    trade_access: TradeAccess = TradeAccess.PUBLIC
    unit_transport_load: float = 1.0
    base_price: float = 1.0


@dataclass
class FundAsset:
    id: str
    fund_type: str  # farmland / coal_mine / iron_mine / steel_mill / shipyard_slipway / factory / school / etc.
    node_id: str
    owner_id: str
    operator_id: str
    capacity: float
    spec_rating: float = 0.0  # e.g., slipway max displacement rating (35000 tons)
    depreciation_rate: float = 0.0
    depletable_reserve: Optional[float] = None  # For mines/oilfields
    compatible_recipes: List[str] = field(default_factory=list)
    bound_project_id: Optional[str] = None
    valuation_per_unit: float = 10.0  # Collateral reference valuation


@dataclass
class Recipe:
    id: str
    name: str
    fund_type: str
    fund_per_scale: float
    flow_inputs: Dict[str, float]  # good_id -> amount per scale
    labor_reqs: Dict[SkillTier, float]  # skill_tier -> hours per scale
    flow_outputs: Dict[str, float]  # good_id -> amount per scale
    climate_sensitive: bool = False
    is_education: bool = False
    education_target_tier: Optional[SkillTier] = None
    education_source_tier: Optional[SkillTier] = None
    education_duration: int = 2
    education_tuition_per_student: float = 0.0
    is_military_training: bool = False
    military_branch: Optional[str] = None
    conversion_ticks: int = 1
    conversion_cost: float = 0.0
    base_efficiency: float = 0.6
    efficiency_ramp: float = 0.2
    immediate_intra_tick_delivery: bool = False  # Default False: strict opening-inventory isolation!


@dataclass
class Actor:
    id: str
    name: str
    country_id: str
    node_id: str
    market_zone_id: str
    actor_type: str  # pop / organization / credit_pool / external_market
    cash: float = 0.0  # Base money
    inventory: Dict[str, float] = field(default_factory=dict)
    isolated_reserves: Dict[str, float] = field(default_factory=dict)
    # Financial claims/liabilities against CreditPools: pool_id -> balance
    deposits: Dict[str, float] = field(default_factory=dict)
    loans: Dict[str, float] = field(default_factory=dict)
    # Per-tick income accounting (for dynamic class derivation & audit)
    tick_claim_income: float = 0.0
    tick_operating_income: float = 0.0
    tick_wage_income: float = 0.0

    def total_liquid_money(self) -> float:
        return self.cash + sum(self.deposits.values())

    def reset_tick_income(self) -> None:
        self.tick_claim_income = 0.0
        self.tick_operating_income = 0.0
        self.tick_wage_income = 0.0


@dataclass
class Pop(Actor):
    urban_rural: str = "rural"
    youth: float = 0.0
    working_age_by_tier: Dict[SkillTier, float] = field(
        default_factory=lambda: {t: 0.0 for t in SKILL_ORDER}
    )
    elderly_disabled: float = 0.0
    participation_rate: float = 0.85  # Max share of non-military/non-student working_age willing to work
    hours_per_worker: float = 100.0
    # Consumption requirements per total_pop per tick
    l1_per_capita: Dict[str, float] = field(default_factory=lambda: {"grain": 0.10, "coal": 0.02})
    l2_per_capita: Dict[str, float] = field(default_factory=lambda: {"consumer_goods": 0.05})
    l3_per_capita: Dict[str, float] = field(default_factory=lambda: {"luxury_goods": 0.02})
    savings_propensity: float = 0.25
    preferred_credit_pool_id: Optional[str] = None
    # Dynamic state tracked each tick
    l1_satisfaction: float = 1.0
    labor_efficiency_mod: float = 1.0
    unrest: float = 0.0
    derived_class: str = "unclassified"
    derived_stratum: str = "unclassified"
    cash_endurance_ticks: float = 0.0
    # Rolling income history (claim_inc, operating_inc, wage_inc) for multi-period class derivation
    income_history: List[Tuple[float, float, float]] = field(default_factory=list)
    # Per-tick mutually exclusive working_age allocations by tier
    alloc_active_labor: Dict[SkillTier, float] = field(
        default_factory=lambda: {t: 0.0 for t in SKILL_ORDER}
    )
    alloc_in_training: Dict[SkillTier, float] = field(
        default_factory=lambda: {t: 0.0 for t in SKILL_ORDER}
    )
    alloc_military: Dict[SkillTier, float] = field(
        default_factory=lambda: {t: 0.0 for t in SKILL_ORDER}
    )
    alloc_idle_domestic: Dict[SkillTier, float] = field(
        default_factory=lambda: {t: 0.0 for t in SKILL_ORDER}
    )

    @property
    def working_age_total(self) -> float:
        return sum(self.working_age_by_tier.values())

    @property
    def total_pop(self) -> float:
        return self.youth + self.working_age_total + self.elderly_disabled


@dataclass
class Organization(Actor):
    org_kind: str = "enterprise"  # state / grain_bureau / enterprise / estate / union / military_hq
    preferred_credit_pool_id: Optional[str] = None
    reserve_spoilage_rate: float = 0.01  # Per-tick spoilage on isolated grain reserves
    tax_rate: float = 0.0


@dataclass
class LoanRecord:
    loan_id: str
    borrower_id: str
    principal: float
    interest_rate: float
    is_working_capital: bool = False
    originated_tick: int = 0
    term_ticks: int = 4
    amortization_rate: float = 0.25
    priority: int = 1
    overdue_ticks: int = 0
    overdue_threshold: int = 2
    resolution_rule: ResolutionRule = ResolutionRule.BANKRUPTCY_WRITEOFF
    collateral_fund_id: Optional[str] = None
    guarantor_id: Optional[str] = None


@dataclass
class CreditPool(Actor):
    reserve_ratio: float = 1.0  # 1.0 = traditional hard-cash usurer; <1.0 = fractional-reserve modern bank
    base_interest_rate: float = 0.05
    deposit_interest_rate: float = 0.02
    capital_equity: float = 0.0
    min_capital_ratio: float = 0.08
    next_loan_seq: int = 1
    # Mirror ledgers (strictly synchronized with Actor.deposits / Actor.loans)
    deposits_in: Dict[str, float] = field(default_factory=dict)
    # Per-contract loan ledger keyed strictly by unique `loan_id` (NEVER merges term & WC loans!)
    loans_out: Dict[str, LoanRecord] = field(default_factory=dict)

    @property
    def total_deposits(self) -> float:
        return sum(self.deposits_in.values())

    @property
    def total_loans(self) -> float:
        return sum(rec.principal for rec in self.loans_out.values())

    def borrower_total_loan(self, borrower_id: str) -> float:
        return sum(rec.principal for rec in self.loans_out.values() if rec.borrower_id == borrower_id)

    def balance_sheet_gap(self) -> float:
        """Must always equal 0.0: Cash + InterbankDeposits + Loans == DepositsIn + Equity."""
        return (self.cash + sum(self.deposits.values()) + self.total_loans) - (
            self.total_deposits + self.capital_equity
        )

    def available_lending_capacity(self) -> float:
        if self.reserve_ratio >= 1.0:
            # 100% hard-cash lender: demand deposits MUST remain backed by vault cash;
            # only free cash above required deposit reserves (i.e., own capital / surplus cash) is loanable!
            required_reserves = self.total_deposits * min(1.0, self.reserve_ratio)
            return max(0.0, self.cash - required_reserves)
        # Fractional-reserve bank: constrained by cash/reserve_ratio and capital adequacy
        max_deposits = self.cash / self.reserve_ratio
        deposit_headroom = max(0.0, max_deposits - self.total_deposits)
        max_loans_by_cap = self.capital_equity / max(self.min_capital_ratio, 1e-6)
        capital_headroom = max(0.0, max_loans_by_cap - self.total_loans)
        return min(deposit_headroom, capital_headroom)


@dataclass
class ExternalMarket(Actor):
    """Explicit boundary actor for world trade outside the 3 nations (keeps SFC 100% closed)."""
    buy_caps: Dict[str, float] = field(default_factory=dict)
    sell_offers: Dict[str, float] = field(default_factory=dict)


@dataclass
class LaborBinding:
    pop_id: str
    skill_tier: SkillTier
    requested_workers: float
    priority: int = 2  # Lower number = higher priority (e.g., 1=corvee/state, 2=contract, 3=casual)
    wage_per_hour: float = 0.10
    is_guaranteed: bool = False  # True = permanent worker guaranteed pay; False = casual per-actual-hour
    approved_workers: float = 0.0
    contracted_hours: float = 0.0
    actual_hours_worked: float = 0.0
    guaranteed_pay: float = 0.0
    wage_accrued: float = 0.0
    wage_paid_stage1: float = 0.0


@dataclass
class ProductionUnit:
    id: str
    name: str
    country_id: str
    node_id: str
    market_zone_id: str
    operator_id: str
    active_recipe_id: str
    bound_fund_ids: List[str] = field(default_factory=list)
    labor_bindings: List[LaborBinding] = field(default_factory=list)
    wage_regime: WageRegime = WageRegime.WORKING_CAPITAL
    credit_pool_id: Optional[str] = None
    line_state: LineState = LineState.ACTIVE
    converting_to_recipe_id: Optional[str] = None
    conversion_remaining_ticks: int = 0
    line_efficiency: float = 1.0
    target_stock_periods: float = 1.2  # Restocking multiplier for next tick
    direct_output_to_org_id: Optional[str] = None  # e.g., state arsenal direct delivery
    target_project_id: Optional[str] = None  # e.g., shipyard pouring service progress into Project
    is_public_education: bool = False
    public_sponsor_org_id: Optional[str] = None
    # Per-tick diagnostic state
    last_scale: float = 0.0
    last_installed_scale: float = 0.0
    last_outputs: Dict[str, float] = field(default_factory=dict)
    last_bottleneck: str = "none"
    last_shortfall_scale: float = 0.0
    last_wc_borrowed: float = 0.0


@dataclass
class Project:
    id: str
    name: str
    country_id: str
    owner_id: str
    node_id: str
    slipway_fund_id: str
    target_fund_type: str
    target_capacity: float
    target_spec_rating: float
    required_progress: float
    accumulated_progress: float = 0.0
    # Tracked physical steel equivalent poured (for salvage accounting on cancel)
    invested_steel: float = 0.0
    status: str = "IN_PROGRESS"  # IN_PROGRESS / COMPLETED / CANCELLED


@dataclass
class ExpansionOrder:
    """Physical capacity expansion project with material consumption & construction lead time."""
    id: str
    unit_id: str
    fund_id: str
    fund_type: str
    operator_id: str
    delta_capacity: float
    remaining_ticks: int
    invested_money: float
    invested_materials: Dict[str, float] = field(default_factory=dict)


@dataclass
class SchoolReservoir:
    """Strict sub-index of Pop's in-training headcount (never duplicates Pop totals)."""
    id: str
    inst_unit_id: str
    pop_id: str
    from_youth: bool  # True = youth primary enrollment; False = working_age脱产 training
    source_tier: Optional[SkillTier]
    target_tier: SkillTier
    grad_tick: int
    headcount: float
    military_branch: Optional[str] = None  # Non-None for military academy trainees
    required_ticks: int = 2
    completed_ticks: float = 0.0


@dataclass
class MilitaryForce:
    """Strict sub-index of Pop's mobilized_military working_age headcount."""
    id: str
    name: str
    country_id: str
    owner_org_id: str
    branch: str  # infantry / navy / airforce
    pop_id: str
    skill_tier: SkillTier
    headcount: float
    equipment_stock: Dict[str, float] = field(default_factory=dict)


@dataclass
class Mandate:
    id: str
    principal_id: str
    agent_id: str
    target_ref: str  # unit_id, link_id, market_zone_id, country_id, or "pop:<id>"
    action: str  # collect_rent / evict / transit_pass / price_cap / l1_floor_veto / reserve_release / arms_buy / conscript / reserved_occupation / switch_recipe
    priority: int = 10  # Higher integer = stronger sovereign authority in conflict resolution
    active: bool = True
    fee_rate: float = 0.0  # Agent commission share on collected proceeds
    params: Dict[str, float] = field(default_factory=dict)


@dataclass
class Claim:
    id: str
    unit_id: Optional[str]
    payer_id: str
    payee_id: str
    rule_type: str  # fixed / share_output / wage_prepaid / wage_post_sale / pension / tax
    asset: str  # good_id or "money"
    rate_or_amount: float
    priority: int = 1
    mandate_id: Optional[str] = None
    arrears: float = 0.0
    overdue_ticks: int = 0
    overdue_threshold: int = 1
    accrue_arrears: bool = True
    resolution_rule: ResolutionRule = ResolutionRule.COLLATERAL_SEIZURE
    collateral_fund_id: Optional[str] = None
    guarantor_id: Optional[str] = None
    allow_cross_asset: bool = False
    active: bool = True
    terminated_tick: Optional[int] = None
    termination_reason: Optional[str] = None
    # Per-tick telemetry (accrued, paid, old arrears cleared, new arrears added)
    last_due: float = 0.0
    last_paid: float = 0.0
    last_arrears_paid: float = 0.0
    last_current_paid: float = 0.0
    last_new_arrears: float = 0.0


@dataclass
class StateOp:
    op_id: str
    tick: int
    actor_id: str
    mandate_id: Optional[str]
    op_type: str
    summary: str
    payload: Dict[str, object] = field(default_factory=dict)


@dataclass
class ConservationLedger:
    """Explicit per-tick event counters used to verify 5 global invariants to machine precision."""
    flow_produced: Dict[str, float] = field(default_factory=dict)
    flow_prod_consumed: Dict[str, float] = field(default_factory=dict)
    flow_house_consumed: Dict[str, float] = field(default_factory=dict)
    flow_mil_consumed: Dict[str, float] = field(default_factory=dict)
    flow_spoilage: Dict[str, float] = field(default_factory=dict)
    flow_project_salvage: Dict[str, float] = field(default_factory=dict)
    flow_service_poured: Dict[str, float] = field(default_factory=dict)
    flow_service_expired: Dict[str, float] = field(default_factory=dict)
    central_bank_issuance: float = 0.0
    fund_built_cap: Dict[str, float] = field(default_factory=dict)
    fund_depreciated_cap: Dict[str, float] = field(default_factory=dict)
    pop_births: float = 0.0
    pop_natural_deaths: float = 0.0
    pop_famine_deaths: float = 0.0
    pop_combat_deaths: float = 0.0
    project_progress_poured: float = 0.0
    project_progress_completed: float = 0.0
    project_progress_cancelled: float = 0.0

    def add(self, bucket: Dict[str, float], key: str, amount: float) -> None:
        bucket[key] = bucket.get(key, 0.0) + amount


@dataclass
class WorldState:
    tick: int = 0
    nodes: Dict[str, Node] = field(default_factory=dict)
    market_zones: Dict[str, MarketZone] = field(default_factory=dict)
    transport_links: Dict[str, TransportLink] = field(default_factory=dict)
    commodities: Dict[str, Commodity] = field(default_factory=dict)
    funds: Dict[str, FundAsset] = field(default_factory=dict)
    recipes: Dict[str, Recipe] = field(default_factory=dict)
    actors: Dict[str, Actor] = field(default_factory=dict)
    units: Dict[str, ProductionUnit] = field(default_factory=dict)
    projects: Dict[str, Project] = field(default_factory=dict)
    expansion_orders: List[ExpansionOrder] = field(default_factory=list)
    school_reservoirs: List[SchoolReservoir] = field(default_factory=list)
    military_forces: Dict[str, MilitaryForce] = field(default_factory=dict)
    mandates: Dict[str, Mandate] = field(default_factory=dict)
    claims: Dict[str, Claim] = field(default_factory=dict)
    op_log: List[StateOp] = field(default_factory=list)
    # Audit logs across ticks
    conservation_reports: List[Dict[str, float]] = field(default_factory=list)
    sam_snapshots: List[Dict[str, Dict[str, float]]] = field(default_factory=list)
    sna_unit_logs: List[Dict[str, object]] = field(default_factory=list)
    sna_actor_logs: List[Dict[str, object]] = field(default_factory=list)
    l1_breakdown_logs: List[Dict[str, object]] = field(default_factory=list)
    # Per-tick active accounting collector (populated during step_world, cleared/archived at end)
    tick_accountant: Optional[object] = None

    def pops(self) -> List[Pop]:
        return [a for a in self.actors.values() if isinstance(a, Pop)]

    def credit_pools(self) -> List[CreditPool]:
        return [a for a in self.actors.values() if isinstance(a, CreditPool)]

    def organizations(self) -> List[Organization]:
        return [a for a in self.actors.values() if isinstance(a, Organization)]

    def external_markets(self) -> List[ExternalMarket]:
        return [a for a in self.actors.values() if isinstance(a, ExternalMarket)]

    def has_active_mandate(self, target_ref: str, action: str, agent_id: Optional[str] = None) -> Optional[Mandate]:
        """Return highest-priority active Mandate matching target_ref & action (and optional agent)."""
        matches = [
            m
            for m in self.mandates.values()
            if m.active
            and m.target_ref == target_ref
            and m.action == action
            and (agent_id is None or m.agent_id == agent_id)
        ]
        if not matches:
            return None
        return max(matches, key=lambda m: m.priority)
