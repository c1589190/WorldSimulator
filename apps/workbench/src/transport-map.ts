import type { SupplyMapView, TransportMapEdge, TransportMapView, TransportRow } from "@worldsim/runtime";
import { action, amount, countryName, text } from "./atlas-windows.js";
import type { MapView, Selection } from "./map-view.js";
import type { RuntimeClient } from "./runtime-client.js";

type Focus = { section?: TransportRow["section"]; id?: string; market_id?: string };
type Context = { client: RuntimeClient; hash: string; access?: string | undefined };
const modeLabels = { land: "陆运", rail: "铁路", river: "河运", coastal: "沿海", ocean: "跨洋", mixed: "联运", unknown: "方式未登记" };
const directionLabels = { local: "区内", outgoing: "发出", incoming: "流入", transit: "过境", connection: "直连" };
const stateLabels = { covered: "有潜在覆盖", limited: "受限", disconnected: "未连通", unknown: "资料不足" };
const facilityLabels: Readonly<Record<string, string>> = { confirmed: "已确认设施", estimated: "估计能力", location_only: "仅定位" };

export function mountTransportMap(root: HTMLElement, map: MapView, inspect: (target: Focus) => void, placeName: (id: number) => string) {
  const controls = text("div", "", "transport-map-controls");
  const marketButton = action("市场连通", () => { panel = "markets"; draw(); void read(); });
  const supplyButton = action("国家补给", () => { panel = "supply"; draw(); void read(); });
  const marketSelect = document.createElement("select"), countrySelect = document.createElement("select");
  const goodSelect = document.createElement("select"), districtSelect = document.createElement("select");
  for (const [input, name] of [[marketSelect, "聚焦市场区"], [countrySelect, "补给国家"], [goodSelect, "补给品种"],
    [districtSelect, "补给军区"]] as const) input.setAttribute("aria-label", name);
  const settled = action("已结算履约", () => { settlement = !settlement; draw(); });
  const status = text("p", "", "transport-map-legend");
  status.setAttribute("role", "status");
  const legend = text("p", "", "transport-map-legend");
  const rows = text("div", "", "transport-map-rows");
  const detail = text("div", "", "transport-map-rows");
  root.replaceChildren(controls, status, legend, detail, rows);
  let context: Context | undefined;
  let panel: "markets" | "supply" = "markets";
  let selectedMarket = "", country = "", good = "", district = "";
  let focusedProvince: number | undefined;
  let settlement = false;
  let graph: TransportMapView | null = null;
  let supply: SupplyMapView | null = null;
  let key = "", generation = 0;
  let pending = false;

  function options(select: HTMLSelectElement, items: readonly { id: string; name: string }[], selected: string, empty: string) {
    select.replaceChildren(new Option(empty, ""), ...items.map(item => new Option(item.name, item.id)));
    select.value = selected;
  }

  function marketFocus(market: string) {
    if (market === selectedMarket) return;
    selectedMarket = market;
    if (market) map.selectMarket(market);
    else map.clearSelection();
    void read();
  }
  marketSelect.addEventListener("change", () => marketFocus(marketSelect.value));
  countrySelect.addEventListener("change", () => {
    country = countrySelect.value;
    district = good = "";
    focusedProvince = undefined;
    void read();
  });
  goodSelect.addEventListener("change", () => { good = goodSelect.value; void read(); });
  districtSelect.addEventListener("change", () => { district = districtSelect.value; good = ""; void read(); });

  function edgeLabel(edge: TransportMapEdge) {
    const name = (id: string) => graph?.markets.find(item => item.id === id)?.name ?? id;
    return name(edge.from) + " → " + name(edge.to);
  }

  function edgeRow(edge: TransportMapEdge) {
    const state = edge.passable === true ? "通行" : edge.passable === false ? "受阻" : "通行资料不足";
    const evidence = edge.evidence === "registered" ? "已登记线位" : edge.evidence === "schematic" ? "区级连通示意" : "端点连通";
    const button = action(edgeLabel(edge), () => inspect({ section: "corridors", id: edge.id }));
    button.classList.add("entity-row");
    button.dataset.corridor = edge.id;
    button.append(text("small", [directionLabels[edge.direction], modeLabels[edge.mode], state, evidence,
      edge.traffic ? `在途货批 ${edge.traffic}` : ""].filter(Boolean).join(" · ")));
    return button;
  }

  function draw() {
    marketButton.setAttribute("aria-pressed", String(panel === "markets"));
    supplyButton.setAttribute("aria-pressed", String(panel === "supply"));
    controls.replaceChildren(marketButton, supplyButton);
    detail.replaceChildren();
    if (panel === "markets") {
      options(marketSelect, graph?.markets ?? [], selectedMarket, "全局市场区");
      controls.append(marketSelect, action("查运输记录", () => inspect(selectedMarket ? { market_id: selectedMarket } : {})));
      if (!pending) status.textContent = graph ? `${graph.sim_date} · ${graph.markets.length} 个可见市场区 · ${graph.edges.length} 条有向通路` : "";
      legend.textContent = "箭头表示方向。实线为已登记线位，虚线为区级示意或过境；绿色陆运，黄色铁路，蓝色水运，红色受阻，灰色通行资料不足。";
      const edges = graph?.edges.filter(edge => selectedMarket || edge.evidence === "text") ?? [];
      rows.replaceChildren(...edges.map(edgeRow), ...(graph?.facilities ?? []).map(facility =>
        action(facility.name + " · " + (facilityLabels[facility.evidence] ?? "证据未登记"),
          () => inspect({ section: "facilities", id: facility.id }))));
      map.setTransportMaps(graph, null);
    } else {
      options(countrySelect, supply?.countries.map(item => ({ ...item, name: countryName(item.id) })) ?? [], country, "选择国家");
      options(goodSelect, supply?.goods ?? [], good || supply?.good_id || "", "选择补给品");
      options(districtSelect, supply?.districts.map(id => ({ id, name: id })) ?? [], district, "全国");
      controls.append(countrySelect);
      if (supply?.goods.length) controls.append(goodSelect);
      if (supply?.districts.length) controls.append(districtSelect);
      settled.textContent = settlement ? "潜在覆盖" : "已结算履约";
      if (country) controls.append(settled);
      if (!pending) status.textContent = country && supply ? `${countryName(country)} · 经济月 ${settlement ? supply.settled_month : supply.month}` : "";
      legend.textContent = settlement ? "红色有欠量，绿色需求已满足，蓝点为实际签收。未填色省份没有归到该地的需求记录。" :
        "绿色有潜在覆盖，黄色受限，红色未连通，灰色资料不足。各省路径上限共用通道和设施。";
      rows.replaceChildren();
      if (country && supply && !supply.goods.length) rows.append(text("p", "此视角暂无已登记的补给品种。"));
      if (supply?.dispatch.length) {
        const resources = document.createElement("details");
        resources.append(text("summary", "获准资源余量"));
        for (const item of supply.dispatch) resources.append(text("p", [item.resource_id,
          item.day === undefined ? "" : new Date(item.day * 86_400_000).toISOString().slice(0, 10),
          item.remaining === null ? "未记录" : amount.format(item.remaining)].filter(Boolean).join(" · ")));
        rows.append(resources);
      }
      if (settlement && supply && country && supply.goods.length) {
        if (!supply.settlement.recorded) rows.append(text("p", "该月没有可核对的履约记录。"));
        else {
          const { totals, unknown_province: unknown } = supply.settlement;
          const unit = (x: number) => amount.format(x);
          rows.append(text("p", `全国可见需求 ${unit(totals.demand)} · 耗用 ${unit(totals.consumed)} · 欠量 ${unit(totals.shortage)} · 签收 ${unit(totals.received)}`));
          if (unknown.demand || unknown.received) rows.append(text("p", `发生地未记录 · 需求 ${unit(unknown.demand)} · 签收 ${unit(unknown.received)}`));
          const unassigned = supply.settlement.unknown_country;
          if (unassigned.demand || unassigned.received) rows.append(text("p",
            `国家归属待核 · 需求 ${unit(unassigned.demand)} · 签收 ${unit(unassigned.received)}`));
        }
      }
      if (focusedProvince !== undefined && supply && country) {
        const province = placeName(focusedProvince);
        const coverage = supply.coverage.find(row => row.province_id === focusedProvince);
        const actual = supply.settlement.provinces.find(row => row.province_id === focusedProvince);
        detail.append(text("strong", province));
        if (settlement) detail.append(text("p", actual ?
          `需求 ${amount.format(actual.demand)} · 签收 ${amount.format(actual.received)} · 耗用 ${amount.format(actual.consumed)} · 欠量 ${amount.format(actual.shortage)}` :
          "该省无已记录的需求或签收。"));
        else if (coverage) {
          detail.append(text("p", stateLabels[coverage.state] +
            (coverage.max_quantity === undefined ? "" : ` · 路径参考上限 ${amount.format(coverage.max_quantity)}`)));
          detail.append(text("p", coverage.demand_state === "registered" ? "登记需求 " + amount.format(coverage.demand!) :
            coverage.demand_state === "none" ? "无已登记需求" : "需求资料不足"));
          for (const id of coverage.path ?? []) detail.append(action("查看通路 " + id, () => inspect({ section: "corridors", id })));
        }
      }
      map.setTransportMaps(null, supply, settlement);
    }
  }

  async function read() {
    const current = context;
    if (!current) return;
    const next = JSON.stringify([current.hash, current.access, panel, selectedMarket, country, good, district]);
    if (key === next) return;
    key = next;
    const request = ++generation;
    const kind = panel;
    if (kind === "markets") graph = null;
    else supply = null;
    pending = true;
    draw();
    status.textContent = "正在读取运输地图…";
    try {
      if (kind === "markets") {
        const result = await current.client.call<TransportMapView>("query_transport_map", {
          branch: current.client.branch, node_hash: current.hash, ...(selectedMarket ? { market_id: selectedMarket } : {}),
        });
        if (generation !== request) return;
        graph = result;
      } else {
        const result = await current.client.call<SupplyMapView>("query_supply_map", {
          branch: current.client.branch, node_hash: current.hash, ...(country ? { country_id: country } : {}),
          ...(good ? { good_id: good } : {}), ...(district ? { district_id: district } : {}),
        });
        if (generation !== request) return;
        supply = result;
      }
      pending = false;
      draw();
    } catch (error) {
      if (generation !== request) return;
      pending = false;
      key = "";
      status.textContent = error instanceof Error ? error.message : "无法读取运输地图";
    }
  }

  return {
    show(next: Context, focus?: string) {
      if (context?.client !== next.client) { selectedMarket = country = good = district = ""; key = ""; }
      context = next;
      if (focus) { panel = "markets"; selectedMarket = focus; map.selectMarket(focus); }
      void read();
    },
    active() { return Boolean(context); },
    pick(selection: Selection) {
      if (panel === "markets" && selection.mode === "market") marketFocus(selection.id);
      if (panel === "markets" && selection.mode === "link") {
        const edge = graph?.edges.find(row => row.id === selection.id);
        if (!edge) return;
        const parallels = graph?.edges.filter(row => (row.from === edge.from && row.to === edge.to) ||
          (row.from === edge.to && row.to === edge.from)) ?? [];
        detail.replaceChildren(...parallels.map(edgeRow));
        inspect({ section: "corridors", id: edge.id });
      }
      if (panel === "supply" && selection.mode === "province") { focusedProvince = Number(selection.id); draw(); }
    },
    close() {
      context = undefined;
      key = "";
      ++generation;
      graph = supply = null;
      selectedMarket = country = district = good = "";
      panel = "markets";
      settlement = false;
      pending = false;
      focusedProvince = undefined;
      map.setTransportMaps(null, null);
    },
  };
}
