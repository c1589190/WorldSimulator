import { type Id } from "@worldsim/core";
import type { TimelineNode } from "../contracts.js";
import { ErrorProjector, RuntimeError } from "../visibility.js";
import { CampaignStore, newToken, tokenHash, type Row } from "../store.js";
import { matchesBinding } from "../communications.js";
import { politicalSeats } from "../government-seats.js";

interface Dependencies {
  readonly store: CampaignStore;
}

export class IdentityAccess {
  constructor(private readonly deps: Dependencies) {}

  authenticateRoot(token: string, roles: readonly string[]): string {
    const row = this.deps.store.row("SELECT role FROM credentials WHERE token_hash=?", tokenHash(token));
    if (!row || !roles.includes(String(row.role))) throw new RuntimeError("ERR_AUTHENTICATION");
    return String(row.role);
  }

  host(token: string): void { this.authenticateRoot(token, ["host"]); }

  binding(token: string, requireCurrentSimulationAssignment = true): Row {
    const row = this.deps.store.row(`SELECT b.*,g.person AS political_person,g.appointment AS political_appointment,
      g.office AS political_office,g.participant FROM seat_operator_bindings b
      LEFT JOIN government_binding_subjects g ON g.token_hash=b.token_hash WHERE b.token_hash=?`, tokenHash(token));
    if (!row || (requireCurrentSimulationAssignment && !this.liveBinding(row))) throw new RuntimeError("ERR_AUTHENTICATION");
    return row;
  }

  liveBinding(row: Row, head = this.deps.store.head(String(row.branch)),
    settings = this.deps.store.settings(head && { ...head, branch: String(row.branch) })): boolean {
    if (!settings.seats.some(seat => seat.seat_id === row.seat)) return false;
    const strict = settings.identity_policy === "person";
    const current = politicalSeats(head, strict).find(item => item.seat.seat_id === row.seat);
    return matchesBinding(row, current, strict);
  }

  withSeat<T>(token: string, read: (binding: Row) => T): T {
    try {
      return this.deps.store.transaction(() => read(this.binding(token)));
    } catch (error) {
      throw ErrorProjector.project(error);
    }
  }

  mustHead(branch: Id): TimelineNode {
    const head = this.deps.store.head(branch);
    if (!head) throw new RuntimeError("ERR_SCOPE");
    return head;
  }

  grantSpectator(host: string): string {
    return this.deps.store.transaction(() => {
      this.host(host);
      if (!this.deps.store.settings().spectators_enabled) throw new RuntimeError("ERR_SCOPE");
      const token = newToken();
      this.deps.store.run("INSERT INTO credentials VALUES(?, 'spectator')", tokenHash(token));
      return token;
    });
  }

  credentialRole(token: string): "host" | "spectator" | "seat" {
    const root = this.deps.store.row("SELECT role FROM credentials WHERE token_hash=?", tokenHash(token));
    if (root?.role === "host" || root?.role === "spectator") return root.role;
    if (!this.deps.store.row("SELECT token_hash FROM participant_inbox_credentials WHERE token_hash=?", tokenHash(token))) this.binding(token);
    return "seat";
  }

  branchBinding(token: string, branch: Id): Row {
    const binding = this.binding(token);
    if (binding.branch !== branch) throw new RuntimeError("ERR_SCOPE");
    return binding;
  }
}
