import { action, element } from "./political-forms.js";

export interface SeatDot {
  id: string;
  group: string;
  label: string;
  detail?: string;
  state?: string;
}

export interface SeatGroup {
  id: string;
  label: string;
  color: string;
}

export function partyColors(ids: Iterable<string>): ReadonlyMap<string, string> {
  return new Map([...new Set(ids)].sort().map((id, index) => {
    const hue = Math.round((15 + index * 137.508) % 360);
    return [id, `hsl(${hue} 54% ${index % 3 === 1 ? 68 : 61}%)`];
  }));
}

export function semicircle(count: number) {
  const rows = Math.max(1, Math.round(Math.sqrt(count / 6)));
  const radii = Array.from({ length: rows }, (_, index) => rows === 1 ? 39 : 18 + (30 * index) / (rows - 1));
  const combined = radii.reduce((total, radius) => total + radius, 0);
  let span = 0;
  let allocated = 0;
  const positions = radii.flatMap(radius => {
    span += radius;
    const cumulative = Math.round(count * span / combined);
    const capacity = cumulative - allocated;
    allocated = cumulative;
    return Array.from({ length: capacity }, (_, index) => {
      const angle = Math.PI * (index + .5) / capacity;
      return { x: 50 - radius * Math.cos(angle), y: 97 - 1.92 * radius * Math.sin(angle), angle, radius };
    });
  });
  positions.sort((a, b) => a.angle - b.angle || a.radius - b.radius);
  return positions;
}

export function seatChart(
  dots: readonly SeatDot[], groups: readonly SeatGroup[], center: readonly [string, string], initialGroup: string,
  selectGroup: (id: string) => void,
) {
  const root = element("div", "", "seat-chart");
  const drawing = element("div", "", "seat-chart-drawing");
  drawing.setAttribute("role", "group");
  drawing.setAttribute("aria-label", "半圆议席盘 · " + center.join(" · "));
  drawing.style.setProperty("--seat-size", String(Math.max(1.08, Math.min(3.4, 31 / Math.sqrt(Math.max(dots.length, 1))))) + "%");
  const groupsById = new Map(groups.map(group => [group.id, group]));
  const ordered = groups.flatMap(group => dots.filter(dot => dot.group === group.id));
  const summary = element("div", "", "seat-chart-center");
  summary.append(element("strong", center[0]), element("span", center[1]));
  const inspector = element("p", "", "seat-chart-inspector");
  inspector.setAttribute("aria-live", "polite");
  const legend = element("div", "", "seat-chart-legend");
  legend.setAttribute("role", "group");
  legend.setAttribute("aria-label", "筛选议席");
  const marks: { button: HTMLButtonElement; dot: SeatDot }[] = [];
  const keys = new Map<string, HTMLButtonElement>();
  let groupId = initialGroup;
  let activeSeat: string | undefined;
  const counts = new Map<string, number>();

  function paint() {
    for (const { button, dot } of marks) {
      button.classList.toggle("seat-dimmed", Boolean(groupId && groupId !== dot.group));
      button.classList.toggle("seat-chosen", dot.id === activeSeat);
    }
    for (const [id, button] of keys) button.setAttribute("aria-pressed", String(id === groupId));
  }

  for (const [index, position] of semicircle(ordered.length).entries()) {
    const dot = ordered[index]!;
    const button = action("", () => {
      activeSeat = dot.id === activeSeat ? undefined : dot.id;
      inspector.textContent = activeSeat ? [dot.label, dot.detail].filter(Boolean).join(" · ") : "";
      paint();
    }, "seat-chart-dot");
    button.tabIndex = -1;
    button.title = button.ariaLabel = dot.label;
    button.style.setProperty("--seat-x", position.x + "%");
    button.style.setProperty("--seat-y", position.y + "%");
    button.style.setProperty("--seat-color", groupsById.get(dot.group)!.color);
    button.dataset.seat = dot.id;
    if (dot.state) button.dataset.state = dot.state;
    counts.set(dot.group, (counts.get(dot.group) ?? 0) + 1);
    drawing.append(button);
    marks.push({ button, dot });
  }
  drawing.append(summary);
  for (const group of groups) {
    const count = counts.get(group.id) ?? 0;
    if (!count) continue;
    const button = action("", () => {
      groupId = groupId === group.id ? "" : group.id;
      paint();
      selectGroup(groupId);
    });
    const swatch = element("span", "", "seat-swatch");
    swatch.style.setProperty("--seat-color", group.color);
    swatch.setAttribute("aria-hidden", "true");
    button.append(swatch, document.createTextNode(group.label + " " + count));
    legend.append(button);
    keys.set(group.id, button);
  }
  const all = action("全院", () => { groupId = ""; paint(); selectGroup(""); });
  legend.prepend(all);
  keys.set("", all);
  paint();
  root.append(drawing, legend, inspector);
  return root;
}
