import type { WorkspaceAuditEntry } from "./contracts.js";

export function rowToAuditEntry(row: Record<string, unknown>): WorkspaceAuditEntry {
  return {
    seq: Number(row.seq),
    campaign_id: String(row.campaign_id),
    seat_id: String(row.seat_id),
    round_id: row.round_id === null || row.round_id === undefined ? null : String(row.round_id),
    op: String(row.op),
    rel_path: String(row.rel_path),
    bytes: Number(row.bytes),
    sha256: row.sha256 === null || row.sha256 === undefined ? null : String(row.sha256),
    actor: row.actor === "host" ? "host" : "agent",
    created_at: String(row.created_at),
  };
}
