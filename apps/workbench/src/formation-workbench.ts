import { directiveLedger } from "./directive-workbench.js";
import type { CampaignRuntime, AtlasTimeline, FormationExport, FormationUnitView, FormationView } from "@worldsim/runtime";
import { action, amount, forceNames, text } from "./atlas-windows.js";
import { editFormation, importFormations } from "./formation-editor.js";
import type { RuntimeClient } from "./runtime-client.js";
import { formationDifferences, detail, count, statusLabels, subtotal } from "./formation-differences.js";
import "./formation.css";

function treePanel(unit: FormationUnitView, role: "actual" | "ideal", book: FormationView) {
  const tree = unit[role];
  if (!tree) return text("p", role === "actual" ? "尚未挂接实编。单位总账仍保留现有记录。" : "尚未登记目标模板。", "empty");
  const panel = text("div", "", "formation-view");
  const header = text("div", "", "formation-row formation-head");
  for (const title of ["编制节点", "直属人数", "含下属"]) header.append(text("span", title));
  const list = text("div", "", "formation-tree");
  const inspector = text("section", "", "formation-inspector");
  panel.append(header, list, inspector);
  const folded = new Set<string>();
  const parents = new Set(tree.rows.map(row => row.parent_id));
  let selected = tree.root_id;

  function draw() {
    list.replaceChildren();
    const hidden = new Set<string>();
    for (const row of tree!.rows) {
      if (row.parent_id !== null && (hidden.has(row.parent_id) || folded.has(row.parent_id))) {
        hidden.add(row.id);
        continue;
      }
      const line = text("div", "", "formation-row");
      line.dataset.nodeId = row.id;
      const label = text("div", "", "formation-indent");
      label.style.setProperty("--formation-depth", String(Math.min(8, row.depth)));
      if (parents.has(row.id)) {
        const toggle = action(folded.has(row.id) ? "▸" : "▾", () => {
          if (folded.has(row.id)) folded.delete(row.id);
          else { folded.add(row.id); selected = row.id; }
          draw();
        }, "formation-fold");
        toggle.setAttribute("aria-label", (folded.has(row.id) ? "展开" : "收起") + row.name);
        toggle.setAttribute("aria-expanded", String(!folded.has(row.id)));
        label.append(toggle);
      } else label.append(text("span", "└", "formation-tip"));
      const choose = action(row.name, () => { selected = row.id; draw(); }, "formation-label");
      choose.setAttribute("aria-pressed", String(selected === row.id));
      label.append(choose);
      line.append(label, text("span", count(row.personnel)), text("strong", subtotal(row)));
      list.append(line);
      if (selected !== row.id) continue;
      line.classList.add("selected");
      inspector.replaceChildren(text("strong", row.name), text("small", [row.id, row.type, row.echelon, tree!.date].filter(Boolean).join(" · ")));
      const quantity = (id: string, value: string) => {
        const good = book.goods.find(item => item.id === id);
        return [good?.name ?? id, value, good?.unit].filter(Boolean).join(" ");
      };
      const notes = text("dl");
      function fact(label: string, value: string) { notes.append(text("dt", label), text("dd", value)); }
      fact("人员依据", [statusLabels[row.personnel.status], row.personnel.source,
        row.personnel.confidence !== null ? "可信度 " + Math.round(100 * row.personnel.confidence) + "%" : null].filter(Boolean).join(" · "));
      const coverage = { complete: "已核清", partial: "部分登记", unknown: "未知" }[row.equipment_coverage];
      const direct = row.equipment.map(item => quantity(item.commodity_id ?? item.name ?? "待映射", count(item.quantity)));
      fact("直属物资", direct.join("、") || (row.equipment_coverage === "complete" ? "无" : "未知"));
      fact("含下属物资", [Object.entries(row.totals.equipment).map(([id, value]) => quantity(id, amount.format(value))).join("、"),
        row.totals.equipment_complete ? null : "尚有缺报"].filter(Boolean).join(" · ") || "无");
      fact("清单依据", [coverage, row.equipment_evidence?.source, row.equipment_evidence?.date].filter(Boolean).join(" · "));
      inspector.append(notes);
    }
  }
  draw();
  return panel;
}

interface Navigation {
  placeName: (id: number) => string;
  locate: (id: string) => void;
  select: (country: string, id: string) => void;
  refresh: () => void;
}

export function mountFormationWorkspace(root: HTMLElement, client: RuntimeClient, navigation: Navigation) {
  let lastCountry = "", needle = "", service = "";
  async function open(country: string, node: string, active: string | undefined, history: AtlasTimeline | undefined,
    isCurrent: () => boolean) {
    root.replaceChildren(text("p", "读取编制台账…", "empty"));
    const position = { branch: client.branch, country_id: country, node_hash: node };
    if (country !== lastCountry) { needle = service = ""; lastCountry = country; }
    try {
      const book = await client.call<FormationView>("query_formations", position);
      if (!isCurrent()) return;
      const host = book.audience === "host", editable = host && history?.head_node_hash === node;
      const exportFile = (ids?: string[]) => client.call<FormationExport>("gm_export_formations", {
        ...position, ...(ids ? { force_ids: ids } : {}),
      });
      const heading = text("div", "", "country-actions formation-heading");
      heading.append(text("h3", "编制台账"), text("span", book.units.length + " 个单位 · " +
        (host ? editable ? "主持" : "历史只读" : book.audience === "seat" ? "本席已收" : "公开汇总")));
      const message = text("output", "", "formation-message");
      message.setAttribute("aria-live", "polite");
      const error = (cause: unknown) => { message.textContent = cause instanceof Error ? cause.message : "读取失败"; };
      const editor = text("section", "", "formation-edit");
      const body = text("div", "", "formation-body");
      const enter = () => {
        body.hidden = heading.hidden = true;
        editor.hidden = false;
        editor.replaceChildren();
      };
      const exit = () => {
        editor.hidden = true;
        editor.replaceChildren();
        body.hidden = heading.hidden = false;
      };
      const context = { book, client, close: exit, refresh: navigation.refresh, isCurrent };
      if (host) heading.append(action("导出本国编制", () => {
        void exportFile().then(result => {
          if (!isCurrent()) return;
          const file = URL.createObjectURL(new Blob([JSON.stringify(result, null, 2)], { type: "application/json" }));
          const link = text("a");
          link.href = file;
          link.download = country + "-formations-" + node.slice(7, 15) + ".json";
          link.click();
          window.setTimeout(() => URL.revokeObjectURL(file), 1000);
          message.textContent = "已导出 " + result.entries.length + " 份实编，另有 " + result.unattached.length + " 个单位未挂接。";
        }).catch(error);
      }));
      if (editable) {
        const file = text("input");
        file.type = "file";
        file.hidden = true;
        file.accept = "application/json,.json";
        file.setAttribute("aria-label", "编制批量文件");
        file.addEventListener("change", () => {
          const input = file.files?.[0];
          if (!input) return;
          file.value = "";
          void input.text().then(value => {
            if (!isCurrent()) return;
            const batch = JSON.parse(value);
            const entries: unknown[] = Array.isArray(batch) ? batch : batch?.entries;
            if (!Array.isArray(entries) || !entries.length || !entries.every(row => row && typeof row === "object" &&
              "force_id" in row && book.units.some(unit => row.force_id === unit.id))) {
              throw new Error("文件须包含本国已登记单位的 entries 数组。");
            }
            enter();
            importFormations(editor, context, entries, input.name, batch.base_node_hash);
          }).catch(error);
        });
        heading.append(file, action("批量导入", () => file.click()));
      }
      root.replaceChildren(heading, message, body, editor);
      exit();
      if (!book.units.length) {
        body.append(text("p", "此节点暂无可见部队。", "empty"));
        return;
      }

      const toolbar = text("div", "", "country-actions formation-toolbar");
      const search = text("input");
      search.type = "search";
      search.placeholder = "部队名称或驻地";
      search.setAttribute("aria-label", "搜索部队");
      search.value = needle;
      const branch = text("select");
      branch.setAttribute("aria-label", "兵种");
      branch.add(new Option("全部兵种", ""));
      for (const value of new Set(book.units.map(unit => unit.branch))) branch.add(new Option(forceNames[value] ?? value, value));
      if ([...branch.options].some(option => option.value === service)) branch.value = service;
      else service = "";
      const list = text("div", "", "country-force-list");
      const side = text("aside");
      side.append(list);
      const directory = text("div", "", "formation-directory");
      for (const row of book.personnel) directory.append(text("span", row.name + " · " + row.skill_tier), text("b", row.headcount + " 人"));
      for (const good of book.goods) directory.append(text("span", good.name), text("b", amount.format(good.stock) + " " + (good.unit ?? "")));
      if (directory.childElementCount) side.append(detail(host ? "人员与物资目录" : "可见物资目录", directory));
      const selected = text("section", "", "formation-unit");
      const grid = text("div", "", "country-force-columns");
      grid.append(side, selected);
      toolbar.append(search, branch);
      body.append(toolbar, grid);

      const place = (unit: FormationUnitView) => unit.province_id === null ? "未登记驻地" : navigation.placeName(unit.province_id);
      function fill() {
        const matches = book.units.filter(unit => (!service || service === unit.branch) &&
          [unit.name, unit.id, place(unit)].join(" ").toLocaleLowerCase().includes(needle.trim().toLocaleLowerCase()));
        const unit = matches.find(row => row.id === active) ?? matches[0];
        list.replaceChildren(...matches.map(row => {
          const button = action("", () => navigation.select(country, row.id), "entity-row");
          button.append(text("strong", row.name), text("small", [forceNames[row.branch] ?? row.branch, place(row)].join(" · ")));
          button.setAttribute("aria-pressed", String(row.id === unit?.id));
          return button;
        }));
        if (!unit) {
          selected.replaceChildren(text("p", "暂无符合条件的部队。", "empty"));
          return;
        }
        const top = text("div", "", "country-actions formation-unit-header");
        top.append(text("strong", unit.name), text("span", amount.format(unit.headcount) + " 人"));
        if (unit.province_id !== null) top.append(action("在地图定位驻地", () => navigation.locate(unit.id)));
        const supplies = Object.entries(unit.equipment_stock).map(([id, qty]) => {
          const good = book.goods.find(row => row.id === id);
          return [good?.name ?? id, amount.format(qty), good?.unit].filter(Boolean).join(" ");
        });
        const info = text("small", [unit.id, place(unit), ...supplies].join(" · "));
        const tabs = text("div", "", "country-actions formation-tabs");
        const content = text("div");
        selected.replaceChildren(top, info, tabs, content);
        function switchTo(name: string) {
          for (const button of tabs.querySelectorAll("button")) button.setAttribute("aria-pressed", String(button.dataset.tab === name));
          if (name === "directives") {
            const pending = text("p", "读取授权与收发记录…", "empty");
            content.replaceChildren(pending);
            void client.call<ReturnType<CampaignRuntime["queryDirectives"]>>("query_directives", position).then(data => {
              if (!isCurrent() || !pending.isConnected || data.audience !== "host") return;
              content.replaceChildren(directiveLedger(data));
            }).catch(error);
            return;
          }
          if (name !== "compare") {
            content.replaceChildren(treePanel(unit!, name === "actual" ? "actual" : "ideal", book));
            return;
          }
          const other = text("select");
          other.setAttribute("aria-label", "对照节点");
          other.add(new Option("选择对照节点", ""));
          for (const item of history?.nodes ?? []) if (item.node_hash !== node) {
            other.add(new Option(item.sim_date + " · " + item.node_hash.slice(7, 15), item.node_hash));
          }
          const report = text("div");
          other.addEventListener("change", () => {
            const hash = other.value;
            report.replaceChildren();
            if (!hash) return;
            void client.call<FormationView>("query_formations", { ...position, force_id: unit!.id, compare_node_hash: hash }).then(value => {
              if (!isCurrent() || hash !== other.value) return;
              report.replaceChildren(value.differences.length ? formationDifferences(value.differences) : text("p", "未发现可见差异。", "empty"));
            }).catch(error);
          });
          content.replaceChildren(other, report);
        }
        const options: [string, string][] = [];
        if (book.audience !== "spectator") options.push(["actual", "实编"]);
        if (host) options.push(["ideal", "模板"], ["directives", "本国职权与回应"]);
        if ((history?.nodes.length ?? 0) > 1) options.push(["compare", "节点比较"]);
        for (const [id, label] of options) {
          const button = action(label, () => switchTo(id));
          button.dataset.tab = id;
          tabs.append(button);
        }
        if (editable) tabs.append(action(unit.actual ? "编辑编制" : "建立实编", () => {
          void exportFile([unit.id]).then(result => {
            if (!isCurrent()) return;
            enter();
            editFormation(editor, context, unit, result.entries[0]);
          }).catch(error);
        }, "formation-primary"));
        if (book.audience === "spectator") content.append(text("p", "旁观视角仅显示单位汇总。", "empty"));
        else switchTo("actual");
      }
      search.addEventListener("input", () => { needle = search.value; fill(); });
      branch.addEventListener("change", () => { service = branch.value; fill(); });
      fill();
    } catch (error) {
      if (isCurrent()) root.replaceChildren(text("p", error instanceof Error ? error.message : "编制读取失败", "result-error"));
    }
  }
  return { open, close: () => root.replaceChildren() };
}
