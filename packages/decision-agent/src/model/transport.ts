import { type ModelTiming } from "./metrics.js";
import { AgentError, type LlmCallResult } from "./contracts.js";
import { setTimeout as delay } from "node:timers/promises";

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

class RetryableStreamError extends AgentError {}

export { readSseEvents, RetryableStreamError, type TransportOptions, configuredTimeout, withRetries, timedFetch, readModelChunk, readModelJson };
