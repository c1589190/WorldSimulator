import { requireId, uniqueIds } from "../input-validation.js";
import { canonicalizeJson, type Id } from "@worldsim/core";
import type { DecisionSubmission, OperatorType, QueryView, SeatOperatorBinding, TimelineNode, SeatMessage, VisibilityScope } from "../contracts.js";
import { regionalIds } from "../regions.js";
import { RuntimeError } from "../visibility.js";
import { CampaignStore, digest, newToken, tokenHash } from "../store.js";
import { Communications, audience as bindingAudience, participantFor } from "../communications.js";
import { actorFromSeat, politicalSeats, type PoliticalSeat } from "../government-seats.js";
import { json } from "../runtime-json.js";
import type { IdentityAccess } from "./access.js";
import type { BriefingBuilder } from "../briefing/builder.js";
import type { SettlementSources } from "../settlement/sources.js";
import type { DecisionPreparation } from "../decision/preparation.js";


// The recipient's own delivery authorizes task notices. An inherited packet cannot transfer that task.
function inheritedMaterial({ message }: { message: SeatMessage }) {
  const { payload, message_id } = message;
  if (!payload.packet?.pending_cases && !payload.packet?.organization) return { message_id, payload };
  const { pending_cases: _cases, organization: _organization, ...packet } = payload.packet;
  return { message_id, payload: { ...payload, packet } };
}
interface Dependencies {
  readonly mutate: <T>(run: () => T) => T;
  readonly store: CampaignStore;
  readonly communication: Communications;
  readonly now: () => string;
  readonly identityAccess: Pick<IdentityAccess, "host" | "mustHead">;
  readonly briefingBuilder: Pick<BriefingBuilder, "governmentDisclosure">;
  readonly settlementSources: Pick<SettlementSources, "plan" | "decodePreparation">;
  readonly decisionPreparation: Pick<DecisionPreparation, "createRoundDrafts">;
}

export class IdentityAssignments {
  constructor(private readonly deps: Dependencies) {}

  bindSeat(
    host: string, branch: Id, seat: Id, operator: Id, operatorType: OperatorType,
  ): SeatOperatorBinding {
    requireId(operator);
    if (!["human", "ai_agent", "caretaker"].includes(operatorType)) throw new RuntimeError("ERR_INVALID_INPUT");
    return this.deps.mutate(() => {
      this.deps.identityAccess.host(host);
      const base = this.deps.identityAccess.mustHead(branch);
      const settings = this.deps.store.settings(branch);
      if (!regionalIds(settings).has(seat) && !settings.seats.some(config => config.seat_id === seat && config.tier === 2)) {
        throw new RuntimeError("ERR_SCOPE");
      }
      const strict = settings.identity_policy === "person";
      const political = politicalSeats(base, strict).find(item => item.seat.seat_id === seat);
      const actor = actorFromSeat(base, seat);
      if (strict ? !political : (political && political.mode !== operatorType) || (actor && actor.mode !== operatorType)) {
        throw new RuntimeError("ERR_SCOPE");
      }
      const old = this.deps.communication.binding(branch, seat);
      const result = this.rotateSeat(branch, seat, operator, operatorType, this.deps.now(), political);
      const target = bindingAudience(this.deps.communication.binding(branch, seat)!);
      const same = old && bindingAudience(old).participant === target.participant;
      const prior = same && this.deps.store.row(`SELECT kind FROM delivery_drafts WHERE branch=? AND seat=? AND participant=?
        AND kind IN ('invitation','handover') ORDER BY rowid DESC LIMIT 1`, branch, seat, target.participant);
      const renew = prior && !this.deps.communication.known(target).some(({ message, scope }) =>
        (message.kind === "invitation" || message.kind === "handover") && scope === this.deps.communication.scope(seat, branch));
      this.deps.communication.invalidate("branch=? AND seat=? AND kind!='correction'", branch, seat);
      if (renew) {
        this.deps.communication.add({ ...target, kind: prior.kind === "handover" ? "handover" : "invitation", base: base.node_hash,
          payload: political ? { government: this.deps.briefingBuilder.governmentDisclosure(base, political) } : {} });
      } else if ((!old && (branch !== "main" || political || actor)) || (old && !same)) {
        const kind = old ? "handover" : "invitation";
        const transportInherited = old ? this.deps.communication.transportPublications(bindingAudience(old)).map(item => item.message) : [];
        const inherited = old ? this.deps.communication.known(bindingAudience(old)).filter(({ message, scope }) =>
          scope === this.deps.communication.scope(seat, branch) && (message.kind === "briefing" || message.kind === "receipt") &&
          this.deps.store.hasAncestor(base.node_hash, message.base_node_hash) &&
          !this.deps.store.row("SELECT 1 AS present FROM withdrawals WHERE branch=? AND node_hash=?", branch, message.base_node_hash))
          .map(inheritedMaterial) :
          this.invitationHistory(branch, seat, operator, operatorType, base);
        const previous = old ? this.deps.store.rows(`SELECT s.decision_json FROM submissions s
          JOIN submission_participants p ON p.round_id=s.round_id AND p.seat=s.seat
          JOIN rounds r ON r.round_id=s.round_id
          WHERE r.branch=? AND p.participant=? AND r.base_hash=? ORDER BY r.turn DESC LIMIT 1`,
        branch, bindingAudience(old).participant, base.node_hash).map(item => json<DecisionSubmission>(item, "decision_json")) : [];
        this.deps.communication.add({ ...target, kind, base: base.node_hash,
          payload: { ...(political ? { government: this.deps.briefingBuilder.governmentDisclosure(base, political) } : {}),
            ...(inherited.length ? { inherited } : {}), ...(previous.length ? { previous_decisions: previous } : {}),
            ...(transportInherited.length ? { transport_inherited: transportInherited.map(message => message.message_id) } : {}) } });
        for (const message of transportInherited) if (this.deps.store.row("SELECT 1 AS present FROM withdrawals WHERE branch=? AND node_hash=?",
          branch, message.base_node_hash)) this.deps.communication.correct(message, target);
      }
      const plan = this.deps.settlementSources.plan(branch);
      if (plan?.state === "preparing" || plan?.state === "locked") this.deps.decisionPreparation.createRoundDrafts(this.deps.settlementSources.decodePreparation(plan));
      return result;
    });
  }

  invitationHistory(branch: Id, seat: Id, operator: Id, type: OperatorType, base: TimelineNode) {
    const sourceBranches = this.deps.store.rows("SELECT DISTINCT branch FROM delivery_drafts WHERE seat=? AND branch!=?", seat, branch);
    return sourceBranches.flatMap(({ branch: source }) => {
      const from = String(source);
      const participant = digest([from, seat, type, operator]);
      const known = this.deps.communication.known({ branch: from, seat, participant });
      const invalid = new Set(known.map(item => item.message.payload.correction_of));
      return known.filter(({ message, scope }) => scope === this.deps.communication.scope(seat, branch) &&
        (message.kind === "briefing" || message.kind === "receipt") && message.payload.packet!.turn <= base.snapshot.tick &&
        !invalid.has(message.message_id) && this.deps.store.hasAncestor(base.node_hash, message.base_node_hash) &&
        !this.deps.store.row("SELECT 1 AS present FROM withdrawals WHERE branch=? AND node_hash=?", from, message.base_node_hash))
        .map(inheritedMaterial);
    });
  }

  rotateSeat(branch: Id, seat: Id, operator: Id, operatorType: OperatorType, when: string, political?: PoliticalSeat): SeatOperatorBinding {
    const token = newToken();
    const previous = this.deps.store.row("SELECT MAX(session_epoch) AS epoch FROM seat_operator_bindings WHERE seat=?", seat);
    const epoch = Number(previous?.epoch ?? 0) + 1;
    this.deps.store.run(`INSERT INTO seat_operator_bindings VALUES(?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(branch,seat) DO UPDATE SET operator_type=excluded.operator_type, operator_id=excluded.operator_id,
      token_hash=excluded.token_hash, session_epoch=excluded.session_epoch, bound_at=excluded.bound_at`,
      branch, seat, operatorType, operator, tokenHash(token), epoch, when);
    const inboxToken = newToken();
    if (political) {
      const participant = participantFor(branch, seat, political, operatorType, operator);
      this.deps.store.run("INSERT INTO government_binding_subjects VALUES(?,?,?,?,?)", tokenHash(token),
        political.person, political.appointment, political.office, participant);
      this.deps.store.run("INSERT INTO participant_inbox_credentials VALUES(?,?,?,?)", tokenHash(token), branch, seat, participant);
    }
    const participant = bindingAudience(this.deps.communication.binding(branch, seat)!).participant;
    this.deps.store.run("INSERT INTO participant_inbox_credentials VALUES(?,?,?,?)", tokenHash(inboxToken), branch, seat, participant);
    return {
      branch, seat_id: seat, inbox_token: inboxToken, participant_id: participant, operator_type: operatorType, operator_id: operator,
      active_session_token: token, session_epoch: epoch, bound_at: when,
    };
  }

  restrictSeatViews(host: string, seat: Id, allowed: readonly QueryView[]): void {
    this.deps.mutate(() => {
      this.deps.identityAccess.host(host);
      uniqueIds(allowed);
      const settings = this.deps.store.settings();
      const old = settings.scopes.find(scope => scope.seat_id === seat);
      if (!old || !allowed.every(view => old.allowed_query_views.includes(view))) throw new RuntimeError("ERR_SCOPE");
      const scopes = settings.scopes.map(scope => scope.seat_id === seat ? { ...scope, allowed_query_views: allowed } : scope);
      this.deps.store.run("UPDATE campaign SET config_json=? WHERE singleton=1", canonicalizeJson({ ...settings, scopes }));
      this.deps.communication.invalidate("seat=? AND kind!='correction'", seat);
    });
  }

  setTransportRead(host: string, branch: Id, seat: Id, access: { owned_actor_ids: readonly Id[];
    transport_dispatch: NonNullable<VisibilityScope["transport_dispatch"]> }): void {
    this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      const head = this.deps.identityAccess.mustHead(branch);
      if (!this.deps.store.settings(branch).scopes.some(row => row.seat_id === seat)) throw new RuntimeError("ERR_SCOPE");
      uniqueIds(access.owned_actor_ids);
      if (access.owned_actor_ids.some(id => !Object.hasOwn(head.snapshot.actors, id)) ||
        access.transport_dispatch.some(row => row.through_month < row.from_month ||
          !(row.resource === "corridor" ? Object.hasOwn(head.snapshot.transport_links, row.resource_id)
            : row.resource === "voyage" ? Object.hasOwn(head.snapshot.waterborne?.voyages ?? {}, row.resource_id)
              : row.resource === "berth" ? Object.hasOwn(head.snapshot.waterborne?.berths ?? {}, row.resource_id)
                : Object.hasOwn(head.snapshot.overlay?.infrastructure?.facilities ?? {}, row.resource_id)))) {
        throw new RuntimeError("ERR_INVALID_INPUT");
      }
      this.deps.store.run(`INSERT INTO transport_read_overrides VALUES(?,?,?)
        ON CONFLICT(branch,seat) DO UPDATE SET scope_json=excluded.scope_json`, branch, seat,
      canonicalizeJson({ owned_actor_ids: access.owned_actor_ids, transport_dispatch: access.transport_dispatch }));
      this.deps.communication.invalidate("branch=? AND seat=? AND kind!='correction'", branch, seat);
    });
  }
}
