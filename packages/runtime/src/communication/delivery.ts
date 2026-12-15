import { uniqueIds } from "../input-validation.js";
import { type Id } from "@worldsim/core";
import type { DeliveryDraft, SeatMessage } from "../contracts.js";
import { RuntimeError } from "../visibility.js";
import { CampaignStore, digest, tokenHash } from "../store.js";
import { Communications, audience as bindingAudience, type Audience, type DraftVersion } from "../communications.js";
import { actorFromSeat, politicalSeats } from "../government-seats.js";
import type { IdentityAccess } from "../identity/access.js";
import type { SettlementSources } from "../settlement/sources.js";
import type { DecisionPreparation } from "../decision/preparation.js";
import type { BriefingBuilder } from "../briefing/builder.js";

interface Dependencies {
  readonly communication: Communications;
  readonly store: CampaignStore;
  readonly mutate: <T>(run: () => T) => T;
  readonly identityAccess: Pick<IdentityAccess, "host" | "binding" | "withSeat">;
  readonly settlementSources: Pick<SettlementSources, "decodePreparation">;
  readonly decisionPreparation: Pick<DecisionPreparation, "createRoundDrafts">;
  readonly briefingBuilder: Pick<BriefingBuilder, "politicalIdentity">;
}

export class CommunicationDelivery {
  constructor(private readonly deps: Dependencies) {}

  deliveryDrafts(host: string, branch: Id): DeliveryDraft[] {
    this.deps.identityAccess.host(host);
    return this.deps.communication.list(branch);
  }

  deliveries(host: string, branch: Id): SeatMessage[] {
    this.deps.identityAccess.host(host);
    return this.deps.communication.messages(branch);
  }

  regenerateRoundDrafts(host: string, roundId: Id): DeliveryDraft[] {
    return this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      const row = this.deps.store.row("SELECT * FROM round_preparations WHERE round_id=?", roundId);
      if (!row || (row.state !== "preparing" && row.state !== "locked")) throw new RuntimeError("ERR_STALE_ROUND");
      this.deps.communication.invalidate("round_id=? AND kind='briefing'", roundId);
      const plan = this.deps.settlementSources.decodePreparation(row);
      this.deps.decisionPreparation.createRoundDrafts(plan);
      return this.deps.communication.list(plan.branch).filter(draft => draft.round_id === roundId);
    });
  }

  reviseDelivery(host: string, version: DraftVersion, note: string): DeliveryDraft {
    return this.deps.mutate(() => { this.deps.identityAccess.host(host); return this.deps.communication.revise(version, note); });
  }

  cancelDelivery(host: string, version: DraftVersion): DeliveryDraft {
    return this.deps.mutate(() => { this.deps.identityAccess.host(host); return this.deps.communication.cancel(version); });
  }

  approveDeliveries(host: string, versions: readonly DraftVersion[]): DeliveryDraft[] {
    return this.deps.mutate(() => { this.deps.identityAccess.host(host); return versions.map(ref => this.deps.communication.approve(ref)); });
  }

  /** 收件人、任期、可见范围及正文已包含在版本摘要里。逐件隔离失效项。 */
  publishDeliveries(host: string, branch: Id, versions: readonly DraftVersion[]) {
    return this.deps.mutate(() => {
      this.deps.identityAccess.host(host);
      uniqueIds(versions.map(v => v.draft_id));
      const delivered: Id[] = [], stale: Id[] = [];
      for (const ref of versions) {
        const row = this.deps.store.row("SELECT branch,kind,state FROM delivery_drafts WHERE draft_id=? AND version=? AND digest=?",
          ref.draft_id, ref.version, ref.digest);
        if (!row || branch !== row.branch || !["invitation", "briefing", "activity", "receipt"].includes(String(row.kind))) {
          stale.push(ref.draft_id);
          continue;
        }
        this.deps.store.run("SAVEPOINT one_delivery");
        try {
          if (row.state !== "delivered") this.deps.communication.approve(ref);
          const entry = this.deps.communication.deliver(ref);
          delivered.push(entry.message_id);
        } catch (error) {
          this.deps.store.run("ROLLBACK TO one_delivery");
          if (!(error instanceof RuntimeError && error.code === "ERR_STALE_DRAFT")) throw error;
          stale.push(ref.draft_id);
        } finally { this.deps.store.run("RELEASE one_delivery"); }
      }
      return { delivered, stale };
    });
  }

  deliver(host: string, versions: readonly DraftVersion[]): SeatMessage[] {
    return this.deps.mutate(() => { this.deps.identityAccess.host(host); return versions.map(ref => this.deps.communication.deliver(ref)); });
  }

  inboxAudience(token: string): Audience {
    const archived = this.deps.store.row("SELECT * FROM participant_inbox_credentials WHERE token_hash=?", tokenHash(token));
    return bindingAudience(archived ?? this.deps.identityAccess.binding(token));
  }

  seatContext(token: string) {
    return this.deps.identityAccess.withSeat(token, binding => {
      const { branch, seat, participant } = bindingAudience(binding);
      const credential = this.deps.store.row("SELECT token_hash FROM credentials WHERE role='host' ORDER BY token_hash LIMIT 1");
      const head = this.deps.store.head(branch);
      const political = politicalSeats(head).find(item => item.seat.seat_id === seat);
      const government = political && head?.snapshot.government?.countries[political.country];
      return { branch, seat_id: seat, participant_id: participant, operator_type: binding.operator_type,
        ...(political && government && { current_person: { ...this.deps.briefingBuilder.politicalIdentity(political),
          name:government.people[political.person]?.name, title:government.nodes[political.office]?.name,
          ...(political.representation && { subject:political.representation.subject, represents:political.representation.kind }) } }),
        campaign_id: digest(["campaign", credential?.token_hash]),
        ...(actorFromSeat(head, seat) ? { political_actor_id: seat.slice(6) } : {}),
        ...(political ? { memory_owner_id: digest(["person", branch, political.country, political.person,
          binding.operator_type, binding.operator_id]) } : {}) };
    });
  }

  seatMessages(token: string, after = 0): SeatMessage[] {
    return this.deps.store.transaction(() => this.deps.communication.inbox(this.inboxAudience(token), after));
  }

  seatMessage(token: string, id: Id, read = false): SeatMessage {
    return this.deps.store.transaction(() => this.deps.communication.get(this.inboxAudience(token), id, read));
  }
}
