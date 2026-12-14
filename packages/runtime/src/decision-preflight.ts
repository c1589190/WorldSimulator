import { z } from "zod";

const id = z.string().min(1).max(160);
const amount = z.number().nonnegative();
const rate = amount.max(1);
const amounts = z.record(id, amount);
const rates = z.record(id, rate);
const budgetKinds = ["military_upkeep", "public_service", "social_transfer", "procurement", "public_works"] as const;
const fields = {
  target_id: id,
  mandate_id: id.optional(),
  currency: id.optional(),
  unit: id.optional(),
};
const entry = <N extends string, P extends z.ZodObject>(op_type: N, payload: P) =>
  z.strictObject({ ...fields, op_type: z.literal(op_type), payload });

const draw = { commitment_id: id, request_id: id, recipient: id, purpose: id, currency: id, qty: z.number().positive() };
const count = z.int().nonnegative();
const supportEntry = <N extends string, P extends z.ZodObject>(op_type: N, payload: P) =>
  z.strictObject({ ...fields, mandate_id: id, op_type: z.literal(op_type), payload });

export const decisionCommandSchema = z.discriminatedUnion("op_type", [
  entry("SetTariff", z.strictObject({ unit_tariff: amount.optional(), ad_valorem_rate: amount.max(2).optional(),
    goods: z.record(id, amount.max(2)).optional() })),
  entry("SetPolicyRate", z.strictObject({
    policy_rate: amount.max(0.25), min_reserve_ratio: amount.lt(1).optional(),
  })),
  entry("SetTaxRates", z.strictObject({
    corporate_profit_tax: amount.max(0.8).optional(), wealth_tax_rate: amount.max(0.25).optional(), inventory_tax_rate: amount.max(0.25).optional(),
    sales_tax_by_good: z.record(id, amount.max(0.8)).optional(), sales_tax_by_tier: z.record(id, amount.max(0.8)).optional(),
  })),
  supportEntry("RecordSupport", z.strictObject({ id, issue: id, beneficiary: id, previous: id.optional(),
    contribute: z.boolean().optional().describe("是否愿意投入本议题经费和工时。声明不触发扣账"),
    responds_to: id.optional().describe("本席实发简报中其他主体对同一议题和对象的正式立场编号"),
    stance: z.enum(["support", "oppose", "neutral", "decline", "withdraw"]),
    evidence: z.string().trim().min(1).max(2048), visibility: z.enum(["public","subject","host"]),
    review_month: count, until_month: count })),
  supportEntry("ReserveCommitment", z.strictObject({ ...draw, position: id, issue: id, revocable: z.boolean(), until_month: count })),
  supportEntry("PayCommitment", z.strictObject(draw)),
  supportEntry("ReleaseCommitment", z.strictObject(draw)),
  supportEntry("RecordOutreach", z.strictObject({ id, election: id, district: id, group: id, list: id, issue: id,
    position: id.optional().describe("新名册须引用本主体明确愿意投入的正式支持编号"),
    channel: id, crew: id, work_record: id, delivery_record: id, service_record: id.optional(), payment_request: id.optional(),
    hours: count, supplied: count, contacts: count, unique: count, offset: count.optional(),
    evidence: z.string().trim().min(1).max(2048), outcome: z.enum(["delivered","failed","unverified"]) })),
  entry("TransferMoney", z.strictObject({ recipient: id, qty: amount })),
  entry("UpdateBudgetLine", z.strictObject({
    kind: z.enum(budgetKinds), monthly_cap: amount, qty: amount.optional(), max_price: amount.optional(),
    duration_months:z.int().positive().optional(),
    good_id: id.optional(), contractor_id: id.optional(), pay_per_personnel: amount.optional(), wage_share: rate.optional(),
    max_l1_satisfaction: rate.optional(), per_capita_amount: amount.optional(),
  })),
  entry("SetMarketDecree", z.strictObject({
    price_caps: z.record(id, z.number().positive()).optional(), ration_tiers: z.record(id, amounts).optional(),
    tax_code: z.strictObject({
      corporate_profit_tax: rate, wealth_tax_rate: rate.optional(), inventory_tax_rate: rate.optional(),
      sales_tax_by_good: rates.optional(), sales_tax_by_tier: rates.optional(),
    }).optional(),
  })),
  entry("TransferInventory", z.strictObject({
    recipient: id, good: id, qty: amount, from_reserve: z.boolean().optional(), to_reserve: z.boolean().optional(),
  })),
]);

export const preflightInputSchema = z.strictObject({
  base_node_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
  command: z.record(z.string(), z.unknown()),
});

export type StructuredDecisionCommand = z.output<typeof decisionCommandSchema>;

export function structuredCommandAction(command: StructuredDecisionCommand) {
  switch (command.op_type) {
    case "SetTariff": return "set_tariff";
    case "SetPolicyRate": return "set_policy_rate";
    case "SetTaxRates": return "set_tax_rates";
    case "RecordSupport": return "record_support";
    case "RecordOutreach": return "record_outreach";
    case "ReserveCommitment":
    case "PayCommitment":
    case "ReleaseCommitment": return "political_commitment";
    case "TransferMoney": return "transfer_money";
    case "UpdateBudgetLine": return "update_budget_line";
    case "SetMarketDecree": return "set_market_decree";
    case "TransferInventory":
      return command.payload.from_reserve ? "reserve_release" : command.payload.to_reserve ? "reserve_store" : "transfer_inventory";
  }
}

export function structuredFieldIssues(command: StructuredDecisionCommand): { field: string; issue: string }[] {
  if (Object.keys(command.payload).length === 0) return [{ field: "payload", issue: "至少填写一项调整" }];
  if (command.op_type !== "UpdateBudgetLine") return [];
  const { kind, pay_per_personnel, wage_share, contractor_id, per_capita_amount, max_l1_satisfaction, good_id, qty, max_price } = command.payload;
  const issues: { field: string; issue: string }[] = [];
  if (command.payload.duration_months !== undefined &&
    Object.keys(command.payload).some(k => !["kind","monthly_cap","duration_months","good_id"].includes(k)))
    issues.push({ field:"payload.duration_months",issue:"临时上限须单列，不能同时变更收款方、单价或人均标准" });
  if (pay_per_personnel !== undefined && kind !== "military_upkeep") issues.push({ field: "payload.pay_per_personnel", issue: "适用于按员额维护" });
  if ((wage_share !== undefined || contractor_id !== undefined) && kind !== "public_works") {
    issues.push({ field: "payload.kind", issue: "工资份额及承包方适用于公共工程" });
  }
  if ((per_capita_amount !== undefined || max_l1_satisfaction !== undefined) && kind !== "social_transfer") {
    issues.push({ field: "payload.kind", issue: "人均金额和适用住户阈值用于社会转移" });
  }
  if ((good_id !== undefined || qty !== undefined || max_price !== undefined) && kind !== "procurement" && kind !== "public_works") {
    issues.push({ field: "payload.kind", issue: "商品数量和限价适用于采购或公共工程" });
  }
  return issues;
}
