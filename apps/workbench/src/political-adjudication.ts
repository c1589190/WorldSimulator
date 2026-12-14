import type { CampaignRuntime, DecisionIntent, RoundStatus, SkillUse, TurnBundle } from "@worldsim/runtime";
import { action, disclosure, element, entry, form, grid, options } from "./political-forms.js";
import { hostOfficeWork } from "./office-work.js";
import { positionGrid } from "./political-resources.js";
import { executionNames, intentNames, rulingNames } from "./atlas-windows.js";
import type { RuntimeClient } from "./runtime-client.js";

type State = ReturnType<CampaignRuntime["adjudicationStatus"]>;
type Case = State["cases"][number];
type Review = NonNullable<State["review"]>;
type Checklist = ReturnType<CampaignRuntime["prepareChecklist"]>;

const routes = { open: "立案", link: "关联已有事项", refer: "转询", defer: "暂缓", reject: "驳回", opinion: "仅记录意见" };
const stateNames = { pending: "待分流", received: "已收件", ...routes };
const phases = { negotiation: "协商", voting: "表决", passed: "已通过", enacted: "已生效", rejected: "未通过" };
const decisions = { approve: "已批准", return: "退回重算", pending: "保留待审" };
const compact = (hash: string) => hash.replace(/^sha256:/u, "").slice(0, 12);
function json(title: string, value: unknown) {
  const panel = disclosure(title);
  panel.addEventListener("toggle", () => panel.append(element("pre", JSON.stringify(value, null, 2))), { once: true });
  return panel;
}
const intent = (from: string, item: DecisionIntent) => element("p",
  [from, intentNames[item.kind], item.basis, item.ambiguity].filter(Boolean).join(" · "), item.ambiguity ? "result-error" : "");

function check(label: string, checked: boolean, disabled = false) {
  const box = element("label");
  const input = element("input");
  input.type = "checkbox";
  input.checked = checked;
  input.disabled = disabled;
  box.append(input, label);
  return { box, input };
}

// 真人新开局只归档构建时随项目发布的版本。续跑以存档为准，使用记录在逐项确认后才生成。
async function projectSkills() {
  const files = import.meta.glob<string>("../../../skills/{decision-seat-play,gm-turn-adjudication,gm-economy-audit,gm-politics-diplomacy,gm-military-operations}/SKILL.md",
    { query: "?raw", import: "default" });
  if (Object.keys(files).length !== 5) throw new Error("工作台缺少项目规程，请检查构建文件。");
  return Promise.all(Object.entries(files).map(async ([path, read]) => {
    const content = await read();
    const name = path.split("/").at(-2)!;
    const header = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/u.exec(content)?.[1] ?? "";
    const version = /^metadata:\r?\n  version: (\d+\.\d+\.\d+)$/mu.exec(header)?.[1];
    if (!version || /^name: ([\w-]+)$/mu.exec(header)?.[1] !== name) throw new Error("无效规程 " + name);
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content));
    const content_hash = "sha256:" + Array.from(new Uint8Array(hash), x => x.toString(16).padStart(2, "0")).join("");
    return { name, version, content, content_hash };
  }));
}

export function mountAdjudication(root: HTMLElement, client: RuntimeClient, handlers: {
  load: (review: Review | null, explicit: boolean) => void;
  edited: () => boolean;
  attach: (uses: SkillUse[], mode: TurnBundle["gm_mode"]) => void;
  outbox: () => void;
  openCountry: (country: string, matter?: string, jurisdiction?: string) => void;
}) {
  const branch = client.branch;
  const feedback = element("output");
  feedback.setAttribute("role", "status");
  const body = element("div");
  const heading = element("div", "", "panel-heading");
  heading.append(element("h3", "政治审签"), action("刷新办理记录", () => { void refresh(); }), feedback);
  root.replaceChildren(heading, body);
  let closed = false;
  let revision = 0;
  let busy = false;
  let status: RoundStatus | undefined;
  let lastKey = "";

  function run(work: () => Promise<unknown>, message = "", reload = true) {
    if (busy || closed) return;
    busy = true;
    body.inert = true;
    feedback.textContent = "处理中…";
    void work().then(async () => {
      if (closed) return;
      feedback.textContent = message;
      if (reload) await refresh();
    }).catch(error => {
      if (!closed) feedback.textContent = error instanceof Error ? error.message : "办理失败。";
    }).finally(() => { busy = false; body.inert = false; });
  }

  function roster({ config, roster }: State) {
    const selected = config?.participants ?? [];
    const panel = disclosure(config ? (config.confirmed ? "已启用" : "待主持确认") + " · " + selected.length + " 席 · " + branch
      : "本分支未启用 · 核对名单并启用");
    panel.open = config?.confirmed === false;
    if (config) panel.append(element("p", config.rules_version + " · 开局 " + compact(config.base_node_hash)),
      json("开局权源与可选规程", { roster: config.roster, skills: config.skills }));
    const controls = roster.filter(row => !config || selected.some(s => s.seat_id === row.seat_id)).map(row => {
      const seat = row.seat_id;
      const participant = selected.find(s => s.seat_id === seat);
      const choice = check(seat, !!participant, !!config || !row.live);
      const goal = entry("席位目标", "text", participant?.goal ?? "", false);
      goal.input.disabled = !!config || !row.live;
      const info = element("div");
      info.append(choice.box, element("p", [row.live ? row.operator_id : "等待绑定", row.operator_type,
        participant?.custodian ? "代管人 " + participant.custodian : "", row.person, row.appointment].filter(Boolean).join(" · ")));
      const grants = disclosure("可见资料与授权",
        element("p", "可查视图 · " + (row.allowed_query_views.join("、") || "无")),
        element("p", "主体 · " + (row.actor_ids.join("、") || "无")),
        element("p", "执行授权 · " + (row.mandate_ids.join("、") || "无")),
        element("p", "政治委托 · " + (row.grants.join("、") || "无")),
        element("p", "可见机构 · " + (row.visible_nodes?.join("、") || "无")));
      info.append(grants);
      return { row, choice, goal, info };
    });
    panel.append(grid(["席位与现任", "参演目标"], controls.map(({ goal, info }) => [info, goal.box])));
    if (!config?.confirmed) {
      panel.append(element("p", "确认后配置随分支保存。参与交流和代管均不增加职权，交单须按当前有效委托。"),
        action("确认名单并启用政治审签", () => run(async () => {
          const participants = config?.participants ?? controls.filter(item => item.choice.input.checked).map(({ row, goal }) => ({
            seat_id: row.seat_id, goal: goal.input.value.trim(),
            ...(row.operator_type === "caretaker" ? { custodian: row.operator_id } : {}),
          }));
          if (!participants.length || participants.some(item => !item.goal)) throw new Error("请勾选参演席位并填写各席目标。");
          await client.call("gm_configure_adjudication", { branch, participants, confirmed: true,
            ...(!config ? { gm_mode: "human", skills: await projectSkills() } : {}) });
        }, "本分支参演名单已确认。")));
    }
    return panel;
  }

  function route(record: Case, state: State) {
    const pick = options("处置", Object.entries(routes).map(([id, name]) => [id, name]), record.action);
    const target = options("合入事项", [["", "选择目标事项"], ...state.cases.filter(c => !c.stale &&
      c.action !== "link" && c.case_id !== record.case_id).map(c => [c.case_id, compact(c.case_id) + " · " +
        (c.matter ?? c.sources[0]!.seat_id) + " · " + c.sources[0]!.text.slice(0, 32)] as const)]);
    const assignee = options("经办席", [["", "请选择"], ...(state.config?.participants ?? []).map(row => [row.seat_id, row.seat_id] as const)],
      record.assignee);
    const revisit = entry("缺项与复议时间或条件", "text", record.revisit);
    const matter = entry("议案编号", "text", record.matter, false);
    const procedure = entry("政府程序案号", "text", record.government_case_id, false);
    const reason = entry("理由", "textarea");
    const lookup = action("查找已受理议案", () => run(async () => {
      const result = await client.call<ReturnType<CampaignRuntime["queryPolitics"]>>("query_politics");
      if (closed || result.audience === "seat" || !lookup.isConnected) return;
      const choices = Object.values(result.politics?.matters ?? {}).filter(item => item.deadline >= result.date);
      if (!choices.length) throw new Error("当前没有可关联议案。请先在议会页面开案并签发。");
      const select = options("议案", [["", "请选择"], ...choices.map(item => [item.id, item.title + " · " + item.id] as const)]);
      select.select.addEventListener("change", () => { matter.input.value = select.select.value; });
      lookup.replaceWith(select.box);
    }, "", false));
    const fields = element("div", "", "round-actions");
    const redraw = () => {
      const type = pick.select.value;
      fields.replaceChildren(...(type === "link" ? [target.box] : type === "open" ? [matter.box, lookup, procedure.box] :
        (type === "defer" || type === "refer") ? [matter.box, lookup, assignee.box, revisit.box] : []));
    };
    pick.select.addEventListener("change", redraw);
    redraw();
    return form([pick.box, fields, reason.box], "保存本版处置", () => run(async () => {
      const type = pick.select.value;
      if (type === "open" && !matter.input.value.trim() && !procedure.input.value.trim()) {
        throw new Error("请输入已受理的议案编号或政府程序案号。");
      }
      if (type === "link" && !target.select.value) throw new Error("请选择目标事项。");
      const transfer = type === "defer" || type === "refer";
      if (transfer && !assignee.select.value) throw new Error("请选择经办席。");
      await client.call("gm_route_case", {
        branch, case_id: record.case_id, version: record.version, action: type, reason: reason.input.value,
        ...(type === "link" ? { target_case_id: target.select.value } : {}),
        ...((type === "open" || transfer) && matter.input.value.trim() ? { matter: matter.input.value.trim() } : {}),
        ...(type === "open" && procedure.input.value.trim() ? { government_case_id: procedure.input.value.trim() } : {}),
        ...(transfer ? { assignee: assignee.select.value, revisit: revisit.input.value } : {}),
      });
      if (transfer && !closed) handlers.outbox();
    }, "处置已保存。转询和暂缓通知请在发件箱审发。"));
  }

  function docket(record: Case, state: State) {
    const panel = disclosure([record.stale ? "已失效" : stateNames[record.action], compact(record.case_id),
      "第 " + record.version + " 版", record.sources.map(item => item.seat_id).join("、")].join(" · "));
    for (const source of record.sources) {
      const row = element("article", "", "decision-item");
      row.append(element("strong", ["T" + source.turn, source.phase === "activity" ? "活动" : "正式",
        source.seat_id, source.item_id, source.visibility, source.target_seat_id].filter(Boolean).join(" · ")), element("p", source.text));
      if (source.intent) row.append(intent("本席原意", source.intent));
      if (source.suggestion) row.append(intent("分类建议", source.suggestion));
      row.append(json("来源与处置引用", { disposition: { case_id: record.case_id, version: record.version, source_id: source.source_id }, source }));
      panel.append(row);
    }
    if (record.reason) panel.append(element("p", [record.reason, record.matter, record.government_case_id, record.revisit,
      record.assignee, record.target_case_id].filter(Boolean).join(" · ")));
    if (record.procedure) panel.append(json("政府程序 · " + ({ pending: "办理中", passed: "待签发", applied: "已生效",
      rejected: "未通过", expired: "已过期", handover: "待交接" })[record.procedure.status], record.procedure),
      action("查看政府与任免程序", () => handlers.openCountry(record.procedure!.country)));
    if (record.delivery) panel.append(json("通知投递 · " + String(record.delivery.state), record.delivery), action("前往发件箱", handlers.outbox));
    if (record.results?.length) panel.append(json("已发布裁定、回执与节点", record.results));
    if (!record.stale && record.action !== "link") {
      panel.addEventListener("toggle", () => panel.append(route(record, state)), { once: true });
    }
    return panel;
  }

  function trial(review: Review) {
    const panel = disclosure("试算复核 · " + (review.stale ? "依据已变更" : review.decision ? decisions[review.decision.decision] : "待审签"));
    panel.open = true;
    panel.append(element("p", "当前审签摘要 " + review.review_digest),
      json("经济月份、守恒与试算诊断", { 月份: review.months, 守恒: review.conservation, 诊断: review.diagnostics }),
      json("分支、冻结摘要、裁决与试算规则", { bundle_digest: review.bundle_digest, evidence_digest: review.evidence_digest,
        preview_digest: review.preview_digest, bundle: review.bundle, rules: review.rules, evidence: review.evidence }),
      action("载入本版提交包以修改或重算", () => handlers.load(review, true)));
    if (review.administration) {
      panel.append(element("h3", "工程复核与积压"));
      for (const [id, row] of Object.entries(review.administration)) {
        panel.append(element("p", [id, row.office, "申请 " + row.amount, "待批 " + row.pending,
          "已准未付 " + row.payable, "累计支付 " + (row.amount - row.pending - row.payable)].join(" · ")));
      }
    }
    if (review.followups?.length) {
      panel.append(element("h3", "任命生效后的待办"));
      for (const task of review.followups) panel.append(element("p", [
        task.due ? "已到期" : "待办", task.matter, task.office, task.requirement, "期限为第 " + task.due_month + " 月",
      ].join(" · ")));
    }
    if (review.support) {
      const { positions, commitments, outreach, pending } = review.support;
      panel.append(element("h3", "政治支持与履约"));
      if (positions.length) panel.append(positionGrid(positions));
      for (const row of commitments) panel.append(element("p", [
        row.id, row.payer + " → " + row.recipient, row.currency, "原申请 " + row.requested, "审定 " + row.approved,
        "预留 " + row.reserved, "实付 " + row.paid, "释放 " + row.released, "余款 " + row.remaining,
      ].join(" · ")));
      for (const row of outreach) panel.append(element("p", [row.delivery_record, "实做工时 " + row.applied_hours,
        "接触人次 " + row.verified_contacts, "批内去重 " + row.verified_unique, row.reason].join(" · ")));
      panel.append(json("待复查 " + pending.length + " 项与有效立场", { pending, positions }));
      const due = pending.filter(p => p.reason === "review_due" && positions.some(r => r.id === p.position && r.origin === "opening"));
      if (due.length && !review.stale && !review.decision) {
        const rows = due.map(p => {
          const choice = options("复核决定", [["maintain","维持"],["strengthen","增强"],["weaken","削弱"],
            ["redirect","转向"],["withdraw","撤回"],["defer","延期"]]);
          const target = entry("转向对象编号", "text", "", false);
          const month = entry("下次复查月", "number", String(p.month + 1));
          const basis = entry("依据", "textarea");
          return { p, choice, target, month, basis };
        });
        panel.append(form(rows.flatMap(({p,choice,target,month,basis}) => [
          element("p", p.subject + " · " + p.issue), choice.box, target.box, month.box, basis.box,
        ]), "按复核结果重算", () => run(async () => {
          const estimate_reviews = rows.map(({p,choice,target,month,basis}) => ({
            review_id: p.review_id, action: choice.select.value, evidence: basis.input.value.trim(),
            ...(choice.select.value === "redirect" && { beneficiary: target.input.value.trim() }),
            ...(choice.select.value !== "withdraw" && { revisit_month: Number(month.input.value) }),
          }));
          const trial = await client.call<{ kind:string; message?:string }>("simulate_turn", {
            bundle: review.bundle, rules: { ...review.rules,
              estimate_reviews: [...(review.rules.estimate_reviews ?? []), ...estimate_reviews] },
          });
          if (trial.kind !== "valid") throw new Error(trial.message ?? "复查试算失败");
        }, "已重算，请核对新版终审清单。")));
      }
    }
    if (review.decision) panel.append(json("主持决定 · " + review.decision.reason, review.decision));
    for (const issue of review.diagnostics) panel.append(element("p",
      [issue.command_id, issue.code, issue.message, "影响命令 " + issue.affected.map(command => command.cmd_id).join("、"),
        "已移除 " + (issue.removed.join("、") || "无")].join(" · "), "result-error"));
    for (const issue of review.issues) panel.append(element("p", issue, "result-error"));
    for (const item of review.items) {
      const { source, ruling, receipts, commands } = item;
      const row = disclosure(source.seat_id + " · " + source.item_id + " · " +
        (ruling ? rulingNames[ruling.outcome] : "缺少裁定") + " · " + receipts.length + " 条试算结果");
      row.open = !!item.issues.length;
      row.append(element("p", source.text));
      if (source.intent) row.append(intent("本席原意", source.intent));
      row.append(intent("裁定分类", item.classification));
      if (ruling) row.append(element("p", [ruling.authority_basis, ruling.evidence,
        ruling.quantity_cap === undefined ? "" : "限批 " + ruling.quantity_cap + " " + (ruling.quantity_unit ?? "")].filter(Boolean).join(" · ")));
      if (item.depends_on.length) row.append(element("p", "依赖 · " + item.depends_on.join("、")));
      for (const issue of item.issues) row.append(element("p", issue, "result-error"));
      if (receipts.length) row.append(grid(["命令", "申请", "批准", "实做", "单位", "结果"], receipts.map(fact => [
        fact.cmd_id, String(commands.length === 1 ? ruling.requested_qty ?? fact.requested_qty : fact.requested_qty),
        String(fact.approved_qty), String(fact.applied_qty), ruling.quantity_unit ?? "—", executionNames[fact.status],
      ])));
      row.append(json("条件、权源、命令与回执明细", { source, original: item.intent, ruling, commands, receipts }));
      panel.append(row);
    }
    return panel;
  }

  function checklist(state: State, stage: "initial" | "final", review?: Review) {
    const requested = state.checklists.find(row => row.stage === stage);
    const actor = entry("主持标识", "text", requested?.actor_id ?? state.checklists.at(-1)?.actor_id ?? "GM");
    const final = stage === "final";
    const box = disclosure((final ? "复核" : "初裁") + "规程与确认");
    box.open = !requested?.skill_uses?.length;
    const skills = state.config!.skills.filter(skill => skill.name.startsWith("gm-")).map(({ name, version }) => {
      const required = name === "gm-turn-adjudication";
      return { name, ...check(name + "@" + version, required || !!requested?.skills.some(s => s.name === name), required) };
    });
    const selection = element("div", "", "round-actions");
    selection.append(...skills.map(skill => skill.box));
    const preview = element("div");
    const reason = entry("审签理由", "textarea");
    const reference = entry("主持确认标识");
    if (!final && requested?.skill_uses?.length) {
      const uses = requested.skill_uses;
      box.append(action("将初裁记录载入提交包", () => run(async () => {
        handlers.attach(uses, state.config?.gm_mode ?? "human");
      }, "已载入初裁规程。", false)));
    }
    const send = (decision: "approve" | "return" | "pending", checklist_digest?: string) => run(async () => {
      if (!reason.input.value.trim()) throw new Error("请填写审签理由。");
      if (decision === "approve" && handlers.edited()) throw new Error("提交包已修改。请重新试算或载入此前的试算版本。");
      if (decision === "approve" && !reference.input.value.trim()) throw new Error("请填写主持确认标识。");
      await client.call("gm_review_turn", { branch, review_digest: review!.review_digest, reason: reason.input.value, decision,
        ...(checklist_digest ? { checklist_digest, reference: reference.input.value } : {}) });
    }, decisions[decision]);
    const prepare = action("展开所选规程与审阅材料", () => run(async () => {
      const active = skills.filter(item => item.input.checked).map(item => item.name);
      const prior = requested?.skills.map(skill => skill.name);
      const names = prior && prior.length === active.length && prior.every(name => active.includes(name)) ? prior : active;
      const ticket = await client.call<Checklist>("gm_prepare_checklist", { branch, stage, actor_id: actor.input.value, skills: names });
      if (closed || !preview.isConnected) return;
      const confirmations = ticket.skills.map(skill => {
        const reviewed = check("已核对 " + skill.name + "@" + skill.version, false);
        const section = disclosure(skill.name + " · " + compact(skill.content_hash), element("pre", skill.content), reviewed.box);
        section.open = true;
        return { section, reviewed };
      });
      preview.replaceChildren(element("p", "检查表 " + ticket.checklist_digest),
        json("本次审阅材料", ticket.materials), ...confirmations.map(item => item.section), reference.box);
      const confirm = final ? action("批准此版试算", () => send("approve", ticket.checklist_digest)) :
        action("确认初裁规程", () => run(async () => {
          if (!reference.input.value.trim()) throw new Error("请填写主持确认标识。");
          const result = await client.call<{ skill_uses: SkillUse[] }>("gm_confirm_checklist",
            { branch, checklist_digest: ticket.checklist_digest, reference: reference.input.value });
          if (!closed) handlers.attach(result.skill_uses, state.config?.gm_mode ?? "human");
        }, "已确认初裁规程。"));
      const toggle = () => { confirm.disabled = !!review?.issues.length || confirmations.some(item => !item.reviewed.input.checked); };
      preview.onchange = toggle;
      toggle();
      preview.append(confirm);
    }, "", false));
    actor.input.addEventListener("input", () => preview.replaceChildren());
    selection.addEventListener("change", () => preview.replaceChildren());
    if (final && review) {
      box.append(reason.box, action("退回修改", () => send("return")), action("保留待审", () => send("pending")));
    }
    box.append(actor.box, selection, prepare, preview);
    return box;
  }

  function render(state: State) {
    const chosen = state.config;
    body.replaceChildren(roster(state));
    for (const row of state.office_work) body.append(hostOfficeWork(client,row.country,row.sources.length,run));
    if (!chosen?.confirmed) return;
    const pending = state.cases.filter(c => c.action === "pending" && !c.stale);
    const cases = disclosure("办理记录 · " + pending.length + " 件待分流，共 " + state.cases.length + " 件");
    cases.open = !!pending.length;
    for (const record of [...pending, ...state.cases.filter(c => !pending.includes(c))]) cases.append(docket(record, state));
    body.append(cases);
    for (const agenda of state.agendas) {
      const panel = disclosure("议事原单 · " + agenda.title + " · " + phases[agenda.phase]);
      panel.append(element("p", [agenda.matter, "第 " + agenda.revision + " 版", "截止 " + agenda.deadline].join(" · ")),
        element("p", "现有交单权 · " + (agenda.seat_ids.join("、") || "无")));
      for (const item of agenda.requests) panel.append(json(item.record.actor + " · " +
        ({ pending: "待受理", registered: "已登记", stale: "已失效" }[item.state]), item.record));
      panel.append(action("前往议案、原单受理与预览", () => run(async () => {
        const result = await client.call<ReturnType<CampaignRuntime["queryPolitics"]>>("query_politics");
        if (closed || result.audience === "seat") return;
        const jurisdiction = result.politics?.matters[agenda.matter]?.jurisdiction;
        const country = jurisdiction && result.politics?.jurisdictions[jurisdiction]?.country;
        if (!country) throw new Error("当前基点无法定位议案。");
        handlers.openCountry(country, agenda.matter, jurisdiction);
      }, "", false)), action("审发通知与交接", handlers.outbox));
      body.append(panel);
    }
    body.append(json("分阶段规程记录与主持检查表", { 使用记录: state.skill_uses, 主持检查表: state.checklists }));
    const review = state.review;
    if (review) body.append(trial(review));
    if (!status?.round?.frozen) return;
    if (!review || review.stale || review.decision?.decision === "return") {
      body.append(checklist(state, "initial"));
    } else if (review.decision?.decision !== "approve") body.append(checklist(state, "final", review));
  }

  async function refresh() {
    const sequence = ++revision;
    try {
      const state = await client.call<State>("gm_adjudication_status");
      if (closed || sequence !== revision) return;
      if (state.config) handlers.load(state.review, false);
      const key = JSON.stringify([state.revision, status?.round?.frozen, state.config?.confirmed, state.review?.decision]);
      if (lastKey !== key) render(state);
      lastKey = key;
    } catch (error) {
      if (!closed && sequence === revision) feedback.textContent = error instanceof Error ? error.message : "主持办理记录暂不可用。";
    }
  }
  return {
    refresh,
    update(next: RoundStatus) {
      const changed = !status || status.node_hash !== next.node_hash || status.round?.frozen !== next.round?.frozen;
      status = next;
      if (changed && !busy) void refresh();
    },
    close() { closed = true; root.replaceChildren(); },
  };
}
