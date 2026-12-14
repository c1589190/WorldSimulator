import type { FormationDifference, FormationUnitView } from "@worldsim/runtime";
import { amount, text } from "./atlas-windows.js";

type Row = NonNullable<FormationUnitView["actual"]>["rows"][number];
export const statusLabels = { known: "确认", estimated: "估计", unknown: "未知", "legacy-ambiguous": "旧表待核" };

export function count(row: Row["personnel"]) {
  return row.value === null ? statusLabels[row.status] : (row.status === "estimated" ? "约 " : "") + amount.format(row.value);
}

export const subtotal = (row: Row) => row.totals.personnel_complete ? amount.format(row.totals.personnel) :
  row.totals.personnel ? "已知 " + amount.format(row.totals.personnel) : "未知";

export function detail(title: string, content: HTMLElement) {
  const box = text("details", "", "formation-disclosure");
  box.append(text("summary", title), content);
  return box;
}

const fields: Record<string, string> = {
  parent_id: "上级", node: "节点", document_id: "文档", name: "名称", type: "类别", echelon: "层级",
  personnel: "直属人数", equipment: "直属物资", equipment_evidence: "物资来源", equipment_coverage: "清单覆盖",
  country_id: "所属国", branch: "兵种", headcount: "人数", equipment_stock: "单位库存", province_id: "驻地", date: "日期",
};

function valueText(value: unknown): string {
  if (value === null) return "无";
  if (typeof value !== "object") return String(value);
  if (Array.isArray(value)) return value.map(row => [row.name ?? row.commodity_id, count(row.quantity)].join(" ")).join("、") || "空";
  if ("personnel" in value && "name" in value) return value.name + " · 直属 " + count(value.personnel as Row["personnel"]);
  if ("status" in value) return count(value as Row["personnel"]);
  if ("source" in value) return String(value.source);
  return Object.entries(value).map(([name, n]) => name + " " + String(n)).join("、") || "空";
}

export function formationDifferences(rows: FormationDifference[]) {
  const result = text("ul", "", "formation-diff");
  for (const row of rows) {
    const item = text("li");
    const role = { actual: "实编", ideal: "模板", unit: "单位" }[row.role];
    item.append(text("small", [row.force_id, role, row.node_id, fields[row.field] ?? row.field].filter(Boolean).join(" · ")),
      text("span", valueText(row.before) + " → " + valueText(row.after)));
    if (row.field === "equipment" || row.field === "personnel" || row.field === "node") {
      item.append(detail("核对原始数量和依据", text("pre", JSON.stringify({ 之前: row.before, 之后: row.after }, null, 2))));
    }
    result.append(item);
  }
  return result;
}
