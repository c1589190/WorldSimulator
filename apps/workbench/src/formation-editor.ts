import type {
  FormationExport, FormationIssue, FormationPreview, FormationReceipt, FormationUnitView, FormationView, NativeFormationNode,
} from "@worldsim/runtime";
import { action, text } from "./atlas-windows.js";
import { formationDifferences } from "./formation-differences.js";
import type { RuntimeClient } from "./runtime-client.js";

type Entry = FormationExport["entries"][number];
type Quantity = NativeFormationNode["personnel"];

interface Context {
  book: FormationView;
  client: RuntimeClient;
  close: () => void;
  refresh: () => void;
  isCurrent: () => boolean;
}

const issues: Record<string, string> = {
  unknown_quantity: "数量未知", incomplete_inventory: "清单缺报", unmapped_equipment: "缺少目录映射",
  unmapped_field: "额外字段不入账", personnel_mismatch: "人数与单位账不符", equipment_mismatch: "存量与单位账不符",
  personnel_ledger_mismatch: "人数与人员总账不符", duplicate_attachment: "实编已挂到别的单位",
};

function issueLabel(issue: FormationIssue) {
  return [issue.force_id, issue.document_id, issue.node_id, issue.field, issue.message ?? issues[issue.code] ?? issue.code,
    issue.expected !== undefined ? "原账 " + issue.expected + "，本次 " + issue.actual : null].filter(Boolean).join(" · ");
}

function label(title: string, control: HTMLElement) {
  const row = text("label", title);
  control.setAttribute("aria-label", title);
  row.append(control);
  return row;
}

function field(value: string, change?: (value: string) => void) {
  const input = text("input");
  input.value = value;
  if (change) input.addEventListener("input", () => change(input.value));
  return input;
}

function selection(items: string[][], value: string, change: (value: string) => void) {
  const select = text("select");
  for (const [id, title] of items) select.add(new Option(title, id));
  select.value = value;
  select.addEventListener("change", () => change(select.value));
  return select;
}

function reviewPanel(root: HTMLElement, ctx: Context, title: string, prepare: (source: string) => unknown[]) {
  const bar = text("div", "", "country-actions formation-heading");
  bar.append(text("h3", title), action("取消编辑", ctx.close));
  const draft = text("div", "", "formation-draft");
  const identity = text("div", "", "formation-fields");
  const source = field(""), reason = field("");
  source.placeholder = "本次新增或改动数量的出处";
  reason.placeholder = "更正或调整说明";
  identity.append(label("资料来源", source), label("变更原因", reason));
  const buttons = text("div", "", "country-actions");
  const message = text("output", "", "formation-message");
  message.setAttribute("aria-live", "polite");
  const report = text("div", "", "formation-review");
  const input = () => ({ branch: ctx.client.branch, base_node_hash: ctx.book.node_hash,
    source: source.value.trim(), reason: reason.value.trim(), entries: prepare(source.value.trim()) });
  let revision = 0;
  function invalidate() {
    revision++;
    report.replaceChildren();
    message.textContent = "";
    preview.disabled = false;
  }
  const preview = action("预览变更", () => {
    invalidate();
    if (!source.value.trim() || !reason.value.trim()) {
      message.textContent = "请填写资料来源和变更原因。";
      return;
    }
    const payload = input(), version = revision;
    preview.disabled = true;
    void ctx.client.call<FormationPreview>("gm_preview_formation_change", payload).then(result => {
      if (version !== revision || !ctx.isCurrent()) return;
      preview.disabled = false;
      message.textContent = !result.committable ? "本批次未写入，请修正阻断项。" :
        result.unchanged ? "与当前账面相同，无需写入。" : "审签前请核对 " + result.differences.length + " 处差异。";
      for (const issue of result.issues) report.append(text("p", (issue.blocking ? "阻断 · " : "提示 · ") + issueLabel(issue),
        issue.blocking ? "result-error" : "formation-note"));
      report.append(formationDifferences(result.differences));
      if (!result.digest || !result.committable || result.unchanged) return;
      const commit = action("确认提交", () => {
        if (revision !== version || !ctx.isCurrent()) return;
        commit.disabled = preview.disabled = true;
        void ctx.client.call<FormationReceipt>("gm_commit_formation_change", { ...payload, digest: result.digest }).then(receipt => {
          if (!ctx.isCurrent()) return;
          message.textContent = "已提交至节点 " + receipt.node_hash.slice(7, 15);
          ctx.refresh();
        }).catch(error => {
          if (revision !== version) return;
          message.textContent = error.message;
          commit.disabled = preview.disabled = false;
        });
      }, "formation-primary");
      report.append(commit);
    }).catch(error => {
      if (revision !== version) return;
      preview.disabled = false;
      message.textContent = error.message;
    });
  }, "formation-primary");
  buttons.append(preview, message);
  root.replaceChildren(bar, draft, identity, buttons, report);
  draft.addEventListener("input", invalidate);
  identity.addEventListener("input", invalidate);
  return { draft, invalidate };
}

export function importFormations(root: HTMLElement, ctx: Context, entries: unknown[], name: string, base?: string) {
  const { draft } = reviewPanel(root, ctx, "批量导入", () => entries);
  draft.append(text("p", name + " · " + entries.length + " 个单位"));
  if (base && base !== ctx.book.node_hash) draft.append(text("p",
    "来源节点与当前节点不同。请核对下方预览，确认是否要用文件内容更新现有编制。", "formation-note"));
}

function stock(value: number): Quantity {
  return { status: "known", value, source: null, confidence: null };
}

function freshNode(nodeId: string, name: string): NativeFormationNode {
  return { nodeId, name, type: null, echelon: null, personnel: stock(0), children: [],
    equipment: { coverage: "complete", evidence: null, items: [] } };
}

function freshEntry(unit: FormationUnitView, date: string): Entry {
  const root = freshNode("root", unit.name);
  root.personnel = stock(unit.headcount);
  root.equipment.items = Object.entries(unit.equipment_stock).map(([id, value]) => ({ itemId: id, name: null, quantity: stock(value) }));
  return { force_id: unit.id, equipment_map: Object.fromEntries(Object.keys(unit.equipment_stock).map(id => [id, id])),
    actual: { format: "orbat-native-v1", role: "actual", documentId: "actual/" + unit.id, date, root }, ideal: null };
}

function flatten(root: NativeFormationNode) {
  type Row = { node: NativeFormationNode; parent: NativeFormationNode | null; depth: number };
  const stack: Row[] = [{ node: root, parent: null, depth: 0 }];
  const rows: Row[] = [];
  while (stack.length) {
    const row = stack.pop()!;
    rows.push(row);
    for (const child of [...row.node.children].reverse()) stack.push({ node: child, parent: row.node, depth: row.depth + 1 });
  }
  return rows;
}

function withSource(entry: Entry, source: string) {
  const copy = structuredClone(entry);
  for (const doc of [copy.actual, copy.ideal]) {
    if (!doc) continue;
    for (const { node } of flatten(doc.root)) {
      if (node.equipment.coverage === "complete" && !node.equipment.evidence) {
        node.equipment.evidence = { status: "known", source, date: null, confidence: null };
      }
      for (const quantity of [node.personnel, ...node.equipment.items.map(item => item.quantity)]) {
        if (!quantity.source && quantity.status !== "unknown") quantity.source = source;
      }
    }
  }
  return copy;
}

function quantityFields(title: string, quantity: Quantity, invalidate: () => void) {
  const row = text("div", "", "formation-fields");
  const count = field(quantity.value?.toString() ?? "", value => {
    quantity.value = value.trim() === "" ? null : Number(value);
    quantity.source = quantity.confidence = null;
    invalidate();
  });
  count.type = "number";
  count.step = "1";
  count.min = "0";
  count.disabled = quantity.status === "unknown" || quantity.status === "legacy-ambiguous";
  const state = selection([["known", "确认"], ["estimated", "估计"], ["unknown", "未知"], ["legacy-ambiguous", "旧表待核"]],
    quantity.status, value => {
      quantity.status = value as Quantity["status"];
      quantity.source = quantity.confidence = null;
      count.disabled = value === "unknown" || value === "legacy-ambiguous";
      if (count.disabled) { count.value = ""; quantity.value = null; }
      invalidate();
    });
  row.append(label(title, count), label(title + "状态", state));
  return row;
}

export function editFormation(root: HTMLElement, ctx: Context, unit: FormationUnitView, existing?: Entry) {
  const entry = existing ?? freshEntry(unit, ctx.book.sim_date);
  const { draft, invalidate } = reviewPanel(root, ctx, unit.name + " · 编制编辑", source => [withSource(entry, source)]);
  let role: "actual" | "ideal" = "actual";
  let selected = entry.actual.root.nodeId;
  function render() {
    invalidate();
    const doc = entry[role]!;
    const rows = flatten(doc.root);
    const current = rows.find(row => row.node.nodeId === selected) ?? rows[0]!;
    const { node, parent } = current;
    const head = text("div", "", "country-actions formation-tabs");
    for (const key of ["actual", "ideal"] as const) {
      if (!entry[key]) continue;
      const tab = action(key === "actual" ? "编辑实编" : "编辑模板", () => {
        role = key;
        selected = entry[key]!.root.nodeId;
        render();
      });
      tab.setAttribute("aria-pressed", String(role === key));
      head.append(tab);
    }
    if (!entry.ideal) head.append(action("从实编建立模板", () => {
      entry.ideal = { ...structuredClone(entry.actual), role: "ideal", documentId: "ideal/" + unit.id };
      role = "ideal";
      render();
    }));
    else if (role === "ideal") head.append(action("解除模板", () => { entry.ideal = null; role = "actual"; render(); }));
    const docId = field(doc.documentId, value => { doc.documentId = value.trim(); });
    docId.disabled = Boolean(existing && role === "actual");
    const fields = text("div", "", "formation-fields");
    const menu = selection(rows.map(row => [row.node.nodeId, "· ".repeat(row.depth) + row.node.name + " (" + row.node.nodeId + ")"]),
      node.nodeId, value => { selected = value; render(); });
    fields.append(label("文档编号", docId), label("当前节点", menu),
      label("节点名称", field(node.name, value => { node.name = value; })));
    const descendants = new Set(flatten(node).map(row => row.node.nodeId));
    if (parent) {
      const choices = rows.filter(row => !descendants.has(row.node.nodeId)).map(row => [row.node.nodeId, row.node.name]);
      fields.append(label("上级节点", selection(choices, parent.nodeId, value => {
        parent.children = parent.children.filter(child => child !== node);
        rows.find(row => row.node.nodeId === value)!.node.children.push(node);
        render();
      })));
    }
    const tools = text("div", "", "country-actions");
    const next = field("");
    next.placeholder = "新增节点编号";
    next.setAttribute("aria-label", "新增节点编号");
    tools.append(next, action("新增下级", () => {
      const id = next.value.trim();
      if (!id || rows.some(row => row.node.nodeId === id)) {
        next.setCustomValidity("请填未使用的节点编号");
        next.reportValidity();
        return;
      }
      node.children.push(freshNode(id, "新下级"));
      selected = id;
      render();
    }));
    next.addEventListener("input", () => next.setCustomValidity(""));
    if (parent && !node.children.length) tools.append(action("移除末级", () => {
      parent.children = parent.children.filter(child => child !== node);
      selected = parent.nodeId;
      render();
    }));
    const stockRows = text("div", "", "formation-stock");
    for (const item of node.equipment.items) {
      const key = item.itemId ?? item.name!;
      const good = ctx.book.goods.find(row => row.id === entry.equipment_map[key]);
      const line = quantityFields(good?.name ?? item.name ?? key, item.quantity, () => { node.equipment.evidence = null; });
      line.append(action("移除", () => {
        node.equipment.items = node.equipment.items.filter(old => old !== item);
        node.equipment.evidence = null;
        render();
      }));
      stockRows.append(line);
    }
    const add = text("div", "", "country-actions");
    const goods = ctx.book.goods.filter(good => !node.equipment.items.some(item =>
      entry.equipment_map[item.itemId ?? item.name!] === good.id));
    if (goods.length) {
      const choice = selection(goods.map(good => [good.id, good.name]), goods[0]!.id, () => {});
      choice.setAttribute("aria-label", "物资品类");
      add.append(choice, action("登记物资", () => {
        const id = choice.value;
        let key = Object.keys(entry.equipment_map).find(key => entry.equipment_map[key] === id) ?? id;
        while (Object.hasOwn(entry.equipment_map, key) && entry.equipment_map[key] !== id) key = "_" + key;
        entry.equipment_map = { ...entry.equipment_map, [key]: id };
        node.equipment.items.push({ itemId: key, name: null, quantity: stock(0) });
        if (node.equipment.coverage === "unknown") node.equipment.coverage = "partial";
        node.equipment.evidence = null;
        render();
      }));
    }
    add.append(label("清单覆盖", selection([["complete", "完整"], ["partial", "部分"], ["unknown", "未知"]],
      node.equipment.coverage, value => {
        node.equipment.coverage = value as NativeFormationNode["equipment"]["coverage"];
        node.equipment.evidence = null;
      })));
    draft.replaceChildren(head);
    if (!existing) draft.append(text("p", "初始值将单位账列为根节点直属。请按来源分配至下级并核对总量。", "formation-note"));
    draft.append(fields, tools, quantityFields("直属人数", node.personnel, invalidate), stockRows, add);
  }
  render();
}
