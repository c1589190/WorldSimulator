import { directiveLabel } from "./directive-workbench.js";
import type { AtlasTimeline, AtlasView, AtlasSeat, MapForce, MapLink, MapMarket } from "@worldsim/runtime";

export type Entity = { kind: "country" | "force" | "link"; id: string };
export type Field = readonly [string, string];
export type OpenAction = { label: string; run: () => void };

export const amount = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
export function geographicName(value: string): string { return value.replace(/\\n|[\r\n]+/gu, ""); }
const displayNames = new Intl.DisplayNames(["zh-CN"], { type: "region", fallback: "none" });
export function countryName(id: string): string {
  // Intl 将 XA、XB 定义为本地化测试区。合成剧本没有公开名称时保留其代码。
  return /^[A-Z]{2}$/u.test(id) && id !== "XA" && id !== "XB" ? displayNames.of(id) ?? id : id;
}
export const forceNames: Readonly<Record<string, string>> = { personnel: "人力总表", land: "陆上单位", infantry: "步兵", armor: "装甲", airforce: "空军", navy: "海军" };
export const seatStatus = {
  pending: "待交", submitted: "已提交", abstained: "弃权", offline_default: "离线兜底", inactive: "无已发记录",
};
const operatorNames = { human: "真人操作者", ai_agent: "AI 决策人", caretaker: "代管" };
export const intentNames = { execute: "执行", case: "立案办理", report: "报告或补报", stance: "表达立场", maintain: "维持现状", unclear: "待核实" };
export const rulingNames = {
  approved: "批准", approved_capped: "限量批准", rejected_unauthorized: "越权驳回", deferred: "暂缓",
  political_friction: "按政治摩擦裁定",
};
export const executionNames = { applied: "已执行", partially_applied: "部分执行", no_effect: "未生效" };
const conditionPoints = { on_freeze: "冻结收单时", pre_stage1: "结算前", post_stage4: "运输结算后" };
const conditionBases = { known_intel: "已知情报", formal_response: "正式答复", objective_event: "客观事件" };

export function seatName(seat: AtlasSeat): string {
  if (seat.display_name) return seat.display_name;
  const roles: Readonly<Record<string, string>> = { war: "军务席", finance: "财政席", industry: "产业席", railway: "铁路席",
    export: "出口席", government: "政府席", economy: "经济席", defense: "军务席" };
  const suffix = seat.seat_id.split("-").at(-1) ?? "";
  return seat.countries.length === 1 && roles[suffix] ? `${countryName(seat.countries[0]!)} · ${roles[suffix]}` : seat.seat_id;
}

export function text<K extends keyof HTMLElementTagNameMap>(tag: K, value = "", className?: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.textContent = value;
  if (className) element.className = className;
  return element;
}

export function action(label: string, execute: () => void, className?: string): HTMLButtonElement {
  const result = text("button", label, className);
  result.type = "button";
  result.addEventListener("click", execute);
  return result;
}

export function showFields(
  target: HTMLElement, title: string, fields: readonly Field[], actions: readonly OpenAction[] = [],
  sections: readonly { title: string; entries: readonly string[] }[] = [],
) {
  const list = document.createElement("dl");
  for (const [label, value] of fields) list.append(text("dt", label), text("dd", value));
  target.replaceChildren(text("h3", title), list);
  for (const section of sections) {
    if (!section.entries.length) continue;
    const bullets = document.createElement("ul");
    bullets.append(...section.entries.map(value => text("li", value)));
    target.append(text("h4", section.title), bullets);
  }
  if (actions.length) {
    const tools = document.createElement("div");
    tools.className = "detail-actions";
    tools.append(...actions.map(item => action(item.label, item.run)));
    target.append(tools);
  }
}

export interface CountryEntity {
  id: string;
  name: string;
  territory: number[];
  relations: string[];
  controls: number[];
  markets: MapMarket[];
  forces: MapForce[];
  seats: AtlasSeat[];
}

export function countriesFor(scene: AtlasView): Map<string, CountryEntity> {
  const result = new Map<string, CountryEntity>();
  function find(id: string) {
    let country = result.get(id);
    if (!country) {
      country = { id, name: countryName(id), territory: [], relations: [], controls: [], markets: [], forces: [], seats: [] };
      result.set(id, country);
    }
    return country;
  }
  for (const [id, name] of Object.entries(scene.country_names ?? {})) find(id).name = name;
  for(const {a,b,type,directional} of scene.map.relations??[]){
    const label=({war:"交战",truce:"停火",peace:"和平",recognize:"承认"} as Record<string,string>)[type]??type;
    find(a).relations.push(label+(directional?" → ":" · ")+countryName(b));
    find(b).relations.push(label+(directional?" ← ":" · ")+countryName(a));
  }
  for (const [id, province] of Object.entries(scene.map.provinces)) {
    if (["uncontrolled","unknown"].includes(province.controller_id)) continue;
    find(province.controller_id).territory.push(Number(id));
    find(province.controller_id).controls.push(Number(id));
  }
  for (const market of Object.values(scene.map.markets)) {
    const country = market.country_id ?? Object.values(scene.map.provinces).find(item => item.market_zone_id === market.id)?.controller_id;
    if (country) find(country).markets.push(market);
  }
  for (const force of scene.map.forces) find(force.country_id).forces.push(force);
  for (const seat of scene.seats) for (const country of seat.countries) find(country).seats.push(seat);
  return result;
}

export function routeStatus(link: MapLink): string {
  return link.passable === true ? "通行" : link.passable === false ? "阻断" : "待核";
}

export type RouteFilter = "all" | "blocked" | "backlog";
export function matchingRoute(link: MapLink, filter: RouteFilter) {
  if (filter === "blocked") return link.passable === false;
  if (filter === "backlog") return link.batches.some(batch => batch.status === "stranded");
  return true;
}

export function decisionDetails(seat: AtlasSeat, tick: number | null) {
  const fields: Field[] = [["席位编号", seat.seat_id], ["所属", seat.countries.map(countryName).join("、") || "—"],
    ["收单状态", seatStatus[seat.status]]];
  if (tick !== null) fields.push(["决策期", `T${tick}`]);
  if (seat.operator_type) fields.push(["操作者类型", operatorNames[seat.operator_type]]);
  if (seat.operator_id) fields.push(["操作者", seat.operator_id]);
  if (seat.model_source) fields.push(["决策模型", seat.model_source.reported_model ?? seat.model_source.requested_model]);
  return fields;
}

export function appendDecisions(target: HTMLElement, seat: AtlasSeat, unit: (id: string) => string | undefined) {
  for (const { intent, ruling, facts } of seat.decisions ?? []) {
    const card = text("article", "", "decision-item");
    card.append(text("h4", "提交事项"), text("p", intent.raw_order));
    if (intent.directive) card.append(text("p", directiveLabel(intent.directive)));
    if (intent.intent) card.append(text("p", [intentNames[intent.intent.kind], intent.intent.basis, intent.intent.ambiguity].filter(Boolean).join(" · ")));
    const condition = intent.conditional;
    if (condition) {
      card.append(text("p", `条件 · ${conditionBases[condition.trigger_basis]} / ${condition.condition_target} · ${conditionPoints[condition.eval_point]}核对 · 未决时 ${condition.default_if_unresolved}`));
    }
    card.append(text("h4", "裁定"), text("p", ruling ? rulingNames[ruling.outcome] : "档案无裁定记录"));
    if (ruling?.quantity_cap !== undefined) card.append(text("p", `裁定上限 ${amount.format(ruling.quantity_cap)}`));
    if (ruling?.authority_basis) card.append(text("p", `权源 · ${ruling.authority_basis}`));
    if (ruling?.evidence) card.append(text("p", `依据 · ${ruling.evidence}`));
    if (ruling?.condition_resolution) {
      const resolution = ruling.condition_resolution;
      const branch = resolution.chosen_branch === "triggered" ? "触发" : resolution.chosen_branch;
      card.append(text("p", `条件结果 · ${conditionPoints[resolution.evaluated_at]} · ${branch}`));
    }
    card.append(text("h4", "实际执行"));
    for (const fact of facts) {
      const suffix = fact.good_id ? ` ${unit(fact.good_id) ?? "单位未登记"}` : "";
      const qty = (value: number) => amount.format(value) + suffix;
      const parts = [executionNames[fact.status], `T${fact.effective_tick}`,
        ...(fact.requested_qty === undefined ? [] : [`请求 ${qty(fact.requested_qty)}`]),
        ...(fact.approved_qty === undefined ? [] : [`核准 ${qty(fact.approved_qty)}`]),
        `实际 ${qty(fact.applied_qty)}`];
      const entry = text("p", parts.join(" · "));
      entry.title = fact.cmd_id;
      card.append(entry);
    }
    if (!facts.length) card.append(text("p", ruling ? "本事项无可见执行回执。" : "档案无执行记录。"));
    target.append(card);
  }
}

export function appendNextRound(target: HTMLElement, round: NonNullable<AtlasView["next_round"]>, seat: AtlasSeat) {
  const next = round.seats.find(item => item.seat_id === seat.seat_id);
  if (!next) return;
  const status = round.frozen ? "收件已冻结，待裁定与发布" : "收单中";
  const panel = text("section", "", "decision-item");
  panel.append(text("h4", `T${round.turn} 下一轮收单`), text("p", `${seatStatus[next.status]} · ${status}`));
  for (const item of next.items ?? []) panel.append(text("p", item.raw_order));
  target.append(panel);
}

export function timelineControls(select: (hash?: string) => void, branch: (id: string) => void) {
  const panel = document.querySelector<HTMLElement>("#timeline")!;
  const picker = document.querySelector<HTMLSelectElement>("#timeline-branch")!;
  const track = document.querySelector<HTMLOListElement>("#timeline-nodes")!;
  const previous = document.querySelector<HTMLButtonElement>("#timeline-prev")!;
  const next = document.querySelector<HTMLButtonElement>("#timeline-next")!;
  const head = document.querySelector<HTMLButtonElement>("#timeline-head")!;
  let data: AtlasTimeline | undefined;
  let index = -1;
  let rendered = "";
  picker.addEventListener("change", () => branch(picker.value));
  previous.addEventListener("click", () => select(data?.nodes[index - 1]?.node_hash));
  next.addEventListener("click", () => select(data?.nodes[index + 1]?.node_hash));
  head.addEventListener("click", () => select());

  return (current?: AtlasTimeline, hash?: string) => {
    data = current;
    panel.hidden = !data?.nodes.length;
    if (!data || !data.nodes.length) { rendered = ""; return; }
    const selected = hash ?? data.head_node_hash;
    index = data.nodes.findIndex(node => node.node_hash === selected);
    const key = JSON.stringify([data.branch, data.branches, data.nodes.map(node => node.node_hash), selected]);
    if (key === rendered) return;
    rendered = key;
    picker.replaceChildren(...data.branches.map(id => new Option(id, id, false, id === data?.branch)));
    previous.disabled = index < 1;
    next.disabled = index < 0 || index >= data.nodes.length - 1;
    head.disabled = selected === data.head_node_hash;
    let active: HTMLButtonElement | undefined;
    const totals = new Map<string, number>();
    const occurrence = new Map<string, number>();
    for (const node of data.nodes) totals.set(node.sim_date, (totals.get(node.sim_date) ?? 0) + 1);
    track.replaceChildren(...data.nodes.map(node => {
      const target = action("", () => select(node.node_hash));
      const number = (occurrence.get(node.sim_date) ?? 0) + 1;
      occurrence.set(node.sim_date, number);
      const label = totals.get(node.sim_date)! > 1 ? ` · ${number}/${totals.get(node.sim_date)}` : "";
      target.title = `T${node.tick} · ${node.sim_date}${label}`;
      target.setAttribute("aria-label", target.title);
      target.append(text("strong", `T${node.tick}${label}`), text("small", node.sim_date));
      if (node.node_hash === selected) {
        target.setAttribute("aria-current", "step");
        active = target;
      }
      const wrapper = document.createElement("li");
      wrapper.append(target);
      return wrapper;
    }));
    active?.scrollIntoView({ inline: "nearest", block: "nearest" });
  };
}
