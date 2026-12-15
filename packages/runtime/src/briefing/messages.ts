import type { SeatMessage } from "../contracts.js";
import { CampaignStore, type Row } from "../store.js";
import { Communications, audience as bindingAudience, type Audience } from "../communications.js";

interface Dependencies {
  readonly communication: Communications;
  readonly store: CampaignStore;
}

export class BriefingMessages {
  constructor(private readonly deps: Dependencies) {}

  currentMessages(target: Audience) {
    const received = this.deps.communication.inbox(target);
    const corrected = new Set(received.map(item => item.payload.correction_of));
    return received.filter(item => !corrected.has(item.message_id));
  }

  effectivePayloads(target: Audience) {
    const received = this.deps.communication.inbox(target);
    const corrected = new Set(received.map(message => message.payload.correction_of));
    return received.filter(message => !corrected.has(message.message_id)).reverse().flatMap(message =>
      [{ message_id: message.message_id, payload: message.payload }, ...(message.payload.inherited ?? [])]
        .filter(entry => !corrected.has(entry.message_id))
        .map(entry => ({ ...entry, delivery_message_id: message.message_id })));
  }

  publishedNode(target: Audience) {
    for (const { payload } of this.effectivePayloads(target)) {
      const hash = payload.packet?.base_node_hash ?? payload.activity?.base_node_hash ??
        payload.receipt?.node_hash ?? payload.government?.node_hash;
      if (hash) return this.deps.store.lookupNode(hash);
    }
  }

  notice(binding: Row, roundId: string): SeatMessage | undefined {
    const target = bindingAudience(binding);
    const scope = this.deps.communication.scope(target.seat, target.branch);
    const matches = this.deps.communication.known(target);
    const corrected = new Set(matches.map(({ message }) => message.payload.correction_of));
    const requiresInvitation = this.deps.store.row(`SELECT 1 AS present FROM delivery_drafts
      WHERE branch=? AND seat=? AND participant=? AND kind IN ('invitation','handover')`, target.branch, target.seat, target.participant);
    if (requiresInvitation && !matches.some(item => item.scope === scope &&
      (item.message.kind === "invitation" || item.message.kind === "handover"))) return undefined;
    const delivered = matches.find(item => item.scope === scope && item.message.kind === "briefing" && !corrected.has(item.message.message_id) &&
      item.message.round_id === roundId)?.message;
    if (!delivered) return undefined;
    const version = this.deps.store.row("SELECT binding_epoch FROM delivery_drafts WHERE draft_id=? AND version=?",
      delivered.draft_id, delivered.version);
    return version?.binding_epoch === binding.session_epoch ? delivered : undefined;
  }
}
