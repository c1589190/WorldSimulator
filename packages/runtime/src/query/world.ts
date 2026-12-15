import { decisionItems, type ArchivedDecisions } from "../decision-projection.js";
import { type CanonicalWorldSnapshot, type Id, type TurnOptions } from "@worldsim/core";
import type { AtlasSeat, AtlasTimeline, AtlasView, CampaignSettings, DecisionSubmission, OperatorType, QueryView, SeatReceipt, TimelineNode, WorkbenchMap, WorkbenchMeasurements, PopulationView } from "../contracts.js";
import { pendingLetter } from "../decision-intent.js";
import { createMapProjection } from "../map-projection.js";
import { projectFreight } from "../freight-view.js";
import { populationRows } from "../population.js";
import { ErrorProjector, RuntimeError } from "../visibility.js";
import { CampaignStore } from "../store.js";
import { Communications, audience as bindingAudience } from "../communications.js";
import { actorFromSeat } from "../government-seats.js";
import { transportActivity } from "../transport-activity.js";
import { json } from "../runtime-json.js";
import type { IdentityAccess } from "../identity/access.js";
import type { BriefingAccess } from "../briefing/access.js";
import type { QueryTransport } from "./transport.js";
import type { QueryEconomy } from "./economy.js";
import type { BriefingMessages } from "../briefing/messages.js";
import type { SettlementSources } from "../settlement/sources.js";
import { seatAudience } from "../projection-helpers.js";

interface Dependencies {
  readonly store: CampaignStore;
  readonly communication: Communications;
  readonly measurements: () => WorkbenchMeasurements | undefined;
  readonly identityAccess: Pick<IdentityAccess, "host" | "authenticateRoot" | "mustHead" | "withSeat" | "credentialRole" | "binding" | "branchBinding">;
  readonly briefingAccess: Pick<BriefingAccess, "briefingAccess" | "latestBriefing" | "visibleBriefings">;
  readonly queryTransport: Pick<QueryTransport, "seatTransportMap" | "transportSeatContext">;
  readonly queryEconomy: Pick<QueryEconomy, "ledgerContext">;
  readonly briefingMessages: Pick<BriefingMessages, "notice">;
  readonly settlementSources: Pick<SettlementSources, "economyReceipt">;
}

export class QueryWorld {
  constructor(private readonly deps: Dependencies) {}

  /** 续跑沿用本库根节点。独立导入时根节点可以是另一个剧本的任意期末。 */
  campaignOpening(host: string): { world: CanonicalWorldSnapshot; date: string; settings: CampaignSettings; state_hash: string } {
    return this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      const root = this.deps.store.row("SELECT node_hash FROM timeline_nodes WHERE parent_hash IS NULL LIMIT 1");
      if (!root) throw new RuntimeError("ERR_WORKFLOW");
      const node = this.deps.store.lookupNode(String(root.node_hash))!;
      return {world:node.snapshot,date:node.sim_date,settings:this.deps.store.settings(),state_hash:node.state_hash};
    });
  }

  worldView(token: string, branch: Id): TimelineNode {
    return this.deps.store.transaction(() => {
      const role = this.deps.identityAccess.authenticateRoot(token, ["host", "spectator"]);
      const node = this.deps.identityAccess.mustHead(branch);
      if (role === "spectator" && (!this.deps.store.settings().spectators_enabled || node.snapshot.chronology || node.snapshot.support || node.snapshot.monetary || node.snapshot.waterborne ||
        node.snapshot.trade_agreements?.length || Object.values(node.snapshot.government?.countries ?? {}).some(g => g.directives) ||
        Object.values(node.snapshot.military_forces).some(force => force.formation))) throw new RuntimeError("ERR_SCOPE");
      return node;
    });
  }

  queryView(token: string, view: QueryView, id?: Id): unknown {
    return this.deps.identityAccess.withSeat(token, binding => {
      const latest = this.deps.briefingAccess.briefingAccess(binding)[0];
      if (!latest) throw new RuntimeError("ERR_SCOPE");
      const { packet, scope } = latest;
      if (!scope || !scope.allowed_query_views.includes(view)) throw new RuntimeError("ERR_SCOPE");
      if (view === "map") {
        if (!packet.map || id !== undefined) throw new RuntimeError("ERR_SCOPE");
        return this.deps.queryTransport.seatTransportMap(token, String(binding.branch), packet);
      }
      if (view === "capacity") throw new RuntimeError("ERR_INVALID_INPUT");
      let available = view === "intel"
        ? packet.intel.map(item => ({ id: item.channel_id, value: item })) : packet.views[view] ?? [];
      if (view === "logistics") {
        const transport = this.deps.queryTransport.transportSeatContext(token, String(binding.branch), packet.base_node_hash);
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
      return this.deps.store.transaction(() => {
        const role = this.deps.identityAccess.credentialRole(token);
        if (role !== "seat") {
          const node = this.deps.identityAccess.mustHead(branch);
          const map = createMapProjection(node, role);
          const freight = projectFreight(node, { role });
          return freight ? { ...map, freight: { routes: freight.routes, ports: freight.ports } } : map;
        }
        const binding = this.deps.identityAccess.binding(token);
        if (binding.branch !== branch) throw new RuntimeError("ERR_SCOPE");
        const packet = this.deps.briefingAccess.latestBriefing(binding, branch);
        if (!packet?.map) throw new RuntimeError("ERR_SCOPE");
        return this.deps.queryTransport.seatTransportMap(token, branch, packet);
      });
    } catch (error) {
      throw ErrorProjector.project(error);
    }
  }

  atlasTimeline(token: string, branch: Id): AtlasTimeline {
    return this.deps.store.transaction(() => {
      const role = this.deps.identityAccess.credentialRole(token);
      const binding = role === "seat" ? this.deps.identityAccess.branchBinding(token, branch) : undefined;
      const head = this.deps.identityAccess.mustHead(branch);
      const packets = binding ? this.deps.briefingAccess.visibleBriefings(binding, branch).filter(packet => packet.map).reverse() : undefined;
      const nodes = packets ? [...new Map(packets.map(packet => [packet.base_node_hash, {
        node_hash: packet.base_node_hash, branch, sim_date: packet.sim_date, tick: packet.map!.as_of_turn,
      }])).values()] : this.deps.store.lineage(head.node_hash);
      const branches = binding ? [branch] : this.deps.store.rows("SELECT branch FROM branches ORDER BY branch='main' DESC,branch")
        .map(row => String(row.branch));
      return { branch, branches, head_node_hash: nodes.at(-1)?.node_hash ?? "", nodes };
    });
  }

  atlasView(token: string, branch: Id, nodeHash?: string): AtlasView {
    return this.deps.store.transaction(() => {
      const { node, packet, role, scope } = this.deps.queryEconomy.ledgerContext(token, branch, nodeHash);
      const projection = role === "seat" && packet ? this.deps.queryTransport.seatTransportMap(token, branch, packet) : createMapProjection(node, role);
      if (!projection) throw new RuntimeError("ERR_SCOPE");
      const freight = role === "seat" ? projection.freight : projectFreight(node, { role });
      const tick = node.snapshot.tick;
      const selected = { node_hash: node.node_hash, branch: node.branch, sim_date: node.sim_date, tick };
      const binding = role === "seat" ? this.deps.identityAccess.branchBinding(token, branch) : undefined;
      const current = binding ? (packet?.round_id ?
        this.deps.store.row("SELECT * FROM rounds WHERE round_id=?", packet.round_id) : undefined) : this.deps.store.currentRound(branch);
      const notices = binding ? this.deps.communication.inbox(bindingAudience(binding)) : undefined;
      const wasAnnounced = !binding || (current && this.deps.briefingMessages.notice(binding, String(current.round_id)));
      const activeRound = role !== "spectator" && wasAnnounced && current?.base_hash === node.node_hash ? current : undefined;
      const archived = this.deps.store.row("SELECT bundle_json,replay_input_json FROM timeline_nodes WHERE node_hash=?", node.node_hash);
      const canReadResult = !notices || notices.some(message => message.kind === "receipt" && message.base_node_hash === node.node_hash);
      const archive = canReadResult && archived?.bundle_json ? json<ArchivedDecisions>(archived, "bundle_json") : undefined;
      const decisions = archive?.submissions.map(item => item.decision) ?? [];
      const visibleSeats = this.deps.store.settings(node).seats.filter(seat => seat.tier === 2 && (role !== "seat" || seat.seat_id === packet?.seat_id));
      const archivedSeats = archived?.replay_input_json ? json<TurnOptions>(archived, "replay_input_json").authority?.seats : undefined;
      const fullReceipt = role === "seat" ? undefined : this.deps.settlementSources.economyReceipt(node.node_hash);
      const facts = fullReceipt?.facts ?? [];
      const activity = fullReceipt?.logistics ? transportActivity(node.snapshot, fullReceipt.logistics,
        node.parent_node_hash ? this.deps.store.lookupNode(node.parent_node_hash)?.snapshot : undefined) : undefined;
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
        const receipt = canReadResult && role !== "spectator" ? this.deps.store.row(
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
      const nextRound = activeRound ? this.deps.store.rows("SELECT decision_json FROM submissions WHERE round_id=?", String(activeRound.round_id))
        .map(row => json<DecisionSubmission>(row, "decision_json")) : undefined;
      const visibleGoods = new Set(Object.keys(projection.goods));
      for (const { activity } of links) {
        for (const id of Object.keys(activity?.dispatched ?? {})) visibleGoods.add(id);
        for (const id of Object.keys(activity?.arrived ?? {})) visibleGoods.add(id);
      }
      const measures = this.deps.measurements();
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
            const binding = this.deps.store.row("SELECT operator_id,operator_type FROM seat_operator_bindings WHERE branch=? AND seat=?", branch, seat_id);
            return { seat_id, countries, status: submission?.submission_status ?? "pending",
              ...(display_name ? { display_name } : {}), ...(political_kind ? { political_kind } : {}),
              ...(binding ? { operator_id: String(binding.operator_id), operator_type: binding.operator_type as OperatorType } : {}),
              ...(submission && (role === "seat" || activeRound.frozen_at !== null) ? { items: submission.items } : {}) };
          }) } } : {}) };
    });
  }

  populationView(token: string, branch: Id, country: Id, nodeHash?: string): PopulationView {
    return this.deps.store.transaction(() => {
      const { node, scope, packet } = this.deps.queryEconomy.ledgerContext(token, branch, nodeHash);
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
        const earlier = this.deps.store.lookupNode(parent.parent_node_hash);
        if (!earlier) break;
        if (earlier.snapshot.tick < node.snapshot.tick) return { ...project(node), previous: project(earlier) };
        parent = earlier;
      }
      return project(node);
    });
  }
}
