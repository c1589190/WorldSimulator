import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";

export class RuntimeMcpError extends Error {
  constructor(readonly tool: string, readonly code: string) {
    super(`${tool} ${code}`);
  }
}

const networkCodes = new Set(["UND_ERR_SOCKET", "ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);

export function isTransportDisconnect(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const cause = error.cause instanceof Error ? error.cause : error;
  const code = (cause as NodeJS.ErrnoException).code;
  return Boolean(code && networkCodes.has(code)) || error instanceof TypeError && error.message === "fetch failed" ||
    error instanceof StreamableHTTPError && [408, 502, 503, 504].includes(error.code ?? 0) ||
    error instanceof McpError && error.code === ErrorCode.ConnectionClosed;
}

const retryableCalls = new Set([
  "gm_wait_seat_letters", "gm_wait_host_events", "gm_announce_mail_cutoff", "round_status", "seat_activity_status", "seat_context",
  "seat_get_briefing", "seat_get_receipt", "seat_query_receipt", "seat_model_history", "seat_get_submission", "seat_letter_status", "seat_list_letters",
  "seat_list_gm_questions", "seat_model_inbox", "seat_model_document", "seat_list_messages", "seat_list_offers", "seat_preflight_decision", "seat_query_capabilities",
  "seat_ga_history", "seat_ask_ga", "seat_confirm_ga", "seat_check_references",
  "seat_wait_gm", "seat_confirm_answers", "seat_consultation_context", "seat_send_letter", "seat_ask_gm", "seat_submit_decision", "seat_submit_activity", "seat_submit_political",
]);

export function runtimeMcpUrl(input: string): URL {
  const url = new URL(input);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("运行时 MCP 地址须为不含凭据和查询参数的 HTTP(S) URL");
  }
  const path = url.pathname.replace(/\/+$/u, "");
  url.pathname = path.endsWith("/mcp") ? path : path + "/mcp";
  return url;
}

export class RuntimeMcpClient {
  readonly #client: Client;
  readonly #transport: StreamableHTTPClientTransport;

  constructor(url: URL, token: string, name: string) {
    this.#client = new Client({ name, version: "0.1.0" });
    this.#transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: "Bearer " + token }, redirect: "error" },
    });
  }

  async connect(signal?: AbortSignal) {
    try {
      await this.#client.connect(this.#transport, signal ? { signal } : undefined);
    } catch (error) {
      signal?.throwIfAborted();
      if (isTransportDisconnect(error)) throw new RuntimeMcpError("connect", "ERR_TRANSPORT_DISCONNECT");
      throw error;
    }
  }

  async list(signal?: AbortSignal) {
    return this.#client.listTools(undefined, signal ? { signal } : undefined);
  }

  async call<T>(tool: string, args: Record<string, unknown> = {}, signal?: AbortSignal, timeout?: number): Promise<T> {
    try {
      return await this.#call<T>(tool, args, signal, timeout);
    } catch (error) {
      if (!(error instanceof RuntimeMcpError) || error.code !== "ERR_TRANSPORT_DISCONNECT" || !retryableCalls.has(tool)) throw error;
      return this.#call<T>(tool, args, signal, timeout);
    }
  }

  async #call<T>(tool: string, args: Record<string, unknown>, signal?: AbortSignal, timeout?: number): Promise<T> {
    try {
      const effectiveTimeout = timeout ?? (
        typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms) && args.timeout_ms >= 0
          ? Math.max(60_000, args.timeout_ms + 15_000)
          : undefined
      );
      const raw = await this.#client.callTool({ name: tool, arguments: args }, CallToolResultSchema,
        { ...(signal && { signal }), ...(effectiveTimeout !== undefined && { timeout: effectiveTimeout }) });
      const parsed = CallToolResultSchema.safeParse(raw);
      if (!parsed.success) throw new RuntimeMcpError(tool, "ERR_MCP_RESPONSE");
      const reply = parsed.data;
      const content = reply.content[0];
      if (content?.type !== "text") throw new RuntimeMcpError(tool, "ERR_MCP_RESPONSE");
      const value = JSON.parse(content.text) as T & { code?: unknown };
      if (reply.isError) {
        const code = typeof value?.code === "string" && /^ERR_[A-Z_]+$/u.test(value.code) ? value.code : "ERR_MCP_TOOL";
        throw new RuntimeMcpError(tool, code);
      }
      if (tool === "gm_map_image" || tool === "gm_scenario_map" && reply.content.length > 1) {
        const image = reply.content[1];
        if (image?.type !== "image" || image.mimeType !== "image/png") throw new RuntimeMcpError(tool,"ERR_MCP_RESPONSE");
        return { ...value,png_base64:image.data };
      }
      return value;
    } catch (error) {
      signal?.throwIfAborted();
      if (isTransportDisconnect(error)) throw new RuntimeMcpError(tool, "ERR_TRANSPORT_DISCONNECT");
      if (error instanceof McpError) throw new RuntimeMcpError(tool, "MCP_" + error.code);
      if (error instanceof SyntaxError) throw new RuntimeMcpError(tool, "ERR_MCP_RESPONSE");
      throw error;
    }
  }

  close() {
    return this.#client.close();
  }
}
