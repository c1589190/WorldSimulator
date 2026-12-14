import { createHash } from "node:crypto";
import { canonicalizeJson, type TurnPreview } from "@worldsim/core";
import type { CampaignStore, Row } from "./store.js";
import { RuntimeError } from "./visibility.js";

function fingerprint(bytes: string) {
  return canonicalizeJson({ pending_version: 2, sha256: createHash("sha256").update(bytes).digest("hex") });
}

/** New trials use one ruleset. Replays retain the versions in their original inputs. */
export const activeSettlementVersions = {
  transport_record_version: 2, fiscal_command_version: 2, fiscal_accounting_version: 2, allocation_version: 2,
  pool_accounting_version: 2, sovereign_accounting_version: 3, fiscal_terms_version: 2,
} as const;

// 审签外键始终指向同一张凭据。大字段只在待发布期间占用空间。
export function stageTrial(store: CampaignStore, key: string, round: string, context: string,
  bundle: string, input: string, preview: string, now: string) {
  const headers = [fingerprint(bundle), fingerprint(input), fingerprint(preview)] as const;
  const inserted = store.run("INSERT INTO previews VALUES(?, ?, ?, ?, ?, ?, ?) ON CONFLICT(bundle_digest) DO NOTHING",
    key, round, headers[0], context, headers[1], headers[2], now);
  if (!inserted) {
    // 重新试算只能按原有审签摘要恢复临时正文，不能借此改写已审核的内容。
    const ticket = store.row("SELECT * FROM previews WHERE bundle_digest=?", key)!;
    if (JSON.parse(String(ticket.bundle_json)).pending_version !== 2) return;
    if (ticket.round_id !== round || ticket.context_hash !== context || ticket.bundle_json !== headers[0] ||
        ticket.replay_input_json !== headers[1] || ticket.preview_json !== headers[2]) {
      throw new RuntimeError("ERR_STALE_DRAFT", "重新试算与原审签摘要不符");
    }
  }
  store.run(`INSERT INTO pending_trials VALUES(?,?,?,?) ON CONFLICT(bundle_digest) DO UPDATE SET
    bundle_json=excluded.bundle_json, replay_input_json=excluded.replay_input_json, preview_json=excluded.preview_json`,
    key, bundle, input, preview);
}

export function loadTrial(store: CampaignStore, key: string, round: string): Row | undefined {
  const ticket = store.row("SELECT * FROM previews WHERE bundle_digest=? AND round_id=?", key, round);
  if (!ticket || JSON.parse(String(ticket.bundle_json)).pending_version !== 2) return ticket;
  const payload = store.row("SELECT * FROM pending_trials WHERE bundle_digest=?", key);
  if (!payload || ["bundle_json", "replay_input_json", "preview_json"].some(
    field => fingerprint(String(payload[field])) !== ticket[field])) {
    throw new RuntimeError("ERR_STALE_DRAFT", "待发布试算缺失或与审签摘要不符");
  }
  return { ...ticket, ...payload };
}

export function clearTrials(store: CampaignStore, round: string) {
  store.run("DELETE FROM pending_trials WHERE bundle_digest IN (SELECT bundle_digest FROM previews WHERE round_id=?)", round);
}

export function archiveResult({ snapshot: _snapshot, ...result }: TurnPreview) {
  return canonicalizeJson({ ...result, archive_version: 2 });
}

export function matchesArchivedResult(preview: TurnPreview, bytes: string) {
  return (JSON.parse(bytes).archive_version === 2 ? archiveResult(preview) : canonicalizeJson(preview)) === bytes;
}

function turnDate(simDate: string, turns: number, monthsPerTurn: number, day: number): string {
  const date = new Date(simDate);
  date.setUTCMonth(date.getUTCMonth() + monthsPerTurn * turns, 1);
  const end = new Date(date);
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  date.setUTCDate(Math.min(day, end.getUTCDate()));
  return date.toISOString().slice(0, 10);
}

export function nodePeriod(store: CampaignStore, nodeHash: string, tick: number, months: number) {
  const period = store.row("SELECT period_start,calendar_day FROM node_periods WHERE node_hash=?", nodeHash);
  if (period) {
    const start = String(period.period_start), calendarDay = Number(period.calendar_day);
    return { start, end: turnDate(start, 1, months, calendarDay), calendarDay };
  }
  // 仅既有旧节点需从根节点还原。下一次发布会将当前期初和原始日历锚点写入新节点。
  const root = store.row("SELECT sim_date,world_tick FROM timeline_nodes WHERE parent_hash IS NULL");
  if (!root) throw new RuntimeError("ERR_WORKFLOW", "旧存档缺少经济期初依据");
  const calendarDay = new Date(String(root.sim_date)).getUTCDate();
  const start = turnDate(String(root.sim_date), tick - Number(root.world_tick), months, calendarDay);
  return { start, end: turnDate(start, 1, months, calendarDay), calendarDay };
}

export function savePeriod(store: CampaignStore, key: string, period: { start: string; calendarDay: number }) {
  store.run("INSERT INTO node_periods VALUES(?,?,?)", key, period.start, period.calendarDay);
}
