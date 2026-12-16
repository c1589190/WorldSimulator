import type { CommandReceipt } from "@worldsim/core";
import type {
  AtlasDecisionItem,
  DecisionSubmission,
  FrozenSubmission,
  SeatReceipt,
  TurnBundle,
} from "./contracts.js";
import { decisionEffectiveMonth, pendingLetter } from "./decision-intent.js";

export type ArchivedDecisions = { bundle: TurnBundle; submissions: FrozenSubmission[] };

function publicRulingReason(
  ruling: ArchivedDecisions["bundle"]["rulings"][number],
  intent: DecisionSubmission["items"][number],
) {
  if (ruling.outcome === "rejected_unauthorized") return "条款未取得所需授权。";
  if (ruling.outcome === "political_friction") return "条款因议事或协商条件未满足而未执行。";
  if (ruling.outcome !== "deferred") return undefined;
  if (pendingLetter(intent))
    return "发信待办，尚无投递凭据。核对往来后用 seat_send_letter 寄发并引用本人已发编号。";
  if (ruling.authority_basis.startsWith("计划生效月份 ")) {
    const month = decisionEffectiveMonth(intent);
    if (month) return `计划生效月份 ${month} 不在本次结算内，请在适用轮次重新确认。`;
  }
  if (ruling.authority_basis.startsWith("GM 转译判定当前条款尚无直接对应的引擎命令")) {
    return "当前条款没有对应的引擎命令。立法事项可查看本席预算提案与议事权限。";
  }
  if (ruling.authority_basis.startsWith("一条指令同时生成拨款与采购科目")) {
    return "条款同时涉及拨款和采购。请分别提交并明确资金来源及前置关系。";
  }
  if (intent.conditional) return "本轮未确认条款所需条件，请核对条件和实发资料。";
  if (intent.depends_on?.length) return "本轮未完成条款所需前置行动。";
  return "本轮未生成可执行命令，可向主持询问本席条款。";
}

export function decisionItems(
  decision: DecisionSubmission,
  archive: ArchivedDecisions,
  facts: readonly CommandReceipt[],
  scopedFacts?: SeatReceipt["facts"],
): AtlasDecisionItem[] {
  return decision.items.map((intent) => {
    const ruling = archive.bundle.rulings.find(
      (item) =>
        item.source_type === "seat_item" &&
        item.source_ref === intent.item_id &&
        (item.source_seat_id === undefined || item.source_seat_id === decision.seat_id),
    );
    if (!ruling) return { intent, facts: [] };
    const { outcome, quantity_cap, quantity_unit, requested_qty, authority_basis, evidence, condition_resolution } =
      ruling;
    const reason = publicRulingReason(ruling, intent);
    const safeRuling = {
      outcome,
      ...(reason ? { reason } : {}),
      ...(ruling.matters && {matters:ruling.matters}),
      ...(quantity_cap === undefined || (scopedFacts && !quantity_unit) ? {} : { quantity_cap }),
      ...(quantity_unit && requested_qty !== undefined ? { requested_qty, quantity_unit } : {}),
      ...(scopedFacts
        ? {}
        : { authority_basis, evidence, ...(condition_resolution ? { condition_resolution } : {}) }),
    };
    const commandIds = new Set(ruling.command_ids);
    const results =
      scopedFacts?.filter((fact) => commandIds.has(fact.cmd_id)) ??
      facts
        .filter((fact) => commandIds.has(fact.cmd_id) && fact.source_ruling_id === ruling.ruling_id)
        .map((fact) => ({
          cmd_id: fact.cmd_id,
          status: fact.status,
          applied_qty: fact.applied_qty,
          effective_tick: fact.effective_tick,
          requested_qty: fact.requested_qty,
          approved_qty: fact.approved_qty,
          ...(typeof fact.details.good === "string" ? { good_id: fact.details.good } : {}),
        }));
    return { intent, ruling: safeRuling, facts: results };
  });
}
