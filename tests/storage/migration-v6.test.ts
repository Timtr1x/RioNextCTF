/**
 * D01/D02: schema migrations — fresh databases record the latest version on
 * first open, v5 databases upgrade in place, an interrupted migration retries
 * cleanly, and a too-new database is refused. The v6 columns remain part of
 * the current structure now that v7 is the latest version.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { LATEST_SCHEMA_VERSION, Store } from "../../src/storage/db.ts";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "rn-mig6-"));
}

function cols(store: Store, table: string): string[] {
  return (store.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
}

test("D01: a fresh database opens directly at the latest schema with the v6 columns", () => {
  const path = join(tmp(), "rionext.sqlite");
  const store = new Store(path);
  try {
    assert.equal(store.schemaVersion(), LATEST_SCHEMA_VERSION);
    assert.ok(LATEST_SCHEMA_VERSION >= 7, "v7 is part of the current structure");
    const runCols = cols(store, "task_runs");
    const invCols = cols(store, "invocations");
    assert.ok(runCols.includes("controller_generation"));
    assert.ok(invCols.includes("execution_handle"));
    assert.ok(invCols.includes("revision"));
    assert.ok(invCols.includes("budget_phase"));
  } finally {
    store.close();
  }
});

test("D01: a v5 database upgrades to the latest schema on open", () => {
  const path = join(tmp(), "rionext.sqlite");
  {
    const store = new Store(path);
    // Rewind to v5: drop every post-v5 column and migration row.
    store.db.exec("ALTER TABLE task_runs DROP COLUMN controller_generation");
    store.db.exec("ALTER TABLE invocations DROP COLUMN execution_handle");
    store.db.exec("ALTER TABLE invocations DROP COLUMN revision");
    store.db.exec("ALTER TABLE invocations DROP COLUMN budget_phase");
    store.db.exec("ALTER TABLE task_runs DROP COLUMN finish_acceptance_json");
    store.db.exec("ALTER TABLE budget_entries DROP COLUMN details_json");
    store.db.exec("DELETE FROM schema_migrations WHERE version >= 6");
    store.db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(5, new Date().toISOString());
    assert.equal(store.schemaVersion(), 5);
    store.close();
  }
  const store = new Store(path);
  try {
    assert.equal(store.schemaVersion(), LATEST_SCHEMA_VERSION);
    assert.ok(cols(store, "task_runs").includes("controller_generation"), "upgrade re-adds the v6 column");
    assert.ok(cols(store, "invocations").includes("budget_phase"), "upgrade re-adds the v7 column");
  } finally {
    store.close();
  }
});

test("D02: an interrupted migration retries without duplicating columns or rows", () => {
  const path = join(tmp(), "rionext.sqlite");
  {
    const store = new Store(path);
    // Simulate a crash between the column adds and the version record: the
    // latest DDL exists but the newest recorded version is 6.
    store.db.exec("DELETE FROM schema_migrations WHERE version = 7");
    store.db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(6, new Date().toISOString());
    store.close();
  }
  const store = new Store(path);
  try {
    assert.equal(store.schemaVersion(), LATEST_SCHEMA_VERSION);
    const rows = store.db.prepare("SELECT COUNT(*) AS c FROM schema_migrations WHERE version = 7").get() as { c: number };
    assert.equal(Number(rows.c), 1, "the version row is recorded exactly once");
    assert.equal(cols(store, "invocations").filter((c) => c === "budget_phase").length, 1, "no duplicate column");
    assert.equal(cols(store, "invocations").filter((c) => c === "revision").length, 1, "no duplicate column");
  } finally {
    store.close();
  }
});

test("D02: a database newer than this binary is refused", () => {
  const path = join(tmp(), "rionext.sqlite");
  {
    const store = new Store(path);
    store.db
      .prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)")
      .run(LATEST_SCHEMA_VERSION + 1, new Date().toISOString());
    store.close();
  }
  assert.throws(() => new Store(path), /schema_too_new/);
});

test("D01: migrate is idempotent on an already-current database", () => {
  const path = join(tmp(), "rionext.sqlite");
  const store = new Store(path);
  store.close();
  const again = new Store(path);
  try {
    assert.equal(again.schemaVersion(), LATEST_SCHEMA_VERSION);
    const rows = again.db.prepare("SELECT COUNT(*) AS c FROM schema_migrations").get() as { c: number };
    assert.ok(Number(rows.c) >= 1);
  } finally {
    again.close();
  }
  void DatabaseSync;
});
