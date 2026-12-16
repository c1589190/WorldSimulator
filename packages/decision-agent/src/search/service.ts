import { createHash } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DeepSeekSearchProvider, type DeepSeekSearchOptions } from "./deepseek.js";
import {
  WebResearchError,
  type WebFetchRequest,
  type WebFetchResponse,
  type WebResearchAuditEntry,
  type WebResearchContext,
  type WebSearchHit,
  type WebSearchProvider,
  type WebSearchRequest,
  type WebSearchResponse,
} from "./types.js";

export type SearchProviderConfig =
  | ({ readonly provider: "deepseek" } & DeepSeekSearchOptions)
  | { readonly provider: "custom"; readonly instance: WebSearchProvider };

export interface WebResearchToolOptions {
  readonly provider: WebSearchProvider;
  readonly cacheDbPath?: string | undefined;
  readonly maxCallsPerRound?: number | undefined;
  readonly cacheTtlMs?: number | undefined;
  readonly maxSnippetChars?: number | undefined;
  readonly maxFetchChars?: number | undefined;
  readonly blockSpoilers?: boolean | undefined;
}

function isPrivateOrLocalIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4 || parts.some(part => !/^\d+$/u.test(part))) return false;
  const nums = parts.map(Number);
  if (nums.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = nums as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isBlockedIpLiteral(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/gu, "").replace(/\.+$/u, "").toLowerCase();
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  if (/^(?:0x[0-9a-f]+|\d+)$/iu.test(host)) return true;
  if (/^0\d*\./u.test(host) && host.split(".").length === 4) return true;
  if (isPrivateOrLocalIpv4(host)) return true;

  if (host.includes(":")) {
    if (host === "::" || host === "::1" || host === "0:0:0:0:0:0:0:1" || host === "0:0:0:0:0:0:0:0") {
      return true;
    }
    if (host.startsWith("fc") || host.startsWith("fd")) return true;
    if (/^fe[89ab]/u.test(host)) return true;
    const v4Mapped = host.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/u);
    if (v4Mapped?.[1] && isPrivateOrLocalIpv4(v4Mapped[1])) return true;
    if (host.startsWith("::ffff:")) return true;
  }
  return false;
}

export function validatePublicHttpUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new WebResearchError("SSRF_BLOCKED", `无效的 URL: ${rawUrl}`);
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new WebResearchError("SSRF_BLOCKED", `仅允许 HTTP(S) URL: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new WebResearchError("SSRF_BLOCKED", "URL 不允许包含嵌入凭据");
  }
  if (isBlockedIpLiteral(parsed.hostname)) {
    throw new WebResearchError("SSRF_BLOCKED", `禁止访问内网或本地地址: ${parsed.hostname}`);
  }
  return parsed.href;
}

export function detectSpoilerFlags(
  simDate: string | undefined,
  texts: { readonly query?: string | undefined; readonly results?: readonly string[] | undefined },
): readonly string[] {
  const yearMatch = simDate?.match(/^(\d{4})/u);
  if (!yearMatch?.[1]) return [];
  const simYear = Number(yearMatch[1]);
  const flags: string[] = [];
  const seen = new Set<string>();

  const scan = (prefix: string, text: string): void => {
    let added = 0;
    const matches = text.matchAll(/\b(19\d{2}|20\d{2})\b/gu);
    for (const match of matches) {
      const year = Number(match[1]);
      if (year > simYear) {
        const flag = `${prefix}:${year}`;
        if (!seen.has(flag)) {
          seen.add(flag);
          flags.push(flag);
          added += 1;
          if (added >= 8) break;
        }
      }
    }
  };

  if (texts.query) scan("query_future_year", texts.query);
  if (texts.results) {
    for (const text of texts.results) {
      if (text) scan("result_future_year", text);
    }
  }
  return flags;
}

function truncateHit(hit: WebSearchHit, maxSnippetChars: number, maxFetchChars: number): WebSearchHit {
  const snippet = hit.snippet.slice(0, maxSnippetChars);
  const summary = hit.summary?.slice(0, maxSnippetChars);
  const content = hit.content?.slice(0, maxFetchChars);
  return {
    title: hit.title.slice(0, 300),
    url: hit.url,
    snippet,
    ...(summary !== undefined ? { summary } : {}),
    ...(content !== undefined ? { content } : {}),
    ...(hit.rerank_score !== undefined ? { rerank_score: hit.rerank_score } : {}),
  };
}

export function createSearchProvider(config: SearchProviderConfig): WebSearchProvider {
  if (config.provider === "custom") return config.instance;
  return new DeepSeekSearchProvider(config);
}

export class WebResearchTool {
  private readonly provider: WebSearchProvider;
  private readonly db: DatabaseSync;
  private readonly maxCallsPerRound: number | undefined;
  private readonly cacheTtlMs: number;
  private readonly maxSnippetChars: number;
  private readonly maxFetchChars: number;
  private readonly blockSpoilers: boolean;

  constructor(options: WebResearchToolOptions) {
    if (options.maxCallsPerRound !== undefined && (!Number.isSafeInteger(options.maxCallsPerRound) || options.maxCallsPerRound < 1)) {
      throw new Error('maxCallsPerRound 须为正整数');
    }
    this.maxCallsPerRound = options.maxCallsPerRound;
    this.provider = options.provider;
    const dbPath = options.cacheDbPath ?? ":memory:";
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ":memory:") chmodSync(dbPath, 0o600);
    this.cacheTtlMs = Math.max(0, options.cacheTtlMs ?? 7 * 24 * 60 * 60 * 1000);
    this.maxSnippetChars = Math.max(100, options.maxSnippetChars ?? 800);
    this.maxFetchChars = Math.max(500, options.maxFetchChars ?? 12_000);
    this.blockSpoilers = options.blockSpoilers ?? false;

    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS web_cache (
        cache_key TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        op TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS web_audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        seat_id TEXT NOT NULL,
        round_id TEXT NOT NULL,
        sim_date TEXT,
        provider TEXT NOT NULL,
        op TEXT NOT NULL,
        query_or_url TEXT NOT NULL,
        cached INTEGER NOT NULL,
        quota_consumed INTEGER NOT NULL,
        result_count INTEGER NOT NULL,
        spoiler_flags_json TEXT NOT NULL,
        error_code TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_web_audit_quota
        ON web_audit(seat_id, round_id, quota_consumed);
      PRAGMA user_version=1;
    `);
  }

  private usedQuota(seatId: string, roundId: string): number {
    const row = this.db.prepare(
      "SELECT COUNT(*) AS cnt FROM web_audit WHERE seat_id=? AND round_id=? AND quota_consumed=1",
    ).get(seatId, roundId);
    return Number(row?.cnt ?? 0);
  }

  remainingQuota(seatId: string, roundId: string): number | null {
    if (this.maxCallsPerRound === undefined) return null;
    return Math.max(0, this.maxCallsPerRound - this.usedQuota(seatId, roundId));
  }

  private recordAudit(entry: {
    readonly ctx: WebResearchContext;
    readonly op: "search" | "fetch";
    readonly queryOrUrl: string;
    readonly cached: boolean;
    readonly quotaConsumed: boolean;
    readonly resultCount: number;
    readonly spoilerFlags: readonly string[];
    readonly errorCode?: string | undefined;
  }): void {
    this.db.prepare(
      `INSERT INTO web_audit(
        seat_id, round_id, sim_date, provider, op, query_or_url,
        cached, quota_consumed, result_count, spoiler_flags_json, error_code, created_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      entry.ctx.seatId,
      entry.ctx.roundId,
      entry.ctx.simDate ?? null,
      this.provider.name,
      entry.op,
      entry.queryOrUrl,
      entry.cached ? 1 : 0,
      entry.quotaConsumed ? 1 : 0,
      entry.resultCount,
      JSON.stringify(entry.spoilerFlags),
      entry.errorCode ?? null,
      new Date().toISOString(),
    );
  }

  private cacheKey(input: Record<string, unknown>): string {
    return createHash("sha256").update(JSON.stringify(input)).digest("hex");
  }

  private readCache<T>(key: string): T | undefined {
    if (this.cacheTtlMs <= 0) return undefined;
    const row = this.db.prepare(
      "SELECT payload_json, created_at_ms FROM web_cache WHERE cache_key=?",
    ).get(key);
    if (!row) return undefined;
    const age = Date.now() - Number(row.created_at_ms);
    if (age > this.cacheTtlMs) {
      this.db.prepare("DELETE FROM web_cache WHERE cache_key=?").run(key);
      return undefined;
    }
    return JSON.parse(String(row.payload_json)) as T;
  }

  private writeCache(key: string, op: "search" | "fetch", payload: unknown): void {
    if (this.cacheTtlMs <= 0) return;
    this.db.prepare(
      `INSERT INTO web_cache(cache_key, provider, op, payload_json, created_at_ms)
       VALUES(?,?,?,?,?)
       ON CONFLICT(cache_key) DO UPDATE SET
         payload_json = excluded.payload_json,
         created_at_ms = excluded.created_at_ms`,
    ).run(key, this.provider.name, op, JSON.stringify(payload), Date.now());
  }

  async search(
    ctx: WebResearchContext,
    request: WebSearchRequest,
    signal?: AbortSignal,
  ): Promise<WebSearchResponse> {
    const query = request.query.trim();
    if (!query) {
      throw new WebResearchError("INVALID_REQUEST", "搜索关键词不能为空");
    }
    const remaining = this.remainingQuota(ctx.seatId, ctx.roundId);
    if (remaining === 0) {
      this.recordAudit({
        ctx, op: "search", queryOrUrl: query, cached: false, quotaConsumed: false,
        resultCount: 0, spoilerFlags: [], errorCode: "QUOTA_EXCEEDED",
      });
      throw new WebResearchError("QUOTA_EXCEEDED", `本轮搜索配额已用尽 (上限 ${this.maxCallsPerRound})`);
    }

    const querySpoilers = detectSpoilerFlags(ctx.simDate, { query });
    if (this.blockSpoilers && querySpoilers.length > 0) {
      this.recordAudit({
        ctx, op: "search", queryOrUrl: query, cached: false, quotaConsumed: false,
        resultCount: 0, spoilerFlags: querySpoilers, errorCode: "SPOILER_BLOCKED",
      });
      throw new WebResearchError(
        "SPOILER_BLOCKED",
        `搜索查询包含超出当前时间线 (${ctx.simDate}) 的未来年份: ${querySpoilers.join(", ")}`,
      );
    }

    const count = Math.max(1, Math.min(50, Math.trunc(request.count ?? 8)));
    const key = this.cacheKey({
      provider: this.provider.name,
      op: "search",
      query: query.toLowerCase(),
      count,
      localization: request.localization ?? null,
      need_content: request.need_content ?? false,
    });

    let results: readonly WebSearchHit[];
    let cached = false;
    const cachedHits = this.readCache<WebSearchHit[]>(key);
    if (cachedHits) {
      results = cachedHits;
      cached = true;
    } else {
      try {
        const raw = await this.provider.search({ ...request, query, count }, signal);
        results = raw.results.map(hit => truncateHit(hit, this.maxSnippetChars, this.maxFetchChars));
        this.writeCache(key, "search", results);
      } catch (error) {
        const code = error instanceof WebResearchError ? error.code : "PROVIDER_UNAVAILABLE";
        this.recordAudit({
          ctx, op: "search", queryOrUrl: query, cached: false, quotaConsumed: false,
          resultCount: 0, spoilerFlags: querySpoilers, errorCode: code,
        });
        throw error;
      }
    }

    const spoilerFlags = detectSpoilerFlags(ctx.simDate, {
      query,
      results: results.flatMap(r => [r.title, r.snippet, r.summary ?? ""]),
    });
    this.recordAudit({
      ctx, op: "search", queryOrUrl: query, cached, quotaConsumed: true,
      resultCount: results.length, spoilerFlags,
    });

    return {
      provider: this.provider.name,
      query,
      cached,
      results,
      spoiler_flags: spoilerFlags,
      remaining_quota: this.remainingQuota(ctx.seatId, ctx.roundId),
    };
  }

  async fetch(
    ctx: WebResearchContext,
    request: WebFetchRequest,
    signal?: AbortSignal,
  ): Promise<WebFetchResponse> {
    let safeUrl: string;
    try {
      safeUrl = validatePublicHttpUrl(request.url);
    } catch (error) {
      const code = error instanceof WebResearchError ? error.code : "SSRF_BLOCKED";
      this.recordAudit({
        ctx, op: "fetch", queryOrUrl: request.url, cached: false, quotaConsumed: false,
        resultCount: 0, spoilerFlags: [], errorCode: code,
      });
      throw error;
    }

    if (!this.provider.fetch) {
      throw new WebResearchError("UNSUPPORTED_OP", `当前搜索提供方 ${this.provider.name} 不支持 fetch`);
    }

    const remaining = this.remainingQuota(ctx.seatId, ctx.roundId);
    if (remaining === 0) {
      this.recordAudit({
        ctx, op: "fetch", queryOrUrl: safeUrl, cached: false, quotaConsumed: false,
        resultCount: 0, spoilerFlags: [], errorCode: "QUOTA_EXCEEDED",
      });
      throw new WebResearchError("QUOTA_EXCEEDED", `本轮网页研究配额已用尽 (上限 ${this.maxCallsPerRound})`);
    }

    const key = this.cacheKey({
      provider: this.provider.name,
      op: "fetch",
      url: safeUrl,
    });

    let title: string | undefined;
    let content: string;
    let truncated: boolean;
    let cached = false;

    const cachedPayload = this.readCache<{
      readonly title?: string | undefined;
      readonly content: string;
      readonly truncated: boolean;
    }>(key);

    if (cachedPayload) {
      title = cachedPayload.title;
      content = cachedPayload.content;
      truncated = cachedPayload.truncated;
      cached = true;
    } else {
      try {
        const fetched = await this.provider.fetch({ url: safeUrl }, signal);
        title = fetched.title?.slice(0, 300);
        truncated = fetched.content.length > this.maxFetchChars;
        content = fetched.content.slice(0, this.maxFetchChars);
        this.writeCache(key, "fetch", { ...(title !== undefined ? { title } : {}), content, truncated });
      } catch (error) {
        const code = error instanceof WebResearchError ? error.code : "PROVIDER_UNAVAILABLE";
        this.recordAudit({
          ctx, op: "fetch", queryOrUrl: safeUrl, cached: false, quotaConsumed: false,
          resultCount: 0, spoilerFlags: [], errorCode: code,
        });
        throw error;
      }
    }

    const spoilerFlags = detectSpoilerFlags(ctx.simDate, {
      query: safeUrl,
      results: [title ?? "", content],
    });
    this.recordAudit({
      ctx, op: "fetch", queryOrUrl: safeUrl, cached, quotaConsumed: true,
      resultCount: content.length > 0 ? 1 : 0, spoilerFlags,
    });

    return {
      provider: this.provider.name,
      url: safeUrl,
      cached,
      ...(title !== undefined ? { title } : {}),
      content,
      truncated,
      spoiler_flags: spoilerFlags,
      remaining_quota: this.remainingQuota(ctx.seatId, ctx.roundId),
    };
  }

  auditLog(options?: {
    readonly seatId?: string | undefined;
    readonly roundId?: string | undefined;
    readonly onlySpoilers?: boolean | undefined;
    readonly limit?: number | undefined;
  }): readonly WebResearchAuditEntry[] {
    const clauses = ["1=1"];
    const params: (string | number)[] = [];
    if (options?.seatId) {
      clauses.push("seat_id = ?");
      params.push(options.seatId);
    }
    if (options?.roundId) {
      clauses.push("round_id = ?");
      params.push(options.roundId);
    }
    if (options?.onlySpoilers) {
      clauses.push("spoiler_flags_json <> '[]'");
    }
    const limit = Math.max(1, Math.min(options?.limit ?? 100, 1000));
    params.push(limit);

    const rows = this.db.prepare(
      `SELECT seq, seat_id, round_id, sim_date, provider, op, query_or_url,
              cached, quota_consumed, result_count, spoiler_flags_json, error_code, created_at
       FROM web_audit WHERE ${clauses.join(" AND ")} ORDER BY seq DESC LIMIT ?`,
    ).all(...params);

    return rows.map(row => ({
      seq: Number(row.seq),
      seat_id: String(row.seat_id),
      round_id: String(row.round_id),
      sim_date: row.sim_date === null || row.sim_date === undefined ? null : String(row.sim_date),
      provider: String(row.provider),
      op: row.op === "fetch" ? "fetch" : "search",
      query_or_url: String(row.query_or_url),
      cached: Number(row.cached) === 1,
      quota_consumed: Number(row.quota_consumed) === 1,
      result_count: Number(row.result_count),
      spoiler_flags: JSON.parse(String(row.spoiler_flags_json)) as string[],
      error_code: row.error_code === null || row.error_code === undefined ? null : String(row.error_code),
      created_at: String(row.created_at),
    }));
  }

  close(): void {
    this.db.close();
  }
}
