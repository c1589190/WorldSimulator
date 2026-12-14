import type { CapacityReport } from "@worldsim/core";
import type { CountryEconomyView, EconomyAccount, EconomyIndicators, EconomyMarket } from "@worldsim/runtime";
import { action, countryName, showFields, text, type Field } from "./atlas-windows.js";
import { comparison, fiscalBalance, trend } from "./charts.js";
import { bankDetail, bankTable, bottleneck, goodLabels, unitDetail, unitTable } from "./economy-components.js";
import type { RuntimeClient } from "./runtime-client.js";
import { dataTable, display, entityDrawer, kpi, precise, rate, section } from "./ui-primitives.js";

const sections = {
  overview: "总览与趋势", fiscal: "财政与央行", banks: "银行与信贷", production: "产业与生产单位",
  markets: "市场与物价", accounts: "账户与对外贸易",
} as const;
export type EconomySection = keyof typeof sections;
export const isEconomySection = (value: string | null): value is EconomySection => Boolean(value && Object.hasOwn(sections, value));
const kinds: Record<EconomyAccount["kind"], string> = { organization: "机构与企业", credit_pool: "银行", pop: "住户", external_market: "外部市场" };
const budgetNames = { military_upkeep: "军务维持", public_service: "公共服务", social_transfer: "社会转移",
  procurement: "采购", public_works: "公共工程", local_grant: "地方拨款" };
const spendingKeys = { military_upkeep: "spend_military", public_service: "spend_public_service", social_transfer: "spend_social_transfer",
  procurement: "spend_procurement", public_works: "spend_public_works", local_grant: "spend_local_grant" };
const restrictions: Record<string, string> = {
  no_effective_demand: "无有效需求", passage_or_capacity: "通行或运力约束", price_or_priority: "价格或优先级",
  fx_liquidity: "清算外汇不足", buyer_budget: "买家预算不足", missing_quote: "缺少汇率报价",
};
const indicator = (value: unknown) => typeof value === "number" ? value : null;

export function choices(label: string, values: readonly (readonly [string, string])[], initial?: string) {
  const wrapper = text("label", label);
  const select = text("select");
  select.setAttribute("aria-label", label);
  select.append(...values.map(([id, name]) => new Option(name, id)));
  if (initial && values.some(([id]) => id === initial)) select.value = initial;
  wrapper.append(select);
  return { wrapper, select };
}

function marketPriceChart(data: CountryEconomyView, good: string, title: string, select: (index: number) => void) {
  const codes = new Set(data.current.markets.map(market => market.currency));
  const unified = Boolean(data.monetary);
  return trend(title, data.series.map(point => point.node.sim_date), data.current.markets.map(market => ({
    label: market.name,
    values: data.series.map(point => {
      const item = point.markets.find(row => row.id === market.id);
      return unified ? item?.reference_prices[good] : codes.size === 1 ? item?.prices?.[good] : null;
    }),
  })), data.monetary?.reference ?? (codes.size === 1 ? data.current.markets[0]?.currency : "") ?? "", select);
}

interface Navigation {
  market: (id: string) => void;
  section: (value: EconomySection) => void;
  entity: (value: string | null) => void;
  node: (hash: string) => void;
}

export function mountCountryLedger(root: HTMLElement, client: RuntimeClient, navigation: Navigation) {
  let key = "";
  let revision = 0;
  let selectedSection: EconomySection = "overview";
  let selectedEntity: string | null = null;
  let data: CountryEconomyView | undefined;
  let marketFilter = "";
  let productFilter = "";
  let bottleneckFilter = "";
  let priceGood = "";
  let accountFilter = "";
  let inspector: HTMLElement | undefined;

  function render() {
    if (!data) return;
    const view = data;
    const { current, series, units, banks, accounts } = view;
    const goods = goodLabels(view.goods);
    const money = current.currency ?? "";
    const dates = series.map(point => point.node.sim_date);
    const chooseNode = (index: number) => {
      const point = series[index];
      if (point) navigation.node(point.node.node_hash);
    };
    const marketName = (id: string) => current.markets.find(market => market.id === id)?.name ?? id;
    const markets = current.markets;
    const line = (title: string, tracks: readonly (readonly [keyof EconomyIndicators, string])[], unit = "") => trend(title, dates,
      tracks.map(([key, label]) => ({ label, values: series.map(point => point.indicators[key]) })), unit, chooseNode);
    const tabs = text("nav", "", "economy-tabs");
    tabs.setAttribute("aria-label", "经济分节");
    for (const [id, label] of Object.entries(sections)) {
      const button = action(label, () => navigation.section(id as EconomySection));
      button.dataset.economySection = id;
      button.setAttribute("aria-pressed", String(id === selectedSection));
      tabs.append(button);
    }
    const content = text("div", "", "economy-panels");
    inspector = text("div", "", "economy-inspector-slot");
    root.replaceChildren(tabs, inspector, content);
    const open = (kind: string, id: string) => {
      navigation.entity(kind + ":" + id);
      root.querySelector<HTMLElement>(".entity-drawer")?.focus();
    };

    function marketButton(market: EconomyMarket) {
      const button = action(market.name, () => navigation.market(market.id));
      button.dataset.marketId = market.id;
      return button;
    }

    function accountDetail(account: EconomyAccount) {
      const detail = text("div");
      const value = (key: string) => display(indicator(account.statement?.[key]), account.currency ?? "");
      showFields(detail, "账户余额", [
        ["类型", kinds[account.kind]], ["市场区", marketName(account.market_zone_id)], ["现金", display(account.cash, account.currency ?? "")],
        ["存款", display(account.deposits, account.currency ?? "")], ["借款", display(account.loans, account.currency ?? "")],
        ["库存价值", value("inventory_value")], ["库存成本", value("inventory_cost")], ["生产资料价值", value("fund_value")],
        ["工资收入", value("wage_income")], ["经营实收", value("operating_income")], ["索取收入", value("claim_income")],
        ["应收", value("claim_receivables")], ["应付", value("claim_payables")], ["净值", value("net_worth")],
      ]);
      const flows = account.statement?.cash_flows;
      if (flows && typeof flows === "object" && !Array.isArray(flows)) detail.append(text("h4", "当期现金流水"),
        dataTable([{ label: "科目", value: row => row[0] }, { label: "金额", value: row => indicator(row[1]), numeric: true }],
          Object.entries(flows)).root);
      return detail;
    }

    if (selectedSection === "overview") {
      const cards = text("div", "", "economy-kpis");
      const previous = series.at(-2)?.indicators;
      const metrics = [
        ["cash", "现金总量", money], ["treasury_cash", "国库现金", money], ["output_at_base_prices", "产出（不变价）", money],
        ["fiscal_balance", "财政余额", money], ["loan_rate", "加权贷款利率", "%"], ["price_index", "市场价格指数（本地基期为 1）", ""],
      ] as const;
      cards.append(...metrics.map(([id, title, unit]) => kpi(title, current.indicators[id], previous?.[id], unit, unit === "%")));
      content.append(cards);
      if (series.length < 2) {
        content.append(text("p", "暂无历史变动序列", "empty"));
        if (markets.length) content.append(comparison("生产单位按市场区分布", markets.map(market => ({
          label: market.name, segments: [units.filter(row => row.unit.market_zone_id === market.id).length],
        })), "个"));
      } else {
        const plots = text("div", "", "economy-split");
        const good = view.goods.find(item => item.id === "steel")?.id ?? view.goods[0]?.id;
        plots.append(line("不变价产出与财政余额", [["output_at_base_prices", "产出"], ["fiscal_balance", "财政余额"]], money));
        if (good) plots.append(marketPriceChart(view, good, goods.name(good) + " · 各市场区价格", chooseNode));
        content.append(plots);
      }
      if (Object.keys(current.output).length) content.append(section("当期主要商品产出", dataTable([
        { label: "商品", value: row => goods.name(row[0]) }, { label: "产量", value: row => row[1], numeric: true },
        { label: "计量", value: row => goods.unit(row[0]) },
      ], Object.entries(current.output)).root));
      const quick = text("div", "", "country-actions");
      quick.append(...markets.map(marketButton));
      if (markets.length) content.append(section("市场区", quick));
    }

    if (selectedSection === "fiscal") {
      const state = view.state_economy;
      const fiscal = view.fiscal_reports.at(-1);
      const local = typeof fiscal?.currency === "string" ? fiscal.currency : markets[0]?.currency ?? "";
      content.append(line("财政执行与国库现金", [["tax", "税收"], ["spending", "支出"], ["treasury_cash", "国库现金"]], money));
      if (fiscal) {
        const legacyGap = fiscal.bonds_requested === 0 && (indicator(fiscal.bonds_unsubscribed) ?? 0) > 0;
        const execution = [
          ["税收", "tax_total"], ["流转税", "tax_sales"], ["企业税", "tax_corporate"], ["财产税", "tax_wealth"], ["库存税", "tax_inventory"],
          ["关税", "tax_tariff"], ["实际支出", "spend_total"], ["赤字 / 盈余", "fiscal_balance"], ["财政缺口", "fiscal_shortfall"],
          ["当期债息", "spend_debt_interest"], ["申请发债", "bonds_requested"], ["市场认购", "bonds_sold_market"],
          ["央行购债", "bonds_sold_cb"], [legacyGap ? "未申请的融资缺口（旧口径）" : "未获认购", "bonds_unsubscribed"],
          ...(fiscal.bonds_ceiling_blocked === undefined ? [] : [["受债限约束", "bonds_ceiling_blocked"] as const]),
          ["国债存量", "sovereign_debt_outstanding"],
          ["违约额", "sovereign_defaulted"], ["贴现窗投放", "lolr_issued"],
        ] as const;
        content.append(section("最近一期财政执行 · 月 " + String(fiscal.month),
          fiscalBalance(indicator(fiscal.tax_total) ?? 0, indicator(fiscal.spend_total) ?? 0, local),
          dataTable([{ label: "科目", value: row => row[0] }, { label: "金额 · " + local, value: row => indicator(fiscal[row[1]]), numeric: true }],
            execution).root));
      }
      if (!state) content.append(text("p", "此节点暂无可见的财政与央行制度。", "empty"));
      else {
        const { tax_code: tax, budget, central_bank: bank, regulation } = state;
        const policy = text("div");
        showFields(policy, "税制与货币政策", [
          ["企业利润税", rate(tax.corporate_profit_tax)], ["财产税", rate(tax.wealth_tax_rate)], ["库存税", rate(tax.inventory_tax_rate)],
          ["政策月利率", rate(bank.policy_rate)], ["法定准备金率", rate(bank.min_reserve_ratio)],
          ["再贷款窗口", bank.discount_window_enabled ? "开放" : "关闭"], ["抵押品折价", rate(bank.lolr_collateral_haircut)],
          ["贴现窗月度额度", display(bank.lolr_monthly_limit, local)], ["贴现窗使用率",
            rate(bank.lolr_monthly_limit && fiscal ? Number(fiscal.lolr_issued ?? 0) / bank.lolr_monthly_limit : null)],
          ["央行购债季度额度", display(bank.monetization_limit_per_quarter, local)],
          ["存款保险", bank.deposit_insurance ? "适用" : "未启用"],
          ["汇率制度", { floating: "浮动", managed: "管理浮动", fixed: "固定" }[bank.fx_regime]],
          ...(bank.fx_band ? [["管理浮动区间", display(bank.fx_band.lower) + " – " + display(bank.fx_band.upper)] as const] : []),
          ["信贷抵押率上限", rate(regulation.ltv_limit)], ["库存投资", regulation.ban_inventory_investment ? "禁止" : "允许"],
          ["组合交易", regulation.ban_portfolio_exchange ? "禁止" : "允许"],
          ["集体协商权重", rate(regulation.collective_bargaining_weight)],
          ...(regulation.wage_priority_zones?.length ? [["工资优先区", regulation.wage_priority_zones.map(marketName).join("、")] as const] : []),
          ...Object.entries(regulation.minimum_wages).map(([id, wage]) => [marketName(id) + "最低工资", display(wage, local)] as const),
          ...Object.entries(tax.sales_tax_by_good ?? {}).map(([id, value]) => [goods.name(id) + "流转税", rate(value)] as const),
          ...Object.entries(tax.sales_tax_by_tier ?? {}).map(([id, value]) => [id + "层级流转税", rate(value)] as const),
        ]);
        content.append(section("财政与金融制度", policy));
        if (budget) content.append(section("常设预算 · 债务上限 " + display(budget.debt_ceiling, local), dataTable([
          { label: "预算科目", value: row => budgetNames[row[0]] }, { label: "当前月度上限", value: row => row[1], numeric: true },
          { label: "最近月实支", value: row => indicator(fiscal?.[spendingKeys[row[0]]]), numeric: true },
        ], Object.entries(budget.lines.reduce((groups, line) => {
          groups[line.kind] = (groups[line.kind] ?? 0) + line.monthly_cap;
          return groups;
        }, {} as Partial<Record<keyof typeof budgetNames, number>>)) as [keyof typeof budgetNames, number][]).root));
        if (budget?.lines.some(line => line.cap_term)) content.append(section("待恢复的预算上限",dataTable([
          {label:"科目",value:row=>budgetNames[row.kind]},
          {label:"临时额度",value:row=>row.monthly_cap,numeric:true},
          {label:"最后适用经济月",value:row=>row.cap_term!.last_month,numeric:true},
          {label:"期满额度",value:row=>row.cap_term!.restore_cap,numeric:true},
        ],budget.lines.filter(line=>line.cap_term)).root));
        content.append(section("国债存量", dataTable([
          { label: "债券", value: row => row.bond_id }, { label: "币种", value: row => row.currency },
          { label: "本金", value: row => row.principal, numeric: true }, { label: "月票息", value: row => row.coupon_rate, numeric: true, format: rate },
          { label: "发行月", value: row => row.issued_month, numeric: true }, { label: "到期月", value: row => row.maturity_month, numeric: true },
          { label: "逾期月", value: row => row.overdue_months, numeric: true },
        ], Object.values(state.sovereign_bonds)).root));
      }
    }

    if (selectedSection === "banks") {
      content.append(trend("加权存贷利率", dates, [
        { label: "存款", values: series.map(point => point.indicators.deposit_rate == null ? null : point.indicators.deposit_rate * 100) },
        { label: "贷款", values: series.map(point => point.indicators.loan_rate == null ? null : point.indicators.loan_rate * 100) },
      ], "%", chooseNode), section("商业银行与信贷池", bankTable(banks, row => open("bank", row.id)).root));
    }

    if (selectedSection === "production") {
      const productIds = [...new Set(units.flatMap(row => Object.keys(row.recipe?.flow_outputs ?? {})))];
      const market = choices("市场区", [["", "全部市场区"], ...markets.map(item => [item.id, item.name] as const)], marketFilter);
      const product = choices("商品", [["", "全部商品"], ...productIds.map(id => [id, goods.name(id)] as const)], productFilter);
      const blocked = choices("瓶颈", [["", "全部状态"], ...[...new Set(units.map(row => row.unit.last_bottleneck).filter(Boolean))]
        .map(id => [id, bottleneck(id)] as const)], bottleneckFilter);
      const filter = text("div", "", "economy-filters");
      filter.append(market.wrapper, product.wrapper, blocked.wrapper);
      const table = unitTable(units, goods, marketName, row => open("unit", row.unit.id), row =>
        (!market.select.value || row.unit.market_zone_id === market.select.value) &&
        (!product.select.value || Object.hasOwn(row.recipe?.flow_outputs ?? {}, product.select.value)) &&
        (!blocked.select.value || row.unit.last_bottleneck === blocked.select.value));
      for (const select of [market.select, product.select, blocked.select]) select.addEventListener("change", () => {
        marketFilter = market.select.value;
        productFilter = product.select.value;
        bottleneckFilter = blocked.select.value;
        table.refresh();
      });
      content.append(section("生产单位", filter, table.root));
      if (productIds.length) {
        const result = text("div");
        const capacity = choices("产能商品", productIds.map(id => [id, goods.name(id)]), priceGood);
        let request = 0;
        const refresh = () => {
          const active = revision;
          const serial = ++request;
          const id = capacity.select.value;
          result.replaceChildren(text("p", "正在读取产能…", "empty"));
          void client.call<CapacityReport>("query_capacity", { branch: client.branch, node_hash: current.node.node_hash,
            country_id: view.country_id, good_id: id }).then(report => {
            if (active !== revision || serial !== request || !result.isConnected) return;
            result.replaceChildren(comparison(goods.name(id), [
              { label: "装机", segments: [report.installed] }, { label: "现行合同", segments: [report.mobilization.contracted_local] },
              { label: "授权即时调拨", segments: [report.mobilization.authorized_immediate] },
              { label: "转产后", segments: [report.mobilization.after_conversion] }, { label: "当期实产", segments: [0, report.actual] },
            ], goods.unit(id)));
          }).catch(error => { if (active === revision && serial === request) result.textContent = String(error.message); });
        };
        const group = text("div", "", "economy-filters");
        group.append(capacity.wrapper, action("查询产能", refresh));
        content.append(section("产能口径", group, result));
        refresh();
      }
    }

    if (selectedSection === "markets") {
      const quotes = view.goods.filter(good => markets.some(market => market.prices?.[good.id] !== undefined));
      const selector = choices("商品", quotes.map(good => [good.id, good.name]), priceGood || "steel");
      const chart = text("div");
      selector.select.addEventListener("change", drawChart);
      function drawChart() {
        priceGood = selector.select.value;
        chart.replaceChildren(marketPriceChart(view, priceGood, goods.name(priceGood) + " · 跨区对比", chooseNode));
      }
      drawChart();
      const matrix = dataTable([
        { label: "市场区", value: row => row.name }, { label: "币种", value: row => row.currency },
        ...quotes.map(good => {
          const comparable = (row: EconomyMarket) => view.monetary ? row.reference_prices[good.id] : row.prices?.[good.id];
          const values = markets.map(comparable).filter((value): value is number => value !== undefined);
          const low = Math.min(...values);
          const high = Math.max(...values);
          return { label: good.name, value: (row: EconomyMarket) => row.prices?.[good.id], numeric: true,
            heat(row: EconomyMarket) {
              const price = comparable(row);
              return price === undefined ? undefined : high === low ? .5 : (price - low) / (high - low);
            } };
        }),
      ], markets, { select: row => navigation.market(row.id) });
      content.append(section("市场区价格", selector.wrapper, chart, matrix.root));
    }

    if (selectedSection === "accounts") {
      const filter = choices("账户类型", [["", "全部账户"], ...Object.entries(kinds)], accountFilter);
      const ledger = dataTable([
        { label: "账户", value: row => row.name }, { label: "类型", value: row => kinds[row.kind] },
        { label: "币种", value: row => row.currency }, { label: "现金", value: row => row.cash, numeric: true },
        { label: "存款", value: row => row.deposits, numeric: true }, { label: "借款", value: row => row.loans, numeric: true },
        { label: "库存价值", value: row => indicator(row.statement?.inventory_value), numeric: true },
        { label: "净值", value: row => indicator(row.statement?.net_worth), numeric: true },
      ], accounts, { search: "搜索账户", select: row => open("account", row.id),
        filter: row => !filter.select.value || row.kind === filter.select.value });
      filter.select.addEventListener("change", () => { accountFilter = filter.select.value; ledger.refresh(); });
      content.append(line("现金与主权债务", [["cash", "现金"], ["public_debt", "主权债务"]], money),
        section("本国账户", filter.wrapper, ledger.root));
      if (view.monetary) content.append(section("货币与汇率", dataTable([
        { label: "币种", value: row => row[0] }, { label: "折算 " + view.monetary.reference, value: row => row[1].rate, numeric: true, format: precise.format },
        { label: "生效日期", value: row => row[1].effective_date }, { label: "来源", value: row => row[1].source },
      ], Object.entries(view.monetary.rates)).root));
      const { external } = view;
      if (external.fx_book) content.append(section("月末外汇订单", dataTable([
        { label: "币种", value: row => row[0] }, { label: "有资买入", value: row => row[1].demand, numeric: true },
        { label: "私人实卖", value: row => row[1].private_sales, numeric: true }, { label: "合计卖盘", value: row => row[1].supply, numeric: true },
        { label: "状态", value: row => row[1].thin ? "薄市" : "有双边订单" },
      ], Object.entries(external.fx_book)).root));
      if (external.external_cash_flows?.length) content.append(section("跨境现金流", dataTable([
        { label: "币种", value: row => row.currency }, { label: "实收", value: row => row.inflows, numeric: true },
        { label: "实付", value: row => row.outflows, numeric: true }, { label: "净额", value: row => row.inflows - row.outflows, numeric: true },
      ], external.external_cash_flows).root));
      const groups = new Map<string, NonNullable<typeof external.settlements>[number][]>();
      for (const row of external.settlements ?? []) {
        if (!row.payments.some(payment => payment.conversions.length)) continue;
        const partner = countryName(row.from_country === view.country_id ? row.to_country : row.from_country);
        const key = (row.from_country === view.country_id ? "出口至 " : "进口自 ") + partner + " · " + goods.name(row.good_id);
        const entries = groups.get(key) ?? [];
        entries.push(row);
        groups.set(key, entries);
      }
      if (groups.size) content.append(section("按商品与伙伴的跨币结算", ...[...groups].map(([label, rows]) => {
        const group = text("details", "", "trade-group");
        group.append(text("summary", `${label} · ${rows.length} 批 · ${goods.qty(rows[0]!.good_id, rows.reduce((sum, row) => sum + row.qty, 0))}`),
          dataTable([
            { label: "批次", value: row => row.id }, { label: "结算用途", value: row => row.payment.category },
            { label: "付款", value: row => display(row.payment.paid, row.payment.payer_currency) },
            { label: "收款", value: row => display(row.payment.received, row.payment.recipient_currency) },
          ], rows.flatMap(row => row.payments.map(payment => ({ id: row.batch_id, payment })))).root);
        return group;
      })));
      if (external.trade_constraints?.length) content.append(section("交易受限", dataTable([
        { label: "市场区", value: row => row.market }, { label: "商品", value: row => goods.name(row.good_id) },
        { label: "原因", value: row => restrictions[row.reason] ?? row.reason },
      ], external.trade_constraints).root));
    }

    function renderDrawer() {
      inspector?.replaceChildren();
      if (!selectedEntity || !inspector) return;
      const [kind, ...parts] = selectedEntity.split(":");
      const id = parts.join(":");
      const unit = kind === "unit" ? units.find(row => row.unit.id === id) : undefined;
      const bank = kind === "bank" ? banks.find(row => row.id === id) : undefined;
      const account = kind === "account" ? accounts.find(row => row.id === id) : undefined;
      const detail = unit ? unitDetail(unit, goods) : bank ? bankDetail(bank) : account ? accountDetail(account) :
        text("p", "此节点没有该实体的可见记录。", "empty");
      if (bank) detail.prepend(trend("该行存贷利率", dates, [
        { label: "存款", values: series.map(point => point.bank_rates[bank.id] ? point.bank_rates[bank.id]!.deposit * 100 : null) },
        { label: "贷款", values: series.map(point => point.bank_rates[bank.id] ? point.bank_rates[bank.id]!.loan * 100 : null) },
      ], "%", chooseNode));
      inspector.append(entityDrawer(unit?.unit.name ?? bank?.name ?? account?.name ?? id, detail, () => navigation.entity(null)));
    }
    showEntity = renderDrawer;
    renderDrawer();
  }

  let showEntity = () => {};
  return {
    open(country: string, node: string, page: EconomySection, entity: string | null) {
      const next = country + "/" + node;
      const recenter = selectedSection !== page;
      selectedSection = page;
      selectedEntity = entity;
      if (key === next) {
        if (recenter) render();
        else showEntity();
        return;
      }
      if (data && data.country_id !== country) marketFilter = productFilter = bottleneckFilter = accountFilter = "";
      key = next;
      data = undefined;
      const current = ++revision;
      root.replaceChildren(text("p", "正在读取国家经济…", "empty"));
      void client.call<CountryEconomyView>("query_country_economy", { branch: client.branch, node_hash: node, country_id: country }).then(result => {
        if (current !== revision) return;
        data = result;
        render();
      }).catch(error => {
        if (current !== revision) return;
        key = "";
        root.replaceChildren(text("p", error instanceof Error ? error.message : "经济数据读取失败。", "empty"));
      });
    },
    close() { revision++; key = ""; data = undefined; root.replaceChildren(); },
  };
}
