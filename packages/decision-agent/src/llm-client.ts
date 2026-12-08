import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { ModelUsage } from "./memory.js";

export const identifier = /^[^\s\u0000-\u001f\u007f]{1,160}$/u;

export class AgentError extends Error {}

export interface ChatToolCall {
  readonly id: string;
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly arguments: string;
  };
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
  prompt_tokens_details: z.object({ cached_tokens: z.unknown().optional() }).nullish(),
});

export function modelUsage(value: unknown): ModelUsage {
  const response = usageFields.safeParse(value);
  if (!response.success) return { prompt_tokens: null, cached_tokens: null };
  const promptTokens = tokenCount.safeParse(response.data.prompt_tokens).data ?? null;
  const cachedTokens = tokenCount.safeParse(response.data.prompt_tokens_details?.cached_tokens).data ?? null;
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
  return new AgentError("中转服务 HTTP " + response.status + category);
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

async function send(url: string, token: string, body: unknown, signal: AbortSignal, fetchImpl: typeof fetch): Promise<Response> {
  return fetchImpl(url, {
    method: "POST",
    redirect: "error",
    signal,
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export async function requestModel(
  url: string,
  token: string,
  body: unknown,
  signal: AbortSignal,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<Response> {
  let reply = await send(url, token, body, signal, fetchImpl);
  for (const backoff of [1000, 2000]) {
    if (reply.status !== 429) return reply;
    const retryAfter = reply.headers.get("retry-after");
    const milliseconds = retryAfter === null
      ? NaN
      : /^\d+$/u.test(retryAfter)
        ? Number(retryAfter) * 1000
        : Date.parse(retryAfter) - Date.now();
    await reply.body?.cancel();
    await delay(
      Number.isFinite(milliseconds) ? Math.max(0, Math.min(milliseconds, 2_147_483_647)) : backoff,
      undefined,
      { signal },
    );
    reply = await send(url, token, body, signal, fetchImpl);
  }
  return reply;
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
}

export interface ResolvedSeatCredentials {
  readonly model: string;
  readonly baseUrl: string;
  readonly endpointUrl: string;
  readonly apiKey: string;
}

export function resolveSeatCredentials(
  seat: SeatCredentialOverride,
  defaults: { readonly model: string; readonly baseUrl: string; readonly apiKey: string },
): ResolvedSeatCredentials {
  const model = seat.model ?? defaults.model;
  const baseUrl = seat.baseUrl ?? defaults.baseUrl;
  const apiKey = seat.apiKey ?? (seat.apiKeyEnv ? process.env[seat.apiKeyEnv]?.trim() : undefined) ?? defaults.apiKey;
  if (!identifier.test(model) || !apiKey?.trim()) {
    throw new Error(`席位 ${seat.id} 的模型或凭据配置无效`);
  }
  return {
    model,
    baseUrl,
    endpointUrl: modelEndpoint(baseUrl),
    apiKey: apiKey.trim(),
  };
}
