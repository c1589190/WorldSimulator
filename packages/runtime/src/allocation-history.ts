import { applyDirectiveRound, type DirectiveRound } from "./directive-round.js";
import type { CanonicalWorldSnapshot, TurnOptions, TurnPreview } from "@worldsim/core";
import type { TimelineNode } from "./contracts.js";
import type { CampaignStore } from "./store.js";

type Payment = CanonicalWorldSnapshot["op_log"][number];
export type SettlementInput = TurnOptions & { readonly directive_round?: DirectiveRound; readonly prior_allocations?: readonly Payment[] };

/**
 * 老版常设拨款只留 GRANT/<承诺编号> 流水。只沿本分支向前找，遇到已升级的回合即止。
 * 旧算法按议案编号顺序选中第一份获接受的报价，必须用付款当时的记录还原归属。
 */
export function priorAllocations(store: CampaignStore, head: TimelineNode): Payment[] {
  const result: Payment[] = [];
  if (head.snapshot.period_state || !head.snapshot.politics || !head.snapshot.economy_month) return result;
  const rows = store.rows(`WITH RECURSIVE lineage(hash,depth) AS (
    SELECT ?,0 UNION ALL
    SELECT n.parent_hash,l.depth+1 FROM lineage l JOIN timeline_nodes n ON n.node_hash=l.hash
    WHERE n.parent_hash IS NOT NULL AND COALESCE(json_extract(n.replay_input_json,'$.allocation_version'),1)=1
  ) SELECT n.node_hash,n.world_tick,json_extract(n.snapshot_json,'$.politics.matters') AS matters,
    json_extract(n.preview_json,'$.journal') AS journal,json_extract(n.replay_input_json,'$.commands') AS commands
    FROM lineage l JOIN timeline_nodes n ON n.node_hash=l.hash
    WHERE COALESCE(json_extract(n.replay_input_json,'$.allocation_version'),1)=1
      AND instr(n.preview_json,'GRANT/')>0 ORDER BY l.depth DESC`, head.node_hash);
  for (const row of rows) {
    if (!row.matters || !row.journal) continue;
    const matters: NonNullable<CanonicalWorldSnapshot["politics"]>["matters"] = JSON.parse(String(row.matters));
    const commands: TurnOptions["commands"] = row.commands ? JSON.parse(String(row.commands)) : [];
    const explicit = new Set(commands?.map(command => command.cmd_id));
    const journal: TurnPreview["journal"] = JSON.parse(String(row.journal));
    for (const [index, entry] of journal.entries()) {
      if (entry.type !== "money" || entry.category !== "transfer" || !entry.reference?.startsWith("GRANT/") ||
          explicit.has(entry.reference) || !(entry.qty > 0)) continue;
      const id = entry.reference.slice("GRANT/".length);
      for (const key of Object.keys(matters).sort()) {
        const matter = matters[key]!;
        const offer = matter.offers.find(item => item.id === id && item.status === "accepted");
        if (!offer) continue;
        if (matter.phase === "enacted" && matter.kind === "budget" && offer.mandate &&
            offer.payer === entry.payer && offer.recipient === entry.payee) {
          result.push({
            op_id: `GRANT-ARCHIVE/${row.node_hash}/${index}`, tick: Number(row.world_tick), actor_id: offer.payer,
            mandate_id: offer.mandate, op_type: "TransferMoney", summary: "旧档地方拨款实付凭据",
            payload: { matter_id: matter.id, revision: matter.revision, commitment_id: id, target_id: offer.payer,
              recipient: offer.recipient, applied_qty: entry.qty, source_node: String(row.node_hash), journal_index: index },
          });
        }
        break;
      }
    }
  }
  return result;
}

/** 只补原有实付凭据，不重做转账，也不改变旧节点。 */
export function settlementBase(snapshot: CanonicalWorldSnapshot, input: SettlementInput): CanonicalWorldSnapshot {
  if (input.directive_round) snapshot = applyDirectiveRound(snapshot, input.directive_round);
  return input.prior_allocations?.length ? { ...snapshot, op_log: [...snapshot.op_log, ...input.prior_allocations] } : snapshot;
}
