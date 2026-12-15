import { z } from "zod";
import { type BriefingPacket } from "@worldsim/runtime";
import { RuntimeMcpError } from "@worldsim/runtime/seat-client";
import { type OocFeedbackItem } from "../ooc-feedback.js";
import { type SeatWorkspace } from "../workspace.js";
import { type WebResearchTool } from "../search/service.js";

export interface OpenAiToolDefinition {
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: Readonly<Record<string, unknown>>;
  };
}

export interface AgentToolTraceEntry {
  readonly tool: string;
  readonly ok: boolean;
  readonly duration_ms: number;
}

export interface AgentToolErrorEntry {
  readonly tool: string;
  readonly error: string;
}

export interface AgentToolExecution {
  readonly ok: boolean;
  readonly tool: string;
  readonly output: string;
  readonly error?: string | undefined;
}

interface RegisteredTool {
  readonly spec: OpenAiToolDefinition;
  readonly schema: z.ZodType;
  readonly run: (args: unknown, signal?: AbortSignal) => Promise<unknown>;
}

const idSchema = z.string().min(1).max(160);

const nodeHashPattern = /^sha256:[0-9a-f]{64}$/u;

const hashSchema = z.string().regex(nodeHashPattern);

const omitBlank = (value: unknown) => typeof value === "string" && value.trim() === "" ? undefined : value;

const optionalId = z.preprocess(omitBlank, idSchema.optional());

const optionalNodeHash = z.preprocess(omitBlank, hashSchema.optional());

const nodeHashParameter = {
  type: "string", pattern: nodeHashPattern.source,
  description: "查询历史时填已获准的完整节点哈希。查询当前获准资料时省略。",
};

export async function findDeliveredBriefing(call: <T>(name: string) => Promise<T>): Promise<BriefingPacket | null> {
  try {
    return await call<BriefingPacket>("seat_get_briefing");
  } catch (error) {
    if (error instanceof RuntimeMcpError && ["ERR_SCOPE", "ERR_STALE_ROUND", "ERR_UNDELIVERED"].includes(error.code)) return null;
    throw error;
  }
}

function defineTool<S extends z.ZodType>(
  name: string,
  description: string,
  parameters: Readonly<Record<string, unknown>>,
  schema: S,
  run: (args: z.output<S>, signal?: AbortSignal) => Promise<unknown>,
): RegisteredTool {
  return {
    spec: {
      type: "function",
      function: { name, description, parameters },
    },
    schema,
    run: (args, signal) => run(args as z.output<S>, signal),
  };
}

export interface ScopedToolkitHints {
  readonly allowedViews?: readonly string[] | undefined;
  readonly viewEntityIds?: Readonly<Record<string, readonly string[]>> | undefined;
  readonly counterpartySeatIds?: readonly string[] | undefined;
  readonly gmManagedCountries?: readonly string[] | undefined;
}

interface ToolOptions {
    readonly branch: string;
    readonly seatId: string;
    readonly roundId: string;
    readonly simDate?: string | undefined;
    readonly dryRun: boolean;
    readonly mode?: "decision" | "activity" | "political" | "communication" | undefined;
    readonly mailEnabled?: boolean | undefined;
    readonly answerDeadlineMs?: number | undefined;
    readonly reportFeedback?: ((requestId: string, item: OocFeedbackItem) => unknown) | undefined;
    readonly restrictToActivityPublic?: boolean | undefined;
    readonly hasDeliveredBriefing?: boolean | undefined;
    readonly callMcp: <T>(name: string, body?: Record<string, unknown>) => Promise<T>;
    readonly workspace?: SeatWorkspace | undefined;
    readonly webResearch?: WebResearchTool | undefined;
    readonly maxResultChars?: number | undefined;
    readonly scopedHints?: ScopedToolkitHints | undefined;
  }

export { type ToolOptions, type RegisteredTool, defineTool, idSchema, optionalId, hashSchema, nodeHashParameter, optionalNodeHash };
