import {
  canonicalizeJson, CommandGate, CommandRejection, ConservationError, copyWorld, simulateTurn, strategicCapacity,
  type CanonicalWorldSnapshot, type CapacityReport, type CommandContext, type CommandReceipt, type Id, type LogisticsResult, type TurnOptions, type TurnPreview, type WorldCommand,
} from "@worldsim/core";
import type {
  AdjudicationInput, AtlasDecisionItem, AtlasSeat, AtlasTimeline, AtlasView, BriefingPacket, CampaignSettings, DecisionSubmission, FrozenSubmission, OperatorType, QueryView,
  FormalOffer, NarrativeReport, RoundAnchor, RoundStatus, ScenarioEvent, SeatArchive, SeatOperatorBinding, SeatReceipt, TimelineNode, TimelineSummary,
  TurnBundle, TurnPreviewResult, TurnRules, WorkbenchLedger, WorkbenchMap, WorkbenchMeasurements,
} from "./contracts.js";
import { validateBundle } from "./adjudication.js";
import { createMapProjection } from "./map-projection.js";
import { capacityCatalog, capacitySnapshot } from "./ledger-projection.js";
import { createBriefing, ErrorProjector, projectFacts, RuntimeError } from "./visibility.js";
import { CampaignStore, digest, newToken, tokenHash, type Row } from "./store.js";
import { transportActivity } from "./transport-activity.js";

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

function seasonDate(simDate: string, quarters: number): string {
  const date = new Date(simDate);
  const day = date.getUTCDate();
  date.setUTCMonth(date.getUTCMonth() + 3 * quarters, 1);
  const end = new Date(date);
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  date.setUTCDate(Math.min(day, end.getUTCDate()));
  return date.toISOString().slice(0, 10);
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
  return { branch: String(row.branch), base_node_hash: String(row.base_hash), turn: Number(row.turn) };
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
      "submission_status", "items", "rationale", "model_source"].includes(key))) throw new RuntimeError("ERR_INVALID_INPUT");
  const model = decision.model_source;
  if (model !== undefined) {
    if (!model || typeof model !== "object" ||
      Object.keys(model).some(key => !["requested_model", "reported_model", "request_id"].includes(key))) {
      throw new RuntimeError("ERR_INVALID_INPUT");
    }
    requireId(model.requested_model);
    if (model.reported_model !== undefined) requireId(model.reported_model);
    if (model.request_id !== undefined) requireId(model.request_id);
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

  constructor(path: string, clock = () => new Date(), private readonly legacyMeasurements?: WorkbenchMeasurements) {
    validateMeasurements(legacyMeasurements);
    this.#store = new CampaignStore(path);
    this.#clock = clock;
  }

  close(): void { this.#store.close(); }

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
    const row = this.#store.row("SELECT * FROM seat_operator_bindings WHERE token_hash=?", tokenHash(token));
    if (!row) throw new RuntimeError("ERR_AUTHENTICATION");
    return row;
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
      if (role === "spectator" && !this.#store.settings().spectators_enabled) throw new RuntimeError("ERR_SCOPE");
      return this.#mustHead(branch);
    });
  }

  credentialRole(token: string): "host" | "spectator" | "seat" {
    const root = this.#store.row("SELECT role FROM credentials WHERE token_hash=?", tokenHash(token));
    if (root?.role === "host" || root?.role === "spectator") return root.role;
    this.#binding(token);
    return "seat";
  }

  roundStatus(token: string, branch: Id): RoundStatus {
    return this.#store.transaction(() => {
      const role = this.credentialRole(token);
      const binding = role === "seat" ? this.#binding(token) : undefined;
      if (binding && binding.branch !== branch) throw new RuntimeError("ERR_SCOPE");
      const head = this.#store.row(`SELECT n.node_hash,n.world_tick,n.sim_date FROM timeline_nodes n
        JOIN branches b ON b.head_hash=n.node_hash WHERE b.branch=?`, branch);
      if (!head) throw new RuntimeError("ERR_SCOPE");
      const round = this.#store.currentRound(branch);
      const base = { branch, node_hash: String(head.node_hash), sim_date: String(head.sim_date), tick: Number(head.world_tick) };
      if (!round) return { ...base, round: null };
      const roundId = String(round.round_id);
      const sent = new Map(this.#store.rows("SELECT seat,decision_json FROM submissions WHERE round_id=?", roundId)
        .map(row => [String(row.seat), json<DecisionSubmission>(row, "decision_json").submission_status]));
      const states = this.#store.settings().seats.filter(seat => seat.tier === 2 && (!binding || seat.seat_id === binding.seat))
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
      if (!this.#store.settings().seats.some(config => config.seat_id === seat && config.tier === 2)) {
        throw new RuntimeError("ERR_SCOPE");
      }
      return this.#rotateSeat(branch, seat, operator, operatorType, this.#now());
    });
  }

  #rotateSeat(branch: Id, seat: Id, operator: Id, operatorType: OperatorType, when: string): SeatOperatorBinding {
    const token = newToken();
    const previous = this.#store.row("SELECT MAX(session_epoch) AS epoch FROM seat_operator_bindings WHERE seat=?", seat);
    const epoch = Number(previous?.epoch ?? 0) + 1;
    this.#store.run(`INSERT INTO seat_operator_bindings VALUES(?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(branch,seat) DO UPDATE SET operator_type=excluded.operator_type, operator_id=excluded.operator_id,
      token_hash=excluded.token_hash, session_epoch=excluded.session_epoch, bound_at=excluded.bound_at`,
      branch, seat, operatorType, operator, tokenHash(token), epoch, when);
    return {
      branch, seat_id: seat, operator_type: operatorType, operator_id: operator,
      active_session_token: token, session_epoch: epoch, bound_at: when,
    };
  }

  openRound(host: string, branch: Id, cutoff: string): RoundAnchor {
    return this.#store.transaction(() => {
      this.#host(host);
      const base = this.#mustHead(branch);
      const parsed = new Date(cutoff);
      if (!Number.isFinite(parsed.valueOf()) || !/Z$/.test(cutoff)) throw new RuntimeError("ERR_INVALID_INPUT");
      const deadline = parsed.toISOString();
      const when = this.#now();
      if (this.#store.currentRound(branch) || deadline <= when) throw new RuntimeError("ERR_WORKFLOW");
      const epoch = Number(this.#store.row("SELECT epoch FROM branches WHERE branch=?", branch)!.epoch);
      const result = { branch, turn: base.snapshot.tick + 1, base_node_hash: base.node_hash };
      const roundId = digest([result, epoch]);
      this.#store.run("INSERT INTO rounds VALUES(?, ?, ?, ?, ?, ?, NULL)", roundId, branch, base.node_hash, epoch, result.turn, deadline);
      const settings = this.#store.settings();
      const historicalDepth = settings.scopes.reduce((depth, scope) =>
        scope.intel_channels.reduce((max, channel) => Math.max(max, channel.delay_turns), depth), 0);
      const ancestors = this.#store.ancestors(base.node_hash, Math.min(historicalDepth, base.snapshot.tick) + 1);
      for (const seat of settings.seats) {
        if (seat.tier !== 2) continue;
        const scope = settings.scopes.find(item => item.seat_id === seat.seat_id)!;
        const packet = createBriefing(result, deadline, ancestors, scope, seat);
        this.#store.run("INSERT INTO briefings VALUES(?, ?, ?, ?)", roundId, seat.seat_id, canonicalizeJson(packet), when);
      }
      return result;
    });
  }

  #readBriefing(binding: Row): BriefingPacket {
    const round = this.#store.currentRound(String(binding.branch));
    if (!round) throw new RuntimeError("ERR_STALE_ROUND");
    const record = this.#store.row("SELECT packet_json FROM briefings WHERE round_id=? AND seat=?", String(round.round_id), String(binding.seat));
    if (!record) throw new RuntimeError("ERR_SCOPE");
    return json(record, "packet_json");
  }

  getBriefing(token: string): BriefingPacket {
    return this.#withSeat(token, binding => this.#readBriefing(binding));
  }

  offer(token: string, requestId: Id, recipient: Id, proposal: string): FormalOffer {
    return this.#withSeat(token, binding => {
      requireId(requestId);
      const sender = String(binding.seat);
      const roundId = String(this.#receiving(String(binding.branch)).round_id);
      const offerId = digest([roundId, sender, requestId]);
      if (sender === recipient || !this.#store.settings().seats.some(seat => seat.tier === 2 && seat.seat_id === recipient)) {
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
    return this.#withSeat(token, binding => this.#store.rows(
      "SELECT * FROM formal_responses WHERE round_id=? AND (sender=? OR recipient=?) ORDER BY offer_id",
      String(this.#round(String(binding.branch)).round_id), String(binding.seat), String(binding.seat)).map(formalOffer));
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
      const scope = this.#store.settings().scopes.find(item => item.scope_id === packet.scope_id);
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
    if (this.#store.currentRound(branch)) return this.#readBriefing(binding);
    const row = this.#store.archivedBriefings(this.#mustHead(branch).node_hash, String(binding.seat), 1)[0];
    return row ? json(row, "packet_json") : undefined;
  }

  #visibleBriefings(binding: Row, branch: Id, head: TimelineNode): BriefingPacket[] {
    const saved = this.#store.archivedBriefings(head.node_hash, String(binding.seat)).map(row => json<BriefingPacket>(row, "packet_json"));
    return this.#store.currentRound(branch) ? [this.#readBriefing(binding), ...saved] : saved;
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
      const visible = binding ? new Set(this.#visibleBriefings(binding, branch, head).filter(packet => packet.map)
        .map(packet => packet.base_node_hash)) : undefined;
      const nodes = this.#store.lineage(head.node_hash).filter(node => !visible || visible.has(node.node_hash));
      const branches = binding ? [branch] : this.#store.rows("SELECT branch FROM branches ORDER BY branch='main' DESC,branch")
        .map(row => String(row.branch));
      return { branch, branches, head_node_hash: nodes.at(-1)?.node_hash ?? head.node_hash, nodes };
    });
  }

  #ledgerContext(token: string, branch: Id, nodeHash?: string) {
    const role = this.credentialRole(token);
    if (role !== "seat") return { node: nodeHash === undefined ? this.#mustHead(branch) : this.#readAncestor(branch, nodeHash), role };
    const binding = this.#branchBinding(token, branch);
    const packet = nodeHash === undefined ? this.#latestBriefing(binding, branch) :
      this.#visibleBriefings(binding, branch, this.#mustHead(branch)).find(item => item.base_node_hash === nodeHash);
    const scope = this.#store.settings().scopes.find(item => item.seat_id === binding.seat);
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
      const current = this.#store.currentRound(branch);
      const activeRound = role !== "spectator" && current?.base_hash === node.node_hash ? current : undefined;
      const archived = this.#store.row("SELECT bundle_json,replay_input_json FROM timeline_nodes WHERE node_hash=?", node.node_hash);
      const archive = archived?.bundle_json ? json<ArchivedDecisions>(archived, "bundle_json") : undefined;
      const decisions = archive?.submissions.map(item => item.decision) ?? [];
      const visibleSeats = this.#store.settings().seats.filter(seat => seat.tier === 2 && (role !== "seat" || seat.seat_id === packet?.seat_id));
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
        const countries = [...new Set((scope?.owned_actor_ids ?? seat.actor_ids).flatMap(actor => {
          const entry = node.snapshot.actors[actor];
          return entry ? [entry.country_id] : [];
        }))].sort();
        const operator = role !== "spectator" && archivedSeats && Object.hasOwn(archivedSeats, seat.seat_id)
          ? archivedSeats[seat.seat_id]?.operator_id : undefined;
        const receipt = role !== "spectator" ? this.#store.row(
          "SELECT receipt_json FROM factual_receipts WHERE node_hash=? AND audience=?", node.node_hash, seatAudience(seat.seat_id)) : undefined;
        const seatFacts = receipt ? json<SeatReceipt>(receipt, "receipt_json").facts : undefined;
        return { seat_id: seat.seat_id, countries, status: decision?.submission_status ?? "inactive",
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
      const map: WorkbenchMap = { ...projection, links,
        goods: Object.fromEntries([...visibleGoods].map(id => [id, node.snapshot.commodities[id]?.name ?? projection.goods[id] ?? id])),
        ...(measures?.transport_load_unit ? { transport_load_unit: measures.transport_load_unit } : {}),
        ...(measures?.good_units ? { good_units: Object.fromEntries([...visibleGoods].flatMap(id =>
          Object.hasOwn(measures.good_units!, id) ? [[id, measures.good_units![id]!]] : [])) } : {}),
      };
      return { node: selected, map, seats, decision_turn: archive ? tick : null,
        ...(activeRound && nextRound ? { next_round: { turn: Number(activeRound.turn), frozen: activeRound.frozen_at !== null,
          seats: seats.map(({ seat_id, countries }) => {
            const submission = nextRound.find(item => item.seat_id === seat_id);
            const binding = this.#store.row("SELECT operator_id,operator_type FROM seat_operator_bindings WHERE branch=? AND seat=?", branch, seat_id);
            return { seat_id, countries, status: submission?.submission_status ?? "pending",
              ...(binding ? { operator_id: String(binding.operator_id), operator_type: binding.operator_type as OperatorType } : {}),
              ...(submission && (role === "seat" || activeRound.frozen_at !== null) ? { items: submission.items } : {}) };
          }) } } : {}) };
    });
  }

  ledgerView(token: string, branch: Id, nodeHash?: string): WorkbenchLedger {
    return this.#store.transaction(() => {
      const { node, scope, packet, role } = this.#ledgerContext(token, branch, nodeHash);
      const rows = node.snapshot.sna_actor_logs.filter(row =>
        row.tick === node.snapshot.tick && (!scope || scope.allowed_query_views.includes("sna") &&
          typeof row.actor_id === "string" && scope.owned_actor_ids.includes(row.actor_id)));
      const catalog = scope && packet
        ? scope.allowed_query_views.includes("capacity") ? capacityCatalog(capacitySnapshot(node.snapshot, scope, packet))
          : { countries: [], goods: [] } : capacityCatalog(node.snapshot);
      const seatIds = role === "seat" ? [scope!.seat_id] : role === "host"
        ? this.#store.settings().seats.filter(seat => seat.tier === 2).map(seat => seat.seat_id) : [];
      const actors = Object.fromEntries(rows.flatMap(row => {
        const id = row.actor_id;
        const actor = typeof id === "string" && Object.hasOwn(node.snapshot.actors, id) ? node.snapshot.actors[id] : undefined;
        return actor ? [[actor.id, { name: actor.name, country_id: actor.country_id }]] : [];
      }));
      const currency = this.#measurements()?.account_currency;
      return { turn: node.snapshot.tick, rows, actors, ...(currency ? { currency } : {}), ...catalog, seat_ids: seatIds };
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
      } else if (role !== "host") throw new RuntimeError("ERR_SCOPE");
      if (!this.#store.settings().seats.some(item => item.seat_id === seat && item.tier === 2)) throw new RuntimeError("ERR_SCOPE");
      const head = this.#mustHead(branch);
      const audience = seatAudience(seat);
      const rounds = this.#store.archivedBriefings(head.node_hash, seat).reverse().flatMap(row => {
        const hash = String(row.node_hash);
        const fact = this.#store.row("SELECT receipt_json FROM factual_receipts WHERE node_hash=? AND audience=?", hash, audience);
        if (!fact) return [];
        const narratives = this.#store.rows(`SELECT version,text_markdown,created_at FROM narrative_reports
          WHERE node_hash=? AND audience=? ORDER BY version`, hash, audience).map(report => ({
          node_hash: hash, version: Number(report.version), text_markdown: String(report.text_markdown), created_at: String(report.created_at),
        }));
        return [{ briefing: json<BriefingPacket>(row, "packet_json"), receipt: json<SeatReceipt>(fact, "receipt_json"), narratives }];
      });
      return { branch, seat_id: seat, head_node_hash: head.node_hash, rounds };
    });
  }

  submit(token: string, decision: DecisionSubmission): string {
    return this.#withSeat(token, binding => {
      validateDecision(decision);
      if (binding.seat !== decision.seat_id || binding.branch !== decision.branch) throw new RuntimeError("ERR_SCOPE");
      if (decision.model_source && binding.operator_type !== "ai_agent") throw new RuntimeError("ERR_SCOPE");
      const round = this.#store.currentRound(decision.branch);
      if (!round || round.base_hash !== decision.base_node_hash || round.turn !== decision.turn) {
        throw new RuntimeError("ERR_STALE_ROUND");
      }
      const now = this.#now();
      if (round.frozen_at !== null || now >= String(round.deadline)) throw new RuntimeError("ERR_FROZEN");
      const roundId = String(round.round_id);
      const contentHash = digest(clone(decision));
      const prior = this.#store.row("SELECT content_hash FROM submissions WHERE round_id=? AND seat=?", roundId, decision.seat_id);
      if (prior) {
        if (prior.content_hash === contentHash) return contentHash;
        throw new RuntimeError("ERR_WORKFLOW");
      }
      this.#store.run("INSERT INTO submissions VALUES(?, ?, ?, ?, ?, NULL)", roundId, decision.seat_id,
        decision.submission_id, canonicalizeJson(decision), contentHash);
      return contentHash;
    });
  }

  freeze(host: string, branch: Id, closeDeferred = false): readonly FrozenSubmission[] {
    return this.#store.transaction(() => {
      this.#host(host);
      const round = this.#store.currentRound(branch);
      if (!round) throw new RuntimeError("ERR_STALE_ROUND");
      const roundId = String(round.round_id);
      if (round.frozen_at !== null) return this.#frozen(round);
      const already = new Set(this.#store.rows("SELECT seat FROM submissions WHERE round_id=?", roundId).map(row => row.seat));
      const absent = this.#store.settings().seats.filter(seat => seat.tier === 2 && !already.has(seat.seat_id));
      const now = this.#now();
      if (absent.length > 0 && now < String(round.deadline)) throw new RuntimeError("ERR_WORKFLOW");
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
      return this.#frozen({ ...round, frozen_at: now });
    });
  }

  #frozen(round: Row): FrozenSubmission[] {
    if (round.frozen_at === null) throw new RuntimeError("ERR_WORKFLOW");
    const config = this.#store.settings();
    return this.#store.rows("SELECT * FROM submissions WHERE round_id=? ORDER BY seat", String(round.round_id)).map(row => {
      const decision = json<DecisionSubmission>(row, "decision_json");
      const behavior = decision.submission_status === "offline_default"
        ? config.seats.find(seat => seat.seat_id === decision.seat_id)?.offline_behavior ?? "hold" : undefined;
      return { decision, content_hash: String(row.content_hash), frozen_at: String(row.frozen_at),
        ...(behavior === undefined ? {} : { offline_behavior: behavior }) };
    });
  }

  #commandContext(branch: Id, roundId: string): CommandContext {
    const configured = this.#store.settings().seats;
    const seats = Object.fromEntries(this.#store.rows("SELECT seat,operator_id FROM seat_operator_bindings WHERE branch=?", branch)
      .flatMap(row => {
        const config = configured.find(seat => seat.seat_id === row.seat);
        if (!config) return [];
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
        if (round.base_hash !== bundle.base_node_hash || round.turn !== bundle.turn) throw new RuntimeError("ERR_STALE_ROUND");
        const roundId = String(round.round_id);
        const context = this.#commandContext(bundle.branch, roundId);
        validateBundle(bundle, this.#frozen(round), this.#briefings(roundId), this.#offers(roundId),
          new Set(Object.keys(context.scenario_events ?? {})));
        const topology = this.#store.settings().topology;
        const input: TurnOptions = { ...(topology ? { substrate: topology } : {}), ...clone(rules),
          commands: bundle.commands, authority: context, recordRouteFlows: true };
        return { roundId, head: this.#mustHead(bundle.branch), bundle, contextHash: this.#contextHash(bundle.branch, context), input };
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
    return this.#store.transaction(() => {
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
      const simDate = seasonDate(String(opening.sim_date), preview.snapshot.tick - Number(opening.world_tick));
      const nodeHash = digest([branch, head.node_hash, simDate, preview.state_hash, bundleDigest]);
      const now = this.#now();
      this.#store.run("INSERT INTO timeline_nodes VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        nodeHash, branch, head.node_hash, preview.snapshot.tick, simDate, preview.state_hash, canonicalizeJson(preview.snapshot),
        bundleDigest, canonicalizeJson({ bundle, submissions, round_id: roundId }), String(ticket.preview_json),
        String(ticket.replay_input_json), now);
      this.#store.run("INSERT INTO factual_receipts VALUES(?, 'host', ?)", nodeHash,
        canonicalizeJson({ node_hash: nodeHash, turn: bundle.turn, facts: preview.receipts, conservation: preview.conservation,
          accounts: preview.accounts, logistics: preview.logistics }));
      for (const submission of submissions) {
        const seat = submission.decision.seat_id;
        const commandIds = new Set([...owners].filter(([, owner]) => owner === seat).map(([id]) => id));
        const receipt: SeatReceipt = {
          node_hash: nodeHash, turn: bundle.turn, submission_status: submission.decision.submission_status,
          facts: projectFacts(preview.receipts, commandIds),
        };
        this.#store.run("INSERT INTO factual_receipts VALUES(?, ?, ?)", nodeHash, seatAudience(seat), canonicalizeJson(receipt));
      }
      if (this.#store.run("UPDATE branches SET head_hash=? WHERE branch=? AND head_hash=? AND epoch=?",
        nodeHash, branch, head.node_hash, Number(round.epoch)) !== 1) throw new RuntimeError("ERR_STALE_ROUND");
      return this.#store.lookupNode(nodeHash)!;
    });
  }

  #readAncestor(branch: Id, nodeHash: string): TimelineNode {
    if (!this.#store.hasAncestor(this.#mustHead(branch).node_hash, nodeHash)) throw new RuntimeError("ERR_SCOPE");
    return this.#store.lookupNode(nodeHash)!;
  }

  readReceipt(token: string, nodeHash: string): SeatReceipt {
    return this.#withSeat(token, binding => {
      this.#readAncestor(String(binding.branch), nodeHash);
      const row = this.#store.row("SELECT receipt_json FROM factual_receipts WHERE node_hash=? AND audience=?",
        nodeHash, seatAudience(binding.seat));
      if (!row) throw new RuntimeError("ERR_SCOPE");
      return json(row, "receipt_json");
    });
  }

  history(token: string): readonly BriefingPacket[] {
    return this.#withSeat(token, binding => this.#store
      .archivedBriefings(this.#mustHead(String(binding.branch)).node_hash, String(binding.seat))
      .map(row => json<BriefingPacket>(row, "packet_json")));
  }

  undoTurn(host: string, branch: Id): TimelineNode {
    return this.#store.transaction(() => {
      this.#host(host);
      const head = this.#mustHead(branch);
      if (head.parent_node_hash === null) throw new RuntimeError("ERR_WORKFLOW");
      this.#store.run("UPDATE branches SET head_hash=?, epoch=epoch+1 WHERE branch=?", head.parent_node_hash, branch);
      const epoch = Number(this.#store.row("SELECT epoch FROM branches WHERE branch=?", branch)!.epoch);
      this.#store.run("INSERT INTO withdrawals VALUES(?, ?, ?, ?)", branch, head.node_hash, epoch, this.#now());
      for (const row of this.#store.rows("SELECT seat FROM seat_operator_bindings WHERE branch=?", branch)) {
        this.#store.run(`UPDATE seat_operator_bindings SET session_epoch=session_epoch+1, token_hash=?, bound_at=?
          WHERE branch=? AND seat=?`, tokenHash(newToken()), this.#now(), branch, String(row.seat));
      }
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
    const stages = this.#store.transaction(() => {
      this.#host(host);
      return this.#store.ancestors(this.#mustHead(branch).node_hash).reverse().map(node => ({
        node, archived: this.#store.row("SELECT replay_input_json,preview_json FROM timeline_nodes WHERE node_hash=?", node.node_hash)!,
      }));
    });
    const opening = stages[0]!.node;
    let snapshot = opening.snapshot;
    if (digest(snapshot) !== opening.state_hash) throw new Error("期初快照摘要不一致");
    const result = [{ node_hash: opening.node_hash, state_hash: opening.state_hash }];
    for (const { node, archived } of stages.slice(1)) {
      const replayed = await simulateTurn(snapshot, json<TurnOptions>(archived, "replay_input_json"));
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
      return { node_hash: nodeHash, created_at: node.created_at, archive: node.bundle_json ? json(node, "bundle_json") : null,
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
      return { node_hash: nodeHash, version, text_markdown: text, created_at: now };
    });
  }

  readNarrative(token: string, nodeHash: string, version: number): NarrativeReport {
    return this.#withSeat(token, binding => {
      this.#readAncestor(String(binding.branch), nodeHash);
      const row = this.#store.row("SELECT * FROM narrative_reports WHERE node_hash=? AND audience=? AND version=?",
        nodeHash, seatAudience(binding.seat), version);
      if (!row) throw new RuntimeError("ERR_SCOPE");
      return { node_hash: nodeHash, version, text_markdown: String(row.text_markdown), created_at: String(row.created_at) };
    });
  }
}
