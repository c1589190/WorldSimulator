import { AgentError, type LlmCallResult, type ChatToolCall, identifier } from "./contracts.js";
import { type ModelUsage } from "../memory.js";
import { readSseEvents, RetryableStreamError } from "./transport.js";
import { modelUsage } from "./metrics.js";
import { extractResponsesOutput } from "./openai.js";

function sanitizedStreamError(apiKey: string, code: unknown, status = 502): AgentError {
  const category = typeof code === "string" && /^[a-z0-9_-]{1,64}$/iu.test(code) && !code.includes(apiKey)
    ? ` (${code})`
    : "";
  return new AgentError(`中转服务 HTTP ${status}${category}`, status === 429 ? "provider_rate_limit" : "provider_error");
}

function requireCompleteResponse(status: unknown) {
  if (status === "incomplete" || status === "failed" || status === "cancelled" ||
      status === "in_progress" || status === "queued") {
    throw new AgentError("模型服务未完成生成响应", "provider_error");
  }
}

function requireCompleteChoice(reason: unknown) {
  if (reason === "length" || reason === "content_filter") {
    throw new AgentError("模型服务未完成输出", "provider_error");
  }
}

async function parseResponsesSse(
  response: Response,
  apiKey: string,
  flow: [AbortSignal, number, () => void],
  headerRequestId?: string,
): Promise<LlmCallResult> {
  let id: string | undefined;
  let model: string | undefined;
  let usage: ModelUsage = { prompt_tokens: null, cached_tokens: null };
  const textDeltas: string[] = [];
  let completedPayload: Record<string, unknown> | undefined;

  const toolSlots = new Map<string, { id: string; name: string; arguments: string }>();
  const indexToKey = new Map<number, string>();

  for await (const ev of readSseEvents(response, ...flow)) {
    const evType = typeof ev.type === "string" ? ev.type : "";
    if (evType === "error" || evType === "response.failed" || evType === "response.incomplete") {
      const errObj = (ev.error ?? (ev.response as { error?: unknown } | undefined)?.error) as
        | { code?: unknown; type?: unknown }
        | undefined;
      const code = errObj?.code ?? errObj?.type;
      if (evType !== "response.incomplete" && (code === "upstream_error" || code === "server_error" ||
          code === "upstream_overloaded" || code === "service_unavailable")) {
        throw new RetryableStreamError("模型事件流上游暂时失败 (" + code + ")", "provider_error");
      }
      throw sanitizedStreamError(apiKey, code);
    }
    if (evType === "response.created" && ev.response && typeof ev.response === "object") {
      const r = ev.response as Record<string, unknown>;
      if (typeof r.id === "string") id = r.id;
      if (typeof r.model === "string") model = r.model;
    } else if (evType === "response.output_text.delta" && typeof ev.delta === "string") {
      textDeltas.push(ev.delta);
    } else if (evType === "response.output_item.added" && ev.item && typeof ev.item === "object") {
      const item = ev.item as Record<string, unknown>;
      if (item.type === "function_call") {
        const key = typeof item.id === "string" ? item.id : `idx-${String(ev.output_index ?? toolSlots.size)}`;
        const callId = typeof item.call_id === "string" ? item.call_id : key;
        if (typeof ev.output_index === "number") indexToKey.set(ev.output_index, key);
        toolSlots.set(key, {
          id: callId,
          name: typeof item.name === "string" ? item.name : "",
          arguments: typeof item.arguments === "string" ? item.arguments : "",
        });
      }
    } else if (evType === "response.function_call_arguments.delta" && typeof ev.delta === "string") {
      const key =
        typeof ev.item_id === "string"
          ? ev.item_id
          : typeof ev.output_index === "number"
            ? indexToKey.get(ev.output_index)
            : undefined;
      if (key && toolSlots.has(key)) {
        toolSlots.get(key)!.arguments += ev.delta;
      }
    } else if (evType === "response.function_call_arguments.done" && typeof ev.arguments === "string") {
      const key =
        typeof ev.item_id === "string"
          ? ev.item_id
          : typeof ev.output_index === "number"
            ? indexToKey.get(ev.output_index)
            : undefined;
      if (key && toolSlots.has(key)) {
        toolSlots.get(key)!.arguments = ev.arguments;
      }
    } else if (evType === "response.output_item.done" && ev.item && typeof ev.item === "object") {
      const item = ev.item as Record<string, unknown>;
      if (item.type === "function_call") {
        const key = typeof item.id === "string" ? item.id : `idx-${String(ev.output_index ?? toolSlots.size)}`;
        const callId = typeof item.call_id === "string" ? item.call_id : key;
        toolSlots.set(key, {
          id: callId,
          name: typeof item.name === "string" ? item.name : toolSlots.get(key)?.name ?? "",
          arguments: typeof item.arguments === "string" ? item.arguments : toolSlots.get(key)?.arguments ?? "",
        });
      }
    } else if ((evType === "response.completed" || evType === "response.done") && ev.response && typeof ev.response === "object") {
      completedPayload = ev.response as Record<string, unknown>;
      requireCompleteResponse(completedPayload.status);
      if (typeof completedPayload.id === "string") id = completedPayload.id;
      if (typeof completedPayload.model === "string") model = completedPayload.model;
      usage = modelUsage(completedPayload.usage);
      break;
    }
  }

  if (!completedPayload) throw new AgentError("模型事件流提前关闭", "transport_disconnect");
  const fromCompleted = extractResponsesOutput(completedPayload.output);
  const streamedCalls: ChatToolCall[] = [];
  for (const slot of toolSlots.values()) {
    if (slot.id && slot.name) {
      streamedCalls.push({
        id: slot.id,
        type: "function",
        function: { name: slot.name, arguments: slot.arguments },
      });
    }
  }

  const content = fromCompleted.content ?? (textDeltas.length > 0 ? textDeltas.join("") : null);
  const tool_calls = fromCompleted.tool_calls ?? (streamedCalls.length > 0 ? streamedCalls : undefined);
  const request_id = headerRequestId ?? id;

  return {
    content,
    ...(tool_calls ? { tool_calls } : {}),
    ...(model ? { model } : {}),
    ...(id ? { id } : {}),
    ...(request_id && identifier.test(request_id) ? { request_id } : {}),
    usage,
    api_format: "responses",
  };
}

async function parseChatCompletionsSse(
  response: Response,
  flow: [AbortSignal, number, () => void],
  headerRequestId?: string,
): Promise<LlmCallResult> {
  let id: string | undefined;
  let model: string | undefined;
  let usage: ModelUsage = { prompt_tokens: null, cached_tokens: null };
  const contentParts: string[] = [];
  let finished = false;
  const toolSlots = new Map<number, { id: string; name: string; arguments: string }>();

  for await (const ev of readSseEvents(response, ...flow, () => { finished = true; })) {
    if (typeof ev.id === "string") id = ev.id;
    if (typeof ev.model === "string") model = ev.model;
    if (ev.usage) usage = modelUsage(ev.usage);
    const choices = Array.isArray(ev.choices) ? ev.choices : [];
    const choice = choices[0] as { delta?: Record<string, unknown>; finish_reason?: unknown } | undefined;
    requireCompleteChoice(choice?.finish_reason);
    if (typeof choice?.finish_reason === "string") finished = true;
    const delta = choice?.delta;
    if (!delta) continue;
    if (typeof delta.content === "string") contentParts.push(delta.content);
    if (Array.isArray(delta.tool_calls)) {
      for (const part of delta.tool_calls) {
        if (!part || typeof part !== "object") continue;
        const p = part as { index?: unknown; id?: unknown; function?: { name?: unknown; arguments?: unknown } };
        const idx = typeof p.index === "number" ? p.index : 0;
        const existing = toolSlots.get(idx) ?? { id: "", name: "", arguments: "" };
        if (typeof p.id === "string") existing.id = p.id;
        if (typeof p.function?.name === "string") existing.name += p.function.name;
        if (typeof p.function?.arguments === "string") existing.arguments += p.function.arguments;
        toolSlots.set(idx, existing);
      }
    }
  }

  if (!finished) throw new AgentError("模型事件流提前关闭", "transport_disconnect");
  const toolCalls: ChatToolCall[] = [...toolSlots.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, slot]) => slot)
    .filter(slot => slot.id && slot.name)
    .map(slot => ({
      id: slot.id,
      type: "function",
      function: { name: slot.name, arguments: slot.arguments },
    }));

  const request_id = headerRequestId ?? id;
  return {
    content: contentParts.length > 0 ? contentParts.join("") : null,
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    ...(model ? { model } : {}),
    ...(id ? { id } : {}),
    ...(request_id && identifier.test(request_id) ? { request_id } : {}),
    usage,
    api_format: "chat_completions",
  };
}

export { parseResponsesSse, parseChatCompletionsSse, requireCompleteResponse, requireCompleteChoice };
