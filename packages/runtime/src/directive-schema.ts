import { z } from "zod";

const id = z.string().min(1).max(160);
const identity = z.strictObject({ office: id, appointment: id, person: id });
const dispatch = { actor: identity, recipient: identity, observers: z.array(identity).max(32).optional() };
const reply = { actor: identity, directive_id: id };
const capacity = z.strictObject({
  requested: z.number().positive(), available: z.number().nonnegative(), unit: z.string().trim().min(1).max(64),
});
export const directiveSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...dispatch, kind: z.literal("order"), power_id: id, force_id: id, node_id: id }),
  z.strictObject({ ...dispatch, kind: z.enum(["request", "negotiation"]) }),
  z.strictObject({ ...reply, kind: z.literal("response"), choice: z.enum(["accept", "object", "refuse", "unable"]),
    capacity: capacity.optional().describe("无力履行可填申请量、可办量和单位，缺报时写明原因") }),
  z.strictObject({ ...reply, kind: z.literal("reaction"), choice: z.enum(["wait", "support", "oppose", "report"]) }),
]).describe("组织公务单列，用 query_directives 核对 actor、收件人及指挥范围。不得与经济执行条款合写。");
export type Directive = z.output<typeof directiveSchema>;

export const directiveQuery = z.strictObject({
  branch: id.default("main"), node_hash: id.optional(), country_id: id.optional(), directive_id: id.optional(),
});
export type DirectiveQuery = z.output<typeof directiveQuery>;
