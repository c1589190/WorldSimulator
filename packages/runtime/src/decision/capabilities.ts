import { type Id } from "@worldsim/core";
import type { SeatCapabilities } from "../contracts.js";
import { transportNetwork } from "../transport-network.js";
import { RuntimeError } from "../visibility.js";
import { CampaignStore } from "../store.js";
import { Communications, audience as bindingAudience } from "../communications.js";
import { economyAccess } from "../economy-projection.js";
import { ActivityWorkspace } from "../activity-workspace.js";
import { json } from "../runtime-json.js";
import type { IdentityAccess } from "../identity/access.js";
import type { BriefingMessages } from "../briefing/messages.js";
import type { BriefingAccess } from "../briefing/access.js";
import type { CommunicationWindows } from "../communication/windows.js";
import type { QueryTransport } from "../query/transport.js";
import type { CommunicationChannels } from "../communication/channels.js";

interface Dependencies {
  readonly store: CampaignStore;
  readonly activity: ActivityWorkspace;
  readonly communication: Communications;
  readonly seatActivityStatus: ActivityWorkspace["seatActivityStatus"];
  readonly identityAccess: Pick<IdentityAccess, "withSeat">;
  readonly briefingMessages: Pick<BriefingMessages, "effectivePayloads" | "publishedNode" | "notice">;
  readonly briefingAccess: Pick<BriefingAccess, "briefingAccess">;
  readonly communicationWindows: Pick<CommunicationWindows, "letterStatus">;
  readonly queryTransport: Pick<QueryTransport, "transportSeatContext">;
  readonly communicationChannels: Pick<CommunicationChannels, "budgetProposer">;
}

export class DecisionCapabilities {
  constructor(private readonly deps: Dependencies) {}

  seatCapabilities(token: string): SeatCapabilities {
    return this.deps.identityAccess.withSeat(token, binding => {
      const target = bindingAudience(binding);
      const messages = this.deps.briefingMessages.effectivePayloads(target);
      const packets = this.deps.briefingAccess.briefingAccess(binding);
      const latest = packets[0];
      const viewNames = latest?.scope.allowed_query_views.filter(view => view === "capacity" ||
        (view === "map" ? Boolean(latest.packet.map) : view === "intel" || Object.hasOwn(latest.packet.views, view))) ?? [];
      const economy = viewNames.some(view => ["accounts", "sna", "map", "capacity"].includes(view));
      const view = latest && economy ? economyAccess(latest.node.snapshot, "seat", latest.scope, latest.packet) : undefined;
      const availableMarkets = view && latest ? Object.values(latest.node.snapshot.market_zones).filter(m => view.market(m.id)) : [];
      const countries = new Set([...availableMarkets.map(m => m.country_id), ...view?.actors.map(actor => actor.country_id) ?? []]);
      const { window, recipients } = this.deps.communicationWindows.letterStatus(target);
      const published = window ? this.deps.briefingMessages.publishedNode(target) : undefined;
      const round = this.deps.store.currentRound(target.branch);
      const notice = round && this.deps.briefingMessages.notice(binding, String(round.round_id));
      const accepts = Boolean(notice && window?.phase === "decision" && window.id === notice.round_id);
      let transport = false;
      let transportNetwork = false;
      try {
        const data = this.deps.queryTransport.transportSeatContext(token, target.branch);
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
        activity: Boolean(this.deps.activity.activityStatus(binding, target.branch).briefing),
        budget_proposal: Boolean(published && this.deps.communicationChannels.budgetProposer(published, target.seat)),
        trade_agreements: Boolean(this.deps.store.rows("SELECT parties FROM trade_agreements WHERE branch=?", target.branch).some(row =>
          json<{ seat: Id; participant: Id }[]>(row, "parties").some(p => p.seat === target.seat && p.participant === target.participant)) ||
          latest?.packet.views.mandates?.some(
          ({ value }) => (value as { action?: Id }).action === "ratify_trade_agreement")),
        node_hash: latest?.packet.base_node_hash ?? null, known_nodes: [...new Set(packets.map(p => p.packet.base_node_hash))],
        receipt_nodes: [...new Set(messages.flatMap(m => m.payload.receipt ? [m.payload.receipt.node_hash] : []))],
        contacts: window ? recipients : [],
        formal_contacts: accepts ? recipients.filter(id => {
          const other = this.deps.communication.binding(target.branch, id);
          return Boolean(other && this.deps.briefingMessages.notice(other, window!.id));
        }) : [],
      };
    });
  }

  seatPublicActivity(token: string, branch: Id, market?: Id, marketOnly = false) {
    const { round, briefing } = this.deps.seatActivityStatus(token, branch);
    if (!round || !briefing) throw new RuntimeError("ERR_SCOPE");
    const { markets, ...overview } = briefing.public_overview;
    const selected = market === undefined ? markets : markets.filter(item => item.id === market);
    if (!selected.length && market !== undefined) throw new RuntimeError("ERR_SCOPE");
    return { base_node_hash: briefing.base_node_hash, sim_date: briefing.sim_date, deadline: round.deadline,
      ...(market !== undefined && marketOnly ? {} : overview), markets: selected };
  }
}
