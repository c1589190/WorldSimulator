import type { FreightMap, FreightRecord, TransportPage, TransportQuery, TransportRow } from "@worldsim/runtime";
import type { RuntimeClient } from "./runtime-client.js";

const categories: Record<NonNullable<TransportQuery["section"]>, string> = {
  corridors: "通道", markets: "市场区", facilities: "港站与设施", cargo: "货批", legs: "运输分段",
  services: "班期", voyages: "航次", vessels: "船舶", intel: "情报", forces: "部队", supply: "部队补给", capacity: "运力对账",
};
const modes: Record<NonNullable<TransportQuery["mode"]>, string> = {
  land: "陆路", rail: "铁路", river: "内河", coastal: "沿海", ocean: "远洋", mixed: "混合", unknown: "方式未登记",
};
const purposes: Record<NonNullable<TransportQuery["purpose"]>, string> = {
  civilian: "民用", military: "军用", unknown: "用途未登记",
};
const scopes: Record<NonNullable<TransportQuery["range"]>, string> = {
  local: "同市场区", domestic: "国内跨区", international: "跨境", off_map: "地图外", unknown: "范围未登记",
};
const status: Record<string, string> = {
  candidate: "候选", committed: "已确认", sailing: "航行中", arrived: "已到达", cancelled: "已取消",
  reserved: "待发", in_transit: "在途", stranded: "滞留",
  location_only: "仅定位", estimated: "估计", confirmed: "已确认",
};
const waters = { river: "内河", coastal: "沿海", ocean: "远洋" };
const activities: Record<string, string> = {
  departed: "发船", arrived: "靠泊", cancelled: "取消班次", reservation: "预订",
  departure: "发运", handoff: "交接", waiting: "等待", stranded: "滞留", reservation_cancelled: "取消预约", redirected: "已改址",
};
const chargeLabels: Record<string, string> = {
  freight: "运输及港口费", tariff: "关税", market_trade: "货款", procurement: "采购", wage: "船员工资",
  freight_reserve: "托管", transfer: "划转或退款", fx: "换汇",
};
const n = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 3 });
const num = (value: number | undefined) => value === undefined ? "—" : n.format(value);

function element<K extends keyof HTMLElementTagNameMap>(tag: K, value?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (value !== undefined) node.textContent = value;
  return node;
}

function action(label: string, run: () => void): HTMLButtonElement {
  const button = element("button", label);
  button.type = "button";
  button.addEventListener("click", run);
  return button;
}

function fields(rows: readonly (readonly [string, string])[]) {
  const list = element("dl");
  for (const [label, value] of rows) list.append(element("dt", label), element("dd", value));
  return list;
}

function lines(container: HTMLElement, title: string, rows: readonly string[]) {
  if (!rows.length) return;
  const list = element("ul");
  for (const value of rows) list.append(element("li", value));
  container.append(element("h4", title), list);
}

function paymentLines(entries: readonly { category: string; amount: number; currency: string | null; payer?: string; payee?: string }[]) {
  return entries.map(row => [chargeLabels[row.category] ?? row.category, [num(row.amount), row.currency].filter(Boolean).join(" "),
    [row.payer, row.payee].filter(Boolean).join(" → ")].filter(Boolean).join(" · "));
}

function displayDate(day: number) {
  return new Date(day * 86_400_000).toISOString().slice(0, 10);
}

function detail(container: HTMLElement, row: FreightRecord, frame: (ids: number[]) => void, map?: FreightMap) {
  const output = element("article");
  output.className = "freight-detail";
  output.append(element("h3", row.name), element("p", row.id));
  const ports = row.port_ids.flatMap(id => map?.ports.find(port => port.id === id)?.province_ids ?? []);
  function locate(ids: number[]) {
    const provinces = [...new Set(ids)];
    if (provinces.length) output.append(action("在地图定位", () => frame(provinces)));
  }
  switch (row.kind) {
    case "service":
      output.append(fields([["水域", waters[row.waters]], ["航线编号", row.link_id], ["离港", row.departure],
        ["预计靠泊", row.arrival], ["单位负载运价", [num(row.quote), row.currency].filter(Boolean).join(" ")], ["来源", row.source]]));
      locate(ports);
      break;
    case "route":
      output.append(fields([["水域", waters[row.waters]], ["起讫", row.from.node_id + " → " + row.to.node_id],
        ["班期", row.available ? "有登记班期" : "当前无登记班期"],
        ...(row.sailing_days === undefined ? [] : [["航行天数", String(row.sailing_days)] as const]), ["来源", row.source]]));
      locate([...row.province_chain]);
      break;
    case "port":
      output.append(fields([["证据", status[row.evidence]!], ["来源", row.source], ["生效经济月", String(row.effective_from_month)],
        ...(row.capacity === undefined ? [] : [["当月装卸上限", row.capacity === null ? "暂无确认额度" : num(row.capacity)] as const]),
        ...(row.berths === undefined ? [] : [["泊位", num(row.berths)] as const]),
        ...(row.storage_limit === undefined ? [] : [["堆存上限", num(row.storage_limit)] as const]),
        ...(row.handled_load === undefined ? [] : [["实际装卸负载", num(row.handled_load)] as const])]));
      locate([...row.province_ids]);
      break;
    case "vessel":
      output.append(fields([["实际船位", row.position ?? "航行中"], ["可用日期", row.available],
        ["载重", num(row.capacity)], ["工况", row.out_of_service ? "停运" : "在役"],
        ["资产", row.asset_id], ["运营账户", row.operator]]));
      locate(ports);
      break;
    case "voyage":
      output.append(fields([["状态", status[row.status]!], ["船舶", row.vessel_id],
        ["计划离港", row.departure], ["计划到港", row.arrival],
        ["实际离港", row.actual_departure ?? "—"], ["实际到港", row.actual_arrival ?? "—"]]));
      if (row.operating) {
        const report = row.operating;
        output.append(fields([["燃料", report.fuel_good], ["原仓可用", num(report.fuel_stock)], ["锁定", num(report.fuel_locked)],
          ["实耗", num(report.fuel_consumed)], ["实际载重", num(report.load)], ["剩余载重", num(report.remaining)]]));
        lines(output, "预计启航费用", paymentLines(report.expenses));
        lines(output, "托管", paymentLines(report.holds));
        lines(output, "已结算", paymentLines(report.payments));
      }
      locate(ports);
      break;
    case "batch":
      output.append(fields([["状态", status[row.status]!], ["商品与数量", row.good_id + " · " + num(row.quantity)],
        ["货权账户", row.owner_id], ["实际持有点", row.position.id], ["收货节点", row.destination_id],
        ["预计交割", row.arrival ?? "经济月 " + row.delivery_month]]));
      lines(output, "分段", (row.legs ?? []).map(leg => [leg.voyage_id ?? leg.link_id,
        leg.from_node_id + " → " + leg.to_node_id, (leg.departure ?? "月 " + leg.departure_month) + " → " +
          (leg.arrival ?? "月 " + leg.arrival_month)].join(" · ")));
      lines(output, "装卸", (row.handling ?? []).map(item => item.facility_id + " · " + num(item.load)));
      lines(output, "托管", paymentLines(row.holds ?? []));
      lines(output, "资金流水", paymentLines(row.payments ?? []));
      locate(ports);
      break;
    case "intel": {
      const report = row.report;
      const value = report.value;
      const observation = typeof value === "object" ? num(value.lower) + " 至 " + num(value.upper) :
        typeof value === "boolean" ? value ? "可通行" : "不通行" : value === "present" ? "有记录" : value === "none" ? "无记录" : String(value);
      output.append(fields([["来源", report.source], ["观测轮", String(report.as_of_turn)],
        ["观测值", observation], ["置信度", num(report.confidence * 100) + "%"],
        ["粒度", report.is_delayed_or_noisy ? "延迟或有噪声" : "精确"]]));
      break;
    }
  }
  if ("events" in row) lines(output, "履约事件", (row.events ?? []).map(event =>
    [event.day === undefined ? "经济月 " + ("month" in event ? event.month : "—") : displayDate(event.day),
      activities[event.kind] ?? event.kind].join(" · ")));
  container.replaceChildren(output);
}

interface Target { client: RuntimeClient; hash: string; access?: string | undefined; map?: FreightMap | undefined }
type TargetRef = Pick<TransportQuery, "section" | "id" | "market_id" | "facility_id">;

const labels: Record<string, string> = {
  named: "具名线路", zone: "市场区口径", market_pool: "区内市场池",
  from_node_id: "起点", to_node_id: "终点", origin_node_id: "发货仓位", destination_node_id: "收货仓位",
  position: "实际持有点", eta_tick: "预计经济月", link_id: "通道", batch_id: "货批", leg_ids: "运输分段",
  departure_month: "发运经济月", arrival_month: "到达经济月", rated_load: "额定运输负载",
  effective_load: "本期有效负载", source: "来源", as_of_turn: "观测轮", confidence: "置信度",
  province_ids: "地块", kind: "类型", passable: "通行", country_id: "国家", branch: "军种", headcount: "人数", supply: "补给",
  clearings: "区内成交", good_id: "商品", volume: "成交量", price: "价格", route_flows: "通道用量", dispatch: "发运",
  arrival: "到货", qty: "数量", load: "负载", movement: "驻地变动", date: "记录日期", previous: "原驻地", current: "现驻地",
  capacity_windows: "分窗对账", effective: "有效额度", used: "已用", reserved: "有效预留", pending: "延期待确认", remaining: "剩余", excess: "超额",
  month: "经济月", resource: "资源类型", resource_id: "资源池", unit: "单位", day: "作业日",
  requirements: "需求参数", stocks: "分仓库存", periods: "分期履约", receipts: "交割回执", waiting: "待交割货批",
  opening: "期初", demand: "需求", received: "实收", consumed: "耗用", shortage: "欠量", closing: "期末",
};

function valueText(value: unknown): string {
  if (value === null || value === undefined) return "未记录";
  if (typeof value === "number") return num(value);
  if (typeof value === "boolean") return value ? "是" : "否";
  if (Array.isArray(value)) return value.length ? value.map(valueText).join(" · ") : "无";
  if (typeof value === "object") return Object.entries(value).filter(([, entry]) => entry !== undefined)
    .map(([key, entry]) => (labels[key] ?? key) + " " + valueText(entry)).join(" · ");
  return labels[String(value)] ?? String(value);
}

export function mountFreightWorkbench(root: HTMLElement, frame: (ids: number[]) => void) {
  const form = element("form");
  form.className = "freight-filters";
  function select(label: string, options: Record<string, string>, empty: string) {
    const control = element("select");
    control.setAttribute("aria-label", label);
    control.add(new Option(empty, ""));
    for (const [id, title] of Object.entries(options)) control.add(new Option(title, id));
    return control;
  }
  const section = select("记录分类", categories, "全部记录");
  const mode = select("运输方式", modes, "全部方式");
  const purpose = select("运输用途", purposes, "军用与民用");
  const range = select("市场区范围", scopes, "全部市场范围");
  const search = element("input");
  search.type = "search";
  search.placeholder = "名称或编号";
  search.setAttribute("aria-label", "名称或编号");
  search.maxLength = 120;
  const submit = element("button", "查询");
  submit.type = "submit";
  form.append(section, mode, purpose, range, search, submit);
  const activeFilter = element("div");
  const message = element("output");
  message.setAttribute("role", "status");
  const body = element("div");
  body.className = "freight-columns";
  const list = element("div"), inspected = element("div");
  body.append(list, inspected);
  root.replaceChildren(form, activeFilter, message, body);
  let target: Target | undefined;
  let filters: TargetRef = {};
  let generation = 0;
  let detailGeneration = 0;
  let pendingDetail: { context: Target; id: string; section: TransportRow["section"] } | undefined;

  function query(context: Target): TransportQuery {
    return { branch: context.client.branch, node_hash: context.hash,
      section: (section.value || undefined) as TransportQuery["section"],
      mode: (mode.value || undefined) as TransportQuery["mode"],
      purpose: (purpose.value || undefined) as TransportQuery["purpose"],
      range: (range.value || undefined) as TransportQuery["range"], search: search.value.trim(),
      market_id: filters.market_id, facility_id: filters.facility_id };
  }

  async function fetchRows(cursor?: string) {
    const context = target;
    if (!context) return;
    const request = ++generation;
    ++detailGeneration;
    list.replaceChildren();
    inspected.replaceChildren();
    message.textContent = "正在读取运输记录…";
    try {
      const result = await context.client.call<TransportPage>("query_transport", {
        ...query(context), ...(cursor ? { cursor } : {}), limit: 20,
      });
      if (generation !== request) return;
      for (const option of section.options) {
        if (!option.value) continue;
        const key = option.value as NonNullable<TransportQuery["section"]>;
        option.textContent = categories[key] + " " + result.counts[key];
      }
      message.textContent = result.sim_date + (result.rows.length ? "" : " · 此处暂无可见记录");
      const buttons = result.rows.map(row => {
        const line = action(row.name, () => { void fetchDetail(row); });
        line.classList.add("entity-row");
        line.append(element("small", [row.id, modes[row.mode], purposes[row.purpose], ...row.ranges.map(key => scopes[key]),
          row.state ? status[row.state] ?? labels[row.state] : undefined].filter(Boolean).join(" · ")));
        return line;
      });
      list.replaceChildren(...buttons);
      if (result.next_cursor) list.append(action("下一页", () => { void fetchRows(result.next_cursor!); }));
      if (cursor) list.append(action("返回首页", () => { void fetchRows(); }));
    } catch (error) {
      if (generation === request) {
        list.replaceChildren();
        message.textContent = error instanceof Error ? error.message : "无法读取运输记录";
      }
    }
  }

  async function fetchDetail(ref: Pick<TransportRow, "id" | "section">) {
    const context = target;
    if (!context) return;
    if (pendingDetail?.context === context && pendingDetail.id === ref.id && pendingDetail.section === ref.section) return;
    const pending = { context, ...ref };
    pendingDetail = pending;
    const request = ++detailGeneration;
    inspected.replaceChildren(element("p", "正在读取详情…"));
    try {
      const page = await context.client.call<TransportPage>("query_transport", {
        branch: context.client.branch, node_hash: context.hash, section: ref.section, id: ref.id, detail: true,
      });
      if (request !== detailGeneration) return;
      const row = page.rows[0];
      if (!row) return;
      const info = row.detail;
      const direct = info && "port_ids" in info && typeof info.kind === "string" ? info as FreightRecord : undefined;
      const water = direct ?? (info && ("water" in info ? info.water : "port" in info ? info.port : undefined) as FreightRecord | undefined);
      if (water) {
        detail(inspected, water, frame, context.map);
        if (!direct && info) {
          const common = Object.entries(info).filter(([key, entry]) => key !== "water" && key !== "port" && entry !== undefined);
          if (common.length) inspected.append(fields(common.map(([key, entry]) => [labels[key] ?? key, valueText(entry)])));
        }
      } else {
        const output = element("article");
        output.className = "freight-detail";
        output.append(element("h3", row.name), fields([["编号", row.id], ["方式", modes[row.mode]],
          ["用途", purposes[row.purpose]], ["市场范围", row.ranges.map(key => scopes[key]).join(" · ")],
          ...(row.quantity === undefined ? [] : [["数量", num(row.quantity) + " " + (row.good_id ?? "")] as const]),
          ...(row.purpose_evidence ? [["用途凭证", row.purpose_evidence.reference] as const] : []),
          ...Object.entries(info ?? {}).filter(([, entry]) => entry !== undefined)
            .map(([key, entry]) => [labels[key] ?? key, valueText(entry)] as const)]));
        inspected.replaceChildren(output);
      }
      if (row.province_ids?.length && !water) inspected.append(action("在地图定位", () => frame([...row.province_ids!])));
      if (row.section === "markets") inspected.append(action("查看本市场区运输", () => focus({ market_id: row.id })));
      if (row.section === "facilities") inspected.append(action("查看设施关联分段", () => focus({ section: "legs", facility_id: row.id })));
      if (row.section === "forces" && info && "supply" in info && info.supply) {
        inspected.append(action("查看部队补给", () => focus({ section: "supply", id: row.id })));
      }
      if (row.section === "cargo" && info && "leg_ids" in info && Array.isArray(info.leg_ids)) {
        for (const id of info.leg_ids as string[]) inspected.append(action("分段 " + id, () => { void fetchDetail({ section: "legs", id }); }));
      }
    } catch (error) {
      if (request === detailGeneration) inspected.replaceChildren(element("p", error instanceof Error ? error.message : "无法读取详情"));
    } finally {
      if (pendingDetail === pending) pendingDetail = undefined;
    }
  }

  function focus(next: TargetRef) {
    filters = next;
    section.value = next.section ?? "";
    mode.value = purpose.value = range.value = search.value = "";
    const filter = next.market_id ? "市场区 " + next.market_id : next.facility_id ? "设施 " + next.facility_id : "";
    activeFilter.replaceChildren(...(filter ? [action(filter + " ×", () => focus({}))] : []));
    if (next.id && next.section) {
      ++generation;
      list.replaceChildren();
      message.textContent = "";
      void fetchDetail({ id: next.id, section: next.section });
    } else void fetchRows();
  }
  const rerun = () => { void fetchRows(); };
  form.addEventListener("submit", event => { event.preventDefault(); rerun(); });
  for (const filter of [section, mode, purpose, range]) filter.addEventListener("change", rerun);
  return {
    focus,
    show(next: Target, initial?: TargetRef) {
      if (target?.client === next.client && target.hash === next.hash && target.access === next.access) {
        if (initial) focus(initial);
        return;
      }
      const changedSession = target?.client !== next.client;
      target = next;
      if (initial || changedSession || (filters.id && filters.section)) focus(initial ?? (changedSession ? { section: "corridors" } : filters));
      else rerun();
    },
    close() {
      target = undefined;
      ++generation;
      ++detailGeneration;
      list.replaceChildren();
      inspected.replaceChildren();
      message.textContent = "";
    },
  };
}
