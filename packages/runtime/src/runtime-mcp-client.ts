import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, McpError } from "@modelcontextprotocol/sdk/types.js";

export class RuntimeMcpError extends Error {
  constructor(readonly tool: string, readonly code: string) {
    super(`${tool} ${code}`);
  }
}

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
      throw error;
    }
  }

  async list(signal?: AbortSignal) {
    return this.#client.listTools(undefined, signal ? { signal } : undefined);
  }

  async call<T>(tool: string, args: Record<string, unknown> = {}, signal?: AbortSignal, timeout?: number): Promise<T> {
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
      return value;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof McpError) throw new RuntimeMcpError(tool, "MCP_" + error.code);
      if (error instanceof SyntaxError) throw new RuntimeMcpError(tool, "ERR_MCP_RESPONSE");
      throw error;
    }
  }

  close() {
    return this.#client.close();
  }
}
