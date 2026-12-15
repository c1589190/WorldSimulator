import { digest, type CampaignStore } from "./store.js";
import { RuntimeError } from "./visibility.js";

export function initializeAudit(store: CampaignStore) {
  store.run(`CREATE TABLE IF NOT EXISTS operation_audit (
   sequence INTEGER PRIMARY KEY, at TEXT NOT NULL, operation TEXT NOT NULL, role TEXT NOT NULL, seat TEXT,
   branch TEXT, request_digest TEXT, approval TEXT, node_hash TEXT, status TEXT NOT NULL, duration_ms INTEGER NOT NULL)`);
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
) {
  const start = performance.now();
  const branch = actor.branch ?? field(input, "branch") ?? field(field(input, "bundle"), "branch") ?? field(field(input, "decision"), "branch");
  const safeBranch =
    typeof branch === "string" && store.row("SELECT 1 FROM branches WHERE branch=?", branch) ? branch : null;
  let request: string | null = null;
  try {
    request = digest(input);
  } catch {
    /* 非 JSON 输入交由原校验路径拒绝 */
  }
  function record(status: string, result?: unknown) {
    const node = hash(field(result, "node_hash")) ?? hash(field(input, "base")) ?? hash(field(field(input,"decision"),"base_node_hash"));
    const approval =
      hash(field(result, "digest")) ??
      hash(field(result, "bundle_digest")) ??
      hash(field(result, "doc")) ??
      hash(field(input, "digest")) ??
      hash(field(input, "bundle_digest")) ??
      hash(field(result, "content_hash")) ??
      hash(result);
    try {
      store.run(
        "INSERT INTO operation_audit(at,operation,role,seat,branch,request_digest,approval,node_hash,status,duration_ms) VALUES(?,?,?,?,?,?,?,?,?,?)",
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
    const result = run();
    return result instanceof Promise ? result.then(success, failure) : success(result);
  } catch (error) {
    return failure(error);
  }
}
export function queryAudit(store: CampaignStore, after: number, limit: number) {
  return store.rows("SELECT * FROM operation_audit WHERE sequence>? ORDER BY sequence LIMIT ?", after, limit);
}
