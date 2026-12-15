import { type Id } from "@worldsim/core";
import type { BriefingPacket, RoundAnchor, TimelineNode, GovernmentDisclosure, PoliticalIdentity } from "../contracts.js";
import { regionalNotice } from "../regions.js";
import { supportBriefing } from "../support-briefing.js";
import { AdjudicationDocket } from "../adjudication-docket.js";
import { createMapProjection } from "../map-projection.js";
import { projectFreight } from "../freight-view.js";
import { organizationalBriefing } from "../directive-round.js";
import { createBriefing } from "../visibility.js";
import { CampaignStore, digest } from "../store.js";
import { Communications, audience as bindingAudience } from "../communications.js";
import { governmentProjection, politicalSeats, type PoliticalSeat } from "../government-seats.js";
import type { BriefingMessages } from "./messages.js";
import type { SettlementSources } from "../settlement/sources.js";
import type { QueryTransport } from "../query/transport.js";
import type { SettlementCalendar } from "../settlement/calendar.js";

interface Dependencies {
  readonly docket: AdjudicationDocket;
  readonly communication: Communications;
  readonly store: CampaignStore;
  readonly briefingMessages: Pick<BriefingMessages, "currentMessages">;
  readonly settlementSources: Pick<SettlementSources, "briefingAncestors">;
  readonly queryTransport: Pick<QueryTransport, "freightHistory">;
  readonly settlementCalendar: Pick<SettlementCalendar, "economicWindow">;
}

export class BriefingBuilder {
  constructor(private readonly deps: Dependencies) {}

  pendingCases(branch: Id, seat: Id, nodeHash: string) {
    if (!this.deps.docket.config(branch)) return {};
    const binding = this.deps.communication.binding(branch, seat);
    if (!binding) return {};
    const pending_cases = this.deps.briefingMessages.currentMessages(bindingAudience(binding)).flatMap(message =>
      message.payload.case_notice && this.deps.store.hasAncestor(nodeHash, message.base_node_hash) ?
        [{ ...message.payload.case_notice, message_id: message.message_id }] : []);
    return pending_cases.length ? { pending_cases } : {};
  }

  packet(base: TimelineNode, details: RoundAnchor, seatId: Id): BriefingPacket {
    const settings = this.deps.store.settings({ ...base, branch: details.branch });
    const seat = settings.seats.find(item => item.seat_id === seatId)!;
    const scope = settings.scopes.find(item => item.seat_id === seatId)!;
    const override = this.deps.store.transportOverride(details.branch, seatId);
    const transportScope = override ? { ...scope, ...override } : scope;
    const ancestors = this.deps.settlementSources.briefingAncestors(base, scope);
    const briefing = createBriefing(details, "", ancestors, scope, seat);
    const transportMap = override && briefing.map ? createMapProjection(base, "seat", {
      scope: transportScope, intel: briefing.intel, ancestors,
    }) : undefined;
    const original = transportMap ? { ...briefing, map: { ...briefing.map!, links: transportMap.links } } : briefing;
    const freight = base.snapshot.waterborne && scope.allowed_query_views.includes("logistics") && transportScope.allowed_query_views.includes("logistics")
      ? projectFreight(base, { role: "seat", scope: transportScope, intel: original.intel, ancestors,
        showGeometry: Boolean(original.map && transportScope.allowed_query_views.includes("map")), ...this.deps.queryTransport.freightHistory(base) }) : undefined;
    const packet = freight ? { ...original, freight } : original;
    const political = politicalSeats(base).find(item => item.seat.seat_id === seatId);
    const window = this.deps.settlementCalendar.economicWindow(base, settings);
    const settlement = settings.months_per_turn === undefined && !window.version && window.start === base.sim_date ? {} :
      { settlement_date: window.end, ...(window.start !== base.sim_date && { economy_start_date: window.start }) };
    const notices = this.pendingCases(details.branch, seatId, base.node_hash);
    const local = regionalNotice(this.deps.store.currentRegion(details.branch,base.node_hash),seatId);
    const support = supportBriefing(base.snapshot, packet.views, window.months);
    if (!local.length && !support && !political && !freight && !transportMap && !("settlement_date" in settlement) && !notices.pending_cases) return packet;
    const organization = details.round_id && political && organizationalBriefing(base, political);
    const data = { ...packet, ...settlement, ...notices, ...(organization && { organization }), ...(local.length && { regional_tasks: local }), ...(support && { support }), ...(political ? { government: this.governmentDisclosure(base, political),
      political_identity: this.politicalIdentity(political) } : {}) };
    return { ...data, briefing_id: digest(data) };
  }

  politicalIdentity(political: PoliticalSeat): PoliticalIdentity {
    return { office: political.office, appointment: political.appointment, person: political.person };
  }

  governmentDisclosure(node: TimelineNode, political: PoliticalSeat): GovernmentDisclosure {
    const government = node.snapshot.government!.countries[political.country]!;
    const rep = political.representation;
    return { country: political.country, date: node.sim_date, node_hash: node.node_hash,
      ...(rep ? { representation: { kind: rep.kind, subject: rep.subject, from: rep.from, source: rep.source,
        ...(rep.until && { until: rep.until }) } } : {}),
      government: governmentProjection(government, political.visible_nodes) };
  }
}
