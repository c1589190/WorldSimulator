import { text } from "./atlas-windows.js";

const palette = ["#e5bf75", "#81cabb", "#a7b4e9", "#ec9b92", "#bcc67d", "#7fb5dd"];
const compact = new Intl.NumberFormat("zh-CN", { notation: "compact", maximumFractionDigits: 2 });
const exact = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 6 });
type Track = { label: string; values: readonly (number | null | undefined)[] };

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attributes: Readonly<Record<string, string | number>>) {
  const item = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attributes)) item.setAttribute(key, String(value));
  return item;
}

export function trend(title: string, dates: readonly string[], tracks: readonly Track[], unit = "", select?: (index: number) => void) {
  const selected = dates.length - 1;
  const figure = text("figure", "", "economy-chart");
  figure.append(text("figcaption", title + (unit ? " · " + unit : "")));
  const values = tracks.flatMap(track => track.values.filter((value): value is number => value != null && Number.isFinite(value)));
  if (dates.length < 2 || !values.length) {
    figure.append(text("p", dates.length < 2 ? "暂无历史变动序列" : "此范围暂无可绘制数据", "empty"));
    return figure;
  }
  const width = 520, height = 188, left = 66, right = 495, top = 17, bottom = 151;
  const minimum = Math.min(...values);
  const maximum = Math.max(...values);
  const padding = (maximum - minimum) * .1 || Math.abs(maximum) * .12 || 1;
  const low = minimum - padding;
  const span = maximum + padding - low;
  const x = (i: number) => left + i * (right - left) / (dates.length - 1);
  const y = (value: number) => bottom - (value - low) * (bottom - top) / span;
  const graph = svg("svg", { viewBox: `0 0 ${width} ${height}`, role: "img", "aria-label": title });
  for (let i = 0; i < 5; i++) {
    const value = low + span * i / 4;
    const at = y(value);
    graph.append(svg("line", { x1: left, x2: right, y1: at, y2: at, class: "chart-grid" }));
    const tick = svg("text", { x: left - 8, y: at + 4, "text-anchor": "end" });
    tick.textContent = compact.format(value);
    graph.append(tick);
  }
  if (selected >= 0 && selected < dates.length) {
    graph.append(svg("line", { x1: x(selected), x2: x(selected), y1: top, y2: bottom, class: "chart-cursor" }));
  }
  const shown = new Set([0, Math.floor((dates.length - 1) / 2), dates.length - 1]);
  for (const i of shown) {
    const date = svg("text", { x: x(i), y: bottom + 20, "text-anchor": i === 0 ? "start" : i === dates.length - 1 ? "end" : "middle" });
    date.textContent = dates[i]!;
    graph.append(date);
  }
  const legend = text("ul", "", "chart-legend");
  tracks.forEach(({ label, values }, track) => {
    const color = palette[track % palette.length]!;
    let path = "";
    let connected = false;
    values.forEach((value, i) => {
      if (value == null || !Number.isFinite(value)) { connected = false; return; }
      path += `${connected ? "L" : "M"}${x(i)},${y(value)} `;
      connected = true;
    });
    if (tracks.length === 1 && values.every(value => value != null && Number.isFinite(value))) {
      graph.append(svg("path", { d: path + `L${x(values.length - 1)},${bottom} L${x(0)},${bottom} Z`,
        fill: color, opacity: .13 }));
    }
    graph.append(svg("path", { d: path, fill: "none", stroke: color, "stroke-width": 2.2, "stroke-linejoin": "round" }));
    values.forEach((value, i) => {
      if (value == null || !Number.isFinite(value)) return;
      const mark = svg("circle", { cx: x(i), cy: y(value), r: selected === i ? 4 : 2.4, fill: color });
      const tip = svg("title", {});
      tip.textContent = `${dates[i]} · ${label} ${exact.format(value)}${unit ? " " + unit : ""}`;
      mark.append(tip);
      if (select && track === 0) {
        mark.classList.add("chart-point");
        mark.setAttribute("role", "button");
        mark.setAttribute("tabindex", "0");
        mark.setAttribute("aria-label", tip.textContent);
        mark.addEventListener("click", () => select(i));
        mark.addEventListener("keydown", event => {
          if (event.key === "Enter" || event.key === " ") { event.preventDefault(); select(i); }
        });
      }
      graph.append(mark);
    });
    const item = text("li");
    const swatch = text("i");
    swatch.style.backgroundColor = color;
    item.append(swatch, text("span", label));
    legend.append(item);
  });
  figure.append(graph, legend);
  return figure;
}

export function sparkline(values: readonly (number | null)[], name: string) {
  const graph = svg("svg", { viewBox: "0 0 96 25", class: "sparkline", role: "img", "aria-label": name });
  const points = values.filter((value): value is number => value !== null);
  if (points.length < 2) return graph;
  const low = Math.min(...points), high = Math.max(...points);
  let connected = false;
  let path = "";
  values.forEach((value, i) => {
    if (value === null) { connected = false; return; }
    path += `${connected ? "L" : "M"}${3 + 90 * i / (values.length - 1)},${high === low ? 12 : 22 - 19 * (value - low) / (high - low)} `;
    connected = true;
  });
  graph.append(svg("path", { d: path, stroke: palette[1]!, fill: "none", "stroke-width": 2 }));
  return graph;
}

export function comparison(title: string, rows: readonly { label: string; segments: readonly number[] }[], unit = "") {
  const figure = text("figure", "", "economy-chart comparison");
  figure.append(text("figcaption", title));
  const largest = Math.max(0, ...rows.map(row => row.segments.reduce((a, b) => a + Math.max(0, b), 0)));
  for (const { label, segments } of rows) {
    const row = text("div", "", "comparison-row");
    const total = segments.reduce((a, b) => a + b, 0);
    const bar = svg("svg", { viewBox: "0 0 200 10", preserveAspectRatio: "none", "aria-hidden": "true" });
    let x = 0;
    for (const [index, value] of segments.entries()) {
      const width = largest > 0 ? 200 * Math.max(0, value) / largest : 0;
      bar.append(svg("rect", { x, y: 0, width, height: 10, fill: palette[index % palette.length]! }));
      x += width;
    }
    row.append(text("span", label), bar, text("strong", exact.format(total) + (unit ? " " + unit : "")));
    figure.append(row);
  }
  return figure;
}

export function fiscalBalance(tax: number, spending: number, currency: string) {
  return comparison("财政收支", [{ label: "税收", segments: [tax, 0] }, { label: "支出", segments: [0, spending] }], currency);
}
