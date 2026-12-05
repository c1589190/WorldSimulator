import type { AtlasTimeline, PopulationRow, PopulationView } from "@worldsim/runtime";
import { amount, showFields, text } from "./atlas-windows.js";
import type { RuntimeClient } from "./runtime-client.js";

const integer = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 0 });
const percent = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 1 });
const signed = new Intl.NumberFormat("zh-CN", { signDisplay: "exceptZero", maximumFractionDigits: 1 });

function movement(current: number | null, previous: number | null | undefined, multiplier = 1, unit = "") {
  if (current === null || previous == null) return null;
  const change = (current - previous) * multiplier;
  return Math.abs(change) >= 0.05 ? signed.format(change) + unit : null;
}

function cell(value: string, delta?: string | null) {
  const node = text("td", value);
  if (delta) node.append(text("small", delta, "population-delta"));
  return node;
}

function detail(panel: HTMLElement, row: PopulationRow) {
  const money = (value: number | undefined) => value === undefined ? "—" :
    [amount.format(value), row.currency].filter(Boolean).join(" ");
  const people = (value: number | null) => value === null ? "—" : integer.format(value) + " 人";
  showFields(panel, row.name, [
    ["市场区", row.market], ["阶级", row.economic_class ?? "开局待结算"], ["阶层", row.stratum ?? "—"],
    ["未成年", people(row.youth)], ["适龄劳动力", people(row.working_age)], ["老年及失能", people(row.elderly_disabled)],
    ["试局内就业", people(row.employed)], ["现役", people(row.military)],
    ["工资", money(row.income?.wage_income)], ["经营收入", money(row.income?.operating_income)],
    ["资产及契约收入", money(row.income?.claim_income)], ["现金", money(row.cash)],
    ["口粮满足率", row.subsistence === null ? "—" : percent.format(row.subsistence)],
    ["现金维持期", row.cash_endurance === null ? "—" : amount.format(row.cash_endurance) + " 季"],
  ]);
  if (row.work.length) {
    panel.append(text("h4", "关联用工"), ...row.work.map(work => text("p", row.income
      ? `${work.activity} · 核准 ${integer.format(work.approved)} 人 · 实作 ${amount.format(work.hours)} 模型工时`
      : `${work.activity} · 计划 ${integer.format(work.requested)} 人`, "empty")));
  }
}

export function mountCountryPopulation(root: HTMLElement, client: RuntimeClient, choose: (hash: string) => void) {
  let selected = "";

  async function open(country: string, hash: string, nodes: AtlasTimeline["nodes"], isCurrent: () => boolean) {
    const selector = text("select");
    selector.setAttribute("aria-label", "人口时间节点");
    selector.append(...nodes.map(node => new Option(node.sim_date + " · 第 " + node.tick + " 期", node.node_hash)));
    selector.value = hash;
    selector.addEventListener("change", () => { if (selector.value) choose(selector.value); });
    const selectLabel = text("label", "时间节点");
    selectLabel.append(selector);
    const bar = text("div", "", "country-actions population-controls");
    bar.append(selectLabel);
    const body = text("div");
    body.append(text("p", "正在读取人口数据…", "empty"));
    root.replaceChildren(bar, body);
    try {
      const data = await client.call<PopulationView>("query_population", { branch: client.branch, country_id: country, node_hash: hash });
      if (!isCurrent()) return;
      const rows = data.rows;
      if (!rows.length) {
        body.replaceChildren(text("p", "此节点没有当前视角可查看的居民组。", "empty"));
        return;
      }
      const previous = new Map(data.previous?.rows.map(row => [row.id, row]));
      const byMarket = new Map<string, PopulationRow[]>();
      for (const row of rows) {
        const group = byMarket.get(row.market_zone_id) ?? [];
        group.push(row);
        byMarket.set(row.market_zone_id, group);
      }
      const population = rows.reduce((sum, row) => sum + row.population, 0);
      const summary = text("div", "", "country-stats");
      for (const [label, value] of [["总人口", integer.format(population) + " 人"], ["人口组", String(rows.length)]]) {
        const stat = text("div", "", "country-stat");
        stat.append(text("span", label), text("strong", value));
        summary.append(stat);
      }
      const buttons = new Map<string, HTMLButtonElement>();
      const inspector = text("section", "", "country-force-details population-details");
      const activate = (row: PopulationRow) => {
        selected = row.id;
        for (const [id, button] of buttons) button.setAttribute("aria-pressed", String(id === selected));
        detail(inspector, row);
      };
      const sections = [...byMarket.values()].map(group => {
        const section = text("section", "", "population-market");
        section.append(text("h3", group[0]!.market));
        const table = text("table", "", "population-table");
        const header = table.createTHead().insertRow();
        for (const name of ["人口组", "人数", "当季收入", "期末现金", "口粮满足率"]) header.append(text("th", name));
        const tableBody = table.createTBody();
        for (const row of group) {
          const old = previous.get(row.id);
          const income = row.income ? row.income.claim_income + row.income.operating_income + row.income.wage_income : null;
          const oldIncome = old?.income ? old.income.claim_income + old.income.operating_income + old.income.wage_income : null;
          const money = (value: number) => [amount.format(value), row.currency].filter(Boolean).join(" ");
          const line = tableBody.insertRow();
          const name = text("th");
          name.scope = "row";
          const button = text("button", row.name, "population-group");
          button.type = "button";
          button.addEventListener("click", () => { activate(row); inspector.scrollIntoView({ block: "nearest" }); });
          buttons.set(row.id, button);
          name.append(button);
          line.append(name, cell(integer.format(row.population), movement(row.population, old?.population, 1, " 人")),
            cell(income === null ? "—" : money(income), movement(income, oldIncome)),
            cell(money(row.cash), movement(row.cash, old?.cash)),
            cell(row.subsistence === null ? "—" : percent.format(row.subsistence), movement(row.subsistence, old?.subsistence, 100, " 个百分点")));
        }
        const scroll = text("div", "", "table-wrap");
        scroll.append(table);
        section.append(scroll);
        return section;
      });
      const notices = [...new Set(rows.flatMap(row => row.source ? [row.source] : []))];
      if (data.previous) notices.unshift("变动值与 " + data.previous.date + " 节点相比。");
      body.replaceChildren(summary, ...notices.map(note => text("p", note, "empty")), ...sections, inspector);
      activate(rows.find(row => row.id === selected) ?? rows[0]!);
    } catch (error) {
      if (isCurrent()) body.replaceChildren(text("p", error instanceof Error ? error.message : "人口数据读取失败。", "empty"));
    }
  }
  return { open };
}
