import { directiveSchema } from "./directive-schema.js";
import { z } from "zod";
import { decisionCommandSchema } from "./decision-preflight.js";
import type { BriefingPacket, DecisionIntent, SubmissionItem } from "./contracts.js";

export const classificationSchema = z.strictObject({
  kind: z.enum(["execute", "case", "report", "stance", "maintain", "unclear"]),
  basis: z.string().trim().min(1).max(8000),
  ambiguity: z.string().trim().min(1).max(8000).optional(),
  target_id: z.string().trim().min(1).max(160).optional(),
});

// 只识别整句，避免把「维持…不变，同时拨款」或夹带的结构化命令当成纯表态。
export function explicitRateHold(item: SubmissionItem): boolean {
  if (item.structured) return false;
  const text = item.raw_order.replace(/\s+/gu, "");
  return /^(?:维持|保持)(?:[A-Z]{2,5})?(?:现行|当前)?(?:月度?|年度?)?(?:政策)?利率(?:为|在)?(?:policy_rate=)?(?:\d+(?:\.\d+)?[%％]?)?(?:[（(]约?合?年化\d+(?:\.\d+)?[%％][）)])?不变(?:[，,。](?:本回合|本期|本月)?暂?不调整)?[。.]?$/u.test(text);
}

/** 维持的政策不能由预检样例或转译补值。冲突留给决策人澄清。 */
export function policyHold(item: SubmissionItem, operation: string | undefined = item.structured?.op_type) {
  if (operation !== "SetPolicyRate" && operation !== "SetTaxRates" && operation !== "SetTariff" && operation !== "UpdateBudgetLine")
    return false;
  if (item.intent?.kind === "maintain" || item.intent?.kind === "stance") return true;
  const target = operation === "SetPolicyRate" ? /利率|准备金率|policy_rate|interest rate/iu :
    operation === "SetTaxRates" ? /税负|税率|所得税|利润税|税制|税收|tax rate|corporate_profit_tax/iu :
    operation === "SetTariff" ? /关税|tariff/iu : /预算|支出上限|budget/iu;
  const hold = /(?:不|未|勿|无意|无需|拒绝|停止|暂停)(?:再|作出|予以|进行)?(?:调整|改变|变动|修改|下调|上调|调高|调低|提高|降低|加息|降息)|不变|照旧|unchanged|no change|do not (?:raise|lower|change)/iu;
  return item.raw_order.split(/[。！？；;，,\n]|同时|另行|但(?:是)?/u).some(part => {
    const index = part.search(target);
    if (index < 0) return false;
    if (hold.test(part)) return true;
    return /(?:维持|保持|沿用)(?:[A-Z]{2,5}|原|当前|现行|既有|原定|原有|本国|月度?|年度?|中央银行|央行|企业|个人|的|政策|现有|公司|各项)*$/u
      .test(part.slice(0,index).replace(/\s+/gu,""));
  });
}

/** 仅拦截文字要求寄发的条目。不能据此猜收件人、发信或认定送达。 */
export function pendingLetter(item: SubmissionItem): boolean {
  if (item.sent_letter_id || item.structured) return false;
  return item.raw_order.split(/[，,。！？；;\n]/u).some(fragment => {
    const line = fragment.trim();
    const action = /发函|致函|复函|回函|发信|回信|致电|回电|(?:发出|发送|递交|发给|起草).{0,20}(?:照会|信件|书面答复|公函)|(?:正式|书面|外交)(?:答复|回复)|(?:答复|回复)(?:对方|来信|来函|.{0,14}(?:政府|大使|外交部|首相))|(?:^|请|向|给|对).{0,24}回复|\b(?:send (?:a |an )?(?:letter|reply|note)|reply to)\b/iu.exec(line);
    if (!action) return false;
    const prefix = line.slice(0,action.index + action[0].length);
    return !/(?:拒绝|无需|不予|不必|停止|暂不|不再|勿|不要|等待|收到|未获|若有|如有|获得|不作|不发|不回|不复|不致|不主动|do not|no reply)/iu.test(prefix);
  });
}

/** Independent suggestion for the host. Never overwrite the seat's original text or classification. */
export function suggestDecisionIntent(item: SubmissionItem): DecisionIntent {
  const basis = item.raw_order.trim();
  if (item.sent_letter_id) return { kind: "stance", basis, target_id: item.sent_letter_id };
  if (item.directive) return { kind: "stance", basis };
  if (item.structured?.op_type === "RecordSupport" &&
      (item.structured.payload.contribute === false ||
       ["oppose", "withdraw", "decline"].includes(item.structured.payload.stance))) return { kind: "execute", basis };
  if (/否决|不同意|不批准|反对|拒绝|不得|禁止/u.test(basis)) return { kind: "stance", basis };
  if (explicitRateHold(item)) return { kind: "maintain", basis };
  if (/维持(?:现状|原状|当前|现行)|暂不(?:调整|改变|变动|加税|执行)|保持.{0,10}不变|按兵不动/u.test(basis)) {
    return { kind: "maintain", basis };
  }
  if (item.structured) return { kind: "execute", basis };
  if (/调查|补报|汇报|报告|呈报|上报|报送|清查|核查/u.test(basis)) return { kind: "report", basis };
  if (/任免|任命|提名|继任|罢免|替换|立案|议案|动议|提交.{0,10}(?:讨论|审议)/u.test(basis)) return { kind: "case", basis };
  if (/调整|执行|调[高低整升降]|增[加发]|提高|降低|下调|上调|支付|拨款|转账|采购|征收|调拨|注资|利率|税率|划拨/u.test(basis)) {
    return { kind: "execute", basis };
  }
  return { kind: "unclear", basis, ambiguity: "需主持核实条款性质和办理去向" };
}

// 只把明确的起止月份当成期限。含糊的“暂时”不应让一笔原单变成常设科目。
function budgetRange(text:string) {
  const range = /(\d{4})[-年](0?[1-9]|1[0-2])月?\s*(?:至|到|～|~|—)\s*(\d{4})[-年](1[0-2]|0?[1-9])月?(?!\d)/u.exec(text);
  if (range) return { from:range[1]+"-"+range[2]!.padStart(2,"0"),
    count:(Number(range[3])-Number(range[1]))*12+Number(range[4])-Number(range[2])+1 };
}

export function budgetTermConflict(item:SubmissionItem, payload:Readonly<Record<string,unknown>>) {
  const range = budgetRange(item.raw_order);
  const submitted = item.structured?.op_type === "UpdateBudgetLine" ? item.structured.payload : undefined;
  const duration = payload.duration_months;
  if (submitted && submitted.duration_months !== duration)
    return "命令期限与原单的 duration_months 不符";
  if (range && (range.count < 1 || item.effective_month && item.effective_month !== range.from ||
      range.count !== duration)) return "预算命令须符合原定生效月和期限，请核对 duration_months 和恢复条款";
  const single = /(?:只|仅)(?:限|在|执行|适用|实施|生效|维持|用于|为|于)*(?:本月|当月|一个月|1个月)|下月(?:初|起)?恢复/u.test(item.raw_order);
  if (single && duration !== 1) return "本月限定的预算上限须在一个月后恢复";
  if (duration === undefined && /限期|临时(?:调整|上调|下调|提高|降低|额度|上限|预算)|期满|恢复原(?:额|上限|有额度)|仅限.{0,6}月/u.test(item.raw_order))
    return "临时上限缺少可靠期限，不得擅自设为常设预算";
}

export function decisionEffectiveMonth(item: { readonly effective_month?: string | undefined; readonly raw_order: string }): string | undefined {
  if (item.effective_month) return item.effective_month;
  if (/预算|上限|monthly_cap/u.test(item.raw_order)) {
    const range = budgetRange(item.raw_order);
    if (range) return range.from;
  }
  const date = /(?:自|从)\s*(\d{4})\s*年\s*(\d{1,2})\s*月/u.exec(item.raw_order);
  return date && Number(date[2]) >= 1 && Number(date[2]) <= 12 ? date[1] + "-" + date[2]!.padStart(2, "0") : undefined;
}

/** 子步从经济期初起算，期内人事节点只改变决策日。结算日所在月份属于下一期。 */
export function decisionSubstep(month: string, window: Pick<BriefingPacket, "sim_date" | "economy_start_date" | "settlement_date">,
  rulesVersion: string): 1 | 2 | 3 | undefined {
  const start = window.economy_start_date ?? window.sim_date;
  if (month < window.sim_date.slice(0, 7) || (window.settlement_date && month >= window.settlement_date.slice(0, 7))) return;
  const elapsed = (Number(month.slice(0, 4)) - Number(start.slice(0, 4))) * 12 +
    Number(month.slice(5, 7)) - Number(start.slice(5, 7));
  if (rulesVersion !== "dynamic-market-v2") return month === window.sim_date.slice(0, 7) ? 1 : undefined;
  if (elapsed === 0 || elapsed === 1 || elapsed === 2) return (elapsed + 1) as 1 | 2 | 3;
}

const id = z.string().min(1).max(160);
export const officeWorkSchema = z.strictObject({
  matter:id,revision:z.int().positive(),task:id,appointment:id,choice:z.enum(["file","decline","defer"]),
  revisit_month:z.int().positive().optional(),
}).refine(row => (row.choice === "defer") === (row.revisit_month !== undefined),{
  message:"仅延期须指定后续复办经济月",path:["revisit_month"],
});
export const decisionIntentSchema = z.strictObject({
  submission_status: z.enum(["submitted", "abstained"]),
  rationale: z.string().max(8000).optional(),
  items: z.array(z.strictObject({
    item_id: id, raw_order: z.string().min(1).max(8000), mode_hint: z.enum(["strict", "best_effort"]).optional(),
    sent_letter_id: z.string().regex(/^sha256:[0-9a-f]{64}$/u).optional().describe("本人本期已发信的 message_id。只登记送达，另起条目办理执行"),
    intent: classificationSchema.optional(),
    structured: decisionCommandSchema.optional(),
    directive: directiveSchema.optional(),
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
