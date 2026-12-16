import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

/** 旧库原样打开。新方案 A 对局在同一连接附加运行现场库，以回滚日志保证跨库事务。 */
export function attachSession(db: DatabaseSync, filename: string, separate: boolean) {
  const has = (name: string) => !!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?").get(name);
  const paired = has("session_link");
  const split = paired || (separate && !has("seat_operator_bindings") && filename !== ":memory:");
  if (!split) {
    db.exec("PRAGMA journal_mode=WAL");
    return { schema: "main", detached: false } as const;
  }
  const file = filename + ".sessions.sqlite";
  const detached = paired && !existsSync(file);
  if (!paired && existsSync(file)) throw new Error("同名运行现场已存在，请使用空目录");
  db.prepare("ATTACH DATABASE ? AS live").run(detached ? ":memory:" : file);
  db.exec("PRAGMA main.journal_mode=DELETE; PRAGMA live.journal_mode=DELETE");
  if (!paired) {
    const id = randomUUID();
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec("CREATE TABLE main.session_link(id TEXT PRIMARY KEY); CREATE TABLE live.session_link(id TEXT PRIMARY KEY)");
      db.prepare("INSERT INTO main.session_link VALUES(?)").run(id);
      db.prepare("INSERT INTO live.session_link VALUES(?)").run(id);
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  } else if (!detached && !db.prepare("SELECT 1 FROM main.session_link JOIN live.session_link USING(id)").get()) {
    throw new Error("运行现场与世界库不匹配");
  }
  return { schema: "live", detached } as const;
}

export function createSessionTables(db: DatabaseSync, schema: "main" | "live") {
  // SQLite 不支持跨库外键。分库存储时由原有分支、基点及任期检查限定会话。
  const branchRef = schema === "main" ? " REFERENCES branches(branch)" : "";
  const nodeRef = schema === "main" ? " REFERENCES timeline_nodes(node_hash)" : "";
  db.exec(`
      CREATE TABLE IF NOT EXISTS ${schema}.seat_operator_bindings (
        branch TEXT NOT NULL${branchRef}, seat TEXT NOT NULL, operator_type TEXT NOT NULL,
        operator_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, session_epoch INTEGER NOT NULL, bound_at TEXT NOT NULL,
        PRIMARY KEY(branch, seat)
      );
      CREATE TABLE IF NOT EXISTS ${schema}.delivery_drafts (
        draft_id TEXT NOT NULL, version INTEGER NOT NULL, branch TEXT NOT NULL${branchRef},
        seat TEXT NOT NULL, participant TEXT NOT NULL, scope_digest TEXT NOT NULL, binding_epoch INTEGER NOT NULL,
        kind TEXT NOT NULL, base_hash TEXT NOT NULL, round_id TEXT, payload_json TEXT NOT NULL,
        digest TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('draft','approved','delivered','stale','cancelled')),
        created_at TEXT NOT NULL, approved_at TEXT, PRIMARY KEY(draft_id,version)
      );
      CREATE TABLE IF NOT EXISTS ${schema}.deliveries (
        sequence INTEGER PRIMARY KEY, message_id TEXT NOT NULL UNIQUE, draft_id TEXT NOT NULL, version INTEGER NOT NULL,
        sent_at TEXT NOT NULL, read_at TEXT, UNIQUE(draft_id,version),
        FOREIGN KEY(draft_id,version) REFERENCES delivery_drafts(draft_id,version)
      );
      CREATE INDEX IF NOT EXISTS ${schema}.delivery_audience ON delivery_drafts(branch, seat, participant);
      CREATE TABLE IF NOT EXISTS ${schema}.seat_letters (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT NOT NULL UNIQUE,
        branch TEXT NOT NULL${branchRef},
        sender_seat TEXT NOT NULL,
        sender_participant TEXT NOT NULL,
        recipient_seat TEXT NOT NULL,
        recipient_participant TEXT NOT NULL,
        content_digest TEXT NOT NULL,
        body TEXT NOT NULL,
        phase TEXT NOT NULL CHECK(phase IN ('activity','decision')),
        phase_id TEXT NOT NULL,
        base_hash TEXT NOT NULL${nodeRef},
        reply_to TEXT REFERENCES seat_letters(message_id),
        sent_at TEXT NOT NULL,
        read_at TEXT,
        handled_at TEXT,
        handling TEXT CHECK(handling IN ('confirmed','replied'))
      );
      CREATE INDEX IF NOT EXISTS ${schema}.seat_letters_inbox ON seat_letters(branch,recipient_seat,recipient_participant,sequence);
      CREATE INDEX IF NOT EXISTS ${schema}.seat_letters_pending ON seat_letters(branch,sequence) WHERE handled_at IS NULL;
      CREATE TABLE IF NOT EXISTS ${schema}.assistance_events (
        seq INTEGER PRIMARY KEY, round_id TEXT NOT NULL, seat TEXT NOT NULL, operator_hash TEXT NOT NULL,
        topic TEXT NOT NULL, actor TEXT NOT NULL, request_id TEXT NOT NULL, request_hash TEXT NOT NULL,
        body TEXT NOT NULL, version TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL,
        UNIQUE(round_id,seat,operator_hash,topic,actor,request_id)
      );
      CREATE TRIGGER IF NOT EXISTS ${schema}.assistance_no_update BEFORE UPDATE ON assistance_events
        BEGIN SELECT RAISE(ABORT,'immutable assistance event'); END;
      CREATE TRIGGER IF NOT EXISTS ${schema}.assistance_no_delete BEFORE DELETE ON assistance_events
        BEGIN SELECT RAISE(ABORT,'immutable assistance event'); END;
      CREATE TABLE IF NOT EXISTS ${schema}.gm_questions (
        question_id TEXT PRIMARY KEY,
        branch TEXT NOT NULL${branchRef},
        phase_id TEXT NOT NULL,
        phase TEXT NOT NULL CHECK(phase IN ('activity','decision')),
        seat TEXT NOT NULL,
        participant TEXT NOT NULL,
        base_hash TEXT NOT NULL${nodeRef},
        content TEXT NOT NULL,
        opened_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ${schema}.gm_questions_audience ON gm_questions(branch,seat,participant,opened_at);
      CREATE TABLE IF NOT EXISTS ${schema}.gm_question_answers (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        question_id TEXT NOT NULL REFERENCES gm_questions(question_id),
        request_id TEXT NOT NULL,
        content TEXT NOT NULL,
        answered_at TEXT NOT NULL,
        UNIQUE(question_id,request_id)
      );
      CREATE TABLE IF NOT EXISTS ${schema}.gm_answer_inputs (
        sequence INTEGER NOT NULL REFERENCES gm_question_answers(sequence),
        phase_id TEXT NOT NULL, received_at TEXT NOT NULL, PRIMARY KEY(sequence,phase_id)
      );
      CREATE TABLE IF NOT EXISTS ${schema}.transport_publications (
        message_id TEXT PRIMARY KEY REFERENCES deliveries(message_id),
        scope_json TEXT NOT NULL,
        projection_version INTEGER NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS ${schema}.transport_publication_no_update BEFORE UPDATE ON transport_publications
        BEGIN SELECT RAISE(ABORT, 'transport publication is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS ${schema}.transport_publication_no_delete BEFORE DELETE ON transport_publications
        BEGIN SELECT RAISE(ABORT, 'transport publication is immutable'); END;
      CREATE TABLE IF NOT EXISTS ${schema}.participant_inbox_credentials (
        token_hash TEXT PRIMARY KEY, branch TEXT NOT NULL${branchRef},
        seat TEXT NOT NULL, participant TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ${schema}.government_binding_subjects (
        token_hash TEXT PRIMARY KEY, person TEXT NOT NULL, appointment TEXT NOT NULL, office TEXT NOT NULL, participant TEXT NOT NULL
      );
  `);
}
