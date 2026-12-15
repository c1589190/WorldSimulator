import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { MapSubstrate } from "@worldsim/core";
import { WebSocketServer } from "ws";
import { z } from "zod";
import { createMcpServer } from "./mcp.js";
import type { AgentContextProvider } from "./contracts.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { invokeOperation, operations } from "./operations.js";
import type { CampaignRuntime } from "./service.js";
import { ErrorProjector, RuntimeError, type ErrorCode } from "./visibility.js";

export interface ServerOptions {
  readonly origins?: readonly string[];
  readonly substrate?: MapSubstrate;
  readonly observerToken?: string;
  readonly agentContext?: AgentContextProvider;
  readonly allowObserverAgentContext?: boolean;
}

const requestLimit = 16 * 1024 * 1024;
const scopeStatus: Readonly<Record<ErrorCode, number>> = {
  ERR_AUTHENTICATION: 401, ERR_SCOPE: 403, ERR_INVALID_INPUT: 400, ERR_WORKFLOW: 409, ERR_STALE_ROUND: 409, ERR_FROZEN: 409,
  ERR_STALE_DRAFT: 409, ERR_REVIEW_REQUIRED: 409, ERR_UNDELIVERED: 409, ERR_MAP_SUBSTRATE_REQUIRED: 409,
};
const observationTools = new Set(["round_status", "query_atlas", "query_atlas_timeline", "query_ledger", "query_population", "query_capacity", "query_formations",
  "query_country_economy", "query_market_detail", "gm_query_government", "gm_search_government_nodes", "query_politics",
  "list_trade_agreements", "query_waterborne_freight", "query_transport", "query_transport_map", "query_supply_map", "estimate_transport"]);

function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(value));
}

function bearer(request: IncomingMessage): string {
  const match = /^Bearer ([A-Za-z0-9_-]+)$/iu.exec(request.headers.authorization ?? "");
  if (!match?.[1]) throw new RuntimeError("ERR_AUTHENTICATION");
  return match[1];
}

function trustedHost(request: IncomingMessage): boolean {
  return /^(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/iu.test(request.headers.host ?? "");
}

function allowedOrigin(request: IncomingMessage, allowed: readonly string[]): boolean {
  const origin = request.headers.origin;
  return origin === undefined || origin === "http://" + request.headers.host || allowed.includes(origin);
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    bytes += buffer.byteLength;
    if (bytes > requestLimit) {
      request.resume();
      throw new RuntimeError("ERR_INVALID_INPUT");
    }
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf-8")) as unknown;
  } catch {
    throw new RuntimeError("ERR_INVALID_INPUT");
  }
}

async function serveMcp(runtime: CampaignRuntime, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const token = bearer(request);
  const role = runtime.credentialRole(token);
  return serveTransport(createMcpServer(runtime, { role, token }), request, response, body => {
    // The SDK rejects malformed tool arguments before the registered handler runs.
    const parsed = CallToolRequestSchema.safeParse(body);
    if (!parsed.success) return;
    const { name, arguments: args = {} } = parsed.data.params;
    const tool = Object.hasOwn(operations, name) ? operations[name] : undefined;
    if (!tool?.roles.includes(role) || tool.schema.safeParse(args).success) return;
    runtime.auditOperation(token, name, args, () => ({ kind: "invalid" }));
  });
}

async function serveTransport(server:ReturnType<typeof createMcpServer>, request:IncomingMessage, response:ServerResponse,
  beforeDispatch?: (body: unknown) => void) {
  const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
  response.once("close", () => { void server.close(); });
  await server.connect(transport);
  if (request.method === "POST") {
    const body = await readJson(request);
    beforeDispatch?.(body);
    await transport.handleRequest(request, response, body);
  } else await transport.handleRequest(request, response);
}

/** Stateless pre-campaign endpoint. No seat login, observer, REST or file routes. */
export function createSetupServer(token:string, factory:(response:ServerResponse) => ReturnType<typeof createMcpServer>) {
  return createServer(async (request,response) => {
    try {
      if (!trustedHost(request) || !allowedOrigin(request,[]) || request.url !== "/mcp") throw new RuntimeError("ERR_SCOPE");
      if (bearer(request) !== token) throw new RuntimeError("ERR_AUTHENTICATION");
      await serveTransport(factory(response),request,response);
    } catch (error) {
      if (response.headersSent) { response.end(); return; }
      const projected = ErrorProjector.project(error);
      json(response, scopeStatus[projected.code], { code:projected.code, message:projected.message });
    }
  });
}

const subscription = z.strictObject({ token: z.string().min(1), branch: z.string().min(1).max(160).default("main") });

export function createRuntimeServer(runtime: CampaignRuntime, options: ServerOptions = {}) {
  const allowed = options.origins ?? [];
  if (options.observerToken && runtime.credentialRole(options.observerToken) !== "spectator") {
    throw new RuntimeError("ERR_SCOPE");
  }
  const ws = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  const server = createServer(async (request, response) => {
    try {
      if (!trustedHost(request) || !allowedOrigin(request, allowed)) throw new RuntimeError("ERR_SCOPE");
      const origin = request.headers.origin;
      if (origin) {
        response.setHeader("Access-Control-Allow-Origin", origin);
        response.setHeader("Vary", "Origin");
      }
      if (request.method === "OPTIONS") {
        response.writeHead(204, {
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version",
        }).end();
        return;
      }
      const url = new URL(request.url ?? "/", "http://localhost");
      const { pathname, searchParams } = url;
      if (pathname === "/mcp") {
        await serveMcp(runtime, request, response);
        return;
      }
      if (request.method === "GET" && (pathname.startsWith("/api/agent-context/") || pathname.startsWith("/observe/agent-context/"))) {
        const isObserve = pathname.startsWith("/observe/agent-context/");
        const sub = pathname.slice(isObserve ? "/observe/agent-context/".length : "/api/agent-context/".length);
        let role: "host" | "seat" | "spectator" = "spectator";
        let ownSeatId: string | undefined;
        let feedbackAudience: Parameters<AgentContextProvider["seatSummary"]>[1] = "spectator";
        if (isObserve) {
          if (!options.observerToken || !options.allowObserverAgentContext) {
            json(response, 404, { code: "ERR_SCOPE", message: "当前接口不可用" });
            return;
          }
        } else {
          const token = bearer(request);
          role = runtime.credentialRole(token);
          if (role === "spectator" && !options.allowObserverAgentContext) throw new RuntimeError("ERR_SCOPE");
          if (role === "seat") {
            const seat = runtime.seatContext(token);
            ownSeatId = seat.seat_id;
            feedbackAudience = { participant_id: seat.participant_id, branch: seat.branch };
          } else feedbackAudience = role;
        }
        if (sub === "seats") {
          if (!options.agentContext) {
            json(response, 200, { available: false, seats: [] });
            return;
          }
          const seats = ownSeatId !== undefined ? [ownSeatId] : options.agentContext.listSeats();
          json(response, 200, { available: true, seats });
          return;
        }
        if (!options.agentContext) {
          json(response, 404, { code: "ERR_SCOPE", message: "当前运行时未挂载决策人上下文工作区" });
          return;
        }
        if (sub === "seat") {
          const seatId = searchParams.get("seat_id")?.trim();
          if (!seatId) throw new RuntimeError("ERR_INVALID_INPUT");
          if (ownSeatId !== undefined && seatId !== ownSeatId) throw new RuntimeError("ERR_SCOPE");
          const summary = options.agentContext.seatSummary(seatId, feedbackAudience);
          if (!summary) {
            json(response, 404, { code: "ERR_INVALID_INPUT", message: "未找到该席位的上下文工作区" });
            return;
          }
          json(response, 200, summary);
          return;
        }
        if (sub === "file") {
          const seatId = searchParams.get("seat_id")?.trim();
          const relPath = searchParams.get("path")?.trim();
          if (!seatId || !relPath) throw new RuntimeError("ERR_INVALID_INPUT");
          if (ownSeatId !== undefined && seatId !== ownSeatId) throw new RuntimeError("ERR_SCOPE");
          let file: ReturnType<AgentContextProvider["readFile"]> = null;
          try {
            file = options.agentContext.readFile(seatId, relPath, feedbackAudience);
          } catch {
            file = null;
          }
          if (!file) {
            json(response, 404, { code: "ERR_INVALID_INPUT", message: "未找到或无权访问该工作区文件" });
            return;
          }
          json(response, 200, file);
          return;
        }
        json(response, 404, { code: "ERR_SCOPE", message: "当前接口不可用" });
        return;
      }
      if (pathname === "/api/map/substrate" && request.method === "GET" && options.substrate) {
        runtime.credentialRole(bearer(request));
        json(response, 200, options.substrate);
        return;
      }
      if (request.method === "POST" && pathname.startsWith("/observe/")) {
        const name = pathname.slice("/observe/".length);
        if (!options.observerToken || !observationTools.has(name)) {
          json(response, 404, { code: "ERR_SCOPE", message: "当前接口不可用" });
          return;
        }
        json(response, 200, await invokeOperation(runtime, options.observerToken, name, await readJson(request)));
        return;
      }
      if (request.method === "POST" && /^\/api\/[a-z_]+$/u.test(pathname)) {
        const token = bearer(request);
        const abort = new AbortController();
        response.once("close", () => { if (!response.writableEnded) abort.abort(); });
        const result = await invokeOperation(runtime, token, pathname.slice("/api/".length), await readJson(request),
          { signal: abort.signal });
        if (response.destroyed || response.writableEnded) return;
        const code = result && typeof result === "object" && "kind" in result
          ? result.kind === "validation" ? 409 : result.kind === "fault" ? 500 : 200 : 200;
        json(response, code, result);
        return;
      }
      json(response, 404, { code: "ERR_SCOPE", message: "当前接口不可用" });
    } catch (error) {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      const projected = error instanceof RuntimeError ? error : ErrorProjector.project(error);
      json(response, error instanceof RuntimeError ? scopeStatus[projected.code] : 500,
        { code: projected.code, message: projected.message });
    }
  });

  server.requestTimeout = 0;

  server.on("upgrade", (request, socket, head) => {
    if (request.url !== "/events" || !trustedHost(request) || !allowedOrigin(request, allowed)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    ws.handleUpgrade(request, socket, head, connection => ws.emit("connection", connection));
  });

  ws.on("connection", connection => {
    let timer: NodeJS.Timeout | undefined;
    const authentication = setTimeout(() => connection.close(4401, "会话无效"), 5000);
    connection.on("error", () => connection.terminate());
    connection.once("close", () => {
      clearTimeout(authentication);
      clearInterval(timer);
    });
    connection.once("message", data => {
      clearTimeout(authentication);
      let request: z.output<typeof subscription>;
      try {
        request = subscription.parse(JSON.parse(data.toString()));
      } catch {
        connection.close(4400, "订阅格式无效");
        return;
      }
      let previous = "";
      const update = () => {
        try {
          const next = JSON.stringify(runtime.roundStatus(request.token, request.branch));
          if (previous !== next && connection.bufferedAmount < 64 * 1024) {
            connection.send(next);
            previous = next;
          }
        } catch (error) {
          connection.close(ErrorProjector.project(error).code === "ERR_AUTHENTICATION" ? 4401 : 4403, "订阅结束");
        }
      };
      update();
      if (connection.readyState === connection.OPEN) timer = setInterval(update, 200);
    });
  });

  return {
    server,
    close: async () => {
      for (const connection of ws.clients) connection.terminate();
      const closing = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      server.closeAllConnections?.();
      await closing;
      ws.close();
    },
  };
}
