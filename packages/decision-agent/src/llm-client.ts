import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { ModelUsage } from "./memory.js";
import { acquireModelSlot, modelGroupName } from "./model-concurrency.js";

export { configureModelConcurrency } from "./model-concurrency.js";

export const identifier = /^[^\s\u0000-\u001f\u007f]{1,160}$/u;

export class AgentError extends Error {
  constructor(message: string, readonly category?: import("@worldsim/runtime").SeatAttemptFailure["category"]) {
    super(message);
  }
}

type ModelTask = "activity" | "decision" | "communication" | "feedback" | "gm" | "other";
type ModelTiming = "queue" | "in_flight" | "first_response" | "stream" | "backoff" | "cancelled" |
  "retry_past_deadline" | "first_response_timeout" | "idle_timeout";
const modelMetrics = new Map<string, { group: string; task: ModelTask; stage: ModelTiming; count: number; total_ms: number; max_ms: number }>();

function recordTiming(model: string, task: ModelTask, stage: ModelTiming, milliseconds: number) {
  const group = modelGroupName(model);
  const key = JSON.stringify([group, task, stage]);
  const metric = modelMetrics.get(key) ?? { group, task, stage, count: 0, total_ms: 0, max_ms: 0 };
  const elapsed = Math.round(milliseconds);
  metric.count++;
  metric.total_ms += elapsed;
  metric.max_ms = Math.max(metric.max_ms, elapsed);
  modelMetrics.set(key, metric);
}

export function takeModelMetrics() {
  const metrics = [...modelMetrics.values()];
  modelMetrics.clear();
  return metrics;
}

export const apiFormats = ["auto", "chat_completions", "responses", "anthropic", "gemini"] as const;
export type LlmApiFormat = typeof apiFormats[number];
export type ResolvedLlmApiFormat = Exclude<LlmApiFormat, "auto">;

export interface ChatToolCall {
  readonly thoughtSignature?: string;
  readonly id: string;
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly arguments: string;
  };
}

export type LlmMessage =
  | { readonly role: "system" | "user"; readonly content: string }
  | { readonly role: "assistant"; readonly content: string | null; readonly tool_calls?: readonly ChatToolCall[] | undefined }
  | { readonly role: "tool"; readonly tool_call_id: string; readonly content: string };

export interface LlmToolDefinition {
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
  };
}

export interface LlmCallRequest {
  readonly model: string;
  readonly messages: readonly LlmMessage[];
  readonly tools?: readonly LlmToolDefinition[] | undefined;
  readonly toolChoice?: "auto" | "none" | undefined;
  readonly jsonObject?: boolean | undefined;
  readonly apiFormat?: LlmApiFormat | undefined;
  readonly stream?: boolean | undefined;
  readonly store?: boolean | undefined;
  readonly promptCacheKey?: string | undefined;
}

export interface LlmCallResult {
  readonly content: string | null;
  readonly tool_calls?: readonly ChatToolCall[] | undefined;
  readonly model?: string | undefined;
  readonly id?: string | undefined;
  readonly request_id?: string | undefined;
  readonly usage: ModelUsage;
  readonly api_format: ResolvedLlmApiFormat;
}

export interface ChatCompletionReply {
  readonly model?: unknown;
  readonly id?: unknown;
  readonly usage?: unknown;
  readonly choices?: readonly {
    readonly message?: {
      readonly content?: unknown;
      readonly tool_calls?: unknown;
    };
  }[];
}

const tokenCount = z.number().int().nonnegative();
const usageFields = z.object({
  prompt_tokens: z.unknown().optional(),
  input_tokens: z.unknown().optional(),
  prompt_tokens_details: z.object({ cached_tokens: z.unknown().optional() }).nullish(),
  input_tokens_details: z.object({ cached_tokens: z.unknown().optional() }).nullish(),
});

export function modelUsage(value: unknown): ModelUsage {
  const response = usageFields.safeParse(value);
  if (!response.success) return { prompt_tokens: null, cached_tokens: null };
  const promptTokens =
    tokenCount.safeParse(response.data.prompt_tokens).data ??
    tokenCount.safeParse(response.data.input_tokens).data ??
    null;
  const cachedTokens =
    tokenCount.safeParse(response.data.prompt_tokens_details?.cached_tokens).data ??
    tokenCount.safeParse(response.data.input_tokens_details?.cached_tokens).data ??
    null;
  return {
    prompt_tokens: promptTokens,
    cached_tokens: promptTokens !== null && cachedTokens !== null && cachedTokens > promptTokens ? null : cachedTokens,
  };
}

export async function modelFailure(response: Response, apiKey: string): Promise<AgentError> {
  let code: unknown;
  try {
    const body = await response.json() as { error?: { code?: unknown; type?: unknown } };
    code = body.error?.code ?? body.error?.type;
  } catch {
    code = undefined;
  }
  const category = typeof code === "string" && /^[a-z0-9_-]{1,64}$/iu.test(code) && !code.includes(apiKey)
    ? " (" + code + ")"
    : "";
  return new AgentError("中转服务 HTTP " + response.status + category,
    response.status === 429 ? "provider_rate_limit" : "provider_error");
}

export function endpoint(input: string): URL {
  const url = new URL(input);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("连接地址须为不含凭据、查询参数和片段的 HTTP(S) URL");
  }
  url.pathname = url.pathname.replace(/\/+$/u, "");
  return url;
}

export function modelEndpoint(input: string): string {
  const url = endpoint(input);
  const basePath = url.pathname.replace(/\/+$/u, "");
  const v1Path = basePath.endsWith("/v1") ? basePath : `${basePath}/v1`;
  url.pathname = `${v1Path}/chat/completions`;
  return url.href;
}

export function responsesEndpoint(input: string): string {
  const url = endpoint(input);
  const basePath = url.pathname.replace(/\/+$/u, "");
  const v1Path = basePath.endsWith("/v1") ? basePath : `${basePath}/v1`;
  url.pathname = `${v1Path}/responses`;
  return url.href;
}

export function endpointForFormat(input: string, format: ResolvedLlmApiFormat, model?: string, stream = false): string {
  if (format === "anthropic" || format === "gemini") {
    const url = endpoint(input);
    const root = url.pathname.replace(/\/+$/u, "").replace(/\/v1(?:beta)?$/u, "");
    if (format === "anthropic") url.pathname = root + "/v1/messages";
    else {
      if (!model || !/^[a-z0-9][a-z0-9._-]{0,159}$/iu.test(model)) throw new Error("Gemini 模型编号无效");
      url.pathname = root + "/v1beta/models/" + model + (stream ? ":streamGenerateContent" : ":generateContent");
      if (stream) url.search = "alt=sse";
    }
    return url.href;
  }
  return format === "responses" ? responsesEndpoint(input) : modelEndpoint(input);
}

export function resolveApiFormat(model: string, apiFormat?: LlmApiFormat): ResolvedLlmApiFormat {
  if (apiFormat !== undefined && !apiFormats.includes(apiFormat)) throw new Error("未知模型协议");
  if (apiFormat === "anthropic" || apiFormat === "gemini" || apiFormat === "responses") return apiFormat;
  if (apiFormat === "chat_completions") return "chat_completions";
  if (apiFormat === "auto") {
    return /^(?:gpt-|o[134](?:-|$)|codex)/iu.test(model.trim()) ? "responses" : "chat_completions";
  }
  return "chat_completions";
}

export function resolveStream(format: ResolvedLlmApiFormat, stream?: boolean): boolean {
  return stream ?? (format === "responses");
}

export function buildPromptCacheKey(parts: readonly (string | undefined)[]): string {
  const raw = parts
    .map(p => (p ?? "").trim())
    .filter(Boolean)
    .join(":");
  const sanitized = raw.replace(/[^A-Za-z0-9:_-]+/gu, "_").replace(/^_+|_+$/gu, "") || "worldsim";
  if (sanitized.length <= 64) return sanitized;
  const suffix = createHash("sha256").update(sanitized).digest("hex").slice(0, 12);
  return `${sanitized.slice(0, 51)}_${suffix}`;
}

async function send(url: string, token: string, body: unknown, signal: AbortSignal, fetchImpl: typeof fetch): Promise<Response> {
  return fetchImpl(url, {
    method: "POST",
    redirect: "error",
    signal,
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const transientStatuses = new Set([429, 502, 503, 504]);
type TransportOptions = {
  readonly deadlineMs?: number | (() => number) | undefined;
  readonly firstResponseMs?: number | undefined;
  readonly record?: ((stage: ModelTiming, ms: number) => void) | undefined;
  readonly prepareBody?: (() => Promise<unknown>) | undefined;
};

function configuredTimeout(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647 ? value : fallback;
}

async function timedFetch(signal: AbortSignal, options: TransportOptions, sendRequest: (signal: AbortSignal) => Promise<Response>) {
  const started = performance.now();
  const firstResponse = new AbortController();
  const timer = setTimeout(() => firstResponse.abort(), options.firstResponseMs ??
    configuredTimeout("WORLDSIM_LLM_FIRST_RESPONSE_MS", 120_000));
  try {
    return await sendRequest(AbortSignal.any([signal, firstResponse.signal]));
  } catch (error) {
    if (firstResponse.signal.aborted && !signal.aborted) {
      options.record?.("first_response_timeout", performance.now() - started);
      throw new AgentError("模型等待首响应超时", "timeout");
    }
    throw error;
  } finally {
    clearTimeout(timer);
    options.record?.("first_response", performance.now() - started);
  }
}

export async function requestModel(
  url: string,
  token: string,
  body: unknown,
  signal: AbortSignal,
  fetchImpl: typeof fetch = globalThis.fetch,
  options: TransportOptions = {},
): Promise<Response> {
  const attempt = async () => {
    signal.throwIfAborted();
    const payload = options.prepareBody ? await options.prepareBody() : body;
    signal.throwIfAborted();
    return timedFetch(signal, options, attemptSignal => send(url, token, payload, attemptSignal, fetchImpl));
  };
  return withRetries(attempt, signal, options);
}

async function withRetries<T extends Response | LlmCallResult>(attempt: () => Promise<T>, signal: AbortSignal, options: TransportOptions): Promise<T> {
  let reply = await attempt();
  for (const backoff of [1000, 2500, 5000]) {
    if (!("status" in reply) || !transientStatuses.has(reply.status)) return reply;
    const retryAfter = reply.headers.get("retry-after");
    const milliseconds = retryAfter === null
      ? NaN
      : /^\d+$/u.test(retryAfter)
        ? Number(retryAfter) * 1000
        : Date.parse(retryAfter) - Date.now();
    void reply.body?.cancel().catch(() => {});
    const waitMs = Number.isFinite(milliseconds) ? Math.max(0, milliseconds) : backoff;
    const deadline = typeof options.deadlineMs === "function" ? options.deadlineMs() : options.deadlineMs;
    if (waitMs > 2_147_483_647 || Date.now() + waitMs >= (deadline ?? Infinity)) {
      options.record?.("retry_past_deadline", 0);
      throw new AgentError("模型服务允许重试的时间已超出任务截止",
        reply.status === 429 ? "provider_rate_limit" : "provider_error");
    }
    const started = performance.now();
    try {
      await delay(waitMs, undefined, { signal });
    } finally {
      options.record?.("backoff", performance.now() - started);
    }
    reply = await attempt();
  }
  return reply;
}

async function readModelChunk(reader: ReadableStreamDefaultReader<Uint8Array>, signal: AbortSignal, idleMs: number, onTimeout: () => void) {
  signal.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([reader.read(), new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      timer = setTimeout(() => {
        onTimeout();
        reject(new AgentError("模型事件流或响应体停止响应", "timeout"));
      }, idleMs);
    })]);
  } finally {
    clearTimeout(timer);
    if (abort) signal.removeEventListener("abort", abort);
  }
}

async function readModelJson(response: Response, signal: AbortSignal, idleMs: number, onTimeout: () => void): Promise<unknown> {
  if (!response.body) return response.json();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let body = "";
  try {
    for (;;) {
      const { value, done } = await readModelChunk(reader, signal, idleMs, onTimeout);
      if (done) return JSON.parse(body + decoder.decode()) as unknown;
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function* readSseEvents(response: Response, signal: AbortSignal, idleMs: number, onTimeout: () => void,
  onDone?: () => void): AsyncGenerator<Record<string, unknown>> {
  const body = response.body;
  if (!body) return;
  const reader = body.getReader();
  const decoder = new TextDecoder("utf8");
  let buffer = "";

  const extractData = (eventBlock: string): string | null => {
    const lines = eventBlock.split(/\r?\n/u);
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0) return null;
    return dataLines.join("\n").trim();
  };

  try {
    while (true) {
      const { value, done } = await readModelChunk(reader, signal, idleMs, onTimeout);
      if (value) buffer += decoder.decode(value, { stream: !done });
      let sepIndex = buffer.search(/\r?\n\r?\n/u);
      while (sepIndex >= 0) {
        const rawBlock = buffer.slice(0, sepIndex);
        const sepMatch = buffer.slice(sepIndex).match(/^\r?\n\r?\n/u);
        buffer = buffer.slice(sepIndex + (sepMatch?.[0].length ?? 2));
        const payload = extractData(rawBlock);
        if (payload === "[DONE]") { onDone?.(); return; }
        if (payload) {
          try {
            const parsed = JSON.parse(payload) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              yield parsed as Record<string, unknown>;
            }
          } catch {
            // Ignore malformed SSE keepalive/comment frames.
          }
        }
        sepIndex = buffer.search(/\r?\n\r?\n/u);
      }
      if (done) {
        buffer += decoder.decode();
        const trailing = extractData(buffer);
        if (trailing === "[DONE]") onDone?.();
        if (trailing && trailing !== "[DONE]") {
          try {
            const parsed = JSON.parse(trailing) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              yield parsed as Record<string, unknown>;
            }
          } catch {
            // Ignore trailing incomplete frame.
          }
        }
        break;
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function buildResponsesBody(request: LlmCallRequest, stream: boolean): Record<string, unknown> {
  const systemParts: string[] = [];
  const input: unknown[] = [];

  for (const msg of request.messages) {
    if (msg.role === "system") {
      if (msg.content.trim()) systemParts.push(msg.content);
    } else if (msg.role === "user") {
      input.push({ role: "user", content: msg.content });
    } else if (msg.role === "assistant") {
      if (typeof msg.content === "string" && msg.content.length > 0) {
        input.push({ role: "assistant", content: msg.content });
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          input.push({
            type: "function_call",
            call_id: tc.id,
            name: tc.function.name,
            arguments: tc.function.arguments,
          });
        }
      }
    } else if (msg.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: msg.tool_call_id,
        output: msg.content,
      });
    }
  }

  const body: Record<string, unknown> = {
    model: request.model,
    ...(systemParts.length > 0 ? { instructions: systemParts.join("\n\n") } : {}),
    input,
    store: request.store ?? false,
    stream,
    ...(request.promptCacheKey ? { prompt_cache_key: request.promptCacheKey } : {}),
  };

  if (request.tools && request.tools.length > 0) {
    // Keep tools array identical across toolChoice="auto" -> "none" steps to preserve prompt KV cache prefix.
    body.tools = request.tools.map(t => ({
      type: "function",
      name: t.function.name,
      description: t.function.description,
      parameters: t.function.parameters,
    }));
    body.tool_choice = request.toolChoice ?? "auto";
  }

  // Only enable Responses JSON text format when no tools are attached so tool-loop final steps do not change prefix schema.
  if (request.jsonObject && (!request.tools || request.tools.length === 0)) {
    body.text = { format: { type: "json_object" } };
  }

  return body;
}

function buildChatCompletionsBody(request: LlmCallRequest, stream: boolean): Record<string, unknown> {
  const includeTools = Boolean(request.tools && request.tools.length > 0 && request.toolChoice !== "none");
  return {
    model: request.model,
    messages: request.messages,
    ...(includeTools ? { tools: request.tools, tool_choice: "auto" } : {}),
    ...(request.jsonObject ? { response_format: { type: "json_object" } } : {}),
    ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
  };
}

function normalizeChatToolCalls(raw: unknown): readonly ChatToolCall[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: ChatToolCall[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as { id?: unknown; type?: unknown; function?: { name?: unknown; arguments?: unknown } };
    if (typeof obj.id === "string" && typeof obj.function?.name === "string" && typeof obj.function?.arguments === "string") {
      out.push({
        id: obj.id,
        type: "function",
        function: { name: obj.function.name, arguments: obj.function.arguments },
      });
    }
  }
  return out.length > 0 ? out : undefined;
}

function extractResponsesOutput(
  output: unknown,
): { readonly content: string | null; readonly tool_calls?: readonly ChatToolCall[] | undefined } {
  if (!Array.isArray(output)) return { content: null };
  const textParts: string[] = [];
  const calls: ChatToolCall[] = [];

  for (const item of output) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (rec.type === "message" && Array.isArray(rec.content)) {
      for (const part of rec.content) {
        if (!part || typeof part !== "object") continue;
        const p = part as Record<string, unknown>;
        if ((p.type === "output_text" || p.type === "text") && typeof p.text === "string") {
          textParts.push(p.text);
        }
      }
    } else if (rec.type === "function_call" && typeof rec.name === "string") {
      const callId = typeof rec.call_id === "string" ? rec.call_id : typeof rec.id === "string" ? rec.id : "";
      if (callId) {
        calls.push({
          id: callId,
          type: "function",
          function: {
            name: rec.name,
            arguments: typeof rec.arguments === "string" ? rec.arguments : JSON.stringify(rec.arguments ?? {}),
          },
        });
      }
    }
  }

  return {
    content: textParts.length > 0 ? textParts.join("") : null,
    ...(calls.length > 0 ? { tool_calls: calls } : {}),
  };
}

class RetryableStreamError extends AgentError {}

function sanitizedStreamError(apiKey: string, code: unknown, status = 502): AgentError {
  const category = typeof code === "string" && /^[a-z0-9_-]{1,64}$/iu.test(code) && !code.includes(apiKey)
    ? ` (${code})`
    : "";
  return new AgentError(`中转服务 HTTP ${status}${category}`, status === 429 ? "provider_rate_limit" : "provider_error");
}

function requireCompleteResponse(status: unknown) {
  if (status === "incomplete" || status === "failed" || status === "cancelled" ||
      status === "in_progress" || status === "queued") {
    throw new AgentError("模型服务未完成生成响应", "provider_error");
  }
}

function requireCompleteChoice(reason: unknown) {
  if (reason === "length" || reason === "content_filter") {
    throw new AgentError("模型服务未完成输出", "provider_error");
  }
}

async function parseResponsesSse(
  response: Response,
  apiKey: string,
  flow: [AbortSignal, number, () => void],
  headerRequestId?: string,
): Promise<LlmCallResult> {
  let id: string | undefined;
  let model: string | undefined;
  let usage: ModelUsage = { prompt_tokens: null, cached_tokens: null };
  const textDeltas: string[] = [];
  let completedPayload: Record<string, unknown> | undefined;

  const toolSlots = new Map<string, { id: string; name: string; arguments: string }>();
  const indexToKey = new Map<number, string>();

  for await (const ev of readSseEvents(response, ...flow)) {
    const evType = typeof ev.type === "string" ? ev.type : "";
    if (evType === "error" || evType === "response.failed" || evType === "response.incomplete") {
      const errObj = (ev.error ?? (ev.response as { error?: unknown } | undefined)?.error) as
        | { code?: unknown; type?: unknown }
        | undefined;
      const code = errObj?.code ?? errObj?.type;
      if (evType !== "response.incomplete" && (code === "upstream_error" || code === "server_error" ||
          code === "upstream_overloaded" || code === "service_unavailable")) {
        throw new RetryableStreamError("模型事件流上游暂时失败 (" + code + ")", "provider_error");
      }
      throw sanitizedStreamError(apiKey, code);
    }
    if (evType === "response.created" && ev.response && typeof ev.response === "object") {
      const r = ev.response as Record<string, unknown>;
      if (typeof r.id === "string") id = r.id;
      if (typeof r.model === "string") model = r.model;
    } else if (evType === "response.output_text.delta" && typeof ev.delta === "string") {
      textDeltas.push(ev.delta);
    } else if (evType === "response.output_item.added" && ev.item && typeof ev.item === "object") {
      const item = ev.item as Record<string, unknown>;
      if (item.type === "function_call") {
        const key = typeof item.id === "string" ? item.id : `idx-${String(ev.output_index ?? toolSlots.size)}`;
        const callId = typeof item.call_id === "string" ? item.call_id : key;
        if (typeof ev.output_index === "number") indexToKey.set(ev.output_index, key);
        toolSlots.set(key, {
          id: callId,
          name: typeof item.name === "string" ? item.name : "",
          arguments: typeof item.arguments === "string" ? item.arguments : "",
        });
      }
    } else if (evType === "response.function_call_arguments.delta" && typeof ev.delta === "string") {
      const key =
        typeof ev.item_id === "string"
          ? ev.item_id
          : typeof ev.output_index === "number"
            ? indexToKey.get(ev.output_index)
            : undefined;
      if (key && toolSlots.has(key)) {
        toolSlots.get(key)!.arguments += ev.delta;
      }
    } else if (evType === "response.function_call_arguments.done" && typeof ev.arguments === "string") {
      const key =
        typeof ev.item_id === "string"
          ? ev.item_id
          : typeof ev.output_index === "number"
            ? indexToKey.get(ev.output_index)
            : undefined;
      if (key && toolSlots.has(key)) {
        toolSlots.get(key)!.arguments = ev.arguments;
      }
    } else if (evType === "response.output_item.done" && ev.item && typeof ev.item === "object") {
      const item = ev.item as Record<string, unknown>;
      if (item.type === "function_call") {
        const key = typeof item.id === "string" ? item.id : `idx-${String(ev.output_index ?? toolSlots.size)}`;
        const callId = typeof item.call_id === "string" ? item.call_id : key;
        toolSlots.set(key, {
          id: callId,
          name: typeof item.name === "string" ? item.name : toolSlots.get(key)?.name ?? "",
          arguments: typeof item.arguments === "string" ? item.arguments : toolSlots.get(key)?.arguments ?? "",
        });
      }
    } else if ((evType === "response.completed" || evType === "response.done") && ev.response && typeof ev.response === "object") {
      completedPayload = ev.response as Record<string, unknown>;
      requireCompleteResponse(completedPayload.status);
      if (typeof completedPayload.id === "string") id = completedPayload.id;
      if (typeof completedPayload.model === "string") model = completedPayload.model;
      usage = modelUsage(completedPayload.usage);
      break;
    }
  }

  if (!completedPayload) throw new AgentError("模型事件流提前关闭", "transport_disconnect");
  const fromCompleted = extractResponsesOutput(completedPayload.output);
  const streamedCalls: ChatToolCall[] = [];
  for (const slot of toolSlots.values()) {
    if (slot.id && slot.name) {
      streamedCalls.push({
        id: slot.id,
        type: "function",
        function: { name: slot.name, arguments: slot.arguments },
      });
    }
  }

  const content = fromCompleted.content ?? (textDeltas.length > 0 ? textDeltas.join("") : null);
  const tool_calls = fromCompleted.tool_calls ?? (streamedCalls.length > 0 ? streamedCalls : undefined);
  const request_id = headerRequestId ?? id;

  return {
    content,
    ...(tool_calls ? { tool_calls } : {}),
    ...(model ? { model } : {}),
    ...(id ? { id } : {}),
    ...(request_id && identifier.test(request_id) ? { request_id } : {}),
    usage,
    api_format: "responses",
  };
}

async function parseChatCompletionsSse(
  response: Response,
  flow: [AbortSignal, number, () => void],
  headerRequestId?: string,
): Promise<LlmCallResult> {
  let id: string | undefined;
  let model: string | undefined;
  let usage: ModelUsage = { prompt_tokens: null, cached_tokens: null };
  const contentParts: string[] = [];
  let finished = false;
  const toolSlots = new Map<number, { id: string; name: string; arguments: string }>();

  for await (const ev of readSseEvents(response, ...flow, () => { finished = true; })) {
    if (typeof ev.id === "string") id = ev.id;
    if (typeof ev.model === "string") model = ev.model;
    if (ev.usage) usage = modelUsage(ev.usage);
    const choices = Array.isArray(ev.choices) ? ev.choices : [];
    const choice = choices[0] as { delta?: Record<string, unknown>; finish_reason?: unknown } | undefined;
    requireCompleteChoice(choice?.finish_reason);
    if (typeof choice?.finish_reason === "string") finished = true;
    const delta = choice?.delta;
    if (!delta) continue;
    if (typeof delta.content === "string") contentParts.push(delta.content);
    if (Array.isArray(delta.tool_calls)) {
      for (const part of delta.tool_calls) {
        if (!part || typeof part !== "object") continue;
        const p = part as { index?: unknown; id?: unknown; function?: { name?: unknown; arguments?: unknown } };
        const idx = typeof p.index === "number" ? p.index : 0;
        const existing = toolSlots.get(idx) ?? { id: "", name: "", arguments: "" };
        if (typeof p.id === "string") existing.id = p.id;
        if (typeof p.function?.name === "string") existing.name += p.function.name;
        if (typeof p.function?.arguments === "string") existing.arguments += p.function.arguments;
        toolSlots.set(idx, existing);
      }
    }
  }

  if (!finished) throw new AgentError("模型事件流提前关闭", "transport_disconnect");
  const toolCalls: ChatToolCall[] = [...toolSlots.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, slot]) => slot)
    .filter(slot => slot.id && slot.name)
    .map(slot => ({
      id: slot.id,
      type: "function",
      function: { name: slot.name, arguments: slot.arguments },
    }));

  const request_id = headerRequestId ?? id;
  return {
    content: contentParts.length > 0 ? contentParts.join("") : null,
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    ...(model ? { model } : {}),
    ...(id ? { id } : {}),
    ...(request_id && identifier.test(request_id) ? { request_id } : {}),
    usage,
    api_format: "chat_completions",
  };
}

export interface ModelObservation {
  /** Number of HTTP sends, including transient retries. Omitted for one send. */
  readonly attempts?: number;
  readonly outcome?: "completed" | "failed" | "cancelled";
  readonly stream_retries?: number;
  readonly input_bytes: number | null;
  readonly text_bytes: number | null;
  readonly api_format: ResolvedLlmApiFormat;
  readonly usage: ModelUsage | null;
  readonly duration_ms: number;
  readonly timing_ms: Partial<Record<ModelTiming, number>>;
}

export async function callModel(params: {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly request: LlmCallRequest;
  readonly signal: AbortSignal;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly priority?: "foreground" | "background" | undefined;
  readonly task?: ModelTask | undefined;
  readonly deadlineMs?: number | (() => number) | undefined;
  readonly firstResponseMs?: number | undefined;
  readonly idleMs?: number | undefined;
  readonly observe?: ((observation: ModelObservation) => void) | undefined;
  readonly observeInput?: ((body: Record<string, unknown>) => void) | undefined;
  readonly beforeSend?: (() => Promise<readonly LlmMessage[]>) | undefined;
}): Promise<LlmCallResult> {
  const timing: Partial<Record<ModelTiming, number>> = {};
  let attempts = 0;
  const record = (stage: ModelTiming, ms: number) => {
    if (stage === "first_response") attempts++;
    recordTiming(params.request.model, params.task ?? "other", stage, ms);
    if (params.observe) timing[stage] = (timing[stage] ?? 0) + Math.round(ms);
  };
  let inputBytes: number | null = null;
  let textBytes: number | null = null;
  let usage: ModelUsage | null = null;
  let streamRetries = 0;
  let completed = false;
  const queued = performance.now();
  let release: (() => void) | undefined;
  let started: number | undefined;
  try {
    release = await acquireModelSlot(params.request.model, params.signal, params.priority ?? "foreground");
    started = performance.now();
    record("queue", started - queued);
    params.signal.throwIfAborted();
    const sendOnce = () => requestAndReadModel(params, record, params.observe ? (bytes, text) => {
      inputBytes = bytes;
      textBytes = text;
    } : undefined);
    // 流内失败发生在 HTTP 成功之后。只重取本次尚未交给工具执行器的回复。
    let result: LlmCallResult;
    try {
      result = await sendOnce();
    } catch (error) {
      const deadline = typeof params.deadlineMs === "function" ? params.deadlineMs() : params.deadlineMs;
      if (!(error instanceof RetryableStreamError) || attempts !== 1 || Date.now() + 1000 >= (deadline ?? Infinity)) throw error;
      await delay(1000, undefined, { signal: params.signal });
      record("backoff", 1000);
      params.signal.throwIfAborted();
      streamRetries++;
      result = await sendOnce();
    }
    completed = true;
    usage = result.usage;
    return result;
  } catch (error) {
    if (params.signal.aborted) record("cancelled", performance.now() - queued);
    if (started === undefined) record("queue", performance.now() - queued);
    throw error;
  } finally {
    if (started !== undefined) record("in_flight", performance.now() - started);
    release?.();
    if (params.observe) {
      params.observe({ outcome: completed ? "completed" : params.signal.aborted ? "cancelled" : "failed",
        ...(streamRetries && { stream_retries: streamRetries }), ...(attempts !== 1 && { attempts }), input_bytes: inputBytes, text_bytes: textBytes, api_format: resolveApiFormat(params.request.model, params.request.apiFormat),
        usage, duration_ms: Math.round(performance.now() - queued), timing_ms: timing });
    }
  }
}

async function requestAndReadModel(params: Parameters<typeof callModel>[0], record: NonNullable<TransportOptions["record"]>,
  measure?: (bytes: number, textBytes: number) => void): Promise<LlmCallResult> {
  const format = resolveApiFormat(params.request.model, params.request.apiFormat);
  const stream = resolveStream(format, params.request.stream);
  const url = endpointForFormat(params.baseUrl, format, params.request.model, stream);
  if (format === "anthropic" || format === "gemini") {
    const { generateNative } = await import("./native-model.js");
    const options = { deadlineMs: params.deadlineMs, firstResponseMs: params.firstResponseMs, record };
    const idle = params.idleMs ?? configuredTimeout("WORLDSIM_LLM_STREAM_IDLE_MS", 90_000);
    const result = await withRetries(async () => {
      params.signal.throwIfAborted();
      const messages = await params.beforeSend?.() ?? params.request.messages;
      params.signal.throwIfAborted();
      let readError: unknown;
      return generateNative(format, { ...params.request, messages }, url, params.apiKey, stream, params.signal,
        async init => {
          const raw = String(init.body);
          params.observeInput?.(JSON.parse(raw));
          measure?.(Buffer.byteLength(raw), messages.reduce((n, m) => n + Buffer.byteLength(m.content ?? ""), 0));
          const response = await timedFetch(params.signal, options, signal =>
            (params.fetchImpl ?? fetch)(url, { ...init, redirect: "error", signal }));
          if (!response.body) return response;
          const reader = response.body.getReader();
          const started = performance.now();
          return new Response(new ReadableStream<Uint8Array>({
            async pull(controller) {
              try {
                const chunk = await readModelChunk(reader, params.signal, idle, () => record("idle_timeout", idle));
                if (chunk.done) {
                  if (stream) record("stream", performance.now() - started);
                  controller.close();
                } else controller.enqueue(chunk.value);
              } catch (e) {
                readError = e;
                void reader.cancel().catch(() => {});
                controller.error(e);
              }
            },
            cancel: () => reader.cancel(),
          }), { status: response.status, headers: response.headers });
        }).catch(error => {
          // SDK 将读取失败包装成解析错误，恢复传输层的超时分类。
          if (readError instanceof AgentError) throw readError;
          throw error;
        });
    }, params.signal, options);
    if ("status" in result) throw await modelFailure(result, params.apiKey);
    return result;
  }
  const encode = (request: LlmCallRequest) => {
    const body = format === "responses" ? buildResponsesBody(request, stream) : buildChatCompletionsBody(request, stream);
    params.observeInput?.(body);
    if (measure) measure(Buffer.byteLength(JSON.stringify(body)),
      request.messages.reduce((sum, message) => sum + Buffer.byteLength(message.content ?? ""), 0));
    return body;
  };
  const beforeSend = params.beforeSend;
  const body = beforeSend ? null : encode(params.request);
  const response = await requestModel(url, params.apiKey, body, params.signal, params.fetchImpl, {
    deadlineMs: params.deadlineMs, firstResponseMs: params.firstResponseMs, record,
    ...(beforeSend ? { prepareBody: async () => encode({ ...params.request, messages: await beforeSend() }) } : {}),
  });
  if (!response.ok) throw await modelFailure(response, params.apiKey);

  const headerRequestId = response.headers.get("x-request-id") ?? response.headers.get("x-oneapi-request-id") ?? undefined;
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  const idleMs = params.idleMs ?? configuredTimeout("WORLDSIM_LLM_STREAM_IDLE_MS", 90_000);
  const onTimeout = () => record("idle_timeout", idleMs);

  if (contentType.includes("text/event-stream")) {
    const started = performance.now();
    const flow: [AbortSignal, number, () => void] = [params.signal, idleMs, onTimeout];
    try {
      return format === "responses"
        ? await parseResponsesSse(response, params.apiKey, flow, headerRequestId)
        : await parseChatCompletionsSse(response, flow, headerRequestId);
    } finally {
      record("stream", performance.now() - started);
    }
  }

  const raw = await readModelJson(response, params.signal, idleMs, onTimeout) as Record<string, unknown> | null;
  if (format === "responses") {
    requireCompleteResponse(raw?.status);
    const id = typeof raw?.id === "string" ? raw.id : undefined;
    const model = typeof raw?.model === "string" ? raw.model : undefined;
    const extracted = extractResponsesOutput(raw?.output);
    const request_id = headerRequestId ?? id;
    return {
      content: extracted.content,
      ...(extracted.tool_calls ? { tool_calls: extracted.tool_calls } : {}),
      ...(model ? { model } : {}),
      ...(id ? { id } : {}),
      ...(request_id && identifier.test(request_id) ? { request_id } : {}),
      usage: modelUsage(raw?.usage),
      api_format: "responses",
    };
  }

  const chatReply = raw as ChatCompletionReply | null;
  const id = typeof chatReply?.id === "string" ? chatReply.id : undefined;
  const model = typeof chatReply?.model === "string" ? chatReply.model : undefined;
  const rawChoices = Array.isArray(raw?.choices) ? raw.choices as { finish_reason?: unknown }[] : [];
  requireCompleteChoice(rawChoices[0]?.finish_reason);
  const msg = chatReply?.choices?.[0]?.message;
  const tool_calls = normalizeChatToolCalls(msg?.tool_calls);
  const request_id = headerRequestId ?? id;
  return {
    content: typeof msg?.content === "string" ? msg.content : null,
    ...(tool_calls ? { tool_calls } : {}),
    ...(model ? { model } : {}),
    ...(id ? { id } : {}),
    ...(request_id && identifier.test(request_id) ? { request_id } : {}),
    usage: modelUsage(chatReply?.usage),
    api_format: "chat_completions",
  };
}

export function stripJsonFence(raw: string): string {
  return raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu, "$1").trim();
}

export interface SeatCredentialOverride {
  readonly id: string;
  readonly model?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly apiKey?: string | undefined;
  readonly apiKeyEnv?: string | undefined;
  readonly apiFormat?: LlmApiFormat | undefined;
  readonly stream?: boolean | undefined;
  readonly store?: boolean | undefined;
  readonly promptCacheKey?: string | undefined;
}

export interface ResolvedSeatCredentials {
  readonly model: string;
  readonly baseUrl: string;
  readonly endpointUrl: string;
  readonly apiKey: string;
  readonly apiFormat: ResolvedLlmApiFormat;
  readonly stream: boolean;
  readonly store: boolean;
  readonly promptCacheKey?: string | undefined;
}

export function resolveSeatCredentials(
  seat: SeatCredentialOverride,
  defaults: {
    readonly model: string;
    readonly baseUrl: string;
    readonly apiKey: string;
    readonly apiFormat?: LlmApiFormat | undefined;
    readonly stream?: boolean | undefined;
    readonly store?: boolean | undefined;
    readonly promptCacheKey?: string | undefined;
  },
): ResolvedSeatCredentials {
  const model = seat.model ?? defaults.model;
  const baseUrl = seat.baseUrl ?? defaults.baseUrl;
  const sameEndpoint = endpoint(baseUrl).href === endpoint(defaults.baseUrl).href;
  const apiKey = seat.apiKey ?? (seat.apiKeyEnv ? process.env[seat.apiKeyEnv]?.trim() : sameEndpoint ? defaults.apiKey : undefined);
  if (!identifier.test(model) || !apiKey?.trim()) {
    throw new Error(`席位 ${seat.id} 的模型或凭据配置无效`);
  }
  const apiFormat = resolveApiFormat(model, seat.apiFormat ?? defaults.apiFormat);
  const stream = resolveStream(apiFormat, seat.stream ?? defaults.stream);
  const store = seat.store ?? defaults.store ?? false;
  const promptCacheKey = seat.promptCacheKey ?? defaults.promptCacheKey;
  return {
    model,
    baseUrl,
    endpointUrl: endpointForFormat(baseUrl, apiFormat, model, stream),
    apiKey: apiKey.trim(),
    apiFormat,
    stream,
    store,
    ...(promptCacheKey ? { promptCacheKey } : {}),
  };
}
