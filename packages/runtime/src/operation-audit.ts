import { migrateTraceColumns, operationSpan, withinSpan } from "./audit/trace.js";
import { digest, type CampaignStore } from "./store.js";
import { RuntimeError } from "./visibility.js";

export function initializeAudit(store: CampaignStore) {
  store.run(`CREATE TABLE IF NOT EXISTS operation_audit (
   sequence INTEGER PRIMARY KEY, at TEXT NOT NULL, operation TEXT NOT NULL, role TEXT NOT NULL, seat TEXT,
   branch TEXT, request_digest TEXT, approval TEXT, node_hash TEXT, status TEXT NOT NULL, duration_ms INTEGER NOT NULL)`);
  migrateTraceColumns(store, "operation_audit");
  for (const action of ["UPDATE", "DELETE"]) {
    store.run(`CREATE TRIGGER IF NOT EXISTS operation_audit_no_${action} BEFORE ${action} ON operation_audit
   BEGIN SELECT RAISE(ABORT,'immutable operation log'); END`);
  }
}
function field(value: unknown, key: string) {
  if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) return;
  return (value as Record<string, unknown>)[key];
}
function hash(value: unknown) {
  return typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value) ? value : null;
}
export interface ActorContext {
  role: string;
  seat?: string;
  branch?: string;
}

// 诊断日志独立于业务回滚。不保存 token、原文、请求体、返回体或异常详情。
export function auditOperation(
  store: CampaignStore,
  actor: ActorContext,
  operation: string,
  input: unknown,
  run: () => unknown,
  mode: "all" | "failures" = "all",
) {
  const start = performance.now();
  const span = operationSpan();
  const diagnostic = process.env.WORLDSIM_LOG_LEVEL;
  const includeReads = diagnostic === "DEBUG" || diagnostic === "TRACE";
  const inspectingAudit = operation === "gm_operation_log" || operation === "gm_execution_log";
  function record(status: string, result?: unknown) {
    if (mode === "failures" && status === "ok" && (inspectingAudit || !includeReads)) return;
    const level = status === "ok" ? (mode === "failures" ? diagnostic : "INFO") :
      status === "fault" || status === "rejected" ? "ERROR" : "WARN";
    try {
      const branch = actor.branch ?? field(input, "branch") ?? field(field(input, "bundle"), "branch") ?? field(field(input, "decision"), "branch");
      const safeBranch = typeof branch === "string" && store.row("SELECT 1 FROM branches WHERE branch=?", branch) ? branch : null;
      let request: string | null = null;
      try {
        request = digest(input);
      } catch {
        /* 非 JSON 输入交由原校验路径拒绝 */
      }
      const bundle = field(input, "bundle");
      const decision = field(input, "decision");
      const round = hash(field(input, "round_id")) ?? hash(field(bundle, "round_id")) ??
        hash(field(decision, "round_id")) ?? hash(field(result, "round_id")) ?? hash(field(input, "activity_round_id"));
      const node = hash(field(result, "node_hash")) ?? hash(field(input, "base")) ??
        hash(field(decision, "base_node_hash")) ?? hash(field(bundle, "base_node_hash"));
      let output: string | null = null;
      if (diagnostic === "TRACE" && result !== undefined) {
        try { output = digest(result); } catch { /* non-JSON results still get an audit record */ }
      }
      const approval =
        hash(field(result, "digest")) ??
        hash(field(result, "bundle_digest")) ??
        hash(field(result, "doc")) ??
        hash(field(input, "digest")) ??
        hash(field(input, "bundle_digest")) ??
        hash(field(result, "content_hash")) ??
        hash(result);
      store.run(
        "INSERT INTO operation_audit(at,operation,role,seat,branch,request_digest,approval,node_hash,status,duration_ms,trace_id,span_id,parent_span_id,level,round_id,output_digest) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        new Date().toISOString(),
        operation,
        actor.role,
        actor.seat ?? null,
        safeBranch,
        request,
        approval,
        node,
        status,
        Math.round(performance.now() - start),
        span.trace, span.id, span.parent ?? null, level ?? "INFO", round, output,
      );
    } catch {
      // 业务可能已经提交，日志故障不得导致调用方再次扣款。
      console.error(JSON.stringify({ operation, status: "audit_write_failed" }));
    }
  }
  const success = (result: unknown) => {
    const kind = field(result,"kind");
    record(kind === "validation" || kind === "fault" || kind === "invalid" ? kind : "ok", result);
    return result;
  };
  const failure = (error: unknown): never => {
    record(error instanceof RuntimeError ? error.code : "rejected");
    throw error;
  };
  try {
    const result = withinSpan(span, run);
    return result instanceof Promise ? result.then(success, failure) : success(result);
  } catch (error) {
    return failure(error);
  }
}
export function queryAudit(store: CampaignStore, after: number, limit: number) {
  return store.rows("SELECT * FROM operation_audit WHERE sequence>? ORDER BY sequence LIMIT ?", after, limit);
}
