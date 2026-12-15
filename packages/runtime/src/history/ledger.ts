import { readHandover } from "../independent-node.js";
import { type Id, type TurnPreview } from "@worldsim/core";
import type { TimelineNode } from "../contracts.js";
import { RuntimeError } from "../visibility.js";
import { CampaignStore } from "../store.js";
import { json } from "../runtime-json.js";
import type { IdentityAccess } from "../identity/access.js";

interface Dependencies {
  readonly store: CampaignStore;
  readonly identityAccess: Pick<IdentityAccess, "host" | "mustHead">;
}

export class HistoryLedger {
  constructor(private readonly deps: Dependencies) {}

  readArchivedNode(host: string, branch: Id, nodeHash: string) {
    this.deps.identityAccess.host(host);
    return this.readAncestor(branch, nodeHash);
  }

  /** 供本期工程反馈使用。新节点只需要本期实付的工资凭据。 */
  worksPayments(host: string, branch: Id): TurnPreview["journal"] | undefined {
    this.deps.identityAccess.host(host);
    const head = this.deps.identityAccess.mustHead(branch);
    const current = readHandover(this.deps.store, head);
    return current || head.snapshot.period_state ? current?.works : this.readSettlementJournal(host, branch, head.node_hash);
  }

  /** 主持核账专用。期内可能已交接数次，沿本分支回溯至同一经济期的结算。 */
  readSettlementJournal(host: string, branch: Id, nodeHash: string): TurnPreview["journal"] | undefined {
    this.deps.identityAccess.host(host);
    return this.journalAt(this.readAncestor(branch, nodeHash));
  }

  journalAt(node: TimelineNode): TurnPreview["journal"] | undefined {
    const nodeHash = node.node_hash;
    if (!node.snapshot.tick) return undefined;
    const row = this.deps.store.row(`WITH RECURSIVE period(hash,parent) AS (
      SELECT node_hash,parent_hash FROM timeline_nodes WHERE node_hash=?
      UNION ALL SELECT n.node_hash,n.parent_hash FROM timeline_nodes n
        JOIN period p ON n.node_hash=p.parent WHERE n.world_tick=?
    ) SELECT json_extract(n.preview_json,'$.journal') AS journal FROM period p
      JOIN timeline_nodes n ON n.node_hash=p.hash WHERE n.preview_json IS NOT NULL LIMIT 1`,
      nodeHash, node.snapshot.tick);
    return row?.journal ? json<TurnPreview["journal"]>(row, "journal") : undefined;
  }

  readAncestor(branch: Id, nodeHash: string): TimelineNode {
    const head = this.deps.identityAccess.mustHead(branch);
    if (head.node_hash === nodeHash) return head;
    if (!this.deps.store.hasAncestor(head.node_hash, nodeHash)) throw new RuntimeError("ERR_SCOPE");
    return this.deps.store.lookupNode(nodeHash)!;
  }
}
