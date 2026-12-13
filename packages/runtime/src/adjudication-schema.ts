import { z } from "zod";

const id = z.string().trim().min(1).max(160);
const branch = id.default("main");
const hash = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const text = z.string().trim().min(1).max(8000);
const skill = z.strictObject({ name: id, version: id, content_hash: hash });
export const skillUseSchema = skill.extend({
  actor_id: id, method: z.enum(["model", "checklist"]), reference: text, input_hash: hash,
  stage: z.enum(["activity", "decision", "political", "initial", "final"]),
});
export const modelSourceSchema = z.strictObject({
  requested_model: id, reported_model: id.optional(), request_id: id.optional(),
  message_ids: z.array(id).max(100).optional(), memory_version: id.optional(), prompt_version: id.optional(),
  skill_uses: z.array(skillUseSchema).max(20).optional(),
});
export const configureSchema = z.strictObject({
  branch, confirmed: z.boolean(), gm_mode: z.enum(["human", "llm", "hybrid"]).optional(),
  participants: z.array(z.strictObject({ seat_id: id, goal: text, custodian: id.optional() })).min(1),
  skills: z.array(skill.extend({ content: z.string().min(1).max(500000) })).max(20).optional(),
});
export const dispositionSchema = z.strictObject({ case_id: hash, source_id: hash, version: z.number().int().positive() });
export const routeSchema = z.strictObject({
  branch, case_id: hash, version: z.number().int().positive(), reason: text,
  action: z.enum(["open", "link", "refer", "defer", "reject", "opinion"]),
  target_case_id: hash.optional(), matter: id.optional(), government_case_id: id.optional(),
  assignee: id.optional(), revisit: text.optional(),
});
export const checklistSchema = z.strictObject({
  branch, actor_id: id, stage: z.enum(["initial", "final"]), skills: z.array(id).min(1).max(20),
});
export const confirmationSchema = z.strictObject({ branch, checklist_digest: hash, reference: text });
export const reviewSchema = z.strictObject({
  branch, review_digest: hash, decision: z.enum(["approve", "return", "pending"]), reason: text,
  checklist_digest: hash.optional(), reference: text.optional(), skill_uses: z.array(skillUseSchema).max(20).optional(),
});
