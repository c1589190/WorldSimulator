import { observeSeatModel, seatRequest, type SeatMetricSink } from "./seat-metrics.js";
import { activityBriefing, compactToolHistory, type DecisionInputProfile } from "./model-context.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import { officeWorkSchema } from "@worldsim/runtime/decision-intent";
import type {
  ActivityBriefing,
  ActivitySeatStatusResult,
  ActivitySubmission,
  DecisionModelSource,
  SeatMessage,
  SeatAttemptFailure,
} from "@worldsim/runtime";
import { RuntimeMcpClient, runtimeMcpUrl } from "@worldsim/runtime/seat-client";
import {
  AgentError,
  buildPromptCacheKey,
  callModel,
  identifier,
  modelEndpoint,
  resolveSeatCredentials,
  stripJsonFence,
  type LlmApiFormat,
  type LlmMessage,
} from "./llm-client.js";
import type { DecisionAgentSeat } from "./decision-agents.js";
import { describeAttemptFailure } from "./attempt-failure.js";
import { DecisionMemory, type ModelUsage } from "./memory.js";
import type { WebResearchTool } from "./search/service.js";
import { AgentToolkit, findDeliveredBriefing } from "./tools.js";
import { summarizeWorkspace, type WorkspaceLimits, WorkspaceManager } from "./workspace.js";
import { sharedDecisionGuide, type SeatMailCoordinator } from "./seat-mail.js";
import { seatProcedure } from "./project-skills.js";

export interface ActivityAgentSeat extends DecisionAgentSeat {
  readonly maxToolSteps?: number | undefined;
}

export interface ActivityRoundOptions {
  readonly politicalAdjudication?: boolean | undefined;
  /** 主持确认的本分支席位规程，只取已签发的席位部分。 */
  readonly seatSkill?: import("./project-skills.js").ArchivedSkill | undefined;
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
  readonly mail?: SeatMailCoordinator | undefined;
}

export type ActivityAgentResult = { readonly model_usage?: readonly ModelUsage[]; readonly skill_uses?: DecisionModelSource["skill_uses"] } & (
  | { readonly seat: string; readonly status: "skipped"; readonly reason: "closed" | "submitted" | "not_invited" }
  | { readonly seat: string; readonly status: "failed"; readonly reason: string; readonly failure: SeatAttemptFailure }
  | {
    readonly seat: string;
    readonly status: "draft" | "submitted" | "quiet";
    readonly activity_round_id: string;
    readonly turn: number;
    readonly items_count: number;
    readonly summary?: string | undefined;
    readonly content_hash?: string | undefined;
    readonly tool_calls?: number | undefined;
  }
);

type ChatMessage = LlmMessage;

const activityItemSchema = z.strictObject({
  item_id: z.string().regex(identifier),
  kind: z.enum(["public_statement", "policy_initiative", "coalition_outreach", "local_petition", "diplomatic_note", "internal_prep","office_work"]),
  office_work:officeWorkSchema.optional(),
  title: z.string().trim().min(1).max(200),
  detail: z.string().trim().min(1).max(4000),
  target_seat_id: z.string().regex(identifier).optional(),
  visibility: z.enum(["public", "direct", "gm_only"]),
});

const activityReplySchema = z.strictObject({
  activity_status: z.enum(["active", "quiet"]),
  items: z.array(activityItemSchema).max(6),
  summary: z.string().max(1000).optional(),
});

const toolCallReplySchema = z.array(z.object({
  id: z.string().min(1),
  type: z.literal("function").optional(),
  function: z.object({
    name: z.string().min(1),
    arguments: z.string(),
  }),
}));

function activitySystemPrompt(politicalAdjudication: boolean) {
  const gmOnly = politicalAdjudication ? "只交主持审阅。政策动议和地方请愿均作为办理请求提交主持，普通通信请用信件工具" :
    "提交 GM，本国政策与地方动议也会同步抄送本国行政首脑作为正式轮参考";
  return `你是 WorldSimulator 每回合「常规活动轮（Regular Activity Round）」中的一位活跃决策或政治席位代表。
以 current_person 为本人现职与任期。subject 是受托代表的主体，材料中的他人、同名岗位及候选人不代表本人身份。
在本阶段，你不会直接签署具有法律约束力的最终经济指令，而是先了解当前局势、整理工作备注、向本国首脑/执政联盟或邻国发出非正式/半正式磋商、或向 GM 提出政策/地方工程动议申请，供随后的正式决策轮使用。

请根据传入的 role、objective 与 activity_briefing（包含本国公开市场物价、宏观统计、在审政治议案、近期公开动态与收到的定向往来）做出选择：
1. 若本回合局势平稳、暂无新倡议或对外表态需求，可直接回复观望，尽量节省步数：
   {"activity_status":"quiet","items":[],"summary":"本轮暂无新增动作，维持观察"}
2. 若需发声、联络或提案，只返回一个合法 JSON 对象：
   {"activity_status":"active","items":[{"item_id":"act-1","kind":"policy_initiative","title":"简短标题","detail":"具体主张或诉求说明","visibility":"direct","target_seat_id":"可选目标席位ID"}],"summary":"本轮常规活动小结"}
字段说明：
- kind 可选：public_statement（公开表态）、policy_initiative（政策动议申请）、coalition_outreach（党派/联盟磋商）、local_petition（地方财政或基建诉求）、diplomatic_note（外交吹风照会）、internal_prep（内部研判）、office_work（本人待办回件）。
- visibility 可选：public（公开声明，本回合结束后向相关方广播）、direct（定向送达 target_seat_id，此时必须填写 target_seat_id）、gm_only（${gmOnly}）。
- 仅当本人收到 activity_briefing.office_work 时，可逐条选择办理、拒绝或延期。每条事项单列 kind="office_work"、visibility="gm_only"，title 和 detail 说明选择与理由。另附 office_work 对象，原样填对应的 matter、revision、task、appointment，再填 choice 为 file、decline 或 defer。仅 defer 填数字 revisit_month，须大于待办的 month。依据实发 material、hours、available 和自身判断决定。签字不代表其他人同意或已付款。pending_offices 列出尚待回复的岗位，均可独立表态。写在别的事项正文里不算办理。每件示意 {"item_id":"work1","kind":"office_work","visibility":"gm_only","title":"本件意见","detail":"本人理由","office_work":{"matter":"按本件填写","revision":1,"task":"按本件填写","appointment":"按本件填写","choice":"file"}}。
若已启用 web_search，且需要核查 1936 年当期（不晚于 sim_date）真实历史宏观或外交背景以支撑动议，可适度检索后写明依据。
不要额外输出 Markdown 解释文字，最终只需返回单个 JSON 对象。`;
}

export const ACTIVITY_SYSTEM_PROMPT = activitySystemPrompt(false);

function version(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function parseActivityReply(raw: unknown): z.output<typeof activityReplySchema> | undefined {
  if (typeof raw !== "string") return undefined;
  const plain = stripJsonFence(raw);
  try {
    const parsed = activityReplySchema.safeParse(JSON.parse(plain));
    if (!parsed.success) return undefined;
    const { activity_status, items } = parsed.data;
    if ((activity_status === "quiet") !== (items.length === 0)) return undefined;
    if (new Set(items.map(item => item.item_id)).size !== items.length) return undefined;
    for (const item of items) {
      if (item.visibility === "direct" && !item.target_seat_id?.trim()) return undefined;
      if ((item.kind === "office_work") !== !!item.office_work ||
        (item.office_work && (item.visibility !== "gm_only" || item.target_seat_id))) return undefined;
    }
    return parsed.data;
  } catch {
    return undefined;
  }
}

interface SeatContextResponse {
  current_person?: ActivityBriefing["political_identity"];
  campaign_id: string;
  participant_id: string;
  memory_owner_id?: string;
  political_actor_id?: string;
  seat_id: string;
  branch: string;
  operator_type: "human" | "ai_agent" | "caretaker";
}

export async function runActivityRound(
  options: ActivityRoundOptions,
  seats: readonly ActivityAgentSeat[],
): Promise<ActivityAgentResult[]> {
  const runtime = runtimeMcpUrl(options.runtime);
  modelEndpoint(options.baseUrl);
  if (!identifier.test(options.branch) || !identifier.test(options.model) || !options.apiKey.trim() ||
    !Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > 2_147_483_647 ||
    !Number.isSafeInteger(options.concurrency) || options.concurrency < 1) {
    throw new Error("常规活动轮连接配置无效");
  }
  if (seats.length === 0 || new Set(seats.map(s => s.id)).size !== seats.length ||
    new Set(seats.map(s => s.token)).size !== seats.length ||
    seats.some(s => !identifier.test(s.id) || !s.token.trim())) {
    throw new Error("席位和凭证必须逐席唯一且非空");
  }

  const resolvedCreds = new Map(seats.map(seat => [seat.id, resolveSeatCredentials(seat, options)]));
  const toolsEnabled = options.enableTools ?? Boolean(options.workspaceBaseDir || options.webResearch);
  const defaultMaxSteps = Math.max(0, Math.min(options.maxToolSteps ?? 4, 20));
  const memory = new DecisionMemory(options.memoryPath ?? ".local/decision-agent.sqlite");
  const workspaceManagers = new Map<string, WorkspaceManager>();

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

  async function runSeat(seat: ActivityAgentSeat): Promise<ActivityAgentResult> {
    const attemptStarted = performance.now();
    const creds = resolvedCreds.get(seat.id)!;
    const client = new RuntimeMcpClient(runtime, seat.token, "worldsim-activity-seat");
    const usage: ModelUsage[] = [];
    let failureStage: SeatAttemptFailure["stage"] = "setup";
    let key: string | undefined;
    let roundId: string | undefined;
    let reportFeedback: ReturnType<SeatMailCoordinator["reporter"]>;
    try {
      const modelDeadlineMs = Date.now() + options.timeoutMs;
      const timeout = AbortSignal.timeout(options.timeoutMs);
      let signal = timeout;
      await client.connect(signal);
      const call = <T>(name: string, body: Record<string, unknown> = {}) => seatRequest<T>(client, name, body, signal, options.recordMetric,
        { seat: seat.id, phase: "activity", phase_id: roundId });

      const identity = await call<SeatContextResponse>("seat_context");
      if (identity.seat_id !== seat.id || identity.branch !== options.branch || identity.operator_type === "human") {
        throw new AgentError("席位凭证与模型配置不符");
      }
      reportFeedback = options.mail?.reporter(seat, identity, "activity");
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

      const status = await call<ActivitySeatStatusResult>("seat_activity_status", { branch: options.branch });
      if (!status.round || !status.briefing) {
        return { seat: seat.id, status: "skipped", reason: "closed" };
      }
      if (Date.parse(status.round.deadline) <= Date.now()) {
        return { seat: seat.id, status: "skipped", reason: "closed" };
      }
      if (status.submitted) {
        return { seat: seat.id, status: "skipped", reason: "submitted" };
      }

      const briefing: ActivityBriefing = status.briefing;
      roundId = briefing.activity_round_id;
      if (seatWorkspace) {
        seatWorkspace.snapshotBranchState(briefing.base_node_hash);
      }

      signal = AbortSignal.any([
        timeout,
        AbortSignal.timeout(Math.min(2_147_483_647, Math.max(0, Date.parse(briefing.deadline) - Date.now()))),
      ]);
      const workspaceSummary = seatWorkspace ? summarizeWorkspace(seatWorkspace) : undefined;
      const seatMaxSteps = Math.max(0, Math.min(seat.maxToolSteps ?? defaultMaxSteps, 20));
      const useTools = toolsEnabled && seatMaxSteps > 0;
      const inputProfile = options.inputProfile ?? "compact";
      const deliveredBriefing = useTools && briefing.seat_kind !== "political_actor"
        ? await findDeliveredBriefing(call) : undefined;
      const procedure = options.politicalAdjudication ? seatProcedure(seat, "activity", options.seatSkill) : undefined;
      const profile = JSON.stringify({
        charter: procedure?.charter,
        current_person: identity.current_person,
        role: seat.role,
        objective: seat.objective,
        ...(seat.country ? { country: seat.country } : {}),
        ...(seat.office ? { office: seat.office } : {}),
      });
      const context = JSON.stringify({
        prior: memory.prior(key),
        standing: memory.standing(key),
        activity_briefing: activityBriefing(briefing, inputProfile, useTools),
        ...(deliveredBriefing ? { detail_query_anchor: { node_hash: deliveredBriefing.base_node_hash, sim_date: deliveredBriefing.sim_date } } : {}),
        ...(deliveredBriefing === null ? { economy_query_source: "当前阶段可直接使用活动简报的 public_overview。详细经济查询在行动简报实发后可用。" } : {}),
        ...(workspaceSummary ? { workspace: workspaceSummary } : {}),
      });

      const toolkit = useTools
        ? new AgentToolkit({
          answerDeadlineMs: Math.min(modelDeadlineMs, Date.parse(status.round.deadline)) - Math.min(30000, options.timeoutMs / 2),
          branch: options.branch,
          seatId: seat.id,
          roundId: briefing.activity_round_id,
          simDate: briefing.sim_date,
          dryRun: Boolean(options.dryRun),
          mode: "activity",
          restrictToActivityPublic: briefing.seat_kind === "political_actor",
          hasDeliveredBriefing: deliveredBriefing === undefined ? undefined : Boolean(deliveredBriefing),
          callMcp: call,
          mailEnabled: Boolean(options.mail),
          reportFeedback,
          workspace: seatWorkspace,
          webResearch: options.webResearch,
        })
        : undefined;

      const instructions = activitySystemPrompt(Boolean(procedure));
      const prompt = options.mail ? instructions + "\n请阅读共用手册 01-shared-guide.md。实时对话使用席间通信工具。\n" + sharedDecisionGuide : instructions;
      const conversation: ChatMessage[] = [
        { role: "system", content: procedure?.prompt(prompt) ?? prompt },
        { role: "user", content: profile },
        { role: "user", content: context },
      ];
      const promptHash = version([prompt, "activity-context-v2", inputProfile]);
      const cacheKey = creds.promptCacheKey ?? buildPromptCacheKey(["ws-act", key, creds.model, inputProfile]);
      let toolCallCount = 0;
      let formatRetried = false;

      for (let step = 0; step <= seatMaxSteps + 1; step++) {
        if (toolkit) await toolkit.refreshCapabilities(call);
        const toolDefs = toolkit?.definitions() ?? [];
        const allowToolsNow = useTools && toolDefs.length > 0 && step < seatMaxSteps && !formatRetried;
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
          task: "activity",
          observeInput: procedure?.observeInput,
          observe: observeSeatModel(options.recordMetric, { seat: seat.id, phase: "activity", phase_id: roundId }, step),
          deadlineMs: Math.min(modelDeadlineMs, Date.parse(status.round.deadline)),
          request: {
            model: creds.model,
            messages: conversation,
            tools: useTools && toolDefs.length > 0 ? toolDefs : undefined,
            toolChoice: allowToolsNow ? "auto" : "none",
            jsonObject: !!procedure && !allowToolsNow,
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
        memory.recordUsage(key, briefing.activity_round_id, seat.id, creds.model, requestIdentifier, measured);

        const rawToolCalls = response.tool_calls;
        const parsedCalls = allowToolsNow && Array.isArray(rawToolCalls) && rawToolCalls.length > 0
          ? toolCallReplySchema.safeParse(rawToolCalls)
          : undefined;

        if (parsedCalls?.success && parsedCalls.data.length > 0 && toolkit) {
          conversation.push({
            role: "assistant",
            content: typeof response.content === "string" ? response.content : null,
            tool_calls: rawToolCalls!,
          });
          for (const tc of parsedCalls.data) {
            const exec = await toolkit.execute(tc.function.name, tc.function.arguments, signal);
            if (!exec.ok) reportFeedback?.("tool/" + tc.id, { category: "tool_or_ux_friction", severity: "minor",
              title: "活动工具调用失败", detail: exec.error ?? "工具调用未成功", evidence: tc.function.name });
            toolCallCount += 1;
            conversation.push({ role: "tool", tool_call_id: tc.id, content: exec.output });
          }
          if (step + 1 === seatMaxSteps) {
            conversation.push({
              role: "user",
              content: "常规活动工具调用已达本轮上限。请不再调用工具，立即返回常规活动 JSON 对象。",
            });
          }
          continue;
        }

        const parsed = parseActivityReply(response.content);
        if (parsed) {
          const model_source: DecisionModelSource = {
            requested_model: creds.model,
            ...(procedure?.evidence(requestIdentifier) ?? { prompt_version: promptHash }),
            ...(typeof reported === "string" && identifier.test(reported) ? { reported_model: reported } : {}),
            ...(requestIdentifier === undefined ? {} : { request_id: requestIdentifier }),
          };
          const submission: ActivitySubmission = {
            activity_round_id: briefing.activity_round_id,
            branch: briefing.branch,
            base_node_hash: briefing.base_node_hash,
            turn: briefing.turn,
            seat_id: seat.id,
            submission_id: "activity/" + createHash("sha256").update(JSON.stringify([briefing.activity_round_id, seat.id])).digest("hex").slice(0, 24),
            activity_status: parsed.activity_status,
            items: parsed.items.map(item => ({
              item_id: item.item_id,
              kind: item.kind,
              title: item.title,
              detail: item.detail,
              visibility: item.visibility,
              ...(item.office_work && { office_work: item.office_work }),
              ...(item.target_seat_id !== undefined ? { target_seat_id: item.target_seat_id } : {}),
            })),
            model_source,
            ...(parsed.summary !== undefined ? { summary: parsed.summary } : {}),
          };

          if (options.dryRun) {
            return {
              seat: seat.id,
              status: "draft",
              ...(model_source.skill_uses ? { skill_uses: model_source.skill_uses } : {}),
              activity_round_id: briefing.activity_round_id,
              turn: briefing.turn,
              items_count: submission.items.length,
              ...(submission.summary !== undefined ? { summary: submission.summary } : {}),
              ...(toolCallCount > 0 ? { tool_calls: toolCallCount } : {}),
              ...(usage.length ? { model_usage: usage } : {}),
            };
          }

          failureStage = "submit";
          const { content_hash } = await call<{ content_hash: string }>("seat_submit_activity", { activity: submission });
          return {
            seat: seat.id,
            status: submission.activity_status === "quiet" ? "quiet" : "submitted",
            ...(model_source.skill_uses ? { skill_uses: model_source.skill_uses } : {}),
            activity_round_id: briefing.activity_round_id,
            turn: briefing.turn,
            items_count: submission.items.length,
            content_hash,
            ...(submission.summary !== undefined ? { summary: submission.summary } : {}),
            ...(toolCallCount > 0 ? { tool_calls: toolCallCount } : {}),
            ...(usage.length ? { model_usage: usage } : {}),
          };
        }

        if (!formatRetried) {
          formatRetried = true;
          if (typeof response.content === "string" && response.content.trim()) {
            conversation.push({ role: "assistant", content: response.content });
          }
          conversation.push({
            role: "user",
            content: "上一响应未通过活动校验，保留原意，仅按此结构重填。{\"activity_status\":\"active\",\"items\":[{\"item_id\":\"a1\",\"kind\":\"policy_initiative\",\"title\":\"标题\",\"detail\":\"正文\",\"visibility\":\"gm_only\"}]}。仅 direct 需要 target_seat_id，其他情况省略。最多6条，每项正文最多4000字。观望用 {\"activity_status\":\"quiet\",\"items\":[]}。如有实收待办，office_work 独立成项，须含同名嵌套对象。勿将其并入动议或只写成文字。不得附加未定义字段。",
          });
          continue;
        }
        throw new AgentError("模型回复两次未通过常规活动单校验", "schema_invalid");
      }

      throw new AgentError("模型未在限定步数内返回有效常规活动单", "step_exhausted");
    } catch (error) {
      const { reason, ...failure } = describeAttemptFailure(error, failureStage);
      if (key) memory.fail(key, roundId, reason);
      reportFeedback?.("runner-failure", { category: "tool_or_ux_friction", severity: "major", title: "活动流程中断", detail: reason });
      return { seat: seat.id, status: "failed", reason, failure, ...(usage.length ? { model_usage: usage } : {}) };
    } finally {
      await client.close().catch(() => {});
      options.recordMetric?.({ kind: "seat_attempt", seat: seat.id, phase: "activity", phase_id: roundId,
        duration_ms: Math.round(performance.now() - attemptStarted) });
    }
  }

  const results: ActivityAgentResult[] = [];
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
