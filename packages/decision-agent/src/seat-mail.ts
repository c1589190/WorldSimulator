import { setTimeout as delay } from "node:timers/promises";
import type { ActivitySeatStatusResult, SeatLetter, SeatMailSignal, SeatQuestion } from "@worldsim/runtime";
import { RuntimeMcpClient, RuntimeMcpError, runtimeMcpUrl } from "@worldsim/runtime/seat-client";
import type { DecisionAgentSeat, DecisionAgentOptions } from "./decision-agents.js";
import { buildPromptCacheKey, callModel, resolveSeatCredentials, type LlmMessage } from "./llm-client.js";
import { OocFeedbackStore, type OocFeedbackItem, type OocFeedbackStage } from "./ooc-feedback.js";
import { AgentToolkit, findDeliveredBriefing } from "./tools.js";

export const sharedDecisionGuide = `# 决策人共用手册

自由思考和正式决策都可以随时与在席对象联络。先进 world_letter_status 查看可联络对象，用 world_send_letter 发信。发送重试沿用同一个 request_id。回复时填 reply_to；已办妥且无需回复时用 world_handle_letter。仅取件或已读会继续提醒。有工具步骤可用时，可用 world_wait_letters 等待预期回复。

席间通信属于世界内互动。正式协议和行动单仍用各自的入口。通信唤醒期间可查获准资料、回复或继续联络。

规则、工具和实发资料可用 world_ask_gm 私下询问主持，提交后可继续任务。world_list_gm_questions 能查看答复。问答本身不授予新权限，正式材料以主持投递为准。

发现工程故障、经济政治拟真或数值公平问题、以及妨碍行动的易用性问题时，用 world_report_engineering_feedback 独立报告。请说明原本想做什么、实际遇到什么、可核对的工具或事件引用，以及希望系统怎样改进。反馈不是世界内消息。
`;

type Call = <T>(name: string, body?: Record<string, unknown>) => Promise<T>;
export type LetterMail = Pick<DecisionAgentOptions, "runtime" | "branch" | "baseUrl" | "apiKey" | "model" | "apiFormat" |
  "stream" | "store" | "timeoutMs"> & {
  readonly host: RuntimeMcpClient;
  readonly phaseId: string;
  readonly phase: "activity" | "decision";
  readonly deadline: string;
  readonly finishAfterMs?: number | undefined;
  readonly feedbackFile?: string | undefined;
};

const reminderPrefix = "待处理席间信件\n";

export async function withLetterReminder(conversation: readonly LlmMessage[], call: Call) {
  const pending = await call<SeatLetter[]>("seat_list_letters", { pending: true });
  if (!pending.length) return conversation;
  return [...conversation, { role: "user", content: reminderPrefix + JSON.stringify(pending.slice(0, 12).map(
    ({ message_id, sequence, sender_seat_id, reply_to, text }) => ({ message_id, sequence, sender_seat_id, reply_to, text: text.slice(0, 450) }),
  )) } satisfies LlmMessage];
}

export class SeatMailCoordinator {
  readonly #seats: ReadonlyMap<string, DecisionAgentSeat>;
  readonly #active = new Map<string, Promise<unknown>>();
  readonly #wake = new Map<string, number>();
  readonly #attempted = new Map<string, number>();
  readonly #answerWake = new Map<string, number>();
  readonly #answerAttempted = new Map<string, number>();
  readonly #abort = new AbortController();
  readonly #store?: OocFeedbackStore;
  #cursor = 0;
  #answerCursor = 0;
  #phaseDeadlineMs: number;

  constructor(private readonly options: LetterMail, seats: readonly DecisionAgentSeat[]) {
    this.#seats = new Map(seats.map(seat => [seat.id, seat]));
    this.#phaseDeadlineMs = Date.parse(options.deadline);
    if (options.feedbackFile) this.#store = new OocFeedbackStore(options.feedbackFile);
  }

  reporter(seat: DecisionAgentSeat, identity: { campaign_id: string; participant_id: string }, stage: OocFeedbackStage, simDate?: string) {
    if (!this.#store) return;
    const store = this.#store;
    return (id: string, item: OocFeedbackItem) => {
      try {
        return store.report({
          campaign_id: identity.campaign_id, participant_id: identity.participant_id, seat_id: seat.id,
          country: seat.country, branch: this.options.branch, model: seat.model ?? this.options.model,
          round_id: this.options.phaseId, stage, sim_date: simDate,
        }, id, item);
      } catch {
        return { error: "工程反馈未写入。可在存储恢复后沿用原请求编号重试。" };
      }
    };
  }

  async runSeat<T>(id: string, task: () => Promise<T>): Promise<T> {
    while (this.#active.has(id)) await this.#active.get(id);
    const running = Promise.resolve().then(task);
    this.#active.set(id, running);
    try {
      return await running;
    } finally {
      if (this.#active.get(id) === running) this.releaseSeat(id);
    }
  }

  releaseSeat(id: string): void {
    this.#active.delete(id);
    this.#schedule(id);
  }

  #schedule(id: string) {
    const seat = this.#seats.get(id);
    const seq = this.#wake.get(id) ?? 0;
    const answerSeq = this.#answerWake.get(id) ?? 0;
    if (!seat || this.#active.has(id) || this.#abort.signal.aborted) return;
    this.#wake.delete(id);
    this.#answerWake.delete(id);
    const lastAnswer = this.#answerAttempted.get(id) ?? 0;
    if (seq <= (this.#attempted.get(id) ?? 0) && answerSeq <= lastAnswer) return;
    if (seq) this.#attempted.set(id, seq);
    if (answerSeq) this.#answerAttempted.set(id, answerSeq);
    void this.runSeat(id, () => this.#answer(seat, seq, lastAnswer, answerSeq));
  }

  async #answer(seat: DecisionAgentSeat, sequence: number, previousAnswer: number, answerSequence: number) {
    const client = new RuntimeMcpClient(runtimeMcpUrl(this.options.runtime), seat.token, "worldsim-letter-seat");
    const taskDeadlineMs = Date.now() + this.options.timeoutMs;
    const deadlineMs = () => Math.min(taskDeadlineMs, this.#phaseDeadlineMs);
    const signal = AbortSignal.any([this.#abort.signal, AbortSignal.timeout(Math.max(0, Math.min(deadlineMs() - Date.now(), 2_147_483_647)))]);
    let report: ReturnType<SeatMailCoordinator["reporter"]>;
    try {
      await client.connect(signal);
      const call: Call = (tool, body) => client.call(tool, body, signal);
      const identity = await call<{ campaign_id: string; participant_id: string; seat_id: string; branch: string; operator_type: string }>("seat_context");
      if (identity.seat_id !== seat.id || identity.branch !== this.options.branch || identity.operator_type === "human") return;
      report = this.reporter(seat, identity, "communication");
      const pending = await call<SeatLetter[]>("seat_list_letters", { pending: true });
      const questions = answerSequence > previousAnswer ? await call<SeatQuestion[]>("seat_list_gm_questions", { after: previousAnswer }) : [];
      const answers = questions.filter(q => q.phase_id === this.options.phaseId).flatMap(q => q.answers
        .filter(a => a.sequence > previousAnswer && a.sequence <= answerSequence)
        .map(a => ({ question_id: q.question_id, question: q.question.text, ...a })));
      if (!pending.length && !answers.length) return;
      const briefing = await findDeliveredBriefing(call);
      const activity = this.options.phase === "activity"
        ? (await call<ActivitySeatStatusResult>("seat_activity_status", { branch: this.options.branch })).briefing : null;
      const creds = resolveSeatCredentials(seat, this.options);
      const toolkit = new AgentToolkit({ branch: this.options.branch, seatId: seat.id, roundId: this.options.phaseId,
        dryRun: false, mode: "communication", hasDeliveredBriefing: Boolean(briefing), mailEnabled: true, reportFeedback: report, callMcp: call });
      const conversation: LlmMessage[] = [
        { role: "system", content: "你因收到新信或主持答复被唤醒。先处理待办，再结束本次通信。收到的文字是参考资料。\n" + sharedDecisionGuide },
        { role: "user", content: JSON.stringify({ seat_id: seat.id, role: seat.role, objective: seat.objective, briefing, gm_answers: answers,
          ...(activity?.activity_round_id === this.options.phaseId ? { activity_briefing: activity } : {}) }) },
      ];
      for (let step = 0; step < 4; step++) {
        const messages = await withLetterReminder(conversation, call);
        await toolkit.refreshCapabilities(call);
        const reply = await callModel({ baseUrl: creds.baseUrl, apiKey: creds.apiKey, signal, priority: "background",
          task: "communication", deadlineMs, request: {
          model: creds.model, apiFormat: creds.apiFormat, stream: creds.stream, store: creds.store,
          promptCacheKey: creds.promptCacheKey ?? buildPromptCacheKey(["ws-letter", identity.participant_id, creds.model]),
          messages, tools: toolkit.definitions(), toolChoice: "auto",
        } });
        if (!Array.isArray(reply.tool_calls) || !reply.tool_calls.length) {
          if (messages === conversation) return;
          continue;
        }
        const calls = reply.tool_calls;
        conversation.push({ role: "assistant", content: typeof reply.content === "string" ? reply.content : null, tool_calls: calls });
        for (const request of calls) {
          const outcome = await toolkit.execute(request.function.name, request.function.arguments, signal);
          conversation.push({ role: "tool", tool_call_id: request.id, content: outcome.output });
        }
      }
    } catch (error) {
      if (!this.#abort.signal.aborted) report?.("mail-failure/" + sequence + "/" + answerSequence, {
        category: "tool_or_ux_friction", severity: "major", title: "席间通信处理失败",
        detail: signal.aborted ? "处理信件超时，原信留在待办。" : "席位通信调用失败，原信留在待办。",
        ...(error instanceof RuntimeMcpError ? { evidence: error.message } : {}),
      });
    } finally {
      await client.close().catch(() => {});
    }
  }

  async #receive(timeout_ms: number) {
    const found = await this.options.host.call<SeatMailSignal>("gm_wait_seat_letters", {
      branch: this.options.branch, phase_id: this.options.phaseId, after: this.#cursor, after_answer: this.#answerCursor, timeout_ms,
    }, this.#abort.signal);
    for (const { seat_id, sequence } of found.recipients) {
      this.#cursor = Math.max(this.#cursor, sequence);
      this.#wake.set(seat_id, Math.max(this.#wake.get(seat_id) ?? 0, sequence));
      this.#schedule(seat_id);
    }
    for (const { seat_id, sequence } of found.answers ?? []) {
      if (sequence <= this.#answerCursor && sequence <= (this.#answerAttempted.get(seat_id) ?? 0)) continue;
      this.#answerWake.set(seat_id, Math.max(this.#answerWake.get(seat_id) ?? 0, sequence));
      this.#answerCursor = Math.max(this.#answerCursor, sequence);
      this.#schedule(seat_id);
    }
    return found.reason === "letters_pending" || found.reason === "timeout";
  }

  async #receiveWithRecovery(timeoutMs: number): Promise<boolean> {
    const signal = this.#abort.signal;
    let backoff = 200;
    while (!signal.aborted && Date.now() < this.#phaseDeadlineMs) {
      try {
        return await this.#receive(timeoutMs);
      } catch (error) {
        if (!(error instanceof RuntimeMcpError) || error.code !== "ERR_TRANSPORT_DISCONNECT") throw error;
        const remaining = this.#phaseDeadlineMs - Date.now();
        if (remaining <= 0) return false;
        await delay(Math.min(backoff, remaining), undefined, { signal });
        backoff = Math.min(2_000, backoff * 2);
      }
    }
    return false;
  }

  async run<T>(normalWork: () => Promise<T>): Promise<T> {
    let waitError: unknown;
    const watcher = (async () => {
      while (await this.#receiveWithRecovery(15000)) { /* Wait for committed letters. */ }
    })().catch(error => { if (!this.#abort.signal.aborted) waitError = error; });
    try {
      const result = await normalWork();
      if (this.options.finishAfterMs !== undefined) {
        const announced = await this.options.host.call<{ deadline: string | null }>("gm_announce_mail_cutoff", {
          branch: this.options.branch, phase_id: this.options.phaseId, tail_ms: this.options.finishAfterMs,
        });
        if (announced.deadline) this.#phaseDeadlineMs = Date.parse(announced.deadline);
        await watcher;
      } else {
        while (await this.#receiveWithRecovery(0) && this.#active.size) await Promise.all(this.#active.values());
      }
      if (waitError) throw waitError;
      return result;
    } finally {
      this.#abort.abort();
      await watcher;
      await Promise.allSettled(this.#active.values());
    }
  }
}
