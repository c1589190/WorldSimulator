import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
export interface UnmappedOrderRecord {
  readonly round_id: string;
  readonly turn: number;
  readonly sim_date: string;
  readonly seat_id: string;
  readonly item_id: string;
  readonly raw_order: string;
  readonly reason: string;
  readonly suggested_capability?: string | undefined;
  readonly created_at: string;
}

export interface UnmappedOrdersReport {
  readonly generated_at: string;
  readonly total_unmapped: number;
  readonly by_seat: Readonly<Record<string, number>>;
  readonly by_reason: Readonly<Record<string, number>>;
  readonly records: readonly UnmappedOrderRecord[];
}

export class UnmappedOrdersStore {
  readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  append(record: UnmappedOrderRecord): void {
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    appendFileSync(this.filePath, JSON.stringify(record) + "\n", { encoding: "utf8", mode: 0o600 });
    chmodSync(this.filePath, 0o600);
  }

  readAll(filter?: {
    readonly roundId?: string | undefined;
    readonly seatId?: string | undefined;
  }): readonly UnmappedOrderRecord[] {
    if (!existsSync(this.filePath)) return [];
    return readFileSync(this.filePath, "utf8")
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as UnmappedOrderRecord)
      .filter(
        (rec) =>
          (!filter?.roundId || rec.round_id === filter.roundId) &&
          (!filter?.seatId || rec.seat_id === filter.seatId),
      );
  }

  aggregate(filter?: { readonly roundId?: string | undefined }): UnmappedOrdersReport {
    const records = this.readAll(filter);
    const bySeat: Record<string, number> = {};
    const byReason: Record<string, number> = {};
    for (const rec of records) {
      bySeat[rec.seat_id] = (bySeat[rec.seat_id] ?? 0) + 1;
      byReason[rec.reason] = (byReason[rec.reason] ?? 0) + 1;
    }
    return {
      generated_at: new Date().toISOString(),
      total_unmapped: records.length,
      by_seat: bySeat,
      by_reason: byReason,
      records,
    };
  }

  renderMarkdownReport(filter?: { readonly roundId?: string | undefined }): string {
    const report = this.aggregate(filter);
    const lines = [
      "# 未映射决策指令清单（unmapped_orders）",
      "",
      `- 生成时间: ${report.generated_at}`,
      `- 未映射总条目: ${report.total_unmapped}`,
      "",
    ];
    if (report.records.length === 0) {
      lines.push("（本范围所有提交条款均已映射或正常保留）");
      return lines.join("\n");
    }
    lines.push("| 轮次 | 席位 | 条目 | 原文摘要 | 原因 | 建议能力 |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const rec of report.records) {
      const cleanOrder = rec.raw_order.replace(/\s+/gu, " ").slice(0, 80);
      lines.push(
        `| ${rec.sim_date} (T${rec.turn}) | ${rec.seat_id} | ${rec.item_id} | ${cleanOrder} | ${rec.reason} | ${rec.suggested_capability ?? "—"} |`,
      );
    }
    return lines.join("\n");
  }
}
