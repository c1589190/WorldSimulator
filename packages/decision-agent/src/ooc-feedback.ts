import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import {
  AgentError,
  buildPromptCacheKey,
  callModel,
  stripJsonFence,
  type LlmApiFormat,
} from "./llm-client.js";
import type { ModelUsage } from "./memory.js";

export type OocFeedbackCategory =
  | "missing_mechanic"
  | "unexpressible_order"
  | "missing_information"
  | "numeric_anomaly"
  | "tool_or_ux_friction"
  | "rule_dispute"
  | "other";

export type OocFeedbackSeverity = "blocker" | "major" | "minor" | "suggestion";

export interface OocFeedbackItem {
  readonly category: OocFeedbackCategory;
  readonly severity: OocFeedbackSeverity;
  readonly title: string;
  readonly detail: string;
  readonly desired_action?: string | undefined;
  readonly evidence?: string | undefined;
}

export interface OocFeedbackRecord {
  readonly feedback_id: string;
  readonly campaign_id: string;
  readonly seat_id: string;
  readonly country?: string | undefined;
  readonly round_id: string;
  readonly sim_date?: string | undefined;
  readonly stage: "post_decision" | "post_turn";
  readonly model: string;
  readonly overall_assessment: string;
  readonly items: readonly OocFeedbackItem[];
  readonly created_at: string;
}

export interface OocFeedbackGroup {
  readonly category: OocFeedbackCategory;
  readonly max_severity: OocFeedbackSeverity;
  readonly title: string;
  readonly occurrences: number;
  readonly seats: readonly string[];
  readonly rounds: readonly string[];
  readonly details: readonly string[];
  readonly desired_actions: readonly string[];
}

export interface OocFeedbackReport {
  readonly generated_at: string;
  readonly total_records: number;
  readonly total_items: number;
  readonly by_category: Readonly<Record<string, number>>;
  readonly by_severity: Readonly<Record<string, number>>;
  readonly by_seat: Readonly<Record<string, number>>;
  readonly prioritized_items: readonly OocFeedbackGroup[];
}

const SEVERITY_ORDER: Readonly<Record<OocFeedbackSeverity, number>> = {
  blocker: 0,
  major: 1,
  minor: 2,
  suggestion: 3,
};

const oocCategorySchema = z.enum([
  "missing_mechanic",
  "unexpressible_order",
  "missing_information",
  "numeric_anomaly",
  "tool_or_ux_friction",
  "rule_dispute",
  "other",
]);

const oocSeveritySchema = z.enum(["blocker", "major", "minor", "suggestion"]);

const oocItemSchema = z.strictObject({
  category: oocCategorySchema,
  severity: oocSeveritySchema,
  title: z.string().trim().min(1).max(160),
  detail: z.string().trim().min(1).max(2000),
  desired_action: z.string().trim().min(1).max(600).optional(),
  evidence: z.string().trim().min(1).max(600).optional(),
});

export const oocFeedbackReplySchema = z.strictObject({
  overall_assessment: z.string().trim().min(1).max(1000),
  items: z.array(oocItemSchema).max(12),
});

export const OOC_FEEDBACK_SYSTEM_PROMPT = `现在退出角色扮演（Out-of-Character / OOC 工程评审模式）。
你刚刚作为推演系统中的决策人 Agent 完成了一轮交互或审看了一轮裁定结果。请客观、诚实地向系统开发者和 GM 反馈你在本轮遇到的系统能力边界、数据缺失、数值异常、指令无法表达或工具使用摩擦问题。
请勿继续使用角色口吻，也不要编造未发生的问题；如果本轮没有遇到明显问题，可以返回空 items 数组并在 overall_assessment 说明运行顺畅。

只返回一个 JSON 对象，格式如下：
{
  "overall_assessment": "一句话总结本轮系统体验与主要受阻点（<=1000字）",
  "items": [
    {
      "category": "missing_mechanic | unexpressible_order | missing_information | numeric_anomaly | tool_or_ux_friction | rule_dispute | other",
      "severity": "blocker | major | minor | suggestion",
      "title": "简短标题（<=160字）",
      "detail": "具体问题说明（<=2000字）",
      "desired_action": "希望系统补充的能力或接口（可选）",
      "evidence": "触发该问题的关键字段/回执/工具报错摘要（可选）"
    }
  ]
}`;

export class OocFeedbackStore {
  readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  append(record: OocFeedbackRecord): void {
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    appendFileSync(this.filePath, JSON.stringify(record) + "\n", { encoding: "utf8", mode: 0o600 });
    chmodSync(this.filePath, 0o600);
  }

  readAll(filter?: {
    readonly seatId?: string | undefined;
    readonly roundId?: string | undefined;
    readonly stage?: "post_decision" | "post_turn" | undefined;
    readonly category?: OocFeedbackCategory | undefined;
    readonly severity?: OocFeedbackSeverity | undefined;
  }): readonly OocFeedbackRecord[] {
    if (!existsSync(this.filePath)) return [];
    const lines = readFileSync(this.filePath, "utf8")
      .split(/\r?\n/u)
      .map(line => line.trim())
      .filter(line => line.length > 0);
    const records: OocFeedbackRecord[] = [];
    for (const line of lines) {
      const parsed = JSON.parse(line) as OocFeedbackRecord;
      if (filter?.seatId && parsed.seat_id !== filter.seatId) continue;
      if (filter?.roundId && parsed.round_id !== filter.roundId) continue;
      if (filter?.stage && parsed.stage !== filter.stage) continue;
      if (filter?.category || filter?.severity) {
        const matchingItems = parsed.items.filter(item =>
          (!filter.category || item.category === filter.category) &&
          (!filter.severity || item.severity === filter.severity),
        );
        if (matchingItems.length === 0) continue;
        records.push({ ...parsed, items: matchingItems });
      } else {
        records.push(parsed);
      }
    }
    return records;
  }

  aggregate(filter?: {
    readonly roundId?: string | undefined;
    readonly stage?: "post_decision" | "post_turn" | undefined;
  }): OocFeedbackReport {
    const records = this.readAll(filter);
    const byCategory: Record<string, number> = {};
    const bySeverity: Record<string, number> = {};
    const bySeat: Record<string, number> = {};
    let totalItems = 0;

    const groups = new Map<string, {
      category: OocFeedbackCategory;
      max_severity: OocFeedbackSeverity;
      title: string;
      occurrences: number;
      seats: Set<string>;
      rounds: Set<string>;
      details: string[];
      desired_actions: string[];
    }>();

    for (const rec of records) {
      bySeat[rec.seat_id] = (bySeat[rec.seat_id] ?? 0) + rec.items.length;
      for (const item of rec.items) {
        totalItems += 1;
        byCategory[item.category] = (byCategory[item.category] ?? 0) + 1;
        bySeverity[item.severity] = (bySeverity[item.severity] ?? 0) + 1;

        const normTitle = item.title.trim().toLowerCase().replace(/\s+/gu, " ");
        const key = `${item.category}::${normTitle}`;
        const existing = groups.get(key);
        if (existing) {
          existing.occurrences += 1;
          existing.seats.add(rec.seat_id);
          existing.rounds.add(rec.round_id);
          if (SEVERITY_ORDER[item.severity] < SEVERITY_ORDER[existing.max_severity]) {
            existing.max_severity = item.severity;
          }
          if (!existing.details.includes(item.detail)) existing.details.push(item.detail);
          if (item.desired_action && !existing.desired_actions.includes(item.desired_action)) {
            existing.desired_actions.push(item.desired_action);
          }
        } else {
          groups.set(key, {
            category: item.category,
            max_severity: item.severity,
            title: item.title.trim(),
            occurrences: 1,
            seats: new Set([rec.seat_id]),
            rounds: new Set([rec.round_id]),
            details: [item.detail],
            desired_actions: item.desired_action ? [item.desired_action] : [],
          });
        }
      }
    }

    const prioritized: OocFeedbackGroup[] = [...groups.values()]
      .sort((a, b) => {
        const sevDiff = SEVERITY_ORDER[a.max_severity] - SEVERITY_ORDER[b.max_severity];
        if (sevDiff !== 0) return sevDiff;
        if (b.occurrences !== a.occurrences) return b.occurrences - a.occurrences;
        return a.title.localeCompare(b.title);
      })
      .map(g => ({
        category: g.category,
        max_severity: g.max_severity,
        title: g.title,
        occurrences: g.occurrences,
        seats: [...g.seats].sort(),
        rounds: [...g.rounds].sort(),
        details: g.details,
        desired_actions: g.desired_actions,
      }));

    return {
      generated_at: new Date().toISOString(),
      total_records: records.length,
      total_items: totalItems,
      by_category: byCategory,
      by_severity: bySeverity,
      by_seat: bySeat,
      prioritized_items: prioritized,
    };
  }

  renderMarkdownReport(filter?: {
    readonly roundId?: string | undefined;
    readonly stage?: "post_decision" | "post_turn" | undefined;
  }): string {
    const report = this.aggregate(filter);
    const lines = [
      "# 决策人 OOC 反馈与系统迭代清单",
      "",
      `- 生成时间: ${report.generated_at}`,
      `- 有效反馈记录: ${report.total_records} 份`,
      `- 问题条目总数: ${report.total_items} 条（归并后 ${report.prioritized_items.length} 项）`,
      "",
      "## 按严重程度分布",
      "",
      "| 严重程度 | 条目数 |",
      "| --- | ---: |",
      ...(["blocker", "major", "minor", "suggestion"] as const).map(
        sev => `| ${sev} | ${report.by_severity[sev] ?? 0} |`,
      ),
      "",
      "## 按问题类别分布",
      "",
      "| 类别 | 条目数 |",
      "| --- | ---: |",
      ...Object.entries(report.by_category)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([cat, count]) => `| ${cat} | ${count} |`),
      "",
      "## 优先级问题列表",
      "",
    ];

    if (report.prioritized_items.length === 0) {
      lines.push("（暂无问题条目）");
    } else {
      for (const [idx, item] of report.prioritized_items.entries()) {
        lines.push(`### ${idx + 1}. [${item.max_severity.toUpperCase()}] [${item.category}] ${item.title}`);
        lines.push(`- 提及次数: ${item.occurrences}（席位: ${item.seats.join(", ")}；轮次: ${item.rounds.join(", ")}）`);
        for (const d of item.details) lines.push(`- 详情: ${d}`);
        if (item.desired_actions.length > 0) {
          lines.push(`- 期望改进: ${item.desired_actions.join(" / ")}`);
        }
        lines.push("");
      }
    }
    return lines.join("\n");
  }
}

export interface CollectOocFeedbackContext {
  readonly campaign_id: string;
  readonly seat_id: string;
  readonly country?: string | undefined;
  readonly role?: string | undefined;
  readonly round_id: string;
  readonly sim_date?: string | undefined;
  readonly stage: "post_decision" | "post_turn";
  readonly decision?: unknown;
  readonly tool_errors?: readonly { readonly tool: string; readonly error: string }[] | undefined;
  readonly gm_rulings?: unknown;
  readonly unmapped_orders?: readonly unknown[] | undefined;
  readonly receipt_summary?: unknown;
}

export interface CollectOocFeedbackParams {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly apiFormat?: LlmApiFormat | undefined;
  readonly stream?: boolean | undefined;
  readonly llmStore?: boolean | undefined;
  readonly promptCacheKey?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly store?: OocFeedbackStore | undefined;
  readonly context: CollectOocFeedbackContext;
}

export async function collectOocFeedback(
  params: CollectOocFeedbackParams,
): Promise<{ readonly record: OocFeedbackRecord; readonly usage: ModelUsage }> {
  const timeout = AbortSignal.timeout(params.timeoutMs ?? 60_000);
  const signal = params.signal ? AbortSignal.any([params.signal, timeout]) : timeout;

  const stageNote = params.context.stage === "post_decision"
    ? "\n\n【当前阶段说明：post_decision（提交刚完成、GM 尚未裁决）】此时 GM 还未转译和模拟结算，没有逐条裁定或结算后状态增量属于正常时序，请勿将“缺少逐条裁定回执/结算后 delta”反馈为故障；请重点反馈信息查询权限、数字量纲、工具报错、提示清晰度与指令表达受阻。"
    : "\n\n【当前阶段说明：post_turn（回合已结算）】本轮已执行 GM 转译、模拟与提交，请结合传入的 gm_rulings、unmapped_orders 与 receipt_summary，重点反馈指令被延后/拒收原因、引擎机制缺口或结算数值异常。";

  const reply = await callModel({
    baseUrl: params.baseUrl,
    apiKey: params.apiKey,
    signal,
    fetchImpl: params.fetchImpl,
    request: {
      model: params.model,
      messages: [
        { role: "system", content: OOC_FEEDBACK_SYSTEM_PROMPT + stageNote },
        { role: "user", content: JSON.stringify(params.context) },
      ],
      jsonObject: true,
      apiFormat: params.apiFormat,
      stream: params.stream,
      store: params.llmStore,
      promptCacheKey: params.promptCacheKey ?? buildPromptCacheKey(["ws-ooc", params.context.stage, params.model]),
    },
  });
  const usage = reply.usage;
  const rawContent = reply.content;
  if (typeof rawContent !== "string") {
    throw new AgentError("OOC 反馈模型响应缺少文本内容");
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(stripJsonFence(rawContent));
  } catch {
    throw new AgentError("OOC 反馈响应不是合法 JSON");
  }
  const validated = oocFeedbackReplySchema.safeParse(parsedJson);
  if (!validated.success) {
    throw new AgentError("OOC 反馈响应未通过结构校验");
  }

  const createdAt = new Date().toISOString();
  const feedbackId = "ooc/" + createHash("sha256")
    .update(JSON.stringify([
      params.context.campaign_id,
      params.context.seat_id,
      params.context.round_id,
      params.context.stage,
      createdAt,
    ]))
    .digest("hex")
    .slice(0, 24);

  const items: OocFeedbackItem[] = validated.data.items.map(item => ({
    category: item.category,
    severity: item.severity,
    title: item.title,
    detail: item.detail,
    ...(item.desired_action !== undefined ? { desired_action: item.desired_action } : {}),
    ...(item.evidence !== undefined ? { evidence: item.evidence } : {}),
  }));

  const record: OocFeedbackRecord = {
    feedback_id: feedbackId,
    campaign_id: params.context.campaign_id,
    seat_id: params.context.seat_id,
    ...(params.context.country !== undefined ? { country: params.context.country } : {}),
    round_id: params.context.round_id,
    ...(params.context.sim_date !== undefined ? { sim_date: params.context.sim_date } : {}),
    stage: params.context.stage,
    model: params.model,
    overall_assessment: validated.data.overall_assessment,
    items,
    created_at: createdAt,
  };

  if (params.store) {
    params.store.append(record);
  }
  return { record, usage };
}
