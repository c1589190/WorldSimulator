import { executionSpan, migrateTraceColumns } from "./audit/trace.js";
import type { TurnPreview } from "@worldsim/core";
import type { TurnBundle } from "./contracts.js";
import { digest, type CampaignStore } from "./store.js";

// 与试算或发布同一事务。回滚时不留下“已执行”的记录。
export function initializeExecutionAudit(store: CampaignStore) {
  store.run(`CREATE TABLE IF NOT EXISTS execution_audit (
    sequence INTEGER PRIMARY KEY, at TEXT NOT NULL, branch TEXT NOT NULL,
    turn INTEGER NOT NULL, phase TEXT NOT NULL, bundle_digest TEXT NOT NULL,
    node_hash TEXT, ruling_digest TEXT NOT NULL, outcome TEXT NOT NULL,
    command_digest TEXT, operation TEXT, status TEXT)`);
  migrateTraceColumns(store, "execution_audit");
  for (const action of ["UPDATE", "DELETE"])
    store.run(`CREATE TRIGGER IF NOT EXISTS execution_audit_no_${action}
    BEFORE ${action} ON execution_audit BEGIN SELECT RAISE(ABORT,'immutable execution log'); END`);
}

export function logExecution(
  store: CampaignStore,
  at: string,
  bundle: TurnBundle,
  approval: string,
  preview: TurnPreview,
  publishedNode?: string,
) {
  const receipts = new Map(preview.receipts.map((r) => [r.cmd_id, r.status]));
  const commands = new Map(bundle.commands.map((c) => [c.cmd_id, c.op_type]));
  for (const ruling of bundle.rulings) {
    const ids = ruling.command_ids.length ? ruling.command_ids : [null];
    for (const id of ids)
      store.run(
        `INSERT INTO execution_audit(at,branch,turn,phase,bundle_digest,node_hash,ruling_digest,outcome,command_digest,operation,status,span_id)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        at,
        bundle.branch,
        bundle.turn,
        publishedNode ? "commit" : "preview",
        approval,
        publishedNode ?? null,
        digest(ruling.ruling_id),
        ruling.outcome,
        id ? digest(id) : null,
        id ? (commands.get(id) ?? null) : null,
        id ? (receipts.get(id) ?? "no_receipt") : null,
        executionSpan(),
      );
  }
}

export function queryExecutions(store: CampaignStore, after: number, limit: number, approval?: string) {
  return store.rows(
    "SELECT * FROM execution_audit WHERE sequence>? AND (? IS NULL OR bundle_digest=?) ORDER BY sequence LIMIT ?",
    after,
    approval ?? null,
    approval ?? null,
    limit,
  );
}
