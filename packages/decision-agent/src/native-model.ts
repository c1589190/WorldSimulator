import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogle } from "@ai-sdk/google";
import type { LanguageModelV4CallOptions, LanguageModelV4Prompt, LanguageModelV4ToolCall,
  LanguageModelV4Usage, LanguageModelV4FinishReason, LanguageModelV4ResponseMetadata } from "@ai-sdk/provider";
import { AgentError, identifier, type ChatToolCall, type LlmCallRequest, type LlmCallResult } from "./llm-client.js";

function toPrompt(request: LlmCallRequest): LanguageModelV4Prompt {
  const prompt: LanguageModelV4Prompt = [];
  const names = new Map<string, string>();
  for (const message of request.messages) {
    if (message.role === "system") prompt.push({ role: "system", content: message.content });
    if (message.role === "user") prompt.push({ role: "user", content: [{ type: "text", text: message.content }] });
    if (message.role === "assistant") {
      const content: Extract<LanguageModelV4Prompt[number], {role:"assistant"}>["content"] = [];
      if (message.content) content.push({ type: "text", text: message.content });
      for (const call of message.tool_calls ?? []) {
        names.set(call.id, call.function.name);
        content.push({ type: "tool-call", toolCallId: call.id, toolName: call.function.name,
          input: JSON.parse(call.function.arguments),
          ...(call.thoughtSignature && { providerOptions: { google: { thoughtSignature: call.thoughtSignature } } }) });
      }
      if (content.length) prompt.push({ role: "assistant", content });
    }
    if (message.role === "tool") {
      const toolName = names.get(message.tool_call_id);
      if (!toolName) throw new AgentError("工具结果缺少对应调用", "provider_error");
      names.delete(message.tool_call_id);
      const part = { type: "tool-result" as const, toolName, toolCallId: message.tool_call_id,
        output: { type: "text" as const, value: message.content } };
      const previous = prompt.at(-1);
      if (previous?.role === "tool") previous.content.push(part);
      else prompt.push({ role: "tool", content: [part] });
    }
  }
  return prompt;
}

// SDK 只负责协议编码和解码。发往已校验的原端点，重试与收件由调用方统一管理。
export async function generateNative(format: "anthropic" | "gemini", request: LlmCallRequest,
  url: string, apiKey: string, stream: boolean, signal: AbortSignal,
  transport: (init: RequestInit) => Promise<Response>): Promise<Response | LlmCallResult> {
  let failed: Response | undefined;
  let networkFailure: unknown;
  let requestId: string | null = null;
  let sent = false;
  const send = async (_: unknown, init?: RequestInit) => {
    if (sent || !init?.body) throw new AgentError("意外的模型追加请求", "provider_error");
    sent = true;
    let response: Response;
    try { response = await transport(init); }
    catch (error) { networkFailure = error; throw error; }
    if (!response.ok) {
      failed = response;
      throw new Error("HTTP");
    }
    requestId = response.headers.get("request-id") ?? response.headers.get("x-request-id") ?? response.headers.get("x-oneapi-request-id");
    return response;
  };
  try {
    const provider = format === "anthropic"
      ? createAnthropic({ apiKey, baseURL: url.slice(0, -"/messages".length), fetch: send })
      : createGoogle({ apiKey, baseURL: url.slice(0, url.lastIndexOf("/models/")), fetch: send });
    const model = provider.languageModel(request.model);
    const useTools = request.tools?.length && request.toolChoice !== "none";
    const options: LanguageModelV4CallOptions = {
      prompt: toPrompt(request), abortSignal: signal, maxOutputTokens: 8192,
      ...(useTools && { tools: request.tools!.map(({ function: fn }) => ({
        type: "function" as const, name: fn.name, description: fn.description, inputSchema: fn.parameters,
      })), toolChoice: { type: "auto" as const } }),
      ...(request.jsonObject && !useTools && { responseFormat: { type: "json" as const } }),
    };
    let text = "";
    const calls: ChatToolCall[] = [];
    const add = (part: LanguageModelV4ToolCall) => {
      if (part.providerExecuted || !part.toolCallId || !part.toolName || calls.some(c => c.id === part.toolCallId))
        throw new AgentError("模型工具调用编号无效", "provider_error");
      const signature = part.providerMetadata?.google?.thoughtSignature;
      calls.push({ id: part.toolCallId, type: "function", function: { name: part.toolName, arguments: part.input },
        ...(typeof signature === "string" && { thoughtSignature: signature }) });
    };
    let usage: LanguageModelV4Usage | undefined;
    let reason: LanguageModelV4FinishReason | undefined;
    let meta: LanguageModelV4ResponseMetadata | undefined;
    if (stream) {
      const result = await model.doStream(options);
      for await (const event of result.stream) {
        if (event.type === "text-delta") text += event.delta;
        if (event.type === "tool-call") add(event);
        if (event.type === "response-metadata") meta = event;
        if (event.type === "error") throw event.error;
        if (event.type === "finish") { reason = event.finishReason; usage = event.usage; }
      }
    } else {
      const result = await model.doGenerate(options);
      for (const part of result.content) {
        if (part.type === "text") text += part.text;
        if (part.type === "tool-call") add(part);
      }
      reason = result.finishReason;
      usage = result.usage;
      meta = result.response;
    }
    if (!reason?.raw || !["stop", "tool-calls"].includes(reason.unified) || (reason.unified === "tool-calls" && !calls.length))
      throw new AgentError("模型响应未正常完成", "provider_error");
    const request_id = requestId ?? meta?.id;
    return { api_format: format, content: text || null, ...(calls.length && { tool_calls: calls }),
      ...(meta?.modelId && { model: meta.modelId }), ...(meta?.id && { id: meta.id }),
      ...(request_id && identifier.test(request_id) && { request_id }),
      usage: { prompt_tokens: usage?.inputTokens.total ?? null, cached_tokens: usage?.inputTokens.cacheRead ?? null } };
  } catch (error) {
    signal.throwIfAborted();
    if (failed) return failed;
    if (networkFailure instanceof AgentError) throw networkFailure;
    if (error instanceof AgentError) throw error;
    // SDK 异常可能包含凭据、提示词和响应原文。
    throw new AgentError(format + " 请求或响应格式无效", "provider_error");
  }
}
