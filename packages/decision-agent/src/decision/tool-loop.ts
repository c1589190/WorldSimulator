import { AgentError, type LlmCallResult, type LlmMessage } from "../model/contracts.js";
import type { AgentToolkit } from "../tools.js";
import type { ToolOptions } from "../tools/registry.js";
import { correctionHint, parseIntent, toolCallReplySchema } from "./intent.js";

interface DecisionLoop {
  readonly messages: LlmMessage[];
  readonly maxSteps: number;
  readonly signal: AbortSignal;
  readonly toolkit: Pick<AgentToolkit, "execute">;
  readonly feedback: ToolOptions["reportFeedback"];
  readonly allowedCase: (id: string) => boolean;
  readonly request: (step: number, allowTools: boolean) => Promise<LlmCallResult>;
}

/** A repair response and the final forced decision cannot invoke tools. */
export async function decisionLoop(loop: DecisionLoop) {
  let count = 0;
  let repairing = false;
  for (let step = 0; step <= loop.maxSteps + 1; step++) {
    const allowTools = step < loop.maxSteps && !repairing;
    const response = await loop.request(step, allowTools);
    const calls = response.tool_calls;
    if (allowTools && calls?.length) {
      const parsed = toolCallReplySchema.safeParse(calls);
      if (parsed.success && parsed.data.length) {
        loop.messages.push({ role: "assistant", content: response.content ?? null, tool_calls: calls });
        for (const call of parsed.data) {
          const result = await loop.toolkit.execute(call.function.name, call.function.arguments, loop.signal);
          if (!result.ok) loop.feedback?.("tool/" + call.id, {
            category: "tool_or_ux_friction", severity: "minor", title: "决策工具调用失败",
            detail: result.error ?? "工具调用未成功", evidence: call.function.name,
          });
          count++;
          loop.messages.push({ role: "tool", tool_call_id: call.id, content: result.output });
        }
        if (step + 1 === loop.maxSteps) loop.messages.push({
          role: "user", content: "工具调用已达本轮步数上限。请停止调用工具，直接返回一个完整的 JSON 决策单对象。",
        });
        continue;
      }
    }
    const intent = parseIntent(response.content);
    if (intent && (!intent.case_id || loop.allowedCase(intent.case_id))) return { intent, response, count };
    if (repairing) throw new AgentError("模型回复两次未通过决策单校验", "schema_invalid");
    repairing = true;
    if (response.content?.trim()) loop.messages.push({ role: "assistant", content: response.content });
    loop.messages.push({ role: "user", content: correctionHint(response.content) });
  }
  throw new AgentError("模型未在限定步数内返回有效决策单", "step_exhausted");
}
