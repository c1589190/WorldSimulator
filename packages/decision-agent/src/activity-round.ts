import { createHash } from "node:crypto";
import { z } from "zod";
import type {
  ActivityBriefing,
  ActivitySeatStatusResult,
  ActivitySubmission,
  DecisionModelSource,
  SeatMessage,
} from "@worldsim/runtime";
import { RuntimeMcpClient, RuntimeMcpError, runtimeMcpUrl } from "@worldsim/runtime/seat-client";
import {
  AgentError,
  identifier,
  modelEndpoint,
  modelFailure,
  modelUsage,
  requestModel,
  resolveSeatCredentials,
  stripJsonFence,
  type ChatCompletionReply,
} from "./llm-client.js";
import type { DecisionAgentSeat } from "./decision-agents.js";
import { DecisionMemory, type ModelUsage } from "./memory.js";
import type { WebResearchTool } from "./search/service.js";
import { AgentToolkit } from "./tools.js";
import { summarizeWorkspace, type WorkspaceLimits, WorkspaceManager } from "./workspace.js";

export interface ActivityAgentSeat extends DecisionAgentSeat {
  readonly maxToolSteps?: number | undefined;
}

export interface ActivityRoundOptions {
  readonly runtime: string;
  readonly branch: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly timeoutMs: number;
  readonly concurrency: number;
  readonly dryRun?: boolean | undefined;
  readonly memoryPath?: string | undefined;
  readonly enableTools?: boolean | undefined;
  readonly maxToolSteps?: number | undefined;
  readonly workspaceBaseDir?: string | undefined;
  readonly workspaceLimits?: WorkspaceLimits | undefined;
  readonly webResearch?: WebResearchTool | undefined;
}

export type ActivityAgentResult = { readonly model_usage?: readonly ModelUsage[] } & (
  | { readonly seat: string; readonly status: "skipped"; readonly reason: "closed" | "submitted" | "not_invited" }
  | { readonly seat: string; readonly status: "failed"; readonly reason: string }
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

type ChatMessage =
  | { readonly role: "system" | "user"; readonly content: string }
  | { readonly role: "assistant"; readonly content: string | null; readonly tool_calls?: readonly unknown[] | undefined }
  | { readonly role: "tool"; readonly tool_call_id: string; readonly content: string };

const activityItemSchema = z.strictObject({
  item_id: z.string().regex(identifier),
  kind: z.enum(["public_statement", "policy_initiative", "coalition_outreach", "local_petition", "diplomatic_note", "internal_prep"]),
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

export const ACTIVITY_SYSTEM_PROMPT = `你是 WorldSimulator 每回合「常规活动轮（Regular Activity Round）」中的一位活跃决策或政治席位代表。
在本阶段，你不会直接签署具有法律约束力的最终经济指令，而是先了解当前局势、整理工作备注、向本国首脑/执政联盟或邻国发出非正式/半正式磋商、或向 GM 提出政策/地方工程动议申请，供随后的正式决策轮使用。

请根据传入的 role、objective 与 activity_briefing（包含本国公开市场物价、宏观统计、在审政治议案、近期公开动态与收到的定向往来）做出选择：
1. 若本回合局势平稳、暂无新倡议或对外表态需求，可直接回复观望，尽量节省步数：
   {"activity_status":"quiet","items":[],"summary":"本轮暂无新增动作，维持观察"}
2. 若需发声、联络或提案，只返回一个合法 JSON 对象：
   {"activity_status":"active","items":[{"item_id":"act-1","kind":"policy_initiative","title":"简短标题","detail":"具体主张或诉求说明","visibility":"direct","target_seat_id":"可选目标席位ID"}],"summary":"本轮常规活动小结"}
字段说明：
- kind 可选：public_statement（公开表态）、policy_initiative（政策动议申请）、coalition_outreach（党派/联盟磋商）、local_petition（地方财政或基建诉求）、diplomatic_note（外交吹风照会）、internal_prep（内部研判）。
- visibility 可选：public（公开声明，本回合结束后向相关方广播）、direct（定向送达 target_seat_id，此时必须填写 target_seat_id）、gm_only（提交 GM，本国政策与地方动议也会同步抄送本国行政首脑作为正式轮参考）。
若已启用 web_search，且需要核查 1936 年当期（不晚于 sim_date）真实历史宏观或外交背景以支撑动议，可适度检索后写明依据。
不要额外输出 Markdown 解释文字，最终只需返回单个 JSON 对象。`;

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
    }
    return parsed.data;
  } catch {
    return undefined;
  }
}

interface SeatContextResponse {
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
    const creds = resolvedCreds.get(seat.id)!;
    const client = new RuntimeMcpClient(runtime, seat.token, "worldsim-activity-seat");
    const usage: ModelUsage[] = [];
    let key: string | undefined;
    let roundId: string | undefined;
    try {
      const timeout = AbortSignal.timeout(options.timeoutMs);
      let signal = timeout;
      await client.connect(signal);
      const call = <T>(name: string, body: Record<string, unknown> = {}) => client.call<T>(name, body, signal);

      const identity = await call<SeatContextResponse>("seat_context");
      if (identity.seat_id !== seat.id || identity.branch !== options.branch || identity.operator_type === "human") {
        throw new AgentError("席位凭证与模型配置不符");
      }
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

      signal = AbortSignal.any([timeout, AbortSignal.timeout(Math.max(0, Date.parse(briefing.deadline) - Date.now()))]);
      const workspaceSummary = seatWorkspace ? summarizeWorkspace(seatWorkspace) : undefined;
      const profile = JSON.stringify({
        role: seat.role,
        objective: seat.objective,
        ...(seat.country ? { country: seat.country } : {}),
        ...(seat.office ? { office: seat.office } : {}),
      });
      const context = JSON.stringify({
        prior: memory.prior(key),
        standing: memory.standing(key),
        activity_briefing: briefing,
        ...(workspaceSummary ? { workspace: workspaceSummary } : {}),
      });

      const seatMaxSteps = Math.max(0, Math.min(seat.maxToolSteps ?? defaultMaxSteps, 20));
      const useTools = toolsEnabled && seatMaxSteps > 0;
      const toolkit = useTools
        ? new AgentToolkit({
          branch: options.branch,
          seatId: seat.id,
          roundId: briefing.activity_round_id,
          simDate: briefing.sim_date,
          dryRun: Boolean(options.dryRun),
          mode: "activity",
          restrictToActivityPublic: briefing.seat_kind === "political_actor",
          callMcp: call,
          workspace: seatWorkspace,
          webResearch: options.webResearch,
        })
        : undefined;

      const conversation: ChatMessage[] = [
        { role: "system", content: ACTIVITY_SYSTEM_PROMPT },
        { role: "user", content: profile },
        { role: "user", content: context },
      ];
      const toolDefs = toolkit?.definitions() ?? [];
      const promptHash = version([ACTIVITY_SYSTEM_PROMPT, "activity-context-v1"]);
      let toolCallCount = 0;
      let formatRetried = false;

      for (let step = 0; step <= seatMaxSteps + 1; step++) {
        const allowToolsNow = useTools && toolDefs.length > 0 && step < seatMaxSteps && !formatRetried;
        const payload = allowToolsNow
          ? { model: creds.model, messages: conversation, tools: toolDefs, tool_choice: "auto" as const }
          : { model: creds.model, messages: conversation };

        const answer = await requestModel(creds.endpointUrl, creds.apiKey, payload, signal);
        if (!answer.ok) throw await modelFailure(answer, creds.apiKey);
        const response = await answer.json() as ChatCompletionReply | null;
        const measured = modelUsage(response?.usage);
        usage.push(measured);
        const reported = response?.model;
        const requestId = answer.headers.get("x-request-id") ?? answer.headers.get("x-oneapi-request-id") ?? response?.id;
        const requestIdentifier = typeof requestId === "string" && identifier.test(requestId) ? requestId : undefined;
        memory.recordUsage(key, briefing.activity_round_id, seat.id, creds.model, requestIdentifier, measured);

        const assistantMsg = response?.choices?.[0]?.message;
        const rawToolCalls = assistantMsg?.tool_calls;
        const parsedCalls = allowToolsNow && Array.isArray(rawToolCalls) && rawToolCalls.length > 0
          ? toolCallReplySchema.safeParse(rawToolCalls)
          : undefined;

        if (parsedCalls?.success && parsedCalls.data.length > 0 && toolkit) {
          conversation.push({
            role: "assistant",
            content: typeof assistantMsg?.content === "string" ? assistantMsg.content : null,
            tool_calls: parsedCalls.data,
          });
          for (const tc of parsedCalls.data) {
            const exec = await toolkit.execute(tc.function.name, tc.function.arguments, signal);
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

        const parsed = parseActivityReply(assistantMsg?.content);
        if (parsed) {
          const model_source: DecisionModelSource = {
            requested_model: creds.model,
            prompt_version: promptHash,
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
              ...(item.target_seat_id !== undefined ? { target_seat_id: item.target_seat_id } : {}),
            })),
            model_source,
            ...(parsed.summary !== undefined ? { summary: parsed.summary } : {}),
          };

          if (options.dryRun) {
            return {
              seat: seat.id,
              status: "draft",
              activity_round_id: briefing.activity_round_id,
              turn: briefing.turn,
              items_count: submission.items.length,
              ...(submission.summary !== undefined ? { summary: submission.summary } : {}),
              ...(toolCallCount > 0 ? { tool_calls: toolCallCount } : {}),
              ...(usage.length ? { model_usage: usage } : {}),
            };
          }

          const { content_hash } = await call<{ content_hash: string }>("seat_submit_activity", { activity: submission });
          return {
            seat: seat.id,
            status: submission.activity_status === "quiet" ? "quiet" : "submitted",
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
          if (typeof assistantMsg?.content === "string" && assistantMsg.content.trim()) {
            conversation.push({ role: "assistant", content: assistantMsg.content });
          }
          conversation.push({
            role: "user",
            content: "上一响应未通过常规活动 JSON 格式校验。请严格检查 activity_status、items 与 target_seat_id 后只返回一个完整 JSON 对象。",
          });
          continue;
        }
        throw new AgentError("模型回复两次未通过常规活动单校验");
      }

      throw new AgentError("模型未在限定步数内返回有效常规活动单");
    } catch (error) {
      const reason = error instanceof AgentError || error instanceof RuntimeMcpError
        ? error.message
        : error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
          ? "超过模型调用或常规活动时限"
          : "常规活动连接失败或响应格式无效";
      if (key) memory.fail(key, roundId, reason);
      return { seat: seat.id, status: "failed", reason, ...(usage.length ? { model_usage: usage } : {}) };
    } finally {
      await client.close();
    }
  }

  const results: ActivityAgentResult[] = [];
  let next = 0;
  async function worker() {
    while (next < seats.length) {
      const index = next++;
      results[index] = await runSeat(seats[index]!);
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
