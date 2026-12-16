import { createServer } from "node:http";
import { policy } from "./config.mjs";
import { fixturePoliticalReply, fixtureInitiative } from "../political-fixture.mjs";
import { regionalActivity, regionalOrders } from "../regional-fixture.mjs";
import { supportOrders } from "../support-fixture.mjs";

function parseMockPrompt(req, body) {
  const isResponses = (req.url ?? "").includes("/responses");
  const isStream = Boolean(body.stream);
  let sys = "";
  const userTexts = [];
  let hasToolOutput = false;

  if (isResponses) {
    sys = typeof body.instructions === "string" ? body.instructions : "";
    for (const item of Array.isArray(body.input) ? body.input : []) {
      if (!item || typeof item !== "object") continue;
      if (item.role === "user" && typeof item.content === "string") userTexts.push(item.content);
      if (item.type === "function_call_output") hasToolOutput = true;
    }
  } else {
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    sys = msgs.filter(m => m?.role === "system" && typeof m.content === "string").map(m => m.content).join("\n");
    for (const m of msgs) {
      if (m?.role === "user" && typeof m.content === "string") userTexts.push(m.content);
      if (m?.role === "tool") hasToolOutput = true;
    }
  }

  const userObjects = [];
  for (const text of userTexts) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object") userObjects.push(parsed);
    } catch {
      // Ignore plain-text user follow-ups.
    }
  }
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0 && body.tool_choice !== "none";
  return { isResponses, isStream, sys, userObjects, hasTools, hasToolOutput };
}

function sendMockReply(res, isResponses, isStream, model, { id, content = null, tool_calls, prompt_tokens = 300, cached_tokens = 0 }) {
  if (isResponses) {
    const output = [];
    if (content !== null) {
      output.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: content }] });
    }
    for (const tc of tool_calls ?? []) {
      output.push({ type: "function_call", call_id: tc.id, name: tc.function.name, arguments: tc.function.arguments });
    }
    const responsePayload = {
      id,
      model,
      usage: { input_tokens: prompt_tokens, input_tokens_details: { cached_tokens } },
      output,
    };
    if (isStream) {
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.write(`data: ${JSON.stringify({ type: "response.created", response: { id, model } })}\n\n`);
      for (const item of output) {
        res.write(`data: ${JSON.stringify({ type: "response.output_item.done", item })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ type: "response.completed", response: responsePayload })}\n\n`);
      res.end("data: [DONE]\n\n");
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(responsePayload));
    return;
  }

  const usage = { prompt_tokens, prompt_tokens_details: { cached_tokens } };
  if (isStream) {
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    const delta = tool_calls
      ? {
        role: "assistant",
        tool_calls: tool_calls.map((tc, index) => ({
          index,
          id: tc.id,
          type: "function",
          function: { name: tc.function.name, arguments: tc.function.arguments },
        })),
      }
      : { role: "assistant", content };
    res.write(`data: ${JSON.stringify({ id, model, choices: [{ index: 0, delta }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id, model, choices: [], usage })}\n\n`);
    res.end("data: [DONE]\n\n");
    return;
  }

  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({
    id,
    model,
    usage,
    choices: [{
      message: {
        content,
        ...(tool_calls ? { tool_calls } : {}),
      },
    }],
  }));
}

function startMockLlmServer() {
  const seenSteps = new Map();
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const { isResponses, isStream, sys, userObjects, hasTools, hasToolOutput } = parseMockPrompt(req, body);

    if (sys.includes('中立 GA 工作')) {
      const {previous,pending} = userObjects.find(o=>o.history);
      const content = [...(previous?.[0].orders ?? []).map(o=>o.content),...pending.map(p=>p.text)].join('\n');
      return sendMockReply(res,isResponses,isStream,body.model,{id:'mock-ga',content:JSON.stringify({orders:[{content}]})});
    }
    if (sys.includes('冻结前核对一名 DM') || sys.includes('请审签当前试算')) {
      const trial = userObjects.find(o=>o.bundle_digest);
      const response = trial ? {approve:Array.isArray(trial.receipts) && Array.isArray(trial.rulings),reason:'离线替身核对试算回执和裁定'} : {action:'accept'};
      return sendMockReply(res,isResponses,isStream,body.model,{id:'mock-review',content:JSON.stringify(response)});
    }
    if (sys.includes('world_confirm_candidate')) {
      const count = userObjects.filter(o=>o.from==='GA').length;
      const replies = ['削减两成开支会怎样？','只调查行政支出，暂不执行。','核实行政支出并报告，先别动预算。'];
      return sendMockReply(res,isResponses,isStream,body.model,count < replies.length
        ? {id:'mock-discuss-'+count,content:replies[count]}
        : {id:'mock-confirm',tool_calls:[{id:'confirm',type:'function',function:{name:'world_confirm_candidate',arguments:'{}'}}]});
    }
    const docket = userObjects.find(o => o.docket)?.docket;
    if (docket && policy.fixture) {
      sendMockReply(res, isResponses, isStream, body.model, {
        id: "mock-political-" + docket.actor,
        content: JSON.stringify(fixturePoliticalReply(docket, policy.fixture === "appoint")),
      });
      return;
    }
    if (userObjects.some(o => o.activity_briefing) || sys.startsWith("你是 WorldSimulator 每回合「常规活动轮")) {
      const ctx = userObjects.find(o => o.activity_briefing) ?? {};
      const b = ctx.activity_briefing ?? {};
      if (policy.regional) {
        sendMockReply(res, isResponses, isStream, body.model, {
          id: "mock-regional-debate-" + b.seat_id, content: JSON.stringify(regionalActivity(b)),
        });
        return;
      }
      if (policy.support) {
        const detail = b.seat_id === "support:US/firm" ? "赞同投资，反对任免提案，支出待正式授权。" : "赞同投资及任免提案，保留独立意见。";
        sendMockReply(res, isResponses, isStream, body.model, {
          id: "mock-debate-" + b.seat_id, content: JSON.stringify({ activity_status: "active", summary: detail,
            items: [{ item_id: "stance", kind: "public_statement", title: "两项议题的意见", detail, visibility: "public" }] }),
        });
        return;
      }
      if (policy.fixture) {
        const activity = fixtureInitiative(b);
        if (activity) {
          sendMockReply(res, isResponses, isStream, body.model, { id: "mock-initiative-" + b.seat_id, content: JSON.stringify(activity) });
          return;
        }
      }
      const country = b.country ?? "DE";
      const targetExec = country === "DE" || country === "US"
        ? `government:${country}/${country}/head`
        : `government:${country}/${country}/premier`;
      if (b.seat_kind === "political_actor") {
        sendMockReply(res, isResponses, isStream, body.model, {
          id: `mock-act-pol-${b.seat_id}`,
          prompt_tokens: 320,
          content: JSON.stringify({
            activity_status: "active",
            items: [{
              item_id: "petition-1",
              kind: "local_petition",
              title: `${country} 民生与产业稳价诉求`,
              detail: `请政府在 ${b.sim_date} 关注 ${country} 粮食供给与就业状况。`,
              visibility: "direct",
              target_seat_id: targetExec,
            }],
            summary: "向本国政府提出季度民生与经济关切。",
          }),
        });
      } else {
        sendMockReply(res, isResponses, isStream, body.model, {
          id: `mock-act-exec-${b.seat_id}`,
          prompt_tokens: 360,
          content: JSON.stringify({
            activity_status: "active",
            items: [{
              item_id: "stmt-1",
              kind: "public_statement",
              title: `${country} 本季稳定财政与物价公告`,
              detail: `${country} 政府将继续维护币值与主要工业供应链稳定。`,
              visibility: "public",
            }],
            summary: "发布本国公开施政立场。",
          }),
        });
      }
      return;
    }

    if (sys.includes("Out-of-Character")) {
      const ctx = userObjects.at(-1) ?? {};
      const isPostTurn = ctx.stage === "post_turn";
      sendMockReply(res, isResponses, isStream, body.model, {
        id: "mock-ooc-" + ctx.seat_id,
        prompt_tokens: 240,
        content: JSON.stringify({
          overall_assessment: isPostTurn
            ? `${ctx.seat_id} 在 ${ctx.sim_date ?? ""} 结算后反馈：部分自然语言经济构想尚缺少直接命令通道。`
            : `${ctx.seat_id} 本轮上下文与经济查询接口运行顺畅。`,
          items: isPostTurn ? [{
            category: "unexpressible_order",
            severity: "suggestion",
            title: `${ctx.country ?? ctx.seat_id} 期望补充双边清算与平准基金指令`,
            detail: "多国宏观协同举措目前仅能以自然语言提案表达，尚未映射到自动结算条目。",
            desired_action: "后续迭代可评估新增 fx_intervention / bilateral_clearing 结构化命令。",
          }] : [],
        }),
      });
      return;
    }

    if (sys.includes("GM 指令转译官")) {
      const payload = userObjects.at(-1) ?? {};
      sendMockReply(res, isResponses, isStream, body.model, {
        id: "mock-gm-" + payload.seat_id,
        prompt_tokens: 300,
        content: JSON.stringify({
          translations: (payload.items ?? []).map(item => ({
            item_id: item.item_id,
            mapped: false,
            outcome: "deferred",
            authority_basis: "GM 转译确认当前举措需待跨国协商或扩展引擎指令",
            evidence: item.raw_order,
            unmapped_reason: "自然语言战略设想尚无直接对应的引擎指令",
            suggested_capability: "fx_intervention_or_trade_pact",
          })),
        }),
      });
      return;
    }

    const userContext = userObjects.find(o => o.briefing) ?? { briefing: {} };
    const seatId = userContext.briefing.seat_id ?? "government:DE/DE/head";
    if (policy.regional) {
      sendMockReply(res, isResponses, isStream, body.model, {
        id: "mock-regional-" + seatId, content: JSON.stringify(regionalOrders(userContext.briefing)),
      });
      return;
    }
    if (policy.support) {
      sendMockReply(res, isResponses, isStream, body.model, {
        id: "mock-support-" + seatId, content: JSON.stringify(supportOrders(userContext.briefing, policy.support)),
      });
      return;
    }
    const country = seatId.split(":")[1]?.split("/")[0] ?? "DE";
    const rateGrant = userContext.briefing.views?.mandates?.find(m => m.value?.action === "set_policy_rate");
    const key = `${userContext.briefing.round_id ?? "r0"}:${seatId}`;
    const step = (seenSteps.get(key) ?? 0) + 1;
    seenSteps.set(key, step);

    if (step === 1 && hasTools && !hasToolOutput) {
      sendMockReply(res, isResponses, isStream, body.model, {
        id: `mock-step1-${seatId}`,
        prompt_tokens: 900,
        tool_calls: [
          { id: "q1", type: "function", function: { name: "world_query_country_economy", arguments: JSON.stringify({ country_id: country, limit_ticks: 3 }) } },
          {
            id: "w1",
            type: "function",
            function: {
              name: "workspace_write",
              arguments: JSON.stringify({
                path: "working-notes/brief-summary.md",
                content: `# ${country} (${userContext.briefing.sim_date}) 工作备忘\n- 轮次: ${userContext.briefing.turn}\n- 重点关注通胀、外汇平价与失业率。\n`,
              }),
            },
          },
        ],
      });
      return;
    }

    sendMockReply(res, isResponses, isStream, body.model, {
      id: `mock-final-${seatId}`,
      prompt_tokens: 1100,
      cached_tokens: 768,
      content: JSON.stringify({
        submission_status: "submitted",
        items: [
          ...(rateGrant ? [{
            item_id: "rate-policy",
            structured: { op_type: "SetPolicyRate", target_id: rateGrant.value.target, mandate_id: rateGrant.id, payload: { policy_rate: 0.005 } },
            raw_order: `将 ${country} 央行月政策利率调整至 policy_rate=0.005 以稳定信贷与物价`,
          }] : []),
          { item_id: "fx-coop", raw_order: `倡议与主要贸易伙伴建立 ${country} 外汇平准互换机制` },
        ],
        rationale: "优先执行央行基准利率工具，同时提出跨国货币协调设想供 GM 评估能力边界。",
      }),
    });
  });
  return server;
}

export { startMockLlmServer };
