import { politicalCaseStatus, staffingReport } from "@worldsim/core";
import type {
  Government, GovernmentAppointment, GovernmentCase, GovernmentChange, GovernmentEffect, GovernmentNode,
  GovernmentOperation, GovernmentTemplate, GovernmentVote, PoliticalRole, PersonnelEvent, PersonnelLink, PersonnelProfile,
} from "@worldsim/core";
import type { CampaignRuntime, GovernmentDraft, GovernmentPreview } from "@worldsim/runtime";
import { text } from "./atlas-windows.js";
import type { RuntimeClient } from "./runtime-client.js";

interface View {
  node_hash: string;
  sim_date: string;
  as_of_date: string;
  world_tick?: number;
  countries: string[];
  government: Government | null;
  templates: GovernmentTemplate[];
}
type OptionItem = readonly [value: string, name: string];
type Workflow = "correction" | "proposal" | "step" | "enact" | "initialize";
const roles: Record<PoliticalRole, string> = {
  propose: "提案", vote: "表决", approve: "批准", countersign: "副署", supervise: "监督", execute: "执行", command: "指挥",
};
const kinds = { institution: "机构", body: "集体机关", office: "职务", unit: "单位" };
const tenancy = { incumbent: "正式任职", acting: "代理", vacant: "明确空缺" };
const representationKinds = { manager: "经理", shareholder: "股东", delegate: "受托人", political: "政治代表" };
const operatorNames: Record<string, string> = { human: "真人", ai_agent: "模型", caretaker: "代管" };
const movement: Record<PersonnelEvent["type"], string> = {
  appoint: "上任", transfer: "调任", dismiss: "免职", leave: "暂离", reinstate: "复职",
  retire: "退休", death: "死亡", register: "登记干部组", identify: "具名登记", graduate: "毕业补入",
};
const availability: Record<PersonnelProfile["status"], string> = {
  available: "可任用", leave: "暂离", retired: "退休", dead: "死亡",
};
const linkKinds: Record<PersonnelLink["relation"], string> = {
  recommend: "推荐", support: "支持", disagree: "分歧", colleague: "共事",
};
const basis: Record<PersonnelLink["basis"], string> = {
  fact: "已核实", assessment: "判断", allegation: "待核实指控",
};
const results = { passed: "通过", rejected: "否决", waived: "已免除" };
const categories: Record<string, string> = {
  pool: "干部组", profile: "具名人员", connection: "人物关系", personnel: "人员流动",
  identity: "分支身份规则", node: "编制", person: "人物", appointment: "任期", relation: "关系", power: "职权",
  case: "政治事项", "effective-case": "程序状态", mandate: "执行授权", seat: "决策席",
  template: "模板", "government-template": "生效模板", procedure: "政治程序", succession: "组织承继",
};
const states: Record<string, string> = {
  person: "只允许在任人物接入",
  pending: "办理中", rejected: "已否决", passed: "待发布", applied: "已发布", expired: "已过期", handover: "待交接",
};
const chunks = (value: string) => [...new Set(value.split(/[,，\s]+/).filter(Boolean))];

function button(label: string, run: () => unknown) {
  const element = document.createElement("button");
  element.type = "button";
  element.textContent = label;
  element.addEventListener("click", run);
  return element;
}

function field(label: string, input: HTMLElement) {
  const row = document.createElement("label");
  input.setAttribute("aria-label", label);
  row.append(document.createTextNode(label), input);
  return row;
}

function input(value = "", type = "text", placeholder = "") {
  const element = document.createElement("input");
  element.type = type;
  element.value = value;
  element.placeholder = placeholder;
  return element;
}

function select(options: readonly OptionItem[], value?: string) {
  const element = document.createElement("select");
  element.append(...options.map(([id, name]) => new Option(name, id)));
  if (value !== undefined) element.value = value;
  return element;
}

function section(title: string, ...children: (Node | string)[]) {
  const block = document.createElement("section");
  block.append(text("h3", title), ...children);
  return block;
}

function appointmentAt(state: Government | null, office: string, date: string) {
  return Object.values(state?.appointments ?? {}).find(item => item.office === office && item.from <= date && (!item.until || date < item.until));
}

function caseState(record: GovernmentCase, date = record.opened) {
  return states[politicalCaseStatus(record, date)];
}

function operationLabel(operation: GovernmentOperation, names: (id: string) => string): string {
  switch (operation.kind) {
    case "put_node": return "新增编制 · " + operation.node.name;
    case "edit_node": return "调整编制 · " + names(operation.node) + (operation.name ? " → " + operation.name : "");
    case "register_pool": return "登记干部组 · " + operation.pool.id + " · " + operation.pool.available + " 人";
    case "identify_person": return "具名登记 · " + names(operation.person) + " · " + operation.pool;
    case "record_connection": return [names(operation.link.source_person), linkKinds[operation.link.relation],
      names(operation.link.target), operation.link.issue, basis[operation.link.basis]].join(" · ");
    case "end_connection": return "结束人物关系 · " + operation.link;
    case "move_person": {
      const m = operation.move;
      return [movement[m.type], names(m.person), "from" in m && "原任期 " + m.from,
        "to" in m && m.to && names(m.to.office) + " · 每月 " + m.to.hours + " 小时",
        "pool" in m && m.pool].filter(Boolean).join(" · ");
    }
    case "move_group": {
      const m = operation.move;
      return [movement[m.type],m.pool,"to" in m && "转入 " + m.to,m.count + " 人"].filter(Boolean).join(" · ");
    }
    case "put_person": return "登记人物 · " + operation.person.name;
    case "assign": return tenancy[operation.appointment.kind] + " · " + names(operation.appointment.office) + " / " +
      (operation.appointment.person ? names(operation.appointment.person) : "空缺");
    case "end_appointment": return "结束任期 · " + operation.appointment;
    case "put_relation": return "登记关系 · " + names(operation.relation.from) + " → " + names(operation.relation.to);
    case "remove_relation": return "撤销关系 · " + operation.relation;
    case "put_power": return "设定职权 · " + names(operation.power.node) + " / " + roles[operation.power.role] + " / " + operation.power.subject;
    case "remove_power": return "撤销职权 · " + operation.power;
    case "retire_node": return "撤销与承继 · " + names(operation.node);
    case "open_case": return "发起事项 · " + operation.title;
    case "record_step": return "登记程序 · " + operation.case_id + " / " + operation.step;
    case "issue_mandate": return "发放执行授权 · " + operation.mandate.id;
    case "revoke_mandate": return "撤回执行授权 · " + operation.mandate;
    case "put_template": return "保存模板 · " + operation.template.label;
    case "use_template": return "套用模板 · " + operation.template;
    case "require_person_seats": return "启用具名席位 · 未登记代表的组织席将停用";
    case "set_legacy_seats": return "调整旧席位迁移清单";
    case "put_procedure": return "登记政治程序 · " + operation.procedure.id;
    case "set_tax_code": return "修订税法 · 企业税 " + (operation.tax_code.corporate_profit_tax * 100).toFixed(1) + "%";
    case "enact_budget": return operation.budget ? "颁布预算案 · " + operation.budget.budget_id : "终止常态预算";
    case "set_central_bank": return "调整央行制度 · 基准利率 " + (operation.central_bank.policy_rate * 100).toFixed(2) + "%";
    case "set_market_regulation": return "修订市场监管法案";
    case "set_state_holding": return operation.org_id ? "设立国有控股 · " + names(operation.org_id) : "撤销国有控股";
  }
}

function changeValue(value: unknown, names: (id: string) => string): string {
  if (value == null) return "无";
  if (typeof value === "string") return states[value] ?? names(value);
  if (typeof value !== "object") return String(value);
  const row = value as Record<string, unknown>;
  const id = (item: unknown) => typeof item === "string" ? names(item) : "—";
  if (typeof row.sequence === "number") {
    const e = value as PersonnelEvent;
    return [e.date + " 第 " + e.sequence + " 项",movement[e.type],e.person && names(e.person),
      e.count + " 人",e.from_pool && "原组 " + e.from_pool,e.to_pool && "转至 " + e.to_pool,
      e.exit && "现役减少 " + e.exit.count + " 人 · 人口组 " + e.exit.pop,e.evidence.source].filter(Boolean).join(" · ");
  }
  if (typeof row.available === "number") return [id(row.department), row.region, row.grade,
    "未具名可用 " + row.available + " 人", "暂离 " + row.on_leave + " 人"].join(" · ");
  if (typeof row.monthly_hours === "number") return [id(row.person), row.pool,
    availability[row.status as PersonnelProfile["status"]], row.monthly_hours + " 小时/月"].join(" · ");
  if (typeof row.source_person === "string") return [id(row.source_person),linkKinds[row.relation as PersonnelLink["relation"]],
    id(row.target),row.issue,basis[row.basis as PersonnelLink["basis"]],row.from,row.until ?? "持续"].join(" · ");
  if (typeof row.appointment === "string" && typeof row.person === "string") {
    const seat = row.seat as { actor_ids?: string[]; mandate_ids?: string[] } | undefined;
    const scope = row.scope as { allowed_query_views?: string[]; owned_actor_ids?: string[] } | undefined;
    const rep = row.representation as NonNullable<GovernmentNode["access"]>["representation"];
    return [id(row.person), "任期 " + row.appointment,
      rep && [representationKinds[rep.kind], rep.subject, rep.from, rep.until ?? "持续", rep.source,
        rep.political_grant_ids?.join("、")].filter(Boolean).join(" · "),
      scope?.owned_actor_ids?.length ? "查阅账户 " + scope.owned_actor_ids.join("、") : "无查阅账户",
      seat?.actor_ids?.length ? "执行主体 " + seat.actor_ids.map(names).join("、") : "无执行主体",
      seat?.mandate_ids?.length ? "执行授权 " + seat.mandate_ids.join("、") : "无执行授权",
      scope?.allowed_query_views?.join("、")].filter(Boolean).join(" · ");
  }
  if (typeof row.kind === "string" && row.kind in tenancy) return [tenancy[row.kind as keyof typeof tenancy],
    id(row.person), id(row.office), row.from, row.until ?? "持续"].join(" · ");
  if (typeof row.name === "string") {
    const access = row.access as { actor_ids?: string[]; mandate_ids?: string[]; query_views?: string[] } | undefined;
    return [row.name, row.parent === null ? "直属" : row.parent === undefined ? undefined : "隶属 " + id(row.parent),
      row.operational === false ? "未运转" : row.operational === true ? "在运转" : undefined, row.retired,
      access?.actor_ids?.map(names).join("、"), access?.mandate_ids?.join("、"), access?.query_views?.join("、")].filter(Boolean).join(" · ");
  }
  if (typeof row.title === "string") return row.title + " · " + caseState(value as GovernmentCase);
  if (typeof row.role === "string") return [id(row.node), roles[row.role as PoliticalRole], row.subject].join(" · ");
  if (typeof row.type === "string") return [id(row.from), row.type, id(row.to)].join(" · ");
  if (typeof row.agent_id === "string") return [id(row.agent_id), id(row.principal_id), row.action, row.target_ref,
    "T" + row.starts_at_tick, row.ends_before_tick == null ? "持续" : "至 T" + row.ends_before_tick,
    row.active ? "有效" : "停用"].join(" · ");
  if (typeof row.version === "number") return [row.label ?? row.id, "v" + row.version].join(" · ");
  if (Array.isArray(row.replacements)) return row.replacements.map(value => id(value)).join("、") || "终止";
  if (Array.isArray(row.steps)) return [row.subject, row.steps.length + " 个程序步骤"].join(" · ");
  return id(row.id);
}

export function mountGovernmentEditor(root: HTMLElement, client: RuntimeClient, audience: "host" | "spectator" | "seat",
  showOutbox: () => void, openLegislature?: (country: string) => void) {
  type PoliticalView = Exclude<ReturnType<CampaignRuntime["queryPolitics"]>, { audience: "seat" }>;
  let politicalView: PoliticalView | undefined;
  type SeatIdentities = ReturnType<CampaignRuntime["querySeatIdentities"]>;
  let identities: SeatIdentities | undefined;
  let view: View | undefined;
  let country = "";
  let historical: string | undefined;
  let selected = "";
  const collapsed = new Set<string>();
  let law = false;
  let search = "";
  let showPersonnel = false;
  let busy = false;
  let pendingPosition: [country: string | undefined, node: string | undefined] | undefined;
  let revision = 0;
  let closed = false;
  let operations: GovernmentOperation[] = [];
  let workflow: Workflow = "correction";
  let reference: GovernmentDraft | undefined;
  let preview: GovernmentPreview | undefined;
  let drafts: GovernmentDraft[] = [];
  let date = "";
  let reason = "";
  let source = "";
  let evidenceStatus: GovernmentChange["evidence"]["status"] = "verified";
  let procedure = "";
  let proposer = "";
  let caseId = "";
  let caseTitle = "";
  let caseJurisdiction = "";
  let caseStepMode: "vote" | "waive" = "vote";
  let votes: Record<string, GovernmentVote["choice"]> = {};
  const status = text("p", "", "government-status");
  status.setAttribute("role", "status");
  const body = document.createElement("div");
  root.replaceChildren(status, body);
  const isGM = () => audience === "host" && !historical;
  const procedureOnly = () => politicalView?.adjudication_enabled === true;
  const state = () => view?.government ?? null;
  const nodes = () => Object.values(state()?.nodes ?? {});
  const names = (id: string) => {
    const local = id.split("government:" + country + "/").at(-1)!;
    const recorded = state()?.nodes[local]?.name ?? state()?.people[id]?.name;
    const relevant = [...operations, ...(state()?.cases[caseId]?.effects ?? [])];
    const added = relevant.flatMap(item => item.kind === "put_person" ? [item.person] : item.kind === "put_node" ? [item.node] : []);
    return recorded ?? added.find(item => item.id === id)?.name ?? id;
  };
  const evidence = (): GovernmentChange["evidence"] => ({ source: source.trim() || "GM 工作台草稿", status: evidenceStatus });
  const nodeOptions = (filter = (_node: GovernmentNode) => true): OptionItem[] => nodes()
    .filter(item => !item.retired && filter(item)).map(item => [item.id, item.name]);
  const activeOffices = () => nodes().filter(item => {
    const appointment = appointmentAt(state(), item.id, date);
    return !item.retired && item.kind === "office" && appointment?.person;
  });

  function run(task: () => Promise<void>) {
    if (busy || closed) return;
    busy = true;
    body.inert = true;
    root.setAttribute("aria-busy", "true");
    status.textContent = "处理中…";
    void task().catch((error: unknown) => {
      if (!closed) status.textContent = error instanceof Error ? error.message : "操作失败";
    }).finally(() => {
      busy = false;
      body.inert = false;
      if (closed) return;
      root.removeAttribute("aria-busy");
      if (pendingPosition) {
        const position = pendingPosition;
        pendingPosition = undefined;
        open(...position);
      }
    });
  }

  const ref = (item: GovernmentDraft) => ({ draft_id: item.draft_id, version: item.version });
  async function load() {
    const request = ++revision;
    const args = { branch: client.branch, ...(country ? { country } : {}), ...(historical ? { node_hash: historical } : {}) };
    const [next, political, roster] = await Promise.all([
      client.call<View>("gm_query_government", args),
      audience !== "seat" ? client.call<PoliticalView>("query_politics", args) : undefined,
      isGM() ? client.call<SeatIdentities>("gm_query_seat_identities") : undefined,
    ]);
    if (closed || request !== revision) return;
    if (!country && audience !== "seat" && next.countries.length) {
      country = next.countries[0]!;
      await load();
      return;
    }
    view = next;
    politicalView = political;
    identities = roster?.node_hash === next.node_hash ? roster : undefined;
    country ||= next.countries[0] ?? "";
    if (!date) date = next.sim_date;
    if (isGM()) {
      const list = await client.call<GovernmentDraft[]>("gm_list_government_drafts");
      if (closed || request !== revision) return;
      drafts = list;
    }
    if (!state() && operations.length === 0) workflow = "initialize";
    if (procedureOnly() && state() && (workflow === "correction" || workflow === "initialize")) workflow = "proposal";
    status.textContent = "";
    render();
  }

  function queue(...items: GovernmentOperation[]) {
    operations.push(...items);
    preview = undefined;
    status.textContent = "已加入批次，请保存草稿。";
    render();
  }

  function invalidate() {
    if (!preview) return;
    preview = undefined;
    body.querySelector(".government-preview")?.remove();
  }

  function changed(update: () => void) {
    update();
    invalidate();
  }

  function tree(container: HTMLElement) {
    container.replaceChildren();
    const government = state();
    if (!government || !view) {
      container.append(text("p", "此节点尚未登记政府编制。", "government-chart-empty"));
      if (audience !== "seat") container.append(text("p", "可在时间线切换到已有编制记录的分支或时间点。", "government-chart-empty"));
      return;
    }
    const visible = nodes().filter(item => law ? item.lawful : item.operational && !item.retired);
    const asOf = view.as_of_date ?? view.sim_date;
    const holders = new Map(visible.filter(item => item.kind === "office")
      .map(item => [item.id, appointmentAt(government, item.id, asOf)]));
    const needle = search.trim().toLowerCase();
    const matches = new Set(visible.filter(item => {
      const holder = holders.get(item.id);
      return [item.id, item.name, holder?.person ?? "", holder?.person ? names(holder.person) : ""]
        .some(value => value.toLowerCase().includes(needle));
    }).map(item => item.id));
    const included = new Set(matches);
    for (const id of matches) {
      let parent = government.nodes[id]?.parent;
      while (parent && !included.has(parent)) {
        included.add(parent);
        parent = government.nodes[parent]?.parent;
      }
    }
    const displayed = visible.filter(item => included.has(item.id));
    if (!displayed.length) {
      container.append(text("p", needle ? "没有匹配的编制记录。" : "这个视图中没有编制节点。", "government-chart-empty"));
      return;
    }
    const available = new Set(displayed.map(item => item.id));
    const families = new Map<string | null, GovernmentNode[]>();
    for (const item of displayed) {
      let parent = item.parent;
      while (parent && !available.has(parent)) parent = government.nodes[parent]?.parent ?? null;
      const family = families.get(parent) ?? [];
      family.push(item);
      families.set(parent, family);
    }
    const list = (parent: string | null) => {
      const group = document.createElement("ul");
      group.className = parent === null ? "government-chart-roots" : "government-chart-children";
      group.setAttribute("role", "list");
      for (const item of families.get(parent) ?? []) {
        const row = document.createElement("li");
        row.className = "government-chart-branch";
        const holder = holders.get(item.id);
        const caption = item.retired ? "已撤销" : item.kind === "office" && !law
          ? (holder?.person ? names(holder.person) + (holder.kind === "acting" ? "（代理）" : "")
            : holder ? "空缺" : "任职资料未登记")
          : undefined;
        const control = button("", () => {
          selected = item.id;
          render();
          body.querySelector<HTMLElement>(`[data-government-node="${CSS.escape(item.id)}"]`)?.focus({ preventScroll: true });
        });
        control.className = "government-chart-card";
        control.dataset.governmentNode = item.id;
        control.dataset.kind = item.kind;
        control.toggleAttribute("data-search-match", Boolean(needle) && matches.has(item.id));
        control.setAttribute("aria-label", caption ? item.name + " · " + caption : item.name);
        control.setAttribute("aria-pressed", String(selected === item.id));
        const title = document.createElement("span");
        title.className = "government-chart-title";
        title.append(text("strong", item.name), text("span", kinds[item.kind], "government-chart-kind"));
        control.append(title);
        if (caption) control.append(text("span", caption, "government-chart-caption"));
        const card = document.createElement("div");
        card.className = "government-chart-card-wrap";
        card.append(control);
        row.append(card);
        if (families.has(item.id)) {
          const expanded = Boolean(needle) || !collapsed.has(item.id);
          const toggle = button(expanded ? "−" : "+", () => {
            if (collapsed.has(item.id)) collapsed.delete(item.id);
            else collapsed.add(item.id);
            tree(container);
            container.querySelector<HTMLElement>(`[data-government-toggle="${CSS.escape(item.id)}"]`)?.focus({ preventScroll: true });
          });
          toggle.className = "government-chart-toggle";
          toggle.dataset.governmentToggle = item.id;
          toggle.setAttribute("aria-label", (expanded ? "折叠 " : "展开 ") + item.name);
          toggle.setAttribute("aria-expanded", String(expanded));
          toggle.disabled = Boolean(needle);
          card.append(toggle);
          if (expanded) row.append(list(item.id));
        }
        group.append(row);
      }
      return group;
    };
    container.append(list(null));
  }

  function identityPanel(roster: SeatIdentities) {
    const panel = document.createElement("details");
    const here = roster.seats.filter(item => item.country === country);
    const strict = roster.policy === "person";
    panel.append(text("summary", "席位和代表 · " + (strict ? "仅限具名" : "兼容旧档") +
      " · 本国 " + here.length + " 席 · 全局待登记 " + roster.unrepresented.length + " 席"));
    if (roster.unrepresented.length) panel.append(text("p", (strict ? "当前停用" : "尚无具名代表") +
      " · " + roster.unrepresented.join("、")));
    for (const seat of here) {
      const role = seat.representation;
      const operator = seat.operator;
      panel.append(section(seat.name + " · " + seat.title, text("p", seat.seat_id + " · " + tenancy[seat.kind] +
        " · " + seat.appointment + " · " + seat.from + " 至 " + (seat.until ?? "持续")),
        text("p", role ? [representationKinds[role.kind], role.subject, role.from, role.until ?? "持续", role.source].join(" · ") : "依职务履职"),
        text("p", operator ? "当前操作者 · " + operatorNames[operator.type] + " · " + operator.id : "尚未换绑"),
        text("p", "查阅账户 · " + (seat.read_actor_ids.join("、") || "无")),
        text("p", "受托账户 · " + (seat.actor_ids.join("、") || "无")),
        text("p", "有效执行授权 · " + (seat.mandates.map(m => m.id + "（" + m.action + " → " + m.target_ref + "）").join("、") || "无")),
        text("p", "政治委托 · " + (seat.political_grant_ids.join("、") || "无")),
        button("查看" + seat.title, () => locateNode(seat.office))));
    }
    if (!strict && (workflow === "initialize" || workflow === "correction") &&
      !operations.some(item => item.kind === "require_person_seats")) {
      panel.append(text("p", "启用后，此分支各国仅限在任人物接单。未登记代表的旧席将停用，需重新换绑并审发。"),
        button("将具名规则加入草稿", () => queue({ kind: "require_person_seats" })));
    }
    return panel;
  }

  function details(item: GovernmentNode) {
    const government = state()!;
    const summary = section(item.name, text("p", [kinds[item.kind], item.lawful ? "有法定建制" : "无法定建制",
      item.operational ? "在运转" : "未运转", item.retired ? item.retired + " 撤销" : ""].filter(Boolean).join(" · ")),
    text("p", "辖区 " + (item.jurisdiction?.map(names).join("、") ?? "未登记")),
    text("p", "资料 " + item.evidence.source));
    summary.className = "government-node-details";
    summary.tabIndex = -1;
    const people = Object.values(government.appointments).filter(value => value.office === item.id);
    for (const value of people) {
      summary.append(text("p", [tenancy[value.kind], value.person ? names(value.person) : "空缺", value.from,
        value.until ?? "持续", value.hours && value.hours + " 小时/月",
        value.powers?.map(role => roles[role]).join("、"),value.evidence.source].filter(Boolean).join(" · ")));
    }
    for (const relation of Object.values(government.relations).filter(value => value.from === item.id || value.to === item.id)) {
      const labels = { member: "成员", appoints: "任命", oversees: "监督", co_approves: "共同批准", delegates: "委托" };
      summary.append(text("p", [names(relation.from), labels[relation.type], names(relation.to)].join(" · ")));
    }
    for (const power of Object.values(government.powers).filter(value => value.node === item.id)) {
      summary.append(text("p", [roles[power.role], power.subject, power.from, power.until].filter(Boolean).join(" · ")));
    }
    return summary;
  }

  function personnelPanel(gov: Government, asOf: string) {
    const report = staffingReport(gov,asOf);
    const panel = document.createElement("details");
    panel.className = "government-personnel";
    panel.open = showPersonnel;
    panel.addEventListener("toggle", () => { if (panel.isConnected) showPersonnel = panel.open; });
    panel.append(text("summary", "人员与岗位 · " + report.holders + " 人在任 · " + report.vacant + " 个空缺"));
    const coverage = report.coverage === null ? "无岗位" : (report.coverage * 100).toFixed(1) + "%";
    panel.append(text("p", "共 " + report.offices + " 岗 · 资料覆盖率 " + coverage + " · " + report.date));
    const counts = document.createElement("dl");
    for (const [label, count] of [["实任",report.incumbent],["代理",report.acting],
      ["空缺",report.vacant],["未核实",report.unknown]] as const) {
      const pair = document.createElement("div");
      pair.append(text("dt",label),text("dd",String(count)));
      counts.append(pair);
    }
    panel.append(counts);
    const gaps = report.seats.filter(s => s.kind === "vacant" || s.kind === "unknown");
    if (gaps.length) {
      const list = document.createElement("details");
      list.append(text("summary","查空缺及未核实岗位"));
      for (const gap of gaps) list.append(button(names(gap.office) + (gap.kind === "vacant" ? " · 空缺" : " · 未核实"),
        () => { selected = gap.office; render(); }));
      panel.append(list);
    }
    if (report.untracked_holders) panel.append(text("p", "另有 " + report.untracked_holders + " 名在任者尚未与干部组核对。"));
    const pools: OptionItem[] = report.pools.map(p => [p.id,names(p.department) + " · " + p.id]);
    if (pools.length) {
      panel.append(text("h4","在册可用 " + report.available + " 人 · 暂离 " + report.on_leave + " 人"));
      const selector = select([["","全部干部组"],...pools]);
      const rows = document.createElement("div");
      const inspect = () => {
        rows.replaceChildren();
        for (const p of report.pools.filter(p => !selector.value || p.id === selector.value)) {
          const details = document.createElement("details");
          details.open = !!selector.value;
          details.append(text("summary", names(p.department) + " · " + p.id + " · 可用 " + p.total_available + " 人"),
            text("p", [p.region,p.grade,p.training,"经验 " + p.experience_months + " 个月"].join(" · ")),
            text("p", "未具名 " + p.available + " 人 · 具名 " + p.named + " 人 · 暂离 " + p.total_on_leave + " 人"),
            text("p", "具名在任工时 " + (p.assigned_hours === null ? "未登记" : p.assigned_hours + " 小时/月")),
            text("p", "依据 " + p.evidence.source));
          const b = p.balance;
          details.append(text("p", "从登记至今 · 期初 " + b.opening + "，毕业 " + b.graduated + "，调入 " + b.incoming +
            "，调出 " + b.outgoing + "，暂离 " + b.leave + "，复职 " + b.reinstated +
            "，可用人员退出 " + (b.retired + b.deceased) + "，暂离期间退出 " + b.exited_on_leave + "。"));
          for (const entry of report.people.filter(person => person.pool === p.id)) {
            const item = document.createElement("details");
            item.append(text("summary", names(entry.person) + " · " + availability[entry.status] + " · " + entry.assignments + " 职"),
              text("p", [entry.training, "登记前经验 " + entry.prior_months + " 个月",
                "登记后任职 " + entry.service_days + " 天",entry.evidence.source].join(" · ")),
              text("p", "每月已分配 " + (entry.assigned_hours ?? "未知") + " / " + entry.monthly_hours + " 小时"));
            const terms = Object.values(gov.appointments).filter(t=>t.person === entry.person && t.from <= asOf)
              .sort((a,b)=>a.from.localeCompare(b.from));
            for (const t of terms) item.append(text("p", [names(t.office),tenancy[t.kind],t.from,t.until ?? "持续",
              t.hours && t.hours + " 小时/月",t.evidence.source].filter(Boolean).join(" · ")));
            for (const link of Object.values(gov.personnel?.links ?? {}).filter(l =>
              l.source_person === entry.person || (l.target_kind === "person" && l.target === entry.person))) {
              item.append(text("p", changeValue(link,names) + " · " + link.evidence.source));
            }
            details.append(item);
          }
          rows.append(details);
        }
        const history = document.createElement("details");
        history.append(text("summary","人员流动记录"));
        for (const event of [...gov.personnel!.events].reverse()) {
          if (selector.value && event.from_pool !== selector.value && event.to_pool !== selector.value) continue;
          const offices = [...event.ended ?? [], ...event.started ? [event.started] : []]
            .map(id => names(gov.appointments[id]!.office));
          history.append(text("p",[changeValue(event,names),offices.join(" → "),event.reason,event.case_id].filter(Boolean).join(" · ")));
        }
        rows.append(history);
      };
      selector.addEventListener("change",inspect);
      inspect();
      panel.append(field("筛选干部组",selector),rows);
    }
    if (isGM() && workflow === "proposal" && pools.length) {
      const available = report.people.filter(p=>p.status==="available" || p.status==="leave");
      const person = select(available.map(p=>[p.person,names(p.person) + " · " + availability[p.status]]));
      const action = select(["transfer","appoint","dismiss","leave","reinstate","retire","death"]
        .map(id=>[id,movement[id as PersonnelEvent["type"]]]));
      const from = select([]);
      const to = select(nodeOptions(n=>n.kind==="office" && !n.retired && n.operational && !appointmentAt(gov,n.id,date)?.person));
      const targetPool = select([["","保留原干部组"],...pools]);
      const hours = input("", "number");
      hours.min = "1";
      const sourceField = field("原任期",from), targetField = field("新任职位",to);
      const poolField = field("调入干部组",targetPool), hourField = field("新任每月工时",hours);
      const sync = () => {
        const current = Object.values(gov.appointments).filter(t => t.person === person.value &&
          t.from<=date && (!t.until || date<t.until));
        from.replaceChildren(...current.map(t=>new Option(names(t.office) + " · " + t.from,t.id)));
        sourceField.hidden = !["dismiss","transfer"].includes(action.value);
        targetField.hidden = hourField.hidden = !["appoint","transfer"].includes(action.value);
        poolField.hidden = action.value!=="transfer";
        hours.value = String(current[0]?.hours ?? gov.personnel?.profiles[person.value]?.monthly_hours ?? "");
      };
      person.addEventListener("change",sync);
      action.addEventListener("change",sync);
      sync();
      const stage = button("加入人事方案",()=>{
        if (!person.value || (!sourceField.hidden && !from.value) ||
          (!targetField.hidden && (!to.value || !Number.isInteger(hours.valueAsNumber) || hours.valueAsNumber < 1))) {
          status.textContent = "请核对人员、任期、目标岗位和工时。";
          return;
        }
        const key = {id:crypto.randomUUID(),person:person.value};
        const target = {id:crypto.randomUUID(),office:to.value,hours:hours.valueAsNumber};
        const type = action.value;
        if (type==="transfer") queue({kind:"move_person",move:{...key,type,from:from.value,to:target,
          ...(targetPool.value && {pool:targetPool.value})}});
        else if (type==="appoint") queue({kind:"move_person",move:{...key,type,to:target}});
        else if (type==="dismiss") queue({kind:"move_person",move:{...key,type,from:from.value}});
        else if (type==="leave" || type==="reinstate" || type==="retire" || type==="death") {
          queue({kind:"move_person",move:{...key,type}});
        }
      });
      if (available.length) panel.append(section("人员变动",field("干部",person),field("人事操作",action),
        sourceField,targetField,poolField,hourField,stage));
      const groupFrom = select(pools), groupTo = select(pools);
      const count = input("", "number");
      count.min = "1";
      panel.append(section("调动未具名人员",field("调出组",groupFrom),field("调入组",groupTo),field("调动人数",count),
        button("加入成组调动",()=>{
          if (groupFrom.value === groupTo.value || !Number.isInteger(count.valueAsNumber) || count.valueAsNumber<1) {
            status.textContent="请选择不同干部组并填写正整数人数。";
            return;
          }
          queue({kind:"move_group",move:{id:crypto.randomUUID(),type:"transfer",
            pool:groupFrom.value,to:groupTo.value,count:count.valueAsNumber}});
        })));
    }
    return panel;
  }

  function appointmentEditor(item: GovernmentNode) {
    const people: OptionItem[] = [...Object.values(state()?.people ?? {}).map(person => [person.id, person.name] as const),
      ...operations.flatMap(op => op.kind === "put_person" ? [[op.person.id, op.person.name] as const] : [])];
    const kind = select(Object.entries(tenancy));
    const person = select([["", "选择人物"], ...people, ["@new", "登记新人物"]]);
    const newName = input();
    const until = input("", "date");
    const permissions = Object.entries(roles).map(([id, label]) => [id as PoliticalRole, label, input("", "checkbox")] as const);
    const powers = document.createElement("fieldset");
    powers.append(text("legend", "代理职权"), ...permissions.map(([, label, box]) => field(label, box)));
    const personField = field("任职者", person);
    const nameField = field("新人物姓名", newName);
    const expires = field("任期结束日", until);
    const hours = input("", "number", "未登记");
    hours.min = "1";
    const hoursField = field("每月任职工时",hours);
    const sync = () => {
      hoursField.hidden = personField.hidden = kind.value === "vacant";
      nameField.hidden = kind.value === "vacant" || person.value !== "@new";
      powers.hidden = kind.value !== "acting";
    };
    kind.addEventListener("change", sync);
    person.addEventListener("change", sync);
    sync();
    return section("任免", field("任免方式", kind), personField, nameField, hoursField, expires, powers, button("加入任免批次", () => {
      const action = kind.value as GovernmentAppointment["kind"];
      if (action !== "vacant" && (!person.value || (person.value === "@new" && !newName.value.trim()))) {
        status.textContent = "请选择或登记任职者。";
        return;
      }
      const allowed = permissions.filter(([, , box]) => box.checked).map(([id]) => id);
      if (action === "acting" && (!until.value || !allowed.length)) {
        status.textContent = "代理需要结束日和明确的代理职权。";
        return;
      }
      const changes: GovernmentEffect[] = [];
      const added = person.value === "@new" && action !== "vacant";
      const personId = added ? "person-" + crypto.randomUUID() : person.value;
      const old = appointmentAt(state(), item.id, date);
      if (added) changes.push({ kind: "put_person", person: { id: personId, name: newName.value.trim(), evidence: evidence() } });
      if (old && !operations.some(op => op.kind === "end_appointment" && op.appointment === old.id)) {
        changes.push({ kind: "end_appointment", appointment: old.id });
      }
      if (operations.some(op => op.kind === "assign" && op.appointment.office === item.id)) {
        status.textContent = "批次已有这个职务的任职安排。请先删除原安排。";
        return;
      }
      changes.push({ kind: "assign", appointment: {
        id: item.id + "-" + crypto.randomUUID(), office: item.id, person: action === "vacant" ? null : personId,
        ...(action !== "vacant" && hours.value && { hours: hours.valueAsNumber }),
        from: date, kind: action, evidence: evidence(), ...(until.value ? { until: until.value } : {}),
        ...(action === "acting" ? { powers: allowed } : {}),
      } });
      queue(...changes);
    }));
  }

  function structureEditor(item: GovernmentNode) {
    const name = input(item.name);
    const parent = select([["", "顶级"], ...nodeOptions(node => node.id !== item.id && node.kind !== "office")], item.parent ?? "");
    const operational = input("", "checkbox");
    operational.checked = item.operational;
    const lawful = input("", "checkbox");
    lawful.checked = item.lawful;
    const jurisdiction = input(item.jurisdiction?.join(", ") ?? "");
    const seats = input(item.seats?.toString() ?? "", "number");
    const access = item.access;
    const actors = input(access?.actor_ids.join(", ") ?? "");
    const read = input((access?.read_actor_ids ?? access?.actor_ids ?? []).join(", "));
    const mandates = input(access?.mandate_ids.join(", ") ?? "");
    const visible = input(access?.visible_node_ids?.join(", ") ?? "");
    const combined = input(access?.combined_offices?.join(", ") ?? "");
    const operator = select([["human", "真人"], ["ai_agent", "模型"], ["caretaker", "代管"], ["rule", "规则托管"]], access?.mode ?? "human");
    const views = (["accounts", "forces", "logistics", "mandates", "intel", "sna", "map", "capacity"] as const)
      .map(id => [id, input("", "checkbox")] as const);
    const viewLabels = { accounts: "账户", forces: "军队", logistics: "物流", mandates: "执行授权", intel: "情报", sna: "国民账户", map: "地图", capacity: "产能" };
    views.forEach(([id, control]) => { control.checked = access?.query_views.includes(id) ?? false; });
    const nodeEdit = section("调整机构", field("编制名称", name), field("上级节点", parent), field("在运转", operational),
      field("法定建制", lawful), field("机构辖区", jurisdiction), ...(item.kind === "body" ? [field("集体机关席额", seats)] : []),
      button("加入结构调整", () => {
        if (!name.value.trim()) { status.textContent = "请输入编制名称。"; return; }
        queue({ kind: "edit_node", node: item.id, name: name.value.trim(), parent: parent.value || null,
          operational: operational.checked, lawful: lawful.checked, jurisdiction: chunks(jurisdiction.value),
          ...(item.kind === "body" ? { seats: seats.value ? Number(seats.value) : null } : {}) });
      }));
    if (item.kind !== "office") return nodeEdit;
    const audience = document.createElement("fieldset");
    audience.append(text("legend", "席位查阅范围"), ...views.map(([id, box]) => field(viewLabels[id], box)));
    const rep = access?.representation;
    const role = select([["", "仅用职务身份"], ...Object.entries(representationKinds)], rep?.kind ?? "");
    const alias = input(rep?.seat_id ?? "");
    const subject = input(rep?.subject ?? "");
    const term = input(rep?.appointment ?? appointmentAt(state(),item.id,date)?.id ?? "");
    const from = input(rep?.from ?? date,"date");
    const until = input(rep?.until ?? "","date");
    const proof = input(rep?.source ?? "");
    const grants = input(rep?.political_grant_ids?.join(", ") ?? "");
    const representative = document.createElement("fieldset");
    representative.append(text("legend","代表关系"), field("原席号",alias), field("代表主体标识",subject),
      field("代表任期标识",term), field("代表起日",from), field("代表止日（当日失效）",until),
      field("代表依据",proof), field("政治委托标识",grants));
    representative.hidden = !role.value;
    role.addEventListener("change", () => { representative.hidden = !role.value; });
    const accessBlock = section("席位配置", field("运行方式", operator), field("代表身份", role), representative,
      field("查阅账户标识", read), field("受托主体标识", actors),
      field("执行授权标识", mandates), field("可见编制标识", visible), field("兼办职务标识（限同人公务）", combined), audience,
      button("加入席位配置", () => {
        if (role.value && [alias,subject,term,from,proof].some(control => !control.value.trim())) {
          status.textContent = "请填写原席号、代表主体、任期、起日和代表依据。";
          return;
        }
        queue({ kind: "edit_node", node: item.id, access: {
          actor_ids: chunks(actors.value), read_actor_ids: chunks(read.value), mandate_ids: chunks(mandates.value),
          ...(combined.value.trim() && { combined_offices: chunks(combined.value) }),
          visible_node_ids: chunks(visible.value), query_views: views.filter(([, box]) => box.checked).map(([id]) => id),
          mode: operator.value as NonNullable<GovernmentNode["access"]>["mode"],
          ...(role.value ? { representation: {
            kind: role.value as keyof typeof representationKinds, seat_id: alias.value.trim(), subject: subject.value.trim(),
            appointment: term.value.trim(), from: from.value, ...(until.value ? { until: until.value } : {}), source: proof.value.trim(),
            ...(grants.value.trim() ? { political_grant_ids: chunks(grants.value) } : {}),
          } } : {}),
          ...(access?.visible_province_ids ? { visible_province_ids: access.visible_province_ids } : {}),
        } });
      }),
      button("移除席位配置", () => queue({ kind: "edit_node", node: item.id, access: null })));
    nodeEdit.append(accessBlock);
    return nodeEdit;
  }

  function retirementEditor(item: GovernmentNode) {
    const gov = state()!;
    const disposition: Array<readonly [string, string, boolean]> = [
      ...nodes().filter(node => !node.retired && node.parent === item.id).map(node => ["node/" + node.id, "直属节点 · " + node.name, true] as const),
      ...Object.values(gov.powers).filter(value => value.node === item.id).map(value => ["power/" + value.id, "职权 · " + roles[value.role] + " / " + value.subject, false] as const),
      ...Object.values(gov.relations).filter(value => value.from === item.id || value.to === item.id)
        .map(value => ["relation/" + value.id, "关系 · " + names(value.from) + " → " + names(value.to), false] as const),
      ...Object.values(gov.cases).filter(value => caseState(value, date) === states.pending && (value.proposal_office === item.id ||
        value.procedure.steps.some(step => step.body === item.id || step.waiver?.includes(item.id))))
        .map(value => ["case/" + value.id, "事项 · " + value.title, false] as const),
      ...Object.values(gov.procedures).filter(value => value.steps.some(step => step.body === item.id || step.waiver?.includes(item.id)))
        .map(value => ["procedure/" + value.id, "程序 · " + value.id, false] as const),
      ...nodes().filter(node => node.id !== item.id && node.access?.visible_node_ids?.includes(item.id))
        .map(node => ["access/" + node.id, "查阅范围 · " + node.name, false] as const),
      ...Object.values(gov.appointments).filter(value => value.office === item.id && (!value.until || value.until > date))
        .map(value => ["appointment/" + value.id, "任期 · " + names(value.person ?? "空缺"), false] as const),
    ];
    const choices: OptionItem[] = [...nodeOptions(node => node.id !== item.id),
      ...operations.flatMap(op => op.kind === "put_node" ? [[op.node.id, op.node.name] as const] : [])];
    const rows = disposition.map(([path, label, transfer]) => [path, label,
      select([["", "请选择"], ...(transfer ? [] : [["@end", "终止或待交接"] as const]), ...choices])] as const);
    const successors = select(choices);
    successors.multiple = true;
    successors.size = Math.min(4, Math.max(2, choices.length));
    const block = document.createElement("details");
    block.append(text("summary", "撤销、拆分或合并"), field("承继节点（可多选）", successors),
      ...rows.map(([, label, control]) => field(label, control)), button("加入撤销与承继", () => {
        if (rows.some(([, , control]) => !control.value)) { status.textContent = "请选择每个受影响记录的去向。"; return; }
        const replacements = new Set([...successors.selectedOptions].map(option => option.value));
        for (const [, , control] of rows) if (control.value !== "@end") replacements.add(control.value);
        queue({ kind: "retire_node", node: item.id, replacements: [...replacements],
          dispositions: Object.fromEntries(rows.map(([path, , control]) => [path, control.value === "@end" ? null : control.value])) });
      }));
    return block;
  }

  function newStructure() {
    const name = input();
    const kind = select(Object.entries(kinds));
    const parent = select([["", "顶级"], ...nodeOptions(item => item.kind !== "office"),
      ...operations.flatMap(item => item.kind === "put_node" && item.node.kind !== "office" ? [[item.node.id, item.node.name] as const] : [])], selected);
    const item = state()?.nodes[selected];
    if (item?.kind === "office" || !parent.value) parent.value = item?.parent ?? "";
    const add = document.createElement("details");
    add.append(text("summary", "增设机构或职务"), field("新增名称", name), field("类型", kind), field("隶属", parent),
      button("加入新增编制", () => {
        if (!name.value.trim()) { status.textContent = "请输入新增编制名称。"; return; }
        queue({ kind: "put_node", node: { id: "gov-" + crypto.randomUUID(), name: name.value.trim(), kind: kind.value as GovernmentNode["kind"],
          parent: parent.value || null, lawful: true, operational: true, evidence: evidence() } });
      }));
    return add;
  }

  function authorities(item: GovernmentNode) {
    const mandateId = input();
    const agent = input();
    const principal = input();
    const target = input();
    const action = input();
    const from = input(String((view?.world_tick ?? 0) + 1), "number");
    const until = input("", "number");
    const subject = input();
    const family = select(Object.entries(roles));
    const roleFrom = input("", "date");
    const roleUntil = input("", "date");
    const jurisdiction = input(item.jurisdiction?.join(", ") ?? "");
    const unit = input(), reserved = input(), independent = input("", "checkbox");
    const formation = section("实编指挥范围", text("p", "事项标识填本国单位编号。请先在军事台账核对实编节点。"),
      field("实编节点编号", unit), field("保留下属编号", reserved), field("独立建制", independent));
    const district = field("适用辖区", jurisdiction);
    function toggleScope() {
      formation.hidden = family.value !== "command";
      district.hidden = !formation.hidden;
    }
    family.addEventListener("change", toggleScope);
    toggleScope();
    const declared = Object.values(state()?.powers ?? {}).filter(power => power.node === item.id);
    const revise = select([["", "登记新职权"], ...declared.map(power => [power.id, roles[power.role] + " / " + power.subject] as const)]);
    revise.addEventListener("change", () => {
      const current = declared.find(power => power.id === revise.value);
      if (!current) return;
      subject.value = current.subject;
      family.value = current.role;
      unit.value = current.formation?.node_id ?? "";
      reserved.value = current.formation?.reserved_node_ids?.join(", ") ?? "";
      independent.checked = !!current.formation?.independent;
      toggleScope();
      roleFrom.value = current.from ?? "";
      roleUntil.value = current.until ?? "";
      jurisdiction.value = current.jurisdiction?.join(", ") ?? "";
    });
    const block = document.createElement("details");
    block.append(text("summary", "职权与执行授权"), section("职权声明",
      field("已有职权", revise), field("事项标识", subject), field("职权类型", family),
      district, formation, field("职权起始日", roleFrom), field("职权结束日", roleUntil),
      button("加入职权调整", () => {
        if (!subject.value.trim()) { status.textContent = "请输入事项标识。"; return; }
        if (family.value === "command" && !unit.value.trim()) { status.textContent = "请填写实编节点编号。"; return; }
        queue({ kind: "put_power", power: { id: revise.value || "power-" + crypto.randomUUID(), node: item.id,
          role: family.value as PoliticalRole, subject: subject.value.trim(),
          ...(family.value === "command" ? { formation: { node_id: unit.value.trim(), independent: independent.checked,
            reserved_node_ids: chunks(reserved.value) } } : { jurisdiction: chunks(jurisdiction.value) }),
          evidence: evidence(), ...(roleFrom.value ? { from: roleFrom.value } : {}), ...(roleUntil.value ? { until: roleUntil.value } : {}) } });
      }),
      button("加入撤销职权", () => {
        if (revise.value) queue({ kind: "remove_power", power: revise.value });
        else status.textContent = "请选择要撤销的职权。";
      })));
    if (workflow === "proposal" && item.kind === "office" && item.access) {
      agent.value = item.access.actor_ids[0] ?? "";
      block.append(section("拟议执行授权", field("授权标识", mandateId), field("受托主体", agent), field("授权主体", principal),
        field("执行对象标识", target), field("执行代码", action), field("首个有效经济期", from), field("失效经济期", until),
        button("加入签发执行授权", () => {
          if (![mandateId, agent, principal, target, action, from].every(control => control.value.trim())) {
            status.textContent = "请填写执行授权对象、动作、主体和起始经济期。"; return;
          }
          queue({ kind: "issue_mandate", office: item.id, mandate: {
            id: mandateId.value.trim(), agent_id: agent.value.trim(), principal_id: principal.value.trim(),
            target_ref: target.value.trim(), action: action.value.trim(), active: true, starts_at_tick: Number(from.value),
            ends_before_tick: until.value ? Number(until.value) : null, fee_rate: 0, priority: 1, params: {},
          } });
        }),
        button("加入撤回执行授权", () => {
          if (mandateId.value.trim()) queue({ kind: "revoke_mandate", mandate: mandateId.value.trim() });
          else status.textContent = "请输入要撤回的授权标识。";
        })));
    }
    return block;
  }

  function linksFor(item: GovernmentNode) {
    const gov = state()!;
    const types = { member: "成员", appoints: "任命", oversees: "监督", co_approves: "共同批准", delegates: "委托" };
    const from = select(nodeOptions(), item.id);
    const to = select([["", "选择关联机构或职位"], ...nodeOptions(candidate => candidate.id !== item.id)]);
    const family = select(Object.entries(types));
    const weight = input("1", "number");
    const entries = Object.values(gov.relations).filter(link => link.from === item.id || link.to === item.id);
    const existing = select([["", "登记新关系"], ...entries.map(link => [link.id,
      names(link.from) + " · " + types[link.type] + " · " + names(link.to)] as const)]);
    const box = document.createElement("details");
    const chooser = field("关系现行记录", existing);
    existing.addEventListener("change", () => {
      const link = existing.value ? gov.relations[existing.value] : undefined;
      if (!link) return;
      from.value = link.from;
      to.replaceChildren(...nodeOptions().map(([id, name]) => new Option(name, id)));
      to.value = link.to;
      family.value = link.type;
      weight.value = String(link.weight ?? 1);
    });
    box.append(text("summary", "机构关系"), chooser, field("关系起点", from), field("关系终点", to),
      field("关系类型", family), field("表决权重", weight), button("加入关系调整", () => {
        if (!from.value || !to.value || from.value === to.value) { status.textContent = "请选择两个不同的编制节点。"; return; }
        const type = family.value as keyof typeof types;
        queue({ kind: "put_relation", relation: { id: existing.value || "relation-" + crypto.randomUUID(),
          type, from: from.value, to: to.value, ...(type === "member" ? { weight: Number(weight.value) } : {}), evidence: evidence() } });
      }), button("加入撤销关系", () => {
        if (existing.value) queue({ kind: "remove_relation", relation: existing.value });
        else status.textContent = "请选择现有关系。";
      }));
    return box;
  }

  function templateEditor() {
    const templates = view?.templates ?? [];
    const choice = select(templates.map((template, index) => [String(index), template.label + " · v" + template.version]));
    const summary = text("p", "");
    const update = () => {
      const template = templates[Number(choice.value)];
      if (!template) return;
      const reuse = template.nodes.filter(item => state()?.nodes[item.id]);
      const added = template.nodes.filter(item => !state()?.nodes[item.id]);
      summary.textContent = "沿用 " + reuse.map(item => item.name).join("、") + " · 新增 " + added.map(item => item.name).join("、");
    };
    choice.addEventListener("change", update);
    update();
    const block = document.createElement("details");
    block.append(text("summary", "套用编制模板"), field("模板版本", choice), summary, button("加入模板批次", () => {
      const template = templates[Number(choice.value)];
      if (template) queue({ kind: "use_template", template: template.id, version: template.version });
    }));
    return block;
  }

  function pendingStep(record: GovernmentCase) {
    const stage = record.procedure.steps[record.records.length];
    if (!stage) return document.createDocumentFragment();
    const mode = select([["vote", "表决或签署"], ...(stage.waiver?.length ? [["waive", "申请共同免除等待"] as const] : [])], caseStepMode);
    if (!mode.value) mode.value = "vote";
    mode.addEventListener("change", () => { caseStepMode = mode.value as typeof caseStepMode; votes = {}; invalidate(); render(); });
    const bodies = mode.value === "waive" ? stage.waiver ?? [] : [stage.body];
    const gov = state()!;
    const offices = activeOffices().filter(item => bodies.includes(item.id) ||
      Object.values(gov.relations).some(link => link.type === "member" && link.from === item.id && bodies.includes(link.to)));
    return section("当前程序 " + stage.id, text("p", [
      bodies.map(names).join("、"), "法定人数 " + stage.quorum, "通过门槛 " + stage.threshold,
      stage.wait_days ? "等候 " + stage.wait_days + " 日" : undefined,
      stage.wait_months ? "等候 " + stage.wait_months + " 月" : undefined,
    ].filter(Boolean).join(" · ")), field("办理方式", mode), ...offices.map(item => {
      const holder = appointmentAt(gov, item.id, date)!;
      const vote = select([["", "未登记"], ["yes", "同意"], ["no", "反对"], ["abstain", "弃权"]], votes[item.id] ?? "");
      vote.addEventListener("change", () => changed(() => {
        if (vote.value) votes[item.id] = vote.value as GovernmentVote["choice"];
        else delete votes[item.id];
      }));
      return field(item.name + " · " + names(holder.person!), vote);
    }));
  }

  function proposedChange(): GovernmentChange | undefined {
    const common = { country, date, reason: reason.trim(), evidence: evidence() };
    if (!date || !reason.trim() || !source.trim()) { status.textContent = "请填写生效日期、变更说明和依据。"; return; }
    if (workflow === "proposal") {
      const holder = appointmentAt(state(), proposer, date);
      if (!procedure || !holder?.person || !caseTitle.trim() || !operations.length) {
        status.textContent = "请填写事项、程序、有效提案职位及拟议操作。"; return;
      }
      return { ...common, mode: "procedure", operations: [{ kind: "open_case",
        id: caseId || (caseId = "case-" + crypto.randomUUID()), title: caseTitle.trim(), procedure, office: proposer,
        person: holder.person, ...(caseJurisdiction.trim() ? { jurisdiction: chunks(caseJurisdiction) } : {}),
        effects: operations as GovernmentEffect[],
      }] };
    }
    const record = state()?.cases[caseId];
    if (workflow === "enact" || workflow === "step") {
      if (!record) { status.textContent = "请选择政治事项。"; return; }
      if (workflow === "enact") return { ...common, mode: "enact", case_id: record.id, operations: record.effects };
      const step = record.procedure.steps[record.records.length];
      if (!step) { status.textContent = "该事项没有待登记步骤。"; return; }
      const ballots = Object.entries(votes).flatMap(([office, choice]) => {
        const holder = appointmentAt(state(), office, date);
        return holder?.person ? [{ office, choice, person: holder.person }] : [];
      });
      if (!ballots.length) { status.textContent = "请登记表决或签署。"; return; }
      return { ...common, mode: "procedure", operations: [{ kind: "record_step", case_id: record.id, step: step.id, mode: caseStepMode, votes: ballots }] };
    }
    if (!operations.length) { status.textContent = "请先加入至少一项变更。"; return; }
    return { ...common, mode: workflow, operations };
  }

  function restore(draft: GovernmentDraft) {
    reference = draft;
    const change = draft.change;
    operations = [...change.operations];
    date = change.date;
    source = change.evidence.source;
    evidenceStatus = change.evidence.status;
    reason = change.reason;
    caseId = change.case_id ?? "";
    workflow = change.mode === "procedure" ? "step" : change.mode;
    const first = operations[0];
    if (first?.kind === "open_case") {
      workflow = "proposal"; caseId = first.id; procedure = first.procedure; proposer = first.office; caseTitle = first.title;
      caseJurisdiction = first.jurisdiction?.join(", ") ?? "";
      operations = [...first.effects];
    } else if (first?.kind === "record_step") {
      workflow = "step"; caseId = first.case_id; caseStepMode = first.mode;
      votes = Object.fromEntries(first.votes.map(vote => [vote.office, vote.choice]));
      operations = [];
    }
    preview = undefined;
  }

  function locateNode(id: string) {
    selected = id;
    render();
    const target = body.querySelector<HTMLElement>(".government-node-details");
    target?.focus();
    target?.scrollIntoView({ block: "nearest" });
  }

  function previewPanel(result: GovernmentPreview) {
    const panel = section("审签预览", text("p", "基点 " + result.node_hash.slice(0, 12)));
    panel.className = "government-preview";
    for (const blocker of result.blockers) {
      const parts = blocker.path.split("/");
      const row = text("p", (categories[parts[0]!] ?? parts[0]) + (parts[1] ? " · " + names(parts[1]) : "") + " · " + blocker.message);
      row.className = "government-blocker";
      panel.append(row);
      if (parts[1] && state()?.nodes[parts[1]!]) panel.append(button("定位编制", () => locateNode(parts[1]!)));
      const linked = state()?.appointments[parts[1]!]?.office ?? state()?.powers[parts[1]!]?.node ?? state()?.relations[parts[1]!]?.from;
      if (linked) panel.append(button("定位关联编制", () => locateNode(linked)));
      if (blocker.path === "base") panel.append(button("载入当前基点", () => run(async () => {
        preview = undefined;
        await load();
        if (!closed) status.textContent = "已载入新基点。请复核操作和日期，再保存新版草稿。";
      })));
    }
    if (result.will_reopen_intake) panel.append(text("p", "发布后旧收单计划、试算和审签失效。已收 " +
      result.retained_submissions + " 份原单留档。请核对有效委托，换绑并审发交接，再重新整备和收单。", "result-error"));
    panel.append(text("p", "本经济期结算边界 " + result.next_economic_date));
    if (result.recipients.length) panel.append(text("p", "待核对的通知席位 " + result.recipients.map(names).join("、")));
    for (const delta of result.delta) {
      const [category, ...parts] = delta.path.split("/");
      panel.append(section((categories[category!] ?? category) + " · " + names(parts.join("/")),
        text("p", "原有 · " + changeValue(delta.before, names)),
        text("p", "拟变更 · " + changeValue(delta.after, names))));
    }
    if (result.digest) {
      panel.append(button("确认发布政府节点", () => run(async () => {
        const digest = result.digest!;
        if (preview !== result) return;
        await client.call("gm_commit_government_change", { ...ref(result.draft), digest });
        if (closed) return;
        reference = undefined; preview = undefined; operations = []; date = ""; reason = ""; caseId = ""; workflow = "correction";
        await load();
        if (!closed) {
          status.textContent = "政府节点已发布，相关通知等候 GM 审阅。";
          status.append(button("查看待审通知", showOutbox));
        }
      })));
    }
    return panel;
  }

  function editor() {
    if (procedureOnly() && !state()) return [text("p", "本分支已启用政治审签，开局缺少该国政府编制。")];
    const localDrafts = drafts.filter(item => item.change.country === country && !item.change.political?.length &&
      (!procedureOnly() || item.change.mode === "procedure" || item.change.mode === "enact"));
    const draftList = select([["", "新建政府草稿"], ...localDrafts.map(draft => [draft.draft_id,
      "v" + draft.version + " · " + draft.change.date + " · " + draft.change.reason] as const)], reference?.draft_id ?? "");
    const draftActions = section("政府草稿", field("已保存草稿", draftList));
    draftList.addEventListener("change", () => {
      if (!draftList.value) {
        reference = undefined; operations = []; preview = undefined; reason = ""; source = ""; caseId = "";
        workflow = state() ? (procedureOnly() ? "proposal" : "correction") : "initialize"; render(); return;
      }
      run(async () => {
        const draft = await client.call<GovernmentDraft>("gm_get_government_draft", { draft_id: draftList.value });
        if (!closed) { restore(draft); status.textContent = "已载入 v" + draft.version; render(); }
      });
    });
    if (reference && reference.version > 1) draftActions.append(button("打开上一版本", () => run(async () => {
      const item = await client.call<GovernmentDraft>("gm_get_government_draft", { draft_id: reference!.draft_id, version: reference!.version - 1 });
      if (!closed) { restore(item); status.textContent = "草稿 v" + item.version + "，可另存；原版本已保留。"; render(); }
    })));
    if (reference) draftActions.append(button("复制为新草稿", () => {
      reference = undefined; invalidate(); render(); status.textContent = "已复制操作，请保存为新草稿。";
    }));
    const workflowChoices: OptionItem[] = state() ?
      [["proposal", "提出政治方案"], ["step", "登记政治程序"], ["enact", "发布已批准方案"]] :
      [["initialize", "初始化编制"]];
    if (state() && !procedureOnly()) workflowChoices.unshift(["correction", "资料修正"]);
    const mode = select(workflowChoices, workflow);
    const effective = input(date, "date");
    const support = input(source);
    const note = input(reason);
    const confidence = select([["verified", "已核实"], ["estimated", "估算"], ["unknown", "待核实"]], evidenceStatus);
    mode.addEventListener("change", () => {
      workflow = mode.value as Workflow; caseId = ""; votes = {}; caseStepMode = "vote"; invalidate(); render();
    });
    effective.addEventListener("change", () => { date = effective.value; invalidate(); render(); });
    support.addEventListener("input", () => changed(() => { source = support.value; }));
    note.addEventListener("input", () => changed(() => { reason = note.value; }));
    confidence.addEventListener("change", () => changed(() => { evidenceStatus = confidence.value as typeof evidenceStatus; }));
    const controls = section("发布依据", field("工作方式", mode), field("生效日期", effective), field("变更说明", note),
      field("资料依据", support), field("资料状态", confidence));
    const gov = state();
    if (workflow === "proposal" && gov) {
      const title = input(caseTitle);
      const jurisdiction = input(caseJurisdiction);
      const chooseProcedure = select([["", "选择适用程序"], ...Object.values(gov.procedures).map(item => [item.id, item.id] as const)], procedure);
      const initiator = select([["", "选择提案职务"], ...activeOffices().map(item => [item.id, item.name] as const)], proposer);
      title.addEventListener("input", () => changed(() => { caseTitle = title.value; }));
      jurisdiction.addEventListener("input", () => changed(() => { caseJurisdiction = jurisdiction.value; }));
      chooseProcedure.addEventListener("change", () => changed(() => { procedure = chooseProcedure.value; }));
      initiator.addEventListener("change", () => changed(() => { proposer = initiator.value; }));
      controls.append(field("政治事项名称", title), field("适用程序", chooseProcedure), field("提案职务", initiator),
        field("事项适用辖区", jurisdiction));
    }
    if ((workflow === "step" || workflow === "enact") && gov) {
      const options = Object.values(gov.cases).filter(item => caseState(item, date) === (workflow === "enact" ? states.passed : states.pending));
      const chooser = select([["", "选择政治事项"], ...options.map(item => [item.id, item.title] as const)], caseId);
      chooser.addEventListener("change", () => { caseId = chooser.value; votes = {}; caseStepMode = "vote"; invalidate(); render(); });
      controls.append(field("政治事项", chooser));
      const current = gov.cases[caseId];
      if (current) {
        if (workflow === "step") controls.append(pendingStep(current));
        else controls.append(...current.effects.map(item => text("p", operationLabel(item, names))));
      }
    }
    const queuePanel = section("批次操作");
    if (!operations.length) queuePanel.append(text("p", "可从编制节点加入结构调整与任免。"));
    operations.forEach((operation, index) => {
      const row = text("p", operationLabel(operation, names));
      row.append(button("移除", () => {
        operations.splice(index, 1); invalidate(); render();
      }));
      if (index > 0) row.append(button("上移", () => {
        operations.splice(index - 1, 0, operations.splice(index, 1)[0]!); invalidate(); render();
      }));
      queuePanel.append(row);
    });
    const actions = document.createElement("div");
    const save = () => run(async () => {
      const change = proposedChange();
      if (!change) return;
      const draft = await client.call<GovernmentDraft>("gm_save_government_draft", {
        branch: client.branch, ...(view?.node_hash ? { node_hash: view.node_hash } : {}), change,
        ...(reference?.state === "draft" ? { previous: ref(reference) } : {}),
      });
      if (closed) return;
      reference = draft;
      drafts = [...drafts.filter(item => item.draft_id !== draft.draft_id), draft];
      preview = undefined;
      status.textContent = "草稿已保存 · v" + draft.version;
      render();
    });
    actions.append(button(reference ? "保存新版草稿" : "保存草稿", save));
    if (reference?.state === "draft") {
      actions.append(button("预览已保存草稿", () => run(async () => {
        const checked = await client.call<GovernmentPreview>("gm_preview_government_change", ref(reference!));
        if (!closed) { preview = checked; status.textContent = checked.blockers.length ? "预览发现阻断项。" : "请核对差异后确认。"; render(); }
      })), button("撤销此草稿", () => run(async () => {
        const cancelled = await client.call<GovernmentDraft>("gm_cancel_government_draft", ref(reference!));
        if (!closed) {
          drafts = drafts.map(item => item.draft_id === cancelled.draft_id ? cancelled : item);
          reference = cancelled; preview = undefined; status.textContent = "草稿已撤销，版本仍可查看。"; render();
        }
      })));
    }
    const output = [draftActions, controls];
    if (workflow !== "step" && workflow !== "enact") output.push(queuePanel);
    output.push(actions);
    if (preview) output.push(previewPanel(preview));
    return output;
  }

  function render() {
    if (!view) return;
    const previousChart = body.querySelector<HTMLElement>(".government-tree");
    const scrollX = previousChart?.scrollLeft ?? 0;
    const scrollY = previousChart?.scrollTop ?? 0;
    const display = select([["actual", "实际编制"], ["legal", "法定编制"]], law ? "legal" : "actual");
    const find = input(search, "search", "机构、职务或任职者");
    const listings = document.createElement("div");
    const header = document.createElement("div");
    header.className = "government-filters";
    display.addEventListener("change", () => { law = display.value === "legal"; tree(listings); listings.scrollTo(0, 0); });
    find.addEventListener("input", () => { search = find.value; tree(listings); listings.scrollTo(0, 0); });
    header.append(field("编制视图", display), field("搜索政府编制", find));
    if (politicalView?.politics?.jurisdictions[country] && openLegislature) {
      header.append(button("本国议会与决策委托", () => openLegislature(country)));
    }
    const columns = document.createElement("div");
    columns.className = "government-columns";
    listings.className = "government-tree";
    listings.setAttribute("role", "region");
    listings.setAttribute("aria-label", "政府编制树状图");
    listings.tabIndex = 0;
    tree(listings);
    const chart = document.createElement("div");
    chart.className = "government-chart";
    chart.append(text("h3", "行政隶属"), listings);
    const selectedItem = state()?.nodes[selected];
    const content = document.createElement("div");
    content.className = "government-inspector";
    if (isGM() && identities) content.append(identityPanel(identities));
    if (view.government && audience !== "seat") content.append(personnelPanel(view.government,view.as_of_date ?? view.sim_date));
    if (selectedItem) {
      content.append(details(selectedItem));
      if (selectedItem.kind === "office" && politicalView?.politics) {
        const register = politicalView.politics;
        const delegates = Object.values(register.grants).filter(grant => grant.target.kind === "office" &&
          grant.target.id === selectedItem.id && register.jurisdictions[grant.jurisdiction]?.country === country);
        const politicalOwners = section("政治委托");
        for (const grant of delegates) {
          if (grant.target.kind !== "office") continue;
          const appointment = state()?.appointments[grant.target.appointment];
          const effective = appointment?.person && appointment.from <= view.sim_date && (!appointment.until || view.sim_date < appointment.until) &&
            grant.from <= view.sim_date && (!grant.until || view.sim_date < grant.until) && grant.required?.some(owner => !grant.consents?.includes(owner)) !== true;
          const subject = register.actors[grant.actor]?.name ?? grant.actor;
          politicalOwners.append(text("p", subject + " · " + (effective ? "有效" : "当时无效") + " · " + grant.permissions.join("、")),
            text("p", "起自 " + grant.from + " · " + grant.source));
        }
        if (delegates.length) content.append(politicalOwners);
      }
      if (isGM() && !selectedItem.retired && workflow !== "step" && workflow !== "enact") {
        if (selectedItem.kind === "office") content.append(appointmentEditor(selectedItem));
        content.append(structureEditor(selectedItem), linksFor(selectedItem), authorities(selectedItem), retirementEditor(selectedItem));
      }
    }
    if (isGM()) {
      if (workflow !== "step" && workflow !== "enact") content.append(newStructure());
      if (view.templates?.length && (workflow === "initialize" || workflow === "correction")) content.append(templateEditor());
      content.append(...editor());
    }
    const cases = Object.values(state()?.cases ?? {});
    if (cases.length) {
      const register = section("政治事项");
      for (const record of cases) {
        const item = document.createElement("details");
        item.append(text("summary", record.title + " · " + caseState(record, view.as_of_date ?? view.sim_date)),
          text("p", "程序案号 " + record.id),
          text("p", "提案 " + names(record.proposal_office) + " · " + names(record.proposal_person) + " · " + record.opened),
          text("p", "依据 " + record.evidence.source));
        for (const step of record.records) item.append(text("p", step.date + " · " + step.step + " · " + results[step.outcome]));
        register.append(item);
      }
      content.append(register);
    }
    if (content.childElementCount) columns.append(chart, content);
    else columns.append(chart);
    body.replaceChildren(header, columns);
    listings.scrollTo(scrollX, scrollY);
  }

  function open(id?: string, node?: string) {
    if (closed) return;
    if (busy) {
      pendingPosition = [id, node];
      return;
    }
    if ((id !== undefined && id !== country) || node !== historical) {
      country = id ?? country; historical = node; selected = ""; operations = []; reference = undefined;
      preview = undefined; date = ""; reason = ""; source = ""; workflow = "correction"; caseId = "";
      view = undefined; body.replaceChildren();
    }
    run(load);
  }
  return { open, close: () => { closed = true; root.replaceChildren(); } };
}
