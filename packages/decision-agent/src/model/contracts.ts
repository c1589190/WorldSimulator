import { type ModelUsage } from "../memory.js";

export const identifier = /^[^\s\u0000-\u001f\u007f]{1,160}$/u;

export class AgentError extends Error {
  constructor(message: string, readonly category?: import("@worldsim/runtime").SeatAttemptFailure["category"]) {
    super(message);
  }
}

export const apiFormats = ["auto", "chat_completions", "responses", "anthropic", "gemini"] as const;

export type LlmApiFormat = typeof apiFormats[number];

export type ResolvedLlmApiFormat = Exclude<LlmApiFormat, "auto">;

export interface ChatToolCall {
  readonly thoughtSignature?: string;
  readonly id: string;
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly arguments: string;
  };
}

export type LlmMessage =
  | { readonly role: "system" | "user"; readonly content: string }
  | { readonly role: "assistant"; readonly content: string | null; readonly tool_calls?: readonly ChatToolCall[] | undefined }
  | { readonly role: "tool"; readonly tool_call_id: string; readonly content: string };

export interface LlmToolDefinition {
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
  };
}

export interface LlmCallRequest {
  readonly model: string;
  readonly messages: readonly LlmMessage[];
  readonly tools?: readonly LlmToolDefinition[] | undefined;
  readonly toolChoice?: "auto" | "none" | undefined;
  readonly jsonObject?: boolean | undefined;
  readonly apiFormat?: LlmApiFormat | undefined;
  readonly stream?: boolean | undefined;
  readonly store?: boolean | undefined;
  readonly promptCacheKey?: string | undefined;
}

export interface LlmCallResult {
  readonly content: string | null;
  readonly tool_calls?: readonly ChatToolCall[] | undefined;
  readonly model?: string | undefined;
  readonly id?: string | undefined;
  readonly request_id?: string | undefined;
  readonly usage: ModelUsage;
  readonly api_format: ResolvedLlmApiFormat;
}

export interface ChatCompletionReply {
  readonly model?: unknown;
  readonly id?: unknown;
  readonly usage?: unknown;
  readonly choices?: readonly {
    readonly message?: {
      readonly content?: unknown;
      readonly tool_calls?: unknown;
    };
  }[];
}
