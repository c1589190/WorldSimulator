import type { CanonicalWorldSnapshot, CommandContext, CommandReceipt, CurrencyPayment, Id, IncomePeriod, MonetarySystem, MapTopology, PassageBlocker, ProvinceControl, StatRegion,
  PoliticalMatter, TurnOptions, TurnPreview, WorldCommand } from "@worldsim/core";
import type { FreightMap, FreightView } from "./freight-view.js";

export type QueryView = "accounts" | "forces" | "logistics" | "mandates" | "intel" | "sna" | "map" | "capacity";
export type OperatorType = "human" | "ai_agent" | "caretaker";

export interface DecisionSeat {
  readonly seat_id: Id;
  readonly tier: 0 | 1 | 2;
  readonly actor_ids: readonly Id[];
  readonly mandate_ids: readonly Id[];
  readonly offline_behavior?: "hold" | "caretaker" | "defer";
}

export type IntelTarget =
  | { readonly kind: "inventory"; readonly actor_id: Id; readonly good_id: Id }
  | { readonly kind: "passage"; readonly link_id: Id }
  | { readonly kind: "traffic"; readonly link_id: Id; readonly good_id: Id };

export interface IntelChannel {
  readonly channel_id: Id;
  readonly target_scope: IntelTarget;
  readonly delay_turns: number;
  readonly noise_model: "exact" | "bounded_band" | "qualitative";
  readonly band_width?: number;
  readonly source: string;
  readonly confidence: number;
}

export interface VisibilityScope {
  readonly scope_id: Id;
  readonly seat_id: Id;
  readonly owned_actor_ids: readonly Id[];
  readonly intel_channels: readonly IntelChannel[];
  readonly allowed_query_views: readonly QueryView[];
  readonly visible_province_ids?: readonly number[];
  readonly transport_dispatch?: readonly TransportDispatchGrant[];
}

export interface TransportDispatchGrant {
  readonly resource: "corridor" | "facility" | "voyage" | "berth";
  readonly resource_id: Id;
  readonly from_month: number;
  readonly through_month: number;
}

export interface CampaignSettings {
  /** 旧档省略此项；审签迁移后的规则同时保留在分支的政府登记里。 */
  readonly identity_policy?: "person";
  readonly regions?: import("./regions.js").RegionalRoster;
  readonly seats: readonly DecisionSeat[];
  readonly scopes: readonly VisibilityScope[];
  readonly spectators_enabled: boolean;
  readonly months_per_turn?: NonNullable<TurnOptions["months"]>;
  readonly economy_rules_version?: string;
  readonly topology?: MapTopology;
  readonly measurements?: WorkbenchMeasurements;
}

export interface WorkbenchMeasurements {
  readonly good_units?: Readonly<Record<Id, string>>;
  readonly account_currency?: string;
  readonly transport_load_unit?: string;
}

export interface SeatOperatorBinding {
  readonly branch: Id;
  readonly seat_id: Id;
  readonly operator_type: OperatorType;
  readonly operator_id: Id;
  readonly active_session_token: string;
  readonly inbox_token: string;
  readonly participant_id: Id;
  readonly session_epoch: number;
  readonly bound_at: string;
}

export interface RoundAnchor {
  readonly round_id?: Id;
  readonly branch: Id;
  readonly turn: number;
  readonly base_node_hash: string;
}

export interface TimelineNode {
  readonly delayed?: readonly import("./independent-node.js").Observation[];
  readonly node_hash: string;
  readonly branch: Id;
  readonly parent_node_hash: string | null;
  readonly sim_date: string;
  readonly snapshot: CanonicalWorldSnapshot;
  readonly state_hash: string;
}

export interface BriefingEntry {
  readonly id: Id;
  readonly value: unknown;
}

export interface IntelEntry {
  readonly channel_id: Id;
  readonly target: IntelTarget;
  readonly as_of_turn: number;
  readonly source: string;
  readonly confidence: number;
  readonly is_delayed_or_noisy: boolean;
  readonly value: boolean | number | "none" | "present" | { readonly lower: number; readonly upper: number };
}

export type GovernmentSnapshot = NonNullable<CanonicalWorldSnapshot["government"]>["countries"][string];

export interface GovernmentDisclosure {
  readonly representation?: Pick<NonNullable<NonNullable<GovernmentSnapshot["nodes"][string]["access"]>["representation"]>,
    "kind" | "subject" | "from" | "until" | "source">;
  readonly country: Id;
  readonly date: string;
  readonly node_hash: string;
  readonly government: Partial<GovernmentSnapshot>;
}

export interface PoliticalIdentity {
  readonly office: Id;
  readonly appointment: Id;
  readonly person: Id;
  readonly case_id?: Id;
}

export interface PopulationWork {
  readonly unit_id: Id;
  readonly activity: string;
  readonly requested: number;
  readonly approved: number;
  readonly hours: number;
}

export interface PopulationRow {
  readonly id: Id;
  readonly name: string;
  readonly country_id: Id;
  readonly market_zone_id: Id;
  readonly market: string;
  readonly currency: Id | null;
  readonly population: number;
  readonly youth: number;
  readonly working_age: number;
  readonly elderly_disabled: number;
  readonly military: number;
  readonly employed: number | null;
  readonly cash: number;
  readonly income: IncomePeriod | null;
  readonly economic_class: string | null;
  readonly stratum: string | null;
  readonly subsistence: number | null;
  readonly l2_satisfaction?: number | null;
  readonly public_satisfaction?: number | null;
  readonly unrest?: number | null;
  readonly cash_endurance: number | null;
  readonly source?: string;
  readonly work: readonly PopulationWork[];
}

export interface PopulationView {
  readonly date: string;
  readonly tick: number;
  readonly rows: readonly PopulationRow[];
  readonly previous?: Omit<PopulationView, "previous">;
}

export interface WorkbenchCurrency {
  readonly reference: Id;
  readonly reporting_currency?: Id;
  readonly currencies: Readonly<MonetarySystem["currencies"]>;
  readonly rates: Readonly<MonetarySystem["rates"]>;
}

export interface TradeSettlement {
  readonly batch_id: Id;
  readonly good_id: Id;
  readonly qty: number;
  readonly from_country: Id;
  readonly to_country: Id;
  readonly payments: readonly (Omit<CurrencyPayment, "recipient_id"> & { readonly recipient_id?: Id })[];
}

export interface DeliveredCaseNotice {
  readonly case_id: Id;
  readonly version: number;
  readonly action: "refer" | "defer";
  readonly message_id: Id;
  readonly revisit: string;
}

export interface BriefingPacket extends RoundAnchor {
  readonly organization?: import("./directive-round.js").OrganizationalBriefing;
  readonly regional_tasks?: readonly import("./regions.js").RegionalNotice[];
  readonly support?: ReturnType<typeof import("./support-briefing.js").supportBriefing>;
  readonly pending_cases?: readonly DeliveredCaseNotice[];
  readonly government?: GovernmentDisclosure;
  readonly population?: readonly PopulationRow[];
  readonly monetary?: WorkbenchCurrency;
  readonly political_identity?: PoliticalIdentity;
  readonly briefing_id: string;
  readonly seat_id: Id;
  readonly scope_id: Id;
  readonly sim_date: string;
  readonly economy_start_date?: string;
  readonly settlement_date?: string;
  readonly deadline: string;
  readonly views: Readonly<Partial<Record<Exclude<QueryView, "intel" | "map" | "capacity">, readonly BriefingEntry[]>>>;
  readonly intel: readonly IntelEntry[];
  readonly map?: WorkbenchMap;
  readonly freight?: FreightView;
}

export interface MapMarket {
  readonly id: Id;
  readonly name: string;
  readonly currency: Id;
  readonly country_id?: Id;
  readonly prices?: Readonly<Record<Id, number>>;
  readonly exchange_rate?: number;
}

export interface MapBatch {
  readonly id: Id;
  readonly good_id: Id;
  readonly qty: number;
  readonly eta_tick: number;
  readonly status: "in_transit" | "stranded" | "unavailable" | "arrived";
}

export interface MapLink {
  readonly id: Id;
  readonly province_chain: readonly number[];
  readonly railway_ids: readonly Id[];
  readonly through_province_ids: readonly number[];
  readonly from_zone_id: Id;
  readonly to_zone_id: Id;
  readonly as_of_turn: number;
  readonly passable: boolean | null;
  readonly capacity?: number;
  readonly blocker?: PassageBlocker;
  readonly source?: string;
  readonly confidence?: number;
  readonly batches: readonly MapBatch[];
  readonly activity?: MapLinkActivity;
  readonly freight?: {
    readonly from_node_id: Id;
    readonly to_node_id: Id;
    readonly transit_months: number;
    readonly facility_ids: readonly Id[];
    readonly water: boolean;
  };
}

export interface DisclosedSupplyStock {
  readonly node_id: Id;
  readonly province_id: number;
  readonly goods: Readonly<Record<Id, number>>;
}

export interface MapLinkActivity {
  readonly dispatched: Readonly<Record<Id, number>> | null;
  readonly arrived: Readonly<Record<Id, number>> | null;
  readonly load_used: number | null;
}

export interface MapForce {
  readonly id: Id;
  readonly name: string;
  readonly country_id: Id;
  readonly branch: Id;
  readonly province_id: number;
  readonly headcount: number;
  readonly equipment_stock: Readonly<Record<Id, number>>;
}

export interface WorkbenchMap {
  readonly relations?: NonNullable<CanonicalWorldSnapshot["chronology"]>["relations"];
  readonly monetary?: WorkbenchCurrency;
  readonly audience: "host" | "spectator" | "seat";
  readonly sim_date: string;
  readonly as_of_turn: number;
  readonly substrate_id: Id | null;
  readonly provinces: Readonly<Record<string, Readonly<ProvinceControl>>>;
  readonly rivers?: Readonly<NonNullable<NonNullable<NonNullable<CanonicalWorldSnapshot["overlay"]>["infrastructure"]>["rivers"]>>;
  readonly freight?: FreightMap;
  readonly regions: Readonly<Record<Id, Readonly<Omit<StatRegion, "province_ids">>>>;
  readonly markets: Readonly<Record<Id, MapMarket>>;
  readonly goods: Readonly<Record<Id, string>>;
  readonly good_units?: Readonly<Record<Id, string>>;
  readonly transport_load_unit?: string;
  readonly links: readonly MapLink[];
  readonly forces: readonly MapForce[];
}

export interface ConditionalClause {
  readonly trigger_basis: "known_intel" | "formal_response" | "objective_event";
  readonly condition_target: string;
  readonly eval_point: "on_freeze" | "pre_stage1" | "post_stage4";
  readonly default_if_unresolved: Id;
}

export interface SubmissionItem {
  readonly references?: readonly Id[] | undefined;
  readonly directive?: import("./directive-schema.js").Directive | undefined;
  readonly item_id: Id;
  readonly raw_order: string;
  /** 尚待本人寄发的照会，不能当成投递凭据。 */
  readonly pending_letter?: true | undefined;
  /** 已送达的本人照会。仅记录发信，无执行内容。 */
  readonly sent_letter_id?: Id | undefined;
  readonly intent?: DecisionIntent | undefined;
  readonly mode_hint?: "strict" | "best_effort";
  readonly conditional?: ConditionalClause;
  readonly structured?: import("./decision-preflight.js").StructuredDecisionCommand | undefined;
  readonly effective_month?: string | undefined;
  readonly depends_on?: readonly Id[] | undefined;
  readonly execution?: "independent" | "atomic" | undefined;
  readonly carried_from?: { readonly receipt_node: string; readonly item_id: Id } | undefined;
}

export interface DecisionIntent {
  readonly kind: "execute" | "case" | "report" | "stance" | "maintain" | "unclear";
  readonly basis: string;
  readonly ambiguity?: string | undefined;
  readonly target_id?: Id | undefined;
}

export interface CaseDispositionRef {
  readonly case_id: Id;
  readonly version: number;
  readonly source_id: Id;
}

export interface SkillUse {
  readonly name: string;
  readonly version: string;
  readonly content_hash: string;
  readonly stage: "activity" | "decision" | "political" | "initial" | "final";
  readonly actor_id: Id;
  readonly method: "model" | "checklist";
  readonly reference: string;
  readonly input_hash: string;
}

export interface DecisionSubmission extends RoundAnchor {
  readonly political_identity?: PoliticalIdentity;
  readonly submission_id: Id;
  readonly seat_id: Id;
  readonly submission_status: "submitted" | "abstained" | "offline_default";
  readonly items: readonly SubmissionItem[];
  readonly rationale?: string;
  readonly model_source?: DecisionModelSource;
}

export interface DecisionModelSource {
  readonly skill_uses?: readonly SkillUse[] | undefined;
  readonly requested_model: string;
  readonly reported_model?: string;
  readonly request_id?: string;
  readonly message_ids?: readonly Id[];
  readonly memory_version?: string;
  readonly prompt_version?: string;
}

export type DeliveryKind = "briefing" | "receipt" | "correction" | "invitation" | "handover" | "narrative" | "government" | "political" | "authority" | "activity";

export interface PoliticalAgenda {
  readonly confirmations?: readonly {
    readonly task: Id; readonly stage: "before" | "after"; readonly done:boolean;
    readonly changed:boolean; readonly pending_offices:readonly Id[];
  }[];
  readonly identity?: PoliticalIdentity;
  readonly id: Id;
  readonly country?: Id;
  readonly actor: Id;
  readonly jurisdiction: Id;
  readonly title: string;
  readonly text: string;
  readonly kind: PoliticalMatter["kind"];
  readonly phase: PoliticalMatter["phase"];
  readonly revision: number;
  readonly deadline: string;
  readonly vote_index: number;
  readonly grants: readonly NonNullable<CanonicalWorldSnapshot["politics"]>["grants"][string][];
  readonly offers: readonly NonNullable<CanonicalWorldSnapshot["politics"]>["matters"][string]["offers"][number][];
  readonly seats: readonly PoliticalMatter["votes"][number]["seats"][number][];
  readonly fingerprint: string;
  readonly seat_names?: Readonly<Record<Id, string>>;
}

export interface DeliveryPayload {
  readonly matter_notice?: {readonly matter_id:Id; readonly source_seat:Id; readonly reply_to?:Id};
  readonly case_notice?: Omit<DeliveredCaseNotice, "message_id">;
  readonly transport_inherited?: readonly Id[];
  readonly political?: PoliticalAgenda;
  readonly authority?: { readonly actor: Id; readonly date: string; readonly gained: PoliticalAgenda["grants"];
    readonly lost: PoliticalAgenda["grants"] };
  readonly government?: GovernmentDisclosure;
  readonly note?: string;
  readonly packet?: BriefingPacket;
  readonly receipt?: SeatReceipt;
  readonly decisions?: readonly AtlasDecisionItem[];
  readonly previous_decisions?: readonly DecisionSubmission[];
  readonly correction_of?: Id;
  readonly narrative?: NarrativeReport;
  readonly activity?: ActivityBriefing;
  readonly activity_digest?: ActivityDigestPayload;
  readonly inherited?: readonly { readonly message_id: Id; readonly payload: DeliveryPayload }[];
}

export interface DeliveryDraft {
  readonly draft_id: Id;
  readonly version: number;
  readonly branch: Id;
  readonly seat_id: Id;
  readonly participant_id: Id;
  readonly kind: DeliveryKind;
  readonly base_node_hash: string;
  readonly round_id: Id | null;
  readonly payload: DeliveryPayload;
  readonly digest: string;
  readonly state: "draft" | "approved" | "delivered" | "stale" | "cancelled";
  readonly created_at: string;
  readonly approved_at: string | null;
}

export interface SeatMessage extends DeliveryDraft {
  readonly message_id: Id;
  readonly sequence: number;
  readonly sent_at: string;
  readonly read_at: string | null;
}

export interface RoundPreparation {
  readonly monetary?: WorkbenchCurrency;
  readonly round_id: Id;
  readonly branch: Id;
  readonly base_node_hash: string;
  readonly turn: number;
  readonly sim_date: string;
  readonly state: "preparing" | "locked" | "accepting" | "frozen" | "committed" | "void";
  readonly seats: readonly Id[];
}

export interface FrozenSubmission {
  readonly prior_matters?: readonly {
    readonly item_id: string;
    readonly matters: NonNullable<AdjudicationRuling['matters']>;
    readonly notices?: readonly {message_id:Id; matter_id:Id; source_seat:Id; note:string}[];
  }[];
  readonly decision: DecisionSubmission;
  readonly content_hash: string;
  readonly frozen_at: string;
  readonly offline_behavior?: DecisionSeat["offline_behavior"];
}

export interface AdjudicationRuling {
  readonly matters?: readonly import('zod').output<typeof import('./decision-intent.js').matterSchema>[] | undefined;
  readonly intent?: DecisionIntent | undefined;
  readonly disposition?: CaseDispositionRef | undefined;
  readonly quantity_unit?: string | undefined;
  readonly requested_qty?: number | undefined;
  readonly ruling_id: Id;
  readonly source_type: WorldCommand["source_type"];
  readonly source_ref: Id;
  readonly source_seat_id?: Id;
  readonly outcome: "approved" | "approved_capped" | "rejected_unauthorized" | "deferred" | "political_friction";
  readonly authority_basis: string;
  readonly evidence: string;
  readonly command_ids: readonly Id[];
  readonly quantity_cap?: number;
  readonly rng_record?: { readonly rule_version: string; readonly seed: string; readonly roll_result: string };
  readonly condition_resolution?: {
    readonly evaluated_at: ConditionalClause["eval_point"];
    readonly evidence_ref: Id | null;
    readonly chosen_branch: string;
  };
  readonly friction_effect?: { readonly target: Id; readonly effect: Id; readonly ends_before_tick: number };
}

export interface TurnBundle extends RoundAnchor {
  readonly skill_uses?: readonly SkillUse[] | undefined;
  readonly bundle_id: Id;
  readonly frozen_submission_hashes: readonly string[];
  readonly loaded_skills: readonly string[];
  readonly rules_version: string;
  readonly gm_mode: "human" | "llm" | "hybrid";
  readonly rulings: readonly AdjudicationRuling[];
  readonly commands: readonly WorldCommand[];
}

export interface SeatFact {
  readonly support?: Readonly<Record<string, number | string>>;
  readonly cmd_id: Id;
  readonly status: CommandReceipt["status"];
  readonly applied_qty: number;
  readonly effective_tick: number;
  readonly economy_month?: number;
  readonly requested_qty?: number;
  readonly approved_qty?: number;
  readonly good_id?: Id;
  readonly unit?: string;
  readonly budget?: Readonly<Record<string, number | string>>;
  readonly procurement?: readonly { readonly month: number; readonly good_id: Id; readonly unit?: string; readonly ordered_qty: number;
    readonly contracted_qty: number; readonly procurement_payment: number }[];
  readonly reason?: "dependency_not_fulfilled";
  readonly shipments?: readonly { readonly batch_id: Id; readonly qty: number; readonly eta_tick: number }[];
  readonly reservations?: readonly { readonly batch_id: Id; readonly qty: number; readonly departure_month: number; readonly arrival_month: number }[];
}

export type ScenarioEvent = NonNullable<CommandContext["scenario_events"]>[Id];
export type TurnRules = Pick<TurnOptions, "substrate" | "logisticsPolicy" | "demographics" | "policies" | "unit_supply" | "support_reviews" | "estimate_reviews" | "signal_version">;
export type TurnPreviewResult =
  | { readonly kind: "valid"; readonly bundle_digest: string; readonly preview: TurnPreview;
      readonly review_digest?: string; readonly issues?: readonly string[] }
  | { readonly kind: "validation"; readonly code: string; readonly message: string; readonly command_id?: Id }
  | { readonly kind: "fault"; readonly failure_id: number; readonly message: string };

export interface FormalOffer {
  readonly offer_id: Id;
  readonly sender: Id;
  readonly recipient: Id;
  readonly proposal: string;
  readonly response: "accepted" | "rejected" | null;
}

export interface SeatReceipt {
  readonly settlements?: readonly TradeSettlement[];
  readonly summary?: SeatReceiptSummary;
  readonly node_hash: string;
  readonly turn: number;
  readonly submission_status: DecisionSubmission["submission_status"];
  readonly facts: readonly SeatFact[];
  readonly submission_failure?: SeatAttemptFailure;
  readonly decisions?: readonly AtlasDecisionItem[];
  readonly period?: { readonly from: string; readonly through: string; readonly published_at: string; readonly months: readonly string[] };
}

export interface SeatReceiptSummary {
  readonly fiscal: readonly { country_id: Id; month: number; currency: Id | null; tax: number; spending: number;
    balance: number; shortfall: number; debt: number; military_pay: number; relief_paid: number }[];
  readonly treasury_cash: readonly { country_id: Id; currency: Id | null; opening: number | null; closing: number }[];
  readonly markets: readonly { market_id: Id; month: number; unemployment_rate?: number }[];
  readonly inventories: readonly { good_id: Id; opening: number; closing: number }[];
  readonly trade: readonly { from_country: Id; to_country: Id; currency: Id; invoice_value: number }[];
  readonly budget_coverage: readonly Omit<NonNullable<TurnPreview["budget_coverage"]>[number], "treasury_id">[];
}

export interface SeatAttemptFailure {
  readonly stage: "setup" | "model" | "submit";
  readonly category: "transport_disconnect" | "provider_rate_limit" | "provider_error" | "scope_denied" |
    "schema_invalid" | "step_exhausted" | "round_closed" | "runtime_error" | "timeout" | "unknown";
  readonly tool?: string;
}

export interface NarrativeReport {
  readonly node_hash: string;
  readonly version: number;
  readonly text_markdown: string;
  readonly created_at: string;
}

export interface RoundStatus {
  readonly audience?: "host" | "seat" | "spectator";
  readonly inbox_sequence?: number;
  readonly question_revision?: string;
  readonly communication_window?: SeatCapabilities["window"];
  readonly map_available?: boolean;
  readonly freight_available?: boolean;
  readonly transport_available?: boolean;
  readonly transport_access?: string;
  readonly transport_node_hash?: string;
  readonly branch: Id;
  readonly node_hash: string;
  readonly sim_date: string;
  readonly tick: number;
  readonly round: (RoundAnchor & {
    readonly deadline: string;
    readonly frozen: boolean;
    readonly states: readonly { readonly seat_id: Id; readonly status: DecisionSubmission["submission_status"] | "pending" }[];
  }) | null;
}

export interface SeatLetter {
  readonly message_id: Id;
  readonly sequence: number;
  readonly branch: Id;
  readonly sender_seat_id: Id;
  readonly recipient_seat_id: Id;
  readonly phase: "activity" | "decision";
  readonly phase_id: Id;
  readonly base_node_hash: string;
  readonly text: string;
  readonly reply_to: Id | null;
  readonly sent_at: string;
  readonly read_at: string | null;
  readonly handled_at: string | null;
  readonly handling: "confirmed" | "replied" | null;
}

export interface SeatMailSignal {
  readonly reason: "letters_pending" | WaitTriggerReason;
  readonly recipients: readonly { readonly seat_id: Id; readonly sequence: number }[];
  readonly answers?: readonly { readonly seat_id: Id; readonly sequence: number }[];
}

export interface SeatQuestionInput {
  readonly request_id: Id;
  readonly phase_id: Id;
  readonly category: "rules" | "tool" | "briefing" | "inquiry" | "budget";
  readonly text: string;
  readonly message_id?: Id | undefined;
  readonly budget?: { readonly title: string; readonly monthly_ceiling: number } | undefined;
}

export interface SeatQuestionResolution {
  readonly source?: { readonly kind: "record" | "interview" | "report" | "estimate"; readonly origin: string;
    readonly date: string; readonly revisit?: string | undefined } | undefined;
  readonly request_id: Id;
  readonly disposition: "answered" | "forwarded" | "deferred";
  readonly text: string;
  readonly draft_id?: Id | undefined;
}

export interface SeatQuestion {
  readonly question_id: Id;
  readonly branch: Id;
  readonly phase: "activity" | "decision";
  readonly phase_id: Id;
  readonly seat_id: Id;
  readonly base_node_hash: string;
  readonly opened_at: string;
  readonly question: SeatQuestionInput;
  readonly answers: readonly (SeatQuestionResolution & { readonly sequence: number; readonly answered_at: string; readonly model_inputs?: readonly { phase_id: string; received_at: string }[] })[];
}

export interface SeatCapabilities {
  readonly window: { readonly id: Id; readonly phase: "activity" | "decision"; readonly deadline: string } | null;
  readonly views: readonly QueryView[];
  readonly economy: boolean;
  readonly countries: readonly Id[];
  readonly markets: readonly Id[];
  readonly transport: boolean;
  readonly transport_network?: boolean;
  readonly government: boolean;
  readonly organization?: boolean;
  readonly politics: boolean;
  readonly offers: boolean;
  readonly preflight: boolean;
  readonly activity: boolean;
  readonly budget_proposal: boolean;
  readonly trade_agreements: boolean;
  readonly node_hash: string | null;
  readonly known_nodes: readonly string[];
  readonly receipt_nodes: readonly string[];
  readonly contacts: readonly Id[];
  readonly formal_contacts: readonly Id[];
}

export type TimelineSummary = Pick<TimelineNode, "node_hash" | "branch" | "sim_date"> & {
  readonly tick: number;
};

export interface AtlasTimeline {
  readonly branch: Id;
  readonly branches: readonly Id[];
  readonly head_node_hash: string;
  readonly nodes: readonly TimelineSummary[];
}

export interface AtlasSeat {
  readonly seat_id: Id;
  readonly display_name?: string;
  readonly political_kind?: "party" | "municipality" | "coalition";
  readonly countries: readonly Id[];
  readonly status: DecisionSubmission["submission_status"] | "pending" | "inactive";
  readonly operator_id?: Id;
  readonly operator_type?: OperatorType;
  readonly items?: readonly SubmissionItem[];
  readonly facts?: readonly SeatFact[];
  readonly decisions?: readonly AtlasDecisionItem[];
  readonly model_source?: DecisionModelSource;
}

export interface AtlasDecisionItem {
  readonly intent: SubmissionItem;
  readonly ruling?: Pick<AdjudicationRuling, "outcome" | "quantity_cap" | "quantity_unit" | "requested_qty"> &
    Partial<Pick<AdjudicationRuling, "matters" | "authority_basis" | "evidence" | "condition_resolution">> &
    { readonly reason?: string };
  readonly facts: readonly (SeatFact & {
    readonly requested_qty?: number;
    readonly approved_qty?: number;
    readonly good_id?: Id;
  })[];
}

export interface AtlasView {
  readonly node: TimelineSummary;
  readonly country_names?: Readonly<Record<Id, string>>;
  readonly map: WorkbenchMap;
  readonly seats: readonly AtlasSeat[];
  readonly decision_turn: number | null;
  readonly next_round?: { readonly turn: number; readonly frozen: boolean; readonly seats: readonly AtlasSeat[] };
}

export interface AdjudicationInput {
  readonly matter_recipients?: Readonly<Record<Id,readonly Id[]>>;
  readonly anchor: RoundAnchor;
  readonly economy_rules_version?: CampaignSettings["economy_rules_version"];
  readonly economy_start_date?: string;
  readonly settlement_date?: string;
  readonly submissions: readonly FrozenSubmission[];
  readonly briefings: readonly BriefingPacket[];
  readonly offers: readonly FormalOffer[];
  readonly scenario_events: NonNullable<CommandContext["scenario_events"]>;
}

export interface WorkbenchLedger {
  readonly economy_month?: number;
  readonly fx_book?: Readonly<Record<Id, { demand: number; supply: number; private_sales?: number; thin: boolean }>>;
  readonly equity_flows?: readonly { month: number; from: Id; to: Id; market: string; industry: string; equity: number; currency: Id }[];
  readonly external_cash_flows?: readonly { country_id: Id; currency: Id; inflows: number; outflows: number }[];
  readonly industries?: readonly {
    id: Id; name: string; country_id: Id; market: string; industry: string; currency: string;
    cash: number; deposits: number; loans: number; installed: number; running: number; building: number;
    wages: number; revenue: number; concentration: number;
    batches: readonly { id: Id; owner: string; phase: "producing" | "building"; capacity: number;
      cash: number; debt: number; completed_hours?: number; required_hours?: number }[];
  }[];
  readonly monetary?: WorkbenchCurrency;
  readonly settlements?: readonly TradeSettlement[];
  readonly trade_constraints?: readonly { country_id: Id; market: string; good_id: Id; reason: string }[];
  readonly audience?: "host" | "spectator" | "seat";
  readonly currencies_by_country?: Readonly<Record<Id, readonly Id[]>>;
  readonly turn: number;
  readonly rows: CanonicalWorldSnapshot["sna_actor_logs"];
  readonly actors: Readonly<Record<Id, { readonly name: string; readonly country_id: Id }>>;
  readonly currency?: string;
  readonly countries: readonly Id[];
  readonly goods: readonly { readonly id: Id; readonly name: string; readonly unit?: string }[];
  readonly seat_ids: readonly Id[];
}

export interface EconomyMarket extends MapMarket {
  readonly country_id: Id;
  readonly province_count: number;
  readonly reference_prices: Readonly<Record<Id, number>>;
  readonly decree?: CanonicalWorldSnapshot["market_zones"][Id]["decree"];
  readonly public_satisfaction?: number | null;
  readonly l2_satisfaction?: number | null;
  readonly unemployment_rate?: number | null;
  readonly unrest?: number | null;
}

export interface EconomyIndicators {
  readonly cash: number | null;
  readonly treasury_cash: number | null;
  readonly output_at_base_prices: number | null;
  readonly tax: number | null;
  readonly spending: number | null;
  readonly fiscal_balance: number | null;
  readonly public_debt: number | null;
  readonly loan_rate: number | null;
  readonly deposit_rate: number | null;
  readonly price_index: number | null;
  readonly unemployment_rate?: number | null;
  readonly avg_l1_satisfaction?: number | null;
  readonly avg_l2_satisfaction?: number | null;
  readonly avg_public_satisfaction?: number | null;
  readonly avg_unrest?: number | null;
  readonly fiscal_shortfall?: number | null;
  readonly suspended_banks?: number | null;
  readonly lolr_issued?: number | null;
}

export interface EconomyTimePoint {
  readonly node: TimelineSummary;
  readonly currency: Id | null;
  readonly indicators: EconomyIndicators;
  readonly output: Readonly<Record<Id, number>>;
  readonly markets: readonly EconomyMarket[];
  readonly bank_rates: Readonly<Record<Id, { readonly loan: number; readonly deposit: number }>>;
}

export interface EconomyGood {
  readonly id: Id;
  readonly name: string;
  readonly unit?: string;
}

export interface EconomyUnit {
  readonly unit: Pick<CanonicalWorldSnapshot["units"][Id], "id" | "name" | "market_zone_id" | "line_state" |
    "last_scale" | "last_outputs" | "last_bottleneck" | "last_shortfall_scale" | "last_wc_borrowed" | "wage_regime">;
  readonly operator: Readonly<{ id: Id; name: string; industry_id?: Id }>;
  readonly recipe: CanonicalWorldSnapshot["recipes"][Id] | null;
  readonly installed_scale: number;
  readonly utilization: number | null;
  readonly currency: Id | null;
  readonly labor: readonly (CanonicalWorldSnapshot["units"][Id]["labor_bindings"][number] & { readonly name: string })[];
  readonly accounts: CanonicalWorldSnapshot["sna_unit_logs"][number] | null;
  readonly inventory: Readonly<Record<Id, number>>;
  readonly inventory_scope: "location" | "operator";
  readonly funds: readonly (Pick<CanonicalWorldSnapshot["funds"][Id], "id" | "fund_type" | "capacity" | "spec_rating" |
    "depreciation_rate" | "depletable_reserve" | "valuation_per_unit" | "upkeep"> & {
    readonly maintenance_paid: number | null;
    readonly maintenance_materials: Readonly<Record<Id, number>>;
  })[];
  readonly orders: readonly CanonicalWorldSnapshot["expansion_orders"][Id][];
}

export interface EconomyBank {
  readonly id: Id;
  readonly name: string;
  readonly market_zone_id: Id;
  readonly currency: Id | null;
  readonly cash: number;
  readonly deposits: number;
  readonly loans: number;
  readonly overdue: number;
  readonly nonperforming: number;
  readonly equity: number;
  readonly reserve_ratio: number;
  readonly cash_to_deposits: number | null;
  readonly capital_ratio: number | null;
  readonly min_capital_ratio: number;
  readonly deposit_rate: number;
  readonly loan_rate: number;
  readonly suspended: boolean;
  readonly cash_by_currency?: Readonly<Record<Id, number>>;
  readonly depositors: readonly { readonly id: Id; readonly name: string; readonly amount: number }[];
  readonly borrowers: readonly { readonly id: Id; readonly name: string; readonly loan: Readonly<
    Omit<Extract<CanonicalWorldSnapshot["actors"][Id], { actor_type: "credit_pool" }>["loans_out"][Id],
    "collateral_fund_id" | "guarantor_id">
  > }[];
}

export interface EconomyAccount {
  readonly id: Id;
  readonly name: string;
  readonly kind: CanonicalWorldSnapshot["actors"][Id]["actor_type"];
  readonly market_zone_id: Id;
  readonly currency: Id | null;
  readonly cash: number;
  readonly cash_by_currency?: Readonly<Record<Id, number>>;
  readonly deposits: number;
  readonly loans: number;
  readonly statement: CanonicalWorldSnapshot["sna_actor_logs"][number] | null;
}

export interface CountryEconomyView {
  readonly audience: WorkbenchMap["audience"];
  readonly country_id: Id;
  readonly current: EconomyTimePoint;
  readonly series: readonly EconomyTimePoint[];
  readonly monetary?: WorkbenchCurrency;
  readonly goods: readonly EconomyGood[];
  readonly state_economy?: NonNullable<CanonicalWorldSnapshot["state_economy"]>[Id];
  readonly fiscal_reports: NonNullable<CanonicalWorldSnapshot["fiscal_reports"]>;
  readonly market_reports?: NonNullable<CanonicalWorldSnapshot["market_reports"]>;
  readonly banks: readonly EconomyBank[];
  readonly units: readonly EconomyUnit[];
  readonly accounts: readonly EconomyAccount[];
  readonly external: Pick<WorkbenchLedger, "fx_book" | "external_cash_flows" | "settlements" | "trade_constraints">;
  readonly units_meta?: {
    readonly currency: Id | null;
    readonly policy_rate_period: "monthly_decimal";
    readonly policy_rate_example: string;
    readonly satisfaction_scale?: string;
    readonly fx_direction?: string;
    readonly wage_basis: string;
    readonly good_units: Readonly<Record<Id, string>>;
  };
}

export interface MarketDetailView {
  readonly market: EconomyMarket;
  readonly node: TimelineSummary;
  readonly reference_currency: Id | null;
  readonly goods: readonly EconomyGood[];
  readonly commodities: readonly {
    readonly good_id: Id;
    readonly price: number;
    readonly reference_price: number | null;
    readonly change: number | null;
    readonly funded_shortfall: number | null;
    readonly price_cap: number | null;
    readonly ration: Readonly<Record<Id, number>>;
    readonly history: readonly { readonly node: TimelineSummary; readonly price: number | null; readonly reference_price: number | null }[];
  }[];
  readonly units: readonly EconomyUnit[];
  readonly population: readonly PopulationRow[];
  readonly banks: readonly EconomyBank[];
  readonly regulation?: NonNullable<CanonicalWorldSnapshot["state_economy"]>[Id]["regulation"];
  readonly decree?: CanonicalWorldSnapshot["market_zones"][Id]["decree"];
  readonly market_reports?: NonNullable<CanonicalWorldSnapshot["market_reports"]>;
  readonly links: readonly MapLink[];
}

export interface SeatArchive {
  readonly branch: Id;
  readonly seat_id: Id;
  readonly head_node_hash: string;
  readonly rounds: readonly {
    readonly briefing: BriefingPacket;
    readonly delivery?: { readonly status: "delivered" | "legacy_issued"; readonly sent_at: string;
      readonly read_at: string | null; readonly message_id?: Id };
    readonly receipt: SeatReceipt;
    readonly narratives: readonly NarrativeReport[];
  }[];
}

export interface AgentContextFileItem {
  readonly path: string;
  readonly bytes: number;
  readonly writable: boolean;
  readonly sha256: string;
  readonly updated_at: string;
}

export interface AgentContextAuditItem {
  readonly seq: number;
  readonly round_id: string | null;
  readonly op: string;
  readonly rel_path: string;
  readonly bytes: number;
  readonly actor: "host" | "agent";
  readonly created_at: string;
}

export interface AgentContextSearchAuditItem {
  readonly seq: number;
  readonly round_id: string;
  readonly sim_date: string | null;
  readonly provider: string;
  readonly op: "search" | "fetch";
  readonly query_or_url: string;
  readonly cached: boolean;
  readonly result_count: number;
  readonly spoiler_flags: readonly string[];
  readonly error_code: string | null;
  readonly created_at: string;
}

export interface AgentContextOocItem {
  readonly category: string;
  readonly severity: string;
  readonly title: string;
  readonly detail: string;
  readonly desired_action?: string | undefined;
  readonly evidence?: string | undefined;
}

export interface AgentContextOocRecord {
  readonly feedback_id: string;
  readonly round_id: string;
  readonly sim_date?: string | undefined;
  readonly stage: "activity" | "communication" | "decision" | "post_decision" | "post_turn";
  readonly model: string;
  readonly overall_assessment: string;
  readonly items: readonly AgentContextOocItem[];
  readonly created_at: string;
}

export interface AgentContextSeatSummary {
  readonly seat_id: string;
  readonly files: readonly AgentContextFileItem[];
  readonly recent_audit: readonly AgentContextAuditItem[];
  readonly search_audit: readonly AgentContextSearchAuditItem[];
  readonly ooc_feedback: readonly AgentContextOocRecord[];
}

export interface AgentContextFileContent {
  readonly seat_id: string;
  readonly path: string;
  readonly content: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly writable: boolean;
  readonly truncated: boolean;
}

export interface AgentContextProvider {
  listSeats(): readonly string[];
  seatSummary(seatId: string, feedbackAudience?: "host" | "spectator" |
    { readonly participant_id: string; readonly branch: Id }): AgentContextSeatSummary | null;
  readFile(seatId: string, path: string, feedbackAudience?: Parameters<AgentContextProvider["seatSummary"]>[1]): AgentContextFileContent | null;
}

export type ActivityKind =
  | "public_statement"
  | "policy_initiative"
  | "coalition_outreach"
  | "local_petition"
  | "diplomatic_note"
  | "office_work"
  | "internal_prep";

export type ActivityVisibility = "public" | "direct" | "gm_only";

export interface ActivityItem {
  readonly office_work?: import("zod").output<typeof import("./decision-intent.js").officeWorkSchema> | undefined;
  readonly item_id: Id;
  readonly kind: ActivityKind;
  readonly title: string;
  readonly detail: string;
  readonly target_seat_id?: Id | undefined;
  readonly visibility: ActivityVisibility;
}

export interface ActivitySubmission {
  readonly activity_round_id: Id;
  readonly branch: Id;
  readonly base_node_hash: string;
  readonly turn: number;
  readonly seat_id: Id;
  readonly submission_id: Id;
  readonly activity_status: "active" | "quiet";
  readonly items: readonly ActivityItem[];
  readonly summary?: string | undefined;
  readonly model_source?: DecisionModelSource | undefined;
}

export interface ActivityFeedEntry {
  readonly activity_round_id: Id;
  readonly turn: number;
  readonly sim_date: string;
  readonly seat_id: Id;
  readonly country: Id | null;
  readonly item: ActivityItem;
  readonly submitted_at: string;
}

export interface ActivityPublicOverview {
  readonly institutions?: readonly { readonly id: Id; readonly name: string; readonly kind: string }[];
  readonly public_services?: readonly { readonly corridor_id: Id; readonly departure_date: string }[];
  readonly country: Id | null;
  readonly markets: readonly {
    readonly id: Id;
    readonly name: string;
    readonly currency: Id;
    readonly prices: Readonly<Record<Id, number>>;
  }[];
  readonly macro?: {
    readonly month: number;
    readonly currency: Id | null;
    readonly unemployment_rate: number;
    readonly avg_l1_satisfaction: number;
    readonly avg_l2_satisfaction?: number | undefined;
    readonly avg_public_satisfaction?: number | undefined;
    readonly avg_unrest?: number | undefined;
    readonly avg_price_index: number;
    readonly tax_total: number;
    readonly spend_total: number;
    readonly fiscal_balance: number;
    readonly sovereign_debt_outstanding: number;
    readonly suspended_banks: number;
  } | undefined;
  readonly active_matters: readonly {
    readonly id: Id;
    readonly title: string;
    readonly kind: string;
    readonly phase: string;
    readonly deadline: string;
  }[];
  readonly recent_public_activities: readonly ActivityFeedEntry[];
  readonly direct_messages: readonly ActivityFeedEntry[];
}

export interface ActivityBriefing {
  readonly political_identity?: PoliticalIdentity;
  readonly office_work?: readonly import("./office-work.js").OfficeNotice[];
  readonly regional_tasks?: readonly import("./regions.js").RegionalNotice[];
  readonly pending_cases?: readonly DeliveredCaseNotice[];
  readonly activity_round_id: Id;
  readonly branch: Id;
  readonly base_node_hash: string;
  readonly turn: number;
  readonly sim_date: string;
  readonly settlement_date?: string;
  readonly deadline: string;
  readonly seat_id: Id;
  readonly seat_kind: "executive" | "political_actor" | "seat";
  readonly country: Id | null;
  readonly public_overview: ActivityPublicOverview;
}

export interface ActivityDigestPayload {
  readonly activity_round_id: Id;
  readonly turn: number;
  readonly sim_date: string;
  readonly public_statements: readonly ActivityFeedEntry[];
  readonly direct_messages: readonly ActivityFeedEntry[];
  readonly domestic_initiatives?: readonly ActivityFeedEntry[];
}

export interface ActivityRoundSummary {
  readonly activity_round_id: Id;
  readonly branch: Id;
  readonly base_node_hash: string;
  readonly turn: number;
  readonly sim_date: string;
  readonly deadline: string;
  readonly state: "open" | "closed";
  readonly seats: readonly Id[];
  readonly submitted_seats: readonly Id[];
  readonly stats?: {
    readonly active_seats: number;
    readonly quiet_seats: number;
    readonly public_statements: number;
    readonly direct_messages: number;
    readonly gm_initiatives: number;
  };
}

export interface ActivitySeatStatusResult {
  readonly round: ActivityRoundSummary | null;
  readonly briefing: ActivityBriefing | null;
  readonly submitted: boolean;
}

export interface ActivityRoundClosedResult {
  readonly round: ActivityRoundSummary;
  readonly submissions: readonly {
    readonly seat_id: Id;
    readonly content_hash: string;
    readonly submission: ActivitySubmission;
  }[];
  readonly public_statements: readonly ActivityFeedEntry[];
  readonly direct_messages: readonly ActivityFeedEntry[];
  readonly gm_initiatives: readonly ActivityFeedEntry[];
  readonly relayed_messages: number;
}

export type WaitTriggerReason =
  | "all_submitted"
  | "already_frozen"
  | "already_closed"
  | "deadline_reached"
  | "timeout"
  | "no_active_round"
  | "runtime_closed";

export interface RoundWaitResult {
  readonly reason: WaitTriggerReason;
  readonly waited_ms: number;
  readonly branch: Id;
  readonly round_id: Id | null;
  readonly turn: number | null;
  readonly submitted_count: number;
  readonly total_seats: number;
  readonly pending_seats: readonly Id[];
  readonly status: RoundStatus | null;
}

export interface ActivityRoundWaitResult {
  readonly reason: WaitTriggerReason;
  readonly waited_ms: number;
  readonly branch: Id;
  readonly activity_round_id: Id | null;
  readonly turn: number | null;
  readonly submitted_count: number;
  readonly total_seats: number;
  readonly pending_seats: readonly Id[];
  readonly round: ActivityRoundSummary | null;
}
