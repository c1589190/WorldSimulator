import { AgentError, type LlmCallResult, type LlmMessage } from "../model/contracts.js";
import type { AgentToolkit } from "../tools.js";
import type { ToolOptions } from "../tools/registry.js";
import { correctionHint, parseIntent, toolCallReplySchema } from "./intent.js";

interface DecisionLoop {
  readonly ga?: ReturnType<typeof import('./consultation.js').consultation> | undefined;
  readonly messages: LlmMessage[];
  readonly maxSteps?: number | undefined;
  readonly signal: AbortSignal;
  readonly toolkit: Pick<AgentToolkit, "execute">;
  readonly feedback: ToolOptions["reportFeedback"];
  readonly checkReferences?: (items:NonNullable<ReturnType<typeof parseIntent>>['items'])=>Promise<string | undefined>;
  readonly saveDraft?: (text: string, step: number) => Promise<void>;
  readonly allowedCase: (id: string) => boolean;
  readonly request: (step: number, allowTools: boolean, consultationOnly?: boolean) => Promise<LlmCallResult>;
}

/** A repair response and the final forced decision cannot invoke tools. */
export async function decisionLoop(loop: DecisionLoop) {
  let count = 0;
  let repairing = false;
  const resumed = await loop.ga?.resume();
  if (resumed) loop.messages.push({role:'user',content:resumed});
  const limit = loop.maxSteps ?? Infinity;
  // An explicit research cap never cuts off a DM's discussion or confirmation.
  for (let step = 0; ; step++) {
    loop.signal?.throwIfAborted();
    const consultationOnly = !!loop.ga && step >= limit;
    const allowTools = consultationOnly || (step < limit && !repairing);
    if (consultationOnly && step === limit) loop.messages.push({role:'user',content:
      '本轮资料查询已结束。尚无候选时直接书写给 GA 的原文。请核对候选，符合本人意图才单独调用 world_confirm_candidate，需修改请继续发言，明确弃权可单独调用 world_abstain。'});
    const response = await loop.request(step, allowTools, consultationOnly);
    // Only the DM's own message belongs to the draft, never tool arguments or results.
    const reply = loop.ga && response.content?.trim() ? await loop.ga.discuss(response.content) : undefined;
    const calls = response.tool_calls;
    if (allowTools && calls?.length) {
      const parsed = toolCallReplySchema.safeParse(calls);
      if (parsed.success && parsed.data.length) {
        loop.messages.push({ role: "assistant", content: response.content ?? null, tool_calls: calls });
        const selection = parsed.data.find(c => ['world_abstain','world_confirm_candidate','world_retry_translation'].includes(c.function.name));
        if (loop.ga && selection) {
          const alone = parsed.data.length === 1 && !response.content?.trim();
          if (alone && selection.function.name==='world_retry_translation') {
            loop.messages.push({role:'tool',tool_call_id:selection.id,content:await loop.ga.resume() ?? '没有待译原文'});
            continue;
          }
          const selected = alone && loop.ga.select(selection.function.name,selection.function.arguments);
          if (selected) return {...selected,response,count:count+1};
          for (const call of parsed.data) loop.messages.push({role:'tool',tool_call_id:call.id,
            content:'未执行。请先核对候选，确认或弃权应单独调用，不能同时发言或执行其他工具。'});
          if (reply) loop.messages.push({role:'user',content:reply});
          continue;
        }
        for (const call of parsed.data) {
          if (consultationOnly) {
            loop.messages.push({role:'tool',tool_call_id:call.id,content:'资料查询已结束，未执行。请直接书写原文或核对候选。'});
            continue;
          }
          const result = await loop.toolkit.execute(call.function.name, call.function.arguments, loop.signal);
          if (!result.ok) loop.feedback?.("tool/" + call.id, {
            category: "tool_or_ux_friction", severity: "minor", title: "决策工具调用失败",
            detail: result.error ?? "工具调用未成功", evidence: call.function.name,
          });
          count++;
          loop.messages.push({ role: "tool", tool_call_id: call.id, content: result.output });
        }
        if (reply) loop.messages.push({role:'user',content:reply});
        if (!loop.ga && step + 1 === limit) loop.messages.push({
          role: "user", content: "工具调用已达本轮步数上限。请停止调用工具，直接返回一个完整的 JSON 决策单对象。",
        });
        continue;
      }
    }
    if (loop.ga) {
      if (!response.content?.trim() || !reply) throw new AgentError('未收到协商内容','schema_invalid');
      loop.messages.push({role:'assistant',content:response.content},{role:'user',content:reply});
      continue;
    }
    if (response.content?.trim()) await loop.saveDraft?.(response.content, step);
    const intent = parseIntent(response.content);
    const issue=intent && await loop.checkReferences?.(intent.items);
    if (intent && !issue && (!intent.case_id || loop.allowedCase(intent.case_id))) return { intent, response, count, confirmation:undefined };
    if (repairing) throw new AgentError("模型回复两次未通过决策单校验", "schema_invalid");
    repairing = true;
    if (response.content?.trim()) loop.messages.push({ role: "assistant", content: response.content });
    loop.messages.push({ role: "user", content: issue ?? correctionHint(response.content) });
  }
}
