import { z } from "zod";
import { politicalActionSchema } from "./political-schema.js";

const id = z.string().regex(/^[\p{L}\p{N}_.:/@-]{1,100}$/u).refine(value => !["__proto__", "constructor", "prototype"].includes(value));
const ids = z.array(id).max(512);
const date = z.iso.date();
const words = z.string().trim().min(1).max(2000);
const count = z.number().int().positive();
const role = z.enum(["propose", "vote", "approve", "countersign", "supervise", "execute"]);
const evidence = z.strictObject({ source: words, status: z.enum(["verified", "estimated", "unknown"]) });
const access = z.strictObject({
  actor_ids: ids, mandate_ids: ids, query_views: z.array(z.enum(["accounts", "forces", "logistics", "mandates", "intel", "sna", "map", "capacity"])),
  visible_node_ids: ids.optional(), visible_province_ids: z.array(z.number().int().nonnegative()).max(10000).optional(),
  mode: z.enum(["human", "ai_agent", "caretaker", "rule"]),
});
const node = z.strictObject({
  id, name: words, kind: z.enum(["institution", "body", "office", "unit"]), parent: id.nullable(),
  lawful: z.boolean(), operational: z.boolean(), evidence, jurisdiction: ids.optional(), seats: count.optional(), access: access.optional(),
});
const person = z.strictObject({ id, name: words, evidence });
const appointment = z.strictObject({ id, office: id, person: id.nullable(), kind: z.enum(["incumbent", "acting", "vacant"]),
  from: date, until: date.optional(), powers: z.array(role).optional(), evidence });
const relation = z.strictObject({ id, type: z.enum(["appoints", "member", "oversees", "co_approves", "delegates"]),
  from: id, to: id, weight: count.optional(), evidence });
const power = z.strictObject({ id, node: id, role, subject: id, jurisdiction: ids.optional(),
  from: date.optional(), until: date.optional(), evidence });
const procedure = z.strictObject({ id, subject: id, evidence, deadline_days: count.optional(), steps: z.array(z.strictObject({
  id, role: z.enum(["vote", "approve", "countersign"]), body: id, quorum: count, threshold: count,
  distinct_people: z.boolean().optional(), independent_of: ids.optional(),
  wait_days: count.optional(), wait_months: count.optional(), waiver: ids.optional(),
})).min(1).max(32) });
const mandate = z.strictObject({ id, principal_id: id, agent_id: id, target_ref: id, action: id, active: z.boolean(),
  starts_at_tick: z.number().int().nonnegative(), ends_before_tick: count.nullable(), priority: z.number().int(),
  fee_rate: z.number().min(0).max(1), params: z.record(id, z.number()) });
const nonnegative = z.number().nonnegative();
const moneyById = z.record(id, nonnegative);
const budgetLine = { priority: z.number().int().nonnegative(), monthly_cap: nonnegative };
const standingBudget = z.strictObject({
  budget_id: id, enacted_case_id: id.nullable(), legislative_matter_id: id.optional(),
  effective_from_month: count, expires_after_month: count.nullable(), treasury_id: id,
  debt_ceiling: nonnegative, target_cash_buffer_months: nonnegative.optional(),
  lines: z.array(z.discriminatedUnion("kind", [
    z.strictObject({ ...budgetLine, kind: z.literal("military_upkeep"), pay_per_personnel: nonnegative, supply_goods: moneyById.optional() }),
    z.strictObject({ ...budgetLine, kind: z.literal("public_service"), recipient_unit_ids: ids }),
    z.strictObject({ ...budgetLine, kind: z.literal("social_transfer"), max_l1_satisfaction: nonnegative.max(1), per_capita_amount: nonnegative }),
    z.strictObject({ ...budgetLine, kind: z.literal("procurement"), good_id: id, qty: nonnegative, max_price: nonnegative,
      delivery_months: count, to_reserve: z.boolean().optional() }),
    z.strictObject({ ...budgetLine, kind: z.literal("public_works"), contractor_id: id, target_link_id: id.optional(),
      capacity_gain_per_unit: nonnegative.optional(), good_id: id.optional(), qty: nonnegative.optional(),
      max_price: nonnegative.optional(), wage_transfer_pop_id: id.optional(), wage_share: nonnegative.max(1).optional() }),
    z.strictObject({ ...budgetLine, kind: z.literal("local_grant"), commitment_id: id }),
  ])).max(512),
});
const effects = [
  z.strictObject({ kind: z.literal("put_node"), node }),
  z.strictObject({ kind: z.literal("edit_node"), node: id, name: words.optional(), parent: id.nullable().optional(),
    lawful: z.boolean().optional(), operational: z.boolean().optional(), jurisdiction: ids.optional(),
    seats: count.nullable().optional(), access: access.nullable().optional() }),
  z.strictObject({ kind: z.literal("put_person"), person }),
  z.strictObject({ kind: z.literal("assign"), appointment }),
  z.strictObject({ kind: z.literal("end_appointment"), appointment: id }),
  z.strictObject({ kind: z.literal("put_relation"), relation }),
  z.strictObject({ kind: z.literal("remove_relation"), relation: id }),
  z.strictObject({ kind: z.literal("put_power"), power }),
  z.strictObject({ kind: z.literal("remove_power"), power: id }),
  z.strictObject({ kind: z.literal("retire_node"), node: id, replacements: ids, dispositions: z.record(id, id.nullable()) }),
  z.strictObject({ kind: z.literal("issue_mandate"), mandate, office: id.optional() }),
  z.strictObject({ kind: z.literal("revoke_mandate"), mandate: id }),
  z.strictObject({ kind: z.literal("enact_budget"), budget: standingBudget.nullable() }),
  z.strictObject({ kind: z.literal("set_tax_code"), tax_code: z.strictObject({
    treasury_id: id, corporate_profit_tax: nonnegative.max(1), wealth_tax_rate: nonnegative.max(1).optional(),
    inventory_tax_rate: nonnegative.max(1).optional(), sales_tax_by_good: moneyById.optional(), sales_tax_by_tier: moneyById.optional(),
  }) }),
] as const;
export const governmentStepSchema = z.strictObject({ kind: z.literal("record_step"), case_id: id, step: id,
  mode: z.enum(["vote", "waive"]), votes: z.array(z.strictObject({
    office: id, person: id, choice: z.enum(["yes", "no", "abstain"]),
  })).max(1024) });
const governmentOperation = z.discriminatedUnion("kind", [
  ...effects,
  z.strictObject({ kind: z.literal("put_template"), template: z.strictObject({
    id, version: count, label: words, nodes: z.array(node).min(1).max(512),
  }) }),
  z.strictObject({ kind: z.literal("use_template"), template: id, version: count }),
  z.strictObject({ kind: z.literal("set_legacy_seats"), seats: ids }),
  z.strictObject({ kind: z.literal("put_procedure"), procedure }),
  z.strictObject({ kind: z.literal("open_case"), id, office: id, person: id, title: words, procedure: id,
    jurisdiction: ids.optional(), effects: z.array(z.discriminatedUnion("kind", effects)).min(1).max(256) }),
  governmentStepSchema,
]);
export const governmentChangeSchema = z.strictObject({ country: id, date, evidence, reason: words,
  mode: z.enum(["initialize", "correction", "procedure", "enact"]), case_id: id.optional(),
  operations: z.array(governmentOperation).max(512), political: z.array(politicalActionSchema).min(1).max(512).optional(),
}).refine(change => change.operations.length > 0 || change.political !== undefined, { path: ["operations"] });
