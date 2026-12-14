import { agreementEntry, checkAgreement, enactedAgreements, partyEntry, sameAuthority, treatyAuthority, treatyView } from "./diplomacy.js";
import { agreementTermsSchema } from "./trade-agreement-schema.js";
import { readHandover, retainHandover, sealNode, verifyNode, observe, type Handover, type IndependentNode } from "./independent-node.js";
import { activeSettlementVersions, archiveResult, clearTrials, loadTrial, matchesArchivedResult, stageTrial, nodePeriod, savePeriod } from "./node-archive.js";
import { statSync } from "node:fs";
import {
  activeAppointment, applyGovernmentChange, applyOpeningAmendment, canonicalizeJson, CommandGate, CommandRejection, ConservationError, compactWorld, copyWorld,
  mergeMapTopology, personnelHistory, politicalCaseStatus, staffingReport, simulateTurn, strategicCapacity,
  type CanonicalWorldSnapshot, type GovernmentChange, type OpeningAmendment, type CapacityReport, type CommandContext, type CommandReceipt, type Id, type LogisticsResult, type MapEditChange, type TurnOptions, type TurnPreview, type WorldCommand,
  type EffectiveTradeAgreement, type TradeAgreementTerms,
  DependencyError, dependencyOrder,
} from "@worldsim/core";
import type {
  AdjudicationInput, AtlasDecisionItem, AtlasSeat, AtlasTimeline, AtlasView, BriefingPacket, CampaignSettings, DecisionSubmission, FrozenSubmission, OperatorType, QueryView,
  FormalOffer, NarrativeReport, RoundAnchor, RoundStatus, ScenarioEvent, SeatArchive, SeatOperatorBinding, SeatReceipt, TimelineNode, TimelineSummary,
  DeliveryDraft, GovernmentDisclosure, PoliticalIdentity, RoundPreparation, SeatMessage, TurnBundle, TurnPreviewResult, TurnRules, WorkbenchLedger, WorkbenchMap, WorkbenchMeasurements,
  SeatAttemptFailure, SeatCapabilities, SeatLetter, SeatMailSignal, SeatQuestion, SeatQuestionInput, SeatQuestionResolution,
  CountryEconomyView, EconomyTimePoint, MarketDetailView, PopulationView, VisibilityScope,
  ActivityBriefing, ActivityDigestPayload, ActivityFeedEntry, ActivityItem, ActivityPublicOverview, ActivityRoundClosedResult, ActivityRoundSummary, ActivityRoundWaitResult, ActivitySeatStatusResult, ActivitySubmission, RoundWaitResult, WaitTriggerReason,
} from "./contracts.js";
import { registerRegions, regionalIds, regionalStatus, decideRegions, regionalNotice, validateRegionalDecision,
  validateRegionalBundle, type RegionalRequest } from "./regions.js";
import { receivedOutreach, receivedPosition, supportAccounts, supportBriefing, supportShortfalls } from "./support-briefing.js";
import { validateBundle } from "./adjudication.js";
import { priorAllocations, settlementBase, type SettlementInput } from "./allocation-history.js";
import { AdjudicationDocket, summarizeConfig, type ConfigureAdjudication, type RouteCase } from "./adjudication-docket.js";
import { AdjudicationReview, type PrepareChecklist, type ConfirmChecklist, type ReviewTurn } from "./adjudication-review.js";
import { classificationSchema, decisionEffectiveMonth, decisionSubstep, pendingLetter } from "./decision-intent.js";
import { decisionCommandSchema, structuredCommandAction, structuredFieldIssues, type StructuredDecisionCommand } from "./decision-preflight.js";
import { createMapProjection, projectTransportLinks } from "./map-projection.js";
import { freightPage, projectFreight, type FreightQuery } from "./freight-view.js";
import { projectTransport, transportPage, type TransportQuery } from "./transport-view.js";
import { estimateCorridor, projectSupplyMap, transportNetwork, type SupplyMapQuery, type TransportMapQuery } from "./transport-network.js";
import { capacityCatalog, capacitySnapshot } from "./ledger-projection.js";
import { currenciesAt, settlementsAt } from "./currency-view.js";
import { directiveHostView, directiveRound, organizationalBriefing, validateDirectiveItems } from "./directive-round.js";
import type { DirectiveQuery } from "./directive-schema.js";
import { formationView, type FormationQuery } from "./formation-projection.js";
import type { FormationChange, FormationExportQuery } from "./formation-schema.js";
import { evaluateFormations, exportFormations, previousFormationReceipt, publishFormations, reviewFormations } from "./formation-workspace.js";
import { populationRows } from "./population.js";
import { createBriefing, ErrorProjector, projectFacts, RuntimeError } from "./visibility.js";
import { CampaignStore, digest, newToken, tokenHash, type Row } from "./store.js";
import { receiptHead, receiptPage, type ReceiptQuery } from "./receipt-page.js";
import { beginHostRun, hostPhases, hostQuestions, hostWithdrawals, inboxState, type HostCursor, type HostEventResult, type HostRun } from "./host-events.js";
import { Communications, audience as bindingAudience, matchesBinding, participantFor, type Audience, type DraftVersion } from "./communications.js";
import { actorFromSeat, actorSeatId, governmentProjection, politicalSeats, representedGrants, type PoliticalSeat } from "./government-seats.js";
import { GovernmentWorkspace, type GovernmentDraftRef, type GovernmentPosition } from "./government-workspace.js";
import { officeNotices, checkOfficeItem, collectOfficeWork } from "./office-work.js";
import { agendaFor, PoliticalWorkspace, type PoliticalSubmission } from "./political-workspace.js";
import { transportActivity } from "./transport-activity.js";
import { projectReceiptSummary } from "./receipt-summary.js";
import { economyAccess, economyAccounts, economyBanks, economyGoods, economyPoint, economyUnits, fxReserve,
  marketLinks, marketPopulation, privateSettlementAccount } from "./economy-projection.js";
import type { MountedMapSubstrate } from "./map-substrate.js";
import { MapWorkspace, verifyMapChange, type MapApprovalContext, type MapDraftRef, type MapPosition } from "./map-workspace.js";

const views: readonly QueryView[] = ["accounts", "forces", "logistics", "mandates", "intel", "sna", "map", "capacity"];
const idPattern = /^[^\s\u0000-\u001f]{1,160}$/u;

function json<T>(row: Row, key: string): T { return JSON.parse(String(row[key])) as T; }
function clone<T>(value: T): T {
  try {
    return JSON.parse(canonicalizeJson(value)) as T;
  } catch {
    throw new RuntimeError("ERR_INVALID_INPUT");
  }
}
function seatAudience(seat: unknown): string { return "seat/" + String(seat); }

// The recipient's own delivery authorizes task notices. An inherited packet cannot transfer that task.
function inheritedMaterial({ message }: { message: SeatMessage }) {
  const { payload, message_id } = message;
  if (!payload.packet?.pending_cases && !payload.packet?.organization) return { message_id, payload };
  const { pending_cases: _cases, organization: _organization, ...packet } = payload.packet;
  return { message_id, payload: { ...payload, packet } };
}

type ArchivedDecisions = { bundle: TurnBundle; submissions: FrozenSubmission[] };

function publicRulingReason(ruling: ArchivedDecisions["bundle"]["rulings"][number], intent: DecisionSubmission["items"][number]) {
  if (ruling.outcome === "rejected_unauthorized") return "条款未取得所需授权。";
  if (ruling.outcome === "political_friction") return "条款因议事或协商条件未满足而未执行。";
  if (ruling.outcome !== "deferred") return undefined;
  if (pendingLetter(intent)) return "发信待办，尚无投递凭据。核对往来后用 seat_send_letter 寄发并引用本人已发编号。";
  if (ruling.authority_basis.startsWith("计划生效月份 ")) {
    const month = decisionEffectiveMonth(intent);
    if (month) return `计划生效月份 ${month} 不在本次结算内，请在适用轮次重新确认。`;
  }
  if (ruling.authority_basis.startsWith("GM 转译判定当前条款尚无直接对应的引擎命令")) {
    return "当前条款没有对应的引擎命令。立法事项可查看本席预算提案与议事权限。";
  }
  if (ruling.authority_basis.startsWith("一条指令同时生成拨款与采购科目")) {
    return "条款同时涉及拨款和采购。请分别提交并明确资金来源及前置关系。";
  }
  if (intent.conditional) return "本轮未确认条款所需条件，请核对条件和实发资料。";
  if (intent.depends_on?.length) return "本轮未完成条款所需前置行动。";
  return "本轮未生成可执行命令，可向主持询问本席条款。";
}

function decisionItems(decision: DecisionSubmission, archive: ArchivedDecisions, facts: readonly CommandReceipt[],
  scopedFacts?: SeatReceipt["facts"]): AtlasDecisionItem[] {
  return decision.items.map(intent => {
    const ruling = archive.bundle.rulings.find(item => item.source_type === "seat_item" && item.source_ref === intent.item_id &&
      (item.source_seat_id === undefined || item.source_seat_id === decision.seat_id));
    if (!ruling) return { intent, facts: [] };
    const { outcome, quantity_cap, quantity_unit, requested_qty, authority_basis, evidence, condition_resolution } = ruling;
    const reason = publicRulingReason(ruling, intent);
    const safeRuling = { outcome, ...(reason ? { reason } : {}), ...(quantity_cap === undefined || scopedFacts && !quantity_unit ? {} : { quantity_cap }),
      ...(quantity_unit && requested_qty !== undefined ? { requested_qty, quantity_unit } : {}),
      ...(scopedFacts ? {} : { authority_basis, evidence, ...(condition_resolution ? { condition_resolution } : {}) }) };
    const commandIds = new Set(ruling.command_ids);
    const results = scopedFacts?.filter(fact => commandIds.has(fact.cmd_id)) ??
      facts.filter(fact => commandIds.has(fact.cmd_id) && fact.source_ruling_id === ruling.ruling_id).map(fact => ({
        cmd_id: fact.cmd_id, status: fact.status, applied_qty: fact.applied_qty, effective_tick: fact.effective_tick,
        requested_qty: fact.requested_qty, approved_qty: fact.approved_qty,
        ...(typeof fact.details.good === "string" ? { good_id: fact.details.good } : {}),
      }));
    return { intent, ruling: safeRuling, facts: results };
  });
}

function nextEconomicMonth(world: Pick<CanonicalWorldSnapshot, "tick" | "economy_month">) {
  return (world.economy_month ?? world.tick * 3) + 1;
}

function intersectVisibility(issued: VisibilityScope, current: VisibilityScope): VisibilityScope {
  return { ...issued,
    owned_actor_ids: issued.owned_actor_ids.filter(id => current.owned_actor_ids.includes(id)),
    allowed_query_views: issued.allowed_query_views.filter(view => current.allowed_query_views.includes(view)),
    visible_province_ids: (issued.visible_province_ids ?? []).filter(id => current.visible_province_ids?.includes(id)),
    intel_channels: issued.intel_channels.filter(channel => current.intel_channels.some(value => digest(channel) === digest(value))),
    transport_dispatch: (issued.transport_dispatch ?? []).flatMap(grant => (current.transport_dispatch ?? []).flatMap(row => {
      if (row.resource !== grant.resource || row.resource_id !== grant.resource_id) return [];
      const from_month = Math.max(row.from_month, grant.from_month);
      const through_month = Math.min(row.through_month, grant.through_month);
      return from_month <= through_month ? [{ ...grant, from_month, through_month }] : [];
    })),
  };
}

function externalCashFlows(world: CanonicalWorldSnapshot, months: number, logistics?: LogisticsResult): NonNullable<WorkbenchLedger["external_cash_flows"]> {
  if (!world.monetary || months <= 0) return [];
  const totals = new Map<string, { country_id: Id; currency: Id; inflows: number; outflows: number }>();
  const post = (country_id: Id, currency: Id, field: "inflows" | "outflows", qty: number) => {
    const key = JSON.stringify([country_id, currency]);
    const total = totals.get(key) ?? { country_id, currency, inflows: 0, outflows: 0 };
    total[field] += qty;
    totals.set(key, total);
  };
  for (const ledger of world.sam_snapshots.slice(-months)) for (const [category, entries] of Object.entries(ledger)) {
    if (["market_trade", "procurement", "freight", "tariff", "fx"].includes(category.split("/")[0] ?? "")) continue;
    const currency = category.slice(category.lastIndexOf("/") + 1);
    if (!Object.hasOwn(world.monetary.currencies, currency)) continue;
    for (const [pair, qty] of Object.entries(entries)) {
      const [payer, payee] = JSON.parse(pair) as [Id, Id];
      const from = world.actors[payer];
      const to = world.actors[payee];
      if (!from || !to || from.country_id === to.country_id) continue;
      post(from.country_id, currency, "outflows", qty);
      post(to.country_id, currency, "inflows", qty);
    }
  }
  const byBatch = new Map(logistics?.dispatches.map(batch => [batch.batch_id, batch]));
  for (const record of logistics?.settlements ?? []) {
    const dispatch = byBatch.get(record.batch_id);
    const from = dispatch && world.actors[dispatch.payer_id];
    if (!from) continue;
    for (const payment of record.payments) {
      const to = world.actors[payment.recipient_id];
      if (!to || from.country_id === to.country_id) continue;
      post(from.country_id, payment.payer_currency, "outflows", payment.paid);
      post(to.country_id, payment.recipient_currency, "inflows", payment.received);
    }
  }
  return [...totals.values()];
}

function formalOffer(row: Row): FormalOffer {
  return { offer_id: String(row.offer_id), sender: String(row.sender), recipient: String(row.recipient),
    proposal: String(row.proposal), response: row.response as FormalOffer["response"] };
}

function requireId(id: unknown): asserts id is Id {
  if (typeof id !== "string" || !idPattern.test(id)) throw new RuntimeError("ERR_INVALID_INPUT");
}

function uniqueIds(ids: readonly unknown[]): void {
  for (const id of ids) requireId(id);
  if (new Set(ids).size !== ids.length) throw new RuntimeError("ERR_INVALID_INPUT");
}

function validateMeasurements(measurements?: WorkbenchMeasurements) {
  if (measurements === undefined) return;
  if (!measurements || typeof measurements !== "object" || Array.isArray(measurements)) throw new RuntimeError("ERR_INVALID_INPUT");
  const { good_units, account_currency, transport_load_unit } = measurements;
  if (good_units !== undefined && (!good_units || typeof good_units !== "object" || Array.isArray(good_units))) {
    throw new RuntimeError("ERR_INVALID_INPUT");
  }
  for (const unit of [account_currency, transport_load_unit, ...Object.values(good_units ?? {})]) {
    if (unit === undefined) continue;
    if (typeof unit !== "string" || !unit.trim() || unit.length > 60) throw new RuntimeError("ERR_INVALID_INPUT");
  }
}

function validateSettings(settings: CampaignSettings, world: CanonicalWorldSnapshot): void {
  if (settings.identity_policy !== undefined && settings.identity_policy !== "person") throw new RuntimeError("ERR_INVALID_INPUT");
  validateMeasurements(settings.measurements);
  if (settings.economy_rules_version !== undefined) {
    requireId(settings.economy_rules_version);
    if ((settings.economy_rules_version === "fixed-v1" && (settings.months_per_turn ?? 3) !== 3) ||
        (world.economy_month !== undefined && settings.economy_rules_version !== "dynamic-market-v2")) {
      throw new RuntimeError("ERR_INVALID_INPUT", "经济规则与月度经济设置冲突");
    }
  }
  if (settings.months_per_turn !== undefined && ![1, 2, 3].includes(settings.months_per_turn)) {
    throw new RuntimeError("ERR_INVALID_INPUT");
  }
  uniqueIds(settings.seats.map(seat => seat.seat_id));
  uniqueIds(settings.scopes.map(scope => scope.scope_id));
  uniqueIds(settings.scopes.map(scope => scope.seat_id));
  if (typeof settings.spectators_enabled !== "boolean" || settings.seats.length !== settings.scopes.length) {
    throw new RuntimeError("ERR_INVALID_INPUT");
  }
  for (const seat of settings.seats) {
    uniqueIds(seat.actor_ids);
    uniqueIds(seat.mandate_ids);
    if (![0, 1, 2].includes(seat.tier) || (seat.offline_behavior !== undefined &&
      !["hold", "caretaker", "defer"].includes(seat.offline_behavior))) throw new RuntimeError("ERR_INVALID_INPUT");
    for (const actor of seat.actor_ids) {
      if (!Object.hasOwn(world.actors, actor)) throw new RuntimeError("ERR_INVALID_INPUT");
    }
    for (const id of seat.mandate_ids) {
      if (!Object.hasOwn(world.mandates, id) || !seat.actor_ids.includes(world.mandates[id]!.agent_id)) {
        throw new RuntimeError("ERR_INVALID_INPUT");
      }
    }
    const scope = settings.scopes.find(item => item.seat_id === seat.seat_id);
    if (!scope) throw new RuntimeError("ERR_INVALID_INPUT");
    uniqueIds(scope.owned_actor_ids);
    uniqueIds(scope.intel_channels.map(channel => channel.channel_id));
    uniqueIds(scope.allowed_query_views);
    if (scope.allowed_query_views.some(view => !views.includes(view)) ||
      scope.owned_actor_ids.some(id => !Object.hasOwn(world.actors, id)) ||
      scope.visible_province_ids?.some(id => !Number.isSafeInteger(id) || id < 0)) throw new RuntimeError("ERR_INVALID_INPUT");
    for (const channel of scope.intel_channels) {
      if (!Number.isSafeInteger(channel.delay_turns) || channel.delay_turns < 0 ||
        !channel.source.trim() || !Number.isFinite(channel.confidence) || channel.confidence < 0 || channel.confidence > 1 ||
        !["exact", "bounded_band", "qualitative"].includes(channel.noise_model) ||
        (channel.noise_model === "bounded_band" && (channel.target_scope.kind === "passage" ||
          !Number.isFinite(channel.band_width) || channel.band_width! <= 0))) throw new RuntimeError("ERR_INVALID_INPUT");
      const target = channel.target_scope;
      if (target.kind === "inventory") {
        if (!Object.hasOwn(world.actors, target.actor_id) || !Object.hasOwn(world.commodities, target.good_id)) {
          throw new RuntimeError("ERR_INVALID_INPUT");
        }
      } else if (!Object.hasOwn(world.transport_links, target.link_id) ||
        (target.kind !== "passage" && (target.kind !== "traffic" || !Object.hasOwn(world.commodities, target.good_id)))) {
        throw new RuntimeError("ERR_INVALID_INPUT");
      }
    }
  }
}

function anchor(row: Row): RoundAnchor {
  return { branch: String(row.branch), base_node_hash: String(row.base_hash), turn: Number(row.turn),
    ...(row.round_id === undefined ? {} : { round_id: String(row.round_id) }) };
}

function validateDecision(decision: DecisionSubmission): void {
  if (!decision || typeof decision !== "object") throw new RuntimeError("ERR_INVALID_INPUT");
  requireId(decision.seat_id);
  requireId(decision.submission_id);
  requireId(decision.branch);
  if (!Array.isArray(decision.items) || decision.items.length > 200 || !Number.isSafeInteger(decision.turn) ||
    typeof decision.base_node_hash !== "string" ||
    (decision.submission_status !== "submitted" && decision.submission_status !== "abstained") ||
    (decision.submission_status === "abstained") !== (decision.items.length === 0) ||
    (decision.rationale !== undefined && (typeof decision.rationale !== "string" || decision.rationale.length > 8000)) ||
    Object.keys(decision).some(key => !["seat_id", "submission_id", "branch", "turn", "base_node_hash",
      "submission_status", "items", "rationale", "model_source", "round_id", "political_identity"].includes(key))) throw new RuntimeError("ERR_INVALID_INPUT");
  const model = decision.model_source;
  if (model !== undefined) {
    if (!model || typeof model !== "object" ||
      Object.keys(model).some(key => !["requested_model", "reported_model", "request_id", "message_ids", "memory_version", "prompt_version", "skill_uses"].includes(key))) {
      throw new RuntimeError("ERR_INVALID_INPUT");
    }
    requireId(model.requested_model);
    if (model.reported_model !== undefined) requireId(model.reported_model);
    if (model.request_id !== undefined) requireId(model.request_id);
    if (model.message_ids !== undefined) uniqueIds(model.message_ids);
    if (model.memory_version !== undefined) requireId(model.memory_version);
    if (model.prompt_version !== undefined) requireId(model.prompt_version);
  }
  uniqueIds(decision.items.map(item => item?.item_id));
  for (const item of decision.items) {
    if (typeof item.raw_order !== "string" || !item.raw_order.trim() || item.raw_order.length > 8000 ||
      (item.mode_hint !== undefined && !["strict", "best_effort"].includes(item.mode_hint)) ||
      Object.keys(item).some(key => !["item_id", "raw_order", "mode_hint", "conditional", "structured",
        "effective_month", "depends_on", "execution", "carried_from", "intent", "directive", "sent_letter_id"].includes(key)) ||
      (item.sent_letter_id !== undefined && (typeof item.sent_letter_id !== "string" || !/^sha256:[0-9a-f]{64}$/u.test(item.sent_letter_id) ||
        item.directive || item.conditional || item.structured || item.effective_month || item.depends_on || item.execution ||
        (item.intent && (item.intent.kind !== "stance" || (item.intent.target_id && item.intent.target_id !== item.sent_letter_id))))) ||
      (item.directive !== undefined && !item.directive) ||
      (item.intent !== undefined && !classificationSchema.safeParse(item.intent).success) ||
      (item.execution !== undefined && item.execution !== "independent" && item.execution !== "atomic") ||
      (item.structured !== undefined && !decisionCommandSchema.safeParse(item.structured).success) ||
      (item.effective_month !== undefined && !/^\d{4}-(0[1-9]|1[0-2])$/u.test(item.effective_month)) ||
      (item.depends_on !== undefined && (!Array.isArray(item.depends_on) || !item.depends_on.length ||
        item.depends_on.length > 20 || new Set(item.depends_on).size !== item.depends_on.length ||
        item.depends_on.some((id: Id) => !idPattern.test(id))))) {
      throw new RuntimeError("ERR_INVALID_INPUT");
    }
    if (item.conditional === undefined) continue;
    const condition = item.conditional;
    if (!condition || typeof condition !== "object" ||
      !["known_intel", "formal_response", "objective_event"].includes(condition.trigger_basis) ||
      !["on_freeze", "pre_stage1", "post_stage4"].includes(condition.eval_point) ||
      ["triggered", "accepted", "rejected"].includes(condition.default_if_unresolved) ||
      Object.keys(condition).some(key => !["trigger_basis", "condition_target", "eval_point", "default_if_unresolved"].includes(key))) {
      throw new RuntimeError("ERR_INVALID_INPUT");
    }
    requireId(condition.condition_target);
    requireId(condition.default_if_unresolved);
  }
  try {
    dependencyOrder(decision.items, item => item.item_id, item => item.depends_on);
  } catch (error) {
    if (error instanceof DependencyError) throw new RuntimeError("ERR_INVALID_INPUT", error.message);
    throw error;
  }
}

export class CampaignRuntime {
  readonly #store: CampaignStore;
  readonly #clock: () => Date;
  readonly #communication: Communications;
  readonly #government: GovernmentWorkspace;
  readonly #politics: PoliticalWorkspace;
  readonly #docket: AdjudicationDocket;
  readonly #review: AdjudicationReview;
  readonly #economyPoints = new Map<string, Map<string, EconomyTimePoint>>();
  readonly #mapWorkspace: MapWorkspace;
  readonly #roundWaiters = new Set<() => void>();
  #hostRun?: HostRun;
  readonly #saveIdentity: string;
  #closed = false;

  constructor(path: string, clock = () => new Date(), private readonly legacyMeasurements?: WorkbenchMeasurements,
    private readonly mapSubstrate?: MountedMapSubstrate, options: { separateSessions?: boolean } = {}) {
    validateMeasurements(legacyMeasurements);
    this.#store = new CampaignStore(path, options.separateSessions);
    if (path === ":memory:") this.#saveIdentity = newToken();
    else {
      const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
      this.#saveIdentity = stat ? `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` : digest(path);
    }
    this.#clock = clock;
    this.#communication = new Communications(this.#store, () => this.#now());
    this.#government = new GovernmentWorkspace(this.#store);
    this.#politics = new PoliticalWorkspace(this.#store);
    this.#docket = new AdjudicationDocket(this.#store, this.#communication, this.#politics, () => this.#now());
    this.#review = new AdjudicationReview(this.#store, this.#docket, () => this.#now());
    this.#mapWorkspace = new MapWorkspace(this.#store, mapSubstrate);
  }

  close(): void {
    this.#closed = true;
    this.#notifyWaiters();
    this.#store.close();
  }

  #notifyWaiters(): void {
    for (const notify of [...this.#roundWaiters]) {
      try {
        notify();
      } catch {
        // Waiter listeners must never break state transitions.
      }
    }
  }

  #mutate<T>(callback: () => T): T {
    const result = this.#store.transaction(callback);
    this.#notifyWaiters();
    return result;
  }

  #now(): string { return this.#clock().toISOString(); }

  #measurements() { return this.#store.settings().measurements ?? this.legacyMeasurements; }

  initialize(config: CampaignSettings, opening: CanonicalWorldSnapshot, simDate: string): string {
    config = registerRegions(config, opening);
    validateSettings(config, opening);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(simDate) || Number.isNaN(Date.parse(simDate)) ||
      new Date(simDate).toISOString().slice(0, 10) !== simDate) throw new RuntimeError("ERR_INVALID_INPUT");
    return this.#store.initialize(config, opening, simDate, this.#now());
  }

  #works(journal: TurnPreview["journal"] | undefined, month: number | undefined) {
    if (!journal || month === undefined || !journal.some(entry => "month" in entry && entry.month === month)) return;
    return journal.filter(entry => entry.type === "money" && "month" in entry && entry.month === month &&
      entry.reference?.startsWith("WORKS/") && entry.category === "public_payroll");
  }

  #handover(node: TimelineNode, branch: Id): Handover {
    const stored = readHandover(this.#store, node);
    if (stored) return stored;
    // 旧库升级仅在第一次迁移时回溯，绝不带出源节点正文或通信。
    const settings = this.#store.settings();
    const depth = Math.max(0, ...settings.scopes.flatMap(s => s.intel_channels.map(c => c.delay_turns)));
    let observations: Handover["observations"] = [];
    if (depth) {
      const seen = new Set([node.snapshot.tick]);
      for (const prior of this.#store.ancestors(node.node_hash)) {
        if (node.snapshot.tick - prior.snapshot.tick > depth) break;
        if (seen.has(prior.snapshot.tick)) continue;
        seen.add(prior.snapshot.tick);
        observations = observe(settings, prior, observations, node.snapshot.tick);
      }
    }
    const works = node.snapshot.period_state ? undefined : this.#works(this.#journalAt(node), node.snapshot.economy_month);
    return { observations, ...(works && { works }), region: settings.regions ? this.#store.priorRegion(node.node_hash) : null,
      agreements: [...node.snapshot.trade_agreements ?? []], requires_review: !!this.#docket.config(branch) };
  }

  /** 主持查档时才读当期执行记录。兼容旧档累计流水，按经济回合筛选。 */
  readSettlementOperations(host: string, branch: Id, hash: string): CanonicalWorldSnapshot["op_log"] {
    this.#host(host);
    const node = this.#readAncestor(branch, hash);
    if (!this.#store.row("SELECT 1 FROM timeline_nodes WHERE node_hash=? AND preview_json IS NOT NULL", hash)) return [];
    return this.#operations(node).filter(row => row.tick === node.snapshot.tick);
  }

  #operations(node: TimelineNode) {
    if (!node.snapshot.period_state) return node.snapshot.op_log;
    const row = this.#store.row("SELECT json_extract(preview_json,'$.operations') AS ops FROM timeline_nodes WHERE node_hash=?", node.node_hash);
    return row?.ops ? json<CanonicalWorldSnapshot["op_log"]>(row, "ops") : [];
  }

  #reportWorld(node: TimelineNode): CanonicalWorldSnapshot {
    const world = node.snapshot;
    if (!world.period_state) return world;
    const row = this.#store.row("SELECT json_extract(preview_json,'$.period_reports') AS reports FROM timeline_nodes WHERE node_hash=?", node.node_hash);
    if (!row?.reports) return world;
    const prior = json<NonNullable<TurnPreview["period_reports"]>>(row, "reports");
    return { ...world, sam_snapshots: [...prior.sam_snapshots, ...world.sam_snapshots],
      fiscal_reports: [...prior.fiscal_reports ?? [], ...world.fiscal_reports ?? []],
      market_reports: [...prior.market_reports ?? [], ...world.market_reports ?? []] };
  }

  #publicDuties(node: TimelineNode, branch: Id) {
    if (!this.#docket.config(branch)?.confirmed) return readHandover(this.#store, node)?.cases ?? [];
    return this.#docket.evidence({ ...node, branch }).cases.flatMap(record => {
      if (record.stale || !["open","refer","defer","pending"].includes(record.action) ||
          record.procedure?.status === "applied" || record.procedure?.status === "rejected" ||
          record.procedure?.status === "expired" ||
          (record.results?.length && record.sources.every(source => record.results?.some(result =>
            result.source_id === source.source_id && result.ruling.outcome !== "deferred")))) return [];
      const { draft_id, participant_id, stale, results, delivery, procedure, ...formal } = record;
      return [formal];
    });
  }

  #transportDuties(branch: string) {
    return this.#store.rows("SELECT seat,scope_json FROM transport_read_overrides WHERE branch=? ORDER BY seat", branch)
      .map(row => ({ seat: String(row.seat), scope: String(row.scope_json) }));
  }

  #carry(base: TimelineNode, branch: Id, key: string, result?: TurnPreview, delta?: import("@worldsim/core").TopologyDelta) {
    this.#store.carryMap(base.node_hash, key, delta);
    const settled = result?.snapshot;
    const previous = this.#handover(base, branch);
    const settings = this.#store.settings();
    const agreements = settled ? [...settled.trade_agreements ?? []] : this.#effectiveTradeAgreements(base, branch);
    const region = settled && settings.regions ? this.#store.currentRegion(branch, base.node_hash) ?? previous.region : previous.region;
    const observations = settled ? observe(settings, base, previous.observations, settled.tick) : previous.observations;
    const works = result ? this.#works(result.journal, settled?.economy_month) : previous.works;
    const cases = this.#docket.config(branch)?.confirmed
      ? this.#publicDuties(this.#store.lookupNode(key)!, branch) : previous.cases ?? [];
    const transport = this.#transportDuties(branch);
    retainHandover(this.#store, key, { region, observations, agreements,
      ...(works && { works }), ...(cases.length && { cases }), ...(transport.length && { transport }),
      requires_review: previous.requires_review || !!this.#docket.config(branch) });
  }

  /** 主持专用。历史节点只带发布时已经生效的事项，当前头另带截至导出时的正式签署。 */
  exportNode(host: string, branch: Id, hash?: string): IndependentNode {
    return this.#store.transaction(() => {
      this.#host(host);
      const head = this.#mustHead(branch);
      const node = hash && hash !== head.node_hash ? this.#readAncestor(branch, hash) : head;
      if (digest(node.snapshot) !== node.state_hash) throw new RuntimeError("ERR_INVALID_INPUT", "节点状态摘要不一致");
      const config = this.#store.settings();
      const regional = regionalIds(config);
      const topology = this.#store.mapTopology(node.node_hash, config.topology);
      const settings = { ...config, seats: config.seats.filter(s => !regional.has(s.seat_id)),
        scopes: config.scopes.filter(s => !regional.has(s.seat_id)), ...(topology && { topology }) };
      const handover = this.#handover(node, branch);
      if (node.node_hash === head.node_hash) {
        handover.agreements = this.#effectiveTradeAgreements(node, branch);
        handover.requires_review ||= !!this.#docket.config(branch);
        if (this.#docket.config(branch)) handover.cases = this.#publicDuties(node, branch);
        handover.transport = this.#transportDuties(branch);
      }
      const { start, calendarDay } = this.#economicWindow(node);
      const snapshot = compactWorld(settlementBase(node.snapshot, { prior_allocations: priorAllocations(this.#store, node) }));
      if (handover.agreements.length) snapshot.trade_agreements = handover.agreements;
      else delete snapshot.trade_agreements;
      return sealNode({ format: "world-node/1", source: node.node_hash, date: node.sim_date,
        start, calendarDay, settings, snapshot, handover });
    });
  }

  /** 与 initialize 一样只允许在空库调用。所有身份必须重新绑定。 */
  importNode(input: IndependentNode): string {
    const node = verifyNode(input);
    const config = registerRegions(node.settings, node.snapshot);
    validateSettings(config, node.snapshot);
    return this.#store.initialize(config, node.snapshot, node.date, this.#now(), key => {
      this.#store.run("UPDATE node_periods SET period_start=?, calendar_day=? WHERE node_hash=?", node.start, node.calendarDay, key);
      this.#store.run("INSERT INTO imported_node VALUES(?,?,?)", key, node.source, input.checksum);
      retainHandover(this.#store, key, node.handover);
      for (const row of node.handover.transport ?? []) {
        this.#store.run("INSERT INTO transport_read_overrides VALUES('main',?,?)", row.seat, row.scope);
      }
    }, input.checksum);
  }

  #authenticateRoot(token: string, roles: readonly string[]): string {
    const row = this.#store.row("SELECT role FROM credentials WHERE token_hash=?", tokenHash(token));
    if (!row || !roles.includes(String(row.role))) throw new RuntimeError("ERR_AUTHENTICATION");
    return String(row.role);
  }

  #host(token: string): void { this.#authenticateRoot(token, ["host"]); }

  #binding(token: string, requireCurrentSimulationAssignment = true): Row {
    const row = this.#store.row(`SELECT b.*,g.person AS political_person,g.appointment AS political_appointment,
      g.office AS political_office,g.participant FROM seat_operator_bindings b
      LEFT JOIN government_binding_subjects g ON g.token_hash=b.token_hash WHERE b.token_hash=?`, tokenHash(token));
    if (!row || (requireCurrentSimulationAssignment && !this.#liveBinding(row))) throw new RuntimeError("ERR_AUTHENTICATION");
    return row;
  }

  #liveBinding(row: Row, head = this.#store.head(String(row.branch)),
    settings = this.#store.settings(head && { ...head, branch: String(row.branch) })): boolean {
    if (!settings.seats.some(seat => seat.seat_id === row.seat)) return false;
    const strict = settings.identity_policy === "person";
    const current = politicalSeats(head, strict).find(item => item.seat.seat_id === row.seat);
    return matchesBinding(row, current, strict);
  }


  #round(branch: Id): Row {
    const round = this.#store.currentRound(branch);
    if (!round) throw new RuntimeError("ERR_STALE_ROUND");
    return round;
  }

  #receiving(branch: Id): Row {
    const round = this.#round(branch);
    if (round.frozen_at !== null || this.#now() >= String(round.deadline)) throw new RuntimeError("ERR_FROZEN");
    return round;
  }

  #withSeat<T>(token: string, read: (binding: Row) => T): T {
    try {
      return this.#store.transaction(() => read(this.#binding(token)));
    } catch (error) {
      throw ErrorProjector.project(error);
    }
  }

  #mustHead(branch: Id): TimelineNode {
    const head = this.#store.head(branch);
    if (!head) throw new RuntimeError("ERR_SCOPE");
    return head;
  }

  grantSpectator(host: string): string {
    return this.#store.transaction(() => {
      this.#host(host);
      if (!this.#store.settings().spectators_enabled) throw new RuntimeError("ERR_SCOPE");
      const token = newToken();
      this.#store.run("INSERT INTO credentials VALUES(?, 'spectator')", tokenHash(token));
      return token;
    });
  }

  /** 续跑沿用本库根节点。独立导入时根节点可以是另一个剧本的任意期末。 */
  campaignOpening(host: string): { world: CanonicalWorldSnapshot; date: string; settings: CampaignSettings; state_hash: string } {
    return this.#store.transaction(() => {
      this.#host(host);
      const root = this.#store.row("SELECT node_hash FROM timeline_nodes WHERE parent_hash IS NULL LIMIT 1");
      if (!root) throw new RuntimeError("ERR_WORKFLOW");
      const node = this.#store.lookupNode(String(root.node_hash))!;
      return {world:node.snapshot,date:node.sim_date,settings:this.#store.settings(),state_hash:node.state_hash};
    });
  }

  worldView(token: string, branch: Id): TimelineNode {
    return this.#store.transaction(() => {
      const role = this.#authenticateRoot(token, ["host", "spectator"]);
      const node = this.#mustHead(branch);
      if (role === "spectator" && (!this.#store.settings().spectators_enabled || node.snapshot.support || node.snapshot.monetary || node.snapshot.waterborne ||
        node.snapshot.trade_agreements?.length || Object.values(node.snapshot.government?.countries ?? {}).some(g => g.directives) ||
        Object.values(node.snapshot.military_forces).some(force => force.formation))) throw new RuntimeError("ERR_SCOPE");
      return node;
    });
  }

  credentialRole(token: string): "host" | "spectator" | "seat" {
    const root = this.#store.row("SELECT role FROM credentials WHERE token_hash=?", tokenHash(token));
    if (root?.role === "host" || root?.role === "spectator") return root.role;
    if (!this.#store.row("SELECT token_hash FROM participant_inbox_credentials WHERE token_hash=?", tokenHash(token))) this.#binding(token);
    return "seat";
  }

  roundStatus(token: string, branch: Id): RoundStatus {
    return this.#store.transaction(() => {
      const role = this.credentialRole(token);
      const binding = role === "seat" ? this.#binding(token) : undefined;
      if (binding && binding.branch !== branch) throw new RuntimeError("ERR_SCOPE");
      const packet = binding ? this.#latestBriefing(binding, branch) : undefined;
      const head = binding ? (packet ? this.#store.lookupNode(packet.base_node_hash) : undefined) : this.#mustHead(branch);
      const cursor = binding ? this.#communication.inbox(bindingAudience(binding)).at(-1)?.sequence ?? 0 : undefined;
      const audience = binding && bindingAudience(binding);
      const questions = role !== "spectator" ? this.#store.row(`SELECT COUNT(DISTINCT q.question_id) AS count, MAX(a.sequence) AS latest
        FROM gm_questions q LEFT JOIN gm_question_answers a ON a.question_id=q.question_id
        WHERE q.branch=? AND (?='host' OR (q.seat=? AND q.participant=?))`, branch, role, audience?.seat ?? "", audience?.participant ?? "") : undefined;
      let transport: ReturnType<CampaignRuntime["transportStatus"]> | undefined;
      if (binding) transport = this.transportStatus(token, branch);
      const base = { branch, audience: role, node_hash: head?.node_hash ?? "", sim_date: head?.sim_date ?? "",
        ...(role !== "spectator" ? { communication_window: this.#mailWindow(branch) ?? null } : {}),
        ...(questions ? { question_revision: String(questions.count) + "/" + String(questions.latest ?? 0) } : {}),
        tick: head?.snapshot.tick ?? 0, ...(cursor === undefined ? {} : {
          inbox_sequence: cursor, map_available: Boolean(packet?.map), freight_available: Boolean(packet?.freight && transport?.transport_available),
        }), ...transport };
      const round = binding ? (packet?.round_id ? this.#store.row("SELECT * FROM rounds WHERE round_id=?", packet.round_id) : undefined)
        : this.#store.currentRound(branch);
      if (!round || (binding && !this.#notice(binding, String(round.round_id)))) return { ...base, round: null };
      const roundId = String(round.round_id);
      const sent = new Map(this.#store.rows("SELECT seat,decision_json FROM submissions WHERE round_id=?", roundId)
        .map(row => [String(row.seat), json<DecisionSubmission>(row, "decision_json").submission_status]));
      const planned = this.#store.row("SELECT seats_json FROM round_preparations WHERE round_id=?", roundId);
      const selected = planned ? json<Id[]>(planned, "seats_json") : [];
      const states = this.#store.settings(branch).seats.filter(seat => selected.includes(seat.seat_id) && (!binding || seat.seat_id === binding.seat))
        .map(seat => ({ seat_id: seat.seat_id, status: sent.get(seat.seat_id) ?? "pending" as const }));
      return { ...base, round: { ...anchor(round), deadline: String(round.deadline), frozen: round.frozen_at !== null, states } };
    });
  }

  bindSeat(
    host: string, branch: Id, seat: Id, operator: Id, operatorType: OperatorType,
  ): SeatOperatorBinding {
    requireId(operator);
    if (!["human", "ai_agent", "caretaker"].includes(operatorType)) throw new RuntimeError("ERR_INVALID_INPUT");
    return this.#mutate(() => {
      this.#host(host);
      const base = this.#mustHead(branch);
      const settings = this.#store.settings(branch);
      if (!regionalIds(settings).has(seat) && !settings.seats.some(config => config.seat_id === seat && config.tier === 2)) {
        throw new RuntimeError("ERR_SCOPE");
      }
      const strict = settings.identity_policy === "person";
      const political = politicalSeats(base, strict).find(item => item.seat.seat_id === seat);
      const actor = actorFromSeat(base, seat);
      if (strict ? !political : (political && political.mode !== operatorType) || (actor && actor.mode !== operatorType)) {
        throw new RuntimeError("ERR_SCOPE");
      }
      const old = this.#communication.binding(branch, seat);
      const result = this.#rotateSeat(branch, seat, operator, operatorType, this.#now(), political);
      const target = bindingAudience(this.#communication.binding(branch, seat)!);
      const same = old && bindingAudience(old).participant === target.participant;
      const prior = same && this.#store.row(`SELECT kind FROM delivery_drafts WHERE branch=? AND seat=? AND participant=?
        AND kind IN ('invitation','handover') ORDER BY rowid DESC LIMIT 1`, branch, seat, target.participant);
      const renew = prior && !this.#communication.known(target).some(({ message, scope }) =>
        (message.kind === "invitation" || message.kind === "handover") && scope === this.#communication.scope(seat, branch));
      this.#communication.invalidate("branch=? AND seat=? AND kind!='correction'", branch, seat);
      if (renew) {
        this.#communication.add({ ...target, kind: prior.kind === "handover" ? "handover" : "invitation", base: base.node_hash,
          payload: political ? { government: this.#governmentDisclosure(base, political) } : {} });
      } else if ((!old && (branch !== "main" || political || actor)) || (old && !same)) {
        const kind = old ? "handover" : "invitation";
        const transportInherited = old ? this.#communication.transportPublications(bindingAudience(old)).map(item => item.message) : [];
        const inherited = old ? this.#communication.known(bindingAudience(old)).filter(({ message, scope }) =>
          scope === this.#communication.scope(seat, branch) && (message.kind === "briefing" || message.kind === "receipt") &&
          this.#store.hasAncestor(base.node_hash, message.base_node_hash) &&
          !this.#store.row("SELECT 1 AS present FROM withdrawals WHERE branch=? AND node_hash=?", branch, message.base_node_hash))
          .map(inheritedMaterial) :
          this.#invitationHistory(branch, seat, operator, operatorType, base);
        const previous = old ? this.#store.rows(`SELECT s.decision_json FROM submissions s
          JOIN submission_participants p ON p.round_id=s.round_id AND p.seat=s.seat
          JOIN rounds r ON r.round_id=s.round_id
          WHERE r.branch=? AND p.participant=? AND r.base_hash=? ORDER BY r.turn DESC LIMIT 1`,
        branch, bindingAudience(old).participant, base.node_hash).map(item => json<DecisionSubmission>(item, "decision_json")) : [];
        this.#communication.add({ ...target, kind, base: base.node_hash,
          payload: { ...(political ? { government: this.#governmentDisclosure(base, political) } : {}),
            ...(inherited.length ? { inherited } : {}), ...(previous.length ? { previous_decisions: previous } : {}),
            ...(transportInherited.length ? { transport_inherited: transportInherited.map(message => message.message_id) } : {}) } });
        for (const message of transportInherited) if (this.#store.row("SELECT 1 AS present FROM withdrawals WHERE branch=? AND node_hash=?",
          branch, message.base_node_hash)) this.#communication.correct(message, target);
      }
      const plan = this.#plan(branch);
      if (plan?.state === "preparing" || plan?.state === "locked") this.#createRoundDrafts(this.#preparation(plan));
      return result;
    });
  }

  #invitationHistory(branch: Id, seat: Id, operator: Id, type: OperatorType, base: TimelineNode) {
    const sourceBranches = this.#store.rows("SELECT DISTINCT branch FROM delivery_drafts WHERE seat=? AND branch!=?", seat, branch);
    return sourceBranches.flatMap(({ branch: source }) => {
      const from = String(source);
      const participant = digest([from, seat, type, operator]);
      const known = this.#communication.known({ branch: from, seat, participant });
      const invalid = new Set(known.map(item => item.message.payload.correction_of));
      return known.filter(({ message, scope }) => scope === this.#communication.scope(seat, branch) &&
        (message.kind === "briefing" || message.kind === "receipt") && message.payload.packet!.turn <= base.snapshot.tick &&
        !invalid.has(message.message_id) && this.#store.hasAncestor(base.node_hash, message.base_node_hash) &&
        !this.#store.row("SELECT 1 AS present FROM withdrawals WHERE branch=? AND node_hash=?", from, message.base_node_hash))
        .map(inheritedMaterial);
    });
  }

  #rotateSeat(branch: Id, seat: Id, operator: Id, operatorType: OperatorType, when: string, political?: PoliticalSeat): SeatOperatorBinding {
    const token = newToken();
    const previous = this.#store.row("SELECT MAX(session_epoch) AS epoch FROM seat_operator_bindings WHERE seat=?", seat);
    const epoch = Number(previous?.epoch ?? 0) + 1;
    this.#store.run(`INSERT INTO seat_operator_bindings VALUES(?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(branch,seat) DO UPDATE SET operator_type=excluded.operator_type, operator_id=excluded.operator_id,
      token_hash=excluded.token_hash, session_epoch=excluded.session_epoch, bound_at=excluded.bound_at`,
      branch, seat, operatorType, operator, tokenHash(token), epoch, when);
    const inboxToken = newToken();
    if (political) {
      const participant = participantFor(branch, seat, political, operatorType, operator);
      this.#store.run("INSERT INTO government_binding_subjects VALUES(?,?,?,?,?)", tokenHash(token),
        political.person, political.appointment, political.office, participant);
      this.#store.run("INSERT INTO participant_inbox_credentials VALUES(?,?,?,?)", tokenHash(token), branch, seat, participant);
    }
    const participant = bindingAudience(this.#communication.binding(branch, seat)!).participant;
    this.#store.run("INSERT INTO participant_inbox_credentials VALUES(?,?,?,?)", tokenHash(inboxToken), branch, seat, participant);
    return {
      branch, seat_id: seat, inbox_token: inboxToken, participant_id: participant, operator_type: operatorType, operator_id: operator,
      active_session_token: token, session_epoch: epoch, bound_at: when,
    };
  }

  #plan(branch: Id): Row | undefined {
    return this.#store.row(`SELECT * FROM round_preparations WHERE branch=?
      AND state IN ('preparing','locked','accepting','frozen')`, branch);
  }

  #preparation(row: Row): RoundPreparation {
    const base = this.#store.lookupNode(String(row.base_hash))!;
    const money = currenciesAt(base.snapshot);
    return { ...(money ? { monetary: money } : {}), ...anchor({ ...row, turn: base.snapshot.tick + 1 }), round_id: String(row.round_id),
      state: row.state as RoundPreparation["state"], seats: json(row, "seats_json"), sim_date: base.sim_date };
  }

  preparation(host: string, branch: Id): RoundPreparation | null {
    this.#host(host);
    const row = this.#plan(branch);
    return row ? this.#preparation(row) : null;
  }

  #briefingAncestors(base: TimelineNode, scope: VisibilityScope) {
    const depth = scope.intel_channels.reduce((max, channel) => Math.max(max, channel.delay_turns), 0);
    if (depth === 0) return [base];
    const handover = readHandover(this.#store, base);
    if (handover) return [{ ...base, delayed: handover.observations }];
    const history = new Map<number, TimelineNode>();
    for (const node of this.#store.ancestors(base.node_hash)) {
      if (!history.has(node.snapshot.tick)) history.set(node.snapshot.tick, node);
      if (base.snapshot.tick - node.snapshot.tick >= depth) break;
    }
    return [...history.values()];
  }

  #pendingCases(branch: Id, seat: Id, nodeHash: string) {
    if (!this.#docket.config(branch)) return {};
    const binding = this.#communication.binding(branch, seat);
    if (!binding) return {};
    const pending_cases = this.#currentMessages(bindingAudience(binding)).flatMap(message =>
      message.payload.case_notice && this.#store.hasAncestor(nodeHash, message.base_node_hash) ?
        [{ ...message.payload.case_notice, message_id: message.message_id }] : []);
    return pending_cases.length ? { pending_cases } : {};
  }

  #economicWindow(base: TimelineNode, settings = this.#store.settings()) {
    const months = settings.months_per_turn ?? 3;
    const version = settings.economy_rules_version ??
      (base.snapshot.economy_month !== undefined || months < 3 ||
        Object.values(base.snapshot.state_economy ?? {}).some(regime => regime.pending_fiscal?.length)
        ? "dynamic-market-v2" : undefined);
    const { start, end, calendarDay } = nodePeriod(this.#store, base.node_hash, base.snapshot.tick, months);
    const first = decisionSubstep(base.sim_date.slice(0, 7),
      { sim_date: base.sim_date, economy_start_date: start, settlement_date: end }, "dynamic-market-v2");
    return { months, version, start, end, first, calendarDay };
  }

  #checkCommandTime(command: WorldCommand, window: { first: number | undefined; months: number }, dynamic: boolean) {
    const step = command.economic_substep ?? 1;
    if ((!dynamic && command.economic_substep !== undefined) ||
      (dynamic && (!window.first || !Number.isInteger(step) || step < window.first || step > window.months))) {
      throw new CommandRejection(command.cmd_id, "invalid_input", "命令不得追溯至决策月前或越过结算日");
    }
  }

  #packet(base: TimelineNode, details: RoundAnchor, seatId: Id): BriefingPacket {
    const settings = this.#store.settings({ ...base, branch: details.branch });
    const seat = settings.seats.find(item => item.seat_id === seatId)!;
    const scope = settings.scopes.find(item => item.seat_id === seatId)!;
    const override = this.#store.transportOverride(details.branch, seatId);
    const transportScope = override ? { ...scope, ...override } : scope;
    const ancestors = this.#briefingAncestors(base, scope);
    const briefing = createBriefing(details, "", ancestors, scope, seat);
    const transportMap = override && briefing.map ? createMapProjection(base, "seat", {
      scope: transportScope, intel: briefing.intel, ancestors,
    }) : undefined;
    const original = transportMap ? { ...briefing, map: { ...briefing.map!, links: transportMap.links } } : briefing;
    const freight = base.snapshot.waterborne && scope.allowed_query_views.includes("logistics") && transportScope.allowed_query_views.includes("logistics")
      ? projectFreight(base, { role: "seat", scope: transportScope, intel: original.intel, ancestors,
        showGeometry: Boolean(original.map && transportScope.allowed_query_views.includes("map")), ...this.#freightHistory(base) }) : undefined;
    const packet = freight ? { ...original, freight } : original;
    const political = politicalSeats(base).find(item => item.seat.seat_id === seatId);
    const window = this.#economicWindow(base, settings);
    const settlement = settings.months_per_turn === undefined && !window.version && window.start === base.sim_date ? {} :
      { settlement_date: window.end, ...(window.start !== base.sim_date && { economy_start_date: window.start }) };
    const notices = this.#pendingCases(details.branch, seatId, base.node_hash);
    const local = regionalNotice(this.#store.currentRegion(details.branch,base.node_hash),seatId);
    const support = supportBriefing(base.snapshot, packet.views, window.months);
    if (!local.length && !support && !political && !freight && !transportMap && !("settlement_date" in settlement) && !notices.pending_cases) return packet;
    const organization = details.round_id && political && organizationalBriefing(base, political);
    const data = { ...packet, ...settlement, ...notices, ...(organization && { organization }), ...(local.length && { regional_tasks: local }), ...(support && { support }), ...(political ? { government: this.#governmentDisclosure(base, political),
      political_identity: this.#politicalIdentity(political) } : {}) };
    return { ...data, briefing_id: digest(data) };
  }

  #createRoundDrafts(plan: RoundPreparation): void {
    const base = this.#store.lookupNode(plan.base_node_hash)!;
    for (const seat of plan.seats) {
      const binding = this.#communication.binding(plan.branch, seat);
      if (!binding || !this.#liveBinding(binding)) continue;
      const target = bindingAudience(binding);
      const packet = this.#packet(base, { branch: plan.branch, turn: plan.turn,
        round_id: plan.round_id, base_node_hash: base.node_hash }, seat);
      const existing = this.#store.row(`SELECT 1 AS present FROM delivery_drafts WHERE round_id=? AND base_hash=?
        AND seat=? AND participant=? AND scope_digest=? AND binding_epoch=? AND kind='briefing'
        AND state IN ('draft','approved','delivered')`, plan.round_id, base.node_hash, seat, target.participant,
      this.#communication.scope(seat, plan.branch), Number(binding.session_epoch));
      if (!existing) {
        this.#communication.add({ ...target, kind: "briefing", base: base.node_hash, round: plan.round_id, payload: { packet } });
      }
    }
  }

  prepareRound(host: string, branch: Id, seats?: readonly Id[], baseHash?: string): RoundPreparation {
    return this.#mutate(() => {
      this.#host(host);
      const base = this.#mustHead(branch);
      if (readHandover(this.#store, base)?.requires_review && !this.#docket.config(branch)?.confirmed) {
        throw new RuntimeError("ERR_REVIEW_REQUIRED", "请由新主持确认本期席位和审签规则");
      }
      if (baseHash !== undefined && baseHash !== base.node_hash) throw new RuntimeError("ERR_STALE_ROUND");
      const active = this.#plan(branch);
      if (active || this.#politicalWindow(branch)) throw new RuntimeError("ERR_WORKFLOW");
      const allocation = this.#regionalCycle(branch,base);
      const configured = this.#store.settings(branch).seats.filter(seat =>
        (seat.tier === 2 || allocation?.active.includes(seat.seat_id)) && !actorFromSeat(base, seat.seat_id)).map(seat => seat.seat_id);
      const participants = this.#docket.participants(branch);
      const selected = seats ?? configured.filter(seat => !participants || participants.includes(seat));
      if (participants && selected.some(seat => !participants.includes(seat))) throw new RuntimeError("ERR_SCOPE");
      uniqueIds(selected);
      if (!selected.every(seat => configured.includes(seat))) throw new RuntimeError("ERR_SCOPE");
      if (allocation?.request.enabled) {
        if (configured.some(seat => (!participants || participants.includes(seat)) && !selected.includes(seat))) {
          throw new RuntimeError("ERR_SCOPE","不可跳过固定收单席或当期已选代表");
        }
        const activity = this.#store.row("SELECT seats_json FROM activity_rounds WHERE branch=? AND base_hash=? AND state='closed' ORDER BY rowid DESC LIMIT 1",branch,base.node_hash);
        if (!activity || allocation.active.some(seat => !json<string[]>(activity,"seats_json").includes(seat))) {
          throw new RuntimeError("ERR_WORKFLOW","先完成本基点的地方交流");
        }
      }
      const id = digest(["preparation", branch, base.node_hash, newToken()]);
      const epoch = this.#store.row("SELECT epoch FROM branches WHERE branch=?", branch)!.epoch;
      this.#store.run("INSERT INTO round_preparations VALUES(?,?,?,?,'preparing',?,?)", id, branch, base.node_hash,
        Number(epoch), canonicalizeJson(selected), this.#now());
      const result = this.#preparation(this.#plan(branch)!);
      this.#createRoundDrafts(result);
      return result;
    });
  }

  lockRoundBase(host: string, roundId: Id): RoundPreparation {
    return this.#mutate(() => {
      this.#host(host);
      const row = this.#store.row("SELECT * FROM round_preparations WHERE round_id=?", roundId);
      if (!row || (row.state !== "preparing" && row.state !== "locked") ||
        this.#mustHead(String(row.branch)).node_hash !== row.base_hash) throw new RuntimeError("ERR_STALE_ROUND");
      this.#store.run("UPDATE round_preparations SET state='locked' WHERE round_id=?", roundId);
      const result = this.#preparation({ ...row, state: "locked" });
      this.#createRoundDrafts(result);
      return result;
    });
  }

  #voidPlan(row: Row): void {
    const id = String(row.round_id);
    this.#store.run("UPDATE round_preparations SET state='void' WHERE round_id=?", id);
    clearTrials(this.#store, id);
    this.#communication.invalidate("round_id=?", id);
    for (const message of this.#communication.messages(String(row.branch))) {
      if (message.round_id === id && message.kind === "briefing") this.#communication.correct(message);
    }
  }

  cancelRoundPlan(host: string, roundId: Id): void {
    this.#store.transaction(() => {
      this.#host(host);
      const row = this.#store.row("SELECT * FROM round_preparations WHERE round_id=?", roundId);
      if (!row || row.state === "committed") throw new RuntimeError("ERR_STALE_ROUND");
      if (row.state === "void") return;
      this.#voidPlan(row);
      this.#store.run("UPDATE branches SET epoch=epoch+1 WHERE branch=?", String(row.branch));
    });
    this.#notifyWaiters();
  }

  #amendment(roundId: string, change: OpeningAmendment) {
    const plan = this.#store.row("SELECT * FROM round_preparations WHERE round_id=? AND state='preparing'", roundId);
    if (!plan) throw new RuntimeError("ERR_STALE_ROUND");
    const branch = String(plan.branch);
    const base = this.#mustHead(branch);
    if (base.node_hash !== plan.base_hash) throw new RuntimeError("ERR_STALE_ROUND");
    let snapshot: CanonicalWorldSnapshot;
    try { snapshot = applyOpeningAmendment(base.snapshot, change); }
    catch (error) { throw new RuntimeError("ERR_INVALID_INPUT", error instanceof Error ? error.message : undefined); }
    return { branch, base, snapshot, stateHash: digest(snapshot),
      approval: digest([change.kind === "inventory" ? "inventory-amendment" : change.kind === "exchange_rate" ? "fx-amendment" :
        change.kind === "industry_spinout" ? "industry-spinout-amendment" : "dynamic-economy-amendment",
        roundId, base.node_hash, change, digest(snapshot)]) };
  }

  previewPreparationAmendment(host: string, roundId: Id, change: OpeningAmendment) {
    this.#host(host);
    const review = this.#amendment(roundId, change);
    return { digest: review.approval, base_node_hash: review.base.node_hash, state_hash: review.stateHash,
      turn: review.base.snapshot.tick, sim_date: review.base.sim_date, change };
  }

  commitPreparationAmendment(host: string, roundId: Id, change: OpeningAmendment, approval: string): RoundPreparation {
    return this.#store.transaction(() => {
      this.#host(host);
      const prior = this.#store.row(`SELECT node_hash,branch FROM timeline_nodes WHERE bundle_digest=?
        AND node_hash IN (SELECT node_hash FROM preparation_amendments)`, approval);
      if (prior) {
        const plan = this.#plan(String(prior.branch));
        if (plan?.round_id === roundId && plan.base_hash === prior.node_hash) return this.#preparation(plan);
        throw new RuntimeError("ERR_STALE_ROUND");
      }
      const review = this.#amendment(roundId, change);
      if (approval !== review.approval) throw new RuntimeError("ERR_STALE_DRAFT");
      const hash = digest([review.branch, review.base.node_hash, review.base.sim_date, review.stateHash, approval]);
      this.#store.run(`INSERT INTO timeline_nodes(node_hash,branch,parent_hash,world_tick,sim_date,state_hash,snapshot_json,
        bundle_digest,created_at) VALUES(?,?,?,?,?,?,?,?,?)`, hash, review.branch, review.base.node_hash, review.snapshot.tick,
      review.base.sim_date, review.stateHash, canonicalizeJson(review.snapshot), approval, this.#now());
      savePeriod(this.#store, hash, this.#economicWindow(review.base));
      this.#carry(review.base, review.branch, hash);
      this.#store.run("INSERT INTO preparation_amendments VALUES(?,?)", hash, canonicalizeJson(change));
      this.#store.run("UPDATE branches SET head_hash=? WHERE branch=?", hash, review.branch);
      this.#store.run("UPDATE round_preparations SET base_hash=? WHERE round_id=?", hash, roundId);
      this.#communication.invalidate("round_id=?", roundId);
      const plan = this.#preparation(this.#plan(review.branch)!);
      this.#createRoundDrafts(plan);
      return plan;
    });
  }

  #politicalIdentity(political: PoliticalSeat): PoliticalIdentity {
    return { office: political.office, appointment: political.appointment, person: political.person };
  }

  #governmentDisclosure(node: TimelineNode, political: PoliticalSeat): GovernmentDisclosure {
    const government = node.snapshot.government!.countries[political.country]!;
    const rep = political.representation;
    return { country: political.country, date: node.sim_date, node_hash: node.node_hash,
      ...(rep ? { representation: { kind: rep.kind, subject: rep.subject, from: rep.from, source: rep.source,
        ...(rep.until && { until: rep.until }) } } : {}),
      government: governmentProjection(government, political.visible_nodes) };
  }

  #currentMessages(target: Audience) {
    const received = this.#communication.inbox(target);
    const corrected = new Set(received.map(item => item.payload.correction_of));
    return received.filter(item => !corrected.has(item.message_id));
  }

  #effectivePayloads(target: Audience) {
    const received = this.#communication.inbox(target);
    const corrected = new Set(received.map(message => message.payload.correction_of));
    return received.filter(message => !corrected.has(message.message_id)).reverse().flatMap(message =>
      [{ message_id: message.message_id, payload: message.payload }, ...(message.payload.inherited ?? [])]
        .filter(entry => !corrected.has(entry.message_id))
        .map(entry => ({ ...entry, delivery_message_id: message.message_id })));
  }

  #publishedNode(target: Audience) {
    for (const { payload } of this.#effectivePayloads(target)) {
      const hash = payload.packet?.base_node_hash ?? payload.activity?.base_node_hash ??
        payload.receipt?.node_hash ?? payload.government?.node_hash;
      if (hash) return this.#store.lookupNode(hash);
    }
  }

  /** 主持核对当前分支。旧档的原始席号只用于提示仍需登记的代表。 */
  querySeatIdentities(host: string, branch: Id) {
    return this.#store.transaction(() => {
      this.#host(host);
      const head = this.#mustHead(branch);
      const settings = this.#store.settings(head);
      const strict = settings.identity_policy === "person";
      const seats = politicalSeats(head, strict).map(item => {
        const government = head.snapshot.government!.countries[item.country]!;
        const term = government.appointments[item.appointment]!;
        const seat = item.seat;
        const binding = this.#communication.binding(branch, seat.seat_id);
        const operator = binding && matchesBinding(binding, item, strict)
          ? { id: String(binding.operator_id), type: String(binding.operator_type) } : null;
        const actor = actorFromSeat(head, seat.seat_id);
        return {
          seat_id: seat.seat_id, mode:item.mode, country: item.country, office: item.office, title: government.nodes[item.office]!.name,
          person: item.person, name: government.people[item.person]!.name, appointment: term.id, kind: term.kind,
          from: term.from, until: term.until ?? null, powers: term.powers ?? [], representation: item.representation ?? null,
          read_actor_ids: item.scope.owned_actor_ids, query_views: item.scope.allowed_query_views, actor_ids: seat.actor_ids,
          mandate_ids: seat.mandate_ids, mandates: seat.mandate_ids.map(id => {
            const { principal_id, agent_id, action, target_ref } = head.snapshot.mandates[id]!;
            return { id, principal_id, agent_id, action, target_ref };
          }),
          political_grant_ids: actor ? representedGrants(head, actor.id).map(grant => grant.id) : [],
          operator,
        };
      }).sort((a, b) => a.seat_id.localeCompare(b.seat_id));
      const missing = new Set(this.#store.settings().seats.filter(seat => seat.tier === 2).map(seat => seat.seat_id));
      for (const actor of Object.values(head.snapshot.politics?.actors ?? {})) {
        if (actor.mode !== "rule") missing.add(actorSeatId(actor.id));
      }
      for (const government of Object.values(head.snapshot.government?.countries ?? {})) {
        for (const office of Object.values(government.nodes)) {
          if (!office.retired && office.access?.representation) missing.add(office.access.representation.seat_id);
        }
      }
      for (const row of seats) missing.delete(row.seat_id);
      return { branch, node_hash: head.node_hash, date: head.sim_date, policy: strict ? "person" as const : "legacy" as const,
        seats, unrepresented: [...missing].sort() };
    });
  }

  #publicGovernment(g: NonNullable<CanonicalWorldSnapshot["government"]>["countries"][string]) {
    const { directives: _directives, ...rest } = g;
    const nodes = Object.fromEntries<(typeof g.nodes)[string]>(Object.entries(g.nodes).map(([id, node]) => {
      if (!node.access?.combined_offices) return [id, node] as const;
      const { combined_offices: _combined, ...access } = node.access;
      return [id, { ...node, access }] as const;
    }));
    const cases = Object.fromEntries(Object.entries(g.cases).map(([id, record]) => [id, {
      ...record, effects: record.effects.filter(item =>
        !(item.kind === "put_power" && item.power.role === "command") &&
        !(item.kind === "remove_power" && g.powers[item.power]?.role === "command") &&
        !(item.kind === "edit_node" && item.access?.combined_offices) &&
        !(item.kind === "put_node" && item.node.access?.combined_offices)),
    }]));
    return { ...rest, nodes, cases, powers: Object.fromEntries(Object.entries(g.powers).filter(([,p]) => p.role !== "command")) };
  }

  queryDirectives(token: string, { branch, country_id, node_hash, directive_id }: DirectiveQuery) {
    return this.#store.transaction(() => {
      const plan = this.#plan(branch);
      const role = this.credentialRole(token);
      if (role === "seat") {
        const binding = this.#branchBinding(token, branch);
        const packet = plan && this.#notice(binding, String(plan.round_id))?.payload.packet;
        const supplied = packet?.organization;
        const head = this.#mustHead(branch);
        const seat = politicalSeats(head).find(row => row.seat.seat_id === binding.seat);
        if (!seat || !supplied || packet.base_node_hash !== head.node_hash || (country_id && country_id !== supplied.country) ||
          (node_hash && node_hash !== head.node_hash) || digest(supplied) !== digest(organizationalBriefing(head, seat) ?? null)) {
          throw new RuntimeError("ERR_SCOPE");
        }
        const records = supplied.records.filter(row => !directive_id || row.directive_id === directive_id);
        if (directive_id && !records.length) throw new RuntimeError("ERR_SCOPE");
        return { audience: "seat" as const, node_hash: head.node_hash, sim_date: head.sim_date, ...supplied, records };
      }
      this.#host(token);
      const node = node_hash ? this.#readAncestor(branch, node_hash) : this.#mustHead(branch);
      const packets = plan?.base_hash !== node.node_hash ? [] : plan.state === "accepting" || plan.state === "frozen" ?
        this.#briefings(String(plan.round_id)) : this.#preparation(plan).seats.flatMap(seat => {
          const binding = this.#communication.binding(branch, seat);
          const packet = binding && this.#notice(binding, String(plan.round_id))?.payload.packet;
          return packet ? [packet] : [];
        });
      return directiveHostView(node, country_id, directive_id, packets);
    });
  }

  queryGovernment(token: string, position: GovernmentPosition) {
    return this.#store.transaction(() => {
      const role = this.credentialRole(token);
      if (role === "seat") {
        const binding = this.#branchBinding(token, position.branch);
        const observed = this.#effectivePayloads(bindingAudience(binding)).flatMap(item => {
          const contents = item.payload.government ?? item.payload.packet?.government;
          return contents ? [contents] : [];
        });
        const item = observed.find(view => (position.country === undefined || view.country === position.country) &&
          (position.node_hash === undefined || view.node_hash === position.node_hash) &&
          (position.date === undefined || view.date <= position.date));
        if (!item) throw new RuntimeError("ERR_SCOPE");
        return { branch: position.branch, node_hash: item.node_hash, sim_date: item.date,
          as_of_date: item.date, countries: [item.country], government: item.government, templates: [] };
      }
      const at = this.#government.at(position);
      const governments = at.snapshot.government?.countries ?? {};
      const countries = new Set(Object.values(at.snapshot.actors).map(actor => actor.country_id));
      for (const country of Object.keys(governments)) countries.add(country);
      if (position.country !== undefined && !countries.has(position.country)) throw new RuntimeError("ERR_SCOPE");
      const selected = position.country && Object.hasOwn(governments, position.country) ? governments[position.country]! : null;
      const government = role === "spectator" && selected ? this.#publicGovernment(selected) : selected;
      const until = this.#mustHead(position.branch).sim_date;
      const date = position.node_hash || !position.date ? at.sim_date : position.date < until ? position.date : until;
      const effectiveAppointments = government
        ? Object.values(government.nodes).filter(node => !node.retired && node.operational && node.kind === "office")
          .flatMap(node => {
            const incumbent = activeAppointment(government, node.id, date);
            return incumbent ? [[node.id, incumbent] as const] : [];
          })
        : [];
      return { branch: position.branch, node_hash: at.node_hash, sim_date: at.sim_date,
        as_of_date: date, world_tick: at.snapshot.tick, countries: [...countries].sort(), government,
        effective_appointments: Object.fromEntries(effectiveAppointments),
        templates: Object.values(at.snapshot.government?.templates ?? {}) };
    });
  }

  queryPersonnel(host: string, position: GovernmentPosition & { country: Id; person?: Id | undefined; issue?: Id | undefined }) {
    return this.#store.transaction(() => {
      this.#host(host);
      const at = this.#government.at(position);
      const government = at.snapshot.government?.countries[position.country];
      if (!government || !Object.hasOwn(at.snapshot.government!.countries,position.country)) throw new RuntimeError("ERR_SCOPE");
      if (position.person && !Object.hasOwn(government.people,position.person)) throw new RuntimeError("ERR_SCOPE");
      if (position.issue && !position.person) throw new RuntimeError("ERR_INVALID_INPUT","按议题查关系须指定人物");
      const current = this.#mustHead(position.branch).sim_date;
      const date = !position.date || position.node_hash ? at.sim_date : position.date < current ? position.date : current;
      return { node_hash: at.node_hash, branch: position.branch, country: position.country,
        ...staffingReport(government,date),
        ...(position.person && { history: personnelHistory(at.snapshot,position.country,position.person,date,position.issue) }) };
    });
  }

  searchGovernmentNodes(token: string, position: GovernmentPosition, query: string) {
    const state = this.queryGovernment(token, position).government;
    const needle = query.trim().toLowerCase();
    return [...Object.values(state?.nodes ?? {}).map(item => ({ id: item.id, name: item.name, kind: item.kind })),
      ...Object.values(state?.people ?? {}).map(item => ({ id: item.id, name: item.name, kind: "person" as const })),
      ...Object.values(state?.cases ?? {}).map(item => ({ id: item.id, name: item.title, kind: "case" as const }))]
      .filter(item => (item.id + "\n" + item.name).toLowerCase().includes(needle)).slice(0, 100);
  }

  politicalCase(host: string, position: GovernmentPosition, id: Id) {
    this.#host(host);
    const query = this.queryGovernment(host, position);
    const cases = query.government?.cases;
    if (!cases || !Object.hasOwn(cases, id)) throw new RuntimeError("ERR_SCOPE");
    const record = cases[id]!;
    return { ...record, status: politicalCaseStatus(record, query.as_of_date), as_of_date: query.as_of_date };
  }

  queryMatter(host: string, position: GovernmentPosition, id: Id) {
    this.#host(host);
    const at=this.#government.at(position);
    const politics=at.snapshot.politics;
    if (!politics || !Object.hasOwn(politics.matters,id)) throw new RuntimeError("ERR_SCOPE");
    const matter=politics.matters[id]!;
    const country=politics.jurisdictions[matter.jurisdiction]?.country;
    if (position.country && country!==position.country) throw new RuntimeError("ERR_SCOPE");
    const rights=Object.keys(politics.actors).flatMap(actor=>{
      const agenda=agendaFor(at,actor,id);
      return agenda ? [{actor,identity:agenda.identity,grants:agenda.grants}] : [];
    });
    return {node_hash:at.node_hash,branch:position.branch,date:at.sim_date,country,matter,rights};
  }

  queryPolitics(token: string, position: GovernmentPosition) {
    return this.#store.transaction(() => {
      const role = this.credentialRole(token);
      if (role === "seat") {
        const target = this.#inboxAudience(token);
        if (target.branch !== position.branch) throw new RuntimeError("ERR_SCOPE");
        return { audience: role, branch: target.branch, agendas: this.#currentMessages(target).filter(message =>
          message.payload.political && (!position.node_hash || position.node_hash === message.base_node_hash) &&
          (!position.country || message.payload.political.country === position.country) &&
          (!position.date || (this.#store.lookupNode(message.base_node_hash)?.sim_date ?? "") <= position.date)) };
      }
      if (role === "spectator" && !this.#store.settings().spectators_enabled) throw new RuntimeError("ERR_SCOPE");
      const at = this.#government.at(position);
      const state = at.snapshot.politics;
      const visible = role === "spectator" && state ? { ...state,
        elections: Object.fromEntries(Object.entries(state.elections).map(([id, { frozen_reach: _private, ...election }]) =>
          [id, { ...election, evidence: election.evidence.map(({ frozen_reach: _records, ...published }) => published) }])),
        matters: Object.fromEntries(Object.values(state.matters).map(({filings:_private,certificates:_sources,...matter}) =>
        [matter.id, { ...matter, records: [], ...(matter.phase === "enacted" ? {} : { offers: [], amendments: [], approvals: [] }),
          votes: matter.votes.map(vote => vote.result ? vote : { ...vote, ballots: {} }),
          ...(matter.history ? { history: matter.history.map(revision => ({ ...revision,
            offers: matter.phase === "enacted" ? revision.offers : [], approvals: [],
            votes: revision.votes.map(vote => vote.result ? vote : { ...vote, ballots: {} }) })) } : {}),
        }])) } : state;
      const memberNames = new Map<Id, Map<Id, string>>();
      for (const term of Object.values(state?.terms ?? {})) {
        const seat = state?.seats[term.seat];
        const chamber = seat && state?.chambers[seat.chamber];
        const country = chamber && state?.jurisdictions[chamber.jurisdiction]?.country;
        if (!country) continue;
        const name = at.snapshot.government?.countries[country]?.people[term.person]?.name;
        if (!name) continue;
        const entries = memberNames.get(country) ?? new Map<Id, string>();
        entries.set(term.person, name);
        memberNames.set(country, entries);
      }
      for (const election of Object.values(state?.elections ?? {})) {
        const country = state?.jurisdictions[election.jurisdiction]?.country;
        if (!country) continue;
        const entries = memberNames.get(country) ?? new Map<Id, string>();
        for (const candidate of election.candidates) if (candidate.name && !entries.has(candidate.person)) {
          entries.set(candidate.person, candidate.name);
        }
        memberNames.set(country, entries);
      }
      const head = this.#mustHead(position.branch);
      const settings = this.#store.settings({ ...head, branch: position.branch });
      const operations = this.#operations(at);
      return { audience: role, branch: position.branch, node_hash: at.node_hash, date: at.sim_date,
        ...(role === "host" && at.snapshot.support && { support: at.snapshot.support, support_accounts: supportAccounts(at.snapshot),
          support_shortfalls: supportShortfalls(operations,at.snapshot.tick) }),
        member_names: Object.fromEntries([...memberNames].map(([id, entries]) => [id, Object.fromEntries(entries)])),
        head: head.node_hash === at.node_hash, politics: visible ?? null, payments: operations.flatMap(entry => {
          if (!entry.mandate_id?.startsWith("allocation/") || entry.op_type !== "TransferMoney") return [];
          return [{ id: entry.op_id, mandate: entry.mandate_id, recipient: String(entry.payload.recipient),
            amount: Number(entry.payload.applied_qty), tick: entry.tick }];
        }),
        ...(role === "host" ? { adjudication_enabled: Boolean(this.#docket.config(position.branch)), bound_actors: Object.values(state?.actors ?? {}).filter(actor => {
          const binding = this.#communication.binding(position.branch, actorSeatId(actor.id));
          return binding && this.#liveBinding(binding, head, settings);
        }).map(actor => actor.id) } : {}) };
    });
  }

  #adjudicationHead(branch: Id) {
    return { ...this.#mustHead(branch), branch };
  }

  adjudicationSkills(host:string,branch:Id) {
    this.#host(host);
    const config=this.#docket.config(branch);
    if (!config?.confirmed) throw new RuntimeError("ERR_WORKFLOW","当前分支未确认规程");
    return config.skills;
  }

  #reviewContext(branch: Id) {
    const round = this.#round(branch);
    if (!this.#docket.config(branch)?.confirmed || !round.frozen_at) throw new RuntimeError("ERR_WORKFLOW");
    const round_id = String(round.round_id);
    return { round_id, head: this.#adjudicationHead(branch), submissions: this.#frozen(round),
      context_hash: this.#contextHash(branch, this.#commandContext(branch, round_id)) };
  }

  #regionalCycle(branch: Id, head: TimelineNode) {
    if (!this.#store.settings({ ...head, branch }).regions) return null;
    const current = this.#store.currentRegion(branch,head.node_hash);
    if (!current && this.#store.priorRegion(head.node_hash)?.request.enabled !== false) {
      throw new RuntimeError("ERR_REVIEW_REQUIRED","请在活动前核准大区名单和代管范围");
    }
    return current;
  }

  confirmRegionalPlan(host: string, request: RegionalRequest) {
    return this.#mutate(() => {
      this.#host(host);
      const { branch } = request;
      const head = this.#adjudicationHead(branch);
      if (this.#store.settings(head).identity_policy === "person") throw new RuntimeError("ERR_SCOPE","具名分支须按人物和有效任期登记委托");
      const plan = decideRegions(this.#store,head,request,this.#now());
      if (this.#store.currentRegion(branch,head.node_hash)) return plan;
      const config = this.#docket.config(branch);
      const previous = this.#store.priorRegion(head.node_hash);
      if (config && !config.confirmed) throw new RuntimeError("ERR_REVIEW_REQUIRED");
      for (const id of plan.active) {
        if (!this.#communication.binding(branch,id) ||
          (config && !config.participants.some(p => p.seat_id === id))) throw new RuntimeError("ERR_SCOPE","代表尚未绑定或未进入主持名册");
      }
      this.#store.run("INSERT INTO regional_plans VALUES(?,?,?,NULL)",branch,head.node_hash,canonicalizeJson(plan));
      for (const seat of new Set([...previous?.active ?? [],...plan.active])) {
        const tasks = regionalNotice(plan,seat);
        if (digest(tasks) === digest(regionalNotice(previous,seat)) && head.branch === this.#mustHead(branch).branch) continue;
        this.#communication.invalidate("branch=? AND seat=? AND kind IN ('invitation','handover','briefing')",branch,seat);
        const binding = this.#communication.binding(branch,seat);
        if (binding && tasks.length) {
          this.#communication.add({ ...bindingAudience(binding),kind:"handover",base:head.node_hash,
            payload:{ note: "本期承接事项 " + tasks.map(t=>t.task).join("、") } });
        }
      }
      return plan;
    });
  }

  configureAdjudication(host: string, input: ConfigureAdjudication) {
    return this.#mutate(() => {
      this.#host(host);
      const head = this.#adjudicationHead(input.branch);
      const confirmed = this.#docket.config(input.branch)?.confirmed;
      const summary = this.#docket.configure(head, input);
      if (input.confirmed && !confirmed) {
        const prior = readHandover(this.#store, head);
        for (const item of prior?.cases ?? []) {
          const record = { ...item, branch: input.branch, base_node_hash: head.node_hash };
          if ((item.action === "refer" || item.action === "defer") && item.assignee && item.revisit &&
              input.participants.some(p => p.seat_id === item.assignee)) {
            const binding = this.#communication.binding(input.branch, item.assignee);
            if (binding) {
              const audience = bindingAudience(binding);
              const draft = this.#communication.add({ ...audience, base: head.node_hash, kind: "narrative",
                payload: { case_notice: { case_id: item.case_id, version: item.version, action: item.action, revisit: item.revisit },
                  note: "移交未结公务 " + item.case_id + "，复核条件 " + item.revisit } });
              record.draft_id = draft.draft_id;
              record.participant_id = audience.participant;
            }
          }
          this.#store.run("INSERT INTO adjudication_cases VALUES(?,?,?,?,?)", input.branch, item.case_id, item.version,
            canonicalizeJson(record), digest(record));
        }
      }
      return summary;
    });
  }

  routeCase(host: string, input: RouteCase) {
    return this.#mutate(() => {
      this.#host(host);
      return this.#docket.route(this.#adjudicationHead(input.branch), input);
    });
  }

  routeCases(host:string,branch:string,items:readonly Omit<RouteCase,"branch">[]) {
    return this.#mutate(()=>{
      this.#host(host);
      if (!items.length || items.length>100 || new Set(items.map(r=>r.case_id)).size!==items.length)
        throw new RuntimeError("ERR_INVALID_INPUT","每批须有 1 至 100 件且案件不得重复");
      const head=this.#adjudicationHead(branch);
      const advances=new Map<string,number>();
      // 操作者只填分流前读到的版本。先合并再续办时，目标版本随已成功的合并逐项前进。
      return items.map(entry=>{
        const next=this.#docket.route(head,{...entry,branch,version:entry.version+(advances.get(entry.case_id)??0)});
        if(entry.action==="link" && entry.target_case_id) {
          const key=entry.target_case_id;
          advances.set(key,(advances.get(key)??0)+1);
        }
        return {case_id:next.case_id,version:next.version,action:next.action,draft_id:next.draft_id};
      });
    });
  }

  prepareChecklist(host: string, input: PrepareChecklist) {
    return this.#mutate(() => {
      this.#host(host);
      return this.#review.prepare(this.#reviewContext(input.branch), input);
    });
  }

  confirmChecklist(host: string, input: ConfirmChecklist) {
    return this.#mutate(() => {
      this.#host(host);
      return this.#review.confirm(this.#reviewContext(input.branch), input);
    });
  }

  reviewTurn(host: string, input: ReviewTurn) {
    return this.#mutate(() => {
      this.#host(host);
      return this.#review.decide(this.#reviewContext(input.branch), input);
    });
  }

  #adjudicationStatus(host: string, branch: Id) {
    this.#host(host);
    const head = this.#adjudicationHead(branch);
    const config = this.#docket.config(branch);
    const preparation = this.preparation(host, branch);
    const round = preparation?.state === "frozen" && config?.confirmed ? this.#reviewContext(branch) : null;
    const review = round ? this.#review.current(round) : null;
    const pending = this.#store.rows(`SELECT draft_id,version,digest,state,kind,seat FROM delivery_drafts
      WHERE branch=? AND state IN ('approved','draft') ORDER BY rowid`, branch);
    const regional = regionalStatus(this.#store, head);
    const countries=new Set(Object.values(head.snapshot.politics?.matters??{}).flatMap(m=>
      m.implementation?.tasks.some(t=>t.stage!=="together" && t.filing)
        ? [head.snapshot.politics!.jurisdictions[m.jurisdiction]!.country] : []));
    const office_work=[...countries].flatMap(country=>{
      const {responses}=this.#officeWork(branch,country);
      return responses.length ? [{country,sources:responses.map(row=>row.action.response.source)}] : [];
    });
    const state = { node_hash: head.node_hash, preparation, pending, ...(regional && { regional }),office_work,
      config: config ? summarizeConfig(config) : null, ...this.#docket.evidence(head),
      checklists: round ? this.#review.checklists(round, review) : [], review };
    return { ...state, revision: digest(state) };
  }

  adjudicationStatus(host: string, branch: Id) {
    return this.#store.transaction(() => this.#adjudicationStatus(host, branch));
  }

  waitForAdjudication(host: string, branch: Id, revision: string, timeoutMs = 600_000) {
    return this.#waitWithTrigger<{ reason: "changed" | "runtime_closed" | "wait_timeout" }>(
      () => { this.#host(host); this.#mustHead(branch); }, { timeout_ms: timeoutMs, event_only: true }, (start, timeout) => {
        if (this.#closed) return { result: { reason: "runtime_closed" } };
        if (this.adjudicationStatus(host, branch).revision !== revision) return { result: { reason: "changed" } };
        if (Date.now() - start >= timeout) return { result: { reason: "wait_timeout" } };
        return { deadlineMs: null };
      });
  }

  #adjudicationEvents(host: string, branch: string, turn: number) {
    if (!this.#docket.config(branch)) return [];
    const state = this.#adjudicationStatus(host, branch);
    const events: HostEventResult["milestones"][number][] = [];
    const add = (kind: string, phase_id: string, evidence: unknown) => {
      events.push({ kind, phase_id, turn, node_hash: state.node_hash, phase: "timeline", id: kind + "/" + digest(evidence) });
    };
    if (!state.config?.confirmed) add("pending_configuration", branch, state.config);
    else if (state.regional?.enabled && !state.regional.current) {
      add("pending_regional_plan", state.node_hash, [state.node_hash, state.regional.tasks]);
    }
    const pending = state.cases.filter(item => !item.stale && item.action === "pending" && !item.results);
    for (const item of state.office_work) add("pending_office_work",item.country,item.sources);
    if (pending.length) add("pending_triage", pending[0]!.case_id, pending.map(item => [item.case_id, item.version]));
    for (const agenda of state.agendas) {
      if (this.#politicalWindow(branch)?.matter === agenda.matter) continue;
      const requests = agenda.requests.filter(row => row.state === "pending");
      if (requests.length) add("pending_political_intake", agenda.matter, requests.map(row => row.record.id));
    }
    const initial = state.checklists.find(entry => entry.stage === "initial");
    if (initial && (!initial.skill_uses || initial.stale)) add("pending_initial",
      initial.checklist_digest, [initial.checklist_digest, initial.stale]);
    const review = state.review;
    const final = state.checklists.find(entry => entry.stage === "final");
    if (review && (!review.decision || review.decision.decision === "pending" || review.stale)) {
      add("pending_review", review.review_digest, [review.review_digest, final?.checklist_digest ?? null, review.stale]);
    }
    if (state.pending.length) add("pending_handover", String(state.pending[0]!.draft_id), state.pending);
    return events;
  }

  stagePoliticalAgenda(host: string, branch: Id, matter: Id, actors: readonly Id[]) {
    return this.#mutate(() => {
      this.#host(host);
      uniqueIds(actors);
      const head = this.#mustHead(branch);
      const participants = this.#docket.participants(branch);
      if (participants && !this.#docket.cases(branch).some(row => row.action === "open" && row.matter === matter &&
        this.#store.hasAncestor(head.node_hash, row.base_node_hash))) throw new RuntimeError("ERR_SCOPE");
      return actors.map(actor => {
        if (participants && !participants.includes(actorSeatId(actor))) throw new RuntimeError("ERR_SCOPE");
        const docket = agendaFor(head, actor, matter);
        const binding = this.#communication.binding(branch, actorSeatId(actor));
        if (!docket || !binding || !this.#liveBinding(binding)) throw new RuntimeError("ERR_SCOPE", actor);
        const audience = bindingAudience(binding);
        return this.#communication.add({ ...audience, kind: "political", base: head.node_hash, payload: { political: docket },
          series: digest(["political-agenda", branch, audience.participant, matter, docket.fingerprint]) });
      });
    });
  }

  politicalRequests(host: string, branch: Id, matter: Id) {
    this.#host(host);
    return this.#politics.pending({ ...this.#mustHead(branch), branch }, matter);
  }

  savePoliticalIntake(host: string, branch: Id, matter: Id, selected: readonly Id[], previous?: GovernmentDraftRef) {
    return this.#mutate(() => {
      this.#host(host);
      uniqueIds(selected);
      if (this.#politicalWindow(branch)) throw new RuntimeError("ERR_WORKFLOW");
      const head = this.#mustHead(branch);
      const records = this.#politics.pending({ ...head, branch }, matter).filter(item =>
        item.state === "pending" && selected.includes(item.record.id)).map(item => item.record);
      if (records.length !== selected.length) throw new RuntimeError("ERR_STALE_DRAFT");
      const state = head.snapshot.politics!;
      const country = state.jurisdictions[state.matters[matter]!.jurisdiction]!.country;
      return this.#government.save({ branch }, { country, date: head.sim_date, mode: "procedure", operations: [],
        reason: "登记获准的议事原单", evidence: { status: "verified", source: "seat-political-intake" },
        political: [{ kind: "register_actions", matter, records }] }, this.#now(), previous);
    });
  }

  seatPoliticalInbox(token: string) {
    return this.#withSeat(token, binding => {
      const target = bindingAudience(binding);
      const active = new Map<string, SeatMessage>();
      const messages = this.#currentMessages(target);
      for (const message of messages) {
        const agenda = message.payload.political;
        if (agenda && !messages.some(next => next.sequence > message.sequence && next.payload.authority?.actor === agenda.actor &&
          next.payload.authority.lost.some(lost => agenda.grants.some(grant => grant.id === lost.id)))) active.set(agenda.id, message);
      }
      return [...active.values()].map(message => ({ message, submissions: this.#politics.publishedSubmissions(message) }));
    });
  }

  submitPolitical(token: string, request: PoliticalSubmission) {
    const result = this.#withSeat(token, binding => {
      const target = bindingAudience(binding);
      const message = this.#currentMessages(target).find(item => item.message_id === request.message_id);
      if (!message) throw new RuntimeError("ERR_SCOPE");
      const head = { ...this.#mustHead(target.branch), branch: target.branch };
      const record = this.#politics.submit(head, message, request);
      this.#docket.recordUses(head, target.seat, "political", record.id, request.model_source);
      return record;
    });
    this.#notifyWaiters();
    return result;
  }

  governmentDrafts(host: string, branch: Id) {
    this.#host(host);
    return this.#government.list(branch);
  }

  governmentDraft(host: string, reference: Pick<GovernmentDraftRef, "draft_id"> & { version?: number | undefined }) {
    this.#host(host);
    return this.#government.get(reference);
  }

  #officeWork(branch:Id,country:Id) {
    const head = this.#mustHead(branch);
    return collectOfficeWork(this.#store,{...head,branch},this.#economicWindow(head).start,country);
  }

  officeWork(host:string,branch:Id,country:Id) {
    this.#host(host);
    return this.#officeWork(branch,country);
  }

  saveOfficeWork(host:string,branch:Id,country:Id,sources:readonly Id[],previous?:GovernmentDraftRef,returnReason?:string) {
    return this.#mutate(()=>{
      this.#host(host);
      uniqueIds(sources);
      if (!sources.length || this.#politicalWindow(branch)) throw new RuntimeError("ERR_WORKFLOW","请先结束活动和议事收单");
      const {responses}=this.#officeWork(branch,country);
      const political=responses.filter(r=>sources.includes(r.action.response.source)).map(r=>r.action);
      if (political.length!==sources.length) throw new RuntimeError("ERR_STALE_DRAFT","原单已办理、材料或任期已改变");
      if (returnReason!==undefined) {
        if (!returnReason.trim() || political.some(a=>a.response.choice!=="file")) throw new RuntimeError("ERR_INVALID_INPUT","只可退回本人签办的条款");
        for (const action of political) action.response.returned=returnReason.trim();
      }
      return this.#government.save({branch},{country,date:this.#mustHead(branch).sim_date,mode:"procedure",operations:[],
        evidence:{source:"office-intake",status:"verified"},reason:"按本人原单登记经办、会签与复办安排",political},this.#now(),previous);
    });
  }

  saveGovernmentDraft(host: string, position: GovernmentPosition, change: GovernmentChange, previous?: GovernmentDraftRef) {
    return this.#mutate(() => {
      this.#host(host);
      if (change.political?.some(action=>action.kind==="handle_task"))
        throw new RuntimeError("ERR_SCOPE","经办回复须从本人已交的活动原单选取");
      if (this.#docket.config(position.branch) && ["initialize", "correction"].includes(change.mode)) {
        throw new RuntimeError("ERR_WORKFLOW", "政治审签分支的任免须走正式程序");
      }
      return this.#government.save(position, change, this.#now(), previous);
    });
  }

  cancelGovernmentDraft(host: string, reference: GovernmentDraftRef) {
    return this.#store.transaction(() => {
      this.#host(host);
      return this.#government.cancel(reference);
    });
  }

  mapImage(host: string, position: Parameters<MapWorkspace["image"]>[0]) {
    this.#host(host);
    return this.#mapWorkspace.image(position);
  }

  mapSummary(host: string, position: Parameters<MapWorkspace["summary"]>[0]) {
    return this.#store.transaction(() => { this.#host(host); return this.#mapWorkspace.summary(position); });
  }

  queryMapRegion(host: string, position: Parameters<MapWorkspace["query"]>[0]) {
    return this.#store.transaction(() => { this.#host(host); return this.#mapWorkspace.query(position); });
  }

  auditMap(host: string, position: Parameters<MapWorkspace["audit"]>[0]) {
    return this.#store.transaction(() => { this.#host(host); return this.#mapWorkspace.audit(position); });
  }

  findMapPath(host: string, position: Parameters<MapWorkspace["find"]>[0]) {
    return this.#store.transaction(() => { this.#host(host); return this.#mapWorkspace.find(position); });
  }

  queryMapInfrastructure(host: string, position: Parameters<MapWorkspace["infrastructure"]>[0]) {
    return this.#store.transaction(() => { this.#host(host); return this.#mapWorkspace.infrastructure(position); });
  }

  mapDrafts(host: string, branch: Id, limit = 30, cursor?: string) {
    return this.#store.transaction(() => { this.#host(host); return this.#mapWorkspace.list(branch, limit, cursor); });
  }

  mapDraft(host: string, reference: Parameters<MapWorkspace["get"]>[0]) {
    this.#host(host);
    return this.#mapWorkspace.get(reference);
  }

  saveMapDraft(host: string, position: MapPosition, change: MapEditChange, previous?: MapDraftRef) {
    return this.#store.transaction(() => { this.#host(host); return this.#mapWorkspace.save(position, change, this.#now(), previous); });
  }

  cancelMapDraft(host: string, reference: MapDraftRef) {
    return this.#store.transaction(() => { this.#host(host); return this.#mapWorkspace.cancel(reference); });
  }

  #mapApprovalContext(branch: Id, plan: Row | undefined): MapApprovalContext {
    const branchRow = this.#store.row("SELECT epoch FROM branches WHERE branch=?", branch);
    if (!branchRow) throw new RuntimeError("ERR_SCOPE");
    return { epoch: Number(branchRow.epoch), plan: plan ? {
      round_id: String(plan.round_id), state: String(plan.state),
      collected: Number(this.#store.row("SELECT COUNT(*) AS total FROM submissions WHERE round_id=?", String(plan.round_id))!.total),
    } : null };
  }

  previewMapChange(host: string, reference: MapDraftRef) {
    return this.#store.transaction(() => {
      this.#host(host);
      const draft = this.#mapWorkspace.get(reference);
      return this.#mapWorkspace.preview(draft, this.#mapApprovalContext(draft.branch, this.#plan(draft.branch))).preview;
    });
  }

  commitMapChange(host: string, reference: MapDraftRef, approval: string) {
    return this.#mutate(() => {
      this.#host(host);
      const committed = this.#mapWorkspace.committed(reference, approval);
      if (committed) return committed;
      const draft = this.#mapWorkspace.get(reference);
      const plan = this.#plan(draft.branch);
      const context = this.#mapApprovalContext(draft.branch, plan);
      const { preview, next } = this.#mapWorkspace.preview(draft, context);
      if (!next || preview.digest !== approval) {
        throw new RuntimeError("ERR_STALE_DRAFT", preview.blockers[0]?.message ?? "地图变更的预览依据已改变");
      }
      if (plan) this.#voidPlan(plan);
      const base = this.#mustHead(draft.branch);
      const period = this.#economicWindow(base);
      const receipt = this.#mapWorkspace.publish(next, draft, preview, context, this.#now());
      savePeriod(this.#store, next.node_hash, period);
      this.#carry(base, draft.branch, next.node_hash, undefined, preview.topology_delta);
      return receipt;
    });
  }

  exportMapOverlay(host: string, position: Parameters<MapWorkspace["export"]>[0]) {
    return this.#store.transaction(() => { this.#host(host); return this.#mapWorkspace.export(position); });
  }

  #governmentPreview(reference: GovernmentDraftRef) {
    const draft = this.#government.get(reference);
    if (this.#docket.config(draft.branch) && ["initialize", "correction"].includes(draft.change.mode)) {
      throw new RuntimeError("ERR_WORKFLOW", "政治审签分支的任免须走正式程序");
    }
    const head = this.#mustHead(draft.branch);
    const filings=draft.change.political?.filter(a=>a.kind==="handle_task");
    if (filings?.length) {
      const {responses}=this.#officeWork(draft.branch,draft.change.country);
      if (filings.some(action=>{
        const {returned:_,...response}=action.response;
        return !responses.some(r=>digest(r.action)===digest({...action,response}));
      }))
        throw new RuntimeError("ERR_STALE_DRAFT","原经办任期、材料或原单已失效");
    }
    if (this.#docket.config(draft.branch)) {
      for (const action of draft.change.political ?? []) {
        if (action.kind !== "register_actions") continue;
        const requests = this.#politics.pending({ ...head, branch: draft.branch }, action.matter);
        if (!action.records.length || action.records.some(record => !requests.some(row =>
          row.state === "pending" && digest(record) === digest(row.record)))) {
          throw new RuntimeError("ERR_SCOPE", "议事登记须逐条引用本分支已实收的政治原单");
        }
      }
    }
    const window = this.#economicWindow(head);
    const plan = this.#plan(draft.branch);
    const round = this.#store.currentRound(draft.branch);
    const intake = plan ? { id: String(plan.round_id), state: round?.frozen_at ? "frozen" : String(plan.state),
      receipts: Number(this.#store.row("SELECT COUNT(*) AS total FROM submissions WHERE round_id=?", String(plan.round_id))!.total) } : undefined;
    return this.#government.preview(reference, window.end, window.start, window.version, intake);
  }

  previewGovernmentChange(host: string, reference: GovernmentDraftRef) {
    return this.#store.transaction(() => { this.#host(host); return this.#governmentPreview(reference).preview; });
  }

  commitGovernmentChange(host: string, reference: GovernmentDraftRef, approval: string): TimelineNode {
    return this.#mutate(() => {
      this.#host(host);
      const previous = this.#government.committed(reference, approval);
      if (previous) return previous;
      const { preview, head, after } = this.#governmentPreview(reference);
      if (!after || preview.digest !== approval) {
        const detail = preview.blockers.map(item => item.path + " " + item.message).join("，");
        throw new RuntimeError("ERR_STALE_DRAFT", detail || "政府变更的预览依据已改变");
      }
      const branch = after.branch;
      const plan = this.#plan(branch);
      if (plan) this.#voidPlan(plan);
      this.#government.publish(reference, after, approval, this.#now());
      savePeriod(this.#store, after.node_hash, this.#economicWindow(head));
      this.#carry(head, branch, after.node_hash);
      const country = preview.draft.change.country;
      const oldSeats = politicalSeats(head).filter(item => item.country === country);
      const newSeats = politicalSeats(after).filter(item => item.country === country);
      for (const actor of Object.values(after.snapshot.politics?.actors ?? {})) {
        const binding = this.#communication.binding(branch, actorSeatId(actor.id));
        if (!binding || !this.#liveBinding(binding)) continue;
        const before = representedGrants(head, actor.id);
        const current = representedGrants(after, actor.id);
        const gained = current.filter(grant => !before.some(previous => previous.id === grant.id));
        const lost = before.filter(grant => !current.some(next => next.id === grant.id));
        if (gained.length || lost.length) {
          this.#communication.invalidate("branch=? AND seat=? AND kind='political'", branch, actorSeatId(actor.id));
          this.#communication.add({ ...bindingAudience(binding), kind: "authority", base: after.node_hash,
            payload: { authority: { actor: actor.id, date: after.sim_date, gained, lost } } });
        }
      }
      const former = head.snapshot.government?.countries[country] ?? null;
      const incumbent = after.snapshot.government?.countries[country] ?? null;
      const governmentChanged = canonicalizeJson(former) !== canonicalizeJson(incumbent);
      const knownSeats = new Set(governmentChanged ? oldSeats.map(item => item.seat.seat_id) : []);
      if (head.snapshot.government?.identity_policy !== after.snapshot.government?.identity_policy) {
        for (const seat of this.#store.settings(head).seats) knownSeats.add(seat.seat_id);
      }
      for (const seat of incumbent?.legacy_seats ?? []) {
        if (!former?.legacy_seats.includes(seat)) knownSeats.add(seat);
      }
      for (const seat of knownSeats) {
        const binding = this.#communication.binding(branch, seat);
        if (!binding) continue;
        const target = bindingAudience(binding);
        const still = newSeats.find(item => item.seat.seat_id === seat && item.appointment === binding.political_appointment);
        if (still && this.#liveBinding(binding)) {
          this.#communication.add({ ...target, kind: "government", base: after.node_hash,
            payload: { government: this.#governmentDisclosure(after, still) } });
        } else {
          this.#communication.invalidate("branch=? AND seat=? AND kind!='correction'", branch, seat);
          for (const notice of this.#communication.known(target)) {
            if (notice.message.kind === "briefing" || notice.message.kind === "government") {
              this.#communication.correct(notice.message);
              break;
            }
          }
        }
      }
      return after;
    });
  }


  restrictSeatViews(host: string, seat: Id, allowed: readonly QueryView[]): void {
    this.#mutate(() => {
      this.#host(host);
      uniqueIds(allowed);
      const settings = this.#store.settings();
      const old = settings.scopes.find(scope => scope.seat_id === seat);
      if (!old || !allowed.every(view => old.allowed_query_views.includes(view))) throw new RuntimeError("ERR_SCOPE");
      const scopes = settings.scopes.map(scope => scope.seat_id === seat ? { ...scope, allowed_query_views: allowed } : scope);
      this.#store.run("UPDATE campaign SET config_json=? WHERE singleton=1", canonicalizeJson({ ...settings, scopes }));
      this.#communication.invalidate("seat=? AND kind!='correction'", seat);
    });
  }

  setTransportRead(host: string, branch: Id, seat: Id, access: { owned_actor_ids: readonly Id[];
    transport_dispatch: NonNullable<VisibilityScope["transport_dispatch"]> }): void {
    this.#store.transaction(() => {
      this.#host(host);
      const head = this.#mustHead(branch);
      if (!this.#store.settings(branch).scopes.some(row => row.seat_id === seat)) throw new RuntimeError("ERR_SCOPE");
      uniqueIds(access.owned_actor_ids);
      if (access.owned_actor_ids.some(id => !Object.hasOwn(head.snapshot.actors, id)) ||
        access.transport_dispatch.some(row => row.through_month < row.from_month ||
          !(row.resource === "corridor" ? Object.hasOwn(head.snapshot.transport_links, row.resource_id)
            : row.resource === "voyage" ? Object.hasOwn(head.snapshot.waterborne?.voyages ?? {}, row.resource_id)
              : row.resource === "berth" ? Object.hasOwn(head.snapshot.waterborne?.berths ?? {}, row.resource_id)
                : Object.hasOwn(head.snapshot.overlay?.infrastructure?.facilities ?? {}, row.resource_id)))) {
        throw new RuntimeError("ERR_INVALID_INPUT");
      }
      this.#store.run(`INSERT INTO transport_read_overrides VALUES(?,?,?)
        ON CONFLICT(branch,seat) DO UPDATE SET scope_json=excluded.scope_json`, branch, seat,
      canonicalizeJson({ owned_actor_ids: access.owned_actor_ids, transport_dispatch: access.transport_dispatch }));
      this.#communication.invalidate("branch=? AND seat=? AND kind!='correction'", branch, seat);
    });
  }

  deliveryDrafts(host: string, branch: Id): DeliveryDraft[] {
    this.#host(host);
    return this.#communication.list(branch);
  }

  deliveries(host: string, branch: Id): SeatMessage[] {
    this.#host(host);
    return this.#communication.messages(branch);
  }

  regenerateRoundDrafts(host: string, roundId: Id): DeliveryDraft[] {
    return this.#store.transaction(() => {
      this.#host(host);
      const row = this.#store.row("SELECT * FROM round_preparations WHERE round_id=?", roundId);
      if (!row || (row.state !== "preparing" && row.state !== "locked")) throw new RuntimeError("ERR_STALE_ROUND");
      this.#communication.invalidate("round_id=? AND kind='briefing'", roundId);
      const plan = this.#preparation(row);
      this.#createRoundDrafts(plan);
      return this.#communication.list(plan.branch).filter(draft => draft.round_id === roundId);
    });
  }

  reviseDelivery(host: string, version: DraftVersion, note: string): DeliveryDraft {
    return this.#mutate(() => { this.#host(host); return this.#communication.revise(version, note); });
  }

  cancelDelivery(host: string, version: DraftVersion): DeliveryDraft {
    return this.#mutate(() => { this.#host(host); return this.#communication.cancel(version); });
  }

  approveDeliveries(host: string, versions: readonly DraftVersion[]): DeliveryDraft[] {
    return this.#mutate(() => { this.#host(host); return versions.map(ref => this.#communication.approve(ref)); });
  }

  /** 收件人、任期、可见范围及正文已包含在版本摘要里。逐件隔离失效项。 */
  publishDeliveries(host: string, branch: Id, versions: readonly DraftVersion[]) {
    return this.#mutate(() => {
      this.#host(host);
      uniqueIds(versions.map(v => v.draft_id));
      const delivered: Id[] = [], stale: Id[] = [];
      for (const ref of versions) {
        const row = this.#store.row("SELECT branch,kind,state FROM delivery_drafts WHERE draft_id=? AND version=? AND digest=?",
          ref.draft_id, ref.version, ref.digest);
        if (!row || branch !== row.branch || !["invitation", "briefing", "activity", "receipt"].includes(String(row.kind))) {
          stale.push(ref.draft_id);
          continue;
        }
        this.#store.run("SAVEPOINT one_delivery");
        try {
          if (row.state !== "delivered") this.#communication.approve(ref);
          const entry = this.#communication.deliver(ref);
          delivered.push(entry.message_id);
        } catch (error) {
          this.#store.run("ROLLBACK TO one_delivery");
          if (!(error instanceof RuntimeError && error.code === "ERR_STALE_DRAFT")) throw error;
          stale.push(ref.draft_id);
        } finally { this.#store.run("RELEASE one_delivery"); }
      }
      return { delivered, stale };
    });
  }

  deliver(host: string, versions: readonly DraftVersion[]): SeatMessage[] {
    return this.#mutate(() => { this.#host(host); return versions.map(ref => this.#communication.deliver(ref)); });
  }

  #inboxAudience(token: string): Audience {
    const archived = this.#store.row("SELECT * FROM participant_inbox_credentials WHERE token_hash=?", tokenHash(token));
    return bindingAudience(archived ?? this.#binding(token));
  }

  seatContext(token: string) {
    return this.#withSeat(token, binding => {
      const { branch, seat, participant } = bindingAudience(binding);
      const credential = this.#store.row("SELECT token_hash FROM credentials WHERE role='host' ORDER BY token_hash LIMIT 1");
      const head = this.#store.head(branch);
      const political = politicalSeats(head).find(item => item.seat.seat_id === seat);
      const government = political && head?.snapshot.government?.countries[political.country];
      return { branch, seat_id: seat, participant_id: participant, operator_type: binding.operator_type,
        ...(political && government && { current_person: { ...this.#politicalIdentity(political),
          name:government.people[political.person]?.name, title:government.nodes[political.office]?.name,
          ...(political.representation && { subject:political.representation.subject, represents:political.representation.kind }) } }),
        campaign_id: digest(["campaign", credential?.token_hash]),
        ...(actorFromSeat(head, seat) ? { political_actor_id: seat.slice(6) } : {}),
        ...(political ? { memory_owner_id: digest(["person", branch, political.country, political.person,
          binding.operator_type, binding.operator_id]) } : {}) };
    });
  }

  seatMessages(token: string, after = 0): SeatMessage[] {
    return this.#store.transaction(() => this.#communication.inbox(this.#inboxAudience(token), after));
  }

  seatMessage(token: string, id: Id, read = false): SeatMessage {
    return this.#store.transaction(() => this.#communication.get(this.#inboxAudience(token), id, read));
  }

  #politicalWindow(branch: Id) {
    return this.#store.row(`SELECT w.* FROM political_mail w JOIN branches b
      ON b.branch=w.branch AND b.head_hash=w.base_hash AND b.epoch=w.epoch
      WHERE w.branch=? AND w.closed_at IS NULL AND w.deadline>?`, branch, this.#now());
  }

  openPoliticalMail(host: string, branch: Id, matter: Id, deadline: string) {
    return this.#mutate(() => {
      this.#host(host);
      const head = this.#mustHead(branch);
      if (!Number.isFinite(Date.parse(deadline))) throw new RuntimeError("ERR_INVALID_INPUT");
      const until = new Date(deadline).toISOString();
      if (until <= this.#now() || this.#plan(branch) ||
        this.#store.row("SELECT 1 FROM activity_rounds WHERE branch=? AND state='open'", branch)) throw new RuntimeError("ERR_WORKFLOW");
      const sent = this.#store.rows(`SELECT d.seat FROM delivery_drafts d JOIN deliveries m USING(draft_id,version)
        WHERE d.branch=? AND d.kind='political' AND d.base_hash=? AND json_extract(d.payload_json,'$.political.id')=?`,
        branch, head.node_hash, matter);
      if (!sent.some(row => {
        const binding = this.#communication.binding(branch, String(row.seat));
        return binding && this.#liveBinding(binding) && this.#currentMessages(bindingAudience(binding)).some(m =>
          m.base_node_hash === head.node_hash && m.payload.political?.id === matter && this.#politics.usable({ ...head, branch }, m));
      })) throw new RuntimeError("ERR_SCOPE");
      const old = this.#politicalWindow(branch);
      if (old && old.matter !== matter) throw new RuntimeError("ERR_WORKFLOW");
      if (old) return { phase_id: String(old.phase_id), deadline: String(old.deadline) };
      this.#store.run("UPDATE political_mail SET closed_at=? WHERE branch=? AND closed_at IS NULL", this.#now(), branch);
      const id = "consult/" + newToken();
      this.#store.run(`INSERT INTO political_mail SELECT ?,branch,head_hash,epoch,?,?,?,NULL FROM branches WHERE branch=?`,
        id, matter, head.snapshot.tick + 1, until, branch);
      return { phase_id: id, deadline: until };
    });
  }

  closePoliticalMail(host: string, branch: Id, phaseId: Id) {
    return this.#mutate(() => {
      this.#host(host);
      if (!this.#store.row("SELECT 1 FROM political_mail WHERE branch=? AND phase_id=?", branch, phaseId)) throw new RuntimeError("ERR_SCOPE");
      this.#store.run("UPDATE political_mail SET closed_at=COALESCE(closed_at,?) WHERE phase_id=?", this.#now(), phaseId);
      return { phase_id: phaseId };
    });
  }

  #mailWindow(branch: Id) {
    const consultation = this.#politicalWindow(branch);
    if (consultation) return { phase: "decision" as const, id: String(consultation.phase_id),
      base: String(consultation.base_hash), deadline: String(consultation.deadline) };
    const decision = this.#store.currentRound(branch);
    if (decision && decision.frozen_at === null && this.#now() < String(decision.deadline)) {
      return { phase: "decision" as const, id: String(decision.round_id), base: String(decision.base_hash), deadline: String(decision.deadline) };
    }
    const activity = this.#store.row(`SELECT a.* FROM activity_rounds a JOIN branches b ON a.branch=b.branch AND a.base_hash=b.head_hash
      WHERE a.branch=? AND a.state='open'`, branch);
    if (!activity || this.#now() >= String(activity.deadline)) return;
    return { phase: "activity" as const, id: String(activity.activity_round_id), base: String(activity.base_hash), deadline: String(activity.deadline) };
  }

  announceMailCutoff(host: string, branch: Id, phaseId: Id, tailMs: number) {
    const result = this.#store.transaction(() => {
      this.#host(host);
      if (!Number.isSafeInteger(tailMs) || tailMs < 0 || tailMs > 300_000) throw new RuntimeError("ERR_INVALID_INPUT");
      const existing = this.#store.row("SELECT deadline FROM phase_cutoffs WHERE branch=? AND phase_id=?", branch, phaseId);
      if (existing) return { phase_id: phaseId, deadline: String(existing.deadline) };
      const phase = this.#mailWindow(branch);
      if (!phase || phase.id !== phaseId) return { phase_id: phaseId, deadline: null };
      const now = this.#now();
      const deadline = new Date(Math.min(Date.parse(phase.deadline), Date.parse(now) + tailMs)).toISOString();
      this.#store.run("INSERT INTO phase_cutoffs VALUES(?,?,?,?,?)", phaseId, branch, now, phase.deadline, deadline);
      if (phase.phase === "activity") this.#store.run("UPDATE activity_rounds SET deadline=? WHERE activity_round_id=?", deadline, phaseId);
      else if (phaseId.startsWith("consult/")) this.#store.run("UPDATE political_mail SET deadline=? WHERE phase_id=?", deadline, phaseId);
      else this.#store.run("UPDATE rounds SET deadline=? WHERE round_id=?", deadline, phaseId);
      return { phase_id: phaseId, deadline };
    });
    this.#notifyWaiters();
    return result;
  }

  #question(row: Row): SeatQuestion {
    return {
      question_id: String(row.question_id), branch: String(row.branch), phase: row.phase as SeatQuestion["phase"],
      phase_id: String(row.phase_id), seat_id: String(row.seat), base_node_hash: String(row.base_hash),
      question: json(row, "content"), opened_at: String(row.opened_at),
      answers: this.#store.rows("SELECT * FROM gm_question_answers WHERE question_id=? ORDER BY sequence", String(row.question_id))
        .map(answer => {
          const inputs = this.#store.rows("SELECT phase_id,received_at FROM gm_answer_inputs WHERE sequence=? ORDER BY received_at", Number(answer.sequence))
            .map(x => ({ phase_id: String(x.phase_id), received_at: String(x.received_at) }));
          return { ...json<SeatQuestionResolution>(answer, "content"), sequence: Number(answer.sequence),
            answered_at: String(answer.answered_at), ...(inputs.length ? { model_inputs: inputs } : {}) };
        }),
    };
  }

  askGm(token: string, question: SeatQuestionInput): SeatQuestion {
    let inserted = false;
    const result = this.#withSeat(token, binding => {
      const target = bindingAudience(binding);
      const content = canonicalizeJson(question);
      const id = "gm-question/" + digest([target.branch, target.seat, target.participant, question.request_id]);
      const prior = this.#store.row("SELECT * FROM gm_questions WHERE question_id=?", id);
      if (prior) {
        if (prior.content !== content) throw new RuntimeError("ERR_WORKFLOW");
        return this.#question(prior);
      }
      const phase = this.#mailWindow(target.branch);
      if (!phase || phase.id !== question.phase_id) throw new RuntimeError("ERR_STALE_ROUND");
      if (question.category === "budget" && phase.id.startsWith("consult/")) throw new RuntimeError("ERR_SCOPE");
      if ((question.category === "budget") !== Boolean(question.budget)) throw new RuntimeError("ERR_INVALID_INPUT");
      const published = question.budget ? this.#publishedNode(target) : undefined;
      if (question.budget && (!published || !this.#budgetProposer(published, target.seat))) throw new RuntimeError("ERR_SCOPE");
      const reference = question.message_id ? this.#communication.get(target, question.message_id, false) : undefined;
      this.#store.ensureGmQuestionArrivals();
      this.#store.run("INSERT INTO gm_questions VALUES(?,?,?,?,?,?,?,?,?)", id, target.branch, phase.id, phase.phase,
        target.seat, target.participant, reference?.base_node_hash ?? phase.base, content, this.#now());
      this.#store.run("INSERT INTO gm_question_arrivals(question_id) VALUES(?)", id);
      inserted = true;
      return this.#question(this.#store.row("SELECT * FROM gm_questions WHERE question_id=?", id)!);
    });
    if (inserted) this.#notifyWaiters();
    return result;
  }

  #budgetProposer(head: TimelineNode, seat: Id) {
    const actor = actorFromSeat(head, seat);
    if (actor && representedGrants(head, actor.id)
      .some(grant => grant.permissions.includes("propose") && !grant.matter && grant.jurisdiction === actor.jurisdiction)) {
      const country = head.snapshot.politics?.jurisdictions[actor.jurisdiction]?.country;
      if (country) return { country, proposer: actor.id };
    }
    const office = politicalSeats(head).find(item => item.seat.seat_id === seat);
    const term = office && head.snapshot.government?.countries[office.country]?.appointments[office.appointment];
    if (term?.kind === "acting" && !term.powers?.includes("propose")) return;
    const powers = office && head.snapshot.government?.countries[office.country]?.powers;
    if (office && powers && Object.values(powers).some(power => power.node === office.office && power.role === "propose" &&
      power.subject === "fiscal-legislation" && (!power.from || power.from <= head.sim_date) && (!power.until || power.until > head.sim_date))) {
      return { country: office.country };
    }
  }

  stageBudgetProposal(host: string, id: Id, agenda: { matter_id: Id; jurisdiction: Id; deadline: string;
    steps: import("@worldsim/core").VoteRule[]; signers: Id[] }) {
    return this.#store.transaction(() => {
      this.#host(host);
      const row = this.#store.row("SELECT * FROM gm_questions WHERE question_id=?", id);
      if (!row) throw new RuntimeError("ERR_SCOPE");
      const question = this.#question(row);
      const head = this.#mustHead(question.branch);
      const proposer = this.#budgetProposer(head, question.seat_id);
      const binding = this.#communication.binding(question.branch, question.seat_id);
      if (!question.question.budget || !proposer || !binding || !this.#liveBinding(binding) ||
        bindingAudience(binding).participant !== row.participant || !this.#store.hasAncestor(head.node_hash, question.base_node_hash) ||
        head.snapshot.politics?.jurisdictions[agenda.jurisdiction]?.country !== proposer.country) throw new RuntimeError("ERR_SCOPE");
      const { title, monthly_ceiling } = question.question.budget;
      return this.#government.save({ branch: question.branch }, {
        country: proposer.country, date: head.sim_date, mode: "procedure", reason: title,
        evidence: { status: "verified", source: id }, operations: [], political: [{ kind: "open_matter", matter: {
          id: agenda.matter_id, jurisdiction: agenda.jurisdiction, deadline: agenda.deadline, steps: agenda.steps,
          signers: agenda.signers, title, text: question.question.text, kind: "budget",
          budget_authority: "standing_budget", budget: monthly_ceiling,
          ...(proposer.proposer ? { proposer: proposer.proposer } : {}),
        } }],
      }, this.#now());
    });
  }

  #questionsForAudience({ branch, seat, participant }: Audience, after: number, phaseId?: Id): SeatQuestion[] {
    return this.#store.rows(`SELECT q.* FROM gm_questions q WHERE q.branch=? AND q.seat=? AND q.participant=?
      AND (? IS NULL OR q.phase_id=?)
      AND (?=0 OR EXISTS(SELECT 1 FROM gm_question_answers a WHERE a.question_id=q.question_id AND a.sequence>?))
      ORDER BY q.opened_at, q.question_id`, branch, seat, participant, phaseId ?? null, phaseId ?? null, after, after)
      .map(row => this.#question(row));
  }

  seatQuestions(token: string, after = 0, phaseId?: Id): SeatQuestion[] {
    return this.#withSeat(token, binding => this.#questionsForAudience(bindingAudience(binding), after, phaseId));
  }

  consultationContext(token: string) {
    return this.#withSeat(token, binding => {
      const audience = bindingAudience(binding);
      const { branch, seat, participant } = audience;
      const activities = this.#store.rows(`SELECT s.submission_json FROM activity_submissions s
        JOIN activity_rounds a USING(activity_round_id) WHERE a.branch=? AND s.seat=? AND s.participant=?
        AND a.state!='void' ORDER BY a.rowid DESC LIMIT 2`, branch, seat, participant)
        .map(row => {
          const { turn, items, summary } = json<ActivitySubmission>(row, "submission_json");
          return { turn, summary, items: items.map(({ item_id, kind, title, detail }) =>
            ({ item_id, kind, title, detail: detail.slice(0, 1800) })) };
        });
      const letters = this.#store.rows(`SELECT sequence,message_id,sender_seat,recipient_seat,reply_to,phase_id,
        substr(body,1,1600) AS text,handled_at IS NOT NULL AS handled FROM seat_letters WHERE branch=? AND
        ((sender_seat=? AND sender_participant=?) OR (recipient_seat=? AND recipient_participant=?))
        ORDER BY sequence DESC LIMIT 16`, branch, seat, participant, seat, participant).reverse();
      const questions = this.#store.rows(`SELECT q.* FROM gm_questions q WHERE q.branch=? AND q.seat=? AND q.participant=?
        ORDER BY COALESCE((SELECT MAX(answered_at) FROM gm_question_answers a WHERE a.question_id=q.question_id),q.opened_at)
        DESC,q.rowid DESC LIMIT 12`, branch, seat, participant).reverse().map(row => this.#question(row));
      const materials = this.#currentMessages(audience).flatMap(message =>
        message.payload.note && ["activity", "narrative", "handover", "correction", "government", "authority"].includes(message.kind)
          ? [{ message_id: message.message_id, kind: message.kind, note: message.payload.note }] : []).slice(-5);
      return { activities, letters, questions, ...(materials.length ? { materials } : {}) };
    });
  }

  confirmAnswers(token: string, phaseId: Id, sequences: readonly number[]) {
    return this.#withSeat(token, binding => {
      const { branch, seat, participant } = bindingAudience(binding);
      if (!this.#store.row(`SELECT 1 FROM political_mail WHERE branch=? AND phase_id=?
        UNION ALL SELECT 1 FROM activity_rounds WHERE branch=? AND activity_round_id=?
        UNION ALL SELECT 1 FROM rounds WHERE branch=? AND round_id=?`, branch, phaseId, branch, phaseId, branch, phaseId))
        throw new RuntimeError("ERR_SCOPE");
      for (const sequence of sequences) {
        if (!this.#store.row(`SELECT 1 FROM gm_question_answers JOIN gm_questions USING(question_id)
          WHERE sequence=? AND branch=? AND seat=? AND participant=?`, sequence, branch, seat, participant)) throw new RuntimeError("ERR_SCOPE");
        this.#store.run("INSERT OR IGNORE INTO gm_answer_inputs VALUES(?,?,?)", sequence, phaseId, this.#now());
      }
      return { phase_id: phaseId, sequences };
    });
  }

  waitForGmAnswer(token: string, options: { phase_id: Id; question_id: Id; after: number; timeout_ms: number; signal?: AbortSignal | undefined }) {
    return this.#waitWithTrigger<SeatQuestion | null>(() => { this.#binding(token); },
      { ...options, event_only: true }, (start, timeout) => {
        if (this.#closed) return { result: null };
        const { branch, seat, participant } = bindingAudience(this.#binding(token));
        const row = this.#store.row("SELECT * FROM gm_questions WHERE question_id=? AND branch=? AND seat=? AND participant=?",
          options.question_id, branch, seat, participant);
        if (!row) throw new RuntimeError("ERR_SCOPE");
        const window = this.#mailWindow(branch);
        if (window?.id !== options.phase_id) return { result: null };
        const question = this.#question(row);
        if (question.answers.some(answer => answer.sequence > options.after)) return { result: question };
        if (Date.now() - start >= timeout) return { result: null };
        return { deadlineMs: Date.parse(window.deadline) };
      });
  }

  // 议事已开始时，主持仍可能在补答同回合活动动议。只联接其原活动轮。
  #consultedActivity(branch: Id, phaseId: Id): Id | null {
    if (!phaseId.startsWith("consult/")) return null;
    const row = this.#store.row(`SELECT a.activity_round_id FROM political_mail p JOIN activity_rounds a
      ON a.branch=p.branch AND a.turn=p.turn WHERE p.branch=? AND p.phase_id=? AND a.state='closed'
      ORDER BY a.rowid DESC LIMIT 1`, branch, phaseId);
    return row ? String(row.activity_round_id) : null;
  }

  seatModelInbox(token: string, phaseId: Id, after: number) {
    return this.#withSeat(token, binding => {
      const audience = bindingAudience(binding);
      const active = this.#mailWindow(audience.branch)?.id === phaseId;
      const earlier = active && this.#consultedActivity(audience.branch, phaseId);
      const phases = earlier ? [earlier, phaseId] : [phaseId];
      return {
        pending: this.#communication.letters(audience, 0, true),
        questions: active ? phases.flatMap(id => this.#questionsForAudience(audience, after, id))
          .filter(question => question.answers.some(answer => answer.sequence > after)) : [],
      };
    });
  }

  gmAnswerTiming(host: string, branch: Id) {
    return this.gmQuestions(host, branch).map(q => {
      const submitted = q.phase === "activity" && this.#store.row(
        "SELECT submitted_at FROM activity_submissions WHERE activity_round_id=? AND seat=?", q.phase_id, q.seat_id);
      const at = submitted ? String(submitted.submitted_at) : null;
      return { question_id: q.question_id, seat: q.seat_id, phase: q.phase, opened_at: q.opened_at,
        submitted_at: at, answers: q.answers.map(a => {
          const first = a.model_inputs?.[0]?.received_at ?? null;
          return { answered_at: a.answered_at, first_confirmed: first,
            before_activity_submission: at && first ? first < at : null };
        }) };
    });
  }

  gmQuestions(host: string, branch: Id): SeatQuestion[] {
    this.#host(host);
    this.#mustHead(branch);
    return this.#store.rows("SELECT * FROM gm_questions WHERE branch=? ORDER BY opened_at, question_id", branch)
      .map(row => this.#question(row));
  }

  resolveGmQuestion(host: string, id: Id, resolution: SeatQuestionResolution): SeatQuestion {
    const result = this.#store.transaction(() => {
      this.#host(host);
      const row = this.#store.row("SELECT * FROM gm_questions WHERE question_id=?", id);
      if (!row) throw new RuntimeError("ERR_SCOPE");
      const content = canonicalizeJson(resolution);
      const prior = this.#store.row("SELECT content FROM gm_question_answers WHERE question_id=? AND request_id=?", id, resolution.request_id);
      if (prior) {
        if (prior.content !== content) throw new RuntimeError("ERR_WORKFLOW");
        return this.#question(row);
      }
      if (resolution.source && (resolution.source.date > this.#mustHead(String(row.branch)).sim_date ||
        (resolution.source.revisit && resolution.source.revisit < resolution.source.date))) throw new RuntimeError("ERR_INVALID_INPUT");
      if (resolution.disposition === "forwarded") {
        const draft = this.#store.row("SELECT 1 AS present FROM delivery_drafts WHERE draft_id=? AND branch=? AND seat=? AND participant=?",
          resolution.draft_id ?? "", String(row.branch), String(row.seat), String(row.participant));
        if (!draft) throw new RuntimeError("ERR_SCOPE");
      } else if (resolution.draft_id) throw new RuntimeError("ERR_INVALID_INPUT");
      this.#store.run("INSERT INTO gm_question_answers(question_id,request_id,content,answered_at) VALUES(?,?,?,?)",
        id, resolution.request_id, content, this.#now());
      return this.#question(row);
    });
    this.#notifyWaiters();
    return result;
  }

  seatLetterStatus(token: string) {
    return this.#withSeat(token, binding => this.#letterStatus(bindingAudience(binding)));
  }

  #letterStatus({ branch, seat }: Audience) {
      const recipients = this.#store.settings(branch).seats.flatMap(row => {
        const target = row.seat_id !== seat && this.#communication.binding(branch, row.seat_id);
        return target && this.#liveBinding(target) ? [row.seat_id] : [];
      });
      return { window: this.#mailWindow(branch) ?? null, recipients };
  }

  #agreementAuthority(node: TimelineNode, seat: Id, country: Id, terms?: TradeAgreementTerms) {
    return treatyAuthority(node,this.#store.settings(node),seat,country,terms);
  }

  #checkAgreement(head: TimelineNode, branch: Id, parties: {seat:Id;country:Id}[], terms:TradeAgreementTerms) {
    const previous = terms.replaces ? this.#effectiveTradeAgreements(head,branch).find(r=>r.agreement_id === terms.replaces) : undefined;
    if (previous && (!previous.signatures?.length || !parties.every(p=>previous.signatures?.some(s=>
        s.country === p.country && s.seat === p.seat)))) throw new RuntimeError("ERR_SCOPE");
    const { first,months } = this.#economicWindow(head);
    checkAgreement(head.snapshot,terms,nextEconomicMonth(head.snapshot)+(first ?? months+1)-1,previous);
  }

  proposeTradeAgreement(token: string, requestId: Id, recipient: Id, terms: TradeAgreementTerms) {
    return this.#withSeat(token, binding => {
      const proposer = bindingAudience(binding);
      requireId(requestId);
      if (!agreementTermsSchema.safeParse(terms).success) throw new RuntimeError("ERR_INVALID_INPUT");
      const other = this.#communication.binding(proposer.branch, recipient);
      if (!other || !this.#liveBinding(other) || recipient === proposer.seat) throw new RuntimeError("ERR_SCOPE");
      const head = this.#mustHead(proposer.branch);
      const published = this.#publishedNode(proposer);
      const [from,to] = terms.countries;
      if (!published || !this.#agreementAuthority(published,proposer.seat,from,terms) ||
        !this.#agreementAuthority(head,proposer.seat,from,terms) || !this.#agreementAuthority(head,recipient,to)) {
        throw new RuntimeError("ERR_SCOPE");
      }
      const month = nextEconomicMonth(published.snapshot);
      const agreementId = "agreement/" + digest([proposer.branch, proposer.participant, requestId]);
      const parties = [
        { seat: proposer.seat, participant: proposer.participant, country: from },
        { seat: recipient, participant: bindingAudience(other).participant, country: to },
      ];
      const content = canonicalizeJson(terms);
      const audience = canonicalizeJson(parties);
      const existing = this.#store.row("SELECT * FROM trade_agreements WHERE agreement_id=?", agreementId);
      if (existing) {
        if (existing.terms !== content || existing.parties !== audience) throw new RuntimeError("ERR_WORKFLOW");
        return partyEntry(agreementEntry(existing, month));
      }
      const phase = this.#mailWindow(proposer.branch);
      if (!phase || phase.id.startsWith("consult/") || phase.base !== head.node_hash) throw new RuntimeError("ERR_STALE_ROUND");
      this.#checkAgreement(head,proposer.branch,parties,terms);
      this.#store.run("INSERT INTO trade_agreements VALUES(?,?,?,?,?,?,'[]',NULL)", agreementId, proposer.branch,
        phase.id, phase.base, audience, content);
      return partyEntry(agreementEntry(this.#store.row("SELECT * FROM trade_agreements WHERE agreement_id=?", agreementId)!, month));
    });
  }

  #currentSignatures(head:TimelineNode, entry:ReturnType<typeof agreementEntry>) {
    return entry.parties.flatMap(p=>{
      const binding = this.#communication.binding(entry.branch,p.seat);
      if (!binding || !this.#liveBinding(binding) || bindingAudience(binding).participant !== p.participant) return [];
      const authority = this.#agreementAuthority(head,p.seat,p.country,entry.terms);
      const signed = authority && entry.approvals.find(a=>sameAuthority(a,authority) && a.epoch === binding.session_epoch);
      return signed ? [signed] : [];
    });
  }

  tradeAgreements(token: string, branch: Id, hash?: string) {
    return this.#store.transaction(() => {
      const role = this.credentialRole(token);
      const audience = role === "seat" ? bindingAudience(this.#branchBinding(token, branch)) : undefined;
      const head = this.#mustHead(branch);
      const node = hash ? this.#ledgerContext(token,branch,hash).node : audience ? this.#publishedNode(audience) : head;
      if (!node) return [];
      const current = node.node_hash === head.node_hash;
      const month = nextEconomicMonth(node.snapshot);
      const mayRead = (s:{seat:Id;country:Id;office?:Id}) => {
        if (!audience || s.seat !== audience.seat) return false;
        const now = this.#agreementAuthority(head,s.seat,s.country);
        return !!now && (!s.office || s.office === now.office) && !!this.#agreementAuthority(node,s.seat,s.country);
      };
      const live = current ? enactedAgreements(this.#store,head,branch,true) :
        readHandover(this.#store,node)?.agreements ?? node.snapshot.trade_agreements ?? [];
      const entries = this.#store.rows("SELECT * FROM trade_agreements WHERE branch=? ORDER BY agreement_id",branch)
        .map(row=>agreementEntry(row,month));
      const written = new Map(entries.map(e=>[e.agreement_id,e]));
      const settled = live.flatMap(row=>{
        const signed = written.get(row.agreement_id);
        const privileged = role === "host" || !!row.signatures?.some(mayRead) || (!row.signatures && !!signed &&
          signed.parties.some(p=>p.participant === audience?.participant && mayRead(p)));
        const view = treatyView(row,month,privileged);
        return view ? [{...(role === "host" && signed),...view}] : [];
      });
      // 草案不随分叉或继任转交，不向第三席公布已签人数。
      const drafts = current && role !== "spectator" ? entries.filter(e=>!e.signed_at && e.terms.through_month >= month &&
        (e.terms.replaces ? live.some(r=>r.agreement_id === e.terms.replaces) : e.terms.from_month >= month) &&
        this.#store.hasAncestor(head.node_hash,e.base_node_hash) &&
        (role === "host" || e.parties.some(p=>p.participant === audience?.participant && mayRead(p))))
        .map(e=>{
          const approvals = this.#currentSignatures(head,e);
          const current = {...e,approvals,status:approvals.length === 2 ? "awaiting_gm" : "awaiting_parties"};
          if (role === "host") return current;
          const party = e.parties.find(p=>p.seat === audience!.seat);
          return {...partyEntry(current),can_sign:!!party && !approvals.some(s=>s.seat === party.seat) &&
            !!this.#mailWindow(branch) && !this.#politicalWindow(branch) &&
            !!this.#agreementAuthority(head,party.seat,party.country,e.terms)};
        }) : [];
      return [...settled,...drafts];
    });
  }

  signTradeAgreement(token: string, id: Id) {
    return this.#withSeat(token, binding => {
      const target = bindingAudience(binding);
      const row = this.#store.row("SELECT * FROM trade_agreements WHERE agreement_id=? AND branch=?", id, target.branch);
      if (!row) throw new RuntimeError("ERR_SCOPE");
      const head = this.#mustHead(target.branch);
      const published = this.#publishedNode(target);
      const month = published && nextEconomicMonth(published.snapshot);
      const entry = agreementEntry(row,month);
      const party = entry.parties.find(p => p.seat === target.seat && p.participant === target.participant);
      const signature = party && published && this.#agreementAuthority(published,party.seat,party.country,entry.terms);
      const current = party && this.#agreementAuthority(head,party.seat,party.country,entry.terms);
      if (!signature || !current || !sameAuthority(signature,current)) throw new RuntimeError("ERR_SCOPE");
      if (!this.#store.hasAncestor(head.node_hash,entry.base_node_hash)) throw new RuntimeError("ERR_STALE_ROUND");
      if (entry.signed_at || entry.approvals.some(a=>sameAuthority(a,current) && a.epoch === binding.session_epoch)) return partyEntry(entry);
      if (this.#politicalWindow(target.branch) || !this.#mailWindow(target.branch)) throw new RuntimeError("ERR_STALE_ROUND");
      this.#checkAgreement(head,target.branch,entry.parties,entry.terms);
      const approvals = [...entry.approvals.filter(a=>a.country !== current.country),{
        ...current, epoch:Number(binding.session_epoch),at:this.#now(),
      }];
      this.#store.run("UPDATE trade_agreements SET approvals=? WHERE agreement_id=?", canonicalizeJson(approvals), id);
      return partyEntry(agreementEntry({ ...row, approvals: canonicalizeJson(approvals) }, month));
    });
  }

  approveTradeAgreement(host: string, id: Id) {
    return this.#store.transaction(() => {
      this.#host(host);
      const row = this.#store.row("SELECT * FROM trade_agreements WHERE agreement_id=?", id);
      if (!row) throw new RuntimeError("ERR_SCOPE");
      const head = this.#mustHead(String(row.branch));
      const month = nextEconomicMonth(head.snapshot);
      const entry = agreementEntry(row, month);
      if (entry.signed_at) return entry;
      if (this.#store.currentRound(entry.branch)?.frozen_at || !this.#store.hasAncestor(head.node_hash,entry.base_node_hash) ||
        this.#currentSignatures(head,entry).length !== 2) throw new RuntimeError("ERR_REVIEW_REQUIRED");
      this.#checkAgreement(head,entry.branch,entry.parties,entry.terms);
      const signed_at = this.#now();
      this.#store.run("UPDATE trade_agreements SET signed_at=? WHERE agreement_id=?", signed_at, id);
      this.#store.run("INSERT INTO trade_enactments VALUES(?,?)", id, head.node_hash);
      return agreementEntry({ ...row, signed_at }, month);
    });
  }

  #effectiveTradeAgreements(head: TimelineNode, branch: Id): EffectiveTradeAgreement[] {
    return enactedAgreements(this.#store,head,branch);
  }

  seatCapabilities(token: string): SeatCapabilities {
    return this.#withSeat(token, binding => {
      const target = bindingAudience(binding);
      const messages = this.#effectivePayloads(target);
      const packets = this.#briefingAccess(binding);
      const latest = packets[0];
      const viewNames = latest?.scope.allowed_query_views.filter(view => view === "capacity" ||
        (view === "map" ? Boolean(latest.packet.map) : view === "intel" || Object.hasOwn(latest.packet.views, view))) ?? [];
      const economy = viewNames.some(view => ["accounts", "sna", "map", "capacity"].includes(view));
      const view = latest && economy ? economyAccess(latest.node.snapshot, "seat", latest.scope, latest.packet) : undefined;
      const availableMarkets = view && latest ? Object.values(latest.node.snapshot.market_zones).filter(m => view.market(m.id)) : [];
      const countries = new Set([...availableMarkets.map(m => m.country_id), ...view?.actors.map(actor => actor.country_id) ?? []]);
      const { window, recipients } = this.#letterStatus(target);
      const published = window ? this.#publishedNode(target) : undefined;
      const round = this.#store.currentRound(target.branch);
      const notice = round && this.#notice(binding, String(round.round_id));
      const accepts = Boolean(notice && window?.phase === "decision" && window.id === notice.round_id);
      let transport = false;
      let transportNetwork = false;
      try {
        const data = this.#transportSeatContext(token, target.branch);
        transportNetwork = data.scope.allowed_query_views.includes("logistics");
        transport = transportNetwork || data.scope.allowed_query_views.includes("map");
      } catch (error) {
        if (!(error instanceof RuntimeError) || error.code !== "ERR_SCOPE") throw error;
      }
      return {
        window, views: viewNames, economy, countries: [...countries].sort(), markets: availableMarkets.map(m => m.id).sort(),
        transport, transport_network: transportNetwork, government: messages.some(m => m.payload.government || m.payload.packet?.government),
        ...(notice?.payload.packet?.organization && { organization: true }),
        politics: messages.some(m => m.payload.political), offers: Boolean(notice), preflight: accepts,
        activity: Boolean(this.#activityStatus(binding, target.branch).briefing),
        budget_proposal: Boolean(published && this.#budgetProposer(published, target.seat)),
        trade_agreements: Boolean(this.#store.rows("SELECT parties FROM trade_agreements WHERE branch=?", target.branch).some(row =>
          json<{ seat: Id; participant: Id }[]>(row, "parties").some(p => p.seat === target.seat && p.participant === target.participant)) ||
          latest?.packet.views.mandates?.some(
          ({ value }) => (value as { action?: Id }).action === "ratify_trade_agreement")),
        node_hash: latest?.packet.base_node_hash ?? null, known_nodes: [...new Set(packets.map(p => p.packet.base_node_hash))],
        receipt_nodes: [...new Set(messages.flatMap(m => m.payload.receipt ? [m.payload.receipt.node_hash] : []))],
        contacts: window ? recipients : [],
        formal_contacts: accepts ? recipients.filter(id => {
          const other = this.#communication.binding(target.branch, id);
          return Boolean(other && this.#notice(other, window!.id));
        }) : [],
      };
    });
  }

  seatPublicActivity(token: string, branch: Id, market?: Id, marketOnly = false) {
    const { round, briefing } = this.seatActivityStatus(token, branch);
    if (!round || !briefing) throw new RuntimeError("ERR_SCOPE");
    const { markets, ...overview } = briefing.public_overview;
    const selected = market === undefined ? markets : markets.filter(item => item.id === market);
    if (!selected.length && market !== undefined) throw new RuntimeError("ERR_SCOPE");
    return { base_node_hash: briefing.base_node_hash, sim_date: briefing.sim_date, deadline: round.deadline,
      ...(market !== undefined && marketOnly ? {} : overview), markets: selected };
  }

  preflightDecision(token: string, base: string, proposed: Record<string, unknown>) {
    return this.#withSeat(token, binding => {
      const branch = String(binding.branch);
      const window = this.#mailWindow(branch);
      const packet = window?.phase === "decision" ? this.#notice(binding, window.id)?.payload.packet : undefined;
      if (!packet) throw new RuntimeError("ERR_SCOPE");
      if (packet.base_node_hash !== base) return { status: "invalid_fields",
        issues: [{ field: "base_node_hash", issue: "请使用本轮实发行动简报的节点哈希" }] };
      const parsed = decisionCommandSchema.safeParse(proposed);
      if (!parsed.success) return { base_node_hash: base, status: "invalid_fields",
        issues: parsed.error.issues.map(issue => ({ field: issue.path.join("."), issue: issue.message })) };
      const command: StructuredDecisionCommand = parsed.data;
      const action = structuredCommandAction(command);
      const actionGrants = (packet.views.mandates ?? []).filter(row => {
        const grant = row.value as { action?: string; principal_id?: string; target?: string };
        return grant.action === action && (!["record_support","record_outreach","political_commitment"].includes(action) ||
          grant.principal_id === grant.target);
      });
      const targetGrants = actionGrants.filter(row => (row.value as { target?: string }).target === command.target_id);
      const grants = targetGrants.filter(row => !command.mandate_id || command.mandate_id === row.id);
      if (!grants.length) return {
        status: "unpermitted_action", issues: [{
          field: !actionGrants.length ? "op_type" : !targetGrants.length ? "target_id" : "mandate_id",
          issue: "条款未匹配本席实发授权。请从该动作的授权选择目标和授权编号",
        }],
        available_grants: actionGrants.slice(0, 20).map(row => ({ mandate_id: row.id, target_id: (row.value as { target: string }).target })),
      };
      const knownAccounts = packet.views.accounts ?? [];
      const parties = command.op_type === "TransferMoney" || command.op_type === "TransferInventory" ||
        command.op_type === "ReserveCommitment" || command.op_type === "PayCommitment" || command.op_type === "ReleaseCommitment"
        ? [command.payload.recipient] : [];
      const hiddenSource = parties.length > 0 && !knownAccounts.some(row => row.id === command.target_id);
      if (hiddenSource && !packet.political_identity) return { status: "unpermitted_action",
        issues: [{ field: "target_id", issue: "付款或发货账户未出现在本席实发账目中" }] };
      const currencies = new Set(knownAccounts.flatMap(({ value }) => {
        const account = value as { currency?: string };
        return account.currency ? [account.currency] : [];
      }));
      const issues = structuredFieldIssues(command);
      if (command.op_type === "RecordSupport") {
        if (!receivedPosition(packet, command.payload, command.target_id)) {
          issues.push({ field: "payload.responds_to", issue: "请引用实收的其他主体同议题、同对象正式立场" });
        }
        if (command.payload.contribute && command.payload.stance !== "support") {
          issues.push({ field: "payload.contribute", issue: "只有正式支持可以声明愿意投入资源" });
        }
      }
      if (command.op_type === "RecordOutreach") {
        const p = command.payload;
        const resources = packet.support?.resources?.filter(row => row.subject === command.target_id) ?? [];
        const matched = resources.find(row => row.id === p.channel && row.kind !== "hours" &&
          resources.some(crew => crew.id === p.crew && crew.kind === "hours" && crew.month === row.month));
        if (!matched) issues.push({ field: "payload.channel", issue: "本期未获发匹配的渠道和同期工时资料" });
        if (!p.position && (matched?.requires_position || resources.some(r => r.id === p.crew && r.requires_position))) {
          issues.push({ field: "payload.position", issue: "请引用主体明确愿意投入的正式支持编号" });
        }
        if (matched?.kind === "print" && (!p.payment_request || !p.service_record)) {
          issues.push({ field: "payload.payment_request", issue: "印刷活动须提交实付和服务凭据" });
        }
        if (p.unique > p.contacts) issues.push({ field: "payload.unique", issue: "实际人数不能超过人次" });
      }
      if ("commitment_id" in command.payload) {
        const { commitment_terms: terms, maximum } = grants[0]!.value as { commitment_terms?: Record<string, unknown>; maximum?: number };
        const p: Record<string, unknown> = command.payload;
        if (!terms || Object.entries(terms).some(([key, value]) => key in p && p[key] !== value) ||
          (command.currency && command.currency !== p.currency) || (maximum !== undefined && command.payload.qty > maximum)) {
          issues.push({ field: "payload", issue: "申请与实发出资条款或额度不符" });
        }
      }
      if (command.currency && !currencies.has(command.currency) &&
        !Object.values(packet.map?.markets ?? {}).some(m => m.currency === command.currency)) {
        issues.push({ field: "currency", issue: "币种未出现在本席实发市场和账目中" });
      }
      const goods = new Set(Object.values(packet.map?.markets ?? {}).flatMap(m => Object.keys(m.prices ?? {})));
      const chosenGood = command.op_type === "TransferInventory" ? command.payload.good :
        command.op_type === "UpdateBudgetLine" ? command.payload.good_id : undefined;
      const commodityKeys = command.op_type === "SetTariff" ? Object.keys(command.payload.goods ?? {}) :
        command.op_type === "SetTaxRates" ? Object.keys(command.payload.sales_tax_by_good ?? {}) :
        command.op_type === "SetMarketDecree" ? [...Object.keys(command.payload.price_caps ?? {}), ...Object.keys(command.payload.ration_tiers ?? {}),
          ...Object.keys(command.payload.tax_code?.sales_tax_by_good ?? {})] : chosenGood ? [chosenGood] : [];
      if (commodityKeys.some(good => !goods.has(good) && !knownAccounts.some(({ value }) =>
        Object.hasOwn((value as { inventory?: object }).inventory ?? {}, good)))) {
        issues.push({ field: "payload", issue: "有商品编号未出现在本席实发市场和账目中" });
      }
      const knownUnit = chosenGood ? this.#measurements()?.good_units?.[chosenGood] : undefined;
      if (knownUnit && command.unit && knownUnit !== command.unit) issues.push({ field: "unit", issue: "单位与实发商品口径不符" });
      const currency = command.op_type === "SetMarketDecree" ? packet.map?.markets[command.target_id]?.currency :
        (knownAccounts.find(row => row.id === command.target_id)?.value as { currency?: Id } | undefined)?.currency ??
        (currencies.size === 1 ? [...currencies][0] : undefined);
      if (currency && command.currency && currency !== command.currency) issues.push({ field: "currency", issue: "币种与已知账目口径不符" });
      const funding = command.op_type === "UpdateBudgetLine" && command.payload.qty !== undefined && command.payload.max_price !== undefined
        ? { monthly_cap: command.payload.monthly_cap, qty_times_limit_price: command.payload.qty * command.payload.max_price,
          currency, quantity_basis: "engine_unit", price_basis: "per_engine_unit", periodicity: "monthly" } : undefined;
      if (funding && !Number.isFinite(funding.qty_times_limit_price)) issues.push({ field: "payload.qty", issue: "数量与限价的乘积超出数值范围" });
      const account = knownAccounts.find(row => row.id === command.target_id)?.value as { cash?: number; currency?: Id } | undefined;
      const warnings: string[] = [];
      if (hiddenSource) warnings.push("本席仅获发相应执行授权，未获发付款或发货账户的账目，余额和库存由正式结算核对。");
      let current:Record<string,unknown> | undefined;
      if (command.op_type === "UpdateBudgetLine") {
        const budget = this.#store.lookupNode(base)?.snapshot.state_economy?.[command.target_id]?.budget;
        const p = command.payload;
        if (budget && knownAccounts.some(row => row.id === budget.treasury_id)) {
          const matched = budget.lines.filter(line => line.kind === p.kind &&
            (!p.good_id || "good_id" in line && line.good_id === p.good_id));
          const line = matched.length === 1 ? matched[0] : undefined;
          if (line) current = {monthly_cap:line.monthly_cap,priority:line.priority,
            ...(line.kind === "social_transfer" && {per_capita_amount:line.per_capita_amount,max_l1_satisfaction:line.max_l1_satisfaction}),
            ...(line.cap_term && {cap_term:line.cap_term})};
          if (line?.cap_term || p.duration_months !== undefined && !line)
            issues.push({field:"payload.duration_months",issue:"请指定尚无临时上限的现有预算科目"});
          if (p.kind === "public_works" && p.monthly_cap > 0 &&
              (p.contractor_id === budget.treasury_id || !p.contractor_id && line?.kind !== "public_works"))
            issues.push({field:"payload.contractor_id",issue:"新增公共工程须有明确承包方，不能填国库本身"});
        }
        warnings.push("月度预算上限不会保证足额付款。只改上限不改变受益人和人均标准。临时上限写 duration_months，含首月。");
      }
      if (command.op_type === "SetPolicyRate" || command.op_type === "SetTaxRates") {
        // 只披露本席已经获发国库账目的国家、所申请的具体字段。赋值始终具有业务含义。
        const regime = this.#store.lookupNode(base)?.snapshot.state_economy?.[command.target_id];
        if (regime?.budget && knownAccounts.some(row => row.id === regime.budget!.treasury_id)) {
          const actual = command.op_type === "SetPolicyRate" ? regime.central_bank : regime.tax_code;
          current = Object.fromEntries(Object.keys(command.payload).map(key => [key,Reflect.get(actual,key) ?? null]));
        }
        if (Object.values(command.payload).includes(0)) warnings.push("零值会将相应政策改为零。维持现状请使用 maintain 并去掉 structured。");
      }
      if (funding && funding.qty_times_limit_price > funding.monthly_cap) {
        warnings.push("按限价买足目标数量的金额高于月度科目总上限。实际成交可能受资金或供给限制。");
      }
      if (parties.some(id => !knownAccounts.some(row => row.id === id))) {
        warnings.push("收方资料未在本席简报中公开，身份和收付条件由正式裁定核对。");
      }
      if ((command.op_type === "ReserveCommitment" || command.op_type === "TransferMoney") &&
        account && "spendable" in account && typeof account.spendable === "number" && command.payload.qty > account.spendable) {
        warnings.push("申请超过已知可处分余额，已有占用不得重复支用。");
      }
      if (command.op_type === "TransferMoney" && typeof account?.cash === "number" && command.payload.qty > account.cash) {
        warnings.push("请求超过本席实发时的现金余额。支付与融资由正式结算确定。");
      }
      return { base_node_hash: base, status: issues.length ? "invalid_fields" : "ready_for_review", command, issues,
        warnings, mandate_ids: grants.map(row => row.id), currency, good_unit: knownUnit, ...(current && { current }),
        ...(funding && Number.isFinite(funding.qty_times_limit_price) ? { funding } : {}) };
    });
  }

  seatLetters(token: string, after = 0, pending = false): SeatLetter[] {
    return this.#withSeat(token, binding => this.#communication.letters(bindingAudience(binding), after, pending));
  }

  readSeatLetter(token: string, id: Id, handle = false): SeatLetter {
    return this.#withSeat(token, binding => this.#communication.readLetter(bindingAudience(binding), id, handle));
  }

  sendSeatLetter(token: string, request: { request_id: Id; phase_id: Id; recipient: Id; text: string; reply_to?: Id | undefined }): SeatLetter {
    const message = this.#withSeat(token, binding => {
      const sender = bindingAudience(binding);
      requireId(request.request_id);
      requireId(request.recipient);
      const text = request.text.trim();
      if (!text || text.length > 8000 || request.recipient === sender.seat) throw new RuntimeError("ERR_INVALID_INPUT");
      const prior = this.#communication.priorLetter(sender, request.request_id, request.recipient, text, request.reply_to);
      if (prior.existing) return prior.existing;
      const phase = this.#mailWindow(sender.branch);
      if (!phase || phase.id !== request.phase_id) throw new RuntimeError("ERR_STALE_ROUND");
      const target = this.#communication.binding(sender.branch, request.recipient);
      if (!target || !this.#liveBinding(target)) throw new RuntimeError("ERR_SCOPE");
      return this.#communication.sendLetter(sender, bindingAudience(target), request.request_id, text, phase, request.reply_to);
    });
    this.#notifyWaiters();
    return message;
  }

  openRound(host: string, _branch: Id, _cutoff: string): RoundAnchor {
    this.#host(host);
    throw new RuntimeError("ERR_REVIEW_REQUIRED");
  }

  #notice(binding: Row, roundId: string): SeatMessage | undefined {
    const target = bindingAudience(binding);
    const scope = this.#communication.scope(target.seat, target.branch);
    const matches = this.#communication.known(target);
    const corrected = new Set(matches.map(({ message }) => message.payload.correction_of));
    const requiresInvitation = this.#store.row(`SELECT 1 AS present FROM delivery_drafts
      WHERE branch=? AND seat=? AND participant=? AND kind IN ('invitation','handover')`, target.branch, target.seat, target.participant);
    if (requiresInvitation && !matches.some(item => item.scope === scope &&
      (item.message.kind === "invitation" || item.message.kind === "handover"))) return undefined;
    const delivered = matches.find(item => item.scope === scope && item.message.kind === "briefing" && !corrected.has(item.message.message_id) &&
      item.message.round_id === roundId)?.message;
    if (!delivered) return undefined;
    const version = this.#store.row("SELECT binding_epoch FROM delivery_drafts WHERE draft_id=? AND version=?",
      delivered.draft_id, delivered.version);
    return version?.binding_epoch === binding.session_epoch ? delivered : undefined;
  }

  openIntake(host: string, roundId: Id, cutoff: string): RoundAnchor {
    const result = this.#store.transaction(() => {
      this.#host(host);
      const row = this.#store.row("SELECT * FROM round_preparations WHERE round_id=?", roundId);
      if (!row || (row.state !== "locked" && row.state !== "accepting") ||
        this.#mustHead(String(row.branch)).node_hash !== row.base_hash) throw new RuntimeError("ERR_STALE_ROUND");
      const plan = this.#preparation(row);
      const parsed = new Date(cutoff);
      if (!Number.isFinite(parsed.valueOf()) || !/Z$/.test(cutoff)) throw new RuntimeError("ERR_INVALID_INPUT");
      const deadline = parsed.toISOString();
      if (row.state === "accepting") {
        const previous = this.#store.row("SELECT previous_deadline FROM phase_cutoffs WHERE phase_id=?", roundId)?.previous_deadline;
        const live = this.#store.currentRound(plan.branch)?.deadline;
        if (live === undefined || (previous ?? live) !== deadline) throw new RuntimeError("ERR_WORKFLOW");
        return anchor({ ...row, turn: plan.turn });
      }
      if (deadline <= this.#now()) throw new RuntimeError("ERR_WORKFLOW");
      const missing: Id[] = [];
      const notices: SeatMessage[] = [];
      for (const seat of plan.seats) {
        const binding = this.#communication.binding(plan.branch, seat);
        const message = binding && this.#liveBinding(binding) ? this.#notice(binding, roundId) : undefined;
        if (message) notices.push(message);
        else missing.push(seat);
      }
      if (missing.length) throw new RuntimeError("ERR_UNDELIVERED", missing.join("、"));
      this.#store.run("INSERT INTO rounds VALUES(?,?,?,?,?,?,NULL)", roundId, plan.branch, plan.base_node_hash,
        Number(row.epoch), plan.turn, deadline);
      for (const notice of notices) {
        this.#store.run("INSERT INTO briefings VALUES(?,?,?,?)", roundId, notice.seat_id,
          canonicalizeJson(notice.payload.packet), notice.sent_at);
      }
      this.#store.run("UPDATE round_preparations SET state='accepting' WHERE round_id=?", roundId);
      return anchor({ ...row, turn: plan.turn });
    });
    this.#notifyWaiters();
    return result;
  }

  #readBriefing(binding: Row): BriefingPacket {
    const packet = this.#latestBriefing(binding, String(binding.branch));
    if (!packet) throw new RuntimeError("ERR_SCOPE");
    return packet;
  }

  getBriefing(token: string): BriefingPacket {
    return this.#withSeat(token, binding => this.#readBriefing(binding));
  }

  offer(token: string, requestId: Id, recipient: Id, proposal: string): FormalOffer {
    return this.#withSeat(token, binding => {
      requireId(requestId);
      const sender = String(binding.seat);
      const roundId = String(this.#receiving(String(binding.branch)).round_id);
      if (!this.#notice(binding, roundId)) throw new RuntimeError("ERR_SCOPE");
      const offerId = digest([roundId, sender, requestId]);
      const other = this.#communication.binding(String(binding.branch), recipient);
      if (sender === recipient || !other || !this.#notice(other, roundId)) {
        throw new RuntimeError("ERR_SCOPE");
      }
      if (typeof proposal !== "string" || !proposal.trim() || proposal.length > 8000) throw new RuntimeError("ERR_INVALID_INPUT");
      const prior = this.#store.row("SELECT * FROM formal_responses WHERE round_id=? AND offer_id=?", roundId, offerId);
      if (prior) {
        if (prior.sender !== sender || prior.recipient !== recipient || prior.proposal !== proposal) throw new RuntimeError("ERR_SCOPE");
        return formalOffer(prior);
      }
      this.#store.run("INSERT INTO formal_responses VALUES(?, ?, ?, ?, ?, NULL)", roundId, offerId, sender, recipient, proposal);
      return { offer_id: offerId, sender, recipient, proposal, response: null };
    });
  }

  respond(token: string, offerId: Id, response: "accepted" | "rejected"): FormalOffer {
    return this.#withSeat(token, binding => {
      if (response !== "accepted" && response !== "rejected") throw new RuntimeError("ERR_INVALID_INPUT");
      const roundId = String(this.#receiving(String(binding.branch)).round_id);
      if (!this.#notice(binding, roundId)) throw new RuntimeError("ERR_SCOPE");
      const offer = this.#store.row("SELECT * FROM formal_responses WHERE round_id=? AND offer_id=? AND recipient=?",
        roundId, offerId, String(binding.seat));
      if (!offer) throw new RuntimeError("ERR_SCOPE");
      if (offer.response !== null && offer.response !== response) throw new RuntimeError("ERR_WORKFLOW");
      if (offer.response === null) this.#store.run("UPDATE formal_responses SET response=? WHERE round_id=? AND offer_id=?",
        response, roundId, offerId);
      return formalOffer({ ...offer, response });
    });
  }

  getOffers(token: string): readonly FormalOffer[] {
    return this.#withSeat(token, binding => {
      const roundId = String(this.#round(String(binding.branch)).round_id);
      if (!this.#notice(binding, roundId)) throw new RuntimeError("ERR_SCOPE");
      return this.#store.rows(
        "SELECT * FROM formal_responses WHERE round_id=? AND (sender=? OR recipient=?) ORDER BY offer_id",
        roundId, String(binding.seat), String(binding.seat)).map(formalOffer);
    });
  }

  registerScenarioEvent(host: string, branch: Id, eventId: Id, event: ScenarioEvent): void {
    this.#store.transaction(() => {
      this.#host(host);
      requireId(eventId);
      const round = this.#receiving(branch);
      const roundId = String(round.round_id);
      if (!event || event.effective_tick !== round.turn) throw new RuntimeError("ERR_INVALID_INPUT");
      const window = this.#economicWindow(this.#mustHead(branch));
      if (event.apply_phase !== undefined && window.version === "dynamic-market-v2" &&
          window.first && window.first > 1 && event.economic_substep === undefined) {
        event = { ...event, economic_substep: window.first };
      }
      if ((event.apply_phase !== undefined && !["pre_stage1", "stage4_logistics", "post_stage6"].includes(event.apply_phase)) ||
          (event.economic_substep !== undefined && (event.apply_phase === undefined || !Number.isInteger(event.economic_substep) ||
            !window.first || event.economic_substep < window.first || event.economic_substep > window.months ||
            (window.version !== undefined && window.version !== "dynamic-market-v2")))) {
        throw new RuntimeError("ERR_INVALID_INPUT", "剧本事件时点超出本轮结算范围");
      }
      const canonical = canonicalizeJson(event);
      const prior = this.#store.row("SELECT event_json FROM scenario_events WHERE round_id=? AND event_id=?", roundId, eventId);
      if (prior) {
        if (prior.event_json !== canonical) throw new RuntimeError("ERR_WORKFLOW");
        return;
      }
      this.#store.run("INSERT INTO scenario_events VALUES(?, ?, ?)", roundId, eventId, canonical);
    });
  }

  queryView(token: string, view: QueryView, id?: Id): unknown {
    return this.#withSeat(token, binding => {
      const latest = this.#briefingAccess(binding)[0];
      if (!latest) throw new RuntimeError("ERR_SCOPE");
      const { packet, scope } = latest;
      if (!scope || !scope.allowed_query_views.includes(view)) throw new RuntimeError("ERR_SCOPE");
      if (view === "map") {
        if (!packet.map || id !== undefined) throw new RuntimeError("ERR_SCOPE");
        return this.#seatTransportMap(token, String(binding.branch), packet);
      }
      if (view === "capacity") throw new RuntimeError("ERR_INVALID_INPUT");
      let available = view === "intel"
        ? packet.intel.map(item => ({ id: item.channel_id, value: item })) : packet.views[view] ?? [];
      if (view === "logistics") {
        const transport = this.#transportSeatContext(token, String(binding.branch), packet.base_node_hash);
        const actors = new Set(transport.scope.owned_actor_ids);
        const visible = new Set(Object.values(transport.node.snapshot.transport_links).flatMap(link => link.in_transit
          .filter(batch => [batch.owner_id, batch.consignee_id, batch.shipper_id, batch.payer_id].some(actor => actors.has(actor)))
          .map(batch => batch.batch_id)));
        available = available.filter(item => visible.has(item.id));
      }
      if (id !== undefined) {
        const found = available.find(item => item.id === id);
        if (!found) throw new RuntimeError("ERR_SCOPE");
        return found.value;
      }
      return available;
    });
  }

  mapView(token: string, branch: Id): WorkbenchMap {
    try {
      return this.#store.transaction(() => {
        const role = this.credentialRole(token);
        if (role !== "seat") {
          const node = this.#mustHead(branch);
          const map = createMapProjection(node, role);
          const freight = projectFreight(node, { role });
          return freight ? { ...map, freight: { routes: freight.routes, ports: freight.ports } } : map;
        }
        const binding = this.#binding(token);
        if (binding.branch !== branch) throw new RuntimeError("ERR_SCOPE");
        const packet = this.#latestBriefing(binding, branch);
        if (!packet?.map) throw new RuntimeError("ERR_SCOPE");
        return this.#seatTransportMap(token, branch, packet);
      });
    } catch (error) {
      throw ErrorProjector.project(error);
    }
  }

  #latestBriefing(binding: Row, branch: Id): BriefingPacket | undefined {
    return this.#visibleBriefings(binding, branch)[0];
  }

  #visibleBriefings(binding: Row, _branch: Id): BriefingPacket[] {
    return this.#briefingAccess(binding).map(item => item.packet);
  }

  #briefingAccess(binding: Row) {
    const target = bindingAudience(binding);
    const settings = this.#store.settings(target.branch);
    const current = settings.scopes.find(item => item.seat_id === target.seat);
    const seat = settings.seats.find(item => item.seat_id === target.seat);
    if (!current || !seat) return [];
    const currentDigest = this.#communication.scope(target.seat, target.branch);
    const override = this.#store.transportOverride(target.branch, target.seat);
    const political = politicalSeats(this.#mustHead(target.branch)).find(item => item.seat.seat_id === target.seat);
    return this.#communication.transportPublications(target, false).flatMap(publication => {
      const packet = publication.message.payload.packet!;
      const node = this.#store.lookupNode(packet.base_node_hash);
      if (!node) return [];
      const issued = this.#store.settings({ ...node, branch: target.branch }).scopes.find(item => item.scope_id === packet.scope_id && item.seat_id === target.seat);
      if (!issued || !publication.scope && publication.legacyScope !== this.#communication.scopeAt(target.seat, node, issued) &&
        publication.legacyScope !== currentDigest) return [];
      const published = publication.scope ?? issued;
      const identity = packet.political_identity;
      const publishedGovernment = packet.government;
      const originalIdentityAllowed = !identity || (political?.office === identity.office &&
        political.appointment === identity.appointment && political.person === identity.person);
      const originalGovernmentAllowed = !publishedGovernment || (political?.country === publishedGovernment.country &&
        Object.keys(publishedGovernment.government.nodes ?? {}).every(id => political.visible_nodes.includes(id)));
      if (!override && originalIdentityAllowed && originalGovernmentAllowed &&
        publication.legacyScope === currentDigest && digest(published) === digest(issued)) {
        return [{ packet, scope: current, node }];
      }
      const transport = intersectVisibility(published, { ...current, ...override });
      const ledger = intersectVisibility(issued, current);
      const scope = { ...ledger, owned_actor_ids: ledger.owned_actor_ids.filter(id => transport.owned_actor_ids.includes(id)) };
      const ancestors = this.#briefingAncestors(node, scope);
      const projected = createBriefing({ branch: packet.branch, base_node_hash: packet.base_node_hash, turn: packet.turn },
        packet.deadline, ancestors, scope, seat);
      const filteredViews = Object.fromEntries(Object.entries(projected.views).flatMap(([name, entries]) => {
        const originallyIssued = packet.views[name as keyof BriefingPacket["views"]];
        return originallyIssued ? [[name, entries.filter(entry => originallyIssued.some(old => old.id === entry.id))]] : [];
      }));
      const { monetary, map, population } = projected;
      const intel = packet.intel.filter(entry => scope.intel_channels.some(channel => channel.channel_id === entry.channel_id));
      const transportIntel = intel.filter(entry => transport.intel_channels.some(channel => channel.channel_id === entry.channel_id));
      const allowedTransportMap = Boolean(map && packet.map && transport.allowed_query_views.includes("map"));
      const transportMap = allowedTransportMap
        ? createMapProjection(node, "seat", { scope: transport, intel: transportIntel, ancestors }) : undefined;
      const freight = packet.freight && scope.allowed_query_views.includes("logistics") && transport.allowed_query_views.includes("logistics")
        ? projectFreight(node, { role: "seat", scope: transport, intel: transportIntel, ancestors,
          showGeometry: allowedTransportMap, ...this.#freightHistory(node) }) : undefined;
      const historicalGovernment = publishedGovernment && node.snapshot.government?.countries[publishedGovernment.country];
      const government = publishedGovernment && historicalGovernment && political?.country === publishedGovernment.country ?
        { ...publishedGovernment, government: governmentProjection(historicalGovernment,
          political.visible_nodes.filter(id => Object.hasOwn(publishedGovernment.government.nodes ?? {}, id))) } : undefined;
      const support = packet.support && supportBriefing(node.snapshot, filteredViews, settings.months_per_turn ?? 3, packet.support);
      const narrowed: BriefingPacket = {
        ...(support && { support }),
        branch: packet.branch, base_node_hash: packet.base_node_hash, turn: packet.turn,
        ...(packet.round_id ? { round_id: packet.round_id } : {}),
        sim_date: packet.sim_date, ...(packet.settlement_date ? { settlement_date: packet.settlement_date } : {}),
        deadline: packet.deadline, seat_id: packet.seat_id, scope_id: packet.scope_id, briefing_id: packet.briefing_id,
        views: filteredViews,
        intel,
        ...(government ? { government } : {}),
        ...(identity && originalIdentityAllowed ? { political_identity: identity } : {}),
        ...(freight ? { freight } : {}),
        ...(monetary && packet.monetary ? { monetary: packet.monetary } : {}),
        ...(population && packet.population ? { population } : {}),
        ...(map && packet.map ? { map: { ...map, links: transportMap?.links ?? [],
          markets: Object.fromEntries(Object.entries(map.markets).filter(([id]) => Object.hasOwn(packet.map!.markets, id))) } } : {}),
      };
      return [{ packet: narrowed, scope, node }];
    }).sort((left, right) => right.packet.turn - left.packet.turn);
  }

  #branchBinding(token: string, branch: Id): Row {
    const binding = this.#binding(token);
    if (binding.branch !== branch) throw new RuntimeError("ERR_SCOPE");
    return binding;
  }

  atlasTimeline(token: string, branch: Id): AtlasTimeline {
    return this.#store.transaction(() => {
      const role = this.credentialRole(token);
      const binding = role === "seat" ? this.#branchBinding(token, branch) : undefined;
      const head = this.#mustHead(branch);
      const packets = binding ? this.#visibleBriefings(binding, branch).filter(packet => packet.map).reverse() : undefined;
      const nodes = packets ? [...new Map(packets.map(packet => [packet.base_node_hash, {
        node_hash: packet.base_node_hash, branch, sim_date: packet.sim_date, tick: packet.map!.as_of_turn,
      }])).values()] : this.#store.lineage(head.node_hash);
      const branches = binding ? [branch] : this.#store.rows("SELECT branch FROM branches ORDER BY branch='main' DESC,branch")
        .map(row => String(row.branch));
      return { branch, branches, head_node_hash: nodes.at(-1)?.node_hash ?? "", nodes };
    });
  }

  #ledgerContext(token: string, branch: Id, nodeHash?: string): {
    node: TimelineNode; role: "host" | "seat" | "spectator"; scope?: VisibilityScope; packet?: BriefingPacket;
  } {
    const role = this.credentialRole(token);
    if (role !== "seat") return { node: nodeHash === undefined ? this.#mustHead(branch) : this.#readAncestor(branch, nodeHash), role };
    const binding = this.#branchBinding(token, branch);
    const access = this.#briefingAccess(binding).find(item => nodeHash === undefined || item.packet.base_node_hash === nodeHash);
    if (!access) throw new RuntimeError("ERR_SCOPE");
    return { ...access, role };
  }

  #freightHistory(node: TimelineNode, withJournal = true) {
    const record = this.#economyReceipt(node.node_hash);
    const cancelledCargo = new Set((record?.facts ?? []).flatMap(row =>
      typeof row.details.reservation_id === "string" && typeof row.details.released_qty === "number" ? [row.details.reservation_id] : []));
    return { logistics: record?.logistics, cancelledCargo,
      journal: withJournal ? this.#economyJournal(node) : undefined,
      parent: node.parent_node_hash ? this.#store.lookupNode(node.parent_node_hash)?.snapshot : undefined };
  }

  #transportSeatContext(token: string, branch: Id, nodeHash?: string) {
    const binding = this.#binding(token, false);
    if (binding.branch !== branch) throw new RuntimeError("ERR_SCOPE");
    const selected = this.#communication.transportPublications(bindingAudience(binding)).find(({ message }) =>
      nodeHash === undefined || message.base_node_hash === nodeHash);
    const packet = selected?.message.payload.packet;
    const node = packet && this.#store.lookupNode(packet.base_node_hash);
    const configured = this.#store.settings(branch).scopes.find(row => row.seat_id === binding.seat);
    const historical = node && this.#store.settings({ ...node, branch }).scopes.find(row => row.scope_id === packet?.scope_id);
    // Older archives have a scope digest but do not retain a separate publication envelope.
    const legacy = historical && selected?.legacyScope === this.#communication.scopeAt(packet!.seat_id, node, historical) ? historical : undefined;
    const published = selected?.scope ?? legacy;
    if (!node || !packet || !selected || !published) throw new RuntimeError("ERR_SCOPE");
    const current = { ...configured ?? published, ...this.#store.transportOverride(branch, packet.seat_id) };
    const scope = intersectVisibility(published, current);
    const intel = packet.intel.filter(entry => scope.intel_channels.some(channel => channel.channel_id === entry.channel_id));
    const access = digest([selected.message.message_id, binding.session_epoch, binding.participant ?? binding.operator_id, current, scope]);
    return { node, packet, scope, intel, access };
  }

  #seatTransportMap(token: string, branch: Id, packet: BriefingPacket) {
    const { node, scope, intel } = this.#transportSeatContext(token, branch, packet.base_node_hash);
    if (!scope.allowed_query_views.includes("map") || !packet.map) throw new RuntimeError("ERR_SCOPE");
    const ancestors = this.#transportAncestors(node, intel);
    const transportMap = createMapProjection(node, "seat", { scope, intel, ancestors });
    const freight = projectFreight(node, { role: "seat", scope, intel, ancestors });
    const map = { ...transportMap };
    return freight ? { ...map, freight: { routes: freight.routes, ports: freight.ports } } : map;
  }

  #transportAncestors(node: TimelineNode, intel: BriefingPacket["intel"]) {
    const context = readHandover(this.#store, node);
    if (context) return [{ ...node, delayed: context.observations }];
    const oldest = Math.min(node.snapshot.tick, ...intel.map(item => item.as_of_turn));
    const ancestry: TimelineNode[] = [];
    for (const step of this.#store.ancestors(node.node_hash)) {
      ancestry.push(step);
      if (step.snapshot.tick <= oldest) break;
    }
    return ancestry;
  }

  private transportStatus(token: string, branch: Id): Pick<RoundStatus,
    "transport_available" | "transport_access" | "transport_node_hash"> | undefined {
    try {
      const view = this.#transportSeatContext(token, branch);
      return { transport_available: view.scope.allowed_query_views.includes("logistics"), transport_access: view.access,
        transport_node_hash: view.node.node_hash };
    } catch (error) {
      if (!(error instanceof RuntimeError) || error.code !== "ERR_SCOPE") throw error;
      return undefined;
    }
  }

  freightView(token: string, query: FreightQuery) {
    return this.#store.transaction(() => {
      const role = this.credentialRole(token);
      const seat = role === "seat" ? this.#transportSeatContext(token, query.branch, query.node_hash) : undefined;
      const node = seat?.node ?? (query.node_hash ? this.#readAncestor(query.branch, query.node_hash) : this.#mustHead(query.branch));
      if (seat && !seat.scope.allowed_query_views.includes("logistics")) throw new RuntimeError("ERR_SCOPE");
      const freight = projectFreight(node, { role, showGeometry: !seat || Boolean(seat.packet.map && seat.scope.allowed_query_views.includes("map")),
        includesDetail: (section, id) => Boolean(query.detail && (!query.section || query.section === section) && (!query.id || query.id === id)),
        ...(seat ? { scope: seat.scope, intel: seat.intel,
        ancestors: this.#transportAncestors(node, seat.intel) } : {}),
        ...(role !== "spectator" && node.snapshot.waterborne ? this.#freightHistory(node,
          Boolean(query.detail && (!query.section || query.section === "batches" || query.section === "voyages"))) : {}) });
      const page = freightPage(freight, node, query, seat?.access ?? digest([role, tokenHash(token)]));
      if (query.id !== undefined && !page.rows.length) throw new RuntimeError("ERR_SCOPE");
      return page;
    });
  }

  transportView(token: string, query: TransportQuery) {
    return this.#store.transaction(() => {
      const role = this.credentialRole(token);
      const seat = role === "seat" ? this.#transportSeatContext(token, query.branch, query.node_hash) : undefined;
      const node = seat?.node ?? (query.node_hash ? this.#readAncestor(query.branch, query.node_hash) : this.#mustHead(query.branch));
      if (seat && !seat.scope.allowed_query_views.includes("logistics")) throw new RuntimeError("ERR_SCOPE");
      const history = role === "spectator" ? undefined : this.#freightHistory(node,
        Boolean(query.detail && (!query.section || query.section === "cargo" || query.section === "voyages")));
      const showGeometry = !seat || Boolean(seat.packet.map && seat.scope.allowed_query_views.includes("map"));
      const ancestors = seat ? this.#transportAncestors(node, seat.intel) : undefined;
      const observation = seat ? { scope: seat.scope, intel: seat.intel, ancestors: ancestors! } : undefined;
      const world = node.snapshot;
      const targeted = query.id && query.section && ["corridors", "markets", "forces", "supply", "capacity"].includes(query.section);
      const classifiedLocation = query.id && (Object.hasOwn(world.market_zones, query.id) ||
        Object.hasOwn(world.overlay?.infrastructure?.facilities ?? {}, query.id));
      const observedLinks = targeted ? projectTransportLinks(node, role, observation, query.id, false, showGeometry) :
        seat && !showGeometry ? projectTransportLinks(node, role, observation, undefined, false, false) : undefined;
      const map = showGeometry && (!targeted || classifiedLocation) ? createMapProjection(node, role, observation, observedLinks) : undefined;
      const fleet = world.waterborne;
      const relatesToFleet = query.id && fleet && (Object.hasOwn(fleet.waterways, query.id) || Object.hasOwn(fleet.vessels, query.id) ||
        Object.hasOwn(fleet.voyages, query.id) || world.overlay?.infrastructure?.facilities?.[query.id]?.kind === "port");
      const freight = !targeted || relatesToFleet ? projectFreight(node, { role, showGeometry, ...history,
        ...(seat ? { scope: seat.scope, intel: seat.intel, ancestors } : {}),
        includesDetail: (section, id) => Boolean(query.detail && (!query.section || query.section ===
          (section === "batches" ? "cargo" : section === "ports" ? "facilities" : section)) && (!query.id || query.id === id)) }) : undefined;
      const stored = role === "host" && query.detail && (!query.section || query.section === "markets") && this.#store.row(
        "SELECT json_extract(preview_json,'$.markets') AS markets FROM timeline_nodes WHERE node_hash=?", node.node_hash);
      const rows = projectTransport(node, { role, map, freight, showGeometry, id: query.id, observedLinks, logistics: history?.logistics,
        previous: history?.parent, owners: seat ? new Set(seat.scope.owned_actor_ids) : undefined,
        dispatch: seat?.scope.transport_dispatch,
        supportNodes: this.mapSubstrate?.substrate_id === node.snapshot.overlay?.substrate_id
          ? this.mapSubstrate?.substrate.supply_nodes : undefined,
        showForces: seat?.scope.allowed_query_views.includes("forces"),
        markets: stored && stored.markets ? json<TurnPreview["markets"]>(stored, "markets") : undefined,
      });
      return transportPage(rows, node, query, seat?.access ?? digest([role, tokenHash(token)]));
    });
  }

  #networkAccess(token: string, branch: Id, hash?: string, corridor?: Id, focus = false) {
    const role = this.credentialRole(token);
    const seat = role === "seat" ? this.#transportSeatContext(token, branch, hash) : undefined;
    if (seat && !seat.scope.allowed_query_views.includes("logistics")) throw new RuntimeError("ERR_SCOPE");
    const node = seat?.node ?? (hash ? this.#readAncestor(branch, hash) : this.#mustHead(branch));
    const geography = !seat || Boolean(seat.packet.map && seat.scope.allowed_query_views.includes("map"));
    const intel = seat ? { scope: seat.scope, intel: seat.intel,
      ancestors: this.#transportAncestors(node, seat.intel) } : undefined;
    const links = projectTransportLinks(node, role, intel, corridor, focus, geography);
    const map = seat && geography && intel && corridor === undefined ? createMapProjection(node, role, intel, links) : undefined;
    return { node, access: { role, geography, links, map, scope: seat?.scope, packet: seat?.packet,
      monthsPerTurn: this.#store.settings(branch).months_per_turn } };
  }

  estimateTransport(token: string, branch: Id, corridor: Id, nodeHash?: string) {
    return this.#store.transaction(() => {
      const { node, access } = this.#networkAccess(token, branch, nodeHash, corridor);
      return estimateCorridor(node, corridor, access);
    });
  }

  transportMap(token: string, query: TransportMapQuery) {
    return this.#store.transaction(() => {
      const { node, access } = this.#networkAccess(token, query.branch, query.node_hash, undefined, Boolean(query.market_id));
      return transportNetwork(node, query, access);
    });
  }

  supplyMap(token: string, query: SupplyMapQuery) {
    return this.#store.transaction(() => {
      const { node, access } = this.#networkAccess(token, query.branch, query.node_hash);
      const history = access.role !== "spectator" && query.country_id ? this.#freightHistory(node, false) : undefined;
      return projectSupplyMap(node, query, access, history?.logistics, history?.parent);
    });
  }

  atlasView(token: string, branch: Id, nodeHash?: string): AtlasView {
    return this.#store.transaction(() => {
      const { node, packet, role, scope } = this.#ledgerContext(token, branch, nodeHash);
      const projection = role === "seat" && packet ? this.#seatTransportMap(token, branch, packet) : createMapProjection(node, role);
      if (!projection) throw new RuntimeError("ERR_SCOPE");
      const freight = role === "seat" ? projection.freight : projectFreight(node, { role });
      const tick = node.snapshot.tick;
      const selected = { node_hash: node.node_hash, branch: node.branch, sim_date: node.sim_date, tick };
      const binding = role === "seat" ? this.#branchBinding(token, branch) : undefined;
      const current = binding ? (packet?.round_id ?
        this.#store.row("SELECT * FROM rounds WHERE round_id=?", packet.round_id) : undefined) : this.#store.currentRound(branch);
      const notices = binding ? this.#communication.inbox(bindingAudience(binding)) : undefined;
      const wasAnnounced = !binding || (current && this.#notice(binding, String(current.round_id)));
      const activeRound = role !== "spectator" && wasAnnounced && current?.base_hash === node.node_hash ? current : undefined;
      const archived = this.#store.row("SELECT bundle_json,replay_input_json FROM timeline_nodes WHERE node_hash=?", node.node_hash);
      const canReadResult = !notices || notices.some(message => message.kind === "receipt" && message.base_node_hash === node.node_hash);
      const archive = canReadResult && archived?.bundle_json ? json<ArchivedDecisions>(archived, "bundle_json") : undefined;
      const decisions = archive?.submissions.map(item => item.decision) ?? [];
      const visibleSeats = this.#store.settings(node).seats.filter(seat => seat.tier === 2 && (role !== "seat" || seat.seat_id === packet?.seat_id));
      const archivedSeats = archived?.replay_input_json ? json<TurnOptions>(archived, "replay_input_json").authority?.seats : undefined;
      const fullReceipt = role === "seat" ? undefined : this.#economyReceipt(node.node_hash);
      const facts = fullReceipt?.facts ?? [];
      const activity = fullReceipt?.logistics ? transportActivity(node.snapshot, fullReceipt.logistics,
        node.parent_node_hash ? this.#store.lookupNode(node.parent_node_hash)?.snapshot : undefined) : undefined;
      const links = projection.links.map(link => {
        const summary = activity?.get(link.id);
        return summary ? { ...link, activity: summary } : link;
      });
      const seats: AtlasSeat[] = visibleSeats.map(seat => {
        const submitted = decisions.find(item => item.seat_id === seat.seat_id);
        const decision = role === "spectator" && submitted ?
          { ...submitted, items: submitted.items.filter(item => !item.directive && !item.sent_letter_id && !pendingLetter(item)) } : submitted;
        const actor = actorFromSeat(node, seat.seat_id);
        const politicalCountry = actor && node.snapshot.politics?.jurisdictions[actor.jurisdiction]?.country;
        const countries = [...new Set([
          ...(scope?.owned_actor_ids ?? seat.actor_ids).flatMap(id => {
            const entry = node.snapshot.actors[id];
            return entry ? [entry.country_id] : [];
          }),
          ...(politicalCountry ? [politicalCountry] : []),
        ])].sort();
        const operator = role !== "spectator" && archivedSeats && Object.hasOwn(archivedSeats, seat.seat_id)
          ? archivedSeats[seat.seat_id]?.operator_id : undefined;
        const receipt = canReadResult && role !== "spectator" ? this.#store.row(
          "SELECT receipt_json FROM factual_receipts WHERE node_hash=? AND audience=?", node.node_hash, seatAudience(seat.seat_id)) : undefined;
        const seatFacts = receipt ? json<SeatReceipt>(receipt, "receipt_json").facts : undefined;
        return { seat_id: seat.seat_id, countries, status: decision?.submission_status ?? "inactive",
          ...(actor ? { display_name: actor.name, political_kind: actor.kind,
            ...(actor.mode !== "rule" ? { operator_type: actor.mode } : {}) } : {}),
          ...(typeof operator === "string" ? { operator_id: operator } : {}),
          ...(decision && archive ? { items: decision.items,
            decisions: decisionItems(decision, archive, facts, role === "seat" ? seatFacts ?? [] : undefined) } : {}),
          ...(decision?.model_source ? { model_source: decision.model_source } : {}),
          ...(seatFacts ? { facts: seatFacts } : {}) };
      });
      const nextRound = activeRound ? this.#store.rows("SELECT decision_json FROM submissions WHERE round_id=?", String(activeRound.round_id))
        .map(row => json<DecisionSubmission>(row, "decision_json")) : undefined;
      const visibleGoods = new Set(Object.keys(projection.goods));
      for (const { activity } of links) {
        for (const id of Object.keys(activity?.dispatched ?? {})) visibleGoods.add(id);
        for (const id of Object.keys(activity?.arrived ?? {})) visibleGoods.add(id);
      }
      const measures = this.#measurements();
      for (const seat of seats) for (const item of seat.decisions ?? []) for (const fact of item.facts) {
        if (fact.good_id) visibleGoods.add(fact.good_id);
      }
      const map: WorkbenchMap = { ...projection, links, ...(packet?.monetary ? { monetary: packet.monetary } : {}),
        ...(freight ? { freight: { routes: freight.routes, ports: freight.ports } } : {}),
        goods: Object.fromEntries([...visibleGoods].map(id => [id, node.snapshot.commodities[id]?.name ?? projection.goods[id] ?? id])),
        ...(measures?.transport_load_unit ? { transport_load_unit: measures.transport_load_unit } : {}),
        ...(measures?.good_units ? { good_units: Object.fromEntries([...visibleGoods].flatMap(id =>
          Object.hasOwn(measures.good_units!, id) ? [[id, measures.good_units![id]!]] : [])) } : {}),
      };
      const countryNames = role === "seat" ? {} : Object.fromEntries(Object.values(node.snapshot.politics?.jurisdictions ?? {})
        .filter(jurisdiction => !jurisdiction.parent).map(jurisdiction => [jurisdiction.country, jurisdiction.name]));
      return { node: selected, map, seats, country_names: countryNames, decision_turn: archive ? tick : null,
        ...(activeRound && nextRound ? { next_round: { turn: Number(activeRound.turn), frozen: activeRound.frozen_at !== null,
          seats: seats.map(({ seat_id, countries, display_name, political_kind }) => {
            const submission = nextRound.find(item => item.seat_id === seat_id);
            const binding = this.#store.row("SELECT operator_id,operator_type FROM seat_operator_bindings WHERE branch=? AND seat=?", branch, seat_id);
            return { seat_id, countries, status: submission?.submission_status ?? "pending",
              ...(display_name ? { display_name } : {}), ...(political_kind ? { political_kind } : {}),
              ...(binding ? { operator_id: String(binding.operator_id), operator_type: binding.operator_type as OperatorType } : {}),
              ...(submission && (role === "seat" || activeRound.frozen_at !== null) ? { items: submission.items } : {}) };
          }) } } : {}) };
    });
  }

  queryFormations(token: string, query: FormationQuery) {
    return this.#store.transaction(() => {
      const access = this.#ledgerContext(token, query.branch, query.node_hash);
      const settings = this.#store.settings(query.branch);
      if (access.role === "spectator" && !settings.spectators_enabled) throw new RuntimeError("ERR_SCOPE");
      const prior = query.compare_node_hash ? this.#ledgerContext(token, query.branch, query.compare_node_hash) : undefined;
      return formationView(access, query, settings.measurements?.good_units, prior);
    });
  }

  exportFormations(host: string, query: FormationExportQuery) {
    return this.#store.transaction(() => {
      this.#host(host);
      const node = query.node_hash ? this.#readAncestor(query.branch, query.node_hash) : this.#mustHead(query.branch);
      return exportFormations(node, query);
    });
  }

  #formationReview(change: FormationChange) {
    const base = this.#mustHead(change.branch);
    const plan = this.#plan(change.branch);
    if ((plan && plan.state !== "preparing") || this.#politicalWindow(change.branch) ||
      this.#store.row("SELECT 1 FROM activity_rounds WHERE branch=? AND state='open'", change.branch)) {
      throw new RuntimeError("ERR_WORKFLOW", "仅可在轮次间或锁定前校订编制");
    }
    return { base, plan, review: reviewFormations(base, change, this.#mapApprovalContext(change.branch, plan)) };
  }

  previewFormationChange(host: string, change: FormationChange) {
    return this.#store.transaction(() => {
      this.#host(host);
      return this.#formationReview(change).review.preview;
    });
  }

  commitFormationChange(host: string, change: FormationChange, approval: string) {
    return this.#mutate(() => {
      this.#host(host);
      const previous = previousFormationReceipt(this.#store, change, approval);
      if (previous) return previous;
      const { base, plan, review } = this.#formationReview(change);
      const receipt = publishFormations(this.#store, base, change, approval, review, this.#now());
      if (receipt.unchanged) return receipt;
      savePeriod(this.#store, receipt.node_hash, this.#economicWindow(base));
      this.#carry(base, change.branch, receipt.node_hash);
      if (plan) {
        const id = String(plan.round_id);
        this.#store.run("UPDATE round_preparations SET base_hash=? WHERE round_id=?", receipt.node_hash, id);
        this.#communication.invalidate("round_id=?", id);
        this.#createRoundDrafts(this.#preparation(this.#plan(change.branch)!));
      }
      return receipt;
    });
  }

  populationView(token: string, branch: Id, country: Id, nodeHash?: string): PopulationView {
    return this.#store.transaction(() => {
      const { node, scope, packet } = this.#ledgerContext(token, branch, nodeHash);
      const matchesCountry = (row: { country_id: Id }) => row.country_id === country;
      if (scope) {
        const permitted = new Set(scope.owned_actor_ids);
        const rows = scope.allowed_query_views.includes("sna")
          ? (packet?.population ?? []).filter(row => matchesCountry(row) && permitted.has(row.id)) : [];
        return { date: node.sim_date, tick: node.snapshot.tick, rows };
      }
      const project = (at: TimelineNode) => ({ date: at.sim_date, tick: at.snapshot.tick,
        rows: populationRows(at.snapshot, (_id, actorCountry) => country === actorCountry) });
      let parent = node;
      while (parent.parent_node_hash) {
        const earlier = this.#store.lookupNode(parent.parent_node_hash);
        if (!earlier) break;
        if (earlier.snapshot.tick < node.snapshot.tick) return { ...project(node), previous: project(earlier) };
        parent = earlier;
      }
      return project(node);
    });
  }

  ledgerView(token: string, branch: Id, nodeHash?: string): WorkbenchLedger {
    return this.#store.transaction(() => {
      const { node, scope, packet, role } = this.#ledgerContext(token, branch, nodeHash);
      const economicMonth = node.snapshot.economy_month;
      const rows = node.snapshot.sna_actor_logs.filter(row => {
        const actor = typeof row.actor_id === "string" ? node.snapshot.actors[row.actor_id] : undefined;
        if (role !== "host" && actor && privateSettlementAccount(actor)) return false;
        return row.tick === node.snapshot.tick && (economicMonth === undefined || row.month === economicMonth) &&
          (!scope || scope.allowed_query_views.includes("sna") &&
          typeof row.actor_id === "string" && scope.owned_actor_ids.includes(row.actor_id));
      });
      if (node.snapshot.monetary && node.snapshot.tick === 0) {
        const openingAccounts = scope ? scope.allowed_query_views.includes("accounts") ? (packet?.views.accounts ?? []).map(row => row.id) : []
          : Object.keys(node.snapshot.actors);
        for (const id of openingAccounts) {
          const actor = node.snapshot.actors[id];
          if (!actor || (role !== "host" && privateSettlementAccount(actor))) continue;
          rows.push({ tick: 0, actor_id: id, cash: actor.cash, currency: actor.currency! });
        }
      }
      const catalog = scope && packet
        ? scope.allowed_query_views.includes("capacity") ? capacityCatalog(capacitySnapshot(node.snapshot, scope, packet))
          : { countries: [], goods: [] } : capacityCatalog(node.snapshot);
      const seatIds = role === "seat" ? [scope!.seat_id] : role === "host"
        ? this.#store.settings(branch).seats.filter(seat => seat.tier === 2).map(seat => seat.seat_id) : [];
      const actors = Object.fromEntries(rows.flatMap(row => {
        const id = row.actor_id;
        const actor = typeof id === "string" && Object.hasOwn(node.snapshot.actors, id) ? node.snapshot.actors[id] : undefined;
        return actor ? [[actor.id, { name: actor.name, country_id: actor.country_id }]] : [];
      }));
      const measurements = this.#measurements();
      const currency = measurements?.account_currency;
      const goods = catalog.goods.map(good => {
        const unit = measurements?.good_units?.[good.id];
        return unit ? { ...good, unit } : good;
      });
      let moneyFields = {};
      let closedMonths = 0;
      let quarterLogistics: LogisticsResult | undefined;
      const money = role === "seat" ? packet?.monetary : currenciesAt(node.snapshot);
      if (money) {
        const visibleCountries = new Set(Object.values(actors).map(actor => actor.country_id));
        const currencies = new Map<Id, Set<Id>>();
        for (const zone of Object.values(node.snapshot.market_zones)) {
          if (role === "seat" && !visibleCountries.has(zone.country_id)) continue;
          const codes = currencies.get(zone.country_id) ?? new Set();
          codes.add(zone.currency);
          currencies.set(zone.country_id, codes);
        }
        const published = scope && this.#store.row("SELECT receipt_json FROM factual_receipts WHERE node_hash=? AND audience=?",
          node.node_hash, seatAudience(scope.seat_id));
        const result: { logistics?: LogisticsResult; settlements?: SeatReceipt["settlements"]; months?: TurnPreview["months"] } | undefined =
          scope ? published && json(published, "receipt_json") : this.#economyReceipt(node.node_hash);
        closedMonths = result?.months?.length ?? 0;
        quarterLogistics = result?.logistics;
        const permitted = scope?.allowed_query_views.includes("logistics") ? new Set(scope.owned_actor_ids) : undefined;
        const recorded = scope ? permitted ? (result?.settlements ?? []) : [] :
          settlementsAt(node.snapshot, result?.logistics, undefined, role === "host");
        const settlements = role === "spectator" ? recorded.map(row => ({ ...row,
          payments: row.payments.map(({ recipient_id: _recipient, ...payment }) => payment) })) : recorded;
        const tradeConstraints = (result?.logistics?.diagnostics ?? []).flatMap(row => {
          const market = node.snapshot.market_zones[row.zone_id];
          return row.unshipped_reason && market ? [{ country_id: market.country_id, market: market.name, good_id: row.good_id,
            reason: row.unshipped_reason }] : [];
        });
        moneyFields = { monetary: money, settlements, audience: role, trade_constraints: tradeConstraints,
          currencies_by_country: Object.fromEntries([...currencies].map(([country, codes]) => [country, [...codes].sort()])) };
      }
      const industryFields = {
        ...(economicMonth === undefined ? {} : { economy_month: economicMonth,
        external_cash_flows: scope ? [] : externalCashFlows(this.#reportWorld(node), closedMonths, quarterLogistics),
        ...(role === "host" && node.snapshot.monetary?.order_book && { fx_book: node.snapshot.monetary.order_book }),
        equity_flows: this.#operations(node).flatMap(op => {
          if (op.tick !== node.snapshot.tick || op.op_type !== "HouseholdInvestment" ||
            typeof op.payload.unit !== "string" || typeof op.payload.equity !== "number" || typeof op.payload.currency !== "string" ||
            typeof op.payload.month !== "number") return [];
          const investor = node.snapshot.actors[op.actor_id];
          const unit = node.snapshot.units[op.payload.unit];
          const enterprise = unit && node.snapshot.actors[unit.operator_id];
          if (!investor || !unit || !enterprise || investor.country_id === enterprise.country_id ||
            (scope && (!scope.allowed_query_views.includes("sna") || !scope.owned_actor_ids.some(id => id === investor.id || id === enterprise.id)))) return [];
          return [{ month: op.payload.month, from: investor.country_id, to: enterprise.country_id,
            market: node.snapshot.market_zones[enterprise.market_zone_id]!.name, industry: unit.name, equity: op.payload.equity,
            currency: op.payload.currency }];
        }),
        }),
        industries: Object.values(node.snapshot.actors).flatMap(actor => {
          if ((role !== "host" && fxReserve(actor)) ||
            (scope && (!scope.allowed_query_views.includes("sna") || !scope.owned_actor_ids.includes(actor.id)))) return [];
          const production = Object.values(node.snapshot.units).filter(unit => unit.operator_id === actor.id);
          const projects = Object.values(node.snapshot.expansion_orders).filter(order => order.operator_id === actor.id);
          const industry = actor.actor_type === "organization" ? actor.industry_id : undefined;
          if (!industry && !production.length && !projects.length) return [];
          const accounts = rows.find(row => row.actor_id === actor.id);
          const batches = Object.values(node.snapshot.funds).filter(fund => fund.operator_id === actor.id && fund.batch_unit_id)
            .flatMap(fund => {
              const build = node.snapshot.expansion_orders[fund.id];
              if (!build && fund.capacity <= 0) return [];
              const owner = node.snapshot.actors[fund.owner_id];
              const debt = Object.values(node.snapshot.actors).reduce((sum, holder) => holder.actor_type !== "credit_pool" ? sum :
                sum + Object.values(holder.loans_out).filter(loan => loan.collateral_fund_id === fund.id).reduce((total, loan) => total + loan.principal, 0), 0);
              return [{ id: fund.id, owner: owner && (!scope || scope.owned_actor_ids.includes(owner.id)) ? owner.name : "登记产权方",
                phase: build ? "building" as const : "producing" as const, capacity: build?.delta_capacity ?? fund.capacity,
                cash: fund.batch_cash ?? 0, debt, ...(build?.construction && { completed_hours: build.construction.completed,
                  required_hours: build.construction.required }) }];
            });
          return [{ id: actor.id, name: actor.name, country_id: actor.country_id,
            market: node.snapshot.market_zones[actor.market_zone_id]?.name ?? actor.market_zone_id,
            industry: industry ? node.snapshot.commodities[industry]?.name ?? industry :
              [...new Set(production.flatMap(unit => Object.keys(node.snapshot.recipes[unit.active_recipe_id]?.flow_outputs ?? {})))]
                .map(id => node.snapshot.commodities[id]?.name ?? id).join("、") || "生产服务",
            currency: actor.currency ?? currency ?? "",
            cash: actor.cash, deposits: Object.values(actor.deposits).reduce((a, b) => a + b, 0),
            loans: Object.values(actor.loans).reduce((a, b) => a + b, 0),
            installed: production.reduce((sum, unit) => sum + unit.last_installed_scale, 0),
            running: production.reduce((sum, unit) => sum + unit.last_scale, 0),
            building: projects.reduce((sum, project) => sum + project.delta_capacity, 0),
            wages: node.snapshot.sna_unit_logs.reduce((sum, row) => row.month === economicMonth && row.operator_id === actor.id
              ? sum + Number(row.wages_paid ?? 0) : sum, 0),
            revenue: Number(accounts?.operating_income ?? 0),
            concentration: actor.actor_type === "organization"
              ? Object.values(actor.control_blocks ?? {}).reduce((sum, share) => sum + share ** 2, 0) : 0,
            batches,
          }];
        }),
      };
      return { turn: node.snapshot.tick, rows, actors, ...moneyFields, ...industryFields,
        ...(currency ? { currency } : {}), ...catalog, goods, seat_ids: seatIds };
    });
  }

  #economyHistory(token: string, branch: Id, countryId: Id | undefined, nodeHash: string | undefined, limit: number, market?: Id) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 120) throw new RuntimeError("ERR_INVALID_INPUT");
    const { node, role, scope, packet } = this.#ledgerContext(token, branch, nodeHash);
    const world = node.snapshot;
    const country = market && Object.hasOwn(world.market_zones, market) ? world.market_zones[market]?.country_id : countryId;
    const access = economyAccess(world, role, scope, packet);
    if (scope && !["accounts", "sna", "capacity", "map"].some(view => scope.allowed_query_views.includes(view as QueryView))) {
      throw new RuntimeError("ERR_SCOPE");
    }
    if (!country || !access.country(country) || (market && !access.market(market))) throw new RuntimeError("ERR_SCOPE");
    const cacheKey = JSON.stringify([role, country, market]);
    const packets = scope ? new Map(this.#briefingAccess(this.#branchBinding(token, branch))
      .map(item => [item.packet.base_node_hash, item])) : undefined;
    if (scope && !this.#store.hasAncestor(this.#mustHead(branch).node_hash, node.node_hash)) throw new RuntimeError("ERR_SCOPE");
    const hashes = this.#store.lineage(node.node_hash, packets ? -1 : limit)
      .filter(item => !packets || packets.has(item.node_hash)).slice(-limit);
    const series = hashes.flatMap(({ node_hash }) => {
      if (scope && packets) {
        const historical = node_hash === node.node_hash ? node : this.#store.lookupNode(node_hash);
        if (!historical) return [];
        const historicalAccess = packets.get(node_hash)!;
        const allowed = node_hash === node.node_hash ? access :
          economyAccess(historical.snapshot, role, historicalAccess.scope, historicalAccess.packet);
        return allowed.country(country) && (!market || allowed.market(market)) ? [economyPoint(historical, allowed, country, market)] : [];
      }
      const cached = this.#economyPoints.get(node_hash) ?? new Map<string, EconomyTimePoint>();
      this.#economyPoints.delete(node_hash);
      this.#economyPoints.set(node_hash, cached);
      if (this.#economyPoints.size > 128) this.#economyPoints.delete(this.#economyPoints.keys().next().value!);
      const existing = cached.get(cacheKey);
      if (existing) return [existing];
      const historical = node_hash === node.node_hash ? node : this.#store.lookupNode(node_hash);
      if (!historical) return [];
      const point = economyPoint(historical, node_hash === node.node_hash ? access : economyAccess(historical.snapshot, role), country, market);
      if (cached.size >= 128) cached.delete(cached.keys().next().value!);
      cached.set(cacheKey, point);
      return [point];
    });
    if (!series.length) throw new RuntimeError("ERR_SCOPE");
    return { node, role, access, series: structuredClone(series) };
  }

  #economyReceipt(hash: string) {
    const receipt = this.#store.row("SELECT receipt_json FROM factual_receipts WHERE node_hash=? AND audience='host'", hash);
    if (!receipt) return undefined;
    const fact = json<{ node_hash: string; turn: number; archive_version?: number; logistics?: LogisticsResult;
      facts: CommandReceipt[]; months?: TurnPreview["months"] }>(receipt, "receipt_json");
    if (fact.archive_version !== 2) return fact;
    const stored = this.#store.row("SELECT preview_json FROM timeline_nodes WHERE node_hash=?", hash);
    if (!stored?.preview_json) throw new Error("节点缺少正式结算结果 " + hash);
    const { receipts, conservation, accounts, logistics, months } = json<Omit<TurnPreview, "snapshot">>(stored, "preview_json");
    return { node_hash: hash, turn: fact.turn, facts: receipts, conservation, accounts, logistics, ...(months && { months }) };
  }

  #economyJournal(node: TimelineNode) {
    if (node.snapshot.economy_month === undefined) return undefined;
    const snapshot = this.#store.row("SELECT json_extract(preview_json, '$.journal') AS journal FROM timeline_nodes WHERE node_hash=?",
      node.node_hash);
    return snapshot?.journal ? json<TurnPreview["journal"]>(snapshot, "journal") : undefined;
  }

  countryEconomyView(token: string, branch: Id, country: Id, nodeHash?: string, limit = 24): CountryEconomyView {
    return this.#store.transaction(() => {
      const { node, role, access, series } = this.#economyHistory(token, branch, country, nodeHash, limit);
      const world = this.#reportWorld(node);
      const current = series.at(-1)!;
      const canReadFiscal = access.fiscal(country);
      const state = canReadFiscal ? world.state_economy?.[country] : undefined;
      const fiscal = canReadFiscal ? (world.fiscal_reports ?? []).filter(row => row.country_id === country).slice(-limit) : [];
      const countryZoneIds = new Set(Object.values(world.market_zones)
        .filter(z => z.country_id === country && access.market(z.id)).map(z => z.id));
      const marketReports = canReadFiscal
        ? (world.market_reports ?? []).filter(row => countryZoneIds.has(row.zone_id)).slice(-limit * Math.max(1, countryZoneIds.size))
        : [];
      const recorded = access.scoped ? undefined : this.#economyReceipt(node.node_hash);
      const settlements = settlementsAt(world, recorded?.logistics, undefined, role !== "spectator")
        .filter(row => row.from_country === country || row.to_country === country);
      const diagnostics = (recorded?.logistics?.diagnostics ?? []).flatMap(row => {
        const market = world.market_zones[row.zone_id];
        return row.unshipped_reason && market?.country_id === country ? [{ country_id: country, market: market.name,
          good_id: row.good_id, reason: row.unshipped_reason }] : [];
      });
      const units = economyUnits(world, access, country, undefined, access.scoped ? undefined : this.#economyJournal(node));
      const ids = [...series.flatMap(point => [...Object.keys(point.output), ...point.markets.flatMap(market => Object.keys(market.prices ?? {}))]),
        ...units.flatMap(unit => [...Object.keys(unit.recipe?.flow_outputs ?? {}), ...Object.keys(unit.recipe?.flow_inputs ?? {}),
          ...Object.keys(unit.inventory)]), ...settlements.map(row => row.good_id), ...diagnostics.map(row => row.good_id)];
      const safeState = role !== "host" && state ? { ...state, sovereign_bonds: Object.fromEntries(
        Object.entries(state.sovereign_bonds).filter(([, bond]) => {
          const holder = world.actors[bond.holder_id];
          return !holder || !fxReserve(holder);
        })) } : state;
      const unitsMeta = {
        currency: current.markets.find(m => m.currency)?.currency ?? (typeof fiscal.at(-1)?.currency === "string" ? String(fiscal.at(-1)!.currency) : null),
        policy_rate_period: "monthly_decimal" as const,
        policy_rate_example: "0.005 ≈ 年化 6%，硬上限 0.25",
        satisfaction_scale: "0..1（1 为充分满足，0 为完全危机）",
        fx_direction: "USD_per_local（1 单位本币可兑换美元数，如 0.082471 USD/ITL）",
        wage_basis: "本国货币/工时（或按人口月度统计口径）",
        good_units: this.#measurements()?.good_units ?? {},
      };
      return { audience: role, country_id: country, current, series, goods: economyGoods(world, ids, this.#measurements()),
        ...(access.money ? { monetary: access.money } : {}), ...(safeState ? { state_economy: safeState } : {}),
        fiscal_reports: fiscal, ...(marketReports.length ? { market_reports: marketReports } : {}),
        banks: economyBanks(world, access, country), units, accounts: economyAccounts(world, access, country),
        units_meta: unitsMeta,
        external: { ...(role === "host" && world.monetary?.order_book ? { fx_book: world.monetary.order_book } : {}),
          settlements: role === "spectator" ? settlements.map(row => ({ ...row,
            payments: row.payments.map(({ recipient_id: _recipient, ...payment }) => payment) })) : settlements,
          external_cash_flows: recorded ? externalCashFlows(world, recorded.months?.length ?? 0, recorded.logistics)
            .filter(row => row.country_id === country) : [], trade_constraints: diagnostics },
      };
    });
  }

  marketDetailView(token: string, branch: Id, market: Id, nodeHash?: string, limit = 24): MarketDetailView {
    return this.#store.transaction(() => {
      const { node, access, series } = this.#economyHistory(token, branch, undefined, nodeHash, limit, market);
      const world = this.#reportWorld(node);
      const zone = world.market_zones[market]!;
      const summary = series.at(-1)?.markets[0];
      if (!summary) throw new RuntimeError("ERR_SCOPE");
      const canReadZoneFiscal = access.marketFiscal(market);
      const commodities = Object.entries(summary.prices ?? {}).map(([good_id, price]) => {
        const history = series.map(point => ({ node: point.node, price: point.markets[0]?.prices?.[good_id] ?? null,
          reference_price: point.markets[0]?.reference_prices[good_id] ?? null }));
        const previous = history.at(-2)?.price;
        const ration = canReadZoneFiscal ? Object.fromEntries(Object.entries(zone.ration_tiers[good_id] ?? {})
          .filter(([id]) => !world.actors[id] || access.permit(world.actors[id]!))) : {};
        return { good_id, price, reference_price: summary.reference_prices[good_id] ?? null,
          change: previous && previous > 0 ? price / previous - 1 : null,
          funded_shortfall: canReadZoneFiscal ? zone.funded_shortfall?.[good_id] ?? null : null,
          price_cap: canReadZoneFiscal ? (zone.decree?.price_caps[good_id] ?? zone.price_caps[good_id] ?? null) : null,
          ration, history };
      });
      const report = access.scoped || access.spectator ? undefined : this.#economyReceipt(node.node_hash)?.logistics;
      const safePacket = access.packet?.map ? { ...access.packet, map: this.#seatTransportMap(token, branch, access.packet) } : access.packet;
      const links = marketLinks(node, safePacket === access.packet ? access : { ...access, packet: safePacket! }, market, report, report && node.parent_node_hash
        ? this.#store.lookupNode(node.parent_node_hash)?.snapshot : undefined);
      const units = economyUnits(world, access, zone.country_id, market, access.scoped ? undefined : this.#economyJournal(node));
      const regulation = canReadZoneFiscal ? world.state_economy?.[zone.country_id]?.regulation : undefined;
      const zoneReports = canReadZoneFiscal
        ? (world.market_reports ?? []).filter(row => row.zone_id === market).slice(-limit)
        : [];
      const goods = economyGoods(world, [...commodities.map(row => row.good_id),
        ...units.flatMap(unit => [...Object.keys(unit.recipe?.flow_outputs ?? {}), ...Object.keys(unit.recipe?.flow_inputs ?? {}),
          ...Object.keys(unit.inventory)]), ...links.flatMap(link => [...link.batches.map(batch => batch.good_id),
            ...Object.keys(link.activity?.dispatched ?? {}), ...Object.keys(link.activity?.arrived ?? {})])], this.#measurements());
      return { market: summary, node: series.at(-1)!.node, reference_currency: access.money?.reference ?? null,
        goods, commodities, units, population: marketPopulation(world, access, market),
        banks: economyBanks(world, access, zone.country_id, market), links,
        ...(regulation ? { regulation } : {}),
        ...(zone.decree ? { decree: zone.decree } : {}),
        ...(zoneReports.length ? { market_reports: zoneReports } : {}) };
    });
  }

  capacityView(token: string, branch: Id, country: Id, good: Id, nodeHash?: string): CapacityReport {
    return this.#store.transaction(() => {
      const { node, scope, packet } = this.#ledgerContext(token, branch, nodeHash);
      if (scope && !scope.allowed_query_views.includes("capacity")) throw new RuntimeError("ERR_SCOPE");
      const world = scope && packet ? capacitySnapshot(node.snapshot, scope, packet) : node.snapshot;
      const catalog = capacityCatalog(world);
      if (!catalog.countries.includes(country) || !catalog.goods.some(item => item.id === good)) throw new RuntimeError("ERR_SCOPE");
      return strategicCapacity(world, country, good);
    });
  }

  exportSeatArchive(token: string, branch: Id, seat: Id): SeatArchive {
    return this.#store.transaction(() => {
      const role = this.credentialRole(token);
      if (role === "seat") {
        const binding = this.#binding(token);
        if (binding.branch !== branch || binding.seat !== seat) throw new RuntimeError("ERR_SCOPE");
        const messages = this.#communication.inbox(bindingAudience(binding));
        const briefings = new Map(messages.filter(message => message.kind === "briefing")
          .map(message => [message.round_id, message]));
        const rounds = messages.filter(message => message.kind === "receipt").flatMap(message => {
          const briefing = briefings.get(message.round_id);
          return briefing?.payload.packet && message.payload.receipt ? [{ briefing: briefing.payload.packet,
            delivery: { status: "delivered" as const, sent_at: briefing.sent_at, read_at: briefing.read_at, message_id: briefing.message_id },
            receipt: message.payload.receipt,
            narratives: messages.flatMap(item => item.payload.narrative?.node_hash === message.base_node_hash ? [item.payload.narrative] : []) }] : [];
        });
        return { branch, seat_id: seat, head_node_hash: this.#latestBriefing(binding, branch)?.base_node_hash ?? "", rounds };
      } else if (role !== "host") throw new RuntimeError("ERR_SCOPE");
      const head = this.#mustHead(branch);
      if (!this.#store.settings(branch).seats.some(item => item.seat_id === seat && item.tier === 2) &&
        !this.#store.rows("SELECT seat FROM seat_operator_bindings WHERE branch=? AND seat=?", branch, seat).length) {
        throw new RuntimeError("ERR_SCOPE");
      }
      const audience = seatAudience(seat);
      const messages = this.#communication.messages(branch).filter(message => message.kind === "briefing" && message.seat_id === seat);
      const rounds = this.#store.archivedBriefings(head.node_hash, seat).reverse().flatMap(row => {
        const hash = String(row.node_hash);
        const fact = this.#store.row("SELECT receipt_json FROM factual_receipts WHERE node_hash=? AND audience=?", hash, audience);
        if (!fact) return [];
        const narratives = this.#store.rows(`SELECT version,text_markdown,created_at FROM narrative_reports
          WHERE node_hash=? AND audience=? ORDER BY version`, hash, audience).map(report => ({
          node_hash: hash, version: Number(report.version), text_markdown: String(report.text_markdown), created_at: String(report.created_at),
        }));
        const sent = messages.find(message => message.round_id === row.round_id);
        const delivery = sent ? { status: "delivered" as const, sent_at: sent.sent_at, read_at: sent.read_at, message_id: sent.message_id } :
          { status: "legacy_issued" as const, sent_at: String(row.issued_at), read_at: null };
        return [{ briefing: json<BriefingPacket>(row, "packet_json"), delivery, receipt: json<SeatReceipt>(fact, "receipt_json"), narratives }];
      });
      return { branch, seat_id: seat, head_node_hash: head.node_hash, rounds };
    });
  }

  ownSubmission(token: string, roundId: Id): { submission_id: Id; content_hash: string } | null {
    return this.#store.transaction(() => {
      const target = this.#inboxAudience(token);
      const row = this.#store.row(`SELECT s.submission_id,s.content_hash FROM submissions s
        JOIN submission_participants p ON p.round_id=s.round_id AND p.seat=s.seat
        JOIN rounds r ON r.round_id=s.round_id
        WHERE s.round_id=? AND s.seat=? AND p.participant=? AND r.branch=?`,
      roundId, target.seat, target.participant, target.branch);
      return row ? { submission_id: String(row.submission_id), content_hash: String(row.content_hash) } : null;
    });
  }

  submit(token: string, decision: DecisionSubmission): string {
    const contentHash = this.#withSeat(token, binding => {
      validateDecision(decision);
      if (binding.seat !== decision.seat_id || binding.branch !== decision.branch) throw new RuntimeError("ERR_SCOPE");
      if (decision.model_source && binding.operator_type === "human") throw new RuntimeError("ERR_SCOPE");
      const local = this.#store.currentRegion(decision.branch,decision.base_node_hash);
      if (local?.active.includes(decision.seat_id)) validateRegionalDecision(local,decision);
      const round = this.#store.currentRound(decision.branch);
      const notice = round && this.#notice(binding, String(round.round_id));
      if (!round || round.round_id !== decision.round_id || round.base_hash !== decision.base_node_hash || round.turn !== decision.turn ||
        !notice) {
        throw new RuntimeError("ERR_STALE_ROUND");
      }
      // 只认本席、本人、本期的已发事实。来信编号和私人历史不能替代送达。
      for (const item of decision.items) {
        if (!item.sent_letter_id) continue;
        const letter = this.#store.row(`SELECT base_hash FROM seat_letters
          WHERE branch=? AND sender_seat=? AND sender_participant=? AND message_id=?`,
          decision.branch, decision.seat_id, bindingAudience(binding).participant, item.sent_letter_id);
        if (!letter || !this.#store.hasAncestor(decision.base_node_hash,String(letter.base_hash)) ||
            this.#store.lookupNode(String(letter.base_hash))?.snapshot.tick !== this.#mustHead(decision.branch).snapshot.tick) {
          throw new RuntimeError("ERR_SCOPE");
        }
      }
      if (decision.model_source?.message_ids?.length) {
        const audience = bindingAudience(binding);
        // Submission provenance can cite material the participant actually received, even after a correction.
        // Active authority and carried items are verified independently below.
        const issued = new Set(this.#communication.inbox(audience).flatMap(message => [
          message.message_id, ...(message.payload.inherited ?? []).map(entry => entry.message_id),
        ]));
        if (decision.model_source.message_ids.some(id => !issued.has(id))) throw new RuntimeError("ERR_SCOPE");
      }
      const head = this.#mustHead(decision.branch);
      for (const { structured } of decision.items) {
        if (structured?.op_type === "RecordSupport" && !receivedPosition(notice.payload.packet, structured.payload, structured.target_id)) {
          throw new RuntimeError("ERR_SCOPE");
        }
        if (structured?.op_type === "RecordOutreach" && structured.payload.position &&
            !receivedOutreach(notice.payload.packet, structured.target_id, structured.payload,
              decision.items.flatMap(item => item.structured ? [item.structured] : []))) throw new RuntimeError("ERR_SCOPE");
      }
      if (decision.items.some(item => item.directive)) {
        const other = decision.items.some(item => item.directive && "directive_id" in item.directive) ?
          this.#store.rows("SELECT decision_json FROM submissions WHERE round_id=? AND seat!=?", String(round.round_id), decision.seat_id)
            .map(row => json<DecisionSubmission>(row, "decision_json")) : [];
        validateDirectiveItems(head, decision, this.#notice(binding, String(round.round_id))?.payload.packet, other);
      }
      const political = politicalSeats(head).find(item => item.seat.seat_id === decision.seat_id);
      if (political) {
        const declared = decision.political_identity;
        const current = this.#politicalIdentity(political);
        if (!declared || declared.office !== current.office || declared.person !== current.person ||
          declared.appointment !== current.appointment) throw new RuntimeError("ERR_SCOPE");
        if (political.representation || this.#store.settings(head).identity_policy === "person") {
          for (const item of decision.items) {
            const command = item.structured;
            if (!command || (item.intent && item.intent.kind !== "execute")) continue;
            if (!political.seat.mandate_ids.some(id => {
              const grant = head.snapshot.mandates[id];
              return grant && (!command.mandate_id || command.mandate_id === id) &&
                grant.action === structuredCommandAction(command) && grant.target_ref === command.target_id;
            })) throw new RuntimeError("ERR_SCOPE");
          }
        }
        if (declared.case_id !== undefined) {
          const packet = this.#readBriefing(binding);
          if (!packet.government?.government.cases?.[declared.case_id]) throw new RuntimeError("ERR_SCOPE");
        }
      } else if (decision.political_identity) throw new RuntimeError("ERR_SCOPE");
      const now = this.#now();
      const roundId = String(round.round_id);
      const contentHash = digest(clone(decision));
      const prior = this.#store.row("SELECT content_hash FROM submissions WHERE round_id=? AND seat=?", roundId, decision.seat_id);
      if (prior) {
        const author = this.#store.row("SELECT participant FROM submission_participants WHERE round_id=? AND seat=?",
          roundId, decision.seat_id);
        if (author?.participant === bindingAudience(binding).participant && prior.content_hash === contentHash) return contentHash;
        throw new RuntimeError("ERR_WORKFLOW");
      }
      if (round.frozen_at !== null || now >= String(round.deadline)) throw new RuntimeError("ERR_FROZEN");
      for (const item of decision.items) {
        if (!item.carried_from) continue;
        const carry = this.#carryItems(binding).find(row => row.receipt_node === item.carried_from!.receipt_node &&
          row.intent.item_id === item.carried_from!.item_id);
        const openingMonth = notice.payload.packet?.sim_date.slice(0, 7);
        if (!carry || item.sent_letter_id && !pendingLetter(carry.intent) ||
          (carry.effective_month && (item.effective_month ?? openingMonth ?? "") < carry.effective_month)) throw new RuntimeError("ERR_SCOPE");
      }
      this.#docket.recordUses({ ...this.#mustHead(decision.branch), branch: decision.branch }, decision.seat_id,
        "decision", roundId, decision.model_source);
      this.#store.run("INSERT INTO submissions VALUES(?, ?, ?, ?, ?, NULL)", roundId, decision.seat_id,
        decision.submission_id, canonicalizeJson(decision), contentHash);
      this.#store.run("INSERT INTO submission_participants VALUES(?,?,?)", roundId, decision.seat_id, bindingAudience(binding).participant);
      return contentHash;
    });
    this.#notifyWaiters();
    return contentHash;
  }

  freeze(host: string, branch: Id, closeDeferred = false, closeAbsent = false): readonly FrozenSubmission[] {
    const frozen = this.#store.transaction(() => {
      this.#host(host);
      const round = this.#store.currentRound(branch);
      if (!round) throw new RuntimeError("ERR_STALE_ROUND");
      const roundId = String(round.round_id);
      if (round.frozen_at !== null) return this.#frozen(round);
      const already = new Set(this.#store.rows("SELECT seat FROM submissions WHERE round_id=?", roundId).map(row => row.seat));
      const selected = json<Id[]>(this.#store.row("SELECT seats_json FROM round_preparations WHERE round_id=?", roundId)!, "seats_json");
      const absent = this.#store.settings(branch).seats.filter(seat => selected.includes(seat.seat_id) && !already.has(seat.seat_id));
      const now = this.#now();
      if (absent.length > 0 && !closeAbsent && now < String(round.deadline)) throw new RuntimeError("ERR_WORKFLOW");
      if (!closeDeferred && absent.some(seat => seat.offline_behavior === "defer")) throw new RuntimeError("ERR_WORKFLOW");
      for (const missing of absent) {
        if (missing.offline_behavior === "caretaker") {
          const binding = this.#store.row("SELECT operator_type FROM seat_operator_bindings WHERE branch=? AND seat=?", branch, missing.seat_id);
          if (binding?.operator_type !== "caretaker") {
            this.#rotateSeat(branch, missing.seat_id, "caretaker/" + missing.seat_id, "caretaker", now);
          }
        }
        const decision: DecisionSubmission = {
          ...anchor(round), seat_id: missing.seat_id, submission_status: "offline_default",
          submission_id: digest(["default", roundId, missing.seat_id]), items: [],
        };
        this.#store.run("INSERT INTO submissions VALUES(?, ?, ?, ?, ?, NULL)", roundId, missing.seat_id,
          decision.submission_id, canonicalizeJson(decision), digest(decision));
      }
      this.#store.run("UPDATE submissions SET frozen_at=? WHERE round_id=? AND frozen_at IS NULL", now, roundId);
      this.#store.run("UPDATE rounds SET frozen_at=? WHERE round_id=? AND frozen_at IS NULL", now, roundId);
      this.#store.run("UPDATE round_preparations SET state='frozen' WHERE round_id=?", roundId);
      const submissions = this.#frozen({ ...round, frozen_at: now });
      this.#docket.collectFrozen(branch, submissions);
      return submissions;
    });
    this.#notifyWaiters();
    return frozen;
  }

  recordSeatAttemptFailure(host: string, roundId: Id, seat: Id, failure: SeatAttemptFailure): void {
    this.#store.transaction(() => {
      this.#host(host);
      const round = this.#store.row(`SELECT r.frozen_at, p.seats_json FROM rounds r
        JOIN round_preparations p USING (round_id) WHERE r.round_id=?`, roundId);
      if (!round || round.frozen_at !== null || !json<Id[]>(round, "seats_json").includes(seat)) {
        throw new RuntimeError("ERR_STALE_ROUND");
      }
      const { stage, category, tool } = failure;
      if (!["setup", "model", "submit"].includes(stage) ||
        !["transport_disconnect", "provider_rate_limit", "provider_error", "scope_denied", "schema_invalid",
          "step_exhausted", "round_closed", "runtime_error", "timeout", "unknown"].includes(category) ||
        (tool !== undefined && !/^[a-z_]{1,80}$/u.test(tool))) throw new RuntimeError("ERR_INVALID_INPUT");
      this.#store.run(`INSERT INTO seat_attempt_failures VALUES(?,?,?) ON CONFLICT(round_id, seat)
        DO UPDATE SET failure_json=excluded.failure_json`, roundId, seat, canonicalizeJson({ stage, category, ...(tool ? { tool } : {}) }));
    });
  }

  #frozen(round: Row): FrozenSubmission[] {
    if (round.frozen_at === null) throw new RuntimeError("ERR_WORKFLOW");
    const config = this.#store.settings(String(round.branch));
    return this.#store.rows("SELECT * FROM submissions WHERE round_id=? ORDER BY seat", String(round.round_id)).map(row => {
      const decision = json<DecisionSubmission>(row, "decision_json");
      const behavior = decision.submission_status === "offline_default"
        ? config.seats.find(seat => seat.seat_id === decision.seat_id)?.offline_behavior ?? "hold" : undefined;
      return { decision, content_hash: String(row.content_hash), frozen_at: String(row.frozen_at),
        ...(behavior === undefined ? {} : { offline_behavior: behavior }) };
    });
  }

  #directiveRound(head: TimelineNode, bundle: TurnBundle, frozen: readonly FrozenSubmission[], packets: BriefingPacket[]) {
    // 受理时已封存实发件。同一任职换操作者会使旧试算失效，重新审签仍依据这份原单。
    return directiveRound(head, packets, frozen, bundle, seat => {
      const binding = this.#communication.binding(bundle.branch, seat);
      return !!binding && this.#liveBinding(binding, head);
    });
  }

  #commandContext(branch: Id, roundId: string): CommandContext {
    const head = this.#mustHead(branch);
    const settings = this.#store.settings({ ...head, branch });
    const seats = Object.fromEntries(settings.seats.flatMap(config => {
      const row = this.#communication.binding(branch, config.seat_id);
      if (!row || !this.#liveBinding(row, head, settings)) return [];
      return [[config.seat_id, { operator_id: String(row.operator_id), actor_ids: config.actor_ids, mandate_ids: config.mandate_ids }]];
    }));
    const scenarioEvents = this.#store.rows("SELECT * FROM scenario_events WHERE round_id=?", roundId);
    return { seats, host_operator_ids: ["host"],
      scenario_events: Object.fromEntries(scenarioEvents.map(row => [String(row.event_id), json<ScenarioEvent>(row, "event_json")])) };
  }

  #contextHash(branch: Id, context: CommandContext): string {
    const epochs = this.#store.rows("SELECT seat,session_epoch FROM seat_operator_bindings WHERE branch=? ORDER BY seat", branch);
    return digest([context, epochs, this.#effectiveTradeAgreements(this.#mustHead(branch), branch)]);
  }

  #briefings(roundId: string): BriefingPacket[] {
    return this.#store.rows("SELECT packet_json FROM briefings WHERE round_id=? ORDER BY seat", roundId)
      .map(row => json(row, "packet_json"));
  }

  #offers(roundId: string): FormalOffer[] {
    return this.#store.rows("SELECT * FROM formal_responses WHERE round_id=? ORDER BY offer_id", roundId).map(formalOffer);
  }

  adjudicationInput(host: string, branch: Id): AdjudicationInput {
    return this.#store.transaction(() => {
      this.#host(host);
      const round = this.#round(branch);
      const roundId = String(round.round_id);
      const window = this.#economicWindow(this.#mustHead(branch));
      return {
        anchor: anchor(round), submissions: this.#frozen(round), briefings: this.#briefings(roundId),
        ...(window.version && { economy_rules_version: window.version }),
        economy_start_date: window.start, settlement_date: window.end,
        offers: this.#offers(roundId), scenario_events: this.#commandContext(branch, roundId).scenario_events ?? {},
      };
    });
  }

  validateRulingCommand(host: string, branch: Id, command: WorldCommand): void {
    this.#store.transaction(() => {
      this.#host(host);
      const round = this.#store.currentRound(branch);
      if (!round || round.frozen_at === null) throw new RuntimeError("ERR_WORKFLOW");
      const base = this.#mustHead(branch);
      const window = this.#economicWindow(base);
      this.#checkCommandTime(command, window, window.version === undefined || window.version === "dynamic-market-v2");
      const world = copyWorld(settlementBase(base.snapshot, { prior_allocations: priorAllocations(this.#store, base) }));
      world.tick = Number(round.turn);
      CommandGate.validate(world, command, this.#commandContext(branch, String(round.round_id)));
    });
  }

  trialLedger(host:string, query:{branch:string;bundle_digest:string; payer?:string|undefined; payee?:string|undefined;
    reference_prefix?:string|undefined;offset:number;limit:number}) {
    return this.#store.transaction(()=>{
      this.#host(host);
      const round=this.#round(query.branch);
      const id=String(round.round_id);
      const ticket=loadTrial(this.#store,query.bundle_digest,id);
      if(!ticket || round.frozen_at===null || ticket.context_hash!==this.#contextHash(query.branch,this.#commandContext(query.branch,id)))
        throw new RuntimeError("ERR_STALE_ROUND");
      const preview=json<TurnPreview>(ticket,"preview_json");
      const money=preview.journal.filter(row=>row.type==="money" && (!query.payer || row.payer===query.payer)
        && (!query.payee || row.payee===query.payee) && (!query.reference_prefix || row.reference?.startsWith(query.reference_prefix)));
      const end=query.offset+query.limit;
      const accounts=[...new Set([query.payer,query.payee])].flatMap(actor=>{
        if(!actor || !Object.hasOwn(preview.snapshot.actors,actor)) return [];
        const account=preview.snapshot.actors[actor]!;
        return [{actor,cash:account.cash,currency:account.currency}];
      });
      return {round_id:id,bundle_digest:query.bundle_digest,state_hash:preview.state_hash,preview_digest:preview.preview_digest,
        ...(query.payer && { budget_coverage: (preview.budget_coverage?.filter(row => row.treasury_id === query.payer) ?? []) as NonNullable<TurnPreview["budget_coverage"]> }),
        accounts,total:money.length,rows:money.slice(query.offset,end) as TurnPreview["journal"],next_offset:end<money.length ? end : null};
    });
  }

  async previewTurn(host: string, request: TurnBundle, rules: TurnRules = {}): Promise<TurnPreviewResult> {
    try {
      const { roundId, head, bundle, contextHash, input } = this.#store.transaction(() => {
        this.#host(host);
        if (!request || typeof request !== "object" || !rules || typeof rules !== "object" ||
          Array.isArray(rules) || Object.keys(rules).some(key => !["substrate", "logisticsPolicy", "demographics", "policies", "unit_supply", "support_reviews", "estimate_reviews", "signal_version"].includes(key))) {
          throw new RuntimeError("ERR_INVALID_INPUT");
        }
        const bundle = clone(request);
        requireId(bundle.branch);
        const round = this.#round(bundle.branch);
        if (round.round_id !== bundle.round_id || round.base_hash !== bundle.base_node_hash || round.turn !== bundle.turn) throw new RuntimeError("ERR_STALE_ROUND");
        const roundId = String(round.round_id);
        const context = this.#commandContext(bundle.branch, roundId);
        const regional = this.#store.currentRegion(bundle.branch,bundle.base_node_hash);
        const frozen = this.#frozen(round);
        const packets = this.#briefings(roundId);
        validateBundle(bundle, frozen, packets, this.#offers(roundId),
          new Set(Object.keys(context.scenario_events ?? {})));
        if (regional?.request.enabled) validateRegionalBundle(regional,bundle,frozen.map(s => s.decision));
        const head = this.#mustHead(bundle.branch);
        const window = this.#economicWindow(head);
        if (window.version && window.version !== bundle.rules_version) {
          throw new RuntimeError("ERR_WORKFLOW", "裁定的经济规则与本轮冻结规则不符");
        }
        const { substrate: requested, ...rulesWithoutTopology } = clone(rules);
        const topology = this.#store.mapTopology(head.node_hash, requested ?? this.#store.settings().topology);
        const dynamic = bundle.rules_version === "dynamic-market-v2";
        for (const command of bundle.commands) this.#checkCommandTime(command, window, dynamic);
        for (const [id, event] of Object.entries(context.scenario_events ?? {})) {
          if (!event.apply_phase) continue;
          const ruling = bundle.rulings.find(item => item.source_type === "scenario_event" && item.source_ref === id);
          if (!ruling || (ruling.command_ids.length !== 1 && !["deferred", "rejected_unauthorized"].includes(ruling.outcome))) {
            throw new RuntimeError("ERR_WORKFLOW", "已排期的事件必须单独裁定一次");
          }
        }
        const nextDate = rules.policies?.fx_market && !dynamic ? window.end : undefined;
        const prior = priorAllocations(this.#store, head);
        const original = Object.fromEntries(bundle.rulings.flatMap(ruling => ruling.outcome === "approved_capped" &&
          ruling.requested_qty && ruling.command_ids.length === 1 ? [[ruling.command_ids[0]!, ruling.requested_qty]] : []));
        const directive_round = this.#directiveRound(head, bundle, frozen, packets);
        const input: SettlementInput = { ...rulesWithoutTopology, ...(directive_round && { directive_round }), ...(topology ? { substrate: topology } : {}),
          ...(prior.length && { prior_allocations: prior }),
          ...(dynamic && { economy_version: "dynamic-market-v2", start_date: window.start,
            calendar_day: window.calendarDay, months: window.months }),
          commands: bundle.commands, authority: Object.keys(original).length ? { ...context, original_quantities: original } : context,
          recordRouteFlows: true, ...activeSettlementVersions,
          trade_agreements: this.#effectiveTradeAgreements(head, bundle.branch),
          ...(nextDate && { next_date: nextDate }) };
        return { roundId, head, bundle, contextHash: this.#contextHash(bundle.branch, context), input };
      });
      let preview: TurnPreview;
      try {
        preview = await simulateTurn(settlementBase(head.snapshot, input), input);
        const proven = new Set(preview.receipts.filter(receipt => receipt.status === "applied").map(receipt => receipt.cmd_id));
        const events = new Set(bundle.commands.filter(command => command.source_type === "scenario_event").map(command => command.cmd_id));
        for (const ruling of bundle.rulings) {
          const ref = ruling.condition_resolution?.evidence_ref;
          if (ref && events.has(ref) && !proven.has(ref)) {
            throw new CommandRejection(ref, "invalid_input", "条件引用的剧本事件未实际执行");
          }
        }
      } catch (error) {
        if (error instanceof CommandRejection) {
          if (this.#docket.config(bundle.branch)) this.#mutate(() => this.#review.rejected(roundId, bundle, error));
          throw error;
        }
        const diagnostics = {
          name: error instanceof Error ? error.name : "Error",
          message: error instanceof Error ? error.message : String(error),
          ...(error instanceof ConservationError
            ? { conservation: { metric: error.metric, subject: error.subject, delta: String(error.delta) } } : {}),
        };
        const failure = this.#store.row(`INSERT INTO failed_previews(round_id,bundle_json,replay_input_json,error_json,created_at)
          VALUES(?, ?, ?, ?, ?) RETURNING failure_id`,
        roundId, canonicalizeJson(bundle), canonicalizeJson(input), canonicalizeJson(diagnostics), this.#now())!;
        return { kind: "fault", failure_id: Number(failure.failure_id), message: diagnostics.message };
      }
      return this.#mutate(() => {
        const round = this.#round(bundle.branch);
        const liveContext = this.#commandContext(bundle.branch, roundId);
        if (round.round_id !== roundId || this.#contextHash(bundle.branch, liveContext) !== contextHash) {
          throw new RuntimeError("ERR_STALE_ROUND");
        }
        const bundleDigest = digest([roundId, bundle, contextHash, input, preview.preview_digest]);
        stageTrial(this.#store, bundleDigest, roundId, contextHash,
          canonicalizeJson(bundle), canonicalizeJson(input), canonicalizeJson(preview), this.#now());
        const review = this.#docket.config(bundle.branch)
          ? this.#review.trial(this.#reviewContext(bundle.branch), bundle, bundleDigest, rules, preview) : {};
        return { kind: "valid" as const, bundle_digest: bundleDigest, preview, ...review };
      });
    } catch (error) {
      if (error instanceof CommandRejection) {
        return { kind: "validation", code: error.code, message: error.message, command_id: error.commandId };
      }
      if (error instanceof RuntimeError) return { kind: "validation", code: error.code, message: error.message };
      throw error;
    }
  }

  commitTurn(host: string, branch: Id, bundleDigest: string): TimelineNode {
    const committedNode = this.#store.transaction(() => {
      this.#host(host);
      const committed = this.#store.row("SELECT node_hash FROM timeline_nodes WHERE branch=? AND bundle_digest=?", branch, bundleDigest);
      if (committed) return this.#readAncestor(branch, String(committed.node_hash));
      const round = this.#round(branch);
      const roundId = String(round.round_id);
      const ticket = loadTrial(this.#store, bundleDigest, roundId);
      const context = this.#commandContext(branch, roundId);
      if (round.frozen_at === null || !ticket || ticket.context_hash !== this.#contextHash(branch, context)) {
        throw new RuntimeError("ERR_STALE_ROUND");
      }
      const head = this.#mustHead(branch);
      const bundle = json<TurnBundle>(ticket, "bundle_json");
      const preview = json<TurnPreview>(ticket, "preview_json");
      const submissions = this.#frozen(round);
      const adjudication = this.#docket.config(branch) ? this.#review.approved(this.#reviewContext(branch), bundleDigest) : undefined;
      const input = json<SettlementInput>(ticket, "replay_input_json");
      const packets = this.#briefings(roundId);
      if (digest(input.directive_round ?? null) !== digest(this.#directiveRound(head, bundle, submissions, packets) ?? null)) {
        throw new RuntimeError("ERR_STALE_DRAFT", "组织原单、任职或投递已变更");
      }
      if (Object.entries(activeSettlementVersions).some(([key,v]) => input[key as keyof typeof activeSettlementVersions] !== v)) {
        throw new RuntimeError("ERR_STALE_DRAFT", "结算规则已更新，请重新试算并审核");
      }
      if (adjudication && digest([roundId, bundle, ticket.context_hash, input, preview.preview_digest]) !== bundleDigest) {
        throw new RuntimeError("ERR_STALE_DRAFT", "试算输入与摘要不符");
      }
      const regional = this.#store.currentRegion(branch,head.node_hash);
      if (regional?.request.enabled) validateRegionalBundle(regional,bundle,submissions.map(s => s.decision));
      const owners = validateBundle(bundle, submissions, packets, this.#offers(roundId),
        new Set(Object.keys(context.scenario_events ?? {})));
      const { end: simDate, calendarDay } = this.#economicWindow(head);
      const nodeHash = digest([branch, head.node_hash, simDate, preview.state_hash, bundleDigest]);
      const now = this.#now();
      this.#store.run("INSERT INTO timeline_nodes VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        nodeHash, branch, head.node_hash, preview.snapshot.tick, simDate, preview.state_hash, canonicalizeJson(preview.snapshot),
        bundleDigest, canonicalizeJson({ bundle, submissions, round_id: roundId, ...(regional && { regional }), ...(adjudication ? { adjudication } : {}) }), archiveResult(preview),
        String(ticket.replay_input_json), now);
      savePeriod(this.#store, nodeHash, { start: simDate, calendarDay });
      clearTrials(this.#store, roundId);
      if (regional) this.#store.run("UPDATE regional_plans SET result_hash=? WHERE branch=? AND base_hash=?",nodeHash,branch,head.node_hash);
      if (adjudication) for (const { source, ruling, receipts } of adjudication.items) {
        this.#docket.recordResult(branch, { source_id: source.source_id, node_hash: nodeHash,
          review_digest: adjudication.review_digest, ruling, receipts });
      }
      this.#carry(head, branch, nodeHash, preview);
      this.#store.run("INSERT INTO factual_receipts VALUES(?, 'host', ?)", nodeHash,
        canonicalizeJson({ node_hash: nodeHash, turn: bundle.turn, archive_version: 2 }));
      for (const submission of submissions) {
        const seat = submission.decision.seat_id;
        const commandIds = new Set([...owners].filter(([, owner]) => owner === seat).map(([id]) => id));
        const baseScope = this.#store.settings({ ...head,branch }).scopes.find(item => item.seat_id === seat);
        const scope = baseScope && { ...baseScope, ...this.#store.transportOverride(branch, seat) };
        const settlements = scope?.allowed_query_views.includes("logistics") && preview.snapshot.monetary
          ? settlementsAt(preview.snapshot, preview.logistics, new Set(scope.owned_actor_ids)) : [];
        const facts = projectFacts(preview.receipts, commandIds, this.#measurements()?.good_units, preview.markets);
        const endOfPeriod = (nextDate: string) =>
          new Date(Date.parse(nextDate + "T00:00:00Z") - 86_400_000).toISOString().slice(0, 10);
        const failure = submission.decision.submission_status === "offline_default"
          ? this.#store.row("SELECT failure_json FROM seat_attempt_failures WHERE round_id=? AND seat=?", roundId, seat) : undefined;
        const receipt: SeatReceipt = {
          ...(settlements.length ? { settlements } : {}),
          ...(failure ? { submission_failure: json<SeatAttemptFailure>(failure, "failure_json") } : {}),
          node_hash: nodeHash, turn: bundle.turn, submission_status: submission.decision.submission_status,
          facts, decisions: decisionItems(submission.decision, { bundle, submissions }, preview.receipts, facts),
          period: { from: head.sim_date, through: endOfPeriod(simDate), published_at: simDate,
            months: (preview.months ?? []).map(row => endOfPeriod(row.date).slice(0, 7)) },
        };
        this.#store.run("INSERT INTO factual_receipts VALUES(?, ?, ?)", nodeHash, seatAudience(seat), canonicalizeJson(receipt));
        const binding = this.#communication.binding(branch, seat);
        const briefed = binding && this.#liveBinding(binding) ? this.#notice(binding, roundId) : undefined;
        const handover = binding && this.#liveBinding(binding) && this.#communication.inbox(bindingAudience(binding)).some(message =>
          message.kind === "handover" && message.base_node_hash === head.node_hash);
        if (binding && (briefed || handover)) {
          const node = this.#store.lookupNode(nodeHash)!;
          // 本期原单及凭据已留存。新节点的简报只能按发布日仍有效的任期投递。
          if (binding.political_appointment && !this.#liveBinding(binding, node)) continue;
          this.#communication.add({ ...bindingAudience(binding), kind: "receipt", base: nodeHash, round: roundId,
            payload: { receipt, decisions: receipt.decisions!,
              packet: this.#packet(node, { branch, base_node_hash: nodeHash, turn: node.snapshot.tick }, seat) } });
        }
      }
      if (this.#store.run("UPDATE branches SET head_hash=? WHERE branch=? AND head_hash=? AND epoch=?",
        nodeHash, branch, head.node_hash, Number(round.epoch)) !== 1) throw new RuntimeError("ERR_STALE_ROUND");
      this.#store.run("UPDATE round_preparations SET state='committed' WHERE round_id=?", roundId);
      return this.#store.lookupNode(nodeHash)!;
    });
    this.#notifyWaiters();
    return committedNode;
  }

  readArchivedNode(host: string, branch: Id, nodeHash: string) {
    this.#host(host);
    return this.#readAncestor(branch, nodeHash);
  }

  /** 供本期工程反馈使用。新节点只需要本期实付的工资凭据。 */
  worksPayments(host: string, branch: Id): TurnPreview["journal"] | undefined {
    this.#host(host);
    const head = this.#mustHead(branch);
    const current = readHandover(this.#store, head);
    return current || head.snapshot.period_state ? current?.works : this.readSettlementJournal(host, branch, head.node_hash);
  }

  /** 主持核账专用。期内可能已交接数次，沿本分支回溯至同一经济期的结算。 */
  readSettlementJournal(host: string, branch: Id, nodeHash: string): TurnPreview["journal"] | undefined {
    this.#host(host);
    return this.#journalAt(this.#readAncestor(branch, nodeHash));
  }

  #journalAt(node: TimelineNode) {
    const nodeHash = node.node_hash;
    if (!node.snapshot.tick) return undefined;
    const row = this.#store.row(`WITH RECURSIVE period(hash,parent) AS (
      SELECT node_hash,parent_hash FROM timeline_nodes WHERE node_hash=?
      UNION ALL SELECT n.node_hash,n.parent_hash FROM timeline_nodes n
        JOIN period p ON n.node_hash=p.parent WHERE n.world_tick=?
    ) SELECT json_extract(n.preview_json,'$.journal') AS journal FROM period p
      JOIN timeline_nodes n ON n.node_hash=p.hash WHERE n.preview_json IS NOT NULL LIMIT 1`,
      nodeHash, node.snapshot.tick);
    return row?.journal ? json<TurnPreview["journal"]>(row, "journal") : undefined;
  }

  #readAncestor(branch: Id, nodeHash: string): TimelineNode {
    const head = this.#mustHead(branch);
    if (head.node_hash === nodeHash) return head;
    if (!this.#store.hasAncestor(head.node_hash, nodeHash)) throw new RuntimeError("ERR_SCOPE");
    return this.#store.lookupNode(nodeHash)!;
  }

  readReceipt(token: string, nodeHash: string): SeatReceipt {
    return this.#withSeat(token, binding => {
      const messages = this.#communication.inbox(bindingAudience(binding));
      const item = messages.find(message =>
        message.kind === "receipt" && message.base_node_hash === nodeHash);
      const inherited = messages
        .flatMap(message => message.payload.inherited ?? []).find(entry => entry.payload.receipt?.node_hash === nodeHash);
      const receipt = item?.payload.receipt ?? inherited?.payload.receipt;
      if (!receipt) throw new RuntimeError("ERR_SCOPE");
      const decisions = item?.payload.decisions ?? inherited?.payload.decisions;
      const archived = receipt.decisions || decisions === undefined ? receipt : { ...receipt, decisions };
      const publications = this.#briefingAccess(binding);
      const current = publications.find(row => row.node.node_hash === nodeHash);
      if (!current || !this.#effectivePayloads(bindingAudience(binding)).some(({ payload }) => payload.receipt?.node_hash === nodeHash)) {
        return archived;
      }
      return { ...archived, summary: this.#projectReceipt(archived, current, publications).summary };
    });
  }

  #projectReceipt(archived: SeatReceipt, current: { packet: BriefingPacket; scope: VisibilityScope; node: TimelineNode },
    publications: readonly { packet: BriefingPacket; scope: VisibilityScope; node: TimelineNode }[]) {
    const nodeHash = archived.node_hash;
    const opening = publications.find(row => row.node.node_hash === current.node.parent_node_hash)?.packet;
    const stored = this.#store.row(`SELECT json_extract(preview_json,'$.budget_coverage') AS coverage,
      json_extract(preview_json,'$.months') AS months FROM timeline_nodes WHERE node_hash=?`, nodeHash);
    const months = stored?.months ? json<NonNullable<TurnPreview["months"]>>(stored, "months").map(row => row.month) :
      current.node.snapshot.economy_month === undefined ? [] : [current.node.snapshot.economy_month];
    const allowedActors = new Set(current.scope.owned_actor_ids);
    const source = this.#economyReceipt(nodeHash);
    const disclosedBatches = new Map(archived.settlements?.map(batch =>
      [batch.batch_id, new Set(batch.payments.map(line => canonicalizeJson(line)))]));
    const settlements = current.scope.allowed_query_views.includes("logistics") && disclosedBatches.size
      ? settlementsAt(current.node.snapshot, source?.logistics, allowedActors).flatMap(batch => {
        const issued = disclosedBatches.get(batch.batch_id);
        return issued ? [{ ...batch, payments: batch.payments.filter(line => issued.has(canonicalizeJson(line))) }] : [];
      })
      : [];
    return { settlements, summary: projectReceiptSummary(current.node, current.scope, current.packet, opening, months, settlements,
      stored?.coverage ? json<NonNullable<TurnPreview["budget_coverage"]>>(stored, "coverage") : []) };
  }

  #effectiveReceipt(binding: Row, nodeHash: string, publications: readonly { packet: BriefingPacket; scope: VisibilityScope; node: TimelineNode }[]) {
    const source = this.#effectivePayloads(bindingAudience(binding)).find(({ payload }) => payload.receipt?.node_hash === nodeHash);
    if (!source?.payload.receipt) throw new RuntimeError("ERR_SCOPE");
    const archived = source.payload.receipt;
    const current = publications.find(row => row.node.node_hash === nodeHash);
    const decisions = archived.decisions ?? source.payload.decisions;
    // An acknowledged handover may carry own historical decisions but not live ledger authority.
    const receipt: SeatReceipt = {
      ...receiptHead(archived), facts: archived.facts, ...(decisions ? { decisions } : {}),
      ...(current ? this.#projectReceipt(archived, current, publications) : {}),
    };
    return { receipt, source: source.message_id, scope: digest([binding.session_epoch, bindingAudience(binding),
      this.#communication.scope(String(binding.seat), String(binding.branch)), current?.scope ?? null, source.message_id,
      receipt.settlements ?? [], receipt.summary ?? null]) };
  }

  modelReceiptPage(token: string, nodeHash: string, query: ReceiptQuery) {
    return this.#withSeat(token, binding => {
      const { receipt, source, scope } = this.#effectiveReceipt(binding, nodeHash, this.#briefingAccess(binding));
      return receiptPage(receipt, source, scope, query);
    });
  }

  modelDocument(token: string, messageId: Id) {
    return this.#withSeat(token, binding => {
      const source = this.#effectivePayloads(bindingAudience(binding)).find(item => item.message_id === messageId);
      if (!source) throw new RuntimeError("ERR_SCOPE");
      const { note, narrative, activity_digest, correction_of } = source.payload;
      return { message_id: messageId, note, narrative, activity_digest, correction_of };
    });
  }

  modelHistory(token: string, reference = false, includeFacts = false) {
    return this.#withSeat(token, binding => {
      const entries = this.#effectivePayloads(bindingAudience(binding));
      const receipts = new Map<string, { message_id: string; delivery_message_id: string; receipt: SeatReceipt }>();
      for (const entry of entries) {
        const receipt = entry.payload.receipt;
        if (receipt && !receipts.has(receipt.node_hash)) receipts.set(receipt.node_hash, { message_id: entry.message_id, delivery_message_id: entry.delivery_message_id, receipt });
      }
      const publications = this.#briefingAccess(binding);
      const goodUnits = includeFacts ? this.#measurements()?.good_units : undefined;
      const executionFacts = (facts: readonly import("./contracts.js").SeatFact[]) => facts.map(
        ({ cmd_id, status, applied_qty, unit, budget, procurement }) => ({
          cmd_id, status, applied_qty, unit, budget, procurement: procurement?.map(row => ({
            ...row, unit: row.unit ?? goodUnits?.[row.good_id],
          })),
        }));
      const activitySummary = (items: readonly ActivityFeedEntry[]) => items.slice(-2).map(({ seat_id, country, item }) =>
        ({ seat_id, country, id: item.item_id, title: item.title, detail: item.detail.slice(0, 140) }));
      return {
        messages: entries.filter(({ payload }) => payload.note || payload.correction_of || payload.activity_digest || payload.narrative)
          .slice(0, reference ? 12 : 6).map(({ message_id, delivery_message_id, payload }) => ({
            message_id, delivery_message_id, ...(payload.note ? { note: payload.note.slice(0, reference ? 1500 : 320) } : {}),
            ...(payload.correction_of ? { correction_of: payload.correction_of } : {}),
            ...(payload.narrative ? { narrative: payload.narrative.text_markdown.slice(0, reference ? 1800 : 420) } : {}),
            ...(payload.activity_digest ? { activity_digest: {
              activity_round_id: payload.activity_digest.activity_round_id, turn: payload.activity_digest.turn,
              public_statements: reference ? payload.activity_digest.public_statements.slice(-4) : activitySummary(payload.activity_digest.public_statements),
              direct_messages: reference ? payload.activity_digest.direct_messages.slice(-4) : activitySummary(payload.activity_digest.direct_messages),
              ...(payload.activity_digest.domestic_initiatives ?
                { domestic_initiatives: reference ? payload.activity_digest.domestic_initiatives.slice(-4) : activitySummary(payload.activity_digest.domestic_initiatives) } : {}),
            } } : {}),
          })),
        receipts: [...receipts.values()].slice(0, 24).map(({ message_id, delivery_message_id, receipt }, index) => {
          const head = { message_id, delivery_message_id, ...receiptHead(receipt) };
          if (!reference && index >= 2 && !includeFacts) return head;
          if (!reference && index >= 2) return { ...head, facts: executionFacts(receipt.facts) };
          const effective = this.#effectiveReceipt(binding, receipt.node_hash, publications).receipt;
          if (reference) return { ...head, ...effective };
          const summary = effective.summary ? { fiscal: effective.summary.fiscal, treasury_cash: effective.summary.treasury_cash,
            inventories: effective.summary.inventories.slice(0, 6) } : null;
          return { ...head, summary, ...(includeFacts ? { facts: executionFacts(effective.facts) } : {}), decisions: (effective.decisions ?? []).map(item => ({
            item_id: item.intent.item_id, effective_month: decisionEffectiveMonth(item.intent), ruling: item.ruling?.outcome,
            command_ids: item.facts.map(fact => fact.cmd_id), order: item.intent.raw_order.slice(0, 240),
          })) };
        }),
        carry: this.#carryItems(binding),
      };
    });
  }

  #carryItems(binding: Row) {
    const target = bindingAudience(binding);
    const eligible = this.#effectivePayloads(target).map(entry => entry.payload);
    const confirmed = new Set(eligible.flatMap(payload => (payload.receipt?.decisions ?? payload.decisions ?? [])
      .flatMap(({ intent, ruling }) => intent.carried_from && ruling?.outcome !== "deferred"
        ? [digest(intent.carried_from)] : [])));
    return eligible.flatMap(payload => {
      const receipt = payload.receipt;
      if (!receipt) return [];
      return (receipt.decisions ?? payload.decisions ?? []).flatMap(({ intent, ruling }) => {
        if (ruling?.outcome !== "deferred" ||
          confirmed.has(digest({ receipt_node: receipt.node_hash, item_id: intent.item_id }))) return [];
        const effective_month = decisionEffectiveMonth(intent);
        const pending = pendingLetter(intent);
        return effective_month || pending ? [{ receipt_node: receipt.node_hash, intent, ...(effective_month && { effective_month }),
          ...(pending && { pending_letter: true }) }] : [];
      });
    });
  }

  seatCarryItems(token: string) {
    return this.#withSeat(token, binding => this.#carryItems(binding));
  }

  history(token: string): readonly BriefingPacket[] {
    return this.#withSeat(token, binding => this.#communication.inbox(bindingAudience(binding))
      .reverse().flatMap(message => message.kind === "briefing" ? [message.payload.packet!] :
        message.payload.inherited?.flatMap(item => item.payload.packet?.round_id ? [item.payload.packet] : []) ?? []));
  }

  undoTurn(host: string, branch: Id): TimelineNode {
    const head = this.#store.transaction(() => {
      this.#host(host);
      const head = this.#mustHead(branch);
      if (head.parent_node_hash === null) throw new RuntimeError("ERR_WORKFLOW");
      const plan = this.#plan(branch);
      if (plan) this.#voidPlan(plan);
      for (const message of this.#communication.messages(branch)) {
        if (message.base_node_hash !== head.node_hash || message.kind === "correction") continue;
        this.#communication.correct(message);
        const binding = message.payload.packet && this.#communication.binding(branch, message.seat_id);
        if (!binding) continue;
        const current = bindingAudience(binding);
        if (current.participant !== message.participant_id && this.#communication.transportPublications(current)
          .some(item => item.message.message_id === message.message_id)) this.#communication.correct(message, current);
      }
      this.#communication.invalidate("branch=? AND base_hash=? AND kind!='correction'", branch, head.node_hash);
      this.#store.run("UPDATE branches SET head_hash=?, epoch=epoch+1 WHERE branch=?", head.parent_node_hash, branch);
      const epoch = Number(this.#store.row("SELECT epoch FROM branches WHERE branch=?", branch)!.epoch);
      this.#store.run("INSERT INTO withdrawals VALUES(?, ?, ?, ?)", branch, head.node_hash, epoch, this.#now());
      return this.#mustHead(branch);
    });
    this.#notifyWaiters();
    return head;
  }

  forkBranch(host: string, branch: Id, fromNode: string): TimelineNode {
    requireId(branch);
    return this.#store.transaction(() => {
      this.#host(host);
      const parent = this.#store.lookupNode(fromNode);
      if (!parent) throw new RuntimeError("ERR_SCOPE");
      if (this.#store.row("SELECT branch FROM branches WHERE branch=?", branch)) throw new RuntimeError("ERR_WORKFLOW");
      this.#store.run("INSERT INTO branches(branch,head_hash) VALUES(?, ?)", branch, parent.node_hash);
      return parent;
    });
  }

  timeline(host: string): TimelineSummary[] {
    return this.#store.transaction(() => {
      this.#host(host);
      return this.#store.rows(`SELECT node_hash,branch,sim_date,world_tick FROM timeline_nodes
        ORDER BY world_tick DESC,created_at DESC,node_hash`).map(row => ({
        node_hash: String(row.node_hash), branch: String(row.branch), sim_date: String(row.sim_date), tick: Number(row.world_tick),
      }));
    });
  }

  async replay(host: string, branch: Id): Promise<readonly { node_hash: string; state_hash: string }[]> {
    const { stages, baseTopology } = this.#store.transaction(() => {
      this.#host(host);
      const stages = this.#store.ancestors(this.#mustHead(branch).node_hash).reverse().map(node => ({
        node, archived: this.#store.row("SELECT replay_input_json,preview_json FROM timeline_nodes WHERE node_hash=?", node.node_hash)!,
        amendment: this.#store.row("SELECT amendment_json FROM preparation_amendments WHERE node_hash=?", node.node_hash),
        government: this.#store.row(`SELECT d.change_json,p.period_start FROM government_changes c JOIN government_drafts d
          ON d.draft_id=c.draft_id AND d.version=c.version LEFT JOIN node_periods p ON p.node_hash=c.node_hash WHERE c.node_hash=?`, node.node_hash),
        map: this.#mapWorkspace.change(node.node_hash),
      }));
      return { stages, baseTopology: this.#store.settings().topology };
    });
    const opening = stages[0]!.node;
    let snapshot = opening.snapshot;
    let topology = baseTopology;
    const mapDeltas: NonNullable<(typeof stages)[number]["map"]>["topology_delta"][] = [];
    if (digest(snapshot) !== opening.state_hash) throw new Error("期初快照摘要不一致");
    const result = [{ node_hash: opening.node_hash, state_hash: opening.state_hash }];
    for (const { node, archived, amendment, government, map } of stages.slice(1)) {
      if (map) {
        if (map.topology_delta.provinces.length || map.topology_delta.railways.length) {
          topology = mergeMapTopology(topology, map.topology_delta);
          mapDeltas.push(map.topology_delta);
        }
        snapshot = verifyMapChange(snapshot, node, map, topology);
        result.push({ node_hash: node.node_hash, state_hash: node.state_hash });
        continue;
      }
      if (amendment || government) {
        if (government) snapshot = applyGovernmentChange(snapshot, json(government, "change_json"),
          government.period_start ? String(government.period_start) : null);
        else {
          const record = json<OpeningAmendment | { kind: "formation"; change: FormationChange }>(amendment!, "amendment_json");
          if (record.kind === "formation") {
            const result = evaluateFormations(snapshot, record.change, node.sim_date);
            if (!result.snapshot || record.change.base_node_hash !== node.parent_node_hash || record.change.branch !== node.branch) {
              throw new Error("编制修订重放失败 " + node.node_hash);
            }
            snapshot = result.snapshot;
          } else snapshot = applyOpeningAmendment(snapshot, record);
        }
        if (digest(snapshot) !== node.state_hash || canonicalizeJson(snapshot) !== canonicalizeJson(node.snapshot)) {
          throw new Error("期初修订重放摘要不一致 " + node.node_hash);
        }
        result.push({ node_hash: node.node_hash, state_hash: node.state_hash });
        continue;
      }
      const input = json<SettlementInput>(archived, "replay_input_json");
      if (mapDeltas.length && canonicalizeJson(input.substrate ?? null) !==
        canonicalizeJson(mapDeltas.reduce((value, delta) => mergeMapTopology(value, delta), input.substrate) ?? null)) {
        throw new Error("回合归档缺少祖先地图拓扑 " + node.node_hash);
      }
      // 未声明版本的旧档沿用原有口径，不能用今日规则重写历史节点。
      const replayed = await simulateTurn(settlementBase(snapshot, input),
        { allocation_version: 1, pool_accounting_version: 1, sovereign_accounting_version: 1, fiscal_terms_version: 1, ...input });
      if (replayed.state_hash !== node.state_hash || !matchesArchivedResult(replayed, String(archived.preview_json)) ||
        canonicalizeJson(replayed.snapshot) !== canonicalizeJson(node.snapshot)) throw new Error("离线重放与节点不一致 " + node.node_hash);
      snapshot = replayed.snapshot;
      result.push({ node_hash: node.node_hash, state_hash: replayed.state_hash });
    }
    return result;
  }

  chronicle(host: string, nodeHash: string): unknown {
    return this.#store.transaction(() => {
      this.#host(host);
      const node = this.#store.row("SELECT bundle_json,created_at FROM timeline_nodes WHERE node_hash=?", nodeHash);
      if (!node) throw new RuntimeError("ERR_SCOPE");
      const facts = this.#store.rows("SELECT audience,receipt_json FROM factual_receipts WHERE node_hash=? ORDER BY audience", nodeHash);
      const government = this.#store.row(`SELECT d.change_json,d.draft_id,d.version,c.digest FROM government_changes c JOIN government_drafts d
        ON d.draft_id=c.draft_id AND d.version=c.version WHERE c.node_hash=?`, nodeHash);
      const amended = this.#store.row("SELECT amendment_json FROM preparation_amendments WHERE node_hash=?", nodeHash);
      const map = this.#mapWorkspace.change(nodeHash);
      return { node_hash: nodeHash, ...(government ? { government_change: json(government, "change_json"),
        government_approval: { draft_id: government.draft_id, version: government.version, digest: government.digest } } : {}),
        ...(map ? { map_change: map } : {}),
        ...(amended ? { amendment: json(amended, "amendment_json") } : {}), created_at: node.created_at, archive: node.bundle_json ? json(node, "bundle_json") : null,
        receipts: Object.fromEntries(facts.map(row => [String(row.audience),
          row.audience === "host" ? this.#economyReceipt(nodeHash) : json(row, "receipt_json")])),
        narratives: this.#store.rows("SELECT * FROM narrative_reports WHERE node_hash=? ORDER BY audience,version", nodeHash),
        withdrawals: this.#store.rows("SELECT branch,epoch,withdrawn_at FROM withdrawals WHERE node_hash=? ORDER BY branch,epoch", nodeHash) };
    });
  }

  previewFailure(host: string, failureId: number): unknown {
    return this.#store.transaction(() => {
      this.#host(host);
      const row = this.#store.row(`SELECT f.*,r.base_hash FROM failed_previews f
        JOIN rounds r ON r.round_id=f.round_id WHERE failure_id=?`, failureId);
      if (!row) throw new RuntimeError("ERR_SCOPE");
      return { base_node_hash: row.base_hash, bundle: json(row, "bundle_json"),
        replay_input: json(row, "replay_input_json"), diagnostics: json(row, "error_json") };
    });
  }

  saveNarrative(host: string, nodeHash: string, text: string, seat?: Id): NarrativeReport {
    return this.#mutate(() => {
      this.#host(host);
      if (typeof text !== "string" || !text.trim()) throw new RuntimeError("ERR_INVALID_INPUT");
      const audience = seat === undefined ? "host" : seatAudience(seat);
      if (!this.#store.row("SELECT 1 AS present FROM factual_receipts WHERE node_hash=? AND audience=?", nodeHash, audience)) {
        throw new RuntimeError("ERR_SCOPE");
      }
      const last = this.#store.row("SELECT MAX(version) AS version FROM narrative_reports WHERE node_hash=? AND audience=?", nodeHash, audience);
      const version = Number(last?.version ?? 0) + 1;
      const now = this.#now();
      this.#store.run("INSERT INTO narrative_reports VALUES(?, ?, ?, ?, ?)", nodeHash, audience, version, text, now);
      const report = { node_hash: nodeHash, version, text_markdown: text, created_at: now };
      if (seat !== undefined) {
        const node = this.#store.lookupNode(nodeHash)!;
        const binding = this.#communication.binding(node.branch, seat);
        const informed = binding && this.#store.row(`SELECT 1 AS known FROM delivery_drafts WHERE branch=? AND seat=?
          AND participant=? AND base_hash=? AND kind='receipt' AND state IN ('draft','approved','delivered')`,
        node.branch, seat, bindingAudience(binding).participant, nodeHash);
        if (binding && informed) this.#communication.add({ ...bindingAudience(binding), base: nodeHash,
          kind: "narrative", payload: { narrative: report } });
      }
      return report;
    });
  }

  readNarrative(token: string, nodeHash: string, version: number): NarrativeReport {
    return this.#withSeat(token, binding => {
      const report = this.#communication.inbox(bindingAudience(binding)).find(message => message.kind === "narrative" &&
        message.base_node_hash === nodeHash && message.payload.narrative?.version === version)?.payload.narrative;
      if (!report) throw new RuntimeError("ERR_SCOPE");
      return report;
    });
  }

  #seatCountryAndKind(node: TimelineNode, seatId: Id): {
    readonly country: Id | null;
    readonly seat_kind: ActivityBriefing["seat_kind"];
  } {
    const political = politicalSeats(node).find(item => item.seat.seat_id === seatId);
    if (political) return { country: political.country, seat_kind: "executive" };
    const actor = actorFromSeat(node, seatId);
    if (actor) {
      const jurCountry = node.snapshot.politics?.jurisdictions[actor.jurisdiction]?.country;
      const inferred = jurCountry ?? (actor.id.includes("/") ? actor.id.split("/")[0] : actor.jurisdiction);
      return { country: inferred || null, seat_kind: "political_actor" };
    }
    const config = this.#store.settings(node.branch).seats.find(item => item.seat_id === seatId);
    const firstActorId = config?.actor_ids[0];
    const actorCountry = firstActorId ? node.snapshot.actors[firstActorId]?.country_id : undefined;
    return { country: actorCountry ?? null, seat_kind: "seat" };
  }

  #activityFeedFor(
    branch: Id,
    headHash: string,
    seatId: Id,
    limit = 40,
  ): { readonly publicStatements: ActivityFeedEntry[]; readonly directMessages: ActivityFeedEntry[] } {
    const withdrawn = new Set(
      this.#store.rows("SELECT node_hash FROM withdrawals WHERE branch=?", branch).map(row => String(row.node_hash)),
    );
    if (this.#docket.config(branch)) {
      // A private submission is not a publication. Consult this participant's actual mail, including corrections.
      const binding = this.#communication.binding(branch, seatId);
      const delivered = binding ? this.#currentMessages(bindingAudience(binding)).reverse().flatMap(message => {
        const data = message.payload.activity_digest;
        return data && !withdrawn.has(message.base_node_hash) && this.#store.hasAncestor(headHash, message.base_node_hash) ? [data] : [];
      }) : [];
      return { publicStatements: delivered.flatMap(data => data.public_statements).slice(0, limit),
        directMessages: delivered.flatMap(data => data.direct_messages).slice(0, limit) };
    }
    const rounds = this.#store.rows(
      `SELECT activity_round_id, branch, base_hash, turn, sim_date
       FROM activity_rounds WHERE state='closed' ORDER BY created_at DESC, rowid DESC`,
    );
    const publicStatements: ActivityFeedEntry[] = [];
    const directMessages: ActivityFeedEntry[] = [];
    for (const roundRow of rounds) {
      const roundBranch = String(roundRow.branch);
      const baseHash = String(roundRow.base_hash);
      if (withdrawn.has(baseHash)) continue;
      if (!this.#store.hasAncestor(headHash, baseHash)) continue;
      if (roundBranch !== branch && (baseHash === headHash || this.#docket.config(roundBranch))) continue;

      const roundId = String(roundRow.activity_round_id);
      const turn = Number(roundRow.turn);
      const simDate = String(roundRow.sim_date);
      const node = this.#store.lookupNode(baseHash);
      const subs = this.#store.rows(
        "SELECT seat, submission_json, submitted_at FROM activity_submissions WHERE activity_round_id=? ORDER BY seat",
        roundId,
      );
      for (const subRow of subs) {
        const sub = json<ActivitySubmission>(subRow, "submission_json");
        const sender = sub.seat_id;
        const country = node ? this.#seatCountryAndKind(node, sender).country : null;
        const submittedAt = String(subRow.submitted_at);
        for (const item of sub.items) {
          const entry: ActivityFeedEntry = {
            activity_round_id: roundId,
            turn,
            sim_date: simDate,
            seat_id: sender,
            country,
            item,
            submitted_at: submittedAt,
          };
          if (item.visibility === "public" && publicStatements.length < limit) {
            publicStatements.push(entry);
          } else if (item.visibility === "direct" && item.target_seat_id === seatId && directMessages.length < limit) {
            directMessages.push(entry);
          }
        }
      }
      if (publicStatements.length >= limit && directMessages.length >= limit) break;
    }
    return { publicStatements, directMessages };
  }

  #buildActivityBriefing(
    head: TimelineNode,
    branch: Id,
    activityRoundId: Id,
    deadline: string,
    seatId: Id,
  ): ActivityBriefing {
    const { country, seat_kind } = this.#seatCountryAndKind({ ...head, branch }, seatId);
    const settings = this.#store.settings();
    const window = this.#economicWindow(head, settings);
    const world = head.snapshot;
    const allowedCountries = new Set(country ? [country] : (this.#store.settings(branch).scopes
      .find(scope => scope.seat_id === seatId)?.owned_actor_ids ?? []).flatMap(id => {
      const actor = world.actors[id];
      return actor ? [actor.country_id] : [];
    }));
    const markets = Object.values(world.market_zones)
      .filter(zone => allowedCountries.has(zone.country_id))
      .map(zone => ({
        id: zone.id,
        name: zone.name,
        currency: zone.decree?.unit_of_account ?? zone.currency,
        prices: { ...zone.prices },
      }));
    const latestFiscal = country
      ? (world.fiscal_reports ?? []).filter(row => row.country_id === country).at(-1)
      : undefined;
    const jurisdictions = new Set(
      Object.values(world.politics?.jurisdictions ?? {})
        .filter(j => allowedCountries.has(j.country))
        .map(j => j.id),
    );
    const activeMatters = Object.values(world.politics?.matters ?? {})
      .filter(m => m.phase !== "enacted" && m.phase !== "rejected" &&
        (jurisdictions.has(m.jurisdiction) || allowedCountries.has(m.jurisdiction)))
      .map(m => ({
        id: m.id,
        title: m.title,
        kind: m.kind,
        phase: m.phase,
        deadline: m.deadline,
      }));
    const feed = this.#activityFeedFor(branch, head.node_hash, seatId, 30);
    const publicOverview: ActivityPublicOverview = {
      country,
      markets,
      institutions: country ? Object.values(world.government?.countries[country]?.nodes ?? {})
        .filter(node => node.kind === "institution" && !node.retired && node.lawful && node.evidence.status === "verified")
        .map(({ id, name, kind }) => ({ id, name, kind })) : [],
      public_services: Object.values(world.waterborne?.voyages ?? {})
        .filter(voyage => voyage.public_service && ["candidate", "committed"].includes(voyage.stage))
        .map(voyage => ({
          corridor_id: voyage.link_id,
          departure_date: new Date(voyage.departure_day * 86_400_000).toISOString().slice(0, 10),
        })),
      ...(latestFiscal ? {
        macro: {
          month: Number(latestFiscal.month ?? 0),
          currency: typeof latestFiscal.currency === "string" ? latestFiscal.currency : null,
          unemployment_rate: Number(latestFiscal.unemployment_rate ?? 0),
          avg_l1_satisfaction: Number(latestFiscal.avg_l1_satisfaction ?? 0),
          ...(latestFiscal.avg_l2_satisfaction !== undefined ? { avg_l2_satisfaction: Number(latestFiscal.avg_l2_satisfaction) } : {}),
          ...(latestFiscal.avg_public_satisfaction !== undefined ? { avg_public_satisfaction: Number(latestFiscal.avg_public_satisfaction) } : {}),
          ...(latestFiscal.avg_unrest !== undefined ? { avg_unrest: Number(latestFiscal.avg_unrest) } : {}),
          avg_price_index: Number(latestFiscal.avg_price_index ?? 0),
          tax_total: Number(latestFiscal.tax_total ?? 0),
          spend_total: Number(latestFiscal.spend_total ?? 0),
          fiscal_balance: Number(latestFiscal.fiscal_balance ?? 0),
          sovereign_debt_outstanding: Number(latestFiscal.sovereign_debt_outstanding ?? 0),
          suspended_banks: Number(latestFiscal.suspended_banks ?? 0),
        },
      } : {}),
      active_matters: activeMatters,
      recent_public_activities: feed.publicStatements,
      direct_messages: feed.directMessages,
    };
    const local = regionalNotice(this.#store.currentRegion(branch,head.node_hash),seatId);
    const office_work=officeNotices({...head,branch},window.start,seatId);
    const speaker = politicalSeats({...head,branch}).find(p=>p.seat.seat_id===seatId);
    return {
      ...(speaker && {political_identity:this.#politicalIdentity(speaker)}),
      ...(local.length && { regional_tasks: local }),
      ...(office_work.length && {office_work}),
      activity_round_id: activityRoundId,
      branch,
      base_node_hash: head.node_hash,
      turn: world.tick + 1,
      sim_date: head.sim_date,
      ...(settings.months_per_turn === undefined && !window.version ? {} : { settlement_date: window.end }),
      deadline,
      seat_id: seatId,
      seat_kind,
      country,
      ...this.#pendingCases(branch, seatId, head.node_hash),
      public_overview: publicOverview,
    };
  }

  #ensurePreActivityInvitationsDelivered(branch: Id, seatId: Id, participant: Id): void {
    const pending = this.#store.rows(
      `SELECT draft_id, version, digest, state FROM delivery_drafts
       WHERE branch=? AND seat=? AND participant=? AND kind IN ('invitation','handover') AND state IN ('draft','approved')
       ORDER BY version`,
      branch, seatId, participant,
    );
    for (const row of pending) {
      const ref: DraftVersion = { draft_id: String(row.draft_id), version: Number(row.version), digest: String(row.digest) };
      if (row.state === "draft") this.#communication.approve(ref);
      this.#communication.deliver(ref);
    }
  }

  #activityRoundSummary(row: Row): ActivityRoundSummary {
    const roundId = String(row.activity_round_id);
    const subRows = this.#store.rows(
      "SELECT seat, submission_json FROM activity_submissions WHERE activity_round_id=? ORDER BY seat",
      roundId,
    );
    const submittedSeats = subRows.map(item => String(item.seat));
    let activeSeats = 0;
    let quietSeats = 0;
    let publicStatements = 0;
    let directMessages = 0;
    let gmInitiatives = 0;
    for (const subRow of subRows) {
      const sub = json<ActivitySubmission>(subRow, "submission_json");
      if (sub.activity_status === "quiet") quietSeats += 1;
      else activeSeats += 1;
      for (const item of sub.items) {
        if (item.visibility === "public") publicStatements += 1;
        else if (item.visibility === "direct") directMessages += 1;
        if (item.kind !== "internal_prep" && item.kind !== "office_work" &&
            (item.visibility === "gm_only" || item.kind === "policy_initiative" || item.kind === "local_petition")) {
          gmInitiatives += 1;
        }
      }
    }
    return {
      activity_round_id: roundId,
      branch: String(row.branch),
      base_node_hash: String(row.base_hash),
      turn: Number(row.turn),
      sim_date: String(row.sim_date),
      deadline: String(row.deadline),
      state: row.state === "closed" ? "closed" : "open",
      seats: json<Id[]>(row, "seats_json"),
      submitted_seats: submittedSeats,
      stats: {
        active_seats: activeSeats,
        quiet_seats: quietSeats,
        public_statements: publicStatements,
        direct_messages: directMessages,
        gm_initiatives: gmInitiatives,
      },
    };
  }

  openActivityRound(
    host: string,
    branch: Id,
    options: {
      readonly deadline: string;
      readonly seat_ids?: readonly Id[] | undefined;
      readonly include_political_actors?: boolean | undefined;
      readonly notes?: Record<Id, string> | undefined;
      readonly auto_deliver?: boolean | undefined;
    },
  ): ActivityRoundSummary {
    const summary = this.#store.transaction(() => {
      this.#host(host);
      const head = this.#mustHead(branch);
      const participants = this.#docket.participants(branch);
      const existingOpen = this.#store.row("SELECT 1 AS present FROM activity_rounds WHERE branch=? AND state='open'", branch);
      if (existingOpen || this.#politicalWindow(branch)) throw new RuntimeError("ERR_WORKFLOW");

      const parsed = new Date(options.deadline);
      if (!Number.isFinite(parsed.valueOf()) || !/Z$/u.test(options.deadline)) throw new RuntimeError("ERR_INVALID_INPUT");
      const deadline = parsed.toISOString();
      if (deadline <= this.#now()) throw new RuntimeError("ERR_WORKFLOW");

      const includePolitical = options.include_political_actors ?? true;
      const autoDeliver = options.auto_deliver ?? true;
      const allocation = this.#regionalCycle(branch,head);
      const configuredSeats = this.#store.settings(branch).seats.filter(seat => seat.tier === 2 || allocation?.active.includes(seat.seat_id));
      let selected: Id[];
      if (options.seat_ids !== undefined) {
        uniqueIds(options.seat_ids);
        const allowedSet = new Set(configuredSeats.map(s => s.seat_id));
        if (!options.seat_ids.every(id => allowedSet.has(id))) throw new RuntimeError("ERR_SCOPE");
        selected = [...options.seat_ids];
      } else {
        selected = configuredSeats
          .filter(seat => {
            if (!includePolitical && actorFromSeat(head, seat.seat_id)) return false;
            const binding = this.#communication.binding(branch, seat.seat_id);
            return Boolean(binding && this.#liveBinding(binding));
          })
          .map(seat => seat.seat_id);
      }
      if (participants) {
        if (options.seat_ids && digest([...participants].sort()) !== digest([...selected].sort())) throw new RuntimeError("ERR_SCOPE");
        selected = participants;
      }
      if (selected.length === 0 || allocation?.active.some(id => !selected.includes(id))) throw new RuntimeError("ERR_SCOPE");

      if (options.notes && (autoDeliver || Object.keys(options.notes).some(id => !selected.includes(id)))) {
        throw new RuntimeError("ERR_SCOPE");
      }
      const boundList: Row[] = [];
      for (const seatId of selected) {
        const binding = this.#communication.binding(branch, seatId);
        if (!binding || !this.#liveBinding(binding)) throw new RuntimeError("ERR_WORKFLOW");
        boundList.push(binding);
      }

      const activityRoundId = digest(["activity", branch, head.node_hash, this.#now(), newToken()]);
      const createdAt = this.#now();
      this.#store.run(
        "INSERT INTO activity_rounds VALUES(?,?,?,?,?,?,?,?,?,NULL)",
        activityRoundId, branch, head.node_hash, head.snapshot.tick + 1, head.sim_date,
        deadline, "open", canonicalizeJson(selected), createdAt,
      );

      for (const binding of boundList) {
        const target = bindingAudience(binding);
        const briefing = this.#buildActivityBriefing(head, branch, activityRoundId, deadline, target.seat);
        const draft = this.#communication.add({
          ...target,
          kind: "activity",
          base: head.node_hash,
          round: activityRoundId,
          payload: { activity: briefing, ...(options.notes?.[target.seat] ? { note: options.notes[target.seat] } : {}) },
        });
        if (autoDeliver) {
          this.#ensurePreActivityInvitationsDelivered(branch, target.seat, target.participant);
          const ref: DraftVersion = { draft_id: draft.draft_id, version: draft.version, digest: draft.digest };
          this.#communication.approve(ref);
          this.#communication.deliver(ref);
        }
      }

      const created = this.#store.row("SELECT * FROM activity_rounds WHERE activity_round_id=?", activityRoundId)!;
      return this.#activityRoundSummary(created);
    });
    this.#notifyWaiters();
    return summary;
  }

  seatActivityStatus(token: string, branch: Id): ActivitySeatStatusResult {
    return this.#withSeat(token, binding => this.#activityStatus(binding, branch));
  }

  #activityStatus(binding: Row, branch: Id): ActivitySeatStatusResult {
      if (String(binding.branch) !== branch) throw new RuntimeError("ERR_SCOPE");
      const head = this.#mustHead(branch);
      const row = this.#store.row(
        "SELECT * FROM activity_rounds WHERE branch=? AND state='open' AND base_hash=?",
        branch, head.node_hash,
      );
      if (!row) return { round: null, briefing: null, submitted: false };

      const round = this.#activityRoundSummary(row);
      const seatId = String(binding.seat);
      if (!round.seats.includes(seatId)) return { round: null, briefing: null, submitted: false };

      const target = bindingAudience(binding);
      const message = this.#currentMessages(target).reverse().find(entry =>
        entry.kind === "activity" && entry.round_id === round.activity_round_id && entry.payload.activity?.seat_id === seatId);
      const submitted = Boolean(this.#store.row(
        "SELECT 1 AS present FROM activity_submissions WHERE activity_round_id=? AND seat=?",
        round.activity_round_id, seatId,
      ));
      if (this.#docket.config(branch)) {
        if (!message?.payload.activity) return { round: null, briefing: null, submitted: false };
        const { stats: _stats, ...own } = round;
        return { round: { ...own, seats: [seatId], submitted_seats: submitted ? [seatId] : [] },
          briefing: { ...message.payload.activity, deadline: round.deadline }, submitted };
      }
      return {
        round,
        briefing: message?.payload.activity ? { ...message.payload.activity, deadline: round.deadline } : null,
        submitted,
      };
  }

  submitActivity(token: string, submission: ActivitySubmission): { readonly content_hash: string } {
    const result = this.#withSeat(token, binding => {
      const seatId = String(binding.seat);
      const branch = String(binding.branch);
      if (seatId !== submission.seat_id || branch !== submission.branch) throw new RuntimeError("ERR_SCOPE");
      if (!idPattern.test(submission.activity_round_id) || !idPattern.test(submission.submission_id)) {
        throw new RuntimeError("ERR_INVALID_INPUT");
      }
      if (!["active", "quiet"].includes(submission.activity_status) || !Array.isArray(submission.items)) {
        throw new RuntimeError("ERR_INVALID_INPUT");
      }
      if ((submission.activity_status === "quiet") !== (submission.items.length === 0) || submission.items.length > 12) {
        throw new RuntimeError("ERR_INVALID_INPUT");
      }
      const seenItemIds = new Set<string>();
      for (const item of submission.items) {
        if (!idPattern.test(item.item_id) || seenItemIds.has(item.item_id)) throw new RuntimeError("ERR_INVALID_INPUT");
        seenItemIds.add(item.item_id);
        if (!item.title.trim() || !item.detail.trim()) throw new RuntimeError("ERR_INVALID_INPUT");
        if (!["public_statement", "policy_initiative", "coalition_outreach", "local_petition", "diplomatic_note", "internal_prep","office_work"].includes(item.kind)) {
          throw new RuntimeError("ERR_INVALID_INPUT");
        }
        if (!["public", "direct", "gm_only"].includes(item.visibility)) throw new RuntimeError("ERR_INVALID_INPUT");
        if (item.visibility === "direct" && (!item.target_seat_id || !idPattern.test(item.target_seat_id))) {
          throw new RuntimeError("ERR_INVALID_INPUT");
        }
      }

      const head = this.#mustHead(branch);
      const row = this.#store.row(
        "SELECT * FROM activity_rounds WHERE activity_round_id=? AND branch=? AND state='open'",
        submission.activity_round_id, branch,
      );
      if (!row || String(row.base_hash) !== submission.base_node_hash || head.node_hash !== String(row.base_hash) ||
        Number(row.turn) !== submission.turn) {
        throw new RuntimeError("ERR_STALE_ROUND");
      }
      const round = this.#activityRoundSummary(row);
      if (!round.seats.includes(seatId) || (this.#docket.config(branch) && !this.#activityStatus(binding, branch).briefing)) {
        throw new RuntimeError("ERR_SCOPE");
      }
      if (this.#now() >= String(row.deadline)) throw new RuntimeError("ERR_FROZEN");

      const work=submission.items.filter(i=>i.kind==="office_work" || i.office_work!==undefined);
      if (work.length) {
        const delivered=this.#activityStatus(binding,branch).briefing?.office_work ?? [];
        const current=officeNotices({...head,branch},this.#economicWindow(head).start,seatId);
        const tasks=new Set<string>();
        for (const item of work) {
          const {notice}=checkOfficeItem(item,delivered);
          const id=digest(notice);
          if (tasks.has(id) || !current.some(n=>digest(n)===id)) throw new RuntimeError("ERR_SCOPE","同一待办不得重复或越权办理");
          tasks.add(id);
        }
      }
      const contentHash = digest(clone(submission));
      const target = bindingAudience(binding);
      const existing = this.#store.row(
        "SELECT content_hash, participant FROM activity_submissions WHERE activity_round_id=? AND seat=?",
        submission.activity_round_id, seatId,
      );
      if (existing) {
        if (existing.participant === target.participant && existing.content_hash === contentHash) {
          return { content_hash: contentHash };
        }
        throw new RuntimeError("ERR_WORKFLOW");
      }

      this.#docket.recordUses({ ...head, branch }, seatId, "activity", submission.activity_round_id, submission.model_source);
      this.#store.run(
        "INSERT INTO activity_submissions VALUES(?,?,?,?,?,?,?)",
        submission.activity_round_id, seatId, target.participant, submission.submission_id,
        canonicalizeJson(submission), contentHash, this.#now(),
      );
      // 保留交单原文。只有主持可见的动议进入问答提示，私人信件不作自动转询。
      if (this.#docket.config(branch)) for (const item of submission.items) {
        if (!["policy_initiative", "local_petition"].includes(item.kind) || item.visibility === "direct" ||
          !/(?:请|需|请求|要求|提请|希望|恳请|待).{0,18}(?:核实|核对|查明|调查|调阅|复查|回告|访谈|转询|求证|确认|查证)|(?:主持|GM).{0,10}(?:问询|答复)/iu.test(item.detail)) continue;
        const request_id = digest(["initiative", submission.activity_round_id, item.item_id]);
        const id = "gm-question/" + digest([branch, seatId, target.participant, request_id]);
        const question: SeatQuestionInput = { phase_id: submission.activity_round_id, request_id, category: "inquiry",
          text: ("动议求证 · " + item.item_id + " · " + item.title + "\n" + item.detail).slice(0, 8000) };
        this.#store.ensureGmQuestionArrivals();
        this.#store.run("INSERT INTO gm_questions VALUES(?,?,?,?,?,?,?,?,?)", id, branch, question.phase_id,
          "activity", seatId, target.participant, head.node_hash, canonicalizeJson(question), this.#now());
        this.#store.run("INSERT INTO gm_question_arrivals(question_id) VALUES(?)", id);
      }
      return { content_hash: contentHash };
    });
    this.#notifyWaiters();
    return result;
  }

  closeActivityRound(
    host: string,
    branch: Id,
    options: { readonly activity_round_id?: Id | undefined; readonly relay_to_inboxes?: boolean | undefined } = {},
  ): ActivityRoundClosedResult {
    const result = this.#store.transaction(() => {
      this.#host(host);
      const head = this.#mustHead(branch);
      const row = options.activity_round_id
        ? this.#store.row("SELECT * FROM activity_rounds WHERE activity_round_id=? AND branch=?", options.activity_round_id, branch)
        : this.#store.row("SELECT * FROM activity_rounds WHERE branch=? AND state='open'", branch);
      if (!row || row.state !== "open") throw new RuntimeError("ERR_WORKFLOW");

      const activityRoundId = String(row.activity_round_id);
      const closedAt = this.#now();
      this.#store.run("UPDATE activity_rounds SET state='closed', closed_at=? WHERE activity_round_id=?", closedAt, activityRoundId);

      const subRows = this.#store.rows(
        "SELECT seat, submission_json, content_hash, submitted_at FROM activity_submissions WHERE activity_round_id=? ORDER BY seat",
        activityRoundId,
      );
      const node = this.#store.lookupNode(String(row.base_hash)) ?? head;
      const strict = !!this.#docket.config(branch);
      const submissions: { readonly seat_id: Id; readonly content_hash: string; readonly submission: ActivitySubmission }[] = [];
      const publicStatements: ActivityFeedEntry[] = [];
      const directMessages: ActivityFeedEntry[] = [];
      const gmInitiatives: ActivityFeedEntry[] = [];

      for (const subRow of subRows) {
        const submission = json<ActivitySubmission>(subRow, "submission_json");
        if (strict) this.#docket.collectActivity(submission, String(subRow.content_hash));
        submissions.push({
          seat_id: String(subRow.seat),
          content_hash: String(subRow.content_hash),
          submission,
        });
        const country = this.#seatCountryAndKind(node, submission.seat_id).country;
        const submittedAt = String(subRow.submitted_at);
        for (const item of submission.items) {
          const entry: ActivityFeedEntry = {
            activity_round_id: activityRoundId,
            turn: Number(row.turn),
            sim_date: String(row.sim_date),
            seat_id: submission.seat_id,
            country,
            item,
            submitted_at: submittedAt,
          };
          if (item.visibility === "public") publicStatements.push(entry);
          else if (item.visibility === "direct") directMessages.push(entry);
          if (item.kind !== "internal_prep" && item.kind !== "office_work" &&
            (item.visibility === "gm_only" || item.kind === "policy_initiative" || item.kind === "local_petition")) {
            gmInitiatives.push(entry);
          }
        }
      }

      let relayedMessages = 0;
      const relayToInboxes = options.relay_to_inboxes ?? true;
      if (relayToInboxes && (publicStatements.length > 0 || directMessages.length > 0 || gmInitiatives.length > 0)) {
        const allBindings = this.#store.rows("SELECT seat FROM seat_operator_bindings WHERE branch=? ORDER BY seat", branch);
        for (const rowBinding of allBindings) {
          const b = this.#communication.binding(branch, String(rowBinding.seat));
          if (!b || !this.#liveBinding(b)) continue;
          const target = bindingAudience(b);
          const seatMeta = this.#seatCountryAndKind(node, target.seat);
          const seatCountry = seatMeta.country;
          const seatDirect = directMessages.filter(e => e.item.target_seat_id === target.seat);
          const relevantPublic = publicStatements.filter(e =>
            e.seat_id !== target.seat &&
            (e.country === seatCountry || e.item.kind === "public_statement" || e.item.kind === "diplomatic_note"),
          );
          const domesticInitiatives = seatMeta.seat_kind !== "political_actor"
            ? gmInitiatives.filter(e => e.seat_id !== target.seat && seatCountry !== null && e.country === seatCountry &&
              (!strict || e.item.visibility === "public"))
            : [];
          if (seatDirect.length === 0 && relevantPublic.length === 0 && domesticInitiatives.length === 0) continue;

          const digestPayload: ActivityDigestPayload = {
            activity_round_id: activityRoundId,
            turn: Number(row.turn),
            sim_date: String(row.sim_date),
            public_statements: relevantPublic,
            direct_messages: seatDirect,
            ...(domesticInitiatives.length > 0 ? { domestic_initiatives: domesticInitiatives } : {}),
          };
          this.#ensurePreActivityInvitationsDelivered(branch, target.seat, target.participant);
          const draft = this.#communication.add({
            ...target,
            kind: "activity",
            base: head.node_hash,
            payload: {
              note: `T${Number(row.turn)} (${String(row.sim_date)}) 常规活动轮汇总`,
              activity_digest: digestPayload,
            },
          });
          const ref: DraftVersion = { draft_id: draft.draft_id, version: draft.version, digest: draft.digest };
          this.#communication.approve(ref);
          this.#communication.deliver(ref);
          relayedMessages += 1;
        }
      }

      const closedRow = this.#store.row("SELECT * FROM activity_rounds WHERE activity_round_id=?", activityRoundId)!;
      return {
        round: this.#activityRoundSummary(closedRow),
        submissions,
        public_statements: publicStatements,
        direct_messages: directMessages,
        gm_initiatives: gmInitiatives,
        relayed_messages: relayedMessages,
      };
    });
    this.#notifyWaiters();
    return result;
  }

  /** Blocks until a round trigger condition matches, an internal waiter notifies, deadline/timeout expires, or signal aborts. */
  async #waitWithTrigger<T>(
    authorize: () => void,
    options: {
      readonly timeout_ms?: number | undefined;
      readonly poll_interval_ms?: number | undefined;
      readonly signal?: AbortSignal | undefined;
      readonly event_only?: boolean | undefined;
    },
    evaluate: (startedAt: number, timeoutMs: number) => { readonly result: T } | { readonly deadlineMs: number | null },
  ): Promise<T> {
    const timeoutMs = options.timeout_ms ?? 300_000;
    const pollIntervalMs = options.poll_interval_ms ?? 1_000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 3_600_000) throw new RuntimeError("ERR_INVALID_INPUT");
    if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 25 || pollIntervalMs > 10_000) throw new RuntimeError("ERR_INVALID_INPUT");
    this.#store.transaction(authorize);
    options.signal?.throwIfAborted();

    const startedAt = Date.now();
    const initial = evaluate(startedAt, timeoutMs);
    if ("result" in initial) return initial.result;

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let poller: ReturnType<typeof setInterval> | undefined;

      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        if (poller !== undefined) clearInterval(poller);
        this.#roundWaiters.delete(check);
        options.signal?.removeEventListener("abort", onAbort);
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(options.signal?.reason ?? new Error("Aborted"));
      };

      const scheduleTimer = (deadlineMs: number | null) => {
        if (timer !== undefined) clearTimeout(timer);
        const remainingTimeout = Math.max(1, startedAt + timeoutMs - Date.now());
        const remainingDeadline = deadlineMs !== null && Number.isFinite(deadlineMs)
          ? Math.max(1, deadlineMs - this.#clock().getTime())
          : remainingTimeout;
        const waitMs = Math.max(1, Math.min(remainingTimeout, remainingDeadline, 2_147_483_647));
        timer = setTimeout(check, waitMs);
      };

      const check = () => {
        if (settled) return;
        try {
          const step = evaluate(startedAt, timeoutMs);
          if ("result" in step) {
            settled = true;
            cleanup();
            resolve(step.result);
            return;
          }
          scheduleTimer(step.deadlineMs);
        } catch (error) {
          settled = true;
          cleanup();
          reject(error);
        }
      };

      this.#roundWaiters.add(check);
      if (!options.event_only) poller = setInterval(check, pollIntervalMs);
      if (options.signal) options.signal.addEventListener("abort", onAbort, { once: true });
      scheduleTimer(initial.deadlineMs);
    });
  }

  startHostRun(host: string, branch: Id, runId: Id): void {
    requireId(runId);
    this.#store.transaction(() => {
      this.#host(host);
      this.#mustHead(branch);
      const credential = this.#store.row("SELECT token_hash FROM credentials WHERE role='host'")!;
      this.#store.ensureGmQuestionArrivals();
      this.#hostRun = beginHostRun(this.#store, runId, branch, digest(["host-inbox", credential.token_hash, this.#saveIdentity]));
    });
  }

  hostInboxState(host: string, branch: Id) {
    return this.#store.transaction(() => {
      this.#host(host);
      this.#mustHead(branch);
      return inboxState(this.#store, branch);
    });
  }

  waitForHostEvents(host: string, branch: Id, options: {
    readonly run_id: Id;
    readonly cursor?: HostCursor | undefined;
    readonly timeout_ms?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  }) {
    const run = this.#hostRun;
    const cursor = options.cursor;
    return this.#waitWithTrigger<HostEventResult>(() => {
      this.#host(host);
      this.#mustHead(branch);
      if (!run || run.id !== options.run_id || run.branch !== branch) throw new RuntimeError("ERR_STALE_ROUND");
      if (cursor && (cursor.branch !== branch || cursor.campaign !== run.campaign)) throw new RuntimeError("ERR_SCOPE");
    }, { ...options, event_only: true }, (start, timeout) => {
      if (this.#closed) return { result: { reason: "runtime_closed", branch, run_id: options.run_id,
        cursor: cursor ?? null, questions: [], phases: [], milestones: [] } };
      return this.#store.transaction(() => {
        const active = run!;
        const input: HostCursor = {
          campaign: active.campaign, branch, run_id: active.id,
          question_after: cursor?.question_after ?? 0,
          history_through: cursor?.history_through ?? inboxState(this.#store, branch).question_sequence,
          history_answers_through: cursor?.history_answers_through ??
            Number(this.#store.row("SELECT MAX(sequence) AS sequence FROM gm_question_answers")?.sequence ?? 0),
          events: cursor?.run_id === active.id ? cursor.events : [],
        };
        const rows = hostQuestions(this.#store, branch, input);
        const page = rows.slice(0, 8);
        const after = Number(page.at(-1)?.arrival ?? input.question_after);
        const head = this.#mustHead(branch);
        const epoch = Number(this.#store.row("SELECT epoch FROM branches WHERE branch=?", branch)!.epoch);
        const phases = hostPhases(this.#store, active, this.#clock().getTime(), head.node_hash, epoch);
        const seen = new Set(input.events);
        const milestones = phases.flatMap(({ events, phase_id, phase, turn }) => events.flatMap(kind => {
          const id = phase_id + "/" + kind;
          if (seen.has(id)) return [];
          seen.add(id);
          return [{ id, kind, phase_id, phase, turn }];
        }));
        const withdrawals = hostWithdrawals(this.#store, active).filter(event => !seen.has(event.id));
        for (const event of withdrawals) seen.add(event.id);
        const adjudication = this.#adjudicationEvents(host, branch, head.snapshot.tick + 1).filter(event => !seen.has(event.id));
        for (const event of adjudication) seen.add(event.id);
        const events = [...milestones, ...withdrawals, ...adjudication];
        if (page.length || events.length || Date.now() - start >= timeout) {
          return { result: {
            reason: page.length || events.length ? "host_events" : "wait_timeout",
            branch, run_id: active.id, node_hash: head.node_hash,
            cursor: { ...input, events: [...seen],
              question_after: rows.length > page.length ? after : Math.max(after, input.history_through) },
            questions: page.map(row => ({ sequence: Number(row.arrival), ...this.#question(row) })),
            more_questions: rows.length > page.length,
            phases: phases.map(({ events: _events, ...status }) => status), milestones: events,
          } };
        }
        const deadlines = phases.filter(phase => phase.communication_open).map(phase => Date.parse(phase.deadline));
        return { deadlineMs: deadlines.length ? Math.min(...deadlines) : null };
      });
    });
  }

  waitForSeatLetters(host: string, branch: Id, options: { readonly phase_id: Id; readonly after: number; readonly after_answer?: number | undefined;
    readonly timeout_ms?: number | undefined; readonly signal?: AbortSignal | undefined }): Promise<SeatMailSignal> {
    return this.#waitWithTrigger<SeatMailSignal>(() => { this.#host(host); this.#mustHead(branch); },
      { ...options, event_only: true }, (start, timeout) => {
      if (this.#closed) return { result: { reason: "runtime_closed", recipients: [] } };
      const window = this.#mailWindow(branch);
      if (!window || window.id !== options.phase_id) return { result: { reason: "no_active_round", recipients: [] } };
      const recipients = this.#communication.pendingLetters(branch, options.after).flatMap(row => {
        const target = this.#communication.binding(branch, String(row.recipient_seat));
        return target && this.#liveBinding(target) && bindingAudience(target).participant === row.recipient_participant
          ? [{ seat_id: String(row.recipient_seat), sequence: Number(row.sequence) }] : [];
      });
      const answers = options.after_answer === undefined ? [] : this.#store.rows(`SELECT q.seat,q.participant,MAX(a.sequence) AS sequence
        FROM gm_questions q JOIN gm_question_answers a ON q.question_id=a.question_id
        WHERE q.branch=? AND q.phase_id IN (?,?) AND a.sequence>? GROUP BY q.seat,q.participant`,
        branch, window.id, this.#consultedActivity(branch, window.id), options.after_answer)
        .flatMap(row => {
          const binding = this.#communication.binding(branch, String(row.seat));
          return binding && this.#liveBinding(binding) && bindingAudience(binding).participant === row.participant
            ? [{ seat_id: String(row.seat), sequence: Number(row.sequence) }] : [];
        });
      if (recipients.length || answers.length) return { result: { reason: "letters_pending", recipients, ...(answers.length ? { answers } : {}) } };
      if (Date.now() - start >= timeout) return { result: { reason: "timeout", recipients: [] } };
      return { deadlineMs: Date.parse(window.deadline) };
    });
  }

  waitForOwnLetters(token: string, options: { readonly phase_id: Id; readonly after: number;
    readonly timeout_ms?: number | undefined; readonly signal?: AbortSignal | undefined }): Promise<SeatLetter[]> {
    const target = bindingAudience(this.#binding(token));
    return this.#waitWithTrigger<SeatLetter[]>(() => { this.#binding(token); }, { ...options, event_only: true }, (start, timeout) => {
      if (this.#closed) return { result: [] };
      this.#binding(token);
      const received = this.#communication.letters(target, options.after, true);
      if (received.length) return { result: received };
      const window = this.#mailWindow(target.branch);
      if (!window || window.id !== options.phase_id || Date.now() - start >= timeout) return { result: [] };
      return { deadlineMs: Date.parse(window.deadline) };
    });
  }

  waitForRound(
    host: string,
    branch: Id,
    options: {
      readonly round_id?: Id | undefined;
      readonly timeout_ms?: number | undefined;
      readonly poll_interval_ms?: number | undefined;
      readonly signal?: AbortSignal | undefined;
    } = {},
  ): Promise<RoundWaitResult> {
    if (options.round_id !== undefined) requireId(options.round_id);
    return this.#waitWithTrigger<RoundWaitResult>(() => { this.#host(host); this.#mustHead(branch); }, options, (startedAt, timeoutMs) => {
      const waited_ms = Date.now() - startedAt;
      if (this.#closed) {
        return {
          result: {
            reason: "runtime_closed", waited_ms, branch, round_id: null, turn: null,
            submitted_count: 0, total_seats: 0, pending_seats: [], status: null,
          },
        };
      }
      const status = this.roundStatus(host, branch);
      if (!status.round || (options.round_id !== undefined && status.round.round_id !== options.round_id)) {
        return {
          result: {
            reason: "no_active_round", waited_ms, branch,
            round_id: status.round?.round_id ?? null, turn: status.round?.turn ?? null,
            submitted_count: 0, total_seats: 0, pending_seats: [], status,
          },
        };
      }
      const total = status.round.states.length;
      const pending = status.round.states.filter(s => s.status === "pending").map(s => s.seat_id);
      const submitted = total - pending.length;
      const deadlineMs = Date.parse(status.round.deadline);
      let reason: WaitTriggerReason | undefined;
      if (status.round.frozen) reason = "already_frozen";
      else if (pending.length === 0) reason = "all_submitted";
      else if (deadlineMs <= this.#clock().getTime()) reason = "deadline_reached";
      else if (waited_ms >= timeoutMs) reason = "timeout";
      if (reason) {
        return {
          result: {
            reason, waited_ms, branch,
            round_id: status.round.round_id ?? null, turn: status.round.turn,
            submitted_count: submitted, total_seats: total, pending_seats: pending, status,
          },
        };
      }
      return { deadlineMs };
    });
  }

  waitForActivityRound(
    host: string,
    branch: Id,
    options: {
      readonly activity_round_id?: Id | undefined;
      readonly timeout_ms?: number | undefined;
      readonly poll_interval_ms?: number | undefined;
      readonly signal?: AbortSignal | undefined;
    } = {},
  ): Promise<ActivityRoundWaitResult> {
    if (options.activity_round_id !== undefined) requireId(options.activity_round_id);
    return this.#waitWithTrigger<ActivityRoundWaitResult>(() => { this.#host(host); this.#mustHead(branch); }, options, (startedAt, timeoutMs) => {
      const waited_ms = Date.now() - startedAt;
      if (this.#closed) {
        return {
          result: {
            reason: "runtime_closed", waited_ms, branch, activity_round_id: null, turn: null,
            submitted_count: 0, total_seats: 0, pending_seats: [], round: null,
          },
        };
      }
      const round = this.#store.transaction(() => {
        this.#host(host);
        this.#mustHead(branch);
        const row = options.activity_round_id
          ? this.#store.row("SELECT * FROM activity_rounds WHERE activity_round_id=? AND branch=?", options.activity_round_id, branch)
          : this.#store.row("SELECT * FROM activity_rounds WHERE branch=? AND state='open' ORDER BY rowid DESC LIMIT 1", branch);
        return row ? this.#activityRoundSummary(row) : null;
      });
      if (!round) {
        return {
          result: {
            reason: "no_active_round", waited_ms, branch, activity_round_id: null, turn: null,
            submitted_count: 0, total_seats: 0, pending_seats: [], round: null,
          },
        };
      }
      const submittedSet = new Set(round.submitted_seats);
      const pending = round.seats.filter(s => !submittedSet.has(s));
      const submitted = round.seats.length - pending.length;
      const deadlineMs = Date.parse(round.deadline);
      let reason: WaitTriggerReason | undefined;
      if (round.state === "closed") reason = "already_closed";
      else if (pending.length === 0) reason = "all_submitted";
      else if (deadlineMs <= this.#clock().getTime()) reason = "deadline_reached";
      else if (waited_ms >= timeoutMs) reason = "timeout";
      if (reason) {
        return {
          result: {
            reason, waited_ms, branch, activity_round_id: round.activity_round_id, turn: round.turn,
            submitted_count: submitted, total_seats: round.seats.length, pending_seats: pending, round,
          },
        };
      }
      return { deadlineMs };
    });
  }

  listActivityRounds(host: string, branch: Id): readonly ActivityRoundSummary[] {
    return this.#store.transaction(() => {
      this.#host(host);
      this.#mustHead(branch);
      return this.#store.rows(
        "SELECT * FROM activity_rounds WHERE branch=? ORDER BY rowid DESC",
        branch,
      ).map(row => this.#activityRoundSummary(row));
    });
  }

  seatActivityFeed(token: string, branch: Id, limit = 40): {
    readonly public_statements: readonly ActivityFeedEntry[];
    readonly direct_messages: readonly ActivityFeedEntry[];
  } {
    return this.#withSeat(token, binding => {
      if (String(binding.branch) !== branch) throw new RuntimeError("ERR_SCOPE");
      const head = this.#mustHead(branch);
      const { publicStatements, directMessages } = this.#activityFeedFor(branch, head.node_hash, String(binding.seat), limit);
      return { public_statements: publicStatements, direct_messages: directMessages };
    });
  }
}
