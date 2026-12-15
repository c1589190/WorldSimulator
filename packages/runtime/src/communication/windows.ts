import { requireId } from "../input-validation.js";
import { type Id } from "@worldsim/core";
import type { SeatLetter } from "../contracts.js";
import { RuntimeError } from "../visibility.js";
import { CampaignStore, newToken } from "../store.js";
import { Communications, audience as bindingAudience, type Audience } from "../communications.js";
import { PoliticalWorkspace } from "../political-workspace.js";
import type { IdentityAccess } from "../identity/access.js";
import type { SettlementSources } from "../settlement/sources.js";
import type { BriefingMessages } from "../briefing/messages.js";
import type { CommunicationChannels } from "./channels.js";

interface Dependencies {
  readonly mutate: <T>(run: () => T) => T;
  readonly now: () => string;
  readonly store: CampaignStore;
  readonly communication: Communications;
  readonly politics: PoliticalWorkspace;
  readonly notifyWaiters: () => void;
  readonly identityAccess: Pick<IdentityAccess, "host" | "mustHead" | "liveBinding" | "withSeat">;
  readonly settlementSources: Pick<SettlementSources, "plan">;
  readonly briefingMessages: Pick<BriefingMessages, "currentMessages">;
  readonly communicationChannels: Pick<CommunicationChannels, "politicalWindow">;
}

export class CommunicationWindows {
  constructor(private readonly deps: Dependencies) {}

  openPoliticalMail(host: string, branch: Id, matter: Id, deadline: string) {
    return this.deps.mutate(() => {
      this.deps.identityAccess.host(host);
      const head = this.deps.identityAccess.mustHead(branch);
      if (!Number.isFinite(Date.parse(deadline))) throw new RuntimeError("ERR_INVALID_INPUT");
      const until = new Date(deadline).toISOString();
      if (until <= this.deps.now() || this.deps.settlementSources.plan(branch) ||
        this.deps.store.row("SELECT 1 FROM activity_rounds WHERE branch=? AND state='open'", branch)) throw new RuntimeError("ERR_WORKFLOW");
      const sent = this.deps.store.rows(`SELECT d.seat FROM delivery_drafts d JOIN deliveries m USING(draft_id,version)
        WHERE d.branch=? AND d.kind='political' AND d.base_hash=? AND json_extract(d.payload_json,'$.political.id')=?`,
        branch, head.node_hash, matter);
      if (!sent.some(row => {
        const binding = this.deps.communication.binding(branch, String(row.seat));
        return binding && this.deps.identityAccess.liveBinding(binding) && this.deps.briefingMessages.currentMessages(bindingAudience(binding)).some(m =>
          m.base_node_hash === head.node_hash && m.payload.political?.id === matter && this.deps.politics.usable({ ...head, branch }, m));
      })) throw new RuntimeError("ERR_SCOPE");
      const old = this.deps.communicationChannels.politicalWindow(branch);
      if (old && old.matter !== matter) throw new RuntimeError("ERR_WORKFLOW");
      if (old) return { phase_id: String(old.phase_id), deadline: String(old.deadline) };
      this.deps.store.run("UPDATE political_mail SET closed_at=? WHERE branch=? AND closed_at IS NULL", this.deps.now(), branch);
      const id = "consult/" + newToken();
      this.deps.store.run(`INSERT INTO political_mail SELECT ?,branch,head_hash,epoch,?,?,?,NULL FROM branches WHERE branch=?`,
        id, matter, head.snapshot.tick + 1, until, branch);
      return { phase_id: id, deadline: until };
    });
  }

  closePoliticalMail(host: string, branch: Id, phaseId: Id) {
    return this.deps.mutate(() => {
      this.deps.identityAccess.host(host);
      if (!this.deps.store.row("SELECT 1 FROM political_mail WHERE branch=? AND phase_id=?", branch, phaseId)) throw new RuntimeError("ERR_SCOPE");
      this.deps.store.run("UPDATE political_mail SET closed_at=COALESCE(closed_at,?) WHERE phase_id=?", this.deps.now(), phaseId);
      return { phase_id: phaseId };
    });
  }

  mailWindow(branch: Id) {
    const consultation = this.deps.communicationChannels.politicalWindow(branch);
    if (consultation) return { phase: "decision" as const, id: String(consultation.phase_id),
      base: String(consultation.base_hash), deadline: String(consultation.deadline) };
    const decision = this.deps.store.currentRound(branch);
    if (decision && decision.frozen_at === null && this.deps.now() < String(decision.deadline)) {
      return { phase: "decision" as const, id: String(decision.round_id), base: String(decision.base_hash), deadline: String(decision.deadline) };
    }
    const activity = this.deps.store.row(`SELECT a.* FROM activity_rounds a JOIN branches b ON a.branch=b.branch AND a.base_hash=b.head_hash
      WHERE a.branch=? AND a.state='open'`, branch);
    if (!activity || this.deps.now() >= String(activity.deadline)) return;
    return { phase: "activity" as const, id: String(activity.activity_round_id), base: String(activity.base_hash), deadline: String(activity.deadline) };
  }

  announceMailCutoff(host: string, branch: Id, phaseId: Id, tailMs: number) {
    const result = this.deps.store.transaction(() => {
      this.deps.identityAccess.host(host);
      if (!Number.isSafeInteger(tailMs) || tailMs < 0 || tailMs > 300_000) throw new RuntimeError("ERR_INVALID_INPUT");
      const existing = this.deps.store.row("SELECT deadline FROM phase_cutoffs WHERE branch=? AND phase_id=?", branch, phaseId);
      if (existing) return { phase_id: phaseId, deadline: String(existing.deadline) };
      const phase = this.mailWindow(branch);
      if (!phase || phase.id !== phaseId) return { phase_id: phaseId, deadline: null };
      const now = this.deps.now();
      const deadline = new Date(Math.min(Date.parse(phase.deadline), Date.parse(now) + tailMs)).toISOString();
      this.deps.store.run("INSERT INTO phase_cutoffs VALUES(?,?,?,?,?)", phaseId, branch, now, phase.deadline, deadline);
      if (phase.phase === "activity") this.deps.store.run("UPDATE activity_rounds SET deadline=? WHERE activity_round_id=?", deadline, phaseId);
      else if (phaseId.startsWith("consult/")) this.deps.store.run("UPDATE political_mail SET deadline=? WHERE phase_id=?", deadline, phaseId);
      else this.deps.store.run("UPDATE rounds SET deadline=? WHERE round_id=?", deadline, phaseId);
      return { phase_id: phaseId, deadline };
    });
    this.deps.notifyWaiters();
    return result;
  }

  seatLetterStatus(token: string) {
    return this.deps.identityAccess.withSeat(token, binding => this.letterStatus(bindingAudience(binding)));
  }

  letterStatus({ branch, seat }: Audience) {
      const recipients = this.deps.store.settings(branch).seats.flatMap(row => {
        const target = row.seat_id !== seat && this.deps.communication.binding(branch, row.seat_id);
        return target && this.deps.identityAccess.liveBinding(target) ? [row.seat_id] : [];
      });
      return { window: this.mailWindow(branch) ?? null, recipients };
  }

  seatLetters(token: string, after = 0, pending = false): SeatLetter[] {
    return this.deps.identityAccess.withSeat(token, binding => this.deps.communication.letters(bindingAudience(binding), after, pending));
  }

  readSeatLetter(token: string, id: Id, handle = false): SeatLetter {
    return this.deps.identityAccess.withSeat(token, binding => this.deps.communication.readLetter(bindingAudience(binding), id, handle));
  }

  sendSeatLetter(token: string, request: { request_id: Id; phase_id: Id; recipient: Id; text: string; reply_to?: Id | undefined }): SeatLetter {
    const message = this.deps.identityAccess.withSeat(token, binding => {
      const sender = bindingAudience(binding);
      requireId(request.request_id);
      requireId(request.recipient);
      const text = request.text.trim();
      if (!text || text.length > 8000 || request.recipient === sender.seat) throw new RuntimeError("ERR_INVALID_INPUT");
      const prior = this.deps.communication.priorLetter(sender, request.request_id, request.recipient, text, request.reply_to);
      if (prior.existing) return prior.existing;
      const phase = this.mailWindow(sender.branch);
      if (!phase || phase.id !== request.phase_id) throw new RuntimeError("ERR_STALE_ROUND");
      const target = this.deps.communication.binding(sender.branch, request.recipient);
      if (!target || !this.deps.identityAccess.liveBinding(target)) throw new RuntimeError("ERR_SCOPE");
      return this.deps.communication.sendLetter(sender, bindingAudience(target), request.request_id, text, phase, request.reply_to);
    });
    this.deps.notifyWaiters();
    return message;
  }
}
