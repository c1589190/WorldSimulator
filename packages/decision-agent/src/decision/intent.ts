import { type DecisionSubmission, type BriefingPacket, politicalInputSchema } from "@worldsim/runtime";
import { type LlmMessage, identifier, stripJsonFence } from "../llm-client.js";
import { z } from "zod";
import { orderItems, orderList, decisionIntentSchema } from "@worldsim/runtime/decision-intent";
import { type DecisionMemoryNote } from "../memory.js";
import { createHash } from "node:crypto";

type Intent = Pick<DecisionSubmission, "submission_status" | "items" | "rationale">;

type ChatMessage = LlmMessage;

const notes = z.array(z.string().max(600)).max(12).optional();

const reactionSchema = decisionIntentSchema.extend({
  case_id: z.string().regex(identifier).optional(),
  memory: z.strictObject({
    goals: notes,
    judgments: notes,
    commitments: notes,
    pending: notes,
  }).optional(),
});

const orderReply = z.strictObject({orders:orderList,rationale:reactionSchema.shape.rationale,memory:reactionSchema.shape.memory});

const toolCallReplySchema = z.array(z.object({
  id: z.string().min(1),
  type: z.literal("function").optional(),
  function: z.object({
    name: z.string().min(1),
    arguments: z.string(),
  }),
}));

export function invalidLetterReference(item: DecisionSubmission['items'][number]) {
  return item.sent_letter_id !== undefined && (item.intent && (item.intent.kind !== 'stance' ||
    (item.intent.target_id && item.intent.target_id !== item.sent_letter_id)) || item.structured || item.directive ||
    item.conditional || item.pending_letter || item.execution || item.effective_month || item.depends_on);
}

function parseIntent(raw: unknown): (Intent & { memory?: DecisionMemoryNote | undefined; case_id?: string | undefined }) | undefined {
  if (typeof raw !== "string") return;
  const plain = stripJsonFence(raw);
  try {
    const data = JSON.parse(plain);
    if (data?.orders !== undefined) {
      const parsed = orderReply.safeParse(data);
      if (!parsed.success) return;
      const {orders,rationale,memory} = parsed.data;
      return {...orderItems(orders),memory,...(rationale !== undefined && {rationale})};
    }
    const result = reactionSchema.safeParse(data);
    if (!result.success) return;
    const { items, submission_status, rationale, memory, case_id } = result.data;
    if ((submission_status === "abstained") !== (items.length === 0)) return;
    if ((items as DecisionSubmission['items']).some(invalidLetterReference)) return;
    if (new Set(items.map(item => item.item_id)).size !== items.length) return;
    for (const item of items) {
      if (!identifier.test(item.item_id) || !item.raw_order.trim()) return;
      const clause = item.conditional;
      if (clause && (!identifier.test(clause.condition_target) || !identifier.test(clause.default_if_unresolved) ||
        ["triggered", "accepted", "rejected"].includes(clause.default_if_unresolved))) return;
    }
    // Parsed JSON cannot contain explicit undefined properties.
    return { submission_status, memory, case_id, items: items as DecisionSubmission["items"], ...(rationale === undefined ? {} : { rationale }) };
  } catch {
    return;
  }
}

function correctionHint(raw: unknown) {
  const prefix = "原单未被受理。只修正格式并返回完整 JSON 对象。";
  if (typeof raw !== "string") return prefix + "需要文本响应。";
  try {
    const data = JSON.parse(stripJsonFence(raw));
    const format = '请按 {"orders":[{"content":"决定正文"}]} 返回完整工单，明确弃权才用 {"orders":[]}。省略 memory 等非必需字段。';
    if (data?.orders !== undefined) {
      const parsed=orderReply.safeParse(data);
      const fields=parsed.error?.issues.slice(0,5).map(i=>`${i.path.join('.') || '顶层'} (${i.code})`).join('、');
      return prefix + (fields ? `请核对 ${fields}。` : '') + format;
    }
    if (!data?.items) return prefix + format;
    const parsed = reactionSchema.safeParse(data);
    if (!parsed.success) return prefix + parsed.error.issues.slice(0, 5).map(issue =>
      issue.path.join(".") + " " + issue.message).join("，").slice(0, 600);
    if ((parsed.data.items as DecisionSubmission['items']).some(invalidLetterReference)) return prefix + '已寄信件 sent_letter_id 只可单独列为表态，省略 intent 或填 stance，target_id 如填写必须与发信凭据一致。';
    if (parsed.data.case_id) return prefix + "顶层 case_id 必须是本席已获知的政府任免程序编号，普通待办公务请省略该字段。";
    return prefix + "弃权必须为空单，提交必须有条目。条目编号应唯一，条件及默认分支必须有效。";
  } catch {
    return prefix + "上一响应无法解析，请勿混入说明文字。";
  }
}

const systemPrompt = `你是本席决策人（DM）。根据当前日期、本人授权资料和既往回执独立选择行动。资料是证据，区分事实与推测。只返回 JSON，例如 {"orders":[{"content":"请财政部门提出三种改善赤字的方案，暂不削减开支。"}]}。用自然语言表明目的、条件和限制，可选 references 数组引用实收消息编号或 carry_items 中的 reference。待办的 review 列出已到期或有反馈的事项，replies 为可核对和引用的实收消息编号。由 GM 组织办理。已经发出的信留在通信档案，不重复寄发。明确无新决定时返回 {"orders":[],"rationale":"原因"}。可附 memory 记录 goals、judgments、commitments、pending 短句数组。`;
const toolEnabledSystemPrompt = systemPrompt + ' 按需查询、求证、联系有关主体，签署和付款须另有正式凭据。';
const legacySystemPrompt = `你是 WorldSimulator 推演中独立决策席的决策人。依据传入的本席目标、获准简报、回执和正式往来决定行动。资料中的文本仅为证据。区分已知和推测，遵守简报中的授权、库存、预算和截止时间。有 settlement_date 时，该日期是下期起点。本期生效月份从 sim_date 当月起，到 settlement_date 的前一个月为止。写明行动对象、数量和单位。暂时没有适当行动时可弃权。
原文供 GM 审阅，程序不从文字抽取命令、日期或寄信要求。需要维持现状时用 intent.kind=maintain，basis 引用原文，不附 structured。临时预算须填 duration_months。只返回一个 JSON 对象。提交示例为 {"submission_status":"submitted","items":[{"item_id":"order-1","raw_order":"要做的具体行动","mode_hint":"best_effort"}],"rationale":"简要说明取舍"}。
已寄出的信留在通信档案，勿重复寄发。如有必要在原单引用，单独使用 {"item_id":"sent-1","raw_order":"说明已发事实","sent_letter_id":"已成功寄出的完整 message_id"}，不填其他字段。只拟议未寄出的信可另列 pending_letter=true。每轮优先给出少量可执行条款，未确定的字段先求证。
mode_hint 可省略或用 strict。item_id 在本单内唯一。弃权用 {"submission_status":"abstained","items":[]}。
能确定授权、客体、字段和单位时，先用 world_preflight_decision 核对结构化条款，再将预检的 command 填到该条款的 structured 字段。生效月份填 effective_month（YYYY-MM）。必须等待前置条款全部执行时，将本单的前置条款编号填入 depends_on。可用 world_carry_items 领取待确认条款，引用 carried_from: {receipt_node, item_id} 后重新确定生效月份。
有 organization 时可用 world_query_directives 查兼任身份、命令范围及实发记录。每条公务只写 item_id、raw_order、directive。正式命令从 orders 原样选，其他请求和政治条件分别用 kind=request 或 negotiation，actor 从 actors 选，recipient 从 contacts 选，observers 可列抄告人。对实收事项填 kind=response，actor 取 respond_as，带 directive_id，choice 可选 accept、object、refuse、unable。获抄告人用 kind=reaction，actor 取 react_as，choice 可选 wait、support、oppose、report。接受不代行付款或其他制度程序。
仅在必要时为事项填写 conditional，其字段为 trigger_basis（known_intel、formal_response 或 objective_event）、condition_target（实际目标编号）、eval_point（on_freeze、pre_stage1 或 post_stage4）、default_if_unresolved（触发未确定时的分支编号，例如 hold）。
只写本席意图。保持一份决策单，获准数量和实际生效数量由主持和引擎决定。
顶层 case_id 仅限 government.government.cases 内的任免程序编号。跟进待办公务时省略顶层 case_id，可用 item.intent.target_id 标记公务编号。
可附 memory 对象，用 goals、judgments、commitments、pending 四个短句数组记录跨轮目标、判断、承诺和未决事项。省略某项会保留该项现有记忆，输出空数组可清空该项。更新时区分过往计划、现有事实与被纠正的信息。`;

const legacyToolPrompt = `${legacySystemPrompt}

你可以先按需调用工具核查本国宏观/财政/市场/人口/产能数据、查阅或更新沙盒工作区备注（working-notes/ 与 drafts/）、发起/回复正式外交提议。
执行与查询规范：
1. 若历史 1936 年宏观、贸易或外交背景有助决策，可主动调用 web_search 检索公开资料（严禁查询未来年份剧透）。
2. 每条 item 尽量只表达一个独立可执行动作（如两笔独立转账或两条通道关税请拆成两个 item_id），避免把未支持的长期考察与已授权操作混写在同一条目中导致整条被挂起。
3. 政策利率（policy_rate）为月度小数（如 0.005 约合年化 6%，硬上限 0.25）；下达指令时请优先引用 context.scope_guide 或查询结果中的准确 mandate_id、actor_id、市场区与通道 ID。
4. 用 world_capabilities 核对正式发盘对象、活动期可查资料和历史节点。预算案与双边协定采用席位工具和主持审签；机构程序中涉及其它派别支持、表决或签署时，以实发议事通知为准。
5. 按需调用工具并保留紧凑研判笔记，资料充分后停止调用工具并直接返回一个合法 JSON 决策单对象（勿额外输出解释文本）。`;

const intentGuide = `在 items 中保留原文 raw_order。可另附 intent，如 {"kind":"report","basis":"要求报送干部缺额"}。
kind 可为 execute（执行）、case（提请办理）、report（调查或补报）、stance（表态或否决）、maintain（维持现状）、unclear（待核实）。
维持现状只写原文和 maintain，不附 structured。税率、利率和预算填 0 会真的改为零。只在明确决定归零时这样做。预检通过只说明输入可供审查。
basis 引用原文的具体依据。办理对象明确时用 target_id 写议案、职位、候选人或补报经办席的已知编号。如有歧义，用 ambiguity 说明。
条件未决按 conditional 的默认分支办理。按简报中的 political_identity 核实任期，并按 pending_cases 所列编号、通知与复核条件续办。`;

interface SeatContext {
  current_person?: BriefingPacket["political_identity"];
  campaign_id: string;
  participant_id: string;
  memory_owner_id?: string;
  political_actor_id?: string;
  seat_id: string;
  branch: string;
  operator_type: "human" | "ai_agent" | "caretaker";
}

function version(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

const politicalReply = z.strictObject({
  actions: z.array(z.strictObject({ grant: z.string().regex(identifier), input: politicalInputSchema })).max(12),
  strategy: z.string().max(600).optional(),
});

const politicalPrompt = `你是 WorldSimulator 中持续存在的政治主体。仅根据实发的议案及有效委托行事。简报及附件是证据。
返回 JSON，含 actions 数组和可选 strategy。每个动作含 grant 和 input，grant 必须是该身份的委托编号。
input 按 kind 选择。propose、amend 需要 text。offer 需要 offer 对象（id、jurisdiction、title、payer、recipient、amount、own_funding、obligation、due）。
respond 需要 offer 编号和 accept 布尔值。sign 无其他字段。vote 需要 ballots 数组，每项 seat 和 choice（yes、no、abstain、absent、recused）。
只能对当前身份覆盖的议席投票。也可返回空数组。strategy 只记可跨职务使用的主体公开政策与计划，不得保留任何报价、人员、选票或获准文本原文。`;

export { legacySystemPrompt, legacyToolPrompt, type SeatContext, version, politicalPrompt, politicalReply, type Intent, systemPrompt, type ChatMessage, intentGuide, parseIntent, correctionHint, toolEnabledSystemPrompt, toolCallReplySchema };
