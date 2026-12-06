import type { AgentContextFileContent, AgentContextSeatSummary } from "@worldsim/runtime";
import { action, text } from "./atlas-windows.js";
import { disclosure, grid } from "./political-forms.js";
import type { RuntimeClient } from "./runtime-client.js";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

function formatTime(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toLocaleString() : iso;
}

export function renderAgentContext(
  target: HTMLElement,
  client: RuntimeClient,
  seatId: string,
  isCurrent: () => boolean,
): void {
  const root = text("div", "", "agent-context-viewer");
  const header = text("div", "", "agent-context-header");
  const title = text("h3", "决策人 Agent 上下文（只读）");
  const status = text("p", "正在读取工作区与审计记录…", "agent-context-status");
  const body = text("div", "", "agent-context-sections");

  const reload = () => {
    status.textContent = "正在刷新只读上下文…";
    body.replaceChildren();
    void load();
  };
  const refreshBtn = action("刷新", reload);
  header.append(title, refreshBtn);
  root.append(header, status, body);
  target.replaceChildren(root);

  async function load(): Promise<void> {
    try {
      const seatsMeta = await client.get<{ available: boolean; seats: readonly string[] }>("agent-context/seats");
      if (!isCurrent()) return;
      if (!seatsMeta.available) {
        status.textContent = "当前运行时未挂载决策人工作区目录（可通过 --workspace-dir 或 pilot-runner 启动）。";
        return;
      }
      if (!seatsMeta.seats.includes(seatId)) {
        status.textContent = "该席位尚未生成工作区上下文记录。";
        return;
      }

      const summary = await client.get<AgentContextSeatSummary>(
        `agent-context/seat?seat_id=${encodeURIComponent(seatId)}`,
      );
      if (!isCurrent()) return;

      status.textContent =
        `工作区文件 ${summary.files.length} 个 · 操作审计 ${summary.recent_audit.length} 条 · ` +
        `联网研究 ${summary.search_audit.length} 条 · OOC 反馈 ${summary.ooc_feedback.length} 份`;

      // 1. Workspace files & preview
      const filesSection = text("section", "", "agent-context-section");
      const fileLayout = text("div", "", "agent-context-files");
      const fileList = text("div", "", "agent-context-file-list");
      const filePreview = text("div", "", "agent-context-preview");
      const previewMeta = text("p", "点击左侧文件查看只读全文", "agent-context-meta");
      const previewPre = text("pre", "", "agent-context-doc");
      filePreview.append(previewMeta, previewPre);
      fileLayout.append(fileList, filePreview);
      filesSection.append(text("h4", "工作区文档与收件归档"), fileLayout);

      const openFile = (relPath: string) => {
        previewMeta.textContent = `读取 ${relPath} …`;
        previewPre.textContent = "";
        for (const btn of fileList.querySelectorAll("button")) {
          btn.setAttribute("aria-pressed", String(btn.dataset.path === relPath));
        }
        void client.get<AgentContextFileContent>(
          `agent-context/file?seat_id=${encodeURIComponent(seatId)}&path=${encodeURIComponent(relPath)}`,
        ).then(file => {
          if (!isCurrent()) return;
          previewMeta.textContent = `${file.path} · ${formatBytes(file.bytes)} · ${file.writable ? "可写备注" : "宿主机只读"} · sha256:${file.sha256.slice(0, 12)}${file.truncated ? "（已截断）" : ""}`;
          previewPre.textContent = file.content;
        }).catch(err => {
          if (!isCurrent()) return;
          previewMeta.textContent = err instanceof Error ? err.message : "读取文件失败。";
        });
      };

      if (summary.files.length === 0) {
        fileList.append(text("p", "（暂无文件）"));
      } else {
        for (const item of summary.files) {
          const btn = action("", () => openFile(item.path), "agent-context-file-item");
          btn.dataset.path = item.path;
          const badge = text("span", item.writable ? "可写" : "只读", "agent-context-badge");
          btn.append(text("span", item.path), badge, text("span", formatBytes(item.bytes), "agent-context-size"));
          fileList.append(btn);
        }
        const preferred =
          summary.files.find(f => f.path === "working-notes/brief-summary.md")?.path ??
          summary.files.find(f => f.path === "00-charter.md")?.path ??
          summary.files[0]?.path;
        if (preferred) openFile(preferred);
      }
      body.append(filesSection);

      // 2. OOC Feedback
      const oocSection = text("section", "", "agent-context-section");
      oocSection.append(text("h4", "OOC 意见与申诉记录"));
      if (summary.ooc_feedback.length === 0) {
        oocSection.append(text("p", "暂无 OOC 反馈记录。"));
      } else {
        for (const rec of summary.ooc_feedback) {
          const card = text("div", "", "agent-context-ooc-card");
          card.append(
            text("p", `${rec.stage} · 轮次 ${rec.round_id} · 模型 ${rec.model} · ${formatTime(rec.created_at)}`, "agent-context-meta"),
            text("p", rec.overall_assessment),
          );
          if (rec.items.length > 0) {
            const list = document.createElement("ul");
            for (const item of rec.items) {
              const li = document.createElement("li");
              li.textContent = `[${item.severity}] [${item.category}] ${item.title}：${item.detail}` +
                (item.desired_action ? `（期望改进：${item.desired_action}）` : "");
              list.append(li);
            }
            card.append(list);
          }
          oocSection.append(card);
        }
      }
      body.append(oocSection);

      // 3. Search audit
      const searchContent = summary.search_audit.length === 0
        ? [text("p", "暂无联网检索与抓取记录。")]
        : [grid(
            ["时间", "操作", "查询 / URL", "缓存", "结果", "剧透/错误提示"],
            summary.search_audit.map(entry => [
              formatTime(entry.created_at),
              entry.op,
              entry.query_or_url,
              entry.cached ? "命中" : "实查",
              String(entry.result_count),
              [...entry.spoiler_flags, ...(entry.error_code ? [entry.error_code] : [])].join(", ") || "—",
            ]),
          )];
      body.append(disclosure(`联网研究审计 (${summary.search_audit.length})`, ...searchContent));

      // 4. Workspace audit
      const auditContent = summary.recent_audit.length === 0
        ? [text("p", "暂无工作区变更审计记录。")]
        : [grid(
            ["时间", "主体", "操作", "路径", "轮次"],
            summary.recent_audit.map(entry => [
              formatTime(entry.created_at),
              entry.actor,
              entry.op,
              entry.rel_path,
              entry.round_id ?? "—",
            ]),
          )];
      body.append(disclosure(`工作区操作审计 (${summary.recent_audit.length})`, ...auditContent));
    } catch (err) {
      if (!isCurrent()) return;
      status.textContent = err instanceof Error ? err.message : "上下文读取失败。";
    }
  }

  void load();
}
