export type WebResearchErrorCode =
  | "INVALID_REQUEST"
  | "QUOTA_EXCEEDED"
  | "PROVIDER_UNAVAILABLE"
  | "PROVIDER_HTTP_ERROR"
  | "SSRF_BLOCKED"
  | "SPOILER_BLOCKED"
  | "UNSUPPORTED_OP";

export class WebResearchError extends Error {
  readonly code: WebResearchErrorCode;
  readonly status?: number | undefined;

  constructor(code: WebResearchErrorCode, message: string, status?: number) {
    super(message);
    this.name = "WebResearchError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export interface WebSearchRequest {
  readonly query: string;
  readonly count?: number | undefined;
  readonly ori_question?: string | undefined;
  readonly localization?: string | undefined;
  readonly need_content?: boolean | undefined;
}

export interface WebSearchHit {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  readonly summary?: string | undefined;
  readonly content?: string | undefined;
  readonly rerank_score?: number | undefined;
}

export interface WebSearchResponse {
  readonly provider: string;
  readonly query: string;
  readonly cached: boolean;
  readonly results: readonly WebSearchHit[];
  readonly spoiler_flags: readonly string[];
  readonly remaining_quota: number | null;
}

export interface WebFetchRequest {
  readonly url: string;
}

export interface WebFetchResponse {
  readonly provider: string;
  readonly url: string;
  readonly cached: boolean;
  readonly title?: string | undefined;
  readonly content: string;
  readonly truncated: boolean;
  readonly spoiler_flags: readonly string[];
  readonly remaining_quota: number | null;
}

export interface WebSearchProvider {
  readonly name: string;
  search(
    request: WebSearchRequest,
    signal?: AbortSignal,
  ): Promise<{ readonly results: readonly WebSearchHit[] }>;
  fetch?(
    request: WebFetchRequest,
    signal?: AbortSignal,
  ): Promise<{ readonly title?: string | undefined; readonly content: string }>;
}

export interface WebResearchContext {
  readonly seatId: string;
  readonly roundId: string;
  readonly simDate?: string | undefined;
}

export interface WebResearchAuditEntry {
  readonly seq: number;
  readonly seat_id: string;
  readonly round_id: string;
  readonly sim_date: string | null;
  readonly provider: string;
  readonly op: "search" | "fetch";
  readonly query_or_url: string;
  readonly cached: boolean;
  readonly quota_consumed: boolean;
  readonly result_count: number;
  readonly spoiler_flags: readonly string[];
  readonly error_code: string | null;
  readonly created_at: string;
}
