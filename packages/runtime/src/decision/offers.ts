import { requireId } from "../input-validation.js";
import { TradeWorkspace } from "../trade-workspace.js";
import { canonicalizeJson, type Id, type TradeAgreementTerms } from "@worldsim/core";
import type { FormalOffer, ScenarioEvent } from "../contracts.js";
import { RuntimeError } from "../visibility.js";
import { CampaignStore, digest } from "../store.js";
import { Communications, audience as bindingAudience } from "../communications.js";
import type { IdentityAccess } from "../identity/access.js";
import type { QueryEconomy } from "../query/economy.js";
import type { BriefingMessages } from "../briefing/messages.js";
import type { SettlementSources } from "../settlement/sources.js";
import type { SettlementCalendar } from "../settlement/calendar.js";
import { formalOffer } from "../projection-helpers.js";

interface Dependencies {
  readonly trade: TradeWorkspace;
  readonly store: CampaignStore;
  readonly communication: Communications;
  readonly identityAccess: Pick<IdentityAccess, "withSeat" | "credentialRole" | "branchBinding" | "mustHead" | "host">;
  readonly queryEconomy: Pick<QueryEconomy, "ledgerContext">;
  readonly briefingMessages: Pick<BriefingMessages, "publishedNode" | "notice">;
  readonly settlementSources: Pick<SettlementSources, "receiving" | "round">;
  readonly settlementCalendar: Pick<SettlementCalendar, "economicWindow">;
}

export class DecisionOffers {
  constructor(private readonly deps: Dependencies) {}

  proposeTradeAgreement(token: string, requestId: Id, recipient: Id, terms: TradeAgreementTerms) {
    return this.deps.identityAccess.withSeat(token, binding => {
      requireId(requestId);
      return this.deps.trade.propose(binding, requestId, recipient, terms);
    });
  }

  tradeAgreements(token: string, branch: Id, hash?: string) {
    return this.deps.store.transaction(() => {
      const role = this.deps.identityAccess.credentialRole(token);
      const audience = role === "seat" ? bindingAudience(this.deps.identityAccess.branchBinding(token, branch)) : undefined;
      const head = this.deps.identityAccess.mustHead(branch);
      const node = hash ? this.deps.queryEconomy.ledgerContext(token,branch,hash).node : audience ? this.deps.briefingMessages.publishedNode(audience) : head;
      return this.deps.trade.list(role, audience, head, node, branch);
    });
  }

  signTradeAgreement(token: string, id: Id) {
    return this.deps.identityAccess.withSeat(token, binding => this.deps.trade.sign(binding, id));
  }

  approveTradeAgreement(host: string, id: Id) {
    return this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      return this.deps.trade.approve(id);
    });
  }

  offer(token: string, requestId: Id, recipient: Id, proposal: string): FormalOffer {
    return this.deps.identityAccess.withSeat(token, binding => {
      requireId(requestId);
      const sender = String(binding.seat);
      const roundId = String(this.deps.settlementSources.receiving(String(binding.branch)).round_id);
      if (!this.deps.briefingMessages.notice(binding, roundId)) throw new RuntimeError("ERR_SCOPE");
      const offerId = digest([roundId, sender, requestId]);
      const other = this.deps.communication.binding(String(binding.branch), recipient);
      if (sender === recipient || !other || !this.deps.briefingMessages.notice(other, roundId)) {
        throw new RuntimeError("ERR_SCOPE");
      }
      if (typeof proposal !== "string" || !proposal.trim() || proposal.length > 8000) throw new RuntimeError("ERR_INVALID_INPUT");
      const prior = this.deps.store.row("SELECT * FROM formal_responses WHERE round_id=? AND offer_id=?", roundId, offerId);
      if (prior) {
        if (prior.sender !== sender || prior.recipient !== recipient || prior.proposal !== proposal) throw new RuntimeError("ERR_SCOPE");
        return formalOffer(prior);
      }
      this.deps.store.run("INSERT INTO formal_responses VALUES(?, ?, ?, ?, ?, NULL)", roundId, offerId, sender, recipient, proposal);
      return { offer_id: offerId, sender, recipient, proposal, response: null };
    });
  }

  respond(token: string, offerId: Id, response: "accepted" | "rejected"): FormalOffer {
    return this.deps.identityAccess.withSeat(token, binding => {
      if (response !== "accepted" && response !== "rejected") throw new RuntimeError("ERR_INVALID_INPUT");
      const roundId = String(this.deps.settlementSources.receiving(String(binding.branch)).round_id);
      if (!this.deps.briefingMessages.notice(binding, roundId)) throw new RuntimeError("ERR_SCOPE");
      const offer = this.deps.store.row("SELECT * FROM formal_responses WHERE round_id=? AND offer_id=? AND recipient=?",
        roundId, offerId, String(binding.seat));
      if (!offer) throw new RuntimeError("ERR_SCOPE");
      if (offer.response !== null && offer.response !== response) throw new RuntimeError("ERR_WORKFLOW");
      if (offer.response === null) this.deps.store.run("UPDATE formal_responses SET response=? WHERE round_id=? AND offer_id=?",
        response, roundId, offerId);
      return formalOffer({ ...offer, response });
    });
  }

  getOffers(token: string): readonly FormalOffer[] {
    return this.deps.identityAccess.withSeat(token, binding => {
      const roundId = String(this.deps.settlementSources.round(String(binding.branch)).round_id);
      if (!this.deps.briefingMessages.notice(binding, roundId)) throw new RuntimeError("ERR_SCOPE");
      return this.deps.store.rows(
        "SELECT * FROM formal_responses WHERE round_id=? AND (sender=? OR recipient=?) ORDER BY offer_id",
        roundId, String(binding.seat), String(binding.seat)).map(formalOffer);
    });
  }

  registerScenarioEvent(host: string, branch: Id, eventId: Id, event: ScenarioEvent): void {
    this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      requireId(eventId);
      const round = this.deps.settlementSources.receiving(branch);
      const roundId = String(round.round_id);
      if (!event || event.effective_tick !== round.turn) throw new RuntimeError("ERR_INVALID_INPUT");
      const window = this.deps.settlementCalendar.economicWindow(this.deps.identityAccess.mustHead(branch));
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
      const prior = this.deps.store.row("SELECT event_json FROM scenario_events WHERE round_id=? AND event_id=?", roundId, eventId);
      if (prior) {
        if (prior.event_json !== canonical) throw new RuntimeError("ERR_WORKFLOW");
        return;
      }
      this.deps.store.run("INSERT INTO scenario_events VALUES(?, ?, ?)", roundId, eventId, canonical);
    });
  }
}
