import { modelGroupName } from "../model-concurrency.js";
import { z } from "zod";
import { type ModelUsage } from "../memory.js";

type ModelTask = "activity" | "decision" | "communication" | "feedback" | "gm" | "other";

type ModelTiming = "queue" | "in_flight" | "first_response" | "stream" | "backoff" | "cancelled" |
  "retry_past_deadline" | "first_response_timeout" | "idle_timeout";

const modelMetrics = new Map<string, { group: string; task: ModelTask; stage: ModelTiming; count: number; total_ms: number; max_ms: number }>();

function recordTiming(model: string, task: ModelTask, stage: ModelTiming, milliseconds: number) {
  const group = modelGroupName(model);
  const key = JSON.stringify([group, task, stage]);
  const metric = modelMetrics.get(key) ?? { group, task, stage, count: 0, total_ms: 0, max_ms: 0 };
  const elapsed = Math.round(milliseconds);
  metric.count++;
  metric.total_ms += elapsed;
  metric.max_ms = Math.max(metric.max_ms, elapsed);
  modelMetrics.set(key, metric);
}

export function takeModelMetrics() {
  const metrics = [...modelMetrics.values()];
  modelMetrics.clear();
  return metrics;
}

const tokenCount = z.number().int().nonnegative();

const usageFields = z.object({
  prompt_tokens: z.unknown().optional(),
  input_tokens: z.unknown().optional(),
  prompt_tokens_details: z.object({ cached_tokens: z.unknown().optional() }).nullish(),
  input_tokens_details: z.object({ cached_tokens: z.unknown().optional() }).nullish(),
});

export function modelUsage(value: unknown): ModelUsage {
  const response = usageFields.safeParse(value);
  if (!response.success) return { prompt_tokens: null, cached_tokens: null };
  const promptTokens =
    tokenCount.safeParse(response.data.prompt_tokens).data ??
    tokenCount.safeParse(response.data.input_tokens).data ??
    null;
  const cachedTokens =
    tokenCount.safeParse(response.data.prompt_tokens_details?.cached_tokens).data ??
    tokenCount.safeParse(response.data.input_tokens_details?.cached_tokens).data ??
    null;
  return {
    prompt_tokens: promptTokens,
    cached_tokens: promptTokens !== null && cachedTokens !== null && cachedTokens > promptTokens ? null : cachedTokens,
  };
}

export { type ModelTiming, type ModelTask, recordTiming };
