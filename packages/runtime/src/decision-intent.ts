import { z } from "zod";
import { decisionCommandSchema } from "./decision-preflight.js";

export function decisionEffectiveMonth(item: { readonly effective_month?: string | undefined; readonly raw_order: string }): string | undefined {
  if (item.effective_month) return item.effective_month;
  const date = /(?:自|从)\s*(\d{4})\s*年\s*(\d{1,2})\s*月/u.exec(item.raw_order);
  return date && Number(date[2]) >= 1 && Number(date[2]) <= 12 ? date[1] + "-" + date[2]!.padStart(2, "0") : undefined;
}

const id = z.string().min(1).max(160);
export const decisionIntentSchema = z.strictObject({
  submission_status: z.enum(["submitted", "abstained"]),
  rationale: z.string().max(8000).optional(),
  items: z.array(z.strictObject({
    item_id: id, raw_order: z.string().min(1).max(8000), mode_hint: z.enum(["strict", "best_effort"]).optional(),
    structured: decisionCommandSchema.optional(),
    effective_month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/u).optional(),
    depends_on: z.array(id).min(1).max(20).optional(),
    execution: z.enum(["independent", "atomic"]).optional(),
    carried_from: z.strictObject({ receipt_node: z.string().regex(/^sha256:[0-9a-f]{64}$/u), item_id: id }).optional(),
    conditional: z.strictObject({
      trigger_basis: z.enum(["known_intel", "formal_response", "objective_event"]),
      condition_target: id, eval_point: z.enum(["on_freeze", "pre_stage1", "post_stage4"]),
      default_if_unresolved: id,
    }).optional(),
  })).max(200),
});
