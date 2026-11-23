/**
 * C10: schema v7 — fresh databases record v7 on first open; v6 databases gain
 * invocation revision/budget_phase, the finish-acceptance payload and ledger
 * details; pre-v7 ledger keys are classified without inferring usage; two
 * terminal authorities become legacy_review; interrupted migrations retry;
 * databases newer than this binary are refused.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { LATEST_SCHEMA_VERSION, Store } from "../../src/storage/db.ts";

const CAMPAIGN = "camp_mig7";

type ColumnInfo = { name: string; type: string; notnull: number; dflt_value: string | null; pk: number };

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "rn-mig7-"));
}

function columns(store: Store, table: string): ColumnInfo[] {
  return store.db.prepare(`PRAGMA table_info(${table})`).all() as ColumnInfo[];
}

function column(store: Store, table: string, name: string): ColumnInfo {
  const found = columns(store, table).find((c) => c.name === name);
  assert.ok(found, `${table}.${name} exists`);
  return found;
}

function tableShape(store: Store, table: string): ColumnInfo[] {
  return columns(store, table).map((c) => ({
    name: c.name,
    type: c.type,
    notnull: c.notnull,
    dflt_value: c.dflt_value,
    pk: c.pk,
  }));
}

function insertCampaign(store: Store): void {
  const now = new Date().toISOString();
  store.db
    .prepare("INSERT INTO campaigns(id, spec_json, state, created_at, updated_at) VALUES (?, '{}', 'active', ?, ?)")
    .run(CAMPAIGN, now, now);
}

function insertBudgetAccount(store: Store): void {
  store.db
    .prepare(
      `INSERT INTO budget_accounts(campaign_id, currency, price_version,
         total_cost_micro, free_cost, reserved_cost, liability_cost, spent_cost, overrun_cost,
         total_tokens, free_tokens, reserved_tokens, liability_tokens, spent_tokens, overrun_tokens,
         total_calls, free_calls, reserved_calls, liability_calls, spent_calls, overrun_calls)
       VALUES (?, 'USD', 'v1', 1000, 600, 100, 50, 250, 0, 10000, 6000, 1000, 500, 2500, 0, 100, 60, 10, 5, 25, 0)`,
    )
    .run(CAMPAIGN);
}

function accountRow(store: Store): Record<string, unknown> {
  return store.db.prepare("SELECT * FROM budget_accounts WHERE campaign_id = ?").get(CAMPAIGN) as Record<string, unknown>;
}

/** Pre-v7 ledger columns only: details_json is the new nullable column. */
function entryRows(store: Store): Record<string, unknown>[] {
  return store.db
    .prepare(
      `SELECT id, campaign_id, idempotency_key, kind, amount, resource, invocation_id, created_at
       FROM budget_entries ORDER BY id`,
    )
    .all() as Record<string, unknown>[];
}

function insertInvocation(store: Store, id: string, state: string): void {
  const now = new Date().toISOString();
  store.db
    .prepare(
      `INSERT INTO invocations(id, campaign_id, run_id, kind, state, fence, cancel_epoch, created_at, updated_at)
       VALUES (?, ?, 'run_mig7', 'tool', ?, 1, 0, ?, ?)`,
    )
    .run(id, CAMPAIGN, state, now, now);
}

function insertEntry(store: Store, key: string, kind: "reserve" | "liability" | "settle" | "reconcile"): void {
  store.db
    .prepare(
      `INSERT INTO budget_entries(id, campaign_id, idempotency_key, kind, amount, resource, created_at)
       VALUES (?, ?, ?, ?, 1, 'mixed', ?)`,
    )
    .run(`bgt_${key}`, CAMPAIGN, key, kind, new Date().toISOString());
}

function insertRun(store: Store): void {
  const now = new Date().toISOString();
  store.db
    .prepare(
      `INSERT INTO task_runs(id, campaign_id, step_id, mode, kind, attempt_no, lease_owner, fence, deadline_ms,
         controller_generation, state, continuation_of, finish_requested, env_admission, created_at, updated_at)
       VALUES ('run_mig7', ?, NULL, 'decide', 'decide', 1, 'owner', 1, ?, NULL, 'running', NULL, 0, 0, ?, ?)`,
    )
    .run(CAMPAIGN, Date.now() + 60_000, now, now);
}

/** Undo the v7 migration but keep all business rows, yielding a real v6 shape. */
function rewindToV6(store: Store): void {
  store.db.exec("ALTER TABLE invocations DROP COLUMN revision");
  store.db.exec("ALTER TABLE invocations DROP COLUMN budget_phase");
  store.db.exec("ALTER TABLE task_runs DROP COLUMN finish_acceptance_json");
  store.db.exec("ALTER TABLE budget_entries DROP COLUMN details_json");
  store.db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(7);
  store.db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(6, new Date().toISOString());
}

function phases(store: Store): Record<string, string> {
  const rows = store.db.prepare("SELECT id, budget_phase FROM invocations ORDER BY id").all() as {
    id: string;
    budget_phase: string;
  }[];
  return Object.fromEntries(rows.map((r) => [r.id, r.budget_phase]));
}

test("C10: a fresh database opens at v7 with the new columns and defaults", () => {
  const store = new Store(join(tmp(), "rionext.sqlite"));
  try {
    assert.equal(LATEST_SCHEMA_VERSION, 7);
    assert.equal(store.schemaVersion(), 7);

    const revision = column(store, "invocations", "revision");
    assert.equal(Number(revision.notnull), 1);
    assert.equal(String(revision.dflt_value), "0");
    const phase = column(store, "invocations", "budget_phase");
    assert.equal(Number(phase.notnull), 1);
    assert.equal(String(phase.dflt_value), "'none'");
    assert.equal(Number(column(store, "task_runs", "finish_acceptance_json").notnull), 0);
    assert.equal(Number(column(store, "budget_entries", "details_json").notnull), 0);

    insertCampaign(store);
    insertInvocation(store, "inv_fresh", "prepared");
    const row = store.db.prepare("SELECT revision, budget_phase FROM invocations WHERE id = 'inv_fresh'").get() as {
      revision: number;
      budget_phase: string;
    };
    assert.equal(Number(row.revision), 0);
    assert.equal(row.budget_phase, "none");
  } finally {
    store.close();
  }
});

test("C10: fresh and upgraded databases have the same v7 column shape", () => {
  const upgradedPath = join(tmp(), "rionext.sqlite");
  {
    const store = new Store(upgradedPath);
    rewindToV6(store);
    store.close();
  }
  const upgraded = new Store(upgradedPath);
  const fresh = new Store(join(tmp(), "rionext.sqlite"));
  try {
    for (const table of ["invocations", "task_runs", "budget_entries"]) {
      assert.deepEqual(tableShape(upgraded, table), tableShape(fresh, table), `${table} shapes match`);
    }
  } finally {
    upgraded.close();
    fresh.close();
  }
});

test("C10: a v6 database upgrades to v7 with the columns and rows intact", () => {
  const path = join(tmp(), "rionext.sqlite");
  {
    const store = new Store(path);
    insertCampaign(store);
    insertRun(store);
    insertInvocation(store, "inv_plain", "completed");
    rewindToV6(store);
    assert.equal(store.schemaVersion(), 6);
    assert.equal(columns(store, "invocations").some((c) => c.name === "revision"), false);
    store.close();
  }
  const store = new Store(path);
  try {
    assert.equal(store.schemaVersion(), 7);
    assert.equal(Number(column(store, "invocations", "revision").notnull), 1);
    assert.equal(String(column(store, "invocations", "budget_phase").dflt_value), "'none'");
    assert.equal(Number(column(store, "task_runs", "finish_acceptance_json").notnull), 0);
    assert.equal(Number(column(store, "budget_entries", "details_json").notnull), 0);

    const row = store.db.prepare("SELECT id, revision, budget_phase FROM invocations WHERE id = 'inv_plain'").get() as {
      id: string;
      revision: number;
      budget_phase: string;
    };
    assert.equal(row.id, "inv_plain");
    assert.equal(Number(row.revision), 0);
    assert.equal(row.budget_phase, "none", "a completed row without ledger history is not marked legacy");
    const run = store.db.prepare("SELECT finish_acceptance_json FROM task_runs WHERE id = 'run_mig7'").get() as {
      finish_acceptance_json: string | null;
    };
    assert.equal(run.finish_acceptance_json, null);
    // Two processes first-opening the same file are serialized by BEGIN
    // IMMEDIATE; the loser re-runs idempotent DDL and INSERT OR IGNORE makes
    // its version record a no-op. That interleaving cannot be forced
    // deterministically in-process, so the observable postcondition is one row.
    const count = store.db.prepare("SELECT COUNT(*) AS c FROM schema_migrations WHERE version = 7").get() as { c: number };
    assert.equal(Number(count.c), 1);
  } finally {
    store.close();
  }
});

test("C10: pre-v7 ledger keys classify as reserved/liability/settled/reconciled/legacy_review", () => {
  const path = join(tmp(), "rionext.sqlite");
  let accountBefore: Record<string, unknown> = {};
  let entriesBefore: Record<string, unknown>[] = [];
  {
    const store = new Store(path);
    insertCampaign(store);
    insertBudgetAccount(store);

    insertInvocation(store, "inv_reserved", "running");
    insertEntry(store, "inv_reserved", "reserve");

    insertInvocation(store, "inv_liability", "uncertain");
    insertEntry(store, "inv_liability", "reserve");
    insertEntry(store, "liability:inv_liability", "liability");

    insertInvocation(store, "inv_settled", "completed");
    insertEntry(store, "inv_settled", "reserve");
    insertEntry(store, "settle:inv_settled", "settle");

    insertInvocation(store, "inv_reconciled", "failed_known");
    insertEntry(store, "inv_reconciled", "reserve");
    insertEntry(store, "liability:inv_reconciled", "liability");
    insertEntry(store, "reconcile:rec:inv_reconciled", "reconcile");

    insertInvocation(store, "inv_reconcile_only", "reconciled");
    insertEntry(store, "reconcile:rec:inv_reconcile_only", "reconcile");

    insertInvocation(store, "inv_settle_liability", "completed");
    insertEntry(store, "inv_settle_liability", "reserve");
    insertEntry(store, "settle:inv_settle_liability", "settle");
    insertEntry(store, "liability:inv_settle_liability", "liability");

    insertInvocation(store, "inv_active_missing", "running");
    insertInvocation(store, "inv_prepared_missing", "prepared");
    insertInvocation(store, "inv_done_missing", "completed");

    accountBefore = accountRow(store);
    entriesBefore = entryRows(store);
    rewindToV6(store);
    store.close();
  }
  const store = new Store(path);
  try {
    assert.deepEqual(phases(store), {
      inv_active_missing: "legacy_review",
      inv_done_missing: "none",
      inv_liability: "liability",
      inv_prepared_missing: "none",
      inv_reconcile_only: "reconciled",
      inv_reconciled: "reconciled",
      inv_reserved: "reserved",
      inv_settle_liability: "legacy_review",
      inv_settled: "settled",
    });
    assert.deepEqual(accountRow(store), accountBefore, "migration leaves budget balances unchanged");
    const entriesAfter = entryRows(store);
    assert.deepEqual(entriesAfter, entriesBefore, "migration leaves ledger rows unchanged");
    assert.equal(entriesAfter.length, entriesBefore.length);
    const details = store.db.prepare("SELECT details_json FROM budget_entries").all() as { details_json: string | null }[];
    assert.ok(details.length > 0);
    assert.ok(details.every((r) => r.details_json === null), "old entries are not given inferred details");
    const revisions = store.db.prepare("SELECT DISTINCT revision FROM invocations").all() as { revision: number }[];
    assert.deepEqual(revisions.map((r) => Number(r.revision)), [0]);
  } finally {
    store.close();
  }
});

test("C10: a prepared invocation without ledger entries stays none, not legacy_review", () => {
  const path = join(tmp(), "rionext.sqlite");
  {
    const store = new Store(path);
    insertCampaign(store);
    // Every send path reserves before anything may leave the process, so a
    // prepared row with no entries proves nothing was dispatched.
    insertInvocation(store, "inv_prepared_only", "prepared");
    rewindToV6(store);
    store.close();
  }
  const store = new Store(path);
  try {
    assert.equal(phases(store).inv_prepared_only, "none");
  } finally {
    store.close();
  }
});

test("C10: settle plus reconcile is a double terminal and becomes legacy_review", () => {
  const path = join(tmp(), "rionext.sqlite");
  {
    const store = new Store(path);
    insertCampaign(store);
    insertInvocation(store, "inv_double", "completed");
    insertEntry(store, "inv_double", "reserve");
    insertEntry(store, "settle:inv_double", "settle");
    insertEntry(store, "reconcile:rec:inv_double", "reconcile");
    rewindToV6(store);
    store.close();
  }
  const store = new Store(path);
  try {
    assert.equal(phases(store).inv_double, "legacy_review");
  } finally {
    store.close();
  }
});

test("C10: an interrupted migration retries without duplicating columns or rewriting derived phases", () => {
  const path = join(tmp(), "rionext.sqlite");
  {
    const store = new Store(path);
    insertCampaign(store);
    insertInvocation(store, "inv_settled", "completed");
    insertEntry(store, "inv_settled", "reserve");
    insertEntry(store, "settle:inv_settled", "settle");
    insertInvocation(store, "inv_active", "uncertain");
    rewindToV6(store);
    store.close();
  }
  // Simulate a crash after the column adds but before the version row/backfill.
  {
    const raw = new DatabaseSync(path);
    raw.exec("ALTER TABLE invocations ADD COLUMN revision INTEGER NOT NULL DEFAULT 0");
    raw.exec("ALTER TABLE invocations ADD COLUMN budget_phase TEXT NOT NULL DEFAULT 'none'");
    raw.exec("ALTER TABLE task_runs ADD COLUMN finish_acceptance_json TEXT");
    raw.exec("ALTER TABLE budget_entries ADD COLUMN details_json TEXT");
    raw.close();
  }
  {
    const store = new Store(path);
    try {
      assert.equal(store.schemaVersion(), 7);
      assert.deepEqual(phases(store), { inv_active: "legacy_review", inv_settled: "settled" });
      for (const [table, name] of [
        ["invocations", "revision"],
        ["invocations", "budget_phase"],
        ["task_runs", "finish_acceptance_json"],
        ["budget_entries", "details_json"],
      ] as const) {
        assert.equal(columns(store, table).filter((c) => c.name === name).length, 1, `${table}.${name} added once`);
      }
      const count = store.db.prepare("SELECT COUNT(*) AS c FROM schema_migrations WHERE version = 7").get() as { c: number };
      assert.equal(Number(count.c), 1);
    } finally {
      store.close();
    }
  }
  // A retry after the version row is lost must not rewrite an already derived
  // phase: only rows still at "none" participate in the backfill.
  {
    const store = new Store(path);
    store.db.prepare("UPDATE invocations SET budget_phase = 'legacy_review' WHERE id = 'inv_settled'").run();
    store.db.prepare("DELETE FROM schema_migrations WHERE version = 7").run();
    store.close();
  }
  const store = new Store(path);
  try {
    assert.equal(store.schemaVersion(), 7);
    assert.equal(phases(store).inv_settled, "legacy_review", "a reviewed phase is not re-derived");
    const count = store.db.prepare("SELECT COUNT(*) AS c FROM schema_migrations WHERE version = 7").get() as { c: number };
    assert.equal(Number(count.c), 1);
  } finally {
    store.close();
  }
});

test("C10: a database newer than this binary is refused", () => {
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
