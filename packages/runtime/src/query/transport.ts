import { dispatch } from "../history/receipts.js";
import { readHandover } from "../independent-node.js";
import { type CanonicalWorldSnapshot, type Id, type LogisticsResult, type TurnPreview } from "@worldsim/core";
import type { BriefingPacket, RoundStatus, TimelineNode } from "../contracts.js";
import { createMapProjection, projectTransportLinks } from "../map-projection.js";
import { freightPage, projectFreight, type FreightQuery } from "../freight-view.js";
import { projectTransport, transportPage, type TransportQuery } from "../transport-view.js";
import { estimateCorridor, projectSupplyMap, transportNetwork, type SupplyMapQuery, type TransportMapQuery } from "../transport-network.js";
import { RuntimeError } from "../visibility.js";
import { CampaignStore, digest, tokenHash } from "../store.js";
import { Communications, audience as bindingAudience } from "../communications.js";
import type { MountedMapSubstrate } from "../map-substrate.js";
import { json } from "../runtime-json.js";
import type { SettlementSources } from "../settlement/sources.js";
import type { IdentityAccess } from "../identity/access.js";
import type { HistoryLedger } from "../history/ledger.js";
import { intersectVisibility } from "../projection-helpers.js";

interface Dependencies {
  readonly store: CampaignStore;
  readonly communication: Communications;
  readonly mapSubstrate: MountedMapSubstrate | undefined;
  readonly settlementSources: Pick<SettlementSources, "economyReceipt" | "economyJournal">;
  readonly identityAccess: Pick<IdentityAccess, "binding" | "credentialRole" | "mustHead">;
  readonly historyLedger: Pick<HistoryLedger, "readAncestor">;
}

export class QueryTransport {
  constructor(private readonly deps: Dependencies) {}

  freightHistory(node: TimelineNode, withJournal = true): { logistics: LogisticsResult | undefined; cancelledCargo: Set<string>; journal: TurnPreview["journal"] | undefined; parent: CanonicalWorldSnapshot | undefined } {
    const record = this.deps.settlementSources.economyReceipt(node.node_hash);
    const cancelledCargo = new Set((record?.facts ?? []).flatMap(row =>
      typeof row.details.reservation_id === "string" && typeof row.details.released_qty === "number" ? [row.details.reservation_id] : []));
    return { logistics: record?.logistics, cancelledCargo,
      journal: withJournal ? this.deps.settlementSources.economyJournal(node) : undefined,
      parent: node.parent_node_hash ? this.deps.store.lookupNode(node.parent_node_hash)?.snapshot : undefined };
  }

  transportSeatContext(token: string, branch: Id, nodeHash?: string) {
    const binding = this.deps.identityAccess.binding(token, false);
    if (binding.branch !== branch) throw new RuntimeError("ERR_SCOPE");
    const selected = this.deps.communication.transportPublications(bindingAudience(binding)).find(({ message }) =>
      nodeHash === undefined || message.base_node_hash === nodeHash);
    const packet = selected?.message.payload.packet;
    const node = packet && this.deps.store.lookupNode(packet.base_node_hash);
    const configured = this.deps.store.settings(branch).scopes.find(row => row.seat_id === binding.seat);
    const historical = node && this.deps.store.settings({ ...node, branch }).scopes.find(row => row.scope_id === packet?.scope_id);
    // Older archives have a scope digest but do not retain a separate publication envelope.
    const legacy = historical && selected?.legacyScope === this.deps.communication.scopeAt(packet!.seat_id, node, historical) ? historical : undefined;
    const published = selected?.scope ?? legacy;
    if (!node || !packet || !selected || !published) throw new RuntimeError("ERR_SCOPE");
    const current = { ...configured ?? published, ...this.deps.store.transportOverride(branch, packet.seat_id) };
    const scope = intersectVisibility(published, current);
    const intel = packet.intel.filter(entry => scope.intel_channels.some(channel => channel.channel_id === entry.channel_id));
    const access = digest([selected.message.message_id, binding.session_epoch, binding.participant ?? binding.operator_id, current, scope]);
    return { node, packet, scope, intel, access };
  }

  seatTransportMap(token: string, branch: Id, packet: BriefingPacket) {
    const { node, scope, intel } = this.transportSeatContext(token, branch, packet.base_node_hash);
    if (!scope.allowed_query_views.includes("map") || !packet.map) throw new RuntimeError("ERR_SCOPE");
    const ancestors = this.transportAncestors(node, intel);
    const transportMap = createMapProjection(node, "seat", { scope, intel, ancestors });
    const freight = projectFreight(node, { role: "seat", scope, intel, ancestors });
    const map = { ...transportMap };
    return freight ? { ...map, freight: { routes: freight.routes, ports: freight.ports } } : map;
  }

  transportAncestors(node: TimelineNode, intel: BriefingPacket["intel"]) {
    const context = readHandover(this.deps.store, node);
    if (context) return [{ ...node, delayed: context.observations }];
    const oldest = Math.min(node.snapshot.tick, ...intel.map(item => item.as_of_turn));
    const ancestry: TimelineNode[] = [];
    for (const step of this.deps.store.ancestors(node.node_hash)) {
      ancestry.push(step);
      if (step.snapshot.tick <= oldest) break;
    }
    return ancestry;
  }

  transportStatus(token: string, branch: Id): Pick<RoundStatus,
    "transport_available" | "transport_access" | "transport_node_hash"> | undefined {
    try {
      const view = this.transportSeatContext(token, branch);
      return { transport_available: view.scope.allowed_query_views.includes("logistics"), transport_access: view.access,
        transport_node_hash: view.node.node_hash };
    } catch (error) {
      if (!(error instanceof RuntimeError) || error.code !== "ERR_SCOPE") throw error;
      return undefined;
    }
  }

  freightView(token: string, query: FreightQuery) {
    return this.deps.store.transaction(() => {
      const role = this.deps.identityAccess.credentialRole(token);
      const seat = role === "seat" ? this.transportSeatContext(token, query.branch, query.node_hash) : undefined;
      const node = seat?.node ?? (query.node_hash ? this.deps.historyLedger.readAncestor(query.branch, query.node_hash) : this.deps.identityAccess.mustHead(query.branch));
      if (seat && !seat.scope.allowed_query_views.includes("logistics")) throw new RuntimeError("ERR_SCOPE");
      const freight = projectFreight(node, { role, showGeometry: !seat || Boolean(seat.packet.map && seat.scope.allowed_query_views.includes("map")),
        includesDetail: (section, id) => Boolean(query.detail && (!query.section || query.section === section) && (!query.id || query.id === id)),
        ...(seat ? { scope: seat.scope, intel: seat.intel,
        ancestors: this.transportAncestors(node, seat.intel) } : {}),
        ...(role !== "spectator" && node.snapshot.waterborne ? this.freightHistory(node,
          Boolean(query.detail && (!query.section || query.section === "batches" || query.section === "voyages"))) : {}) });
      const page = freightPage(freight, node, query, seat?.access ?? digest([role, tokenHash(token)]));
      if (query.id !== undefined && !page.rows.length) throw new RuntimeError("ERR_SCOPE");
      return page;
    });
  }

  transportView(token: string, query: TransportQuery) {
    return this.deps.store.transaction(() => {
      const role = this.deps.identityAccess.credentialRole(token);
      const seat = role === "seat" ? this.transportSeatContext(token, query.branch, query.node_hash) : undefined;
      const node = seat?.node ?? (query.node_hash ? this.deps.historyLedger.readAncestor(query.branch, query.node_hash) : this.deps.identityAccess.mustHead(query.branch));
      if (seat && !seat.scope.allowed_query_views.includes("logistics")) throw new RuntimeError("ERR_SCOPE");
      const history = role === "spectator" ? undefined : this.freightHistory(node,
        Boolean(query.detail && (!query.section || query.section === "cargo" || query.section === "voyages")));
      const showGeometry = !seat || Boolean(seat.packet.map && seat.scope.allowed_query_views.includes("map"));
      const ancestors = seat ? this.transportAncestors(node, seat.intel) : undefined;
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
      const stored = role === "host" && query.detail && (!query.section || query.section === "markets") && this.deps.store.row(
        "SELECT json_extract(preview_json,'$.markets') AS markets FROM timeline_nodes WHERE node_hash=?", node.node_hash);
      const rows = projectTransport(node, { role, map, freight, showGeometry, id: query.id, observedLinks, logistics: history?.logistics,
        previous: history?.parent, owners: seat ? new Set(seat.scope.owned_actor_ids) : undefined,
        dispatch: seat?.scope.transport_dispatch,
        supportNodes: this.deps.mapSubstrate?.substrate_id === node.snapshot.overlay?.substrate_id
          ? this.deps.mapSubstrate?.substrate.supply_nodes : undefined,
        showForces: seat?.scope.allowed_query_views.includes("forces"),
        markets: stored && stored.markets ? json<TurnPreview["markets"]>(stored, "markets") : undefined,
      });
      return transportPage(rows, node, query, seat?.access ?? digest([role, tokenHash(token)]));
    });
  }

  networkAccess(token: string, branch: Id, hash?: string, corridor?: Id, focus = false) {
    const role = this.deps.identityAccess.credentialRole(token);
    const seat = role === "seat" ? this.transportSeatContext(token, branch, hash) : undefined;
    if (seat && !seat.scope.allowed_query_views.includes("logistics")) throw new RuntimeError("ERR_SCOPE");
    const node = seat?.node ?? (hash ? this.deps.historyLedger.readAncestor(branch, hash) : this.deps.identityAccess.mustHead(branch));
    const geography = !seat || Boolean(seat.packet.map && seat.scope.allowed_query_views.includes("map"));
    const intel = seat ? { scope: seat.scope, intel: seat.intel,
      ancestors: this.transportAncestors(node, seat.intel) } : undefined;
    const links = projectTransportLinks(node, role, intel, corridor, focus, geography);
    const map = seat && geography && intel && corridor === undefined ? createMapProjection(node, role, intel, links) : undefined;
    return { node, access: { role, geography, links, map, scope: seat?.scope, packet: seat?.packet,
      monthsPerTurn: this.deps.store.settings(branch).months_per_turn } };
  }

  estimateTransport(token: string, branch: Id, corridor: Id, nodeHash?: string) {
    return this.deps.store.transaction(() => {
      const { node, access } = this.networkAccess(token, branch, nodeHash, corridor);
      return estimateCorridor(node, corridor, access);
    });
  }

  transportMap(token: string, query: TransportMapQuery) {
    return this.deps.store.transaction(() => {
      const { node, access } = this.networkAccess(token, query.branch, query.node_hash, undefined, Boolean(query.market_id));
      return transportNetwork(node, query, access);
    });
  }

  supplyMap(token: string, query: SupplyMapQuery) {
    return this.deps.store.transaction(() => {
      const { node, access } = this.networkAccess(token, query.branch, query.node_hash);
      const history = access.role !== "spectator" && query.country_id ? this.freightHistory(node, false) : undefined;
      return projectSupplyMap(node, query, access, history?.logistics, history?.parent);
    });
  }
}
