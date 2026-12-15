import { type ResolvedLlmApiFormat, type LlmApiFormat, apiFormats, identifier } from "./contracts.js";
import { createHash } from "node:crypto";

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
