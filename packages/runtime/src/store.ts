import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { canonicalizeJson, mergeMapTopology, type CanonicalWorldSnapshot, type Id, type MapTopology, type TopologyDelta } from "@worldsim/core";
import { useGovernmentSeats } from "./government-seats.js";
import type { CampaignSettings, TimelineNode, TimelineSummary } from "./contracts.js";

export type Row = Readonly<Record<string, null | string | number>>;

export function digest(value: unknown): string {
  return "sha256:" + createHash("sha256").update(canonicalizeJson(value)).digest("hex");
}

export function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function newToken(): string { return randomBytes(32).toString("base64url"); }

function parse<T>(value: Row[string] | undefined): T {
  if (typeof value !== "string") throw new Error("存档列缺值");
  return JSON.parse(value) as T;
}

function node(row: Row): TimelineNode {
  return {
    node_hash: String(row.node_hash), branch: String(row.branch), parent_node_hash: row.parent_hash as string | null,
    sim_date: String(row.sim_date), state_hash: String(row.state_hash), snapshot: parse(row.snapshot_json),
  };
}

export class CampaignStore {
  readonly #db: DatabaseSync;

  constructor(filename: string) {
    this.#db = new DatabaseSync(filename);
    this.#db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;

      CREATE TABLE IF NOT EXISTS campaign (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), config_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS credentials (token_hash TEXT PRIMARY KEY, role TEXT NOT NULL CHECK(role IN ('host', 'spectator')));
      CREATE TABLE IF NOT EXISTS timeline_nodes (
        node_hash TEXT PRIMARY KEY, branch TEXT NOT NULL, parent_hash TEXT REFERENCES timeline_nodes(node_hash),
        world_tick INTEGER NOT NULL, sim_date TEXT NOT NULL, state_hash TEXT NOT NULL, snapshot_json TEXT NOT NULL,
        bundle_digest TEXT, bundle_json TEXT, preview_json TEXT, replay_input_json TEXT, created_at TEXT NOT NULL,
        UNIQUE(branch, bundle_digest)
      );
      CREATE TABLE IF NOT EXISTS branches (
        branch TEXT PRIMARY KEY, head_hash TEXT NOT NULL REFERENCES timeline_nodes(node_hash), epoch INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS seat_operator_bindings (
        branch TEXT NOT NULL REFERENCES branches(branch), seat TEXT NOT NULL, operator_type TEXT NOT NULL,
        operator_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, session_epoch INTEGER NOT NULL, bound_at TEXT NOT NULL,
        PRIMARY KEY(branch, seat)
      );
      CREATE TABLE IF NOT EXISTS rounds (
        round_id TEXT PRIMARY KEY, branch TEXT NOT NULL REFERENCES branches(branch), base_hash TEXT NOT NULL REFERENCES timeline_nodes(node_hash),
        epoch INTEGER NOT NULL, turn INTEGER NOT NULL, deadline TEXT NOT NULL, frozen_at TEXT,
        UNIQUE(branch, base_hash, epoch)
      );
      CREATE TABLE IF NOT EXISTS briefings (
        round_id TEXT NOT NULL REFERENCES rounds(round_id), seat TEXT NOT NULL, packet_json TEXT NOT NULL, issued_at TEXT NOT NULL,
        PRIMARY KEY(round_id, seat)
      );
      CREATE TABLE IF NOT EXISTS submissions (
        round_id TEXT NOT NULL REFERENCES rounds(round_id), seat TEXT NOT NULL, submission_id TEXT NOT NULL,
        decision_json TEXT NOT NULL, content_hash TEXT NOT NULL, frozen_at TEXT,
        PRIMARY KEY(round_id, seat)
      );
      CREATE TABLE IF NOT EXISTS seat_attempt_failures (
        round_id TEXT NOT NULL REFERENCES rounds(round_id), seat TEXT NOT NULL, failure_json TEXT NOT NULL,
        PRIMARY KEY(round_id, seat)
      );
      CREATE TABLE IF NOT EXISTS formal_responses (
        round_id TEXT NOT NULL REFERENCES rounds(round_id), offer_id TEXT NOT NULL,
        sender TEXT NOT NULL, recipient TEXT NOT NULL, proposal TEXT NOT NULL,
        response TEXT CHECK(response IN ('accepted','rejected')),
        PRIMARY KEY(round_id,offer_id)
      );
      CREATE TABLE IF NOT EXISTS scenario_events (
        round_id TEXT NOT NULL REFERENCES rounds(round_id), event_id TEXT NOT NULL, event_json TEXT NOT NULL,
        PRIMARY KEY(round_id,event_id)
      );
      CREATE TABLE IF NOT EXISTS previews (
        bundle_digest TEXT PRIMARY KEY, round_id TEXT NOT NULL REFERENCES rounds(round_id),
        bundle_json TEXT NOT NULL, context_hash TEXT NOT NULL, replay_input_json TEXT NOT NULL,
        preview_json TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS failed_previews (
        failure_id INTEGER PRIMARY KEY, round_id TEXT NOT NULL REFERENCES rounds(round_id),
        bundle_json TEXT NOT NULL, replay_input_json TEXT NOT NULL, error_json TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS factual_receipts (
        node_hash TEXT NOT NULL REFERENCES timeline_nodes(node_hash), audience TEXT NOT NULL, receipt_json TEXT NOT NULL,
        PRIMARY KEY(node_hash, audience)
      );
      CREATE TABLE IF NOT EXISTS withdrawals (
        branch TEXT NOT NULL REFERENCES branches(branch), node_hash TEXT NOT NULL REFERENCES timeline_nodes(node_hash),
        epoch INTEGER NOT NULL, withdrawn_at TEXT NOT NULL, PRIMARY KEY(branch, epoch)
      );
      CREATE TABLE IF NOT EXISTS narrative_reports (
        node_hash TEXT NOT NULL REFERENCES timeline_nodes(node_hash), audience TEXT NOT NULL, version INTEGER NOT NULL,
        text_markdown TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(node_hash, audience, version),
        FOREIGN KEY(node_hash, audience) REFERENCES factual_receipts(node_hash, audience)
      );
      CREATE TABLE IF NOT EXISTS round_preparations (
        round_id TEXT PRIMARY KEY, branch TEXT NOT NULL REFERENCES branches(branch),
        base_hash TEXT NOT NULL REFERENCES timeline_nodes(node_hash), epoch INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('preparing','locked','accepting','frozen','committed','void')),
        seats_json TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_round_preparation ON round_preparations(branch)
        WHERE state IN ('preparing','locked','accepting','frozen');
      CREATE TABLE IF NOT EXISTS delivery_drafts (
        draft_id TEXT NOT NULL, version INTEGER NOT NULL, branch TEXT NOT NULL REFERENCES branches(branch),
        seat TEXT NOT NULL, participant TEXT NOT NULL, scope_digest TEXT NOT NULL, binding_epoch INTEGER NOT NULL,
        kind TEXT NOT NULL, base_hash TEXT NOT NULL, round_id TEXT, payload_json TEXT NOT NULL,
        digest TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('draft','approved','delivered','stale','cancelled')),
        created_at TEXT NOT NULL, approved_at TEXT, PRIMARY KEY(draft_id,version)
      );
      CREATE TABLE IF NOT EXISTS deliveries (
        sequence INTEGER PRIMARY KEY, message_id TEXT NOT NULL UNIQUE, draft_id TEXT NOT NULL, version INTEGER NOT NULL,
        sent_at TEXT NOT NULL, read_at TEXT, UNIQUE(draft_id,version),
        FOREIGN KEY(draft_id,version) REFERENCES delivery_drafts(draft_id,version)
      );
      CREATE INDEX IF NOT EXISTS delivery_audience ON delivery_drafts(branch, seat, participant);
      CREATE TABLE IF NOT EXISTS seat_letters (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT NOT NULL UNIQUE,
        branch TEXT NOT NULL REFERENCES branches(branch),
        sender_seat TEXT NOT NULL,
        sender_participant TEXT NOT NULL,
        recipient_seat TEXT NOT NULL,
        recipient_participant TEXT NOT NULL,
        content_digest TEXT NOT NULL,
        body TEXT NOT NULL,
        phase TEXT NOT NULL CHECK(phase IN ('activity','decision')),
        phase_id TEXT NOT NULL,
        base_hash TEXT NOT NULL REFERENCES timeline_nodes(node_hash),
        reply_to TEXT REFERENCES seat_letters(message_id),
        sent_at TEXT NOT NULL,
        read_at TEXT,
        handled_at TEXT,
        handling TEXT CHECK(handling IN ('confirmed','replied'))
      );
      CREATE INDEX IF NOT EXISTS seat_letters_inbox ON seat_letters(branch,recipient_seat,recipient_participant,sequence);
      CREATE INDEX IF NOT EXISTS seat_letters_pending ON seat_letters(branch,sequence) WHERE handled_at IS NULL;
      CREATE TABLE IF NOT EXISTS phase_cutoffs (
        phase_id TEXT PRIMARY KEY,
        branch TEXT NOT NULL REFERENCES branches(branch),
        announced_at TEXT NOT NULL,
        previous_deadline TEXT NOT NULL,
        deadline TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS gm_questions (
        question_id TEXT PRIMARY KEY,
        branch TEXT NOT NULL REFERENCES branches(branch),
        phase_id TEXT NOT NULL,
        phase TEXT NOT NULL CHECK(phase IN ('activity','decision')),
        seat TEXT NOT NULL,
        participant TEXT NOT NULL,
        base_hash TEXT NOT NULL REFERENCES timeline_nodes(node_hash),
        content TEXT NOT NULL,
        opened_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS gm_questions_audience ON gm_questions(branch,seat,participant,opened_at);
      CREATE TABLE IF NOT EXISTS trade_agreements (
        agreement_id TEXT PRIMARY KEY, branch TEXT NOT NULL REFERENCES branches(branch), phase_id TEXT NOT NULL,
        base_hash TEXT NOT NULL REFERENCES timeline_nodes(node_hash), parties TEXT NOT NULL, terms TEXT NOT NULL,
        approvals TEXT NOT NULL, signed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS trade_agreements_branch ON trade_agreements(branch);
      CREATE TABLE IF NOT EXISTS gm_question_answers (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        question_id TEXT NOT NULL REFERENCES gm_questions(question_id),
        request_id TEXT NOT NULL,
        content TEXT NOT NULL,
        answered_at TEXT NOT NULL,
        UNIQUE(question_id,request_id)
      );
      CREATE TABLE IF NOT EXISTS transport_publications (
        message_id TEXT PRIMARY KEY REFERENCES deliveries(message_id),
        scope_json TEXT NOT NULL,
        projection_version INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS transport_read_overrides (
        branch TEXT NOT NULL REFERENCES branches(branch), seat TEXT NOT NULL, scope_json TEXT NOT NULL,
        PRIMARY KEY(branch,seat)
      );
      CREATE TRIGGER IF NOT EXISTS transport_publication_no_update BEFORE UPDATE ON transport_publications
        BEGIN SELECT RAISE(ABORT, 'transport publication is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS transport_publication_no_delete BEFORE DELETE ON transport_publications
        BEGIN SELECT RAISE(ABORT, 'transport publication is immutable'); END;
      CREATE TABLE IF NOT EXISTS participant_inbox_credentials (
        token_hash TEXT PRIMARY KEY, branch TEXT NOT NULL REFERENCES branches(branch),
        seat TEXT NOT NULL, participant TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS submission_participants (
        round_id TEXT NOT NULL, seat TEXT NOT NULL, participant TEXT NOT NULL, PRIMARY KEY(round_id,seat),
        FOREIGN KEY(round_id,seat) REFERENCES submissions(round_id,seat)
      );
      CREATE TABLE IF NOT EXISTS preparation_amendments (
        node_hash TEXT PRIMARY KEY REFERENCES timeline_nodes(node_hash), amendment_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS government_binding_subjects (
        token_hash TEXT PRIMARY KEY, person TEXT NOT NULL, appointment TEXT NOT NULL, office TEXT NOT NULL, participant TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS government_drafts (
        draft_id TEXT NOT NULL, version INTEGER NOT NULL, branch TEXT NOT NULL REFERENCES branches(branch),
        base_hash TEXT NOT NULL REFERENCES timeline_nodes(node_hash), change_json TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('draft','superseded','cancelled','committed')), created_at TEXT NOT NULL,
        PRIMARY KEY(draft_id,version)
      );
      CREATE TABLE IF NOT EXISTS political_requests (
        branch TEXT NOT NULL REFERENCES branches(branch), participant TEXT NOT NULL, request_id TEXT NOT NULL,
        matter_id TEXT NOT NULL, fingerprint TEXT NOT NULL, request_digest TEXT NOT NULL, record_json TEXT NOT NULL,
        PRIMARY KEY(branch,participant,request_id)
      );
      CREATE TABLE IF NOT EXISTS government_changes (
        node_hash TEXT PRIMARY KEY REFERENCES timeline_nodes(node_hash), draft_id TEXT NOT NULL,
        version INTEGER NOT NULL, digest TEXT NOT NULL UNIQUE,
        FOREIGN KEY(draft_id,version) REFERENCES government_drafts(draft_id,version)
      );
      CREATE TABLE IF NOT EXISTS map_drafts (
        draft_id TEXT NOT NULL, version INTEGER NOT NULL, branch TEXT NOT NULL REFERENCES branches(branch),
        base_hash TEXT NOT NULL REFERENCES timeline_nodes(node_hash), change_json TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('draft','superseded','cancelled','committed')), created_at TEXT NOT NULL,
        PRIMARY KEY(draft_id,version)
      );
      CREATE TABLE IF NOT EXISTS map_changes (
        node_hash TEXT PRIMARY KEY REFERENCES timeline_nodes(node_hash), draft_id TEXT NOT NULL, version INTEGER NOT NULL,
        digest TEXT NOT NULL UNIQUE, resolved_patch_json TEXT NOT NULL, topology_delta_json TEXT NOT NULL,
        diff_summary_json TEXT NOT NULL, approval_context_json TEXT NOT NULL,
        FOREIGN KEY(draft_id,version) REFERENCES map_drafts(draft_id,version), UNIQUE(draft_id,version)
      );
      CREATE TRIGGER IF NOT EXISTS map_change_no_update BEFORE UPDATE ON map_changes
        BEGIN SELECT RAISE(ABORT, 'map change is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS map_change_no_delete BEFORE DELETE ON map_changes
        BEGIN SELECT RAISE(ABORT, 'map change is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS map_draft_content_immutable
        BEFORE UPDATE OF draft_id,version,branch,base_hash,change_json,created_at ON map_drafts
        BEGIN SELECT RAISE(ABORT, 'map draft content is immutable'); END;
      CREATE TABLE IF NOT EXISTS workflow_migrations (version INTEGER PRIMARY KEY);
      INSERT OR IGNORE INTO workflow_migrations VALUES (1);
      CREATE TRIGGER IF NOT EXISTS timeline_no_update BEFORE UPDATE ON timeline_nodes
        BEGIN SELECT RAISE(ABORT, 'timeline node is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS timeline_no_delete BEFORE DELETE ON timeline_nodes
        BEGIN SELECT RAISE(ABORT, 'timeline node is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS briefing_no_update BEFORE UPDATE ON briefings
        BEGIN SELECT RAISE(ABORT, 'briefing is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS briefing_no_delete BEFORE DELETE ON briefings
        BEGIN SELECT RAISE(ABORT, 'briefing is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS factual_no_update BEFORE UPDATE ON factual_receipts
        BEGIN SELECT RAISE(ABORT, 'factual receipt is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS factual_no_delete BEFORE DELETE ON factual_receipts
        BEGIN SELECT RAISE(ABORT, 'factual receipt is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS frozen_no_update BEFORE UPDATE ON submissions WHEN OLD.frozen_at IS NOT NULL
        BEGIN SELECT RAISE(ABORT, 'frozen submission is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS frozen_no_delete BEFORE DELETE ON submissions WHEN OLD.frozen_at IS NOT NULL
        BEGIN SELECT RAISE(ABORT, 'frozen submission is immutable'); END;

      CREATE TABLE IF NOT EXISTS activity_rounds (
        activity_round_id TEXT PRIMARY KEY,
        branch TEXT NOT NULL REFERENCES branches(branch),
        base_hash TEXT NOT NULL REFERENCES timeline_nodes(node_hash),
        turn INTEGER NOT NULL,
        sim_date TEXT NOT NULL,
        deadline TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('open','closed')),
        seats_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        closed_at TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_open_activity_round ON activity_rounds(branch)
        WHERE state = 'open';
      CREATE TABLE IF NOT EXISTS activity_submissions (
        activity_round_id TEXT NOT NULL REFERENCES activity_rounds(activity_round_id),
        seat TEXT NOT NULL,
        participant TEXT NOT NULL,
        submission_id TEXT NOT NULL,
        submission_json TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        submitted_at TEXT NOT NULL,
        PRIMARY KEY(activity_round_id, seat)
      );
    `);
  }

  close(): void { this.#db.close(); }

  transaction<T>(callback: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = callback();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  row(sql: string, ...params: SQLInputValue[]): Row | undefined { return this.#db.prepare(sql).get(...params) as Row | undefined; }

  rows(sql: string, ...params: SQLInputValue[]): Row[] { return this.#db.prepare(sql).all(...params) as Row[]; }

  run(sql: string, ...params: SQLInputValue[]): number {
    return Number(this.#db.prepare(sql).run(...params).changes);
  }

  settings(at?: Id | TimelineNode): CampaignSettings {
    const configured = parse<CampaignSettings>(this.row("SELECT config_json FROM campaign WHERE singleton = 1")?.config_json);
    return useGovernmentSeats(configured, typeof at === "string" ? this.head(at) : at);
  }

  transportOverride(branch: Id, seat: Id) {
    const row = this.row("SELECT scope_json FROM transport_read_overrides WHERE branch=? AND seat=?", branch, seat);
    return row ? parse<Pick<import("./contracts.js").VisibilityScope, "owned_actor_ids" | "transport_dispatch">>(row.scope_json) : undefined;
  }

  initialize(config: CampaignSettings, opening: CanonicalWorldSnapshot, date: string, now: string): string {
    return this.transaction(() => {
      if (this.row("SELECT 1 AS exists_flag FROM campaign WHERE singleton = 1")) throw new Error("对局已初始化");
      const rootToken = newToken();
      const stateHash = digest(opening);
      const nodeHash = digest(["root", date, stateHash]);
      this.run("INSERT INTO campaign VALUES(1, ?)", canonicalizeJson(config));
      this.run("INSERT INTO credentials VALUES(?, 'host')", tokenHash(rootToken));
      this.run(`INSERT INTO timeline_nodes(node_hash,branch,parent_hash,world_tick,sim_date,state_hash,snapshot_json,created_at)
        VALUES(?, 'main', NULL, ?, ?, ?, ?, ?)`, nodeHash, opening.tick, date, stateHash, canonicalizeJson(opening), now);
      this.run("INSERT INTO branches(branch,head_hash) VALUES('main',?)", nodeHash);
      return rootToken;
    });
  }

  head(branch: Id): TimelineNode | undefined {
    const row = this.row("SELECT n.* FROM timeline_nodes n JOIN branches b ON b.head_hash=n.node_hash WHERE b.branch=?", branch);
    return row ? node(row) : undefined;
  }

  lookupNode(hash: string): TimelineNode | undefined {
    const row = this.row("SELECT * FROM timeline_nodes WHERE node_hash=?", hash);
    return row ? node(row) : undefined;
  }

  ancestors(hash: string, limit = -1): TimelineNode[] {
    return this.rows(`WITH RECURSIVE ancestors(hash, depth) AS (
      SELECT ?, 0 UNION ALL
      SELECT n.parent_hash, a.depth+1 FROM ancestors a JOIN timeline_nodes n ON n.node_hash=a.hash WHERE n.parent_hash IS NOT NULL
    ) SELECT n.* FROM ancestors a JOIN timeline_nodes n ON n.node_hash=a.hash ORDER BY a.depth LIMIT ?`, hash, limit).map(node);
  }

  hasAncestor(head: string, target: string): boolean {
    return Boolean(this.row(`WITH RECURSIVE ancestors(hash) AS (
      SELECT ? UNION ALL
      SELECT n.parent_hash FROM ancestors a JOIN timeline_nodes n ON n.node_hash=a.hash WHERE n.parent_hash IS NOT NULL
    ) SELECT hash FROM ancestors WHERE hash=? LIMIT 1`, head, target));
  }

  mapTopology(head: string, base: MapTopology | undefined): MapTopology | undefined {
    const deltas = this.rows(`WITH RECURSIVE lineage(hash,depth) AS (
      SELECT ?,0 UNION ALL
      SELECT n.parent_hash,l.depth+1 FROM lineage l JOIN timeline_nodes n ON n.node_hash=l.hash WHERE n.parent_hash IS NOT NULL
    ) SELECT c.topology_delta_json FROM lineage l JOIN map_changes c ON c.node_hash=l.hash ORDER BY l.depth DESC`, head);
    return deltas.reduce<MapTopology | undefined>((topology, row) => {
      const delta = parse<TopologyDelta>(row.topology_delta_json);
      return delta.provinces.length || delta.railways.length ? mergeMapTopology(topology, delta) : topology;
    }, base);
  }

  lineage(head: string, limit = -1): TimelineSummary[] {
    return this.rows(`WITH RECURSIVE lineage(hash,depth) AS (
      SELECT ?,0 UNION ALL
      SELECT n.parent_hash,l.depth+1 FROM lineage l JOIN timeline_nodes n ON n.node_hash=l.hash
      WHERE n.parent_hash IS NOT NULL AND (? < 0 OR l.depth + 1 < ?)
    ) SELECT n.node_hash,n.branch,n.sim_date,n.world_tick FROM lineage l JOIN timeline_nodes n ON n.node_hash=l.hash
      ORDER BY l.depth`, head, limit, limit).reverse().map(row => ({
      node_hash: String(row.node_hash), branch: String(row.branch), sim_date: String(row.sim_date), tick: Number(row.world_tick),
    }));
  }

  archivedBriefings(head: string, seat: Id, limit = -1): Row[] {
    return this.rows(`WITH RECURSIVE lineage(hash, depth) AS (
      SELECT ?, 0 UNION ALL
      SELECT n.parent_hash, l.depth+1 FROM lineage l JOIN timeline_nodes n ON n.node_hash=l.hash WHERE n.parent_hash IS NOT NULL
    ) SELECT b.packet_json,b.issued_at,b.round_id,n.node_hash FROM lineage l JOIN timeline_nodes n ON n.node_hash=l.hash
      JOIN briefings b ON b.round_id=json_extract(n.bundle_json, '$.round_id') AND b.seat=?
      ORDER BY l.depth LIMIT ?`, head, seat, limit);
  }

  currentRound(branch: Id): Row | undefined {
    return this.row(`SELECT r.* FROM rounds r JOIN branches b
      ON b.branch=r.branch AND b.head_hash=r.base_hash AND b.epoch=r.epoch
      JOIN round_preparations p ON p.round_id=r.round_id AND p.state IN ('accepting','frozen') WHERE b.branch=?`, branch);
  }
}
