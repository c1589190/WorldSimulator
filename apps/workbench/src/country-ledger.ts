import type { CapacityReport } from "@worldsim/core";
import type { WorkbenchLedger } from "@worldsim/runtime";
import { amount, text } from "./atlas-windows.js";
import { action, grid, options } from "./political-forms.js";
import type { RuntimeClient } from "./runtime-client.js";

const columns = [
  ["cash", "现金"], ["inventory_value", "库存价值"], ["loans_payable", "借款余额"], ["wage_income", "工资收入"],
  ["operating_income", "经营收入"], ["claim_income", "索取收入"], ["net_worth", "净值"],
] as const;

export function mountCountryLedger(root: HTMLElement, client: RuntimeClient) {
  let key = "";
  let revision = 0;

  function show(country: string, node: string, ledger: WorkbenchLedger) {
    const detail = text("p", ledger.currency ? `金额以 ${ledger.currency} 计` : "记账币种未登记", "country-muted");
    const accounts = ledger.rows.flatMap(row => {
      if (typeof row.actor_id !== "string" || ledger.actors[row.actor_id]?.country_id !== country) return [];
      return [[ledger.actors[row.actor_id]!.name, ...columns.map(([id]) =>
        typeof row[id] === "number" ? amount.format(row[id] as number) : "—")]];
    });
    root.replaceChildren(text("h3", "本国账簿"), detail,
      accounts.length ? grid(["账户", ...columns.map(([, label]) => label)], accounts) : text("p", "此节点暂无本国可见账表。"));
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
          ["转产后", amount.format(data.mobilization.after_conversion)], ["当季实产", amount.format(data.actual)],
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
