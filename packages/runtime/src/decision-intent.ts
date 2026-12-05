import { z } from "zod";

const id = z.string().min(1).max(160);
export const decisionIntentSchema = z.strictObject({
  submission_status: z.enum(["submitted", "abstained"]),
  rationale: z.string().max(8000).optional(),
  items: z.array(z.strictObject({
    item_id: id, raw_order: z.string().min(1).max(8000), mode_hint: z.enum(["strict", "best_effort"]).optional(),
    conditional: z.strictObject({
      trigger_basis: z.enum(["known_intel", "formal_response", "objective_event"]),
      condition_target: id, eval_point: z.enum(["on_freeze", "pre_stage1", "post_stage4"]),
      default_if_unresolved: id,
    }).optional(),
  })).max(200),
});
