import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { CampaignStore } from "../store.js";

// Tool calls can overlap while waiting for replies. Business identifiers (bundle,
// node, round) link separate calls. A span identifies one invocation, including retries.
interface Span {
  trace: string;
  id: string;
  parent?: string;
}
const active = new AsyncLocalStorage<Span>();

export function operationSpan(): Span {
  const parent = active.getStore();
  const id = randomUUID();
  return parent ? { id, trace: parent.trace, parent: parent.id } : { id, trace: id };
}

export function withinSpan<T>(span: Span, run: () => T): T {
  return active.run(span, run);
}

export function executionSpan() {
  return active.getStore()?.id ?? null;
}

export function migrateTraceColumns(store: CampaignStore, table: "operation_audit" | "execution_audit") {
  const columns = new Set(store.rows(`PRAGMA table_info(${table})`).map(row => row.name));
  const additions = table === "operation_audit"
    ? ["trace_id", "span_id", "parent_span_id", "level", "round_id", "output_digest"]
    : ["span_id"];
  for (const name of additions) {
    if (!columns.has(name)) store.run(`ALTER TABLE ${table} ADD COLUMN ${name} TEXT`);
  }
  store.run(`CREATE INDEX IF NOT EXISTS ${table}_span ON ${table}(span_id)`);
}
