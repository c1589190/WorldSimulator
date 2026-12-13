import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AgentContextFileContent,
  AgentContextProvider,
  AgentContextSearchAuditItem,
  AgentContextSeatSummary,
} from "@worldsim/runtime";
import { OocFeedbackStore } from "./ooc-feedback.js";
import { WorkspaceError, WorkspaceManager } from "./workspace.js";

export interface FileAgentContextProviderOptions {
  readonly workspaceBaseDir: string;
  readonly campaignId?: string | undefined;
  readonly searchCacheDbPath?: string | undefined;
  readonly oocFeedbackPath?: string | undefined;
}

function readSearchAudit(dbPath: string | undefined, seatId: string): readonly AgentContextSearchAuditItem[] {
  if (!dbPath || !existsSync(dbPath)) return [];
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare(
      `SELECT seq, round_id, sim_date, provider, op, query_or_url, cached, result_count,
              spoiler_flags_json, error_code, created_at
       FROM web_audit WHERE seat_id=? ORDER BY seq DESC LIMIT 80`,
    ).all(seatId);
    return rows.map(row => ({
      seq: Number(row.seq),
      round_id: String(row.round_id),
      sim_date: row.sim_date === null || row.sim_date === undefined ? null : String(row.sim_date),
      provider: String(row.provider),
      op: row.op === "fetch" ? "fetch" : "search",
      query_or_url: String(row.query_or_url),
      cached: Number(row.cached) === 1,
      result_count: Number(row.result_count),
      spoiler_flags: JSON.parse(String(row.spoiler_flags_json)) as string[],
      error_code: row.error_code === null || row.error_code === undefined ? null : String(row.error_code),
      created_at: String(row.created_at),
    }));
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

function discoverLatestCampaignId(baseDir: string): string | undefined {
  if (!existsSync(baseDir)) return undefined;
  const candidates: { campaignId: string; mtimeMs: number }[] = [];
  for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const metaPath = join(baseDir, entry.name, "workspace-meta.sqlite");
    if (!existsSync(metaPath)) continue;
    let campaignId: string | undefined;
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(metaPath, { readOnly: true });
      const row = db.prepare("SELECT campaign_id FROM workspace_seats LIMIT 1").get();
      if (row?.campaign_id) campaignId = String(row.campaign_id);
      else {
        const auditRow = db.prepare("SELECT campaign_id FROM workspace_audit LIMIT 1").get();
        if (auditRow?.campaign_id) campaignId = String(auditRow.campaign_id);
      }
    } catch {
      campaignId = undefined;
    } finally {
      db?.close();
    }
    if (campaignId) {
      candidates.push({ campaignId, mtimeMs: statSync(metaPath).mtimeMs });
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.campaignId;
}

export function createFileAgentContextProvider(
  options: FileAgentContextProviderOptions,
): AgentContextProvider & { close(): void } {
  const baseDir = resolve(options.workspaceBaseDir);
  let cachedManager: WorkspaceManager | undefined;
  let cachedCampaignId: string | undefined;

  function resolveManager(): WorkspaceManager | undefined {
    const targetCampaign = options.campaignId ?? discoverLatestCampaignId(baseDir);
    if (!targetCampaign) return undefined;
    if (cachedManager && cachedCampaignId === targetCampaign) return cachedManager;
    if (!options.campaignId && !existsSync(baseDir)) return undefined;
    cachedManager?.close();
    cachedManager = new WorkspaceManager({ baseDir, campaignId: targetCampaign });
    cachedCampaignId = targetCampaign;
    return cachedManager;
  }

  return {
    listSeats(): readonly string[] {
      const manager = resolveManager();
      return manager ? manager.listKnownSeats() : [];
    },

    seatSummary(seatId, feedbackAudience = "host"): AgentContextSeatSummary | null {
      const manager = resolveManager();
      if (!manager) return null;
      const ws = manager.viewerSeat(seatId, feedbackAudience);
      if (!ws) return null;
      const snapshot = ws.exportForViewer(80);
      const oocPath = options.oocFeedbackPath ?? join(manager.oocFeedbackDir, "ooc-feedback.jsonl");
      const oocStore = new OocFeedbackStore(oocPath);
      const oocRecords = oocStore.readAll({ seatId }).filter(row => feedbackAudience === "host" || (ws.seatId === seatId && row.participant_id === undefined) ||
        (typeof feedbackAudience === "object" && row.participant_id === feedbackAudience.participant_id && row.branch === feedbackAudience.branch)).reverse();

      return {
        seat_id: seatId,
        files: snapshot.files.map(file => ({
          path: file.path,
          bytes: file.bytes,
          writable: file.writable,
          sha256: file.sha256,
          updated_at: file.updated_at,
        })),
        recent_audit: snapshot.recent_audit.map(entry => ({
          seq: entry.seq,
          round_id: entry.round_id,
          op: entry.op,
          rel_path: entry.rel_path,
          bytes: entry.bytes,
          actor: entry.actor,
          created_at: entry.created_at,
        })),
        search_audit: ws.seatId === seatId || feedbackAudience === "host" ? readSearchAudit(options.searchCacheDbPath, seatId) : [],
        ooc_feedback: oocRecords.map(rec => ({
          feedback_id: rec.feedback_id,
          round_id: rec.round_id,
          ...(rec.sim_date !== undefined ? { sim_date: rec.sim_date } : {}),
          stage: rec.stage,
          model: rec.model,
          overall_assessment: rec.overall_assessment,
          items: rec.items,
          created_at: rec.created_at,
        })),
      };
    },

    readFile(seatId: string, relPath: string, audience: Parameters<AgentContextProvider["seatSummary"]>[1] = "host"): AgentContextFileContent | null {
      const manager = resolveManager();
      const workspace = manager?.viewerSeat(seatId, audience);
      if (!workspace) return null;
      try {
        const result = workspace.workspaceRead(relPath, { maxChars: 64_000 });
        return {
          seat_id: seatId,
          path: result.path,
          content: result.content,
          bytes: result.bytes,
          sha256: result.sha256,
          writable: result.writable,
          truncated: result.truncated,
        };
      } catch (error) {
        if (error instanceof WorkspaceError) return null;
        throw error;
      }
    },

    close(): void {
      cachedManager?.close();
      cachedManager = undefined;
      cachedCampaignId = undefined;
    },
  };
}
