import { type Id } from "@worldsim/core";
import type { BriefingPacket } from "../contracts.js";
import { supportBriefing } from "../support-briefing.js";
import { createMapProjection } from "../map-projection.js";
import { projectFreight } from "../freight-view.js";
import { createBriefing, RuntimeError } from "../visibility.js";
import { CampaignStore, digest, type Row } from "../store.js";
import { Communications, audience as bindingAudience } from "../communications.js";
import { governmentProjection, politicalSeats } from "../government-seats.js";
import type { IdentityAccess } from "../identity/access.js";
import type { SettlementSources } from "../settlement/sources.js";
import type { QueryTransport } from "../query/transport.js";
import { intersectVisibility } from "../projection-helpers.js";

interface Dependencies {
  readonly store: CampaignStore;
  readonly communication: Communications;
  readonly identityAccess: Pick<IdentityAccess, "withSeat" | "mustHead">;
  readonly settlementSources: Pick<SettlementSources, "briefingAncestors">;
  readonly queryTransport: Pick<QueryTransport, "freightHistory">;
}

export class BriefingAccess {
  constructor(private readonly deps: Dependencies) {}

  readBriefing(binding: Row): BriefingPacket {
    const packet = this.latestBriefing(binding, String(binding.branch));
    if (!packet) throw new RuntimeError("ERR_SCOPE");
    return packet;
  }

  getBriefing(token: string): BriefingPacket {
    return this.deps.identityAccess.withSeat(token, binding => this.readBriefing(binding));
  }

  latestBriefing(binding: Row, branch: Id): BriefingPacket | undefined {
    return this.visibleBriefings(binding, branch)[0];
  }

  visibleBriefings(binding: Row, _branch: Id): BriefingPacket[] {
    return this.briefingAccess(binding).map(item => item.packet);
  }

  briefingAccess(binding: Row) {
    const target = bindingAudience(binding);
    const settings = this.deps.store.settings(target.branch);
    const current = settings.scopes.find(item => item.seat_id === target.seat);
    const seat = settings.seats.find(item => item.seat_id === target.seat);
    if (!current || !seat) return [];
    const currentDigest = this.deps.communication.scope(target.seat, target.branch);
    const override = this.deps.store.transportOverride(target.branch, target.seat);
    const political = politicalSeats(this.deps.identityAccess.mustHead(target.branch)).find(item => item.seat.seat_id === target.seat);
    return this.deps.communication.transportPublications(target, false).flatMap(publication => {
      const packet = publication.message.payload.packet!;
      const node = this.deps.store.lookupNode(packet.base_node_hash);
      if (!node) return [];
      const issued = this.deps.store.settings({ ...node, branch: target.branch }).scopes.find(item => item.scope_id === packet.scope_id && item.seat_id === target.seat);
      if (!issued || !publication.scope && publication.legacyScope !== this.deps.communication.scopeAt(target.seat, node, issued) &&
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
      const ancestors = this.deps.settlementSources.briefingAncestors(node, scope);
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
          showGeometry: allowedTransportMap, ...this.deps.queryTransport.freightHistory(node) }) : undefined;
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
}
