import { observeSeatModel, seatRequest, type SeatMetricSink } from "./seat-metrics.js";
import { compactToolHistory, decisionBriefing, type DecisionInputProfile, type ModelHistory } from "./model-context.js";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type {
  BriefingPacket,
  DecisionModelSource,
  DecisionSubmission,
  FormalOffer,
  RoundStatus,
  SeatMessage,
  SeatAttemptFailure,
} from "@worldsim/runtime";
import { politicalInputSchema } from "@worldsim/runtime";
import { decisionIntentSchema } from "@worldsim/runtime/decision-intent";
import { RuntimeMcpClient, runtimeMcpUrl } from "@worldsim/runtime/seat-client";
import {
  AgentError,
  buildPromptCacheKey,
  callModel,
  endpointForFormat,
  identifier,
  modelEndpoint,
  modelFailure,
  modelUsage,
  requestModel,
  resolveApiFormat,
  resolveSeatCredentials,
  resolveStream,
  responsesEndpoint,
  stripJsonFence,
  type ChatCompletionReply,
  type LlmApiFormat,
  type LlmCallRequest,
  type LlmCallResult,
  type LlmMessage,
  type LlmToolDefinition,
  type ResolvedLlmApiFormat,
} from "./llm-client.js";
import { describeAttemptFailure } from "./attempt-failure.js";
import { DecisionMemory, type DecisionMemoryNote, type ModelUsage, type PoliticalPlan } from "./memory.js";
import { collectOocFeedback, OocFeedbackStore } from "./ooc-feedback.js";
import { sharedDecisionGuide, type SeatMailCoordinator } from "./seat-mail.js";
import { seatProcedure } from "./project-skills.js";
import type { WebResearchTool } from "./search/service.js";
import { AgentToolkit } from "./tools.js";
import { summarizeWorkspace, type WorkspaceLimits, WorkspaceManager } from "./workspace.js";

export interface DecisionAgentSeat {
  readonly regional?: boolean;
  readonly id: string;
  readonly token: string;
  readonly role?: string | undefined;
  readonly objective?: string | undefined;
  readonly model?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly apiKey?: string | undefined;
  readonly apiKeyEnv?: string | undefined;
  readonly apiFormat?: LlmApiFormat | undefined;
  readonly stream?: boolean | undefined;
  readonly store?: boolean | undefined;
  readonly country?: string | undefined;
  readonly office?: string | undefined;
}

export interface OocFeedbackOptions {
  readonly enabled: boolean;
  readonly filePath?: string | undefined;
  readonly model?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly apiKey?: string | undefined;
  readonly apiFormat?: LlmApiFormat | undefined;
  readonly stream?: boolean | undefined;
  readonly store?: boolean | undefined;
  readonly deferUntilSettlement?: boolean | undefined;
}

export interface DiplomacyCounterparty {
  readonly seat_id: string;
  readonly country?: string | undefined;
  readonly role?: string | undefined;
}

export interface DecisionAgentOptions {
  readonly politicalAdjudication?: boolean | undefined;
  /** 主持确认的本分支席位规程，只取已签发的席位部分。 */
  readonly seatSkill?: import("./project-skills.js").ArchivedSkill | undefined;
  /** 仅处理这个已实发的事项，不检查或提交行政单。 */
  readonly politicalAgendaId?: string | undefined;
  readonly runtime: string;
  readonly branch: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly apiFormat?: LlmApiFormat | undefined;
  readonly stream?: boolean | undefined;
  readonly store?: boolean | undefined;
  readonly timeoutMs: number;
  readonly concurrency: number;
  readonly dryRun?: boolean | undefined;
  readonly memoryPath?: string | undefined;
  readonly enableTools?: boolean | undefined;
  readonly inputProfile?: DecisionInputProfile | undefined;
  readonly recordMetric?: SeatMetricSink | undefined;
  readonly maxToolSteps?: number | undefined;
  readonly workspaceBaseDir?: string | undefined;
  readonly workspaceLimits?: WorkspaceLimits | undefined;
  readonly webResearch?: WebResearchTool | undefined;
  readonly oocFeedback?: OocFeedbackOptions | undefined;
  readonly gmManagedCountries?: readonly string[] | undefined;
  readonly diplomacyCounterparties?: readonly DiplomacyCounterparty[] | undefined;
  readonly mail?: SeatMailCoordinator | undefined;
}

export interface PoliticalOutcomeSummary {
  readonly submitted: number;
  readonly drafts: readonly PoliticalPlan[];
}

export type DecisionAgentResult = { readonly model_usage?: readonly ModelUsage[]; readonly skill_uses?: DecisionModelSource["skill_uses"] } & (
  | { readonly seat: string; readonly status: "skipped"; readonly reason: "submitted" | "closed" }
  | { readonly seat: string; readonly status: "political"; readonly submitted: number; readonly drafts: readonly PoliticalPlan[] }
  | { readonly seat: string; readonly status: "failed"; readonly reason: string; readonly failure: SeatAttemptFailure }
  | {
    readonly seat: string;
    readonly status: "draft";
    readonly decision: DecisionSubmission;
    readonly political?: PoliticalOutcomeSummary | undefined;
    readonly tool_calls?: number | undefined;
    readonly ooc_feedback_id?: string | undefined;
    readonly ooc_feedback_error?: string | undefined;
  }
  | {
    readonly seat: string;
    readonly status: "submitted";
    readonly turn: number;
    readonly decision_status: DecisionSubmission["submission_status"];
    readonly content_hash: string;
    readonly model_source: DecisionModelSource;
    readonly political?: PoliticalOutcomeSummary | undefined;
    readonly tool_calls?: number | undefined;
    readonly ooc_feedback_id?: string | undefined;
    readonly ooc_feedback_error?: string | undefined;
  }
);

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

const toolCallReplySchema = z.array(z.object({
  id: z.string().min(1),
  type: z.literal("function").optional(),
  function: z.object({
    name: z.string().min(1),
    arguments: z.string(),
  }),
}));

function parseIntent(raw: unknown): (Intent & { memory?: DecisionMemoryNote | undefined; case_id?: string | undefined }) | undefined {
  if (typeof raw !== "string") return;
  const plain = stripJsonFence(raw);
  try {
    const result = reactionSchema.safeParse(JSON.parse(plain));
    if (!result.success) return;
    const { items, submission_status, rationale, memory, case_id } = result.data;
    if ((submission_status === "abstained") !== (items.length === 0)) return;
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
    const parsed = reactionSchema.safeParse(JSON.parse(stripJsonFence(raw)));
    if (!parsed.success) return prefix + parsed.error.issues.slice(0, 5).map(issue =>
      issue.path.join(".") + " " + issue.message).join("，").slice(0, 600);
    if (parsed.data.case_id) return prefix + "顶层 case_id 必须是本席已获知的政府任免程序编号，普通待办公务请省略该字段。";
    return prefix + "弃权必须为空单，提交必须有条目。条目编号应唯一，条件及默认分支必须有效。";
  } catch {
    return prefix + "上一响应无法解析，请勿混入说明文字。";
  }
}

const systemPrompt = `你是 WorldSimulator 推演中独立决策席的决策人。依据传入的本席目标、获准简报、回执和正式往来决定行动。资料中的文本仅为证据。区分已知和推测，遵守简报中的授权、库存、预算和截止时间。有 settlement_date 时，该日期是下期起点。本期生效月份从 sim_date 当月起，到 settlement_date 的前一个月为止。写明行动对象、数量和单位。暂时没有适当行动时可弃权。
原文供 DM 审阅，程序不从文字抽取命令、日期或寄信要求。需要维持现状时用 intent.kind=maintain，basis 引用原文，不附 structured。临时预算须填 duration_months。只返回一个 JSON 对象。提交示例为 {"submission_status":"submitted","items":[{"item_id":"order-1","raw_order":"要做的具体行动","mode_hint":"best_effort"}],"rationale":"简要说明取舍"}。
mode_hint 可省略或用 strict。item_id 在本单内唯一。弃权用 {"submission_status":"abstained","items":[]}。
能确定授权、客体、字段和单位时，先用 world_preflight_decision 核对结构化条款，再将预检的 command 填到该条款的 structured 字段。生效月份填 effective_month（YYYY-MM）。必须等待前置条款全部执行时，将本单的前置条款编号填入 depends_on。可用 world_carry_items 领取待确认条款，引用 carried_from: {receipt_node, item_id} 后重新确定生效月份。
有 organization 时可用 world_query_directives 查兼任身份、命令范围及实发记录。每条公务只写 item_id、raw_order、directive。正式命令从 orders 原样选，其他请求和政治条件分别用 kind=request 或 negotiation，actor 从 actors 选，recipient 从 contacts 选，observers 可列抄告人。对实收事项填 kind=response，actor 取 respond_as，带 directive_id，choice 可选 accept、object、refuse、unable。获抄告人用 kind=reaction，actor 取 react_as，choice 可选 wait、support、oppose、report。接受不代行付款或其他制度程序。
仅在必要时为事项填写 conditional，其字段为 trigger_basis（known_intel、formal_response 或 objective_event）、condition_target（实际目标编号）、eval_point（on_freeze、pre_stage1 或 post_stage4）、default_if_unresolved（触发未确定时的分支编号，例如 hold）。
只写本席意图。保持一份决策单，获准数量和实际生效数量由主持和引擎决定。
顶层 case_id 仅限 government.government.cases 内的任免程序编号。跟进待办公务时省略顶层 case_id，可用 item.intent.target_id 标记公务编号。
可附 memory 对象，用 goals、judgments、commitments、pending 四个短句数组记录跨轮目标、判断、承诺和未决事项。省略某项会保留该项现有记忆，输出空数组可清空该项。更新时区分过往计划、现有事实与被纠正的信息。`;

const toolEnabledSystemPrompt = `${systemPrompt}

你可以先按需调用工具核查本国宏观/财政/市场/人口/产能数据、查阅或更新沙盒工作区备注（working-notes/ 与 drafts/）、发起/回复正式外交提议。
执行与查询规范：
1. 若历史 1936 年宏观、贸易或外交背景有助决策，可主动调用 web_search 检索公开资料（严禁查询未来年份剧透）。
2. 每条 item 尽量只表达一个独立可执行动作（如两笔独立转账或两条通道关税请拆成两个 item_id），避免把未支持的长期考察与已授权操作混写在同一条目中导致整条被挂起。
3. 政策利率（policy_rate）为月度小数（如 0.005 约合年化 6%，硬上限 0.25）；下达指令时请优先引用 context.scope_guide 或查询结果中的准确 mandate_id、actor_id、市场区与通道 ID。
4. 用 world_capabilities 核对正式发盘对象、活动期可查资料和历史节点。预算案与双边协定采用席位工具和主持审签；机构程序中涉及其它派别支持、表决或签署时，以实发议事通知为准。
5. 控制工具调用步数并保留紧凑研判笔记后，最终停止调用工具并直接返回一个合法 JSON 决策单对象（勿额外输出解释文本）。`;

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

export async function runDecisionAgents(
  options: DecisionAgentOptions,
  seats: readonly DecisionAgentSeat[],
): Promise<DecisionAgentResult[]> {
  const runtime = runtimeMcpUrl(options.runtime);
  modelEndpoint(options.baseUrl);
  if (options.politicalAgendaId !== undefined && !identifier.test(options.politicalAgendaId)) throw new Error("议事编号无效");
  if (!identifier.test(options.branch) || !identifier.test(options.model) || !options.apiKey.trim() ||
    !Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > 2_147_483_647 ||
    !Number.isSafeInteger(options.concurrency) || options.concurrency < 1) throw new Error("决策席连接配置无效");
  if (seats.length === 0 || new Set(seats.map(seat => seat.id)).size !== seats.length ||
    new Set(seats.map(seat => seat.token)).size !== seats.length ||
    seats.some(seat => !identifier.test(seat.id) || !seat.token.trim())) throw new Error("席位和凭证必须逐席唯一且非空");

  const resolvedCreds = new Map(seats.map(seat => [seat.id, resolveSeatCredentials(seat, options)]));
  const inputProfile = options.inputProfile ?? "compact";
  const toolsEnabled = options.enableTools ?? Boolean(options.workspaceBaseDir || options.webResearch);
  const maxToolSteps = Math.max(1, Math.min(options.maxToolSteps ?? 12, 30));

  const memory = new DecisionMemory(options.memoryPath ?? ".local/decision-agent.sqlite");
  const workspaceManagers = new Map<string, WorkspaceManager>();
  const oocStores = new Map<string, OocFeedbackStore>();

  function getWorkspaceManager(campaignId: string): WorkspaceManager | undefined {
    if (!options.workspaceBaseDir) return undefined;
    let manager = workspaceManagers.get(campaignId);
    if (!manager) {
      manager = new WorkspaceManager({
        baseDir: options.workspaceBaseDir,
        campaignId,
        limits: options.workspaceLimits,
      });
      workspaceManagers.set(campaignId, manager);
    }
    return manager;
  }

  function getOocStore(manager?: WorkspaceManager): OocFeedbackStore | undefined {
    if (!options.oocFeedback?.enabled) return undefined;
    const filePath = options.oocFeedback.filePath ??
      (manager ? join(manager.oocFeedbackDir, "ooc-feedback.jsonl") : ".local/ooc-feedback.jsonl");
    let store = oocStores.get(filePath);
    if (!store) {
      store = new OocFeedbackStore(filePath);
      oocStores.set(filePath, store);
    }
    return store;
  }

  async function runSeat(seat: DecisionAgentSeat): Promise<DecisionAgentResult> {
    const attemptStarted = performance.now();
    const creds = resolvedCreds.get(seat.id)!;
    const client = new RuntimeMcpClient(runtime, seat.token, "worldsim-decision-seat");
    const usage: ModelUsage[] = [];
    let failureStage: SeatAttemptFailure["stage"] = "setup";
    let key: string | undefined;
    let activeRound: string | undefined;
    const attemptOrigin = () => options.politicalAgendaId
      ? { seat: seat.id, phase: "political" as const, phase_id: options.politicalAgendaId }
      : { seat: seat.id, phase: "decision" as const, phase_id: activeRound };
    let reportFeedback: ReturnType<SeatMailCoordinator["reporter"]>;
    try {
      let deadlineMs = Date.now() + options.timeoutMs;
      const timeout = AbortSignal.timeout(options.timeoutMs);
      let signal = timeout;
      await client.connect(signal);
      const call = <T>(name: string, body: Record<string, unknown> = {}) => seatRequest<T>(client, name, body, signal, options.recordMetric,
        attemptOrigin());
      const identity = await call<SeatContext>("seat_context");
      if (identity.seat_id !== seat.id || identity.branch !== options.branch || identity.operator_type === "human") {
        throw new AgentError("席位凭证与模型配置不符");
      }
      reportFeedback = options.mail?.reporter(seat, identity, "decision");
      key = version([identity.campaign_id, identity.participant_id]);
      if (identity.memory_owner_id) memory.associateOwner(key, version([identity.campaign_id, identity.memory_owner_id]));

      const manager = getWorkspaceManager(identity.campaign_id);
      const seatWorkspace = manager?.seat(seat.id, options.politicalAdjudication ? identity.participant_id : undefined);
      if (seatWorkspace) {
        seatWorkspace.syncCharter({
          seat_id: seat.id,
          role: seat.role,
          objective: seat.objective,
          country: seat.country,
          office: seat.office,
        });
        if (options.mail) seatWorkspace.syncSharedGuide(sharedDecisionGuide);
      }

      const incoming = await call<SeatMessage[]>("seat_list_messages", { after: memory.cursor(key) });
      memory.receive(key, incoming);
      for (const item of incoming) {
        if (seatWorkspace) seatWorkspace.syncInboxMessage(item);
        await call("seat_mark_message_read", { message_id: item.message_id });
      }

      let politicalOutcome: PoliticalOutcomeSummary | undefined;
      const agendaId = options.politicalAgendaId;
      if (identity.political_actor_id && (agendaId || !options.politicalAdjudication)) {
        const tasks = await call<{ message: SeatMessage; submissions: { record: { grant: string } }[] }[]>("seat_political_inbox");
        const drafts: PoliticalPlan[] = [];
        const skillUses: NonNullable<DecisionModelSource["skill_uses"]>[number][] = [];
        let submitted = 0;
        for (const { message, submissions } of tasks) {
          const docket = message.payload.political!;
          if (agendaId && docket.id !== agendaId) continue;
          for (const grant of docket.grants) {
            const scope = version([key, grant.id, grant.target]);
            const planKey = version(options.politicalAdjudication
              ? [key, docket.id, docket.fingerprint, grant.id, ...(options.mail ? [message.message_id] : [])] : [docket.fingerprint, grant.id]);
            let plan = memory.politicalPlan(scope, planKey);
            if (plan?.complete) continue;
            // 本地计划可续交剩余动作。只有服务端已收原单时，不另请模型改写同一委托。
            if (agendaId && !plan && submissions.some(row => row.record.grant === grant.id)) continue;
            if (!plan) {
              const targetSeats = docket.seats.filter(s => grant.target.kind === "caucus" ? s.caucus === grant.target.id :
                grant.target.kind === "seat" && s.seat === grant.target.id);
              const procedure = options.politicalAdjudication ? seatProcedure(seat, "political", options.seatSkill) : undefined;
              failureStage = "model";
              const mail = agendaId && !options.dryRun ? options.mail : undefined;
              const tools = mail ? new AgentToolkit({ branch: options.branch, seatId: seat.id, mode: "political",
                answerDeadlineMs: Math.min(mail.deadline, deadlineMs - Math.min(30000, options.timeoutMs / 2)),
                roundId: mail.phaseId, mailEnabled: true, dryRun: false, callMcp: call }) : undefined;
              const prompt = mail ? politicalPrompt + "\n" + sharedDecisionGuide +
                "\n签署前可先联络或调查。此阶段 world_ask_gm 后会短暂等候主持，未获回音可自行决定。最终只返回政治行动 JSON。" : politicalPrompt;
              const conversation: LlmMessage[] = [
                { role: "system", content: procedure?.prompt(prompt) ?? prompt },
                { role: "user", content: JSON.stringify({ current_person:identity.current_person,role: seat.role, objective: seat.objective, charter: procedure?.charter,
                  prior: memory.politicalStrategy(scope), docket: { ...docket, grants: [grant], seats: targetSeats }, note: message.payload.note }) },
              ];
              const limit = tools ? maxToolSteps : 0;
              let reply: LlmCallResult;
              let parsed: ReturnType<typeof politicalReply.safeParse>;
              let repairing = false;
              const format = '只返回 {"actions":[{"grant":"' + grant.id +
                '","input":{"kind":"允许的动作"}}]}。动作仅限 ' + grant.permissions.join("、") +
                '。propose 和 amend 必须在 input 内加 text，sign 的 input 只有 kind。可交空 actions。不要附加其他字段。';
              for (let step = 0; ; step++) {
                const allow = !repairing && step < limit;
                if (tools && !allow && !repairing) conversation.push({ role: "user", content: format });
                let inbox: Awaited<ReturnType<SeatMailCoordinator["modelInbox"]>> | undefined;
                reply = await callModel({
                  baseUrl: creds.baseUrl, apiKey: creds.apiKey, signal, task: "decision",
                  observeInput: procedure?.observeInput,
                  observe: observeSeatModel(options.recordMetric, { seat: seat.id, phase: "political", phase_id: docket.id }, step),
                  deadlineMs: Math.min(deadlineMs, mail?.deadline ?? deadlineMs),
                  beforeSend: async () => {
                    inbox = await mail?.modelInbox(seat.id, conversation, call);
                    return inbox?.messages ?? conversation;
                  },
                  request: {
                    model: creds.model, messages: conversation, jsonObject: !allow,
                    ...(allow ? { tools: tools!.definitions(), toolChoice: "auto" } : {}),
                    apiFormat: creds.apiFormat, stream: creds.stream, store: creds.store,
                    promptCacheKey: creds.promptCacheKey ?? buildPromptCacheKey(["ws-pol", key, creds.model]),
                  },
                });
                if (reply.content?.trim() || reply.tool_calls?.length) await inbox?.confirm();
                usage.push(reply.usage);
                memory.recordUsage(key, planKey, seat.id, creds.model, reply.request_id ?? reply.id, reply.usage);
                if (!reply.tool_calls?.length) {
                  let data: unknown;
                  try { data = JSON.parse(stripJsonFence(reply.content ?? "")); } catch { /* 进入同一次纠错 */ }
                  parsed = politicalReply.safeParse(data);
                  if (parsed.success && parsed.data.actions.every(action =>
                    action.grant === grant.id && grant.permissions.includes(action.input.kind))) break;
                  if (!mail || repairing) throw new AgentError("模型的政治行动与当前委托不符", "schema_invalid");
                  repairing = true;
                  const issues = parsed.success ? "委托或动作越权" :
                    parsed.error.issues.map(i => i.path.join(".") + " " + i.message).join("，").slice(0, 500);
                  if (reply.content) conversation.push({ role: "assistant", content: reply.content });
                  conversation.push({ role: "user", content: "原单尚未受理。请保留原意，仅修正格式。" + issues + "。" + format });
                  continue;
                }
                if (!allow || !tools || !mail) throw new AgentError("政治议事工具步骤已用完", "schema_invalid");
                conversation.push({ role: "assistant", content: reply.content, tool_calls: reply.tool_calls });
                const questions: string[] = [];
                for (const tc of reply.tool_calls) {
                  const outcome = await tools.execute(tc.function.name, tc.function.arguments, signal);
                  conversation.push({ role: "tool", tool_call_id: tc.id, content: outcome.output });
                  if (tc.function.name === "world_ask_gm" && outcome.ok) {
                    const result = JSON.parse(outcome.output).result;
                    if (result?.question_id && !result.wait_finished && !result.answers?.length) questions.push(result.question_id);
                  }
                }
                const until = Math.min(Date.now() + 45000, mail.deadline, deadlineMs - Math.min(30000, options.timeoutMs / 2));
                for (const question_id of questions) {
                  const timeout_ms = Math.floor(until - Date.now());
                  if (timeout_ms > 0) await call("seat_wait_gm", { phase_id: mail.phaseId, question_id, timeout_ms });
                }
              }
              const candidate = procedure ? { ...parsed.data, model_source: {
                requested_model: creds.model, message_ids: [message.message_id],
                ...(reply.request_id ? { request_id: reply.request_id } : {}),
                ...procedure.evidence(reply.request_id),
              } } : parsed.data;
              plan = options.dryRun ? candidate : memory.savePoliticalPlan(scope, planKey, candidate);
            }
            if (plan.model_source?.skill_uses) skillUses.push(...plan.model_source.skill_uses);
            if (options.dryRun) { drafts.push(plan); continue; }
            for (const [index, action] of plan.actions.entries()) {
              failureStage = "submit";
              await call("seat_submit_political", { message_id: message.message_id, request_id: version([planKey, index]),
                ...(plan.model_source ? { model_source: plan.model_source } : {}), ...action });
              submitted++;
            }
            memory.completePoliticalPlan(scope, planKey);
          }
        }
        if (agendaId) return { seat: seat.id, status: "political", submitted, drafts,
          ...(usage.length ? { model_usage: usage } : {}), ...(skillUses.length ? { skill_uses: skillUses } : {}) };
        politicalOutcome = { submitted, drafts };
      }
      if (agendaId) return { seat: seat.id, status: "skipped", reason: "closed" };

      for (const pending of memory.unsettled(key)) {
        const accepted = await call<{ submission_id: string; content_hash: string } | null>("seat_get_submission",
          { round_id: pending.round_id! });
        if (accepted?.submission_id === pending.submission_id) memory.confirm(key, pending.round_id!, accepted.content_hash);
      }

      const { round } = await call<RoundStatus>("round_status", { branch: options.branch });
      const canJoinEconomicRound = Boolean(
        round?.round_id &&
        !round.frozen &&
        Date.parse(round.deadline) > Date.now() &&
        round.states.length === 1 &&
        round.states[0]?.seat_id === seat.id &&
        round.states[0].status === "pending",
      );

      if (politicalOutcome && !canJoinEconomicRound) {
        return {
          seat: seat.id,
          status: "political",
          submitted: politicalOutcome.submitted,
          drafts: politicalOutcome.drafts,
          ...(usage.length ? { model_usage: usage } : {}),
        };
      }

      if (!round?.round_id) return { seat: seat.id, status: "skipped", reason: "closed" };
      activeRound = round.round_id;
      const staged = memory.prepared(key, activeRound);
      if (round.frozen || Date.parse(round.deadline) <= Date.now()) {
        return { seat: seat.id, status: "skipped", reason: "closed" };
      }
      if (round.states.length !== 1 || round.states[0]?.seat_id !== seat.id) throw new AgentError("席位凭证与配置不符");
      if (round.states[0].status !== "pending") return { seat: seat.id, status: "skipped", reason: "submitted" };

      const messages = memory.messages(key);
      const action = [...messages].reverse().find(item => item.kind === "briefing" && item.round_id === activeRound);
      const briefing = action ? await call<BriefingPacket>("seat_get_briefing") : undefined;
      if (!action || !briefing || briefing.round_id !== activeRound || briefing.base_node_hash !== round.base_node_hash) {
        throw new AgentError("席位简报与当前收单锚点不符");
      }

      if (seatWorkspace) {
        seatWorkspace.snapshotBranchState(briefing.base_node_hash);
      }

      deadlineMs = Math.min(deadlineMs, Date.parse(round.deadline));
      signal = AbortSignal.any([
        timeout,
        AbortSignal.timeout(Math.min(2_147_483_647, Math.max(0, Date.parse(round.deadline) - Date.now()))),
      ]);
      const offers = await call<FormalOffer[]>("seat_list_offers");
      const archive = memory.prior(key);
      const prior = inputProfile === "compact" && toolsEnabled ? archive.slice(-3).map(row => ({
        ...row, rationale: row.rationale?.slice(0, 480),
        choices: row.choices.map(item => ({ item_id: item.item_id, raw_order: item.raw_order.slice(0, 260),
          effective_month: item.effective_month })),
      })) : archive;
      const standing = memory.standing(key);
      const information = await call<ModelHistory>("seat_model_history", {
        reference: toolsEnabled && inputProfile === "reference", include_facts: !toolsEnabled,
      });
      const workspaceSummary = seatWorkspace ? summarizeWorkspace(seatWorkspace) : undefined;
      const memoryVersion = version({ prior, standing, information, ...(workspaceSummary ? { workspace: workspaceSummary.files } : {}) });
      const procedure = options.politicalAdjudication ? seatProcedure(seat, "decision", options.seatSkill) : undefined;
      const profile = JSON.stringify({
        current_person: identity.current_person,
        role: seat.role,
        objective: seat.objective,
        charter: procedure?.charter,
        ...(seat.country ? { country: seat.country } : {}),
        ...(seat.office ? { office: seat.office } : {}),
      });
      const allowedViews = [
        ...Object.keys(briefing.views),
        ...(briefing.intel.length > 0 ? ["intel"] : []),
        ...(briefing.map ? ["map"] : []),
      ];
      const viewEntityIds = Object.fromEntries(
        Object.entries(briefing.views).map(([viewName, rows]) => [
          viewName,
          (rows ?? [])
            .map(entry => (entry && typeof entry === "object" && "id" in entry ? String((entry as { id: unknown }).id) : ""))
            .filter(Boolean)
            .slice(0, 80),
        ]),
      );
      const diplomacyCounterparties = (options.diplomacyCounterparties ?? seats.map(other => ({
        seat_id: other.id,
        ...(other.country ? { country: other.country } : {}),
        ...(other.role ? { role: other.role } : {}),
      }))).filter(other => other.seat_id !== seat.id);
      const tariffMandates = (briefing.views.mandates ?? [])
        .flatMap(entry => {
          const val = entry?.value && typeof entry.value === "object"
            ? (entry.value as Record<string, unknown>)
            : (entry as unknown as Record<string, unknown>);
          if (val?.action !== "set_tariff") return [];
          const targetRef = typeof val.target === "string"
            ? val.target
            : (typeof val.target_ref === "string" ? val.target_ref : "");
          const [fromZone, toZone] = targetRef.split("->");
          const dstCountry = toZone ? toZone.split("-")[0] : (seat.country ?? "");
          return [{
            mandate_id: typeof val.id === "string" ? val.id : entry.id,
            target_ref: targetRef,
            direction: fromZone && toZone
              ? `${dstCountry} import tariff on goods entering from ${fromZone} to ${toZone} (supports ad_valorem_rate e.g. 0.05 = 5%, optional goods map, or unit_tariff)`
              : `Import tariff on corridor ${targetRef} (supports ad_valorem_rate e.g. 0.05 = 5%, optional goods map, or unit_tariff)`,
          }];
        });
      const scopeGuide = {
        allowed_views: allowedViews,
        ...(inputProfile === "reference" ? { view_entity_ids: viewEntityIds } : {}),
        diplomacy_counterparties: diplomacyCounterparties,
        ...(tariffMandates.length > 0 ? { tariff_mandates: tariffMandates } : {}),
        units_meta: {
          policy_rate_basis: "monthly_decimal (0.005 ≈ 6% APR, max 0.25)",
          satisfaction_scale: "0..1",
          fx_direction: "USD_per_local",
        },
        ...(options.gmManagedCountries?.length ? { gm_managed_countries: options.gmManagedCountries } : {}),
      };
      const contextObj: Record<string, unknown> = {
        prior,
        information: [...information.messages, ...information.receipts.map(({ message_id, ...receipt }) => ({ message_id, receipt }))],
        carry_items: information.carry,
        standing,
        briefing: decisionBriefing({ ...briefing, deadline: round.deadline }, inputProfile, toolsEnabled),
        offers,
        scope_guide: scopeGuide,
        ...(workspaceSummary ? { workspace: workspaceSummary } : {}),
      };
      const context = JSON.stringify(contextObj);

      const maybeCollectOoc = async (
        decision: DecisionSubmission,
        toolErrors?: readonly { readonly tool: string; readonly error: string }[],
      ): Promise<{ readonly feedbackId?: string; readonly feedbackError?: string }> => {
        const oocStore = getOocStore(manager);
        if (!oocStore || !options.oocFeedback?.enabled) return {};
        const feedbackContext = {
          campaign_id: identity.campaign_id,
          participant_id: identity.participant_id,
          seat_id: seat.id,
          country: seat.country,
          role: seat.role,
          round_id: activeRound!,
          sim_date: briefing.sim_date,
          stage: "post_decision" as const,
          decision,
          tool_errors: toolErrors,
        };
        try {
          if (options.oocFeedback.deferUntilSettlement && !options.dryRun) {
            oocStore.defer(feedbackContext);
            return {};
          }
          const feedback = resolveSeatCredentials({ id: seat.id, ...options.oocFeedback }, creds);
          const oocRes = await collectOocFeedback({
            observe: observeSeatModel(options.recordMetric, { seat: seat.id, phase: "feedback", phase_id: activeRound }, 0),
            baseUrl: feedback.baseUrl,
            apiKey: feedback.apiKey,
            model: feedback.model,
            apiFormat: feedback.apiFormat,
            stream: feedback.stream,
            llmStore: feedback.store,
            promptCacheKey: buildPromptCacheKey(["ws-ooc", "post_decision", feedback.model]),
            timeoutMs: Math.min(options.timeoutMs, 180_000),
            signal,
            store: oocStore,
            context: feedbackContext,
          });
          usage.push(oocRes.usage);
          return { feedbackId: oocRes.record.feedback_id };
        } catch (err) {
          return {
            feedbackError: err instanceof Error ? err.message.slice(0, 200) : "OOC 反馈采集失败",
          };
        }
      };

      const submit = async (
        decision: DecisionSubmission,
        toolCallsCount?: number,
        toolErrors?: readonly { readonly tool: string; readonly error: string }[],
      ): Promise<DecisionAgentResult> => {
        failureStage = "submit";
        const { content_hash } = await call<{ content_hash: string }>("seat_submit_decision", { decision });
        memory.confirm(key!, activeRound!, content_hash);
        options.mail?.releaseSeat(seat.id);
        const ooc = await maybeCollectOoc(decision, toolErrors);
        return {
          seat: seat.id,
          status: "submitted",
          turn: decision.turn,
          decision_status: decision.submission_status,
          content_hash,
          model_source: decision.model_source!,
          ...(decision.model_source?.skill_uses ? { skill_uses: decision.model_source.skill_uses } : {}),
          ...(politicalOutcome ? { political: politicalOutcome } : {}),
          ...(toolCallsCount !== undefined ? { tool_calls: toolCallsCount } : {}),
          ...(ooc.feedbackId !== undefined ? { ooc_feedback_id: ooc.feedbackId } : {}),
          ...(ooc.feedbackError !== undefined ? { ooc_feedback_error: ooc.feedbackError } : {}),
          ...(usage.length ? { model_usage: usage } : {}),
        };
      };

      if (staged && !options.dryRun) return await submit(staged);

      const finalizeIntent = async (
        intent: Intent & { memory?: DecisionMemoryNote | undefined; case_id?: string | undefined },
        promptHash: string,
        reported: unknown,
        requestIdentifier: string | undefined,
        toolCallsCount?: number,
        toolErrors?: readonly { readonly tool: string; readonly error: string }[],
      ): Promise<DecisionAgentResult> => {
        const model_source: DecisionModelSource = {
          requested_model: creds.model,
          message_ids: [...new Set([action.message_id, ...information.messages.map(item => item.delivery_message_id),
            ...information.receipts.map(item => item.delivery_message_id)])],
          memory_version: memoryVersion,
          ...(procedure?.evidence(requestIdentifier) ?? { prompt_version: promptHash }),
          ...(typeof reported === "string" && identifier.test(reported) ? { reported_model: reported } : {}),
          ...(requestIdentifier === undefined ? {} : { request_id: requestIdentifier }),
        };
        const submission_id = "agent/" + createHash("sha256").update(JSON.stringify([briefing.briefing_id, seat.id])).digest("hex");
        const { memory: notesData, case_id, ...order } = intent;
        const decision: DecisionSubmission = {
          ...order,
          round_id: activeRound!,
          model_source,
          submission_id,
          seat_id: seat.id,
          branch: briefing.branch,
          turn: briefing.turn,
          base_node_hash: briefing.base_node_hash,
          ...(briefing.political_identity ? { political_identity: { ...briefing.political_identity, ...(case_id ? { case_id } : {}) } } : {}),
        };
        if (options.dryRun) {
          const ooc = await maybeCollectOoc(decision, toolErrors);
          return {
            seat: seat.id,
            status: "draft",
            decision,
            ...(model_source.skill_uses ? { skill_uses: model_source.skill_uses } : {}),
            ...(politicalOutcome ? { political: politicalOutcome } : {}),
            ...(toolCallsCount !== undefined ? { tool_calls: toolCallsCount } : {}),
            ...(ooc.feedbackId !== undefined ? { ooc_feedback_id: ooc.feedbackId } : {}),
            ...(ooc.feedbackError !== undefined ? { ooc_feedback_error: ooc.feedbackError } : {}),
            model_usage: usage,
          };
        }
        return await submit(memory.prepare(key!, activeRound!, decision, notesData), toolCallsCount, toolErrors);
      };

      if (!toolsEnabled) {
        const promptHash = version([systemPrompt, "decision-context-v4", inputProfile, "no-tools"]);
        const conversation: ChatMessage[] = [
          { role: "system", content: procedure?.prompt(systemPrompt + "\n" + intentGuide) ?? systemPrompt },
          { role: "user", content: profile },
          { role: "user", content: context },
        ];
        for (const retry of [false, true]) {

          let inbox: Awaited<ReturnType<SeatMailCoordinator["modelInbox"]>> | undefined;
          failureStage = "model";
          const response = await callModel({
            baseUrl: creds.baseUrl,
            apiKey: creds.apiKey,
            signal,
            beforeSend: options.mail ? async () => {
              inbox = await options.mail?.modelInbox(seat.id, conversation, call);
              return inbox?.messages ?? conversation;
            } : undefined,
            task: "decision",
            observeInput: procedure?.observeInput,
            observe: observeSeatModel(options.recordMetric, { seat: seat.id, phase: "decision", phase_id: activeRound }, Number(retry)),
            deadlineMs,
            request: {
              model: creds.model,
              messages: conversation,
              apiFormat: creds.apiFormat,
              stream: creds.stream,
              store: creds.store,
              promptCacheKey: creds.promptCacheKey ?? buildPromptCacheKey(["ws-dec", key, creds.model, inputProfile]),
            },
          });
          if (response.content?.trim() || response.tool_calls?.length) await inbox?.confirm();
          const measured = response.usage;
          usage.push(measured);
          const reported = response.model;
          const requestIdentifier = response.request_id;
          memory.recordUsage(key, activeRound, seat.id, creds.model, requestIdentifier, measured);
          const intent = parseIntent(response.content);
          if (!intent || (intent.case_id && !Object.hasOwn(briefing.government?.government.cases ?? {}, intent.case_id))) {
            if (!retry) {
              if (response.content?.trim()) conversation.push({ role: "assistant", content: response.content });
              conversation.push({ role: "user", content: correctionHint(response.content) });
            }
            continue;
          }
          return await finalizeIntent(intent, promptHash, reported, requestIdentifier);
        }
        throw new AgentError("模型回复两次未通过决策单校验", "schema_invalid");
      }

      const toolkit = new AgentToolkit({
        answerDeadlineMs: deadlineMs - Math.min(30000, options.timeoutMs / 2),
        branch: options.branch,
        seatId: seat.id,
        roundId: activeRound,
        simDate: briefing.sim_date,
        dryRun: Boolean(options.dryRun),
        callMcp: call,
        mailEnabled: Boolean(options.mail),
        reportFeedback,
        workspace: seatWorkspace,
        webResearch: options.webResearch,
        scopedHints: {
          allowedViews,
          viewEntityIds,
          counterpartySeatIds: diplomacyCounterparties.map(p => p.seat_id),
          gmManagedCountries: options.gmManagedCountries,
        },
      });
      const prompt = options.mail ? toolEnabledSystemPrompt + "\n请阅读共用手册 01-shared-guide.md。\n" + sharedDecisionGuide : toolEnabledSystemPrompt;
      const promptHash = version([prompt, "decision-context-v4", inputProfile, "tools"]);
      const conversation: ChatMessage[] = [
        { role: "system", content: procedure?.prompt(prompt + "\n" + intentGuide) ?? prompt },
        { role: "user", content: profile },
        { role: "user", content: context },
      ];
      let toolCallCount = 0;
      let formatRetried = false;

      const cacheKey = creds.promptCacheKey ?? buildPromptCacheKey(["ws-dec", key, creds.model, inputProfile]);

      for (let step = 0; step <= maxToolSteps + 1; step++) {
        const allowToolsNow = step < maxToolSteps && !formatRetried;
        await toolkit.refreshCapabilities(call);
        failureStage = "model";
        let inbox: Awaited<ReturnType<SeatMailCoordinator["modelInbox"]>> | undefined;
        const beforeSend = async () => {
          inbox = await options.mail?.modelInbox(seat.id, conversation, call);
          const messages = inbox?.messages ?? conversation;
          return inputProfile === "compact" ? compactToolHistory(messages) : messages;
        };
        const response = await callModel({
          baseUrl: creds.baseUrl,
          apiKey: creds.apiKey,
          signal,
          beforeSend,
          task: "decision",
          observeInput: procedure?.observeInput,
          observe: observeSeatModel(options.recordMetric, { seat: seat.id, phase: "decision", phase_id: activeRound }, step),
          deadlineMs,
          request: {
            model: creds.model,
            messages: conversation,
            tools: toolkit.definitions(),
            toolChoice: allowToolsNow ? "auto" : "none",
            apiFormat: creds.apiFormat,
            stream: creds.stream,
            store: creds.store,
            promptCacheKey: cacheKey,
          },
        });
        if (response.content?.trim() || response.tool_calls?.length) await inbox?.confirm();
        const measured = response.usage;
        usage.push(measured);
        const reported = response.model;
        const requestIdentifier = response.request_id;
        memory.recordUsage(key, activeRound, seat.id, creds.model, requestIdentifier, measured);

        const rawToolCalls = response.tool_calls;
        const parsedCalls = allowToolsNow && Array.isArray(rawToolCalls) && rawToolCalls.length > 0
          ? toolCallReplySchema.safeParse(rawToolCalls)
          : undefined;

        if (parsedCalls?.success && parsedCalls.data.length > 0) {
          conversation.push({
            role: "assistant",
            content: typeof response.content === "string" ? response.content : null,
            tool_calls: rawToolCalls!,
          });
          for (const tc of parsedCalls.data) {
            const exec = await toolkit.execute(tc.function.name, tc.function.arguments, signal);
            if (!exec.ok) reportFeedback?.("tool/" + tc.id, { category: "tool_or_ux_friction", severity: "minor",
              title: "决策工具调用失败", detail: exec.error ?? "工具调用未成功", evidence: tc.function.name });
            toolCallCount += 1;
            conversation.push({
              role: "tool",
              tool_call_id: tc.id,
              content: exec.output,
            });
          }
          if (step + 1 === maxToolSteps) {
            conversation.push({
              role: "user",
              content: "工具调用已达本轮步数上限。请停止调用工具，直接返回一个完整的 JSON 决策单对象。",
            });
          }
          continue;
        }

        const intent = parseIntent(response.content);
        if (intent && (!intent.case_id || Object.hasOwn(briefing.government?.government.cases ?? {}, intent.case_id))) {
          return await finalizeIntent(intent, promptHash, reported, requestIdentifier, toolCallCount, toolkit.errors());
        }

        if (!formatRetried) {
          formatRetried = true;
          if (typeof response.content === "string" && response.content.trim()) {
            conversation.push({ role: "assistant", content: response.content });
          }
          conversation.push({
            role: "user",
            content: correctionHint(response.content),
          });
          continue;
        }
        throw new AgentError("模型回复两次未通过决策单校验", "schema_invalid");
      }

      throw new AgentError("模型未在限定步数内返回有效决策单", "step_exhausted");
    } catch (error) {
      const { reason, ...failure } = describeAttemptFailure(error, failureStage);
      if (key) memory.fail(key, activeRound, reason);
      reportFeedback?.("runner-failure", { category: "tool_or_ux_friction", severity: "major", title: "决策流程中断", detail: reason });
      return { seat: seat.id, status: "failed", reason, failure, ...(usage.length ? { model_usage: usage } : {}) };
    } finally {
      await client.close().catch(() => {});
      options.recordMetric?.({ kind: "seat_attempt", ...attemptOrigin(),
        duration_ms: Math.round(performance.now() - attemptStarted) });
    }
  }

  const results: DecisionAgentResult[] = [];
  let next = 0;
  async function worker() {
    while (next < seats.length) {
      const index = next++;
      const seat = seats[index]!;
      results[index] = await (options.mail ? options.mail.runSeat(seat.id, () => runSeat(seat)) : runSeat(seat));
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(options.concurrency, seats.length) }, worker));
    return results;
  } finally {
    memory.close();
    for (const manager of workspaceManagers.values()) manager.close();
  }
}

export * from "./workspace.js";
export * from "./search/index.js";
export * from "./tools.js";
export * from "./ooc-feedback.js";
export * from "./context-viewer.js";
export * from "./gm-translator.js";
export { loadProjectSkills, attachGmSkills, verifyArchivedSkills } from "./project-skills.js";
export * from "./activity-round.js";
export { SeatMailCoordinator } from "./seat-mail.js";
export * from "./llm-config.js";
export {
  AgentError,
  buildPromptCacheKey,
  callModel,
  configureModelConcurrency,
  endpointForFormat,
  modelEndpoint,
  modelFailure,
  modelUsage,
  requestModel,
  takeModelMetrics,
  resolveApiFormat,
  resolveSeatCredentials,
  resolveStream,
  responsesEndpoint,
  stripJsonFence,
  type ChatCompletionReply,
  type ChatToolCall,
  type LlmApiFormat,
  type LlmCallRequest,
  type LlmCallResult,
  type LlmMessage,
  type LlmToolDefinition,
  type ResolvedLlmApiFormat,
} from "./llm-client.js";
