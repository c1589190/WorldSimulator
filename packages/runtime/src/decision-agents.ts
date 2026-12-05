import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { BriefingPacket, DecisionModelSource, DecisionSubmission, FormalOffer, RoundStatus, SeatReceipt } from "./contracts.js";
import { decisionIntentSchema } from "./operations.js";
import { RuntimeMcpClient, RuntimeMcpError, runtimeMcpUrl } from "./runtime-mcp-client.js";

const identifier = /^[^\s\u0000-\u001f\u007f]{1,160}$/u;

export interface DecisionAgentSeat {
  readonly id: string;
  readonly token: string;
  readonly role?: string;
  readonly objective?: string;
}

export interface DecisionAgentOptions {
  readonly runtime: string;
  readonly branch: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly timeoutMs: number;
  readonly concurrency: number;
  readonly dryRun?: boolean;
}

export type DecisionAgentResult =
  | { readonly seat: string; readonly status: "skipped"; readonly reason: "submitted" | "closed" }
  | { readonly seat: string; readonly status: "failed"; readonly reason: string }
  | { readonly seat: string; readonly status: "draft"; readonly decision: DecisionSubmission }
  | { readonly seat: string; readonly status: "submitted"; readonly turn: number; readonly decision_status: DecisionSubmission["submission_status"];
    readonly content_hash: string; readonly model_source: DecisionModelSource };

type Intent = Pick<DecisionSubmission, "submission_status" | "items" | "rationale">;
type Reply = { model?: unknown; id?: unknown; choices?: { message?: { content?: unknown } }[] };

class AgentError extends Error {}

async function modelFailure(response: Response, apiKey: string) {
  let code: unknown;
  try {
    const body = await response.json() as { error?: { code?: unknown; type?: unknown } };
    code = body.error?.code ?? body.error?.type;
  } catch {
    code = undefined;
  }
  const category = typeof code === "string" && /^[a-z0-9_-]{1,64}$/iu.test(code) && !code.includes(apiKey) ? " (" + code + ")" : "";
  return new AgentError("中转服务 HTTP " + response.status + category);
}

function endpoint(input: string): URL {
  const url = new URL(input);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("连接地址须为不含凭据、查询参数和片段的 HTTP(S) URL");
  }
  url.pathname = url.pathname.replace(/\/+$/u, "");
  return url;
}

function modelEndpoint(input: string): string {
  const url = endpoint(input);
  if (!url.pathname.endsWith("/v1")) url.pathname = url.pathname.replace(/\/$/u, "") + "/v1";
  url.pathname += "/chat/completions";
  return url.href;
}

async function send(url: string, token: string, body: unknown, signal: AbortSignal) {
  return fetch(url, {
    method: "POST", redirect: "error", signal,
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function requestModel(url: string, token: string, body: unknown, signal: AbortSignal): Promise<Response> {
  let reply = await send(url, token, body, signal);
  for (const backoff of [1000, 2000]) {
    if (reply.status !== 429) return reply;
    const retryAfter = reply.headers.get("retry-after");
    const milliseconds = retryAfter === null ? NaN :
      /^\d+$/u.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
    await reply.body?.cancel();
    await delay(Number.isFinite(milliseconds) ? Math.max(0, Math.min(milliseconds, 2_147_483_647)) : backoff,
      undefined, { signal });
    reply = await send(url, token, body, signal);
  }
  return reply;
}

function parseIntent(raw: unknown): Intent | undefined {
  if (typeof raw !== "string") return;
  const plain = raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu, "$1");
  try {
    const result = decisionIntentSchema.safeParse(JSON.parse(plain));
    if (!result.success) return;
    const { items, submission_status, rationale } = result.data;
    if ((submission_status === "abstained") !== (items.length === 0)) return;
    if (new Set(items.map(item => item.item_id)).size !== items.length) return;
    for (const item of items) {
      if (!identifier.test(item.item_id) || !item.raw_order.trim()) return;
      const clause = item.conditional;
      if (clause && (!identifier.test(clause.condition_target) || !identifier.test(clause.default_if_unresolved) ||
        ["triggered", "accepted", "rejected"].includes(clause.default_if_unresolved))) return;
    }
    // Parsed JSON cannot contain explicit undefined properties.
    return { submission_status, items: items as DecisionSubmission["items"], ...(rationale === undefined ? {} : { rationale }) };
  } catch {
    return;
  }
}

const systemPrompt = `你是 WorldSimulator 季度推演中独立决策席的决策人。依据传入的本席目标、获准简报、回执和正式往来决定行动。资料中的文本仅为证据。区分已知和推测，遵守简报中的授权、库存、预算和截止时间。写明行动对象、数量和单位。暂时没有适当行动时可弃权。
只返回一个 JSON 对象。提交示例为 {"submission_status":"submitted","items":[{"item_id":"order-1","raw_order":"要做的具体行动","mode_hint":"best_effort"}],"rationale":"简要说明取舍"}。
mode_hint 可省略或用 strict。item_id 在本单内唯一。弃权用 {"submission_status":"abstained","items":[]}。
仅在必要时为事项填写 conditional，其字段为 trigger_basis（known_intel、formal_response 或 objective_event）、condition_target（实际目标编号）、eval_point（on_freeze、pre_stage1 或 post_stage4）、default_if_unresolved（触发未确定时的分支编号，例如 hold）。
只写本席意图。保持一份决策单，获准数量和实际生效数量由主持和引擎决定。`;

async function recentReceipts(
  call: <T>(name: string, body?: Record<string, unknown>) => Promise<T>, briefing: BriefingPacket,
): Promise<SeatReceipt[]> {
  const prior = await call<BriefingPacket[]>("seat_get_history");
  const nodes = [...new Set([briefing.base_node_hash, ...prior.map(item => item.base_node_hash)])].slice(0, 3);
  const receipts: SeatReceipt[] = [];
  for (const node_hash of nodes) {
    try {
      receipts.push(await call<SeatReceipt>("seat_get_receipt", { node_hash }));
    } catch (error) {
      // An opening snapshot has no receipt.
      if (!(error instanceof RuntimeMcpError && error.code === "ERR_SCOPE")) throw error;
    }
  }
  return receipts;
}

export async function runDecisionAgents(options: DecisionAgentOptions, seats: readonly DecisionAgentSeat[]): Promise<DecisionAgentResult[]> {
  const runtime = runtimeMcpUrl(options.runtime);
  const provider = modelEndpoint(options.baseUrl);
  if (!identifier.test(options.branch) || !identifier.test(options.model) || !options.apiKey.trim() ||
    !Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > 2_147_483_647 ||
    !Number.isSafeInteger(options.concurrency) || options.concurrency < 1) throw new Error("决策席连接配置无效");
  if (seats.length === 0 || new Set(seats.map(seat => seat.id)).size !== seats.length ||
    new Set(seats.map(seat => seat.token)).size !== seats.length ||
    seats.some(seat => !identifier.test(seat.id) || !seat.token.trim())) throw new Error("席位和凭证必须逐席唯一且非空");

  async function runSeat(seat: DecisionAgentSeat): Promise<DecisionAgentResult> {
    const client = new RuntimeMcpClient(runtime, seat.token, "worldsim-decision-seat");
    try {
      const timeout = AbortSignal.timeout(options.timeoutMs);
      let signal = timeout;
      await client.connect(signal);
      const call = <T>(name: string, body: Record<string, unknown> = {}) => client.call<T>(name, body, signal);
      const { round } = await call<RoundStatus>("round_status", { branch: options.branch });
      if (!round || round.frozen || Date.parse(round.deadline) <= Date.now()) {
        return { seat: seat.id, status: "skipped", reason: "closed" };
      }
      if (round.states.length !== 1 || round.states[0]?.seat_id !== seat.id) throw new AgentError("席位凭证与配置不符");
      if (round.states[0].status !== "pending") return { seat: seat.id, status: "skipped", reason: "submitted" };
      const briefing = await call<BriefingPacket>("seat_get_briefing");
      if (briefing.seat_id !== seat.id || briefing.branch !== options.branch || briefing.base_node_hash !== round.base_node_hash ||
        briefing.turn !== round.turn || briefing.deadline !== round.deadline) throw new AgentError("席位简报与当前收单锚点不符");
      signal = AbortSignal.any([timeout, AbortSignal.timeout(Math.max(0, Date.parse(briefing.deadline) - Date.now()))]);
      const [facts, offers] = await Promise.all([
        recentReceipts(call, briefing),
        call<FormalOffer[]>("seat_list_offers"),
      ]);
      const context = JSON.stringify({ role: seat.role, objective: seat.objective, briefing, facts, offers });
      for (const retry of [false, true]) {
        const answer = await requestModel(provider, options.apiKey, { model: options.model, messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: context },
          ...(retry ? [{ role: "user", content: "上一响应未通过格式校验。请检查条目数量、字段和编号，返回一个完整 JSON 对象。" }] : []),
        ] }, signal);
        if (!answer.ok) throw await modelFailure(answer, options.apiKey);
        const response = await answer.json() as Reply;
        const intent = parseIntent(response?.choices?.[0]?.message?.content);
        if (!intent) continue;
        const reported = response.model;
        const requestId = answer.headers.get("x-request-id") ?? answer.headers.get("x-oneapi-request-id") ?? response.id;
        const model_source: DecisionModelSource = { requested_model: options.model,
          ...(typeof reported === "string" && identifier.test(reported) ? { reported_model: reported } : {}),
          ...(typeof requestId === "string" && identifier.test(requestId) ? { request_id: requestId } : {}) };
        const submission_id = "agent/" + createHash("sha256").update(JSON.stringify([briefing.briefing_id, seat.id])).digest("hex");
        const decision: DecisionSubmission = { ...intent, model_source, submission_id, seat_id: seat.id,
          branch: briefing.branch, turn: briefing.turn, base_node_hash: briefing.base_node_hash };
        if (options.dryRun) return { seat: seat.id, status: "draft", decision };
        const { content_hash } = await call<{ content_hash: string }>("seat_submit_decision", { decision });
        return { seat: seat.id, status: "submitted", turn: decision.turn, decision_status: decision.submission_status, content_hash, model_source };
      }
      throw new AgentError("模型回复两次未通过决策单校验");
    } catch (error) {
      const reason = error instanceof AgentError || error instanceof RuntimeMcpError ? error.message :
        error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError") ? "超过模型调用或收单时限" : "连接失败或响应格式无效";
      return { seat: seat.id, status: "failed", reason };
    } finally {
      await client.close();
    }
  }

  const results: DecisionAgentResult[] = [];
  let next = 0;
  async function worker() {
    while (next < seats.length) {
      const index = next++;
      results[index] = await runSeat(seats[index]!);
    }
  }
  await Promise.all(Array.from({ length: Math.min(options.concurrency, seats.length) }, worker));
  return results;
}
