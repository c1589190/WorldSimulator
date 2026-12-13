import { RuntimeMcpError, type RuntimeMcpClient } from "@worldsim/runtime/seat-client";
import type { ModelObservation } from "./llm-client.js";

type MetricOrigin = {
  readonly seat: string;
  readonly phase: "activity" | "political" | "decision" | "communication" | "feedback";
  readonly phase_id?: string | undefined;
};

export type SeatMetric = MetricOrigin & (
  | ({ readonly kind: "model"; readonly step: number } & ModelObservation)
  | { readonly kind: "seat_attempt"; readonly duration_ms: number }
  | { readonly kind: "mcp"; readonly operation: string; readonly duration_ms: number; readonly ok: boolean; readonly code?: string }
);
export type SeatMetricSink = (metric: SeatMetric) => void;

export async function seatRequest<T>(client: RuntimeMcpClient, name: string, body: Record<string, unknown>,
  signal: AbortSignal, sink: SeatMetricSink | undefined, origin: MetricOrigin): Promise<T> {
  if (!sink) return client.call<T>(name, body, signal);
  const started = performance.now();
  let ok = false;
  let code: string | undefined;
  try {
    const result = await client.call<T>(name, body, signal);
    ok = true;
    return result;
  } catch (error) {
    code = error instanceof RuntimeMcpError ? error.code : "ERR_CLIENT";
    throw error;
  } finally {
    sink({ ...origin, kind: "mcp", operation: name, duration_ms: Math.round(performance.now() - started), ok, ...(code ? { code } : {}) });
  }
}

export function observeSeatModel(sink: SeatMetricSink | undefined, origin: MetricOrigin, step: number) {
  return sink ? (observation: ModelObservation) => sink({ ...origin, kind: "model", step, ...observation }) : undefined;
}
