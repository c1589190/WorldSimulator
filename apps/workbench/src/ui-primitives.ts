import { action, amount, text } from "./atlas-windows.js";

export const percent = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 2 });
export const precise = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 5 });
const signed = new Intl.NumberFormat("zh-CN", { signDisplay: "exceptZero", maximumFractionDigits: 2 });

export function display(value: number | null | undefined, unit = ""): string {
  return value == null ? "—" : amount.format(value) + (unit ? " " + unit : "");
}
export function rate(value: number | null | undefined): string {
  return value == null ? "—" : percent.format(value);
}

export function kpi(label: string, value: number | null, previous: number | null | undefined, unit = "", isRate = false) {
  const card = text("div", "", "econ-kpi");
  card.append(text("span", label), text("strong", isRate ? rate(value) : display(value, unit)));
  if (value !== null && previous != null) {
    const change = value - previous;
    const movement = text("small", signed.format(change * (isRate ? 100 : 1)) +
      (isRate ? " 个百分点" : unit ? " " + unit : "") + " 较上期");
    movement.dataset.change = change > 0 ? "up" : change < 0 ? "down" : "flat";
    card.append(movement);
  }
  return card;
}

type Cell = string | number | null | undefined;
export interface Column<Row> {
  label: string;
  value: (row: Row) => Cell;
  numeric?: boolean;
  format?: (value: number) => string;
  heat?: (row: Row) => number | undefined;
}
interface TableOptions<Row> {
  search?: string;
  select?: (row: Row) => void;
  filter?: (row: Row) => boolean;
}

export function dataTable<Row>(columns: readonly Column<Row>[], rows: readonly Row[], options: TableOptions<Row> = {}) {
  const root = text("div", "", "data-table");
  if (!rows.length) {
    root.append(text("p", "此节点暂无可见记录。", "empty"));
    return { root, refresh() {} };
  }
  const scroller = text("div", "", columns.length > 8 ? "data-table-x data-table-wide" : "data-table-x");
  const table = text("table");
  const head = text("thead");
  const headings = text("tr");
  const body = text("tbody");
  const collator = new Intl.Collator("zh-CN", { numeric: true });
  let sorting = -1;
  let direction = 1;
  let input: HTMLInputElement | undefined;
  const entries = rows.map(row => ({ row, cells: columns.map(column => column.value(row)) }));
  const empty = text("p", "没有符合条件的记录。", "empty");

  function refresh() {
    const needle = input?.value.trim().toLocaleLowerCase();
    const items = entries.filter(({ row, cells }) => (!options.filter || options.filter(row)) &&
      (!needle || cells.some(cell => String(cell ?? "").toLocaleLowerCase().includes(needle))));
    if (sorting >= 0) items.sort((a, b) => {
      const left = a.cells[sorting];
      const right = b.cells[sorting];
      if (left == null) return right == null ? 0 : 1;
      if (right == null) return -1;
      return direction * (typeof left === "number" && typeof right === "number" ? left - right :
        collator.compare(String(left), String(right)));
    });
    body.replaceChildren(...items.map(({ row, cells }) => {
      const tr = text("tr");
      cells.forEach((value, column) => {
        const spec = columns[column]!;
        const rendered = typeof value === "number" ? (spec.format ?? amount.format)(value) : value ?? "—";
        const td = text("td", "", spec.numeric ? "number" : undefined);
        const intensity = spec.heat?.(row);
        if (intensity !== undefined) td.style.setProperty("--price-heat", String(.05 + intensity * .24));
        if (column === 0 && options.select) td.append(action(String(rendered), () => options.select?.(row), "table-action"));
        else td.textContent = String(rendered);
        tr.append(td);
      });
      return tr;
    }));
    empty.hidden = items.length > 0;
  }

  if (options.search) {
    input = text("input");
    input.type = "search";
    input.placeholder = options.search;
    input.setAttribute("aria-label", options.search);
    input.addEventListener("input", refresh);
    root.append(input);
  }
  columns.forEach((column, index) => {
    const th = text("th", "", column.numeric ? "number" : undefined);
    th.scope = "col";
    const button = action(column.label, () => {
      direction = sorting === index ? -direction : 1;
      sorting = index;
      for (const header of headings.children) header.removeAttribute("aria-sort");
      th.setAttribute("aria-sort", direction > 0 ? "ascending" : "descending");
      refresh();
    }, "table-sort");
    th.append(button);
    headings.append(th);
  });
  head.append(headings);
  table.append(head, body);
  scroller.append(table);
  root.append(scroller, empty);
  refresh();
  return { root, refresh };
}

export function breadcrumb(entries: readonly { label: string; open?: () => void }[]) {
  const nav = text("nav", "", "workbench-breadcrumb");
  nav.setAttribute("aria-label", "当前位置");
  entries.forEach(({ label, open }, index) => {
    if (index) {
      const divider = text("span", "›");
      divider.setAttribute("aria-hidden", "true");
      nav.append(divider);
    }
    if (open) nav.append(action(label, open, "text-action"));
    else {
      const current = text("span", label);
      current.setAttribute("aria-current", "page");
      nav.append(current);
    }
  });
  return nav;
}

export function entityDrawer(title: string, content: HTMLElement, close: () => void) {
  const drawer = text("aside", "", "entity-drawer");
  drawer.setAttribute("aria-label", title);
  drawer.tabIndex = -1;
  const header = text("header");
  const button = action("×", close);
  button.setAttribute("aria-label", "关闭实体详情");
  header.append(text("h3", title), button);
  drawer.append(header, content);
  return drawer;
}

export function section(title: string, ...content: HTMLElement[]) {
  const card = text("section", "", "economy-card");
  card.append(text("h3", title), ...content);
  return card;
}
