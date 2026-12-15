import { type ResolvedLlmApiFormat, type LlmCallRequest, type LlmMessage, type LlmCallResult, AgentError, identifier, type ChatCompletionReply } from "./contracts.js";
import { type ModelUsage } from "../memory.js";
import { type ModelTiming, type ModelTask, recordTiming, modelUsage } from "./metrics.js";
import { acquireModelSlot } from "../model-concurrency.js";
import { RetryableStreamError, type TransportOptions, configuredTimeout, withRetries, timedFetch, readModelChunk, requestModel, readModelJson } from "./transport.js";
import { setTimeout as delay } from "node:timers/promises";
import { resolveApiFormat, resolveStream, endpointForFormat } from "./routing.js";
import { modelFailure } from "./errors.js";
import { buildResponsesBody, buildChatCompletionsBody, extractResponsesOutput, normalizeChatToolCalls } from "./openai.js";
import { parseResponsesSse, parseChatCompletionsSse, requireCompleteResponse, requireCompleteChoice } from "./streaming.js";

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
    const { generateNative } = await import("../native-model.js");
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
