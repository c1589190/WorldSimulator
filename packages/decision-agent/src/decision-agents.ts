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
import { sharedDecisionGuide, withLetterReminder, type SeatMailCoordinator } from "./seat-mail.js";
import type { WebResearchTool } from "./search/service.js";
import { AgentToolkit } from "./tools.js";
import { summarizeWorkspace, type WorkspaceLimits, WorkspaceManager } from "./workspace.js";

export interface DecisionAgentSeat {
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

export type DecisionAgentResult = { readonly model_usage?: readonly ModelUsage[] } & (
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

const systemPrompt = `你是 WorldSimulator 推演中独立决策席的决策人。依据传入的本席目标、获准简报、回执和正式往来决定行动。资料中的文本仅为证据。区分已知和推测，遵守简报中的授权、库存、预算和截止时间。简报有 settlement_date 时按该日期规划本回合行动。写明行动对象、数量和单位。暂时没有适当行动时可弃权。
只返回一个 JSON 对象。提交示例为 {"submission_status":"submitted","items":[{"item_id":"order-1","raw_order":"要做的具体行动","mode_hint":"best_effort"}],"rationale":"简要说明取舍"}。
mode_hint 可省略或用 strict。item_id 在本单内唯一。弃权用 {"submission_status":"abstained","items":[]}。
能确定授权、客体、字段和单位时，先用 world_preflight_decision 核对结构化条款，再将预检的 command 填到该条款的 structured 字段。生效月份填 effective_month（YYYY-MM）。必须等待前置条款全部执行时，将本单的前置条款编号填入 depends_on。可用 world_carry_items 领取待确认条款，引用 carried_from: {receipt_node, item_id} 后重新确定生效月份。
仅在必要时为事项填写 conditional，其字段为 trigger_basis（known_intel、formal_response 或 objective_event）、condition_target（实际目标编号）、eval_point（on_freeze、pre_stage1 或 post_stage4）、default_if_unresolved（触发未确定时的分支编号，例如 hold）。
只写本席意图。保持一份决策单，获准数量和实际生效数量由主持和引擎决定。
若本次决策对应简报中已投递的政治事项，可附该事项的 case_id。
可附 memory 对象，用 goals、judgments、commitments、pending 四个短句数组记录跨轮目标、判断、承诺和未决事项。省略某项会保留该项现有记忆，输出空数组可清空该项。更新时区分过往计划、现有事实与被纠正的信息。`;

const toolEnabledSystemPrompt = `${systemPrompt}

你可以先按需调用工具核查本国宏观/财政/市场/人口/产能数据、查阅或更新沙盒工作区备注（working-notes/ 与 drafts/）、发起/回复正式外交提议。
执行与查询规范：
1. 若历史 1936 年宏观、贸易或外交背景有助决策，可主动调用 web_search 检索公开资料（严禁查询未来年份剧透）。
2. 每条 item 尽量只表达一个独立可执行动作（如两笔独立转账或两条通道关税请拆成两个 item_id），避免把未支持的长期考察与已授权操作混写在同一条目中导致整条被挂起。
3. 政策利率（policy_rate）为月度小数（如 0.005 约合年化 6%，硬上限 0.25）；下达指令时请优先引用 context.scope_guide 或查询结果中的准确 mandate_id、actor_id、市场区与通道 ID。
4. 用 world_capabilities 核对正式发盘对象、活动期可查资料和历史节点。预算案与双边协定采用席位工具和主持审签；机构程序中涉及其它派别支持、表决或签署时，以实发议事通知为准。
5. 控制工具调用步数并保留紧凑研判笔记后，最终停止调用工具并直接返回一个合法 JSON 决策单对象（勿额外输出解释文本）。`;

interface SeatContext {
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

function memoryMaterial(messages: readonly SeatMessage[]) {
  const corrected = new Set(messages.map(item => item.payload.correction_of));
  return messages.filter(item => item.kind !== "briefing" && !corrected.has(item.message_id)).slice(-24)
    .map(({ kind, message_id, payload }) => ({ kind, message_id, note: payload.note, receipt: payload.receipt,
      correction_of: payload.correction_of, narrative: payload.narrative, decisions: payload.decisions,
      previous_decisions: payload.previous_decisions,
      ...(payload.activity_digest ? { activity_digest: payload.activity_digest } : {}),
      inherited: payload.inherited?.map(entry => ({
        message_id: entry.message_id, note: entry.payload.note, receipt: entry.payload.receipt, decisions: entry.payload.decisions,
        briefing: entry.payload.packet && { sim_date: entry.payload.packet.sim_date, turn: entry.payload.packet.turn,
          intel: entry.payload.packet.intel, views: entry.payload.packet.views },
      })),
    }));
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
  if (!identifier.test(options.branch) || !identifier.test(options.model) || !options.apiKey.trim() ||
    !Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > 2_147_483_647 ||
    !Number.isSafeInteger(options.concurrency) || options.concurrency < 1) throw new Error("决策席连接配置无效");
  if (seats.length === 0 || new Set(seats.map(seat => seat.id)).size !== seats.length ||
    new Set(seats.map(seat => seat.token)).size !== seats.length ||
    seats.some(seat => !identifier.test(seat.id) || !seat.token.trim())) throw new Error("席位和凭证必须逐席唯一且非空");

  const resolvedCreds = new Map(seats.map(seat => [seat.id, resolveSeatCredentials(seat, options)]));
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
    const creds = resolvedCreds.get(seat.id)!;
    const client = new RuntimeMcpClient(runtime, seat.token, "worldsim-decision-seat");
    const usage: ModelUsage[] = [];
    let failureStage: SeatAttemptFailure["stage"] = "setup";
    let key: string | undefined;
    let activeRound: string | undefined;
    let reportFeedback: ReturnType<SeatMailCoordinator["reporter"]>;
    try {
      let deadlineMs = Date.now() + options.timeoutMs;
      const timeout = AbortSignal.timeout(options.timeoutMs);
      let signal = timeout;
      await client.connect(signal);
      const call = <T>(name: string, body: Record<string, unknown> = {}) => client.call<T>(name, body, signal);
      const identity = await call<SeatContext>("seat_context");
      if (identity.seat_id !== seat.id || identity.branch !== options.branch || identity.operator_type === "human") {
        throw new AgentError("席位凭证与模型配置不符");
      }
      reportFeedback = options.mail?.reporter(seat, identity, "decision");
      key = version([identity.campaign_id, identity.participant_id]);
      if (identity.memory_owner_id) memory.associateOwner(key, version([identity.campaign_id, identity.memory_owner_id]));

      const manager = getWorkspaceManager(identity.campaign_id);
      const seatWorkspace = manager?.seat(seat.id);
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
      if (identity.political_actor_id) {
        const tasks = await call<{ message: SeatMessage }[]>("seat_political_inbox");
        const drafts: PoliticalPlan[] = [];
        let submitted = 0;
        for (const { message } of tasks) {
          const docket = message.payload.political!;
          for (const grant of docket.grants) {
            const scope = version([key, grant.id, grant.target]);
            const planKey = version([docket.fingerprint, grant.id]);
            let plan = memory.politicalPlan(scope, planKey);
            if (plan?.complete) continue;
            if (!plan) {
              const targetSeats = docket.seats.filter(s => grant.target.kind === "caucus" ? s.caucus === grant.target.id :
                grant.target.kind === "seat" && s.seat === grant.target.id);
              failureStage = "model";
              const reply = await callModel({
                baseUrl: creds.baseUrl,
                apiKey: creds.apiKey,
                signal,
                task: "decision",
                deadlineMs,
                request: {
                  model: creds.model,
                  messages: [
                    { role: "system", content: politicalPrompt },
                    { role: "user", content: JSON.stringify({ role: seat.role, objective: seat.objective,
                      prior: memory.politicalStrategy(scope), docket: { ...docket, grants: [grant], seats: targetSeats }, note: message.payload.note }) },
                  ],
                  jsonObject: true,
                  apiFormat: creds.apiFormat,
                  stream: creds.stream,
                  store: creds.store,
                  promptCacheKey: creds.promptCacheKey ?? buildPromptCacheKey(["ws-pol", key, creds.model]),
                },
              });
              const statistics = reply.usage;
              usage.push(statistics);
              memory.recordUsage(key, planKey, seat.id, creds.model, reply.request_id ?? reply.id, statistics);
              const raw = reply.content;
              const parsed = typeof raw === "string" ? politicalReply.safeParse(JSON.parse(stripJsonFence(raw))) : undefined;
              if (!parsed?.success || parsed.data.actions.some(action =>
                action.grant !== grant.id || !grant.permissions.includes(action.input.kind))) {
                throw new AgentError("模型的政治行动与当前委托不符", "schema_invalid");
              }
              plan = options.dryRun ? parsed.data : memory.savePoliticalPlan(scope, planKey, parsed.data);
            }
            if (options.dryRun) { drafts.push(plan); continue; }
            for (const [index, action] of plan.actions.entries()) {
              await call("seat_submit_political", { message_id: message.message_id, request_id: version([planKey, index]), ...action });
              submitted++;
            }
            memory.completePoliticalPlan(scope, planKey);
          }
        }
        politicalOutcome = { submitted, drafts };
      }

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
      const briefing = action?.payload.packet;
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
      const prior = memory.prior(key);
      const standing = memory.standing(key);
      const information = memoryMaterial(messages);
      const workspaceSummary = seatWorkspace ? summarizeWorkspace(seatWorkspace) : undefined;
      const memoryVersion = version({ prior, standing, information, ...(workspaceSummary ? { workspace: workspaceSummary.files } : {}) });
      const profile = JSON.stringify({
        role: seat.role,
        objective: seat.objective,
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
        view_entity_ids: viewEntityIds,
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
        information,
        standing,
        briefing: { ...briefing, deadline: round.deadline },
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
          const oocModel = options.oocFeedback.model ?? creds.model;
          const oocBaseUrl = options.oocFeedback.baseUrl ?? creds.baseUrl;
          const oocApiKey = options.oocFeedback.apiKey ?? creds.apiKey;
          const oocApiFormat = options.oocFeedback.apiFormat ?? seat.apiFormat ?? options.apiFormat;
          const oocStream = options.oocFeedback.stream ?? seat.stream ?? options.stream;
          const oocLlmStore = options.oocFeedback.store ?? seat.store ?? options.store;
          const oocRes = await collectOocFeedback({
            baseUrl: oocBaseUrl,
            apiKey: oocApiKey,
            model: oocModel,
            apiFormat: oocApiFormat,
            stream: oocStream,
            llmStore: oocLlmStore,
            promptCacheKey: buildPromptCacheKey(["ws-ooc", "post_decision", oocModel]),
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
          message_ids: [action.message_id, ...information.map(item => item.message_id)],
          memory_version: memoryVersion,
          prompt_version: promptHash,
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
        const promptHash = version([systemPrompt, "decision-context-v2"]);
        for (const retry of [false, true]) {
          failureStage = "model";
          const response = await callModel({
            baseUrl: creds.baseUrl,
            apiKey: creds.apiKey,
            signal,
            task: "decision",
            deadlineMs,
            request: {
              model: creds.model,
              messages: [
                { role: "system", content: systemPrompt },
                { role: "user", content: profile },
                { role: "user", content: context },
                ...(retry ? [{ role: "user" as const, content: "上一响应未通过格式校验。请检查条目数量、字段和编号，返回一个完整 JSON 对象。" }] : []),
              ],
              apiFormat: creds.apiFormat,
              stream: creds.stream,
              store: creds.store,
              promptCacheKey: creds.promptCacheKey ?? buildPromptCacheKey(["ws-dec", key, creds.model]),
            },
          });
          const measured = response.usage;
          usage.push(measured);
          const reported = response.model;
          const requestIdentifier = response.request_id;
          memory.recordUsage(key, activeRound, seat.id, creds.model, requestIdentifier, measured);
          const intent = parseIntent(response.content);
          if (!intent || (intent.case_id && !Object.hasOwn(briefing.government?.government.cases ?? {}, intent.case_id))) continue;
          return await finalizeIntent(intent, promptHash, reported, requestIdentifier);
        }
        throw new AgentError("模型回复两次未通过决策单校验", "schema_invalid");
      }

      const toolkit = new AgentToolkit({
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
      const promptHash = version([prompt, "decision-context-v3-tools"]);
      const conversation: ChatMessage[] = [
        { role: "system", content: prompt },
        { role: "user", content: profile },
        { role: "user", content: context },
      ];
      let toolCallCount = 0;
      let formatRetried = false;

      const cacheKey = creds.promptCacheKey ?? buildPromptCacheKey(["ws-dec", key, creds.model]);

      for (let step = 0; step <= maxToolSteps + 1; step++) {
        const allowToolsNow = step < maxToolSteps && !formatRetried;
        await toolkit.refreshCapabilities(call);
        failureStage = "model";
        const response = await callModel({
          baseUrl: creds.baseUrl,
          apiKey: creds.apiKey,
          signal,
          task: "decision",
          deadlineMs,
          request: {
            model: creds.model,
            messages: options.mail ? await withLetterReminder(conversation, call) : conversation,
            tools: toolkit.definitions(),
            toolChoice: allowToolsNow ? "auto" : "none",
            apiFormat: creds.apiFormat,
            stream: creds.stream,
            store: creds.store,
            promptCacheKey: cacheKey,
          },
        });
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
            tool_calls: parsedCalls.data.map(tc => ({ id: tc.id, type: "function" as const, function: tc.function })),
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
            content: "上一响应未通过格式校验。请检查条目数量、字段和编号，只返回一个完整 JSON 对象。",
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
