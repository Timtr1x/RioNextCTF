import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SCHEMA_SQL } from "./schema.ts";

export const DURABILITY_NOTES = {
  journal_mode: "WAL",
  synchronous: "NORMAL",
  assumption:
    "WAL + synchronous=NORMAL is durable across process crash on a functioning local volume; it is not a power-loss guarantee on all hardware. Do not copy the main DB file alone as a backup while WAL exists.",
};

export const LATEST_SCHEMA_VERSION = 7;

export interface StoreOptions {
  readOnly?: boolean;
}

export class Store {
  readonly db: DatabaseSync;
  readonly path: string;
  readonly readOnly: boolean;
  private txDepth = 0;

  constructor(path: string, options?: StoreOptions) {
    this.readOnly = Boolean(options?.readOnly);
    this.path = path;
    if (this.readOnly) {
      this.db = new DatabaseSync(path, { enableForeignKeyConstraints: true, readOnly: true });
      this.db.exec("PRAGMA busy_timeout = 5000;");
      return;
    }
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.db = new DatabaseSync(path, { enableForeignKeyConstraints: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.migrate();
    this.ensureMemoryFts();
  }

  private ensureMemoryFts(): void {
    this.db.exec(
      "CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(campaign_id UNINDEXED, entity_kind UNINDEXED, entity_id UNINDEXED, run_id UNINDEXED, title, content);",
    );
    const hasAny = this.db.prepare("SELECT 1 FROM memory_fts LIMIT 1").get();
    if (hasAny) return;
    const hasSource =
      this.db.prepare("SELECT 1 FROM observations LIMIT 1").get() ||
      this.db.prepare("SELECT 1 FROM facts LIMIT 1").get() ||
      this.db.prepare("SELECT 1 FROM findings LIMIT 1").get();
    if (!hasSource) return;
    this.transaction(() => {
      if (this.db.prepare("SELECT 1 FROM memory_fts LIMIT 1").get()) return;
      const insert = this.db.prepare(
        "INSERT INTO memory_fts(campaign_id, entity_kind, entity_id, run_id, title, content) VALUES (?, ?, ?, ?, ?, ?)",
      );
      const obsRows = this.db
        .prepare("SELECT id, campaign_id, source_run_id, subject, body_json FROM observations")
        .all() as { id: string; campaign_id: string; source_run_id: string | null; subject: string; body_json: string }[];
      for (const r of obsRows) {
        const kind = r.subject.startsWith("tool_raw:") ? "tool_trace" : "observation";
        let content = r.body_json ?? "";
        try {
          const parsed = JSON.parse(content) as unknown;
          if (typeof parsed === "string") content = parsed;
          else content = content.replace(/\\[nrt]/g, " ");
        } catch {
          content = content.replace(/\\[nrt]/g, " ");
        }
        insert.run(r.campaign_id, kind, r.id, r.source_run_id ?? "", r.subject, content);
      }
      const factRows = this.db
        .prepare("SELECT id, campaign_id, source_run_id, fact_key, proposition FROM facts")
        .all() as { id: string; campaign_id: string; source_run_id: string | null; fact_key: string | null; proposition: string }[];
      for (const r of factRows) {
        insert.run(r.campaign_id, "fact", r.id, r.source_run_id ?? "", r.fact_key ?? "", r.proposition ?? "");
      }
      const findingRows = this.db
        .prepare("SELECT id, campaign_id, source_run_id, dedup_key, claim, impact, scope_json, conditions_json FROM findings")
        .all() as {
        id: string;
        campaign_id: string;
        source_run_id: string | null;
        dedup_key: string;
        claim: string;
        impact: string | null;
        scope_json: string | null;
        conditions_json: string | null;
      }[];
      for (const r of findingRows) {
        const content = `${r.claim} ${r.impact ?? ""} ${r.scope_json ?? "{}"} ${r.conditions_json ?? "{}"}`;
        insert.run(r.campaign_id, "finding", r.id, r.source_run_id ?? "", r.dedup_key ?? "", content);
      }
    });
  }

  migrate(): void {
    this.db.exec(SCHEMA_SQL);
    let v = this.schemaVersion();
    if (v > LATEST_SCHEMA_VERSION) {
      // A newer binary wrote this database. Writing through the old paths
      // would skip fences and recovery semantics the data now relies on.
      throw new Error(`schema_too_new: database is v${v}, this binary understands up to v${LATEST_SCHEMA_VERSION}`);
    }
    if (v === 0) {
      // Fresh database: SCHEMA_SQL already has the full current shape, so the
      // first open records the latest version — no second-start catch-up.
      this.db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(LATEST_SCHEMA_VERSION, nowIso());
      return;
    }
    if (v < 2) {
      this.addColumn("controller_locks", "heartbeat_at", "TEXT");
      this.addColumn("controller_locks", "lease_until", "INTEGER");
      this.addColumn("controller_locks", "generation", "INTEGER NOT NULL DEFAULT 1");
      this.addColumn("steps", "last_served_at", "TEXT");
      this.db.exec(`CREATE TABLE IF NOT EXISTS checkpoints (
        id TEXT PRIMARY KEY,
        campaign_id TEXT NOT NULL,
        run_id TEXT,
        note TEXT NOT NULL,
        next TEXT,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (campaign_id) REFERENCES campaigns(id)
      )`);
      this.db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(2, nowIso());
    }
    v = this.schemaVersion();
    if (v < 3) {
      this.migrateToV3();
    }
    v = this.schemaVersion();
    if (v < 4) {
      this.migrateToV4();
    }
    v = this.schemaVersion();
    if (v < 5) {
      this.migrateToV5();
    }
    v = this.schemaVersion();
    if (v < 6) {
      this.migrateToV6();
    }
    v = this.schemaVersion();
    if (v < 7) {
      this.migrateToV7();
    }
  }

  private migrateToV3(): void {
    this.addColumn("task_runs", "finish_submission_id", "TEXT");
    this.addColumn("task_runs", "finish_payload_json", "TEXT");
    this.addColumn("task_runs", "finish_submitted_at", "TEXT");
    this.addColumn("task_runs", "primary_stop_trigger", "TEXT");
    this.addColumn("task_runs", "finalize_attempted", "INTEGER NOT NULL DEFAULT 0");
    this.db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(3, nowIso());
  }

  private migrateToV4(): void {
    this.addColumn("campaigns", "execute_run_id", "TEXT");
    this.addColumn("steps", "active_run_id", "TEXT");
    this.addColumn("steps", "next_action", "TEXT");
    this.db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(4, nowIso());
  }

  /** Why the run stopped, verbatim (e.g. "http_500", a network error, a
   *  timeout). Without it a dead run is only diagnosable by inference. */
  private migrateToV5(): void {
    this.addColumn("task_runs", "last_error", "TEXT");
    this.db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(5, nowIso());
  }

  /** Lease fencing and pre-send execution identity (H03/H04). Nullable so
   *  pre-v6 rows stay valid historical data without a backfill. */
  private migrateToV6(): void {
    this.addColumn("task_runs", "controller_generation", "INTEGER");
    this.addColumn("invocations", "execution_handle", "TEXT");
    this.db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(6, nowIso());
  }

  /**
   * v7 lifecycle data: invocation revision + explicit budget phase, the
   * awarded finish acceptance snapshot, and per-entry ledger details.
   *
   * Pre-v7 ledgers carry no phase column, only key-tagged entries. The backfill
   * classifies them strictly from the existing keys — never from amounts, so
   * no actual usage is inferred:
   *
   *   reserve key "<inv>"                     -> reserved
   *   "liability:<inv>"                       -> liability
   *   "settle:<inv>"                          -> settled
   *   "reconcile:rec:<inv>" (or "reconcile:<inv>") -> reconciled
   *   settle AND reconcile (both terminal authorities) -> legacy_review
   *   settle AND liability without reconcile  -> legacy_review (two claims on
   *                                              the same reservation)
   *   non-terminal invocation, no entry       -> dispatching/running/uncertain
   *                                              are legacy_review; a prepared
   *                                              row stays "none" because every
   *                                              send path reserves before it
   *                                              may leave the process
   *   terminal invocation, no entry           -> keep "none"; do not rewrite
   *
   * Conflicting history is surfaced for review, never auto-recalculated.
   * DDL and the version row live in one transaction, and every step is
   * idempotent, so an interrupted migration can be retried on next open.
   */
  private migrateToV7(): void {
    this.transaction(() => {
      this.addColumn("invocations", "revision", "INTEGER NOT NULL DEFAULT 0");
      this.addColumn("invocations", "budget_phase", "TEXT NOT NULL DEFAULT 'none'");
      this.addColumn("task_runs", "finish_acceptance_json", "TEXT");
      this.addColumn("budget_entries", "details_json", "TEXT");
      this.backfillInvocationBudgetPhases();
      // BEGIN IMMEDIATE serializes two processes first-opening the same file.
      // The loser re-runs the idempotent DDL/backfill after the winner commits,
      // so its version insert must tolerate the row already being there.
      this.db
        .prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)")
        .run(7, nowIso());
    });
  }

  /** Only rows still classified as "none" are touched: a retried migration
   *  never rewrites a phase it already derived. */
  private backfillInvocationBudgetPhases(): void {
    this.db.exec(`
      UPDATE invocations SET budget_phase = CASE
        WHEN EXISTS (
          SELECT 1 FROM budget_entries e
          WHERE e.campaign_id = invocations.campaign_id
            AND e.idempotency_key = 'settle:' || invocations.id
        ) AND EXISTS (
          SELECT 1 FROM budget_entries e
          WHERE e.campaign_id = invocations.campaign_id
            AND (e.idempotency_key = 'reconcile:rec:' || invocations.id
              OR e.idempotency_key = 'reconcile:' || invocations.id)
        ) THEN 'legacy_review'
        WHEN EXISTS (
          SELECT 1 FROM budget_entries e
          WHERE e.campaign_id = invocations.campaign_id
            AND e.idempotency_key = 'settle:' || invocations.id
        ) AND EXISTS (
          SELECT 1 FROM budget_entries e
          WHERE e.campaign_id = invocations.campaign_id
            AND e.idempotency_key = 'liability:' || invocations.id
        ) THEN 'legacy_review'
        WHEN EXISTS (
          SELECT 1 FROM budget_entries e
          WHERE e.campaign_id = invocations.campaign_id
            AND e.idempotency_key = 'settle:' || invocations.id
        ) THEN 'settled'
        WHEN EXISTS (
          SELECT 1 FROM budget_entries e
          WHERE e.campaign_id = invocations.campaign_id
            AND (e.idempotency_key = 'reconcile:rec:' || invocations.id
              OR e.idempotency_key = 'reconcile:' || invocations.id)
        ) THEN 'reconciled'
        WHEN EXISTS (
          SELECT 1 FROM budget_entries e
          WHERE e.campaign_id = invocations.campaign_id
            AND e.idempotency_key = 'liability:' || invocations.id
        ) THEN 'liability'
        WHEN EXISTS (
          SELECT 1 FROM budget_entries e
          WHERE e.campaign_id = invocations.campaign_id
            AND e.idempotency_key = invocations.id
        ) THEN 'reserved'
        WHEN invocations.state IN ('dispatching', 'running', 'uncertain') THEN 'legacy_review'
        ELSE invocations.budget_phase
      END
      WHERE invocations.budget_phase = 'none'
    `);
  }

  private addColumn(table: string, name: string, decl: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (cols.some((c) => c.name === name)) return;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${decl}`);
  }

  schemaVersion(): number {
    const row = this.db.prepare("SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1").get() as
      | { version: number }
      | undefined;
    return row?.version ?? 0;
  }

  transaction<T>(fn: () => T): T {
    const depth = this.txDepth;
    if (depth === 0) this.db.exec("BEGIN IMMEDIATE");
    else this.db.exec(`SAVEPOINT sp${depth}`);
    this.txDepth += 1;
    try {
      const result = fn();
      this.txDepth -= 1;
      if (depth === 0) this.db.exec("COMMIT");
      else this.db.exec(`RELEASE sp${depth}`);
      return result;
    } catch (err) {
      this.txDepth -= 1;
      try {
        if (depth === 0) this.db.exec("ROLLBACK");
        else this.db.exec(`ROLLBACK TO sp${depth}`);
      } catch {
        // ignore
      }
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function asJson(value: unknown): string {
  return JSON.stringify(value);
}

export function fromJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  return JSON.parse(text) as T;
}
