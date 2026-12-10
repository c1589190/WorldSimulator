import type { SeatAttemptFailure } from "@worldsim/runtime";
import { isTransportDisconnect, RuntimeMcpError } from "@worldsim/runtime/seat-client";
import { AgentError } from "./llm-client.js";

export function describeAttemptFailure(error: unknown, stage: SeatAttemptFailure["stage"]):
  SeatAttemptFailure & { reason: string } {
  if (error instanceof RuntimeMcpError) {
    const category = error.code === "ERR_TRANSPORT_DISCONNECT" ? "transport_disconnect" :
      ["ERR_SCOPE", "ERR_AUTHENTICATION", "ERR_UNDELIVERED"].includes(error.code) ? "scope_denied" :
      ["ERR_INVALID_INPUT", "MCP_-32602"].includes(error.code) ? "schema_invalid" :
      ["ERR_STALE_ROUND", "ERR_FROZEN"].includes(error.code) ? "round_closed" : "runtime_error";
    return { stage, category, tool: error.tool, reason: error.message };
  }
  if (isTransportDisconnect(error)) return { stage, category: "transport_disconnect", reason: "连接中断" };
  if (error instanceof AgentError) {
    return { stage, category: error.category ?? "unknown", reason: error.message };
  }
  if (error instanceof SyntaxError && stage === "model") {
    return { stage, category: "schema_invalid", reason: "模型响应不是有效 JSON" };
  }
  if (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name)) {
    return { stage, category: "timeout", reason: "超过任务或收单时限" };
  }
  return { stage, category: "unknown", reason: "流程异常，暂无更具体诊断" };
}
