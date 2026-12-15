import { RuntimeError } from "./visibility.js";

interface WaitOptions {
  readonly timeout_ms?: number | undefined;
  readonly poll_interval_ms?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly event_only?: boolean | undefined;
}

/** One trigger set per runtime. Deadlines follow the campaign clock, timeouts use wall time. */
export class WaitTriggers {
  readonly #listeners = new Set<() => void>();

  constructor(private readonly clock: () => Date) {}

  notify(): void {
    for (const check of [...this.#listeners]) check();
  }

  async wait<T>(
    authorize: () => void,
    options: WaitOptions,
    evaluate: (startedAt: number, timeoutMs: number) => { readonly result: T } | { readonly deadlineMs: number | null },
  ): Promise<T> {
    const timeoutMs = options.timeout_ms ?? 300_000;
    const pollIntervalMs = options.poll_interval_ms ?? 1_000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 3_600_000) throw new RuntimeError("ERR_INVALID_INPUT");
    if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 25 || pollIntervalMs > 10_000) throw new RuntimeError("ERR_INVALID_INPUT");
    authorize();
    options.signal?.throwIfAborted();
    const startedAt = Date.now();
    const initial = evaluate(startedAt, timeoutMs);
    if ("result" in initial) return initial.result;

    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let poller: ReturnType<typeof setInterval> | undefined;
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        if (poller !== undefined) clearInterval(poller);
        this.#listeners.delete(check);
        options.signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        cleanup();
        reject(options.signal?.reason ?? new Error("Aborted"));
      };
      const scheduleTimer = (deadlineMs: number | null) => {
        if (timer !== undefined) clearTimeout(timer);
        const timeout = startedAt + timeoutMs - Date.now();
        const deadline = deadlineMs !== null && Number.isFinite(deadlineMs) ? deadlineMs - this.clock().getTime() : timeout;
        timer = setTimeout(check, Math.max(1, Math.min(timeout, deadline)));
      };
      const check = () => {
        if (!this.#listeners.has(check)) return;
        try {
          const step = evaluate(startedAt, timeoutMs);
          if ("result" in step) {
            cleanup();
            resolve(step.result);
          } else {
            scheduleTimer(step.deadlineMs);
          }
        } catch (error) {
          cleanup();
          reject(error);
        }
      };
      scheduleTimer(initial.deadlineMs);
      this.#listeners.add(check);
      if (!options.event_only) poller = setInterval(check, pollIntervalMs);
      options.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}
