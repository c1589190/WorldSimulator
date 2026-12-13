import type { SeatCapabilities, SeatQuestion, SubmissionItem } from "@worldsim/runtime";
import type { RuntimeClient } from "./runtime-client.js";
import { text } from "./atlas-windows.js";

type Action = (operation: () => Promise<unknown>) => void;
const categoryNames = { rules: "规则", tool: "工具", briefing: "简报", inquiry: "调查或访谈", budget: "预算案" };
const dispositionNames = { answered: "已答复", forwarded: "已转正式投递", deferred: "待后续处理" };

function button(label: string, action: () => void) {
  const element = document.createElement("button");
  element.type = "button";
  element.textContent = label;
  element.addEventListener("click", action);
  return element;
}

function field(label: string, input: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement) {
  const wrapper = text("label", label);
  wrapper.append(input);
  return wrapper;
}

function input(type = "text") {
  const element = document.createElement("input");
  element.type = type;
  if (type === "number") element.step = "any";
  return element;
}

export function renderQuestions(client: RuntimeClient, action: Action, questions: SeatQuestion[], capability?: SeatCapabilities) {
  const panel = document.createElement("details");
  panel.append(text("summary", "席位问答"));
  if (capability?.window) {
    panel.append(text("p", "本阶段截止 " + new Date(capability.window.deadline).toLocaleString()));
    const kinds = document.createElement("select");
    kinds.append(new Option("规则", "rules"), new Option("工具", "tool"), new Option("简报", "briefing"), new Option("调查或访谈", "inquiry"));
    if (capability.budget_proposal) kinds.append(new Option("预算案", "budget"));
    const note = document.createElement("textarea");
    const source = input();
    const title = input();
    const ceiling = input("number");
    const budget = document.createElement("div");
    budget.append(field("预算案标题", title), field("每月上限（国库币种）", ceiling));
    budget.hidden = true;
    kinds.addEventListener("change", () => { budget.hidden = kinds.value !== "budget"; });
    panel.append(field("类别", kinds), field("内容", note), field("引用的实发消息编号（可选）", source), budget,
      button("提交给主持", () => action(() => {
        if (!note.value.trim()) throw new Error("请输入提问内容。");
        const payload = { phase_id: capability.window!.id, category: kinds.value, text: note.value.trim(),
          ...(source.value.trim() ? { message_id: source.value.trim() } : {}),
          ...(kinds.value === "budget" ? { budget: { title: title.value.trim(), monthly_ceiling: ceiling.valueAsNumber } } : {}) };
        return client.call("seat_ask_gm", { ...payload, request_id: requestId(payload) });
      })));
  }
  const ordered = [...questions].reverse().sort((a, b) => Number(a.answers.length > 0) - Number(b.answers.length > 0));
  for (const q of ordered) {
    const group = document.createElement("details");
    const last = q.answers.at(-1);
    group.append(text("summary", [q.seat_id, categoryNames[q.question.category],
      last ? dispositionNames[last.disposition] : "待答"].join(" · ")),
      text("p", [q.phase === "activity" ? "自由活动" : "正式决策", q.phase_id, q.base_node_hash, q.opened_at].join(" · ")),
      text("p", q.question.text));
    if (q.question.budget) group.append(text("p", q.question.budget.title + " · 每月上限 " + q.question.budget.monthly_ceiling));
    if (q.question.message_id) group.append(text("p", "引用 " + q.question.message_id));
    for (const answer of q.answers) group.append(text("p", dispositionNames[answer.disposition] + " · " + answer.answered_at),
      text("p", answer.text + (answer.draft_id ? " · 草稿 " + answer.draft_id : "")),
      text("p", [answer.source?.date, answer.source?.origin, answer.source?.revisit && "复查 " + answer.source.revisit,
        answer.model_inputs?.length ? "已送入模型 " + answer.model_inputs[0]!.received_at : "暂无模型接收记录"].filter(Boolean).join(" · ")));
    if (!capability) {
      const response = document.createElement("textarea");
      const draft = input();
      group.append(field("答复", response), field("转投递草稿编号", draft));
      for (const [label, disposition] of [["答复", "answered"], ["转正式投递", "forwarded"], ["延后", "deferred"]] as const) {
        group.append(button(label, () => action(() => {
          const payload = { question_id: q.question_id, disposition, text: response.value.trim(),
            ...(disposition === "forwarded" ? { draft_id: draft.value.trim() } : {}) };
          return client.call("gm_resolve_question", { ...payload, request_id: requestId(payload) });
        })));
      }
      if (q.question.budget) {
        const docket = document.createElement("details");
        const matter = input();
        const jurisdiction = input();
        const deadline = input("date");
        const rule = document.createElement("textarea");
        rule.placeholder = "表决规则数组（JSON）";
        const signers = input();
        docket.append(text("summary", "建立预算案议事草稿"), field("议案编号", matter), field("辖区", jurisdiction),
          field("截止日期", deadline), field("表决步骤", rule), field("签署人编号（用逗号分隔）", signers),
          button("建立待审草稿", () => action(() => client.call("gm_stage_budget_proposal", {
            question_id: q.question_id, matter_id: matter.value.trim(), jurisdiction: jurisdiction.value.trim(),
            deadline: deadline.value, steps: JSON.parse(rule.value), signers: signers.value.split(/[,，\s]+/u).filter(Boolean),
          }))));
        group.append(docket);
      }
    }
    panel.append(group);
  }
  if (!questions.length) panel.append(text("p", "暂无提问"));
  return panel;
}

const recentIds = new Map<string, string>();
function requestId(payload: unknown): string {
  const key = JSON.stringify(payload);
  const id = recentIds.get(key) ?? randomId();
  if (recentIds.size >= 128) recentIds.delete(recentIds.keys().next().value!);
  recentIds.set(key, id);
  return id;
}

function randomId(): string {
  return [...crypto.getRandomValues(new Uint32Array(4))].map(value => value.toString(16).padStart(8, "0")).join("");
}

const commandFields = {
  SetTariff: [["ad_valorem_rate", "从价税率", "number"], ["unit_tariff", "从量税额", "number"], ["goods", "分商品税率（JSON）", "json"]],
  SetPolicyRate: [["policy_rate", "月政策利率（小数）", "number"], ["min_reserve_ratio", "最低准备金率（小数）", "number"]],
  UpdateBudgetLine: [["kind", "科目", "kind"], ["monthly_cap", "每月上限", "number"], ["good_id", "商品编号", "text"],
    ["qty", "目标数量", "number"], ["max_price", "最高单价", "number"], ["pay_per_personnel", "每人每月金额", "number"],
    ["wage_share", "工资份额", "number"], ["contractor_id", "承包方编号", "text"],
    ["per_capita_amount", "救济人均金额", "number"], ["max_l1_satisfaction", "救济生计满足度上限", "number"]],
  TransferMoney: [["recipient", "收款人编号", "text"], ["qty", "拨款金额", "number"]],
  TransferInventory: [["recipient", "收货方编号", "text"], ["good", "商品编号", "text"], ["qty", "调拨数量", "number"]],
  SetMarketDecree: [["price_caps", "按商品设置价格上限（JSON）", "json"], ["ration_tiers", "按商品及对象设置配给（JSON）", "json"],
    ["tax_code", "税则（JSON）", "json"]],
  SetTaxRates: [["corporate_profit_tax", "企业所得税率", "number"], ["wealth_tax_rate", "月财富税率", "number"],
    ["inventory_tax_rate", "月存货税率", "number"], ["sales_tax_by_good", "分商品流转税率（JSON）", "json"]],
} as const;

export function decisionCommandForm(client: RuntimeClient, baseNode: string, add: (item: SubmissionItem) => void, action: Action) {
  const panel = document.createElement("details");
  const operations = document.createElement("select");
  for (const [op, label] of Object.entries({
    SetTariff: "关税", UpdateBudgetLine: "预算科目", TransferMoney: "拨款", TransferInventory: "库存调拨",
    SetMarketDecree: "市场法令", SetTaxRates: "税率", SetPolicyRate: "月政策利率",
  })) operations.append(new Option(label, op));
  const target = input();
  const mandate = input();
  const currency = input();
  const unit = input();
  const month = input("month");
  const dependencies = input();
  const fields = document.createElement("div");
  const result = text("pre", "");
  const read = () => ({
    op_type: operations.value,
    target_id: target.value.trim(),
    ...(mandate.value.trim() ? { mandate_id: mandate.value.trim() } : {}),
    ...(currency.value.trim() ? { currency: currency.value.trim() } : {}),
    ...(unit.value.trim() ? { unit: unit.value.trim() } : {}),
    payload: Object.fromEntries([...fields.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[name]")]
      .filter(control => control.value.trim()).map(control => [control.name, control.dataset.type === "number" ? Number(control.value)
        : control.dataset.type === "json" ? JSON.parse(control.value) : control.value.trim()])),
  });
  const refresh = () => {
    fields.replaceChildren();
    for (const [key, label, type] of commandFields[operations.value as keyof typeof commandFields]) {
      const control = type === "kind" ? document.createElement("select") : input(type === "number" ? "number" : "text");
      if (control instanceof HTMLSelectElement) for (const [value, name] of Object.entries({
        military_upkeep: "按员额维护", public_service: "公共服务", social_transfer: "社会转移", procurement: "实物采购", public_works: "公共工程",
      })) control.append(new Option(name, value));
      control.name = key;
      control.dataset.type = type;
      fields.append(field(label, control));
    }
  };
  operations.addEventListener("change", refresh);
  refresh();
  const check = async () => {
    const command = read();
    const checked = await client.call<{ status: string; command?: SubmissionItem["structured"] }>("seat_preflight_decision", {
      base_node_hash: baseNode, command,
    });
    result.textContent = JSON.stringify(checked, null, 2);
    return checked;
  };
  panel.append(text("summary", "填写结构化条款"), field("动作", operations), field("目标编号", target),
    field("授权编号（可选）", mandate), field("币种（可选）", currency), field("数量单位（可选）", unit),
    field("生效月份（默认本期首月）", month), field("前置条款编号（用逗号分隔）", dependencies), fields,
    button("预检", () => { void check().catch(error => { result.textContent = String(error.message ?? error); }); }),
    button("加入待提交条款", () => action(async () => {
      const { status, command } = await check();
      if (status !== "ready_for_review" || !command) throw new Error("请先修正预检结果。");
      const depends_on = dependencies.value.split(/[,，\s]+/u).filter(Boolean);
      add({ item_id: "structured/" + randomId(), raw_order: operations.selectedOptions[0]!.text + " · " + command.target_id,
        structured: command, ...(month.value ? { effective_month: month.value } : {}), ...(depends_on.length ? { depends_on } : {}) });
    })), result);
  return panel;
}
