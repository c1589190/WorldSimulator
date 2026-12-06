import type { MapLink, MarketDetailView } from "@worldsim/runtime";
import { action, countryName, routeStatus, showFields, text } from "./atlas-windows.js";
import { sparkline, trend } from "./charts.js";
import { bankDetail, bankTable, goodLabels, unitDetail, unitTable } from "./economy-components.js";
import type { RuntimeClient } from "./runtime-client.js";
import { breadcrumb, dataTable, display, entityDrawer, precise, rate, section } from "./ui-primitives.js";

const pages = { prices: "物价与走势", production: "本地生产", population: "居民与就业", banks: "银行与管制", freight: "通道与货运" };
export type MarketTab = keyof typeof pages;
export const isMarketTab = (id: string | null): id is MarketTab => Boolean(id && Object.hasOwn(pages, id));

interface MarketPosition {
  id: string;
  tab: MarketTab;
  entity: string | null;
  province?: number;
  origin?: { label: string; run: () => void };
}
interface Navigation {
  tab: (tab: MarketTab) => void;
  node: (hash: string) => void;
  entity: (entity: string | null) => void;
  country: (country: string) => void;
  frame: (market: string) => void;
  province: (number: number) => void;
  link: (link: MapLink) => void;
  marketName: (id: string) => string;
}

export function mountMarketInspector(root: HTMLElement, title: HTMLElement, client: RuntimeClient, navigation: Navigation) {
  let revision = 0;
  let key = "";
  let position: MarketPosition;
  let view: MarketDetailView | undefined;
  let product = "";
  let installed: HTMLElement | undefined;
  let showEntity = () => {};

  function render() {
    if (!view) return;
    const data = view;
    const { market, units, banks, links, population } = data;
    const goods = goodLabels(data.goods);
    title.textContent = market.name;
    const subhead = text("div", "", "market-inspector-head");
    subhead.append(breadcrumb([
      ...(position.origin ? [{ label: position.origin.label, open: position.origin.run }] : []),
      { label: market.name },
    ]), text("p", [countryName(market.country_id), market.currency, market.exchange_rate && data.reference_currency
      ? `1 ${market.currency} ≈ ${precise.format(market.exchange_rate)} ${data.reference_currency}` : "",
    market.province_count ? `${market.province_count} 省` : ""].filter(Boolean).join(" · "), "market-summary"));
    const actions = text("div", "", "country-actions");
    actions.append(action("打开所属国家经济页", () => navigation.country(market.country_id)),
      action("在地图定位", () => navigation.frame(market.id)));
    if (position.province !== undefined) {
      const province = position.province;
      actions.append(action("查看地块", () => navigation.province(province)));
    }
    subhead.append(actions);
    const tabs = text("nav", "", "economy-tabs");
    tabs.setAttribute("aria-label", "市场区分节");
    for (const [id, label] of Object.entries(pages)) {
      const button = action(label, () => navigation.tab(id as MarketTab));
      button.dataset.marketTab = id;
      button.setAttribute("aria-pressed", String(position.tab === id));
      tabs.append(button);
    }
    installed = text("div", "", "economy-inspector-slot");
    const body = text("div", "", "economy-panels");
    root.replaceChildren(subhead, tabs, installed, body);
    const open = (kind: string, id: string) => {
      navigation.entity(kind + ":" + id);
      root.querySelector<HTMLElement>(".entity-drawer")?.focus();
    };
    if (position.tab === "prices") {
      const plot = text("div", "", "market-price-plot");
      const selected = text("select");
      selected.setAttribute("aria-label", "价格走势商品");
      selected.append(...data.commodities.map(row => new Option(goods.name(row.good_id), row.good_id)));
      if (data.commodities.some(row => row.good_id === product)) selected.value = product;
      function show(good: string) {
        const quote = data.commodities.find(row => row.good_id === good);
        product = good;
        selected.value = good;
        if (!quote) { plot.replaceChildren(text("p", "此节点暂无可见报价。", "empty")); return; }
        const controls = text("p", [quote.funded_shortfall == null ? "资金有效短缺未登记" : "资金有效短缺 " + goods.qty(good, quote.funded_shortfall),
          quote.price_cap == null ? "无限价记录" : "限价 " + display(quote.price_cap, market.currency),
          Object.keys(quote.ration).length ? "配给优先级 " + Object.entries(quote.ration).map(([id, priority]) => `${id} ${priority}`).join("、") : "",
        ].filter(Boolean).join(" · "), "market-summary");
        const dates = quote.history.map(point => point.node.sim_date);
        const chooseNode = (index: number) => {
          const point = quote.history[index];
          if (point) navigation.node(point.node.node_hash);
        };
        const charts = text("div", "", "market-chart-pair");
        charts.append(trend(goods.name(good) + "本币价", dates, [{ label: "本币报价", values: quote.history.map(point => point.price) }],
          [market.currency, goods.unit(good)].filter(Boolean).join("/"), chooseNode));
        if (data.reference_currency && data.reference_currency !== market.currency) charts.append(trend(goods.name(good) + "折算价", dates,
          [{ label: "基准币报价", values: quote.history.map(point => point.reference_price) }],
          [data.reference_currency, goods.unit(good)].filter(Boolean).join("/"), chooseNode));
        const caption = text("div", "", "market-quote");
        caption.append(text("strong", display(quote.price, market.currency)),
          text("span", display(quote.reference_price, data.reference_currency ?? "")),
          sparkline(quote.history.map(point => point.price), goods.name(good) + "走势"));
        const chartLabel = text("label", "价格走势商品");
        chartLabel.append(selected);
        plot.replaceChildren(chartLabel, caption, controls, charts);
      }
      selected.addEventListener("change", () => show(selected.value));
      const quotes = dataTable([
        { label: "商品", value: row => goods.name(row.good_id) },
        { label: market.currency || "本币", value: row => row.price, numeric: true, format: precise.format },
        { label: data.reference_currency || "折算", value: row => row.reference_price, numeric: true, format: precise.format },
        { label: "较上期", value: row => row.change, numeric: true, format: rate },
        { label: "有效短缺", value: row => row.funded_shortfall, numeric: true },
        { label: "限价", value: row => row.price_cap, numeric: true },
      ], data.commodities, { select: row => show(row.good_id) });
      body.append(plot, section("现货报价", quotes.root));
      show(selected.value);
    } else if (position.tab === "production") {
      body.append(section("本地生产单位", unitTable(units, goods, navigation.marketName, row => open("unit", row.unit.id)).root));
    } else if (position.tab === "population") {
      body.append(section("居民组", dataTable([
        { label: "居民组", value: row => row.name }, { label: "人口", value: row => row.population, numeric: true },
        { label: "就业率", value: row => row.employed == null || !row.working_age ? null : row.employed / row.working_age, numeric: true, format: rate },
        { label: "当期收入", value: row => row.income ? row.income.wage_income + row.income.operating_income + row.income.claim_income : null, numeric: true },
        { label: "现金", value: row => row.cash, numeric: true }, { label: "口粮满足", value: row => row.subsistence, numeric: true, format: rate },
        { label: "现金维持期", value: row => row.cash_endurance, numeric: true },
      ], population, { search: "搜索居民组" }).root));
    } else if (position.tab === "banks") {
      body.append(section("本地信贷池", bankTable(banks, row => open("bank", row.id)).root));
      const policy = text("div");
      showFields(policy, "市场管制", [
        ["最低工资", display(data.regulation?.minimum_wages[market.id], market.currency)], ["贷款抵押率上限", rate(data.regulation?.ltv_limit)],
        ["实行限价的商品", data.commodities.filter(row => row.price_cap !== null).map(row => goods.name(row.good_id)).join("、") || "—"],
        ["实行配给的商品", data.commodities.filter(row => Object.keys(row.ration).length).map(row => goods.name(row.good_id)).join("、") || "—"],
      ]);
      body.append(policy);
    } else {
      const flow = (items: Readonly<Record<string, number>> | null | undefined) =>
        items == null ? "—" : Object.entries(items).map(([id, qty]) => goods.name(id) + " " + goods.qty(id, qty)).join("、") || "无";
      body.append(section("进出口通道", dataTable([
        { label: "对端市场区", value: row => navigation.marketName(row.from_zone_id === market.id ? row.to_zone_id : row.from_zone_id) },
        { label: "方向", value: row => row.from_zone_id === market.id ? "出站" : "入站" }, { label: "通行", value: routeStatus },
        { label: "运力", value: row => row.capacity, numeric: true }, { label: "发运", value: row => flow(row.activity?.dispatched) },
        { label: "到货", value: row => flow(row.activity?.arrived) },
        { label: "滞留批次", value: row => row.batches.filter(batch => batch.status === "stranded" || batch.status === "unavailable").length, numeric: true },
      ], links, { select: row => navigation.link(row) }).root));
    }
    showEntity = () => {
      installed?.replaceChildren();
      if (!position.entity) return;
      const split = position.entity.indexOf(":");
      const id = position.entity.slice(split + 1);
      const unit = position.entity.startsWith("unit:") ? units.find(row => row.unit.id === id) : undefined;
      const bank = position.entity.startsWith("bank:") ? banks.find(row => row.id === id) : undefined;
      if (unit || bank) installed?.append(entityDrawer(unit?.unit.name ?? bank!.name,
        unit ? unitDetail(unit, goods) : bankDetail(bank!), () => navigation.entity(null)));
    };
    showEntity();
  }

  return {
    open(next: MarketPosition, node: string, marketName: string) {
      const nextKey = next.id + "/" + node;
      const needsRender = next.tab !== position?.tab || next.province !== position.province || next.origin?.label !== position.origin?.label;
      if (next.id !== position?.id) product = "";
      position = next;
      if (key === nextKey) {
        if (needsRender) render();
        else showEntity();
        return;
      }
      key = nextKey;
      view = undefined;
      const stamp = ++revision;
      title.textContent = marketName;
      root.replaceChildren(text("p", "正在读取市场区数据…", "empty"));
      void client.call<MarketDetailView>("query_market_detail", { branch: client.branch, node_hash: node, market_zone_id: next.id }).then(result => {
        if (stamp !== revision) return;
        view = result;
        render();
      }).catch(error => {
        if (stamp !== revision) return;
        key = "";
        root.replaceChildren(text("p", error instanceof Error ? error.message : "市场区数据读取失败。", "empty"));
      });
    },
    close() { key = ""; view = undefined; revision++; root.replaceChildren(); },
  };
}
