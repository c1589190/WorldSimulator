import { directiveSchema } from "./directive-schema.js";
import { z } from "zod";
import { decisionCommandSchema } from "./decision-preflight.js";
import type { BriefingPacket, DecisionIntent, SubmissionItem } from "./contracts.js";

export const matterSchema = z.strictObject({
  matter_id:z.string().regex(/^sha256:[0-9a-f]{64}$/).optional(),
  owner:z.string().trim().min(1).max(160).optional(),
  assignment:z.strictObject({seat_id:z.string().min(1).max(160),notice:z.string().trim().min(1).max(1000),
    reply_to:z.string().min(1).max(160).optional()}).optional(),
  result:z.string().trim().min(1).max(500).optional(),
  subject:z.string().trim().min(1).max(300),
  state:z.enum(['open','processing','waiting','closed']),
  next:z.string().trim().min(1).max(500).optional(),
  revisit:z.iso.date().optional(),
}).refine(m => m.state !== 'waiting' || !!m.next);

export const classificationSchema = z.strictObject({
  kind: z.enum(["execute", "case", "report", "stance", "maintain", "unclear"]),
  basis: z.string().trim().min(1).max(8000),
  ambiguity: z.string().trim().min(1).max(8000).optional(),
  target_id: z.string().trim().min(1).max(160).optional(),
});

// 原文只供主持核对和引用，执行计划只读明确字段。
export function policyHold(item: SubmissionItem) {
  return item.intent?.kind === "maintain" || item.intent?.kind === "stance";
}

export function pendingLetter(item: SubmissionItem) {
  return item.pending_letter === true && !item.sent_letter_id;
}

export function suggestDecisionIntent(item: SubmissionItem): DecisionIntent {
  const basis = item.raw_order.trim();
  if (item.sent_letter_id) return { kind: "stance", basis, target_id: item.sent_letter_id };
  if (item.directive) return { kind: "stance", basis };
  if (item.structured) return { kind: "execute", basis };
  return item.intent ?? { kind: "unclear", basis };
}

export function budgetTermConflict(item: SubmissionItem, payload: Readonly<Record<string, unknown>>) {
  if (
    item.structured?.op_type === "UpdateBudgetLine" &&
    item.structured.payload.duration_months !== payload.duration_months
  )
    return "命令期限与原单的 duration_months 不符";
}

export function decisionEffectiveMonth(item: Pick<SubmissionItem, "effective_month">) {
  return item.effective_month;
}

/** 子步从经济期初起算，期内人事节点只改变决策日。结算日所在月份属于下一期。 */
export function decisionSubstep(
  month: string,
  window: Pick<BriefingPacket, "sim_date" | "economy_start_date" | "settlement_date">,
  rulesVersion: string,
): 1 | 2 | 3 | undefined {
  const start = window.economy_start_date ?? window.sim_date;
  if (
    month < window.sim_date.slice(0, 7) ||
    (window.settlement_date && month >= window.settlement_date.slice(0, 7))
  )
    return;
  const elapsed =
    (Number(month.slice(0, 4)) - Number(start.slice(0, 4))) * 12 +
    Number(month.slice(5, 7)) -
    Number(start.slice(5, 7));
  if (rulesVersion !== "dynamic-market-v2") return month === window.sim_date.slice(0, 7) ? 1 : undefined;
  if (elapsed === 0 || elapsed === 1 || elapsed === 2) return (elapsed + 1) as 1 | 2 | 3;
}

const id = z.string().min(1).max(160);
export const officeWorkSchema = z
  .strictObject({
    matter: id,
    revision: z.int().positive(),
    task: id,
    appointment: id,
    choice: z.enum(["file", "decline", "defer"]),
    revisit_month: z.int().positive().optional(),
  })
  .refine((row) => (row.choice === "defer") === (row.revisit_month !== undefined), {
    message: "仅延期须指定后续复办经济月",
    path: ["revisit_month"],
  });
export const orderList = z.array(z.strictObject({
  content: z.string().max(8000).refine(text => !!text.trim()),
  references: z.array(id).max(20).optional(),
})).max(200);

export function orderItems(orders: z.output<typeof orderList>) {
  return { submission_status: orders.length ? 'submitted' as const : 'abstained' as const,
    items: orders.map(({content,references},i) => ({ item_id:`order-${i+1}`, raw_order:content,
      ...(references?.length ? {references} : {}) })) };
}

export const decisionIntentSchema = z.strictObject({
  submission_status: z.enum(["submitted", "abstained"]),
  rationale: z.string().max(8000).optional(),
  items: z
    .array(
      z.strictObject({
        item_id: id,
        raw_order: z.string().min(1).max(8000),
        references: z.array(id).max(20).optional(),
        mode_hint: z.enum(["strict", "best_effort"]).optional(),
        pending_letter: z.literal(true).optional().describe("待本人寄发，不能与已发凭据或命令并列"),
        sent_letter_id: z
          .string()
          .regex(/^sha256:[0-9a-f]{64}$/u)
          .optional()
          .describe("本人本期已发信的 message_id。只登记送达，另起条目办理执行"),
        intent: classificationSchema.optional(),
        structured: decisionCommandSchema.optional(),
        directive: directiveSchema.optional(),
        effective_month: z
          .string()
          .regex(/^\d{4}-(0[1-9]|1[0-2])$/u)
          .optional(),
        depends_on: z.array(id).min(1).max(20).optional(),
        execution: z.enum(["independent", "atomic"]).optional(),
        carried_from: z
          .strictObject({ receipt_node: z.string().regex(/^sha256:[0-9a-f]{64}$/u), item_id: id })
          .optional(),
        conditional: z
          .strictObject({
            trigger_basis: z.enum(["known_intel", "formal_response", "objective_event"]),
            condition_target: id,
            eval_point: z.enum(["on_freeze", "pre_stage1", "post_stage4"]),
            default_if_unresolved: id,
          })
          .optional(),
      }),
    )
    .max(200),
});
