import {
  activeAppointment, applyGovernmentChange, applyOpeningAmendment, canonicalizeJson, CommandGate, CommandRejection, ConservationError, copyWorld,
  effectiveGrants, mergeMapTopology, politicalCaseStatus, simulateTurn, strategicCapacity,
  type CanonicalWorldSnapshot, type GovernmentChange, type OpeningAmendment, type CapacityReport, type CommandContext, type CommandReceipt, type Id, type LogisticsResult, type MapEditChange, type TurnOptions, type TurnPreview, type WorldCommand,
} from "@worldsim/core";
import type {
  AdjudicationInput, AtlasDecisionItem, AtlasSeat, AtlasTimeline, AtlasView, BriefingPacket, CampaignSettings, DecisionSubmission, FrozenSubmission, OperatorType, QueryView,
  FormalOffer, NarrativeReport, RoundAnchor, RoundStatus, ScenarioEvent, SeatArchive, SeatOperatorBinding, SeatReceipt, TimelineNode, TimelineSummary,
  DeliveryDraft, GovernmentDisclosure, PoliticalIdentity, RoundPreparation, SeatMessage, TurnBundle, TurnPreviewResult, TurnRules, WorkbenchLedger, WorkbenchMap, WorkbenchMeasurements,
  CountryEconomyView, EconomyTimePoint, MarketDetailView, PopulationView,
  ActivityBriefing, ActivityDigestPayload, ActivityFeedEntry, ActivityItem, ActivityPublicOverview, ActivityRoundClosedResult, ActivityRoundSummary, ActivityRoundWaitResult, ActivitySeatStatusResult, ActivitySubmission, RoundWaitResult, WaitTriggerReason,
} from "./contracts.js";
import { validateBundle } from "./adjudication.js";
import { createMapProjection } from "./map-projection.js";
import { capacityCatalog, capacitySnapshot } from "./ledger-projection.js";
import { currenciesAt, settlementsAt } from "./currency-view.js";
import { populationRows } from "./population.js";
import { createBriefing, ErrorProjector, projectFacts, RuntimeError } from "./visibility.js";
import { CampaignStore, digest, newToken, tokenHash, type Row } from "./store.js";
import { Communications, audience as bindingAudience, type Audience, type DraftVersion } from "./communications.js";
import { actorFromSeat, actorSeatId, governmentProjection, politicalSeats, type PoliticalSeat } from "./government-seats.js";
import { GovernmentWorkspace, type GovernmentDraftRef, type GovernmentPosition } from "./government-workspace.js";
import { agendaFor, PoliticalWorkspace, type PoliticalSubmission } from "./political-workspace.js";
import { transportActivity } from "./transport-activity.js";
import { economyAccess, economyAccounts, economyBanks, economyGoods, economyPoint, economyUnits, fxReserve,
  marketLinks, marketPopulation } from "./economy-projection.js";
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

type ArchivedDecisions = { bundle: TurnBundle; submissions: FrozenSubmission[] };

function decisionItems(decision: DecisionSubmission, archive: ArchivedDecisions, facts: readonly CommandReceipt[],
  scopedFacts?: SeatReceipt["facts"]): AtlasDecisionItem[] {
  return decision.items.map(intent => {
    const ruling = archive.bundle.rulings.find(item => item.source_type === "seat_item" && item.source_ref === intent.item_id &&
      (item.source_seat_id === undefined || item.source_seat_id === decision.seat_id));
    if (!ruling) return { intent, facts: [] };
    const { outcome, quantity_cap, authority_basis, evidence, condition_resolution } = ruling;
    const safeRuling = { outcome, ...(quantity_cap === undefined || scopedFacts ? {} : { quantity_cap }),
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

function turnDate(simDate: string, turns: number, monthsPerTurn = 3): string {
  const date = new Date(simDate);
  const day = date.getUTCDate();
  date.setUTCMonth(date.getUTCMonth() + monthsPerTurn * turns, 1);
  const end = new Date(date);
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  date.setUTCDate(Math.min(day, end.getUTCDate()));
  return date.toISOString().slice(0, 10);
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
  validateMeasurements(settings.measurements);
  if (settings.months_per_turn !== undefined && settings.months_per_turn !== 1 && settings.months_per_turn !== 3) {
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
      Object.keys(model).some(key => !["requested_model", "reported_model", "request_id", "message_ids", "memory_version", "prompt_version"].includes(key))) {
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
      Object.keys(item).some(key => !["item_id", "raw_order", "mode_hint", "conditional"].includes(key))) {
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
}

export class CampaignRuntime {
  readonly #store: CampaignStore;
  readonly #clock: () => Date;
  readonly #communication: Communications;
  readonly #government: GovernmentWorkspace;
  readonly #politics: PoliticalWorkspace;
  readonly #economyPoints = new Map<string, Map<string, EconomyTimePoint>>();
  readonly #mapWorkspace: MapWorkspace;
  readonly #roundWaiters = new Set<() => void>();
  #closed = false;

  constructor(path: string, clock = () => new Date(), private readonly legacyMeasurements?: WorkbenchMeasurements,
    mapSubstrate?: MountedMapSubstrate) {
    validateMeasurements(legacyMeasurements);
    this.#store = new CampaignStore(path);
    this.#clock = clock;
    this.#communication = new Communications(this.#store, () => this.#now());
    this.#government = new GovernmentWorkspace(this.#store);
    this.#politics = new PoliticalWorkspace(this.#store);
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

  #now(): string { return this.#clock().toISOString(); }

  #measurements() { return this.#store.settings().measurements ?? this.legacyMeasurements; }

  initialize(config: CampaignSettings, opening: CanonicalWorldSnapshot, simDate: string): string {
    validateSettings(config, opening);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(simDate) || Number.isNaN(Date.parse(simDate)) ||
      new Date(simDate).toISOString().slice(0, 10) !== simDate) throw new RuntimeError("ERR_INVALID_INPUT");
    return this.#store.initialize(config, opening, simDate, this.#now());
  }

  #authenticateRoot(token: string, roles: readonly string[]): string {
    const row = this.#store.row("SELECT role FROM credentials WHERE token_hash=?", tokenHash(token));
    if (!row || !roles.includes(String(row.role))) throw new RuntimeError("ERR_AUTHENTICATION");
    return String(row.role);
  }

  #host(token: string): void { this.#authenticateRoot(token, ["host"]); }

  #binding(token: string): Row {
    const row = this.#store.row(`SELECT b.*,g.person AS political_person,g.appointment AS political_appointment,
      g.office AS political_office,g.participant FROM seat_operator_bindings b
      LEFT JOIN government_binding_subjects g ON g.token_hash=b.token_hash WHERE b.token_hash=?`, tokenHash(token));
    if (!row || !this.#liveBinding(row)) throw new RuntimeError("ERR_AUTHENTICATION");
    return row;
  }

  #liveBinding(row: Row): boolean {
    const branch = String(row.branch);
    if (row.political_appointment === null || row.political_appointment === undefined) {
      return this.#store.settings(branch).seats.some(seat => seat.seat_id === row.seat);
    }
    const current = politicalSeats(this.#store.head(branch)).find(item => item.seat.seat_id === row.seat);
    return current?.appointment === row.political_appointment && current?.person === row.political_person &&
      current?.mode === row.operator_type;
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

  worldView(token: string, branch: Id): TimelineNode {
    return this.#store.transaction(() => {
      const role = this.#authenticateRoot(token, ["host", "spectator"]);
      const node = this.#mustHead(branch);
      if (role === "spectator" && (!this.#store.settings().spectators_enabled || node.snapshot.monetary)) throw new RuntimeError("ERR_SCOPE");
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
      const base = { branch, audience: role, node_hash: head?.node_hash ?? "", sim_date: head?.sim_date ?? "",
        tick: head?.snapshot.tick ?? 0, ...(cursor === undefined ? {} : { inbox_sequence: cursor, map_available: Boolean(packet?.map) }) };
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
    return this.#store.transaction(() => {
      this.#host(host);
      this.#mustHead(branch);
      if (!this.#store.settings(branch).seats.some(config => config.seat_id === seat && config.tier === 2)) {
        throw new RuntimeError("ERR_SCOPE");
      }
      const political = politicalSeats(this.#mustHead(branch)).find(item => item.seat.seat_id === seat);
      const actor = actorFromSeat(this.#mustHead(branch), seat);
      if ((political && political.mode !== operatorType) || (actor && actor.mode !== operatorType)) throw new RuntimeError("ERR_SCOPE");
      const old = this.#communication.binding(branch, seat);
      const result = this.#rotateSeat(branch, seat, operator, operatorType, this.#now(), political);
      const target = bindingAudience(this.#communication.binding(branch, seat)!);
      this.#communication.invalidate("branch=? AND seat=? AND kind!='correction'", branch, seat);
      if ((!old && (branch !== "main" || political || actor)) || (old && bindingAudience(old).participant !== target.participant)) {
        const kind = old ? "handover" : "invitation";
        const base = this.#mustHead(branch);
        const inherited = old ? this.#communication.known(bindingAudience(old)).filter(({ message, scope }) =>
          scope === this.#communication.scope(seat, branch) && (message.kind === "briefing" || message.kind === "receipt") &&
          this.#store.hasAncestor(base.node_hash, message.base_node_hash) &&
          !this.#store.row("SELECT 1 AS present FROM withdrawals WHERE branch=? AND node_hash=?", branch, message.base_node_hash))
          .map(({ message }) => ({ message_id: message.message_id, payload: message.payload })) :
          this.#invitationHistory(branch, seat, operator, operatorType, base);
        const previous = old ? this.#store.rows(`SELECT s.decision_json FROM submissions s
          JOIN submission_participants p ON p.round_id=s.round_id AND p.seat=s.seat
          JOIN rounds r ON r.round_id=s.round_id
          WHERE r.branch=? AND p.participant=? AND r.base_hash=? ORDER BY r.turn DESC LIMIT 1`,
        branch, bindingAudience(old).participant, base.node_hash).map(item => json<DecisionSubmission>(item, "decision_json")) : [];
        this.#communication.add({ ...target, kind, base: base.node_hash,
          payload: { ...(political ? { government: this.#governmentDisclosure(base, political) } : {}), ...(inherited.length ? { inherited } : {}), ...(previous.length ? { previous_decisions: previous } : {}) } });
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
        .map(({ message }) => ({ message_id: message.message_id, payload: message.payload }));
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
      const participant = digest([branch, seat, political.person, operatorType, operator]);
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

  #packet(base: TimelineNode, details: RoundAnchor, seatId: Id): BriefingPacket {
    const settings = this.#store.settings(base);
    const seat = settings.seats.find(item => item.seat_id === seatId)!;
    const scope = settings.scopes.find(item => item.seat_id === seatId)!;
    const depth = scope.intel_channels.reduce((max, channel) => Math.max(max, channel.delay_turns), 0);
    const history = new Map<number, TimelineNode>();
    for (const node of this.#store.ancestors(base.node_hash)) {
      if (!history.has(node.snapshot.tick)) history.set(node.snapshot.tick, node);
      if (base.snapshot.tick - node.snapshot.tick >= depth) break;
    }
    const packet = createBriefing(details, "", [...history.values()], scope, seat);
    const political = politicalSeats(base).find(item => item.seat.seat_id === seatId);
    if (!political) return packet;
    const data = { ...packet, government: this.#governmentDisclosure(base, political), political_identity: this.#politicalIdentity(political) };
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
    return this.#store.transaction(() => {
      this.#host(host);
      const base = this.#mustHead(branch);
      if (baseHash !== undefined && baseHash !== base.node_hash) throw new RuntimeError("ERR_STALE_ROUND");
      const active = this.#plan(branch);
      if (active) throw new RuntimeError("ERR_WORKFLOW");
      const configured = this.#store.settings(branch).seats.filter(seat =>
        seat.tier === 2 && !actorFromSeat(base, seat.seat_id)).map(seat => seat.seat_id);
      const selected = seats ?? configured;
      uniqueIds(selected);
      if (!selected.every(seat => configured.includes(seat))) throw new RuntimeError("ERR_SCOPE");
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
    return this.#store.transaction(() => {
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
    return { country: political.country, date: node.sim_date, node_hash: node.node_hash,
      government: governmentProjection(government, political.visible_nodes) };
  }

  queryGovernment(token: string, position: GovernmentPosition) {
    return this.#store.transaction(() => {
      const role = this.credentialRole(token);
      if (role === "seat") {
        const binding = this.#branchBinding(token, position.branch);
        const inbox = this.#communication.inbox(bindingAudience(binding));
        const observed = [...inbox].reverse().flatMap(item => {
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
      const government = position.country && Object.hasOwn(governments, position.country) ? governments[position.country]! : null;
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

  queryPolitics(token: string, position: GovernmentPosition) {
    return this.#store.transaction(() => {
      const role = this.credentialRole(token);
      if (role === "seat") {
        const target = this.#inboxAudience(token);
        if (target.branch !== position.branch) throw new RuntimeError("ERR_SCOPE");
        return { audience: role, branch: target.branch, agendas: this.#communication.inbox(target).filter(message =>
          message.payload.political && (!position.node_hash || position.node_hash === message.base_node_hash) &&
          (!position.date || (this.#store.lookupNode(message.base_node_hash)?.sim_date ?? "") <= position.date)) };
      }
      if (role === "spectator" && !this.#store.settings().spectators_enabled) throw new RuntimeError("ERR_SCOPE");
      const at = this.#government.at(position);
      const state = at.snapshot.politics;
      const visible = role === "spectator" && state ? { ...state, matters: Object.fromEntries(Object.values(state.matters).map(matter =>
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
      return { audience: role, branch: position.branch, node_hash: at.node_hash, date: at.sim_date,
        member_names: Object.fromEntries([...memberNames].map(([id, entries]) => [id, Object.fromEntries(entries)])),
        head: this.#mustHead(position.branch).node_hash === at.node_hash, politics: visible ?? null, payments: at.snapshot.op_log.flatMap(entry => {
          if (!entry.mandate_id?.startsWith("allocation/") || entry.op_type !== "TransferMoney") return [];
          return [{ id: entry.op_id, mandate: entry.mandate_id, recipient: String(entry.payload.recipient),
            amount: Number(entry.payload.applied_qty), tick: entry.tick }];
        }),
        ...(role === "host" ? { bound_actors: Object.values(state?.actors ?? {}).filter(actor =>
          this.#communication.binding(position.branch, actorSeatId(actor.id))).map(actor => actor.id) } : {}) };
    });
  }

  stagePoliticalAgenda(host: string, branch: Id, matter: Id, actors: readonly Id[]) {
    return this.#store.transaction(() => {
      this.#host(host);
      uniqueIds(actors);
      const head = this.#mustHead(branch);
      return actors.map(actor => {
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
    return this.#store.transaction(() => {
      this.#host(host);
      uniqueIds(selected);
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
      const head = this.#mustHead(target.branch);
      const actor = actorFromSeat(head, target.seat);
      if (!actor) return [];
      const active = new Map<string, SeatMessage>();
      for (const message of this.#communication.inbox(target)) {
        const agenda = message.payload.political;
        if (agenda && this.#politics.usable({ ...head, branch: target.branch }, message)) active.set(agenda.id, message);
      }
      return [...active.values()].map(message => ({ message, submissions: this.#politics.pending({ ...head, branch: target.branch }, message.payload.political!.id)
        .filter(item => item.record.actor === actor.id && item.record.source === message.message_id) }));
    });
  }

  submitPolitical(token: string, request: PoliticalSubmission) {
    return this.#withSeat(token, binding => {
      const target = bindingAudience(binding);
      return this.#politics.submit({ ...this.#mustHead(target.branch), branch: target.branch }, this.#communication.get(target, request.message_id), request);
    });
  }

  governmentDrafts(host: string, branch: Id) {
    this.#host(host);
    return this.#government.list(branch);
  }

  governmentDraft(host: string, reference: Pick<GovernmentDraftRef, "draft_id"> & { version?: number | undefined }) {
    this.#host(host);
    return this.#government.get(reference);
  }

  saveGovernmentDraft(host: string, position: GovernmentPosition, change: GovernmentChange, previous?: GovernmentDraftRef) {
    return this.#store.transaction(() => {
      this.#host(host);
      return this.#government.save(position, change, this.#now(), previous);
    });
  }

  cancelGovernmentDraft(host: string, reference: GovernmentDraftRef) {
    return this.#store.transaction(() => {
      this.#host(host);
      return this.#government.cancel(reference);
    });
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
    return this.#store.transaction(() => {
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
      return this.#mapWorkspace.publish(next, draft, preview, context, this.#now());
    });
  }

  exportMapOverlay(host: string, position: Parameters<MapWorkspace["export"]>[0]) {
    return this.#store.transaction(() => { this.#host(host); return this.#mapWorkspace.export(position); });
  }

  #governmentPreview(reference: GovernmentDraftRef) {
    const draft = this.#government.get(reference);
    const head = this.#mustHead(draft.branch);
    const opening = this.#store.row("SELECT sim_date,world_tick FROM timeline_nodes WHERE parent_hash IS NULL")!;
    const boundary = turnDate(String(opening.sim_date), head.snapshot.tick - Number(opening.world_tick) + 1,
      this.#store.settings().months_per_turn);
    const plan = this.#plan(draft.branch);
    const round = this.#store.currentRound(draft.branch);
    const intake = plan ? { id: String(plan.round_id), state: round?.frozen_at ? "frozen" : String(plan.state),
      receipts: Number(this.#store.row("SELECT COUNT(*) AS total FROM submissions WHERE round_id=?", String(plan.round_id))!.total) } : undefined;
    return this.#government.preview(reference, boundary, intake);
  }

  previewGovernmentChange(host: string, reference: GovernmentDraftRef) {
    return this.#store.transaction(() => { this.#host(host); return this.#governmentPreview(reference).preview; });
  }

  commitGovernmentChange(host: string, reference: GovernmentDraftRef, approval: string): TimelineNode {
    return this.#store.transaction(() => {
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
      const country = preview.draft.change.country;
      const oldSeats = politicalSeats(head).filter(item => item.country === country);
      const newSeats = politicalSeats(after).filter(item => item.country === country);
      for (const actor of Object.values(after.snapshot.politics?.actors ?? {})) {
        const binding = this.#communication.binding(branch, actorSeatId(actor.id));
        if (!binding) continue;
        const before = effectiveGrants(head.snapshot, actor.id, head.sim_date);
        const current = effectiveGrants(after.snapshot, actor.id, after.sim_date);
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
    this.#store.transaction(() => {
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
    return this.#store.transaction(() => { this.#host(host); return this.#communication.revise(version, note); });
  }

  cancelDelivery(host: string, version: DraftVersion): DeliveryDraft {
    return this.#store.transaction(() => { this.#host(host); return this.#communication.cancel(version); });
  }

  approveDeliveries(host: string, versions: readonly DraftVersion[]): DeliveryDraft[] {
    return this.#store.transaction(() => { this.#host(host); return versions.map(ref => this.#communication.approve(ref)); });
  }

  deliver(host: string, versions: readonly DraftVersion[]): SeatMessage[] {
    return this.#store.transaction(() => { this.#host(host); return versions.map(ref => this.#communication.deliver(ref)); });
  }

  #inboxAudience(token: string): Audience {
    const archived = this.#store.row("SELECT * FROM participant_inbox_credentials WHERE token_hash=?", tokenHash(token));
    return bindingAudience(archived ?? this.#binding(token));
  }

  seatContext(token: string) {
    return this.#withSeat(token, binding => {
      const { branch, seat, participant } = bindingAudience(binding);
      const credential = this.#store.row("SELECT token_hash FROM credentials WHERE role='host' ORDER BY token_hash LIMIT 1");
      const political = politicalSeats(this.#store.head(branch)).find(item => item.seat.seat_id === seat);
      return { branch, seat_id: seat, participant_id: participant, operator_type: binding.operator_type,
        campaign_id: digest(["campaign", credential?.token_hash]),
        ...(actorFromSeat(this.#store.head(branch), seat) ? { political_actor_id: seat.slice(6) } : {}),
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

  openRound(host: string, _branch: Id, _cutoff: string): RoundAnchor {
    this.#host(host);
    throw new RuntimeError("ERR_REVIEW_REQUIRED");
  }

  #notice(binding: Row, roundId: string): SeatMessage | undefined {
    const target = bindingAudience(binding);
    const scope = this.#communication.scope(target.seat, target.branch);
    const matches = this.#communication.known(target);
    const requiresInvitation = this.#store.row(`SELECT 1 AS present FROM delivery_drafts
      WHERE branch=? AND seat=? AND participant=? AND kind IN ('invitation','handover')`, target.branch, target.seat, target.participant);
    if (requiresInvitation && !matches.some(item => item.scope === scope &&
      (item.message.kind === "invitation" || item.message.kind === "handover"))) return undefined;
    const delivered = matches.find(item => item.scope === scope && item.message.kind === "briefing" &&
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
        if (this.#store.currentRound(plan.branch)?.deadline !== deadline) throw new RuntimeError("ERR_WORKFLOW");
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
      const packet = this.#readBriefing(binding);
      const scope = this.#store.settings(String(binding.branch)).scopes.find(item => item.scope_id === packet.scope_id);
      if (!scope || !scope.allowed_query_views.includes(view)) throw new RuntimeError("ERR_SCOPE");
      if (view === "map") {
        if (!packet.map || id !== undefined) throw new RuntimeError("ERR_SCOPE");
        return packet.map;
      }
      if (view === "capacity") throw new RuntimeError("ERR_INVALID_INPUT");
      const available = view === "intel"
        ? packet.intel.map(item => ({ id: item.channel_id, value: item })) : packet.views[view] ?? [];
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
        if (role !== "seat") return createMapProjection(this.#mustHead(branch), role);
        const binding = this.#binding(token);
        if (binding.branch !== branch) throw new RuntimeError("ERR_SCOPE");
        const packet = this.#latestBriefing(binding, branch);
        if (!packet?.map) throw new RuntimeError("ERR_SCOPE");
        return packet.map;
      });
    } catch (error) {
      throw ErrorProjector.project(error);
    }
  }

  #latestBriefing(binding: Row, branch: Id): BriefingPacket | undefined {
    return this.#visibleBriefings(binding, branch)[0];
  }

  #visibleBriefings(binding: Row, _branch: Id): BriefingPacket[] {
    const target = bindingAudience(binding);
    const currentScope = this.#communication.scope(target.seat, target.branch);
    const known = this.#communication.known(target);
    const corrected = new Set(known.map(item => item.message.payload.correction_of));
    return known.filter(({ message, scope }) => scope === currentScope && !corrected.has(message.message_id))
      .flatMap(({ message }) => message.payload.packet ? [message.payload.packet] : [])
      .sort((left, right) => right.turn - left.turn);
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

  #ledgerContext(token: string, branch: Id, nodeHash?: string) {
    const role = this.credentialRole(token);
    if (role !== "seat") return { node: nodeHash === undefined ? this.#mustHead(branch) : this.#readAncestor(branch, nodeHash), role };
    const binding = this.#branchBinding(token, branch);
    const packet = nodeHash === undefined ? this.#latestBriefing(binding, branch) :
      this.#visibleBriefings(binding, branch).find(item => item.base_node_hash === nodeHash);
    const scope = this.#store.settings(branch).scopes.find(item => item.seat_id === binding.seat);
    const node = packet && this.#store.lookupNode(packet.base_node_hash);
    if (!node || !scope || !packet) throw new RuntimeError("ERR_SCOPE");
    return { node, scope, packet, role };
  }

  atlasView(token: string, branch: Id, nodeHash?: string): AtlasView {
    return this.#store.transaction(() => {
      const { node, packet, role, scope } = this.#ledgerContext(token, branch, nodeHash);
      const projection = role === "seat" ? packet?.map : createMapProjection(node, role);
      if (!projection) throw new RuntimeError("ERR_SCOPE");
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
      const hostReceipt = role === "seat" ? undefined : this.#store.row(
        "SELECT receipt_json FROM factual_receipts WHERE node_hash=? AND audience='host'", node.node_hash);
      const fullReceipt = hostReceipt ? json<{ facts: CommandReceipt[]; logistics?: LogisticsResult }>(hostReceipt, "receipt_json") : undefined;
      const facts = fullReceipt?.facts ?? [];
      const activity = fullReceipt?.logistics ? transportActivity(node.snapshot, fullReceipt.logistics,
        node.parent_node_hash ? this.#store.lookupNode(node.parent_node_hash)?.snapshot : undefined) : undefined;
      const links = projection.links.map(link => {
        const summary = activity?.get(link.id);
        return summary ? { ...link, activity: summary } : link;
      });
      const seats: AtlasSeat[] = visibleSeats.map(seat => {
        const decision = decisions.find(item => item.seat_id === seat.seat_id);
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
        if (node.snapshot.monetary && role !== "host" && actor?.actor_type === "organization" && actor.org_kind === "fx_reserve") return false;
        return row.tick === node.snapshot.tick && (economicMonth === undefined || row.month === economicMonth) &&
          (!scope || scope.allowed_query_views.includes("sna") &&
          typeof row.actor_id === "string" && scope.owned_actor_ids.includes(row.actor_id));
      });
      if (node.snapshot.monetary && node.snapshot.tick === 0) {
        const openingAccounts = scope ? scope.allowed_query_views.includes("accounts") ? (packet?.views.accounts ?? []).map(row => row.id) : []
          : Object.keys(node.snapshot.actors);
        for (const id of openingAccounts) {
          const actor = node.snapshot.actors[id];
          if (!actor || (role !== "host" && actor.actor_type === "organization" && actor.org_kind === "fx_reserve")) continue;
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
        const published = this.#store.row("SELECT receipt_json FROM factual_receipts WHERE node_hash=? AND audience=?", node.node_hash,
          scope ? seatAudience(scope.seat_id) : "host");
        const result = published && json<{ logistics?: LogisticsResult; settlements?: SeatReceipt["settlements"];
          months?: NonNullable<TurnPreview["months"]> }>(published, "receipt_json");
        closedMonths = result?.months?.length ?? 0;
        quarterLogistics = result?.logistics;
        const permitted = scope?.allowed_query_views.includes("logistics") ? new Set(scope.owned_actor_ids) : undefined;
        const recorded = scope ? permitted ? (result?.settlements ?? []) : [] : settlementsAt(node.snapshot, result?.logistics);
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
        external_cash_flows: scope ? [] : externalCashFlows(node.snapshot, closedMonths, quarterLogistics),
        ...(role === "host" && node.snapshot.monetary?.order_book && { fx_book: node.snapshot.monetary.order_book }),
        equity_flows: node.snapshot.op_log.flatMap(op => {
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
    const packets = scope ? new Map(this.#visibleBriefings(this.#branchBinding(token, branch), branch)
      .map(item => [item.base_node_hash, item])) : undefined;
    if (scope && !this.#store.hasAncestor(this.#mustHead(branch).node_hash, node.node_hash)) throw new RuntimeError("ERR_SCOPE");
    const hashes = this.#store.lineage(node.node_hash, packets ? -1 : limit)
      .filter(item => !packets || packets.has(item.node_hash)).slice(-limit);
    const series = hashes.flatMap(({ node_hash }) => {
      if (scope && packets) {
        const historical = node_hash === node.node_hash ? node : this.#store.lookupNode(node_hash);
        if (!historical) return [];
        const allowed = node_hash === node.node_hash ? access : economyAccess(historical.snapshot, role, scope, packets.get(node_hash));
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
    return receipt ? json<{ logistics?: LogisticsResult; months?: TurnPreview["months"] }>(receipt, "receipt_json") : undefined;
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
      const world = node.snapshot;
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
      const settlements = settlementsAt(world, recorded?.logistics).filter(row => row.from_country === country || row.to_country === country);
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
      const world = node.snapshot;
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
      const report = access.scoped ? undefined : this.#economyReceipt(node.node_hash)?.logistics;
      const links = marketLinks(node, access, market, report, report && node.parent_node_hash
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
      const round = this.#store.currentRound(decision.branch);
      if (!round || round.round_id !== decision.round_id || round.base_hash !== decision.base_node_hash || round.turn !== decision.turn ||
        !this.#notice(binding, String(round.round_id))) {
        throw new RuntimeError("ERR_STALE_ROUND");
      }
      if (decision.model_source?.message_ids?.some(id =>
        !this.#communication.inbox(bindingAudience(binding)).some(message => message.message_id === id))) throw new RuntimeError("ERR_SCOPE");
      const political = politicalSeats(this.#mustHead(decision.branch)).find(item => item.seat.seat_id === decision.seat_id);
      if (political) {
        const declared = decision.political_identity;
        const current = this.#politicalIdentity(political);
        if (!declared || declared.office !== current.office || declared.person !== current.person ||
          declared.appointment !== current.appointment) throw new RuntimeError("ERR_SCOPE");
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
      return this.#frozen({ ...round, frozen_at: now });
    });
    this.#notifyWaiters();
    return frozen;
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

  #commandContext(branch: Id, roundId: string): CommandContext {
    const configured = this.#store.settings(branch).seats;
    const seats = Object.fromEntries(configured.flatMap(config => {
      const row = this.#communication.binding(branch, config.seat_id);
      if (!row || !this.#liveBinding(row)) return [];
      return [[config.seat_id, { operator_id: String(row.operator_id), actor_ids: config.actor_ids, mandate_ids: config.mandate_ids }]];
    }));
    const scenarioEvents = this.#store.rows("SELECT * FROM scenario_events WHERE round_id=?", roundId);
    return { seats, host_operator_ids: ["host"],
      scenario_events: Object.fromEntries(scenarioEvents.map(row => [String(row.event_id), json<ScenarioEvent>(row, "event_json")])) };
  }

  #contextHash(branch: Id, context: CommandContext): string {
    const epochs = this.#store.rows("SELECT seat,session_epoch FROM seat_operator_bindings WHERE branch=? ORDER BY seat", branch);
    return digest([context, epochs]);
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
      return {
        anchor: anchor(round), submissions: this.#frozen(round), briefings: this.#briefings(roundId),
        ...(this.#mustHead(branch).snapshot.economy_month !== undefined && { economy_rules_version: "dynamic-market-v2" as const }),
        offers: this.#offers(roundId), scenario_events: this.#commandContext(branch, roundId).scenario_events ?? {},
      };
    });
  }

  validateRulingCommand(host: string, branch: Id, command: WorldCommand): void {
    this.#store.transaction(() => {
      this.#host(host);
      const round = this.#store.currentRound(branch);
      if (!round || round.frozen_at === null) throw new RuntimeError("ERR_WORKFLOW");
      const world = copyWorld(this.#mustHead(branch).snapshot);
      world.tick = Number(round.turn);
      CommandGate.validate(world, command, this.#commandContext(branch, String(round.round_id)));
    });
  }

  async previewTurn(host: string, request: TurnBundle, rules: TurnRules = {}): Promise<TurnPreviewResult> {
    try {
      const { roundId, head, bundle, contextHash, input } = this.#store.transaction(() => {
        this.#host(host);
        if (!request || typeof request !== "object" || !rules || typeof rules !== "object" ||
          Array.isArray(rules) || Object.keys(rules).some(key => !["substrate", "logisticsPolicy", "demographics", "policies"].includes(key))) {
          throw new RuntimeError("ERR_INVALID_INPUT");
        }
        const bundle = clone(request);
        requireId(bundle.branch);
        const round = this.#round(bundle.branch);
        if (round.round_id !== bundle.round_id || round.base_hash !== bundle.base_node_hash || round.turn !== bundle.turn) throw new RuntimeError("ERR_STALE_ROUND");
        const roundId = String(round.round_id);
        const context = this.#commandContext(bundle.branch, roundId);
        validateBundle(bundle, this.#frozen(round), this.#briefings(roundId), this.#offers(roundId),
          new Set(Object.keys(context.scenario_events ?? {})));
        const head = this.#mustHead(bundle.branch);
        const { substrate: requested, ...rulesWithoutTopology } = clone(rules);
        const topology = this.#store.mapTopology(head.node_hash, requested ?? this.#store.settings().topology);
        const dynamic = bundle.rules_version === "dynamic-market-v2";
        const epoch = rules.policies?.fx_market && !dynamic
          ? this.#store.row("SELECT sim_date,world_tick FROM timeline_nodes WHERE parent_hash IS NULL") : undefined;
        const nextDate = epoch ? turnDate(String(epoch.sim_date), bundle.turn - Number(epoch.world_tick),
          this.#store.settings().months_per_turn) : undefined;
        const input: TurnOptions = { ...rulesWithoutTopology, ...(topology ? { substrate: topology } : {}),
          ...(dynamic && { economy_version: "dynamic-market-v2", start_date: head.sim_date, months: this.#store.settings().months_per_turn ?? 3 }),
          commands: bundle.commands, authority: context, recordRouteFlows: true, ...(nextDate && { next_date: nextDate }) };
        return { roundId, head, bundle, contextHash: this.#contextHash(bundle.branch, context), input };
      });
      let preview: TurnPreview;
      try {
        preview = await simulateTurn(head.snapshot, input);
      } catch (error) {
        if (error instanceof CommandRejection) throw error;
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
      return this.#store.transaction(() => {
        const round = this.#round(bundle.branch);
        const liveContext = this.#commandContext(bundle.branch, roundId);
        if (round.round_id !== roundId || this.#contextHash(bundle.branch, liveContext) !== contextHash) {
          throw new RuntimeError("ERR_STALE_ROUND");
        }
        const bundleDigest = digest([roundId, bundle, contextHash, input, preview.preview_digest]);
        this.#store.run("INSERT INTO previews VALUES(?, ?, ?, ?, ?, ?, ?) ON CONFLICT(bundle_digest) DO NOTHING",
          bundleDigest, roundId, canonicalizeJson(bundle), contextHash, canonicalizeJson(input), canonicalizeJson(preview), this.#now());
        return { kind: "valid", bundle_digest: bundleDigest, preview };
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
      const ticket = this.#store.row("SELECT * FROM previews WHERE bundle_digest=? AND round_id=?", bundleDigest, roundId);
      const context = this.#commandContext(branch, roundId);
      if (round.frozen_at === null || !ticket || ticket.context_hash !== this.#contextHash(branch, context)) {
        throw new RuntimeError("ERR_STALE_ROUND");
      }
      const head = this.#mustHead(branch);
      const bundle = json<TurnBundle>(ticket, "bundle_json");
      const preview = json<TurnPreview>(ticket, "preview_json");
      const submissions = this.#frozen(round);
      const owners = validateBundle(bundle, submissions, this.#briefings(roundId), this.#offers(roundId),
        new Set(Object.keys(context.scenario_events ?? {})));
      const opening = this.#store.row("SELECT sim_date,world_tick FROM timeline_nodes WHERE parent_hash IS NULL")!;
      const simDate = turnDate(String(opening.sim_date), preview.snapshot.tick - Number(opening.world_tick),
        this.#store.settings().months_per_turn);
      const nodeHash = digest([branch, head.node_hash, simDate, preview.state_hash, bundleDigest]);
      const now = this.#now();
      this.#store.run("INSERT INTO timeline_nodes VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        nodeHash, branch, head.node_hash, preview.snapshot.tick, simDate, preview.state_hash, canonicalizeJson(preview.snapshot),
        bundleDigest, canonicalizeJson({ bundle, submissions, round_id: roundId }), String(ticket.preview_json),
        String(ticket.replay_input_json), now);
      this.#store.run("INSERT INTO factual_receipts VALUES(?, 'host', ?)", nodeHash,
        canonicalizeJson({ node_hash: nodeHash, turn: bundle.turn, facts: preview.receipts, conservation: preview.conservation,
          accounts: preview.accounts, logistics: preview.logistics, ...(preview.months && { months: preview.months }) }));
      for (const submission of submissions) {
        const seat = submission.decision.seat_id;
        const commandIds = new Set([...owners].filter(([, owner]) => owner === seat).map(([id]) => id));
        const scope = this.#store.settings(head).scopes.find(item => item.seat_id === seat);
        const settlements = scope?.allowed_query_views.includes("logistics") && preview.snapshot.monetary
          ? settlementsAt(preview.snapshot, preview.logistics, new Set(scope.owned_actor_ids)) : [];
        const receipt: SeatReceipt = {
          ...(settlements.length ? { settlements } : {}),
          node_hash: nodeHash, turn: bundle.turn, submission_status: submission.decision.submission_status,
          facts: projectFacts(preview.receipts, commandIds),
        };
        this.#store.run("INSERT INTO factual_receipts VALUES(?, ?, ?)", nodeHash, seatAudience(seat), canonicalizeJson(receipt));
        const binding = this.#communication.binding(branch, seat);
        const briefed = binding && this.#liveBinding(binding) ? this.#notice(binding, roundId) : undefined;
        const handover = binding && this.#liveBinding(binding) && this.#communication.inbox(bindingAudience(binding)).some(message =>
          message.kind === "handover" && message.base_node_hash === head.node_hash);
        if (binding && (briefed || handover)) {
          const node = this.#store.lookupNode(nodeHash)!;
          this.#communication.add({ ...bindingAudience(binding), kind: "receipt", base: nodeHash, round: roundId,
            payload: { receipt, decisions: decisionItems(submission.decision, { bundle, submissions }, preview.receipts, receipt.facts),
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

  #readAncestor(branch: Id, nodeHash: string): TimelineNode {
    if (!this.#store.hasAncestor(this.#mustHead(branch).node_hash, nodeHash)) throw new RuntimeError("ERR_SCOPE");
    return this.#store.lookupNode(nodeHash)!;
  }

  readReceipt(token: string, nodeHash: string): SeatReceipt {
    return this.#withSeat(token, binding => {
      const item = this.#communication.inbox(bindingAudience(binding)).find(message =>
        message.kind === "receipt" && message.base_node_hash === nodeHash);
      const inherited = this.#communication.inbox(bindingAudience(binding))
        .flatMap(message => message.payload.inherited ?? []).find(entry => entry.payload.receipt?.node_hash === nodeHash);
      const receipt = item?.payload.receipt ?? inherited?.payload.receipt;
      if (!receipt) throw new RuntimeError("ERR_SCOPE");
      return receipt;
    });
  }

  history(token: string): readonly BriefingPacket[] {
    return this.#withSeat(token, binding => this.#communication.inbox(bindingAudience(binding))
      .reverse().flatMap(message => message.kind === "briefing" ? [message.payload.packet!] :
        message.payload.inherited?.flatMap(item => item.payload.packet?.round_id ? [item.payload.packet] : []) ?? []));
  }

  undoTurn(host: string, branch: Id): TimelineNode {
    return this.#store.transaction(() => {
      this.#host(host);
      const head = this.#mustHead(branch);
      if (head.parent_node_hash === null) throw new RuntimeError("ERR_WORKFLOW");
      const plan = this.#plan(branch);
      if (plan) this.#voidPlan(plan);
      for (const message of this.#communication.messages(branch)) {
        if (message.base_node_hash === head.node_hash && message.kind !== "correction") this.#communication.correct(message);
      }
      this.#communication.invalidate("branch=? AND base_hash=? AND kind!='correction'", branch, head.node_hash);
      this.#store.run("UPDATE branches SET head_hash=?, epoch=epoch+1 WHERE branch=?", head.parent_node_hash, branch);
      const epoch = Number(this.#store.row("SELECT epoch FROM branches WHERE branch=?", branch)!.epoch);
      this.#store.run("INSERT INTO withdrawals VALUES(?, ?, ?, ?)", branch, head.node_hash, epoch, this.#now());
      return this.#mustHead(branch);
    });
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
        government: this.#store.row(`SELECT d.change_json FROM government_changes c JOIN government_drafts d
          ON d.draft_id=c.draft_id AND d.version=c.version WHERE c.node_hash=?`, node.node_hash),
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
        snapshot = government ? applyGovernmentChange(snapshot, json(government, "change_json")) :
          applyOpeningAmendment(snapshot, json(amendment!, "amendment_json"));
        if (digest(snapshot) !== node.state_hash || canonicalizeJson(snapshot) !== canonicalizeJson(node.snapshot)) {
          throw new Error("期初修订重放摘要不一致 " + node.node_hash);
        }
        result.push({ node_hash: node.node_hash, state_hash: node.state_hash });
        continue;
      }
      const input = json<TurnOptions>(archived, "replay_input_json");
      if (mapDeltas.length && canonicalizeJson(input.substrate ?? null) !==
        canonicalizeJson(mapDeltas.reduce((value, delta) => mergeMapTopology(value, delta), input.substrate) ?? null)) {
        throw new Error("回合归档缺少祖先地图拓扑 " + node.node_hash);
      }
      const replayed = await simulateTurn(snapshot, input);
      if (replayed.state_hash !== node.state_hash || canonicalizeJson(replayed) !== archived.preview_json ||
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
        receipts: Object.fromEntries(facts.map(row => [String(row.audience), json(row, "receipt_json")])),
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
    return this.#store.transaction(() => {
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
      if (roundBranch !== branch && baseHash === headHash) continue;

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
    const { country, seat_kind } = this.#seatCountryAndKind(head, seatId);
    const world = head.snapshot;
    const markets = Object.values(world.market_zones)
      .filter(zone => country === null || zone.country_id === country)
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
        .filter(j => country === null || j.country === country)
        .map(j => j.id),
    );
    const activeMatters = Object.values(world.politics?.matters ?? {})
      .filter(m => m.phase !== "enacted" && m.phase !== "rejected" &&
        (country === null || jurisdictions.has(m.jurisdiction) || m.jurisdiction === country))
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
    return {
      activity_round_id: activityRoundId,
      branch,
      base_node_hash: head.node_hash,
      turn: world.tick + 1,
      sim_date: head.sim_date,
      deadline,
      seat_id: seatId,
      seat_kind,
      country,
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
        if (item.visibility === "gm_only" || item.kind === "policy_initiative" || item.kind === "local_petition") {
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
      readonly auto_deliver?: boolean | undefined;
    },
  ): ActivityRoundSummary {
    const summary = this.#store.transaction(() => {
      this.#host(host);
      const head = this.#mustHead(branch);
      const existingOpen = this.#store.row("SELECT 1 AS present FROM activity_rounds WHERE branch=? AND state='open'", branch);
      if (existingOpen) throw new RuntimeError("ERR_WORKFLOW");

      const parsed = new Date(options.deadline);
      if (!Number.isFinite(parsed.valueOf()) || !/Z$/u.test(options.deadline)) throw new RuntimeError("ERR_INVALID_INPUT");
      const deadline = parsed.toISOString();
      if (deadline <= this.#now()) throw new RuntimeError("ERR_WORKFLOW");

      const includePolitical = options.include_political_actors ?? true;
      const autoDeliver = options.auto_deliver ?? true;
      const configuredSeats = this.#store.settings(branch).seats.filter(seat => seat.tier === 2);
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
      if (selected.length === 0) throw new RuntimeError("ERR_SCOPE");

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
          payload: { activity: briefing },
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
    return this.#withSeat(token, binding => {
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
      const message = this.#communication.known(target).find(entry =>
        entry.message.kind === "activity" &&
        entry.message.round_id === round.activity_round_id &&
        entry.message.payload.activity?.seat_id === seatId,
      )?.message;
      const submitted = Boolean(this.#store.row(
        "SELECT 1 AS present FROM activity_submissions WHERE activity_round_id=? AND seat=?",
        round.activity_round_id, seatId,
      ));
      return {
        round,
        briefing: message?.payload.activity ?? null,
        submitted,
      };
    });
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
        if (!["public_statement", "policy_initiative", "coalition_outreach", "local_petition", "diplomatic_note", "internal_prep"].includes(item.kind)) {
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
      if (!round.seats.includes(seatId)) throw new RuntimeError("ERR_SCOPE");
      if (this.#now() >= String(row.deadline)) throw new RuntimeError("ERR_FROZEN");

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

      this.#store.run(
        "INSERT INTO activity_submissions VALUES(?,?,?,?,?,?,?)",
        submission.activity_round_id, seatId, target.participant, submission.submission_id,
        canonicalizeJson(submission), contentHash, this.#now(),
      );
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
      const submissions: { readonly seat_id: Id; readonly content_hash: string; readonly submission: ActivitySubmission }[] = [];
      const publicStatements: ActivityFeedEntry[] = [];
      const directMessages: ActivityFeedEntry[] = [];
      const gmInitiatives: ActivityFeedEntry[] = [];

      for (const subRow of subRows) {
        const submission = json<ActivitySubmission>(subRow, "submission_json");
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
          if (item.visibility === "gm_only" || item.kind === "policy_initiative" || item.kind === "local_petition") {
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
            ? gmInitiatives.filter(e => e.seat_id !== target.seat && seatCountry !== null && e.country === seatCountry)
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
  async #waitWithTrigger<T extends { readonly reason: WaitTriggerReason }>(
    host: string,
    branch: Id,
    options: {
      readonly timeout_ms?: number | undefined;
      readonly poll_interval_ms?: number | undefined;
      readonly signal?: AbortSignal | undefined;
    },
    evaluate: (startedAt: number, timeoutMs: number) => { readonly result: T } | { readonly deadlineMs: number | null },
  ): Promise<T> {
    const timeoutMs = options.timeout_ms ?? 300_000;
    const pollIntervalMs = options.poll_interval_ms ?? 1_000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 3_600_000) throw new RuntimeError("ERR_INVALID_INPUT");
    if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 25 || pollIntervalMs > 10_000) throw new RuntimeError("ERR_INVALID_INPUT");
    this.#store.transaction(() => {
      this.#host(host);
      this.#mustHead(branch);
    });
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
      poller = setInterval(check, pollIntervalMs);
      if (options.signal) options.signal.addEventListener("abort", onAbort, { once: true });
      scheduleTimer(initial.deadlineMs);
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
    return this.#waitWithTrigger<RoundWaitResult>(host, branch, options, (startedAt, timeoutMs) => {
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
    return this.#waitWithTrigger<ActivityRoundWaitResult>(host, branch, options, (startedAt, timeoutMs) => {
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
