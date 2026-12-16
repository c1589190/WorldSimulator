import { type ToolOptions, type RegisteredTool, defineTool, idSchema, optionalId } from "./registry.js";
import { z } from "zod";
import { agreementTermsSchema } from "@worldsim/runtime";

function registerMail(options: ToolOptions, register: (tool: RegisteredTool) => void) {
    const { roundId, dryRun, callMcp } = options;
    const mode = options.mode ?? "decision";
    if (options.mailEnabled) {
      const sequence = z.number().int().nonnegative();
      const after = { type: "integer", minimum: 0 };
      register(defineTool("world_letter_status", "查询可联络的在席对象和当前通信阶段",
        { type: "object", additionalProperties: false, properties: {} }, z.strictObject({}), () => callMcp("seat_letter_status")));
      register(defineTool("world_list_letters", "按序取件。pending=true 只读未处理待办。取件不会完成待办",
        { type: "object", additionalProperties: false, properties: { after, pending: { type: "boolean" } } },
        z.strictObject({ after: sequence.optional(), pending: z.boolean().optional() }), args => callMcp("seat_list_letters", args)));
      for (const [name, operation, description] of [
        ["world_read_letter", "seat_read_letter", "查看原信并标记已读"],
        ["world_handle_letter", "seat_handle_letter", "确认已处理且无需回复，结束该信提醒"],
      ] as const) register(defineTool(name, description,
        { type: "object", additionalProperties: false, required: ["message_id"], properties: { message_id: { type: "string" } } },
        z.strictObject({ message_id: idSchema }), args => dryRun ? Promise.resolve({ dry_run: true }) : callMcp(operation, args)));
      register(defineTool("world_send_letter", "随时发信给在席对象。回复引用 reply_to 并完成原信待办。重试沿用 request_id",
        { type: "object", additionalProperties: false, required: ["request_id", "recipient", "text"], properties: {
          request_id: { type: "string", minLength: 1, maxLength: 160, description: "本席提供请求编号，同一发送重试沿用此编号" },
          recipient: { type: "string", minLength: 1, maxLength: 160, description: "从 world_letter_status 选择在席对象" },
          text: { type: "string", minLength: 1, maxLength: 8000 },
          reply_to: { type: "string", maxLength: 160, description: "可选。仅用 world_list_letters 中实收信件的 message_id。回应活动汇总、声明或照会时发新信，省略或填空字符串。" },
        } }, z.strictObject({ request_id: idSchema, recipient: idSchema, text: z.string().trim().min(1).max(8000), reply_to: optionalId }),
        args => dryRun ? Promise.resolve({ dry_run: true }) : callMcp("seat_send_letter", { phase_id: roundId, ...args })));
      if (mode !== "communication") register(defineTool("world_wait_letters", "等待对方回信，返回 after 之后的待处理信件，最长 15 秒",
        { type: "object", additionalProperties: false, required: ["after"], properties: {
          after, timeout_ms: { type: "integer", minimum: 0, maximum: 15000 },
        } }, z.strictObject({ after: sequence, timeout_ms: z.number().int().min(0).max(15000).optional() }),
        args => callMcp("seat_wait_letters", { phase_id: roundId, timeout_ms: 10000, ...args })));
      const waitForGm = z.strictObject({ question_id: idSchema, after: sequence.optional(),
        timeout_ms: z.number().int().min(0).max(60000).optional() });
      if (mode !== "communication") register(defineTool("world_wait_gm", "按本人问题编号等待答复，最多60秒。超时可继续行动。",
        z.toJSONSchema(waitForGm), waitForGm, args => callMcp("seat_wait_gm", { phase_id: roundId, timeout_ms: 30000, ...args })));
      const ask = z.strictObject({ request_id: idSchema, category: z.enum(["rules", "tool", "briefing", "inquiry"]),
        text: z.string().trim().min(1).max(8000), message_id: optionalId,
        wait_ms: z.number().int().min(0).max(60000).optional() });
      register(defineTool("world_ask_gm", "私下求证。inquiry 可委托跨期调查。关键问题可在同一步等答，wait_ms 上限60000，0表示立即继续。",
        z.toJSONSchema(ask), ask, async ({ wait_ms, ...args }) => {
          if (dryRun) return { dry_run: true };
          const q = await callMcp<{ question_id: string; answers: unknown[] }>("seat_ask_gm", { ...args, phase_id: roundId });
          if (wait_ms === undefined || q.answers?.length) return q;
          const timeout_ms = Math.floor(Math.min(wait_ms, (options.answerDeadlineMs ?? Infinity) - Date.now()));
          const answer = timeout_ms > 0 ? await callMcp("seat_wait_gm", { phase_id: roundId,
            question_id: q.question_id, timeout_ms }) : null;
          return answer ?? { ...q, wait_finished: true };
        }));
      if (mode === "political") return;
      const readQuestions = z.strictObject({ after: sequence.optional() });
      register(defineTool("world_list_gm_questions", "读取自己的主持问答，after 为答复序号",
        z.toJSONSchema(readQuestions), readQuestions, args => callMcp("seat_list_gm_questions", args)));
      const budget = z.strictObject({ request_id: idSchema, title: z.string().trim().min(1).max(160),
        text: z.string().trim().min(1).max(8000), monthly_ceiling: z.number().positive() });
      register(defineTool("world_propose_budget_bill", "向 GM 请求启动本国立法预算案，月度上限使用国库币种",
        z.toJSONSchema(budget), budget, ({ request_id, title, text, monthly_ceiling }) => dryRun
          ? Promise.resolve({ dry_run: true }) : callMcp("seat_ask_gm", {
            phase_id: roundId, category: "budget", request_id, text, budget: { title, monthly_ceiling },
          })));
      const document = z.strictObject({body:z.string().min(2).max(32000)});
      register(defineTool("world_sign_document","本人签署多方文件，须主持核准。body 为完整事件 JSON 字符串。可首签或原样签署 world_list_documents 的 event。字段 id,at,title,description,agreement,participants 国家代码数组,locations 数字数组,changes 变更数组。停火示例变更 {kind:'relation',a:'AA',b:'BB',type:'truce',active:true,directional:false}。可拒签。",
        z.toJSONSchema(document),document,({body})=>dryRun?Promise.resolve({dry_run:true}):callMcp("sign_history",JSON.parse(body))));
      const proposal = z.strictObject({ request_id: idSchema, recipient: idSchema, terms: agreementTermsSchema });
      register(defineTool("world_propose_trade_agreement", "提出双边过境、援助、贷款、制裁或改约。双方签署后须主持审签，国库拨款另验 treaty_payment",
        z.toJSONSchema(proposal), proposal, args => dryRun ? Promise.resolve({ dry_run: true }) : callMcp("seat_propose_trade_agreement", args)));
      const sign = z.strictObject({ agreement_id: idSchema });
      register(defineTool("world_sign_trade_agreement", "签署本席已读的确切协议条款",
        z.toJSONSchema(sign), sign, args => dryRun ? Promise.resolve({ dry_run: true }) : callMcp("seat_sign_trade_agreement", args)));
    }
}

export { registerMail };
