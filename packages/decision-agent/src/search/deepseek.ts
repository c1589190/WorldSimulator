import { setTimeout as delay } from "node:timers/promises";
import {
  WebResearchError,
  type WebFetchRequest,
  type WebSearchHit,
  type WebSearchProvider,
  type WebSearchRequest,
} from "./types.js";

export interface DeepSeekSearchOptions {
  readonly apiKey?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}

function scrubSecret(text: string, secret: string): string {
  if (!secret || secret.length < 4) return text;
  return text.split(secret).join("[REDACTED]");
}

function normalizeEndpoint(rawBaseUrl: string, suffix: string): string {
  let url: URL;
  try {
    url = new URL(rawBaseUrl);
  } catch {
    throw new WebResearchError("INVALID_REQUEST", `无效的搜索服务端点 URL: ${rawBaseUrl}`);
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new WebResearchError("INVALID_REQUEST", "搜索服务端点须为不含凭据、查询参数和片段的 HTTP(S) URL");
  }
  const basePath = url.pathname.replace(/\/+$/u, "");
  const v1Path = basePath.endsWith("/v1") ? basePath : `${basePath}/v1`;
  url.pathname = `${v1Path}${suffix}`;
  return url.href;
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asOptionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseSearchHits(payload: unknown): WebSearchHit[] {
  if (!payload || typeof payload !== "object") return [];
  const obj = payload as Record<string, unknown>;
  const dataObj = obj.data && typeof obj.data === "object" && !Array.isArray(obj.data)
    ? (obj.data as Record<string, unknown>)
    : undefined;
  const rawList = Array.isArray(obj.results)
    ? obj.results
    : Array.isArray(dataObj?.results)
      ? dataObj.results
      : Array.isArray(obj.data)
        ? obj.data
        : [];

  const hits: WebSearchHit[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const title = asOptionalString(row.title) ?? "(无标题)";
    const url = asOptionalString(row.url) ?? "";
    const snippet = asOptionalString(row.snippet) ?? asOptionalString(row.summary) ?? "";
    const summary = asOptionalString(row.summary);
    const content = asOptionalString(row.content);
    const rerankScore = asOptionalNumber(row.rerank_score ?? row.score);
    hits.push({
      title,
      url,
      snippet,
      ...(summary !== undefined ? { summary } : {}),
      ...(content !== undefined ? { content } : {}),
      ...(rerankScore !== undefined ? { rerank_score: rerankScore } : {}),
    });
  }
  return hits;
}

function parseFetchBody(payload: unknown): { readonly title?: string | undefined; readonly content: string } {
  if (typeof payload === "string") {
    return { content: payload };
  }
  if (!payload || typeof payload !== "object") {
    return { content: "" };
  }
  const obj = payload as Record<string, unknown>;
  const nested =
    (obj.data && typeof obj.data === "object" ? (obj.data as Record<string, unknown>) : undefined) ??
    (obj.result && typeof obj.result === "object" ? (obj.result as Record<string, unknown>) : undefined);
  const content =
    asOptionalString(obj.content) ??
    asOptionalString(obj.markdown) ??
    asOptionalString(obj.text) ??
    asOptionalString(nested?.content) ??
    asOptionalString(nested?.markdown) ??
    asOptionalString(nested?.text) ??
    "";
  const title = asOptionalString(obj.title) ?? asOptionalString(nested?.title);
  return {
    ...(title !== undefined ? { title } : {}),
    content,
  };
}

export class DeepSeekSearchProvider implements WebSearchProvider {
  readonly name = "deepseek";
  private readonly apiKey: string;
  private readonly searchUrl: string;
  private readonly fetchUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: DeepSeekSearchOptions = {}) {
    const apiKey = (options.apiKey ?? process.env.DEEPSEEK_API_KEY ?? "").trim();
    if (!apiKey) {
      throw new WebResearchError("PROVIDER_UNAVAILABLE", "DEEPSEEK_API_KEY 未配置");
    }
    const baseUrl = (options.baseUrl ?? process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com").trim();
    this.apiKey = apiKey;
    this.searchUrl = normalizeEndpoint(baseUrl, "/tools/search");
    this.fetchUrl = normalizeEndpoint(baseUrl, "/tools/fetch");
    this.timeoutMs = Math.max(1000, options.timeoutMs ?? 20_000);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  private buildSignal(externalSignal?: AbortSignal): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    return externalSignal ? AbortSignal.any([externalSignal, timeoutSignal]) : timeoutSignal;
  }

  private async postJson(url: string, body: unknown, signal: AbortSignal): Promise<Response> {
    const send = () =>
      this.fetchImpl(url, {
        method: "POST",
        redirect: "error",
        signal,
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });

    let response = await send();
    if (response.status === 429) {
      const retryAfter = response.headers.get("retry-after");
      const parsedMs = retryAfter === null
        ? NaN
        : /^\d+$/u.test(retryAfter)
          ? Number(retryAfter) * 1000
          : Date.parse(retryAfter) - Date.now();
      const waitMs = Number.isFinite(parsedMs) ? Math.max(0, Math.min(parsedMs, 2000)) : 1000;
      await response.body?.cancel();
      await delay(waitMs, undefined, { signal });
      response = await send();
    }
    return response;
  }

  private async toHttpError(response: Response, op: "search" | "fetch"): Promise<WebResearchError> {
    let detail = "";
    try {
      const raw = await response.text();
      if (raw) {
        const sanitized = scrubSecret(raw, this.apiKey).replace(/\s+/gu, " ").trim().slice(0, 180);
        if (sanitized) detail = `: ${sanitized}`;
      }
    } catch {
      detail = "";
    }
    return new WebResearchError(
      "PROVIDER_HTTP_ERROR",
      `DeepSeek ${op} HTTP ${response.status}${detail}`,
      response.status,
    );
  }

  async search(
    request: WebSearchRequest,
    externalSignal?: AbortSignal,
  ): Promise<{ readonly results: readonly WebSearchHit[] }> {
    const trimmedQuery = request.query.trim();
    if (!trimmedQuery) {
      throw new WebResearchError("INVALID_REQUEST", "搜索关键词不能为空");
    }
    const query = trimmedQuery.slice(0, 128);
    const count = Math.max(1, Math.min(50, Math.trunc(request.count ?? 8)));
    const payload: Record<string, unknown> = {
      query,
      count,
      need_content: request.need_content ?? false,
    };
    if (request.ori_question?.trim()) {
      payload.ori_question = request.ori_question.trim().slice(0, 256);
    }
    if (request.localization?.trim()) {
      payload.localization = request.localization.trim().slice(0, 32);
    }

    const signal = this.buildSignal(externalSignal);
    let response: Response;
    try {
      response = await this.postJson(this.searchUrl, payload, signal);
    } catch (error) {
      const msg = error instanceof Error ? scrubSecret(error.message, this.apiKey) : "网络请求失败";
      throw new WebResearchError("PROVIDER_UNAVAILABLE", `DeepSeek search 调用失败: ${msg}`);
    }
    if (!response.ok) {
      throw await this.toHttpError(response, "search");
    }
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      throw new WebResearchError("PROVIDER_HTTP_ERROR", "DeepSeek search 返回非 JSON 响应", response.status);
    }
    return { results: parseSearchHits(json) };
  }

  async fetch(
    request: WebFetchRequest,
    externalSignal?: AbortSignal,
  ): Promise<{ readonly title?: string | undefined; readonly content: string }> {
    const url = request.url.trim();
    if (!url) {
      throw new WebResearchError("INVALID_REQUEST", "抓取目标 URL 不能为空");
    }
    const signal = this.buildSignal(externalSignal);
    let response: Response;
    try {
      response = await this.postJson(this.fetchUrl, { url }, signal);
    } catch (error) {
      const msg = error instanceof Error ? scrubSecret(error.message, this.apiKey) : "网络请求失败";
      throw new WebResearchError("PROVIDER_UNAVAILABLE", `DeepSeek fetch 调用失败: ${msg}`);
    }
    if (!response.ok) {
      throw await this.toHttpError(response, "fetch");
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.toLowerCase().includes("application/json")) {
      let json: unknown;
      try {
        json = await response.json();
      } catch {
        throw new WebResearchError("PROVIDER_HTTP_ERROR", "DeepSeek fetch 返回无效 JSON", response.status);
      }
      return parseFetchBody(json);
    }
    const text = await response.text();
    try {
      const maybeJson = JSON.parse(text) as unknown;
      if (maybeJson && typeof maybeJson === "object") {
        return parseFetchBody(maybeJson);
      }
    } catch {
      // Response is plain text or markdown.
    }
    return { content: text };
  }
}
