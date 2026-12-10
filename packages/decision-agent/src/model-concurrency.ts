type Release = () => void;
type ModelPriority = "foreground" | "background";

export interface ModelConcurrencyGroup {
  readonly models: readonly string[];
  readonly max_in_flight: number;
}

interface WaitingCall {
  readonly signal: AbortSignal;
  readonly resolve: (release: Release) => void;
  readonly onAbort: () => void;
}

class ModelQueue {
  private inFlight = 0;
  private readonly foreground: WaitingCall[] = [];
  private readonly background: WaitingCall[] = [];

  constructor(private readonly limit: number) {}

  acquire(signal: AbortSignal, priority: ModelPriority): Promise<Release> {
    signal.throwIfAborted();
    const waiting = priority === "background" ? this.background : this.foreground;
    return new Promise((resolve, reject) => {
      const call: WaitingCall = {
        signal,
        resolve,
        onAbort: () => {
          const index = waiting.indexOf(call);
          if (index < 0) return;
          waiting.splice(index, 1);
          reject(signal.reason);
        },
      };
      signal.addEventListener("abort", call.onAbort, { once: true });
      waiting.push(call);
      this.drain();
    });
  }

  private drain(): void {
    while (this.inFlight < this.limit) {
      const call = this.foreground.shift() ?? this.background.shift();
      if (!call) return;
      call.signal.removeEventListener("abort", call.onAbort);
      this.inFlight++;
      call.resolve(() => {
        this.inFlight--;
        this.drain();
      });
    }
  }
}

let queues = new Map<string, ModelQueue>();
let groupNames = new Map<string, string>();

/** Configure once at startup. All model requests in this process share these queues. */
export function configureModelConcurrency(groups: readonly ModelConcurrencyGroup[] = []): void {
  const configured = new Map<string, ModelQueue>();
  const names = new Map<string, string>();
  for (const group of groups) {
    if (!Number.isSafeInteger(group.max_in_flight) || group.max_in_flight < 1) throw new Error("模型并发上限须为正整数");
    const queue = new ModelQueue(group.max_in_flight);
    for (const model of group.models) {
      if (configured.has(model)) throw new Error("模型只能出现在一个并发配额组中 " + model);
      configured.set(model, queue);
      names.set(model, group.models[0]!);
    }
  }
  queues = configured;
  groupNames = names;
}

export function modelGroupName(model: string): string {
  return groupNames.get(model) ?? model;
}

export function acquireModelSlot(model: string, signal: AbortSignal, priority: ModelPriority): Promise<Release> | undefined {
  return queues.get(model)?.acquire(signal, priority);
}
