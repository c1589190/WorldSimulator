import { type WorkspaceAuditEntry, type WorkspaceLimits } from "./contracts.js";
import { DatabaseSync } from "node:sqlite";
import { SeatWorkspace, toSafeSegment, sha256Hex } from "./files.js";
import { join, resolve, posix } from "node:path";
import { mkdirSync, chmodSync } from "node:fs";

import { rowToAuditEntry } from "./audit.js";

export class WorkspaceManager {
  readonly campaignId: string;
  readonly campaignDir: string;
  readonly workspacesDir: string;
  readonly oocFeedbackDir: string;
  private readonly db: DatabaseSync;
  private readonly limits: WorkspaceLimits | undefined;
  private readonly seats = new Map<string, SeatWorkspace>();

  constructor(options: { readonly baseDir: string; readonly campaignId: string; readonly limits?: WorkspaceLimits | undefined }) {
    this.campaignId = options.campaignId;
    const safeCampaign = toSafeSegment(options.campaignId, false);
    this.campaignDir = join(resolve(options.baseDir), safeCampaign);
    this.workspacesDir = join(this.campaignDir, "workspaces");
    this.oocFeedbackDir = join(this.campaignDir, "ooc-feedback");
    this.limits = options.limits;

    mkdirSync(this.campaignDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.workspacesDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.oocFeedbackDir, { recursive: true, mode: 0o700 });

    const dbPath = join(this.campaignDir, "workspace-meta.sqlite");
    this.db = new DatabaseSync(dbPath);
    chmodSync(dbPath, 0o600);
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS workspace_seats (
        campaign_id TEXT NOT NULL,
        seat_id TEXT NOT NULL,
        safe_dir TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(campaign_id, seat_id)
      );
      CREATE TABLE IF NOT EXISTS workspace_owners (
        campaign_id TEXT NOT NULL,
        private_id TEXT NOT NULL,
        seat_id TEXT NOT NULL,
        participant_id TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(campaign_id, private_id)
      );
      CREATE TABLE IF NOT EXISTS workspace_audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id TEXT NOT NULL,
        seat_id TEXT NOT NULL,
        round_id TEXT,
        op TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        sha256 TEXT,
        actor TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_workspace_audit_lookup
        ON workspace_audit(campaign_id, seat_id, seq DESC);
      CREATE TABLE IF NOT EXISTS workspace_snapshots (
        campaign_id TEXT NOT NULL,
        seat_id TEXT NOT NULL,
        node_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        manifest_json TEXT NOT NULL,
        PRIMARY KEY(campaign_id, seat_id, node_hash)
      );
      CREATE TABLE IF NOT EXISTS workspace_blobs (
        sha256 TEXT PRIMARY KEY,
        content BLOB NOT NULL
      );
      PRAGMA user_version=1;
    `);
  }

  seat(seatId: string, participantId?: string): SeatWorkspace {
    if (participantId !== undefined) {
      // 运行时参与者编号涵盖分支、席位、实际任职人和操作者。新任仅接收正式交接。
      const privateId = "participant/" + sha256Hex(JSON.stringify([seatId, participantId]));
      this.db.prepare(`INSERT INTO workspace_owners VALUES(?,?,?,?,?)
        ON CONFLICT(campaign_id,private_id) DO UPDATE SET updated_at=excluded.updated_at`)
        .run(this.campaignId, privateId, seatId, participantId, new Date().toISOString());
      return this.openSeat(privateId);
    }
    return this.openSeat(seatId);
  }

  private openSeat(seatId: string): SeatWorkspace {
    const cached = this.seats.get(seatId);
    if (cached) {
      cached.ensureInitialized();
      return cached;
    }
    const safeSeatDir = toSafeSegment(seatId, true);
    const rootDir = join(this.workspacesDir, safeSeatDir);
    const rootRelative = posix.join("workspaces", safeSeatDir);
    const ws = new SeatWorkspace({
      campaignId: this.campaignId,
      seatId,
      rootDir,
      rootRelative,
      db: this.db,
      limits: this.limits,
    });
    ws.ensureInitialized();
    this.db.prepare(
      "INSERT OR IGNORE INTO workspace_seats(campaign_id, seat_id, safe_dir, created_at) VALUES(?, ?, ?, ?)",
    ).run(this.campaignId, seatId, safeSeatDir, new Date().toISOString());
    this.seats.set(seatId, ws);
    return ws;
  }

  listKnownSeats(): readonly string[] {
    return this.db.prepare(
      `SELECT DISTINCT COALESCE(o.seat_id,s.seat_id) AS seat_id FROM workspace_seats s
       LEFT JOIN workspace_owners o ON o.campaign_id=s.campaign_id AND o.private_id=s.seat_id
       WHERE s.campaign_id=? ORDER BY seat_id`,
    ).all(this.campaignId).map(row => String(row.seat_id));
  }

  viewerSeat(seatId: string, audience: "host" | "spectator" | { readonly participant_id: string }) {
    if (!this.listKnownSeats().includes(seatId)) return;
    const owners = this.db.prepare(`SELECT private_id, participant_id FROM workspace_owners
      WHERE campaign_id=? AND seat_id=? ORDER BY updated_at DESC, rowid DESC`).all(this.campaignId, seatId);
    if (!owners.length) return this.openSeat(seatId);
    const owner = audience === "host" ? owners[0] : audience === "spectator" ? undefined :
      owners.find(row => row.participant_id === audience.participant_id);
    return owner && this.openSeat(String(owner.private_id));
  }

  auditLog(options?: {
    readonly seatId?: string | undefined;
    readonly roundId?: string | undefined;
    readonly limit?: number | undefined;
  }): readonly WorkspaceAuditEntry[] {
    const clauses = ["campaign_id = ?"];
    const params: (string | number)[] = [this.campaignId];
    if (options?.seatId) {
      clauses.push("seat_id = ?");
      params.push(options.seatId);
    }
    if (options?.roundId) {
      clauses.push("round_id = ?");
      params.push(options.roundId);
    }
    const limit = Math.max(1, Math.min(options?.limit ?? 100, 1000));
    params.push(limit);
    const rows = this.db.prepare(
      `SELECT seq, campaign_id, seat_id, round_id, op, rel_path, bytes, sha256, actor, created_at
       FROM workspace_audit WHERE ${clauses.join(" AND ")} ORDER BY seq DESC LIMIT ?`,
    ).all(...params);
    return rows.map(rowToAuditEntry);
  }

  close(): void {
    this.seats.clear();
    this.db.close();
  }
}
