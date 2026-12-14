import type { OfficeIdentity } from "@worldsim/core";
import type { CampaignRuntime, Directive, OrganizationalBriefing, SubmissionItem } from "@worldsim/runtime";
import { action, disclosure, element, entry, options } from "./political-forms.js";
import "./directives.css";

const states = { undelivered: "未送达", delivered: "已送达，未表态", accept: "愿意接受", object: "提出异议",
  refuse: "明确拒绝", unable: "无力履行", invalidated: "已失效" };
const reactions = { wait: "观望", support: "支持", oppose: "反对", report: "报告" };
const kinds = { order: "正式命令", request: "请求", negotiation: "政治条件", response: "回应", reaction: "知情人表态" };
const person = (id: OfficeIdentity) => id.person + " · " + id.office + "（" + id.appointment + "）";
function period(term: OrganizationalBriefing["appointments"][number]) {
  return [term.kind === "acting" ? "代理" : "在任", term.from + " 起", term.until && term.until + " 起失效",
    term.evidence.source].filter(Boolean).join(" · ");
}
type Host = Extract<ReturnType<CampaignRuntime["queryDirectives"]>, { audience: "host" }>;
type Notice = OrganizationalBriefing["records"][number];
type HostRecord = Host["records"][number];
type Queue = (item: SubmissionItem) => void;
const state = (choice: keyof typeof states) => element("span", states[choice], "directive-state " + choice);
export function directiveLabel(item: Directive) {
  return [kinds[item.kind], person(item.actor), "recipient" in item && "→ " + person(item.recipient),
    item.kind === "order" && [item.force_id, item.node_id, item.power_id].join(" / "),
    item.kind === "response" && states[item.choice], item.kind === "reaction" && reactions[item.choice]].filter(Boolean).join(" · ");
}

function notice(row: Notice | HostRecord, pendingTurn?: number) {
  const group = element("article", "", "directive-record");
  const created = "created" in row ? row.created : row.source;
  const heading = element("header", kinds[row.kind] + " · " + created.date);
  const proposed = pendingTurn !== undefined && row.delivered?.turn === pendingTurn;
  heading.append(proposed ? element("span", "本稿拟投递", "directive-state undelivered") : state(row.status));
  group.append(heading, element("p", person(row.actor) + " → " + person(row.recipient)), element("strong", row.text));
  if (row.source) group.append(element("small", ["原单", row.source.seat_id, row.source.submission_id, row.source.item_id].join(" · ")));
  if (row.power_id) group.append(element("small", ["依据", row.power_id, row.force_id, row.node_id].join(" · ")));
  if ("authority" in row && row.authority) group.append(element("small", "归属路径 " + [...row.authority.path].reverse().join(" → ")));
  if (row.delivered && !proposed) group.append(element("small", "实发 " + row.delivered.date + " · T" + row.delivered.turn));
  if ("invalidated" in row && row.invalidated) group.append(element("small", row.invalidated.date + " · " + row.invalidated.reason));
  else if ("reason" in row && row.reason) group.append(element("small", row.reason));
  for (const r of row.responses) {
    const label = element("p", "date" in r ? r.date : r.source.date);
    label.append(state(r.choice), " ", r.text);
    group.append(label);
    if (r.capacity) group.append(element("small", "可办 " + r.capacity.available + " / 申请 " + r.capacity.requested + " " + r.capacity.unit));
  }
  for (const r of row.reactions) group.append(element("p", [
    "date" in r ? r.date : r.source.date, "针对 T" + r.response_turn, person(r.actor), reactions[r.choice], r.text,
  ].join(" · ")));
  group.append(disclosure("事项编号", element("small", row.directive_id)));
  return group;
}

export function directiveLedger(data: Host) {
  const panel = element("section", "", "directive-ledger");
  const orders = data.mandates.flatMap(group => group.orders);
  const grants = data.mandates.flatMap(group => group.powers);
  const directory = disclosure("授权范围与例外 · " + grants.length + " 项");
  for (const grant of grants) {
    const rules = grant.formation!;
    const addresses = orders.filter(order => order.power_id === grant.id);
    const term = data.mandates.flatMap(group => group.appointments).find(entry => entry.id === addresses[0]?.actor.appointment);
    const card = element("article", "", "directive-record");
    card.append(element("strong", [grant.node, grant.subject, rules.node_id].join(" / ")),
      element("small", [grant.id, grant.from ?? "起始未限", grant.until ? grant.until + " 起失效" : "结束未限", grant.evidence.source].join(" · ")),
      element("p", addresses.length ? "在任 " + person(addresses[0]!.actor) + " · 可发至 " +
        addresses.map(o => o.recipient.office).join("、") : "当前无有效在任发令人"));
    if (term) card.append(element("small", period(term)));
    if (rules.independent) card.append(element("small", "独立建制"));
    if (rules.reserved_node_ids?.length) card.append(element("small", "保留 " + rules.reserved_node_ids.join("、")));
    directory.append(card);
  }
  const records = element("div");
  const filter = options("筛选办理状态", [["", "全部状态"], ...Object.entries(states)]);
  function show() {
    const rows = [...data.records].reverse().filter(row => !filter.select.value || row.status === filter.select.value);
    records.replaceChildren(...rows.map(row => notice(row)));
    if (!rows.length) records.append(element("p", "此范围暂无组织公务。", "empty"));
  }
  filter.select.addEventListener("change", show);
  panel.append(directory, element("p", "接受只表示本人意向。实际履行、拨款与任免各按相应程序核实。"),
    filter.box, records);
  show();
  return panel;
}

export function directiveNotices(data: OrganizationalBriefing, pendingTurn?: number) {
  const box = disclosure("组织公务 · " + data.records.length + " 件", ...data.records.map(row => notice(row, pendingTurn)));
  box.append(element("small", "可用任职 " + data.actors.map(person).join("、")));
  return box;
}

function addToQueue(text: HTMLInputElement | HTMLTextAreaElement, payload: Directive, add: Queue) {
  add({ item_id: "office-" + crypto.randomUUID(), raw_order: text.value.trim(), directive: payload });
  text.value = "";
}

function replyTo(row: Notice, add: Queue) {
  const panel = notice(row);
  const actor = row.respond_as ?? row.react_as;
  if (!actor) return panel;
  const choices = row.respond_as ? ["accept", "object", "refuse", "unable"].map(id => [id, states[id as keyof typeof states]] as const) :
    Object.entries(reactions);
  const choice = options(row.respond_as ? "我的回应" : "独立表态", [["", "请选择"], ...choices]);
  const words = entry("回应依据", "textarea");
  const requested = entry("申请量", "number"), available = entry("可办量", "number"), unit = entry("单位");
  const capacity = element("div", "", "directive-capacity");
  capacity.append(requested.box, available.box, unit.box);
  capacity.hidden = true;
  choice.select.addEventListener("change", () => { capacity.hidden = choice.select.value !== "unable"; });
  const warning = element("output");
  warning.setAttribute("aria-live", "polite");
  panel.append(choice.box, capacity, words.box, action("加入回应", () => {
    const selected = choice.select.value;
    if (!selected || !words.input.value.trim()) { warning.textContent = "请选择回应并说明依据。"; return; }
    const address = { directive_id: row.directive_id, actor };
    let figures;
    if (selected === "unable" && [requested, available, unit].some(field => field.input.value.trim())) {
      figures = { requested: Number(requested.input.value), available: Number(available.input.value), unit: unit.input.value.trim() };
      if (!available.input.value || !figures.unit || !(figures.available >= 0 && figures.requested > figures.available)) {
        warning.textContent = "请核对申请量、可办量与单位。数量不明时三项均留空。";
        return;
      }
    }
    const payload: Directive = row.respond_as
      ? { ...address, kind: "response", choice: selected as "accept" | "object" | "refuse" | "unable", ...(figures && { capacity: figures }) }
      : { ...address, kind: "reaction", choice: selected as keyof typeof reactions };
    addToQueue(words.input, payload, add);
    warning.textContent = "已加入本轮原单，可重新选择后替换。";
  }), warning);
  return panel;
}

export function composeDirectives(data: OrganizationalBriefing, add: Queue) {
  const pending = data.records.filter(row => row.respond_as || row.react_as);
  const box = disclosure("组织公务与回应 · 待办 " + pending.length);
  box.classList.add("directive-compose");
  box.open = pending.length > 0;
  box.append(...pending.map(row => replyTo(row, add)));
  const shown = data.records.filter(row => !pending.includes(row));
  if (shown.length) box.append(disclosure("已发与已办 · " + shown.length, ...shown.map(row => notice(row))));
  const actors = options("本项职务", data.actors.map(row => [row.office, person(row)]));
  const mode = options("公务类型", [["order", "正式命令"], ["request", "请求"], ["negotiation", "政治条件"]]);
  const area = element("div");
  const body = entry("公务原文", "textarea");
  const status = element("output");
  status.setAttribute("aria-live", "polite");
  function refresh() {
    status.textContent = "";
    const actor = data.actors[actors.select.selectedIndex]!;
    const role = data.appointments.find(term => term.id === actor.appointment)!;
    const mandate = element("small", period(role));
    const orders = data.orders.filter(row => row.actor.office === actor.office);
    const isOrder = mode.select.value === "order";
    const targets = isOrder ? orders.map(row => row.recipient) : data.contacts.filter(row => row.person !== actor.person);
    const recipient = options("收件人", targets.map((row, i) =>
      [String(i), person(row) + (isOrder ? " · " + orders[i]!.force_id + " / " + orders[i]!.node_id : "")]));
    const copies = element("div");
    const proof = element("small");
    const choices = new Map<HTMLInputElement, OfficeIdentity>();
    function address() {
      const selected = targets[recipient.select.selectedIndex];
      const power = data.powers.find(row => row.id === orders[recipient.select.selectedIndex]?.power_id);
      proof.textContent = isOrder && power ? [power.id, power.evidence.source, power.from && power.from + " 起",
        power.until && power.until + " 起失效", power.formation?.independent && "独立建制",
        power.formation?.reserved_node_ids?.length && "保留 " + power.formation.reserved_node_ids.join("、")].filter(Boolean).join(" · ") : "";
      choices.clear();
      const list = disclosure("抄告回应（可选）");
      for (const other of data.contacts.filter(row => row.person !== actor.person && row.person !== selected?.person)) {
        const label = element("label", "", "directive-observer");
        const check = element("input");
        check.type = "checkbox";
        choices.set(check, other);
        label.append(check, person(other));
        list.append(label);
      }
      copies.replaceChildren(...(choices.size ? [list] : []));
    }
    recipient.select.addEventListener("change", address);
    address();
    if (!targets.length) {
      area.replaceChildren(mandate, element("p", isOrder ? "此职务暂无可发的正式命令。可另选请求或政治条件。" : "当前没有获准联系的其他任职人。"));
      return;
    }
    area.replaceChildren(mandate, recipient.box, proof, copies, body.box, action("加入公务", () => {
      if (!body.input.value.trim()) { status.textContent = "请填写公务原文。"; return; }
      const index = recipient.select.selectedIndex;
      const observers = [...choices].filter(([box]) => box.checked).map(([, person]) => person);
      if (observers.length > 32 || new Set(observers.map(o => o.person)).size !== observers.length) {
        status.textContent = "每人限抄告一职，最多 32 人。";
        return;
      }
      const payload: Directive = isOrder ? { ...orders[index]!, observers } :
        { kind: mode.select.value as "request" | "negotiation", actor, recipient: targets[index]!, observers };
      addToQueue(body.input, payload, add);
      status.textContent = "已加入原单，交单前可在下方移除。";
    }), status);
  }
  actors.select.addEventListener("change", refresh);
  mode.select.addEventListener("change", refresh);
  box.append(element("h4", "发起公务"), actors.box, mode.box, area);
  refresh();
  return box;
}
