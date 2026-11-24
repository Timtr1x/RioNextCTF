/**
 * C16 / VR08 rollback drill.
 *
 * 1) A real v6 database upgrades to v7; the C12–C13 resolution fixes remain
 *    active after parallel execute is turned off (--workers 1), the legacy
 *    conflict stays legacy_review until audited, and fresh/upgraded databases
 *    have the same v7 shape.
 * 2) The pre-v7 Store source (materialized from git commit 451bb6f, the last
 *    v6 source) opens the upgraded database read-write but refuses before
 *    writing application data, with schema_too_new. This is source-level guard
 *    verification, not byte-level binary testing.
 *
 * Existing baseline tests referenced by this drill:
 *   tests/storage/migration-v6.test.ts  (fresh/v5 upgrade, too-new refusal)
 *   tests/storage/migration-v7.test.ts  (v6->v7 backfill, interrupted retry)
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { makeRuntimeConfig } from "../../src/contracts/config.ts";
import { Engine } from "../../src/controller/engine.ts";
import type { RunLease } from "../../src/domain/types.ts";
import { loadDemoSpec } from "../../src/eval/helpers.ts";
import { InvocationResolution } from "../../src/gateway/invocation-resolution.ts";
import { LATEST_SCHEMA_VERSION, Store } from "../../src/storage/db.ts";

const V6_SOURCE_COMMIT = "451bb6f";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "rn-rollback-"));
}

function decideLease(e: Engine, campaignId: string, owner = "ctrl"): RunLease {
  const run = e.storage.claimDecideAsOwner(campaignId, owner)!;
  return {
    run_id: run.run_id,
    campaign_id: campaignId,
    step_id: null,
    mode: "decide",
    kind: "decide",
    attempt_no: 1,
    fence: run.fence,
    cancel_epoch: 0,
    deadline_ms: Date.now() + 60_000,
    lease_owner: owner,
    controller_generation: run.controller_generation,
    continuation_of: null,
  };
}

function rewindToV6(store: Store): void {
  store.db.exec("ALTER TABLE invocations DROP COLUMN revision");
  store.db.exec("ALTER TABLE invocations DROP COLUMN budget_phase");
  store.db.exec("ALTER TABLE task_runs DROP COLUMN finish_acceptance_json");
  store.db.exec("ALTER TABLE budget_entries DROP COLUMN details_json");
  store.db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(7);
  store.db
    .prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (6, ?)")
    .run(new Date().toISOString());
}

function insertLegacyTerminal(engine: Engine, campaignId: string, invocationId: string): void {
  const now = new Date().toISOString();
  engine.storage.store.db
    .prepare(
      `INSERT INTO budget_entries(id, campaign_id, idempotency_key, kind, amount, resource, created_at)
       VALUES (?, ?, ?, 'settle', 1, 'mixed', ?)`,
    )
    .run(`legacy_settle_${invocationId}`, campaignId, `settle:${invocationId}`, now);
  engine.storage.store.db
    .prepare(
      `INSERT INTO budget_entries(id, campaign_id, idempotency_key, kind, amount, resource, created_at)
       VALUES (?, ?, ?, 'reconcile', 1, 'mixed', ?)`,
    )
    .run(`legacy_reconcile_${invocationId}`, campaignId, `reconcile:rec:${invocationId}`, now);
  engine.storage.store.db
    .prepare("UPDATE invocations SET state = 'completed', budget_phase = 'legacy_review' WHERE id = ?")
    .run(invocationId);
}

function tableShape(store: Store, table: string): unknown[] {
  return (store.db.prepare(`PRAGMA table_info(${table})`).all() as Record<string, unknown>[]).map((row) => ({
    name: String(row.name),
    type: String(row.type),
    notnull: Number(row.notnull),
    dflt_value: row.dflt_value == null ? null : String(row.dflt_value),
    pk: Number(row.pk),
  }));
}

test("VR08: v6->v7 keeps the resolution fix with parallel off; fresh and upgraded shapes agree", () => {
  const dir = tmp();
  const campaignId = "rollback_drill";
  const engine = new Engine(makeRuntimeConfig(dir), { silent: true, maxCycles: 1 });
  const spec = loadDemoSpec(campaignId);
  spec.execution_policy = { ...spec.execution_policy, max_execute_workers: 2 };
  engine.createCampaign(spec);
  engine.storage.setCampaignState(campaignId, "active", { kind: "user", id: "t" });
  const lease = decideLease(engine, campaignId);
  const resolution = new InvocationResolution(engine.storage);
  resolution.prepareAndReserve({
    id: "inv_legacy_conflict",
    campaign_id: campaignId,
    run_id: lease.run_id,
    kind: "tool",
    purpose: "rollback-drill",
    fence: lease.fence,
    cancel_epoch: 0,
    reserved_calls: 1,
    reserved_tokens: 100,
  });
  // Historical settle already consumed the reservation; the reconcile entry
  // is a second terminal authority, so v7 backfill must flag the row.
  engine.storage.store.db
    .prepare(
      `UPDATE budget_accounts SET reserved_calls = reserved_calls - 1, reserved_tokens = reserved_tokens - 100,
         spent_calls = spent_calls + 1, spent_tokens = spent_tokens + 100
       WHERE campaign_id = ?`,
    )
    .run(campaignId);
  insertLegacyTerminal(engine, campaignId, "inv_legacy_conflict");
  engine.storage.releaseControllerLock(campaignId, "ctrl");
  const accountBefore = engine.storage.store.db
    .prepare("SELECT * FROM budget_accounts WHERE campaign_id = ?")
    .get(campaignId);
  const entriesBefore = engine.storage.store.db
    .prepare("SELECT id, idempotency_key, kind, amount, resource, created_at FROM budget_entries WHERE campaign_id = ? ORDER BY id")
    .all(campaignId);
  rewindToV6(engine.storage.store);
  engine.close();

  const upgraded = new Engine(makeRuntimeConfig(dir), { silent: true, maxCycles: 1 });
  const freshDir = tmp();
  const fresh = new Store(join(freshDir, "rionext.sqlite"));
  try {
    assert.equal(LATEST_SCHEMA_VERSION, 7);
    assert.equal(upgraded.storage.store.schemaVersion(), 7);
    assert.deepEqual(
      upgraded.storage.store.db.prepare("SELECT * FROM budget_accounts WHERE campaign_id = ?").get(campaignId),
      accountBefore,
      "migration leaves the budget account unchanged",
    );
    assert.deepEqual(
      upgraded.storage.store.db
        .prepare("SELECT id, idempotency_key, kind, amount, resource, created_at FROM budget_entries WHERE campaign_id = ? ORDER BY id")
        .all(campaignId),
      entriesBefore,
      "migration leaves the ledger entries unchanged",
    );

    // Turn parallel execute off after the upgrade. The requested policy is 1;
    // the C12–C13 single-settlement authority must still be the active path.
    upgraded.setExecutionWorkers(campaignId, 1);
    const persisted = upgraded.storage.getCampaign(campaignId);
    assert.equal(persisted.spec.execution_policy?.max_execute_workers, 1);

    const afterUpgrade = new InvocationResolution(upgraded.storage);
    assert.equal(afterUpgrade.inspect("inv_legacy_conflict").phase, "legacy_review");
    assert.equal(afterUpgrade.budgetResponsibilities(campaignId).legacy.length, 1);

    // The pre-upgrade decide run is still the durable run row; reuse its
    // identity rather than claiming a second one while it is live.
    const inv = afterUpgrade.prepareAndReserve({
      id: "inv_after_upgrade",
      campaign_id: campaignId,
      run_id: lease.run_id,
      kind: "tool",
      purpose: "post-upgrade",
      fence: lease.fence,
      cancel_epoch: 0,
      reserved_calls: 1,
      reserved_tokens: 10,
    });
    assert.equal(afterUpgrade.beginSend(inv.id).committed, true);
    const first = afterUpgrade.commit({
      invocationId: inv.id,
      campaignId,
      fromStates: ["running"],
      toState: "completed",
      budget: {
        action: "settle",
        reserved: { calls: 1, tokens: 10, cost: 0 },
        actual: { calls: 1, tokens: 5, cost: 0 },
        source: "rollback_drill",
      },
    });
    assert.equal(first.committed, true);
    assert.equal(first.budget_phase, "settled");
    // A second charging directive on the closed row is a state-only transition
    // (audited as already_closed), never a second spend.
    const second = afterUpgrade.commit({
      invocationId: inv.id,
      campaignId,
      fromStates: ["completed"],
      toState: "completed",
      budget: {
        action: "settle",
        reserved: { calls: 1, tokens: 10, cost: 0 },
        actual: { calls: 1, tokens: 5, cost: 0 },
        source: "rollback_drill_repeat",
      },
    });
    assert.equal(second.committed, true);
    assert.equal(second.ledger, "unchanged");
    const account = upgraded.storage.store.db
      .prepare("SELECT spent_tokens FROM budget_accounts WHERE campaign_id = ?")
      .get(campaignId) as { spent_tokens: number };
    assert.equal(Number(account.spent_tokens), 105, "100 legacy + 5 actual, charged once");
    const finals = upgraded.storage.store.db
      .prepare("SELECT COUNT(*) AS c FROM budget_entries WHERE campaign_id = ? AND idempotency_key = ?")
      .get(campaignId, `inv:${inv.id}:final`) as { c: number };
    assert.equal(Number(finals.c), 1);

    assert.equal(fresh.schemaVersion(), 7);
    for (const table of ["invocations", "task_runs", "budget_entries"]) {
      assert.deepEqual(tableShape(upgraded.storage.store, table), tableShape(fresh, table), `${table} shape matches`);
    }
  } finally {
    upgraded.close();
    fresh.close();
  }
});

function businessSnapshot(path: string): Record<string, unknown> {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return {
      schema_migrations: db.prepare("SELECT version, applied_at FROM schema_migrations ORDER BY version").all(),
      campaigns: db.prepare("SELECT * FROM campaigns ORDER BY id").all(),
      budget_accounts: db.prepare("SELECT * FROM budget_accounts ORDER BY campaign_id").all(),
      invocations: db.prepare("SELECT * FROM invocations ORDER BY id").all(),
      budget_entries: db.prepare("SELECT * FROM budget_entries ORDER BY id").all(),
    };
  } finally {
    db.close();
  }
}

test("VR08: the pre-v7 Store source extracted from git refuses to write an upgraded v7 database", (t) => {
  const dir = tmp();
  const dbPath = join(dir, "rionext.sqlite");
  {
    const store = new Store(dbPath);
    const now = new Date().toISOString();
    store.db
      .prepare("INSERT INTO campaigns(id, spec_json, state, created_at, updated_at) VALUES (?, '{}', 'active', ?, ?)")
      .run("rollback_v7", now, now);
    store.db
      .prepare(
        `INSERT INTO invocations(id, campaign_id, run_id, kind, state, fence, cancel_epoch, created_at, updated_at)
         VALUES ('inv_sentinel', 'rollback_v7', 'run_sentinel', 'tool', 'completed', 1, 0, ?, ?)`,
      )
      .run(now, now);
    store.db
      .prepare(
        `INSERT INTO budget_accounts(campaign_id, currency, price_version,
           total_cost_micro, free_cost, reserved_cost, liability_cost, spent_cost, overrun_cost,
           total_tokens, free_tokens, reserved_tokens, liability_tokens, spent_tokens, overrun_tokens,
           total_calls, free_calls, reserved_calls, liability_calls, spent_calls, overrun_calls)
         VALUES ('rollback_v7', 'USD', 'v1', 100, 90, 5, 0, 5, 0, 1000, 900, 50, 0, 50, 0, 10, 9, 1, 0, 0, 0)`,
      )
      .run();
    store.db
      .prepare(
        `INSERT INTO budget_entries(id, campaign_id, idempotency_key, kind, amount, resource, invocation_id, created_at, details_json)
         VALUES ('entry_sentinel', 'rollback_v7', 'inv:inv_sentinel:final', 'settle', 1, 'mixed', 'inv_sentinel', ?, '{"source":"sentinel"}')`,
      )
      .run(now);
    rewindToV6(store);
    store.close();
  }
  {
    const upgraded = new Store(dbPath);
    try {
      assert.equal(upgraded.schemaVersion(), 7);
    } finally {
      upgraded.close();
    }
  }

  // Materialize the last v6 Store source from git and run its real migration
  // guard. This is source-level verification, not byte-level binary testing.
  const sourceDir = tmp();
  let probe: string;
  try {
    const dbSource = execFileSync("git", ["show", `${V6_SOURCE_COMMIT}:src/storage/db.ts`], {
      cwd: process.cwd(),
      encoding: "utf8",
    });
    const schemaSource = execFileSync("git", ["show", `${V6_SOURCE_COMMIT}:src/storage/schema.ts`], {
      cwd: process.cwd(),
      encoding: "utf8",
    });
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(join(sourceDir, "db.ts"), dbSource);
    writeFileSync(join(sourceDir, "schema.ts"), schemaSource);
    probe = join(sourceDir, "probe.ts");
    writeFileSync(
      probe,
      `import { Store } from "./db.ts";\n` +
        `const store = new Store(process.argv[2]!);\n` +
        `console.log("opened-v6", store.schemaVersion());\n` +
        `store.close();\n`,
    );
  } catch (err) {
    t.skip(`git history ${V6_SOURCE_COMMIT} unavailable: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }

  const before = businessSnapshot(dbPath);
  assert.equal(
    Number((before.schema_migrations as { version: number }[]).at(-1)?.version),
    7,
    "the upgraded database is v7 before the old Store source opens it",
  );

  const result = spawnSync(process.execPath, ["--experimental-strip-types", probe, dbPath], { encoding: "utf8" });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.notEqual(result.status, 0, "the v6 Store source must not open a v7 database successfully");
  assert.match(output, /schema_too_new/);
  assert.match(output, /v7/);
  assert.match(output, /up to v6/);

  const after = businessSnapshot(dbPath);
  assert.deepEqual(
    after,
    before,
    "the refused pre-v7 Store source wrote no campaign/account/invocation/ledger rows",
  );
});
