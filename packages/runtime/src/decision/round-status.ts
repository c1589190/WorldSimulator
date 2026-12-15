import { type Id } from "@worldsim/core";
import type { DecisionSubmission, RoundStatus } from "../contracts.js";
import { RuntimeError } from "../visibility.js";
import { CampaignStore } from "../store.js";
import { Communications, audience as bindingAudience } from "../communications.js";
import { json } from "../runtime-json.js";
import type { IdentityAccess } from "../identity/access.js";
import type { BriefingAccess } from "../briefing/access.js";
import type { QueryTransport } from "../query/transport.js";
import type { CommunicationWindows } from "../communication/windows.js";
import type { BriefingMessages } from "../briefing/messages.js";
import { anchor } from "../projection-helpers.js";

interface Dependencies {
  readonly store: CampaignStore;
  readonly communication: Communications;
  readonly identityAccess: Pick<IdentityAccess, "credentialRole" | "binding" | "mustHead">;
  readonly briefingAccess: Pick<BriefingAccess, "latestBriefing">;
  readonly queryTransport: Pick<QueryTransport, "transportStatus">;
  readonly communicationWindows: Pick<CommunicationWindows, "mailWindow">;
  readonly briefingMessages: Pick<BriefingMessages, "notice">;
}

export class DecisionRoundStatus {
  constructor(private readonly deps: Dependencies) {}

  roundStatus(token: string, branch: Id): RoundStatus {
    return this.deps.store.transaction(() => {
      const role = this.deps.identityAccess.credentialRole(token);
      const binding = role === "seat" ? this.deps.identityAccess.binding(token) : undefined;
      if (binding && binding.branch !== branch) throw new RuntimeError("ERR_SCOPE");
      const packet = binding ? this.deps.briefingAccess.latestBriefing(binding, branch) : undefined;
      const head = binding ? (packet ? this.deps.store.lookupNode(packet.base_node_hash) : undefined) : this.deps.identityAccess.mustHead(branch);
      const cursor = binding ? this.deps.communication.inbox(bindingAudience(binding)).at(-1)?.sequence ?? 0 : undefined;
      const audience = binding && bindingAudience(binding);
      const questions = role !== "spectator" ? this.deps.store.row(`SELECT COUNT(DISTINCT q.question_id) AS count, MAX(a.sequence) AS latest
        FROM gm_questions q LEFT JOIN gm_question_answers a ON a.question_id=q.question_id
        WHERE q.branch=? AND (?='host' OR (q.seat=? AND q.participant=?))`, branch, role, audience?.seat ?? "", audience?.participant ?? "") : undefined;
      let transport: ReturnType<QueryTransport["transportStatus"]> | undefined;
      if (binding) transport = this.deps.queryTransport.transportStatus(token, branch);
      const base = { branch, audience: role, node_hash: head?.node_hash ?? "", sim_date: head?.sim_date ?? "",
        ...(role !== "spectator" ? { communication_window: this.deps.communicationWindows.mailWindow(branch) ?? null } : {}),
        ...(questions ? { question_revision: String(questions.count) + "/" + String(questions.latest ?? 0) } : {}),
        tick: head?.snapshot.tick ?? 0, ...(cursor === undefined ? {} : {
          inbox_sequence: cursor, map_available: Boolean(packet?.map), freight_available: Boolean(packet?.freight && transport?.transport_available),
        }), ...transport };
      const round = binding ? (packet?.round_id ? this.deps.store.row("SELECT * FROM rounds WHERE round_id=?", packet.round_id) : undefined)
        : this.deps.store.currentRound(branch);
      if (!round || (binding && !this.deps.briefingMessages.notice(binding, String(round.round_id)))) return { ...base, round: null };
      const roundId = String(round.round_id);
      const sent = new Map(this.deps.store.rows("SELECT seat,decision_json FROM submissions WHERE round_id=?", roundId)
        .map(row => [String(row.seat), json<DecisionSubmission>(row, "decision_json").submission_status]));
      const planned = this.deps.store.row("SELECT seats_json FROM round_preparations WHERE round_id=?", roundId);
      const selected = planned ? json<Id[]>(planned, "seats_json") : [];
      const states = this.deps.store.settings(branch).seats.filter(seat => selected.includes(seat.seat_id) && (!binding || seat.seat_id === binding.seat))
        .map(seat => ({ seat_id: seat.seat_id, status: sent.get(seat.seat_id) ?? "pending" as const }));
      return { ...base, round: { ...anchor(round), deadline: String(round.deadline), frozen: round.frozen_at !== null, states } };
    });
  }
}
