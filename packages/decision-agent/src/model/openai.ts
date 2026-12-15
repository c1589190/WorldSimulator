import { type LlmCallRequest, type ChatToolCall } from "./contracts.js";

function buildResponsesBody(request: LlmCallRequest, stream: boolean): Record<string, unknown> {
  const systemParts: string[] = [];
  const input: unknown[] = [];

  for (const msg of request.messages) {
    if (msg.role === "system") {
      if (msg.content.trim()) systemParts.push(msg.content);
    } else if (msg.role === "user") {
      input.push({ role: "user", content: msg.content });
    } else if (msg.role === "assistant") {
      if (typeof msg.content === "string" && msg.content.length > 0) {
        input.push({ role: "assistant", content: msg.content });
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          input.push({
            type: "function_call",
            call_id: tc.id,
            name: tc.function.name,
            arguments: tc.function.arguments,
          });
        }
      }
    } else if (msg.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: msg.tool_call_id,
        output: msg.content,
      });
    }
  }

  const body: Record<string, unknown> = {
    model: request.model,
    ...(systemParts.length > 0 ? { instructions: systemParts.join("\n\n") } : {}),
    input,
    store: request.store ?? false,
    stream,
    ...(request.promptCacheKey ? { prompt_cache_key: request.promptCacheKey } : {}),
  };

  if (request.tools && request.tools.length > 0) {
    // Keep tools array identical across toolChoice="auto" -> "none" steps to preserve prompt KV cache prefix.
    body.tools = request.tools.map(t => ({
      type: "function",
      name: t.function.name,
      description: t.function.description,
      parameters: t.function.parameters,
    }));
    body.tool_choice = request.toolChoice ?? "auto";
  }

  // Only enable Responses JSON text format when no tools are attached so tool-loop final steps do not change prefix schema.
  if (request.jsonObject && (!request.tools || request.tools.length === 0)) {
    body.text = { format: { type: "json_object" } };
  }

  return body;
}

function buildChatCompletionsBody(request: LlmCallRequest, stream: boolean): Record<string, unknown> {
  const includeTools = Boolean(request.tools && request.tools.length > 0 && request.toolChoice !== "none");
  return {
    model: request.model,
    messages: request.messages,
    ...(includeTools ? { tools: request.tools, tool_choice: "auto" } : {}),
    ...(request.jsonObject ? { response_format: { type: "json_object" } } : {}),
    ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
  };
}

function normalizeChatToolCalls(raw: unknown): readonly ChatToolCall[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: ChatToolCall[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as { id?: unknown; type?: unknown; function?: { name?: unknown; arguments?: unknown } };
    if (typeof obj.id === "string" && typeof obj.function?.name === "string" && typeof obj.function?.arguments === "string") {
      out.push({
        id: obj.id,
        type: "function",
        function: { name: obj.function.name, arguments: obj.function.arguments },
      });
    }
  }
  return out.length > 0 ? out : undefined;
}

function extractResponsesOutput(
  output: unknown,
): { readonly content: string | null; readonly tool_calls?: readonly ChatToolCall[] | undefined } {
  if (!Array.isArray(output)) return { content: null };
  const textParts: string[] = [];
  const calls: ChatToolCall[] = [];

  for (const item of output) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (rec.type === "message" && Array.isArray(rec.content)) {
      for (const part of rec.content) {
        if (!part || typeof part !== "object") continue;
        const p = part as Record<string, unknown>;
        if ((p.type === "output_text" || p.type === "text") && typeof p.text === "string") {
          textParts.push(p.text);
        }
      }
    } else if (rec.type === "function_call" && typeof rec.name === "string") {
      const callId = typeof rec.call_id === "string" ? rec.call_id : typeof rec.id === "string" ? rec.id : "";
      if (callId) {
        calls.push({
          id: callId,
          type: "function",
          function: {
            name: rec.name,
            arguments: typeof rec.arguments === "string" ? rec.arguments : JSON.stringify(rec.arguments ?? {}),
          },
        });
      }
    }
  }

  return {
    content: textParts.length > 0 ? textParts.join("") : null,
    ...(calls.length > 0 ? { tool_calls: calls } : {}),
  };
}

export { extractResponsesOutput, buildResponsesBody, buildChatCompletionsBody, normalizeChatToolCalls };
