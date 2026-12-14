import { seatOfficeWork } from "./office-work.js";
import type { ActivitySeatStatusResult, DeliveredCaseNotice, DeliveryDraft, RoundPreparation, RoundStatus, SeatCapabilities, SeatMessage, SeatQuestion, SeatReceipt, SubmissionItem } from "@worldsim/runtime";
import type { OpeningAmendment } from "@worldsim/core";
import { composeDirectives, directiveLabel, directiveNotices } from "./directive-workbench.js";
import { intentNames, text } from "./atlas-windows.js";
import type { RuntimeClient } from "./runtime-client.js";
import { decisionCommandForm, renderQuestions } from "./decision-forms.js";
import { disclosure, options } from "./political-forms.js";

const kindNames = { briefing: "行动简报", receipt: "结算回执", correction: "纠正通知", invitation: "分支邀请",
  handover: "席位交接", narrative: "战报", government: "政府编制变更", political: "议事召集", authority: "职权交接", activity: "常规活动" };
function deliveryName(item: DeliveryDraft) {
  const notice = item.payload.case_notice;
  return notice ? (notice.action === "refer" ? "事项转询" : "暂缓复议") : kindNames[item.kind];
}
const states = { draft: "待审", approved: "已确认", delivered: "已投递", stale: "已失效", cancelled: "已撤稿" };
const roundLabels = { preparing: "期初整备中", locked: "期初已锁定", accepting: "受理中",
  frozen: "已冻结", committed: "已结算", void: "已作废" };

function button(label: string, action: () => void): HTMLButtonElement {
  const element = text("button", label) as HTMLButtonElement;
  element.type = "button";
  element.addEventListener("click", action);
  return element;
}

function field(label: string, type = "text", initial = "") {
  const wrapper = text("label", label);
  const input = document.createElement("input");
  input.type = type;
  input.value = initial;
  input.required = true;
  if (type === "number") input.step = "any";
  wrapper.append(input);
  return { wrapper, input };
}

function pendingCase(item: DeliveredCaseNotice) {
  return disclosure((item.action === "refer" ? "转询" : "暂缓") + " · 第 " + item.version + " 版 · " + item.revisit,
    text("p", "事项编号 " + item.case_id), text("p", "实收通知 " + item.message_id));
}

function showPayload(entry: DeliveryDraft) {
  const details = document.createElement("details");
  details.append(text("summary", "查看正文与来源"));
  if (entry.payload.note) details.append(text("p", entry.payload.note));
  const disclosure = entry.payload.government;
  if (disclosure) details.append(text("p", `${disclosure.country} · ${disclosure.date}`),
    text("pre", JSON.stringify(disclosure.government, null, 2)));
  const { packet, receipt, decisions, previous_decisions, correction_of, inherited, narrative, political, authority } = entry.payload;
  for (const notice of packet?.pending_cases ?? entry.payload.activity?.pending_cases ?? []) details.append(pendingCase(notice));
  if (packet?.organization) details.append(directiveNotices(packet.organization, entry.state === "delivered" ? undefined : packet.turn));
  if (packet?.political_identity) {
    const { office, person, appointment } = packet.political_identity;
    details.append(text("p", [office, person, "任期 " + appointment].join(" · ")));
  }
  if (political) details.append(text("h4", political.title), text("p", political.text),
    text("p", "第 " + political.revision + " 版 · 截止 " + political.deadline),
    text("p", political.grants.map(grant => grant.target.id + " · " + grant.permissions.join("、")).join("\n")));
  if (authority) details.append(text("p", authority.actor + " · " + authority.date),
    text("p", "新增 " + (authority.gained.map(grant => grant.target.id).join("、") || "无")),
    text("p", "结束 " + (authority.lost.map(grant => grant.target.id).join("、") || "无")));
  if (packet) {
    details.append(text("p", `T${packet.turn} · ${packet.sim_date} · ${packet.scope_id} · ${packet.base_node_hash.slice(7, 19)}`),
      text("pre", JSON.stringify({ 账面资料: packet.views, ...(packet.monetary ? { 汇率: packet.monetary } : {}), 情报: packet.intel }, null, 2)));
  }
  if (receipt) {
    if (receipt.period) details.append(text("p", `账期 ${receipt.period.from} 至 ${receipt.period.through} · 发布节点 ${receipt.period.published_at}`));
    if (receipt.submission_status === "offline_default") details.append(text("p", receipt.submission_failure
      ? `本席缺省结算 · ${receipt.submission_failure.stage} · ${receipt.submission_failure.category}` : "本席缺省结算"));
    const outcomes = { approved: "获准", approved_capped: "获准但限量", rejected_unauthorized: "授权拒绝",
      deferred: "挂起", political_friction: "政治阻滞" };
    const execution = { applied: "全部执行", partially_applied: "部分执行", no_effect: "未执行" };
    for (const row of decisions ?? receipt.decisions ?? []) {
      const decision = document.createElement("details");
      const result = row.ruling ? outcomes[row.ruling.outcome] : "待发布";
      decision.append(text("summary", row.intent.item_id + " · " + result), text("p", row.intent.raw_order));
      if (row.intent.directive) decision.append(text("p", directiveLabel(row.intent.directive)));
      if (row.intent.intent) decision.append(text("p", intentNames[row.intent.intent.kind] + " · " + row.intent.intent.basis));
      if (row.ruling?.reason) decision.append(text("p", row.ruling.reason));
      for (const fact of row.facts) {
        decision.append(text("p", [fact.cmd_id, execution[fact.status],
          ...(fact.reason === "dependency_not_fulfilled" ? ["前置条款未完全执行"] : []),
          ...(!fact.budget ? [`申请 ${fact.requested_qty ?? "—"} · 执行 ${fact.applied_qty} ${fact.unit ?? ""}`] : [])].join(" · ")));
        if (fact.budget) decision.append(text("pre", JSON.stringify(fact.budget, null, 2)));
        for (const fill of fact.procurement ?? []) decision.append(text("p",
          `经济月 ${fill.month} · ${fill.good_id} · 订购 ${fill.ordered_qty} · 成交 ${fill.contracted_qty} · 成交金额 ${fill.procurement_payment}`));
      }
      details.append(decision);
    }
    const raw = document.createElement("details");
    raw.append(text("summary", "查看完整回执"), text("pre", JSON.stringify(receipt, null, 2)));
    details.append(raw);
  }
  if (previous_decisions?.length) details.append(text("pre", JSON.stringify({ 交接原单: previous_decisions }, null, 2)));
  if (narrative) details.append(text("pre", narrative.text_markdown));
  if (correction_of) details.append(text("p", `前件作废，消息号 ${correction_of}`));
  if (inherited?.length) details.append(text("pre", JSON.stringify(inherited.map(item => ({
    消息号: item.message_id, 正文: item.payload.note, 回执: item.payload.receipt,
    简报: item.payload.packet && { 期次: item.payload.packet.turn, 账面资料: item.payload.packet.views, 情报: item.payload.packet.intel },
  })), null, 2)));
  return details;
}

export function mountDecisionWorkflow(client: RuntimeClient, isHost: boolean, region: HTMLElement) {
  region.hidden = false;
  const feedback = text("output", "");
  feedback.setAttribute("role", "status");
  const content = document.createElement("div");
  const questionsPanel = document.createElement("div");
  region.replaceChildren(button("刷新", () => { void refresh(true); }), feedback, questionsPanel, content);
  let active = true;
  let busy = false;
  let serialized = "";
  let questionsKey = "";
  let draftRound: string | undefined;
  let draftText = "";
  const classifications = new Map<number, keyof typeof intentNames>();
  let structured: SubmissionItem[] = [];
  let plan: RoundPreparation | null = null;
  let status: RoundStatus | undefined;
  let seatPage: "tasks" | "messages" = "tasks";

  function action(work: () => Promise<unknown>) {
    if (!active || busy) return;
    busy = true;
    feedback.textContent = "";
    void work().then(() => refresh(true)).catch(error => {
      if (active) feedback.textContent = error instanceof Error ? error.message : "操作失败";
    }).finally(() => { busy = false; });
  }

  function amendment(work: RoundPreparation, fx = false) {
    const form = document.createElement("details");
    form.append(text("summary", fx ? "预览期初汇率变更" : "预览期初库存更正"));
    const actor = field(fx ? "币种代码" : "账本主体编号");
    const good = field(fx ? "生效日期" : "商品编号", fx ? "date" : "text");
    if (fx) good.input.value = work.sim_date;
    const before = field(fx ? "原报价（首次登记留空）" : "原数值", "number");
    if (fx) actor.input.addEventListener("input", () => {
      before.input.value = String(work.monetary?.rates[actor.input.value.toUpperCase()]?.rate ?? "");
    });
    const after = field("更正后数值", "number");
    const source = field("资料来源");
    const reason = field("更正理由");
    const diff = document.createElement("div");
    const read = (): OpeningAmendment => {
      if ([actor, good, after, source, reason, ...(fx ? [] : [before])].some(item => !item.input.value.trim())) throw new Error("请填写所有更正字段。");
      if (fx) return { kind: "exchange_rate", currency: actor.input.value.trim().toUpperCase(), effective_date: good.input.value,
        before: before.input.value ? before.input.valueAsNumber : null, after: after.input.valueAsNumber,
        source: source.input.value, reason: reason.input.value };
      return { kind: "inventory", actor_id: actor.input.value, good_id: good.input.value,
        before: before.input.valueAsNumber, after: after.input.valueAsNumber, source: source.input.value, reason: reason.input.value };
    };
    let ticket: { change: OpeningAmendment; digest: string } | undefined;
    const commit = button("审签更正", () => action(async () => {
      if (!ticket || JSON.stringify(ticket.change) !== JSON.stringify(read())) throw new Error("字段已修改，请重新预览。");
      await client.call("gm_commit_preparation_amendment", { round_id: work.round_id, ...ticket });
    }));
    commit.hidden = true;
    const preview = button("预览", () => {
      if (!active || busy) return;
      ticket = undefined;
      commit.hidden = true;
      const request = async () => {
        const change = read();
        const result = await client.call<{ digest: string; sim_date: string }>("gm_preview_preparation_amendment",
          { round_id: work.round_id, change });
        if (!active) return;
        ticket = { change, digest: result.digest };
        const summary = change.kind === "dynamic_economy" ? `月度经济 · ${change.industries.length} 个行业账户` :
          change.kind === "industry_spinout" ? `产业拆分 · ${change.unit_ids.length} 个生产单位` :
          `${change.kind === "inventory" ? change.actor_id + " / " + change.good_id : change.currency + " → " + work.monetary?.reference} · ${change.before ?? "首次登记"} → ${change.after}`;
        diff.replaceChildren(text("p", `${result.sim_date} · ${summary}`));
        commit.hidden = false;
      };
      void request().catch(error => { if (active) diff.textContent = error instanceof Error ? error.message : "预览失败"; });
    });
    form.append(...[actor, good, before, after, source, reason].map(item => item.wrapper), preview, diff, commit);
    return form;
  }

  function renderDraft(item: DeliveryDraft, history: DeliveryDraft[], sent: SeatMessage[]) {
    const card = document.createElement("section");
    card.className = "delivery-card";
    const delivery = sent.find(value => value.draft_id === item.draft_id && value.version === item.version);
    const version = { draft_id: item.draft_id, version: item.version, digest: item.digest };
    card.append(text("h3", `${item.seat_id} · ${deliveryName(item)} · 第 ${item.version} 版 · ${states[item.state]}`));
    if (delivery) card.append(text("p", `实发 ${new Date(delivery.sent_at).toLocaleString()} · ${delivery.read_at ? "已读" : "未读"}`));
    card.append(showPayload(item));
    const previous = history.find(value => value.draft_id === item.draft_id && value.version === item.version - 1);
    if (previous) {
      const comparison = document.createElement("details");
      comparison.append(text("summary", "上一版内容"), showPayload(previous));
      card.append(comparison);
    }
    if (item.state === "draft" || item.state === "approved") {
      const note = document.createElement("textarea");
      note.setAttribute("aria-label", "主持说明");
      note.placeholder = "补充说明";
      note.value = item.payload.note ?? "";
      card.append(note, button("保存新版", () => action(() => client.call("gm_revise_delivery_draft", { version, note: note.value }))),
        item.state === "draft" ?
          button("确认该版本", () => action(() => client.call("gm_approve_delivery", { versions: [version] }))) :
          button("正式投递", () => action(() => client.call("gm_deliver", { versions: [version] }))),
        button("撤稿", () => action(() => client.call("gm_cancel_delivery_draft", version))));
    }
    return card;
  }

  function renderHost(work: RoundPreparation | null, drafts: DeliveryDraft[], deliveries: SeatMessage[]) {
    const tools = document.createElement("div");
    tools.className = "round-actions";
    if (!work) {
      const list = field("受理席位编号（可留空）");
      tools.append(list.wrapper, button("整备下一轮", () => action(() => {
        const ids = list.input.value.split(/[、,\s]+/u).filter(Boolean);
        return client.call("gm_prepare_round", { branch: client.branch, ...(ids.length ? { seat_ids: ids } : {}) });
      })));
    } else {
      const arg = { round_id: work.round_id };
      tools.append(text("p", `T${work.turn} · ${roundLabels[work.state]} · ${work.sim_date} · ${work.base_node_hash.slice(7, 19)}`));
      if (work.state === "preparing") tools.append(amendment(work), ...(work.monetary ? [amendment(work, true)] : []),
        button("锁定期初", () => action(() => client.call("gm_lock_round_base", arg))));
      if (work.state === "preparing" || work.state === "locked") tools.append(
        button("重新生成草稿", () => action(() => client.call("gm_regenerate_round_drafts", arg))));
      if (work.state === "preparing" || work.state === "locked" || work.state === "accepting") {
        tools.append(button("作废受理方案", () => action(() => client.call("gm_cancel_round_plan", arg))));
      }
    }
    content.replaceChildren(tools);
    const latest = new Map(drafts.map(item => [item.draft_id, item]));
    if (latest.size) {
      const queue = document.createElement("div");
      queue.className = "delivery-queue";
      const candidates = [...latest.values()].filter(d => (d.state === "draft" || d.state === "approved") &&
        ["invitation", "activity", "briefing", "receipt"].includes(d.kind));
      for (const kind of new Set(candidates.map(d => d.kind))) {
        const group = candidates.filter(d => d.kind === kind).slice(0, 100);
        const versions = group.map(({ draft_id, version, digest }) => ({ draft_id, version, digest }));
        const batch = disclosure(kindNames[kind] + " · 批量审发 " + group.length + " 份");
        batch.append(text("p", group.map(d => d.seat_id + " · 第 " + d.version + " 版").join("，")),
          button("批准并投递以上版本", () => action(async () => {
            const result = await client.call<{ stale: string[] }>("gm_publish_deliveries", { branch: client.branch, versions });
            if (result.stale.length) {
              const missing = group.filter(d => result.stale.includes(d.draft_id)).map(d => d.seat_id);
              window.alert("以下席位的材料已失效，请重新核对 " + missing.join("，"));
            }
          })));
        queue.append(batch);
      }
      queue.append(...[...latest.values()].reverse().map(item => renderDraft(item, drafts, deliveries)));
      content.append(queue);
    }
  }

  function renderSeat(messages: SeatMessage[], activity: ActivitySeatStatusResult) {
    const round = status?.round;
    const self = round?.states[0];
    const state = !round ? "等待 GM 投递及开放受理" : round.frozen ? "已冻结" :
      self?.status === "pending" ? `收单截止 ${new Date(round.deadline).toLocaleString()}` : "已交单";
    content.replaceChildren();
    const office=seatPage==="tasks" && seatOfficeWork(client,activity,action);
    if (office) content.append(office);
    if (seatPage === "tasks" && round) content.append(text("p", state));
    if (seatPage === "tasks" && round?.round_id && !round.frozen && self?.status === "pending") {
      if (draftRound !== round.round_id) {
        draftRound = round.round_id;
        draftText = "";
        classifications.clear();
        structured = [];
      }
      const order = document.createElement("textarea");
      order.setAttribute("aria-label", "决策原文");
      order.placeholder = "每行写一条拟采取的行动";
      order.value = draftText;
      const lines = () => order.value.split("\n").map(value => value.trim()).filter(Boolean);
      const category = disclosure("逐条说明原意（可选）");
      const showLines = () => {
        const entries = lines();
        category.hidden = !entries.length;
        category.replaceChildren(category.firstElementChild!, ...entries.map((line, index) => {
          const field = options((index + 1) + " · " + line, [["", "保留自由文本"], ...Object.entries(intentNames)
            .map(([id, name]) => [id, name] as const)], classifications.get(index));
          field.select.addEventListener("change", () => {
            if (field.select.value) classifications.set(index, field.select.value as keyof typeof intentNames);
            else classifications.delete(index);
          });
          return field.box;
        }));
      };
      showLines();
      order.addEventListener("input", () => {
        const previous = draftText.split("\n").map(value => value.trim()).filter(Boolean);
        const current = lines();
        for (const index of classifications.keys()) if (previous[index] !== current[index]) classifications.delete(index);
        draftText = order.value;
        showLines();
      });
      const submit = (takeAction: boolean) => action(async () => {
        const briefing = await client.call<import("@worldsim/runtime").BriefingPacket>("seat_get_briefing", {});
        const relatedCase = content.querySelector<HTMLSelectElement>("#seat-political-case")?.value;
        const items: SubmissionItem[] = takeAction ? lines().map((raw_order, index) => {
          const kind = classifications.get(index);
          return { raw_order, item_id: "item-" + (index + 1), ...(kind ? { intent: { kind, basis: raw_order } } : {}) };
        }) : [];
        if (takeAction) items.push(...structured);
        if (takeAction && !items.length) throw new Error("请填写拟采取的行动。");
        await client.call("seat_submit_decision", { decision: {
          branch: round.branch, round_id: round.round_id, turn: round.turn, base_node_hash: round.base_node_hash,
          ...(briefing.political_identity ? { political_identity: {
            ...briefing.political_identity, ...(relatedCase ? { case_id: relatedCase } : {}),
          } } : {}),
          seat_id: self.seat_id, submission_id: self.seat_id + "/workbench", submission_status: takeAction ? "submitted" : "abstained", items,
        } });
      });
      const current = [...messages].reverse().find(item => item.kind === "briefing" && item.round_id === round.round_id);
      for (const notice of current?.payload.packet?.pending_cases ?? []) content.append(pendingCase(notice));
      const cases = Object.values(current?.payload.packet?.government?.government.cases ?? {});
      if (cases.length) {
        const related = document.createElement("select");
        related.id = "seat-political-case";
        related.append(new Option("一般回合决策", ""), ...cases.map(item => new Option(item.title, item.id)));
        const label = document.createElement("label");
        label.htmlFor = related.id;
        label.textContent = "相关政治事项";
        content.append(label, related);
      }
      const staged = document.createElement("ul");
      const redraw = () => staged.replaceChildren(...structured.map(item => {
        const label = item.directive ? directiveLabel(item.directive) : item.item_id;
        const row = text("li", item.raw_order + " · " + label);
        row.append(button("移除", () => {
          structured = structured.filter(other => other.item_id !== item.item_id);
          row.remove();
        }));
        return row;
      }));
      const stage = (item: SubmissionItem) => {
        const input = item.directive;
        if (input && "directive_id" in input) structured = structured.filter(previous =>
          !previous.directive || !("directive_id" in previous.directive) || previous.directive.directive_id !== input.directive_id);
        structured.push(item);
        redraw();
      };
      redraw();
      const organization = current?.payload.packet?.organization;
      if (organization) content.append(composeDirectives(organization, stage));
      content.append(order, category, decisionCommandForm(client, round.base_node_hash, stage, action),
        staged, button("交单", () => submit(true)), button("弃权", () => submit(false)));
    }
    if (seatPage === "tasks") return;
    if (!messages.length) content.append(text("p", "本席暂无正式往来。"));
    const corrections = new Set(messages.map(item => item.payload.correction_of));
    for (const entry of [...messages].reverse()) {
      const card = document.createElement("section");
      card.className = "delivery-card";
      const corrected = corrections.has(entry.message_id) ? " · 已纠正" : "";
      card.append(text("h3", `${deliveryName(entry)} · ${entry.read_at ? "已读" : "未读"}${corrected}`), showPayload(entry));
      const nodeHash = entry.payload.receipt?.node_hash;
      if (nodeHash && !corrected) {
        const output = text("pre", "");
        card.append(button("读取结算汇总", () => {
          void client.call<SeatReceipt>("seat_get_receipt", { node_hash: nodeHash }).then(({ summary }) => {
            output.textContent = summary ? JSON.stringify({
              财政: summary.fiscal, 国库现金: summary.treasury_cash, 就业: summary.markets,
              库存变动: summary.inventories, 货款: summary.trade, 覆盖: summary.budget_coverage,
            }, null, 2) : "当前没有可读的结算汇总";
          }).catch(error => { output.textContent = error instanceof Error ? error.message : "汇总读取失败"; });
        }), output);
      }
      if (!entry.read_at) card.append(button("标为已读", () => action(() => client.call("seat_mark_message_read", { message_id: entry.message_id }))));
      content.append(card);
    }
  }

  async function refresh(force = false) {
    try {
      const renderKey = JSON.stringify([status?.question_revision, status?.communication_window, status?.inbox_sequence]);
      const questionWork = force || renderKey !== questionsKey ? Promise.all([
        client.call<SeatQuestion[]>(isHost ? "gm_list_questions" : "seat_list_gm_questions", isHost ? { branch: client.branch } : {}),
        isHost ? undefined : client.call<SeatCapabilities>("seat_query_capabilities", {}),
      ]) : undefined;
      if (questionWork) void questionWork.then(([questions, capability]) => {
        if (!active) return;
        const wasOpen = questionsPanel.querySelector("details")?.open;
        const panel = renderQuestions(client, action, questions, capability);
        panel.open = Boolean(wasOpen);
        questionsPanel.replaceChildren(panel);
        questionsKey = renderKey;
      }).catch(error => {
        if (active) feedback.textContent = error instanceof Error ? error.message : "主持问答读取失败";
      });
      if (isHost) {
        const [work, drafts, deliveries] = await Promise.all([client.call<RoundPreparation | null>("gm_get_preparation"),
          client.call<DeliveryDraft[]>("gm_list_delivery_drafts"), client.call<SeatMessage[]>("gm_list_deliveries")]);
        if (!active) return;
        plan = work;
        const key = JSON.stringify([work, drafts.map(item => [item.digest, item.state]), deliveries.map(item => item.read_at)]);
        if (force || key !== serialized) renderHost(work, drafts, deliveries);
        serialized = key;
      } else {
        const [messages,activity] = await Promise.all([client.call<SeatMessage[]>("seat_list_messages", {}),
          client.call<ActivitySeatStatusResult>("seat_activity_status")]);
        if (!active) return;
        const key = JSON.stringify([seatPage, status?.round,activity.briefing?.activity_round_id,activity.submitted, messages.map(item => [item.message_id, item.read_at])]);
        if (force || key !== serialized) renderSeat(messages,activity);
        serialized = key;
      }
    } catch (error) {
      if (active) feedback.textContent = error instanceof Error ? error.message : "通信记录读取失败";
    }
  }

  void refresh();
  return { refresh, setSeatPage(page: "tasks" | "messages") {
    if (seatPage !== page) { seatPage = page; void refresh(true); }
  },
    update(next: RoundStatus) { status = next; void refresh(); },
    async intake(deadline: string) {
      if (!plan || plan.state !== "locked") throw new Error("请先在整备区锁定期初，确认并投递受理席简报。");
      await client.call("gm_open_intake", { round_id: plan.round_id, deadline });
      await refresh(true);
    },
    close() { active = false; region.hidden = true; region.replaceChildren(); },
  };
}
