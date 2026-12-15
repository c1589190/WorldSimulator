import { queryExecutions } from "../execution-audit.js";
import { auditOperation, queryAudit } from "../operation-audit.js";
import { CampaignStore, tokenHash } from "../store.js";
import type { IdentityAccess } from "../identity/access.js";

interface Dependencies {
  readonly store: CampaignStore;
  readonly identityAccess: Pick<IdentityAccess, "credentialRole" | "host">;
}

export class AuditOperations {
  constructor(private readonly deps: Dependencies) {}

  auditOperation(token: string, operation: string, input: unknown, run: () => unknown, mode: "all" | "failures" = "all") {
    const role = this.deps.identityAccess.credentialRole(token);
    const binding = role === "seat" ? this.deps.store.row("SELECT seat,branch FROM seat_operator_bindings WHERE token_hash=?", tokenHash(token)) : undefined;
    const actor = { role, ...(binding && { seat: String(binding.seat), branch: String(binding.branch) }) };
    return auditOperation(this.deps.store, actor, operation, input, run, mode);
  }

  executionLog(host:string,after:number,limit:number,approval?:string) {
    this.deps.identityAccess.host(host);
    return queryExecutions(this.deps.store,after,limit,approval);
  }

  operationLog(host:string,after:number,limit:number) {
    this.deps.identityAccess.host(host);
    return queryAudit(this.deps.store,after,limit);
  }
}
