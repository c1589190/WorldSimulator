import type { CapacityReport } from "@worldsim/core";
import type { WorkbenchLedger } from "@worldsim/runtime";
import { amount, text } from "./atlas-windows.js";
import { action, grid, options } from "./political-forms.js";
import type { RuntimeClient } from "./runtime-client.js";

const exchangeQuote = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 6 });

const restrictions: Record<string, string> = {
  no_effective_demand: "无有效需求", passage_or_capacity: "通行或运力约束", price_or_priority: "价格或优先级",
  fx_liquidity: "清算外汇不足", buyer_budget: "买家预算不足", missing_quote: "缺少汇率报价",
};

const columns = [
  ["cash", "现金"], ["inventory_value", "库存价值"], ["loans_payable", "借款余额"], ["wage_income", "工资收入"],
  ["operating_income", "经营收入"], ["claim_income", "索取收入"], ["net_worth", "净值"],
] as const;

export function mountCountryLedger(root: HTMLElement, client: RuntimeClient) {
  let key = "";
  let revision = 0;

  function show(country: string, node: string, ledger: WorkbenchLedger) {
    const currency = ledger.currencies_by_country?.[country]?.join("、") ?? ledger.currency;
    const detail = text("p", currency ? `金额以 ${currency} 计` : "记账币种未登记", "country-muted");
    const entries = ledger.economy_month === undefined ? columns : [...columns, ["inventory_cost", "库存成本"] as const];
    const accounts = ledger.rows.flatMap(row => {
      if (typeof row.actor_id !== "string" || ledger.actors[row.actor_id]?.country_id !== country) return [];
      return [[ledger.actors[row.actor_id]!.name, ...(ledger.monetary ? [String(row.currency ?? "—")] : []), ...entries.map(([id]) =>
        typeof row[id] === "number" ? amount.format(row[id] as number) : "—")]];
    });
    root.replaceChildren(text("h3", "本国账簿"), detail,
      accounts.length ? grid(["账户", ...(ledger.monetary ? ["币种"] : []), ...entries.map(([, label]) => label)], accounts) : text("p", "此节点暂无本国可见账表。"));
    const industries = (ledger.industries ?? []).filter(row => row.country_id === country);
    if (industries.length) root.append(text("h3", "行业总账"),
      grid(["市场区", "产业", "经营账户", "币种", "现金", "存款", "借款", "装机规模", "开工规模", "在建产能", "实付工资", "经营实收", "控制集中度"],
        industries.map(row => [row.market, row.industry, row.name, row.currency, ...[
          row.cash, row.deposits, row.loans, row.installed, row.running, row.building, row.wages, row.revenue,
        ].map(value => amount.format(value)), exchangeQuote.format(row.concentration)])));
    const batches = industries.flatMap(row => row.batches.map(batch => [row.market, row.industry, batch.owner,
      batch.phase === "building" ? "在建" : "投产", row.currency, ...[batch.capacity, batch.cash, batch.debt].map(value => amount.format(value)),
      batch.required_hours === undefined ? "—" : `${amount.format(batch.completed_hours ?? 0)} / ${amount.format(batch.required_hours)}`]));
    if (batches.length) root.append(text("h3", "产能批次"), grid(["市场区", "产业", "产权方", "状态", "币种", "产能", "可用于偿债现金", "债务", "施工工时"], batches));
    if (ledger.monetary) {
      const reference = ledger.monetary.reference;
      root.append(text("h3", "货币与汇率"),
        grid(["币种", "每单位折算 " + reference, "生效日期", "来源"], Object.entries(ledger.monetary.rates).map(([code, quote]) =>
          [code, exchangeQuote.format(quote.rate), quote.effective_date, quote.source])));
      if (ledger.monetary.reporting_currency) root.append(text("p", `报表折算币 ${ledger.monetary.reporting_currency}`, "country-muted"));
      const foreignExchange = Object.entries(ledger.fx_book ?? {});
      if (foreignExchange.length) root.append(text("h3", "月末外汇订单"), grid(["币种", "有资买入", "私人实卖", "合计卖盘", "重报价"],
        foreignExchange.map(([code, row]) => [code, amount.format(row.demand), amount.format(row.private_sales ?? 0),
          amount.format(row.supply), row.thin ? "薄市" : "有双边订单"])));
      const investments = (ledger.equity_flows ?? []).filter(row => row.from === country || row.to === country);
      if (investments.length) root.append(text("h3", "当季跨境实业出资"), grid(["方向", "目的市场区", "产业", "原币出资"],
        investments.map(row => [row.from === country ? "流出" : "流入", row.market, row.industry,
          `${amount.format(row.equity)} ${row.currency}`])));
      const flows = (ledger.external_cash_flows ?? []).filter(row => row.country_id === country);
      if (flows.length) root.append(text("h3", "当季跨境现金流"), grid(["原币", "实收", "实付", "净额"],
        flows.map(row => [row.currency, amount.format(row.inflows), amount.format(row.outflows), amount.format(row.inflows - row.outflows)])));
      const goods = new Map(ledger.goods.map(good => [good.id, good.name]));
      const settlements = (ledger.settlements ?? []).filter(row => [row.from_country, row.to_country].includes(country));
      if (settlements.length) {
        root.append(text("h3", "当期跨币支付"),
          grid(["批次", "商品", "结算用途", "合同金额", "付款", "收款"], settlements.flatMap(row =>
            row.payments.filter(payment => payment.conversions.length).map(payment =>
              [row.batch_id, goods.get(row.good_id) ?? row.good_id, ({ market_trade: "货款", freight: "运费", tariff: "关税" })[payment.category as "market_trade"] ?? payment.category,
                amount.format(payment.invoice_amount) + " " + payment.invoice_currency,
                amount.format(payment.paid) + " " + payment.payer_currency,
                amount.format(payment.received) + " " + payment.recipient_currency]))));
      }
      const constraints = (ledger.trade_constraints ?? []).filter(row => row.country_id === country);
      if (constraints.length) root.append(text("h3", "交易受限"), grid(["市场区", "商品", "原因"],
        constraints.map(row => [row.market, goods.get(row.good_id) ?? row.good_id, restrictions[row.reason] ?? row.reason])));
    }
    if (!ledger.countries.includes(country) || !ledger.goods.length) return;
    const selector = options("商品", ledger.goods.map(good => [good.id, good.name]));
    const result = text("div");
    result.setAttribute("aria-live", "polite");
    let query = 0;
    const button = action("查询产能", () => {
      const current = revision;
      const request = ++query;
      const good = selector.select.value;
      result.replaceChildren(text("p", "正在读取产能…"));
      void client.call<CapacityReport>("query_capacity", { branch: client.branch, node_hash: node,
        country_id: country, good_id: good }).then(data => {
        if (current !== revision || query !== request || selector.select.value !== good) return;
        const unit = ledger.goods.find(item => item.id === good)?.unit;
        result.replaceChildren(grid(["产能口径", unit ? "数量（" + unit + "）" : "数量"], [
          ["装机", amount.format(data.installed)], ["现行合同", amount.format(data.mobilization.contracted_local)],
          ["授权即时调拨", amount.format(data.mobilization.authorized_immediate)],
          ["转产后", amount.format(data.mobilization.after_conversion)],
          [ledger.economy_month === undefined ? "当季实产" : "最近月实产", amount.format(data.actual)],
        ]));
      }).catch(error => {
        if (current === revision && query === request) result.textContent = error instanceof Error ? error.message : "产能读取失败。";
      });
    });
    selector.select.addEventListener("change", () => { query++; result.replaceChildren(); });
    const filters = text("div", "", "country-actions");
    filters.append(selector.box, button);
    root.append(text("h3", "产能"), filters, result);
  }

  return {
    open(country: string, node: string) {
      const next = country + "/" + node;
      if (key === next) return;
      key = next;
      const current = ++revision;
      root.replaceChildren(text("p", "正在读取本国账簿…", "country-muted"));
      void client.call<WorkbenchLedger>("query_ledger", { branch: client.branch, node_hash: node }).then(ledger => {
        if (current === revision) show(country, node, ledger);
      }).catch(error => {
        if (current !== revision) return;
        key = "";
        root.replaceChildren(text("p", error instanceof Error ? error.message : "账簿读取失败。"));
      });
    },
    close() { revision++; key = ""; root.replaceChildren(); },
  };
}
