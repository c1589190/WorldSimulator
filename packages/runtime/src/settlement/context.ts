import { matterRecipients } from '../adjudication.js';
import { loadTrial } from "../node-archive.js";
import { CommandGate, copyWorld, type CommandContext, type Id, type TurnPreview, type WorldCommand } from "@worldsim/core";
import type { AdjudicationInput, BriefingPacket, DecisionSubmission, FrozenSubmission, FormalOffer, ScenarioEvent, TimelineNode, TurnBundle } from "../contracts.js";
import { priorAllocations, settlementBase } from "../allocation-history.js";
import { directiveRound } from "../directive-round.js";
import { RuntimeError } from "../visibility.js";
import { CampaignStore, digest, type Row } from "../store.js";
import { Communications } from "../communications.js";
import { json } from "../runtime-json.js";
import type { IdentityAccess } from "../identity/access.js";
import type { SettlementSources } from "./sources.js";
import type { SettlementCalendar } from "./calendar.js";
import { formalOffer, anchor } from "../projection-helpers.js";

interface Dependencies {
  readonly store: CampaignStore;
  readonly communication: Communications;
  readonly identityAccess: Pick<IdentityAccess, "liveBinding" | "mustHead" | "host">;
  readonly settlementSources: Pick<SettlementSources, "effectiveTradeAgreements" | "round">;
  readonly settlementCalendar: Pick<SettlementCalendar, "economicWindow" | "checkCommandTime">;
}

export class SettlementContext {
  constructor(private readonly deps: Dependencies) {}

  frozen(round: Row): FrozenSubmission[] {
    if (round.frozen_at === null) throw new RuntimeError("ERR_WORKFLOW");
    const config = this.deps.store.settings(String(round.branch));
    return this.deps.store.rows(`SELECT s.*,m.sources_json FROM submissions s LEFT JOIN submission_matter_sources m
      ON s.content_hash=m.content_hash WHERE s.round_id=? ORDER BY s.seat`, String(round.round_id)).map(row => {
      const decision = json<DecisionSubmission>(row, "decision_json");
      const behavior = decision.submission_status === "offline_default"
        ? config.seats.find(seat => seat.seat_id === decision.seat_id)?.offline_behavior ?? "hold" : undefined;
      return { decision, content_hash: String(row.content_hash), frozen_at: String(row.frozen_at),
        ...(row.sources_json && typeof row.sources_json==='string' ? {prior_matters:json<NonNullable<FrozenSubmission['prior_matters']>>(row,'sources_json')} : {}),
        ...(behavior === undefined ? {} : { offline_behavior: behavior }) };
    });
  }

  directiveRound(head: TimelineNode, bundle: TurnBundle, frozen: readonly FrozenSubmission[], packets: BriefingPacket[]) {
    // 受理时已封存实发件。同一任职换操作者会使旧试算失效，重新审签仍依据这份原单。
    return directiveRound(head, packets, frozen, bundle, seat => {
      const binding = this.deps.communication.binding(bundle.branch, seat);
      return !!binding && this.deps.identityAccess.liveBinding(binding, head);
    });
  }

  commandContext(branch: Id, roundId: string): CommandContext {
    const head = this.deps.identityAccess.mustHead(branch);
    const settings = this.deps.store.settings({ ...head, branch });
    const seats = Object.fromEntries(settings.seats.flatMap(config => {
      const row = this.deps.communication.binding(branch, config.seat_id);
      if (!row || !this.deps.identityAccess.liveBinding(row, head, settings)) return [];
      return [[config.seat_id, { operator_id: String(row.operator_id), actor_ids: config.actor_ids, mandate_ids: config.mandate_ids }]];
    }));
    const scenarioEvents = this.deps.store.rows("SELECT * FROM scenario_events WHERE round_id=?", roundId);
    return { seats, host_operator_ids: ["host"],
      scenario_events: Object.fromEntries(scenarioEvents.map(row => [String(row.event_id), json<ScenarioEvent>(row, "event_json")])) };
  }

  contextHash(branch: Id, context: CommandContext): string {
    const epochs = this.deps.store.rows("SELECT seat,session_epoch FROM seat_operator_bindings WHERE branch=? ORDER BY seat", branch);
    return digest([context, epochs, this.deps.settlementSources.effectiveTradeAgreements(this.deps.identityAccess.mustHead(branch), branch)]);
  }

  briefings(roundId: string): BriefingPacket[] {
    return this.deps.store.rows("SELECT packet_json FROM briefings WHERE round_id=? ORDER BY seat", roundId)
      .map(row => json(row, "packet_json"));
  }

  offers(roundId: string): FormalOffer[] {
    return this.deps.store.rows("SELECT * FROM formal_responses WHERE round_id=? ORDER BY offer_id", roundId).map(formalOffer);
  }

  adjudicationInput(host: string, branch: Id): AdjudicationInput {
    return this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      const round = this.deps.settlementSources.round(branch);
      const roundId = String(round.round_id);
      const window = this.deps.settlementCalendar.economicWindow(this.deps.identityAccess.mustHead(branch));
      const context=this.commandContext(branch,roundId);
      return {
        matter_recipients:matterRecipients(context),
        anchor: anchor(round), submissions: this.frozen(round), briefings: this.briefings(roundId),
        ...(window.version && { economy_rules_version: window.version }),
        economy_start_date: window.start, settlement_date: window.end,
        offers: this.offers(roundId), scenario_events: context.scenario_events ?? {},
      };
    });
  }

  validateRulingCommand(host: string, branch: Id, command: WorldCommand): void {
    this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      const round = this.deps.store.currentRound(branch);
      if (!round || round.frozen_at === null) throw new RuntimeError("ERR_WORKFLOW");
      const base = this.deps.identityAccess.mustHead(branch);
      const window = this.deps.settlementCalendar.economicWindow(base);
      this.deps.settlementCalendar.checkCommandTime(command, window, window.version === undefined || window.version === "dynamic-market-v2");
      const world = copyWorld(settlementBase(base.snapshot, { prior_allocations: priorAllocations(this.deps.store, base) }));
      world.tick = Number(round.turn);
      CommandGate.validate(world, command, this.commandContext(branch, String(round.round_id)));
    });
  }

  pendingReview(host: string, branch: Id) {
    return this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      const round = this.deps.settlementSources.round(branch);
      const id = String(round.round_id);
      const gate = this.deps.store.row('SELECT current_digest FROM intake_reviews WHERE round_id=?',id);
      if (!gate?.current_digest || !round.frozen_at) return null;
      const bundle_digest = String(gate.current_digest);
      const ticket = loadTrial(this.deps.store,bundle_digest,id);
      if (!ticket || ticket.context_hash!==this.contextHash(branch,this.commandContext(branch,id))) {
        throw new RuntimeError('ERR_STALE_DRAFT');
      }
      const {receipts} = json<TurnPreview>(ticket,'preview_json');
      return {bundle_digest,bundle:json<TurnBundle>(ticket,'bundle_json'),preview:{receipts}};
    });
  }

  trialLedger(host:string, query:{branch:string;bundle_digest:string; payer?:string|undefined; payee?:string|undefined;
    reference_prefix?:string|undefined;offset:number;limit:number}) {
    return this.deps.store.transaction(()=>{
      this.deps.identityAccess.host(host);
      const round=this.deps.settlementSources.round(query.branch);
      const id=String(round.round_id);
      const ticket=loadTrial(this.deps.store,query.bundle_digest,id);
      if(!ticket || round.frozen_at===null || ticket.context_hash!==this.contextHash(query.branch,this.commandContext(query.branch,id)))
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
}
