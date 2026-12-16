import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { DecisionSubmission, SeatMessage } from "@worldsim/runtime";

export interface DecisionMemoryNote {
  readonly goals?: readonly string[] | undefined;
  readonly judgments?: readonly string[] | undefined;
  readonly commitments?: readonly string[] | undefined;
  readonly pending?: readonly string[] | undefined;
}

export interface ModelUsage {
  readonly prompt_tokens: number | null;
  readonly cached_tokens: number | null;
}

export interface PoliticalPlan {
  readonly model_source?: DecisionSubmission["model_source"];
  readonly actions: readonly { readonly grant: string; readonly input: unknown }[];
  readonly strategy?: string | undefined;
  readonly complete?: boolean;
}

const memoryTables = new Set(["political_plans", "messages", "attempts", "failures", "model_usage", "context_owners"]);

export class DecisionMemory {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    const tables = this.db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
    if (tables.some(table => !memoryTables.has(String(table.name)))) {
      this.db.close();
      throw new Error("决策人记忆必须使用独立的 SQLite 文件");
    }
    if (path !== ":memory:") chmodSync(path, 0o600);
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS context_owners (context TEXT PRIMARY KEY, owner TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (
        context TEXT NOT NULL, sequence INTEGER NOT NULL, message_id TEXT NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY(context,message_id)
      );
      CREATE TABLE IF NOT EXISTS attempts (
        context TEXT NOT NULL, round_id TEXT NOT NULL, decision TEXT NOT NULL, memory TEXT,
        content_hash TEXT, PRIMARY KEY(context,round_id)
      );
      CREATE TABLE IF NOT EXISTS failures (
        sequence INTEGER PRIMARY KEY, context TEXT NOT NULL, round_id TEXT, reason TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS model_usage (
        sequence INTEGER PRIMARY KEY, context TEXT NOT NULL, round_id TEXT NOT NULL, seat_id TEXT NOT NULL,
        model TEXT NOT NULL, request_id TEXT, prompt_tokens INTEGER, cached_tokens INTEGER, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS political_plans (
        context TEXT NOT NULL, docket TEXT NOT NULL, plan TEXT NOT NULL, complete INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(context,docket)
      );
      PRAGMA user_version=3;
    `);
  }

  associateOwner(context: string, owner: string): void {
    this.db.prepare("INSERT INTO context_owners VALUES(?,?) ON CONFLICT(context) DO NOTHING").run(context, owner);
  }

  close(): void { this.db.close(); }

  cursor(context: string): number {
    return Number(this.db.prepare("SELECT MAX(sequence) AS cursor FROM messages WHERE context=?").get(context)?.cursor ?? 0);
  }

  receive(context: string, messages: readonly SeatMessage[]): void {
    const insert = this.db.prepare("INSERT OR IGNORE INTO messages VALUES(?,?,?,?)");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const message of messages) insert.run(context, message.sequence, message.message_id, JSON.stringify(message));
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  messages(context: string): SeatMessage[] {
    return this.db.prepare("SELECT payload FROM messages WHERE context=? ORDER BY sequence").all(context)
      .map(row => JSON.parse(String(row.payload)) as SeatMessage);
  }

  prior(context: string) {
    return this.db.prepare(`SELECT decision,memory FROM attempts WHERE context=? AND content_hash IS NOT NULL
      ORDER BY rowid DESC LIMIT 8`).all(context).reverse().map(row => {
      const decision = JSON.parse(String(row.decision)) as DecisionSubmission;
      return { round_id: decision.round_id, turn: decision.turn, choices: decision.items, rationale: decision.rationale,
        grounded_in: decision.model_source?.message_ids, notes: row.memory ? JSON.parse(String(row.memory)) as DecisionMemoryNote : undefined };
    });
  }

  standing(context: string) {
    const select = this.db.prepare(`SELECT round_id,json_extract(memory, ?) AS entries FROM attempts
      WHERE context=? AND content_hash IS NOT NULL AND json_type(memory, ?)='array' ORDER BY rowid DESC LIMIT 1`);
    return Object.fromEntries(["goals", "judgments", "commitments", "pending"].flatMap(field => {
      const fieldPath = "$." + field;
      const row = select.get(fieldPath, context, fieldPath);
      return row ? [[field, { round_id: row.round_id, entries: JSON.parse(String(row.entries)) as string[] }]] : [];
    }));
  }

  unsettled(context: string): DecisionSubmission[] {
    return this.db.prepare("SELECT decision FROM attempts WHERE context=? AND content_hash IS NULL").all(context)
      .map(row => JSON.parse(String(row.decision)) as DecisionSubmission);
  }

  clearReturned(context: string, round: string, submissionId: string): void {
    // The authoritative original remains in the runtime's immutable return history.
    this.db.prepare(`DELETE FROM attempts WHERE context=? AND round_id=? AND json_extract(decision,'$.submission_id')=?`)
      .run(context, round, submissionId);
  }

  prepared(context: string, round: string): DecisionSubmission | undefined {
    const row = this.db.prepare("SELECT decision FROM attempts WHERE context=? AND round_id=?").get(context, round);
    return row ? JSON.parse(String(row.decision)) as DecisionSubmission : undefined;
  }

  prepare(context: string, round: string, decision: DecisionSubmission, notes?: DecisionMemoryNote): DecisionSubmission {
    this.db.prepare("INSERT OR IGNORE INTO attempts VALUES(?,?,?,?,NULL)")
      .run(context, round, JSON.stringify(decision), notes ? JSON.stringify(notes) : null);
    return this.prepared(context, round)!;
  }

  confirm(context: string, round: string, hash: string): void {
    this.db.prepare("UPDATE attempts SET content_hash=? WHERE context=? AND round_id=? AND content_hash IS NULL").run(hash, context, round);
  }

  politicalPlan(context: string, docket: string): PoliticalPlan | undefined {
    const row = this.db.prepare("SELECT plan, complete FROM political_plans WHERE context=? AND docket=?").get(context, docket);
    return row ? { ...JSON.parse(String(row.plan)) as PoliticalPlan, complete: row.complete === 1 } : undefined;
  }

  savePoliticalPlan(context: string, docket: string, plan: PoliticalPlan): PoliticalPlan {
    this.db.prepare("INSERT OR IGNORE INTO political_plans(context,docket,plan) VALUES(?,?,?)")
      .run(context, docket, JSON.stringify(plan));
    return this.politicalPlan(context, docket)!;
  }

  completePoliticalPlan(context: string, docket: string): void {
    this.db.prepare("UPDATE political_plans SET complete=1 WHERE context=? AND docket=?").run(context, docket);
  }

  politicalStrategy(context: string): string[] {
    return this.db.prepare("SELECT json_extract(plan, '$.strategy') AS strategy FROM political_plans WHERE context=? AND complete=1 ORDER BY rowid DESC LIMIT 8")
      .all(context).flatMap(row => typeof row.strategy === "string" ? [row.strategy] : []);
  }

  recordUsage(context: string, roundId: string, seatId: string, model: string, requestId: string | undefined, usage: ModelUsage): void {
    this.db.prepare(`INSERT INTO model_usage(context,round_id,seat_id,model,request_id,prompt_tokens,cached_tokens,created_at)
      VALUES(?,?,?,?,?,?,?,?)`).run(context, roundId, seatId, model, requestId ?? null,
      usage.prompt_tokens, usage.cached_tokens, new Date().toISOString());
  }

  fail(context: string, round: string | undefined, reason: string): void {
    this.db.prepare("INSERT INTO failures(context,round_id,reason,created_at) VALUES(?,?,?,?)")
      .run(context, round ?? null, reason, new Date().toISOString());
  }
}
