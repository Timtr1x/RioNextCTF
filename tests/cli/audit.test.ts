/**
 * C16: the read-only CLI entry. `rionext audit <campaign> --json` is the
 * script contract; the human form is only a rendering of the same report.
 * The test snapshots the write-side tables around both invocations.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { makeRuntimeConfig } from "../../src/contracts/config.ts";
import { Engine } from "../../src/controller/engine.ts";
import type { RunLease } from "../../src/domain/types.ts";
import { loadDemoSpec } from "../../src/eval/helpers.ts";
import { InvocationResolution } from "../../src/gateway/invocation-resolution.ts";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "rn-audit-cli-"));
}

function snapshot(dbPath: string, campaignId: string): Record<string, unknown> {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return {
      account: db.prepare("SELECT * FROM budget_accounts WHERE campaign_id = ?").get(campaignId),
      entries: db.prepare("SELECT * FROM budget_entries WHERE campaign_id = ? ORDER BY id").all(campaignId),
      invocations: db.prepare("SELECT * FROM invocations WHERE campaign_id = ? ORDER BY id").all(campaignId),
      locks: db.prepare("SELECT * FROM resource_locks WHERE campaign_id = ? ORDER BY lock_key").all(campaignId),
      operations: db.prepare("SELECT * FROM operations WHERE campaign_id = ? ORDER BY execution_id").all(campaignId),
      events: db.prepare("SELECT COUNT(*) AS c FROM events WHERE campaign_id = ?").get(campaignId),
    };
  } finally {
    db.close();
  }
}

test("CLI audit emits structured JSON and never writes the ledger", () => {
  const dir = tmp();
  const campaignId = "cli-audit";
  const e = new Engine(makeRuntimeConfig(dir), { silent: true, maxCycles: 1 });
  e.createCampaign(loadDemoSpec(campaignId));
  e.storage.setCampaignState(campaignId, "active", { kind: "user", id: "t" });
  const run = e.storage.claimDecideAsOwner(campaignId, "ctrl")!;
  const lease: RunLease = {
    run_id: run.run_id,
    campaign_id: campaignId,
    step_id: null,
    mode: "decide",
    kind: "decide",
    attempt_no: 1,
    fence: run.fence,
    cancel_epoch: 0,
    deadline_ms: Date.now() + 60_000,
    lease_owner: "ctrl",
    controller_generation: run.controller_generation,
    continuation_of: null,
  };
  const resolution = new InvocationResolution(e.storage);
  resolution.prepareAndReserve({
    id: "inv_cli_audit",
    campaign_id: campaignId,
    run_id: lease.run_id,
    kind: "tool",
    purpose: "cli-audit",
    fence: lease.fence,
    cancel_epoch: 0,
    reserved_calls: 1,
    reserved_tokens: 100,
  });
  const now = new Date().toISOString();
  e.storage.store.db
    .prepare(
      `INSERT INTO budget_entries(id, campaign_id, idempotency_key, kind, amount, resource, created_at)
       VALUES ('legacy_settle_cli', ?, 'settle:inv_cli_audit', 'settle', 1, 'mixed', ?)`,
    )
    .run(campaignId, now);
  e.storage.store.db
    .prepare(
      `INSERT INTO budget_entries(id, campaign_id, idempotency_key, kind, amount, resource, created_at)
       VALUES ('legacy_reconcile_cli', ?, 'reconcile:rec:inv_cli_audit', 'reconcile', 1, 'mixed', ?)`,
    )
    .run(campaignId, now);
  e.storage.store.db
    .prepare("UPDATE invocations SET state = 'completed', budget_phase = 'legacy_review' WHERE id = 'inv_cli_audit'")
    .run();
  e.close();

  const dbPath = join(dir, "rionext.sqlite");
  const before = snapshot(dbPath, campaignId);
  const cli = join(process.cwd(), "dist/src/cli/index.js");
  const jsonRun = spawnSync(
    process.execPath,
    [cli, "audit", campaignId, "--data-dir", dir, "--json"],
    { encoding: "utf8" },
  );
  assert.equal(jsonRun.status, 0, jsonRun.stderr + jsonRun.stdout);
  const parsed = JSON.parse(jsonRun.stdout) as {
    read_only: boolean;
    campaign_id: string;
    ok: boolean;
    summary: { legacy_review_count: number; issue_count: number };
    issues: { code: string }[];
    budget: { resources: { calls: { reserved: number } } };
    limitations: string[];
  };
  assert.equal(parsed.read_only, true);
  assert.equal(parsed.campaign_id, campaignId);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.summary.legacy_review_count, 1);
  assert.ok(parsed.issues.some((i) => i.code === "invocation_conflicting_ledger"));
  assert.ok(parsed.limitations.some((l) => l.includes("recorded_only")));
  assert.deepEqual(snapshot(dbPath, campaignId), before, "the JSON audit left every write-side table unchanged");

  const textRun = spawnSync(process.execPath, [cli, "audit", campaignId, "--data-dir", dir], { encoding: "utf8" });
  assert.equal(textRun.status, 0, textRun.stderr + textRun.stdout);
  assert.match(textRun.stdout, /READ-ONLY/);
  assert.match(textRun.stdout, new RegExp(campaignId));
  assert.match(textRun.stdout, /legacy_review_unresolved/);
  assert.deepEqual(snapshot(dbPath, campaignId), before, "the human-readable audit left every write-side table unchanged");

  const missing = spawnSync(process.execPath, [cli, "audit", "camp_missing", "--data-dir", dir, "--json"], {
    encoding: "utf8",
  });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /campaign_not_found/);
});

test("CLI audit works on a v6 database without running the v7 migration", () => {
  const dir = tmp();
  const campaignId = "cli-audit-v6";
  const e = new Engine(makeRuntimeConfig(dir), { silent: true, maxCycles: 1 });
  e.createCampaign(loadDemoSpec(campaignId));
  e.storage.setCampaignState(campaignId, "active", { kind: "user", id: "t" });
  const run = e.storage.claimDecideAsOwner(campaignId, "ctrl")!;
  const resolution = new InvocationResolution(e.storage);
  resolution.prepareAndReserve({
    id: "inv_v6_cli",
    campaign_id: campaignId,
    run_id: run.run_id,
    kind: "tool",
    purpose: "cli-audit-v6",
    fence: run.fence,
    cancel_epoch: 0,
    reserved_calls: 1,
    reserved_tokens: 10,
  });
  const now = new Date().toISOString();
  e.storage.store.db
    .prepare(
      `INSERT INTO budget_entries(id, campaign_id, idempotency_key, kind, amount, resource, created_at)
       VALUES ('legacy_settle_v6_cli', ?, 'settle:inv_v6_cli', 'settle', 1, 'mixed', ?)`,
    )
    .run(campaignId, now);
  e.storage.store.db
    .prepare(
      `INSERT INTO budget_entries(id, campaign_id, idempotency_key, kind, amount, resource, created_at)
       VALUES ('legacy_reconcile_v6_cli', ?, 'reconcile:rec:inv_v6_cli', 'reconcile', 1, 'mixed', ?)`,
    )
    .run(campaignId, now);
  e.storage.store.db.prepare("UPDATE invocations SET state = 'completed' WHERE id = 'inv_v6_cli'").run();
  e.storage.store.db.exec("ALTER TABLE invocations DROP COLUMN revision");
  e.storage.store.db.exec("ALTER TABLE invocations DROP COLUMN budget_phase");
  e.storage.store.db.exec("ALTER TABLE task_runs DROP COLUMN finish_acceptance_json");
  e.storage.store.db.exec("ALTER TABLE budget_entries DROP COLUMN details_json");
  e.storage.store.db.prepare("DELETE FROM schema_migrations WHERE version = 7").run();
  e.storage.store.db
    .prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (6, ?)")
    .run(now);
  e.close();

  const cli = join(process.cwd(), "dist/src/cli/index.js");
  const result = spawnSync(process.execPath, [cli, "audit", campaignId, "--data-dir", dir, "--json"], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const parsed = JSON.parse(result.stdout) as {
    schema_version: number;
    read_only: boolean;
    issues: { code: string }[];
    invocations: { id: string; phase: string; conflict: string | null }[];
  };
  assert.equal(parsed.schema_version, 6);
  assert.equal(parsed.read_only, true);
  assert.ok(parsed.issues.some((i) => i.code === "schema_legacy_read_only"));
  const inv = parsed.invocations.find((i) => i.id === "inv_v6_cli")!;
  assert.equal(inv.phase, "legacy_review");
  assert.equal(inv.conflict, "multiple_final_entries");

  const db = new DatabaseSync(join(dir, "rionext.sqlite"), { readOnly: true });
  try {
    const version = db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number };
    assert.equal(Number(version.v), 6, "the CLI audit did not migrate the database");
    const cols = (db.prepare("PRAGMA table_info(invocations)").all() as { name: string }[]).map((c) => c.name);
    assert.equal(cols.includes("budget_phase"), false, "the CLI audit did not add v7 columns");
  } finally {
    db.close();
  }
});

test("CLI audit wraps empty/corrupt databases in actionable errors", () => {
  const cli = join(process.cwd(), "dist/src/cli/index.js");

  const emptyDir = tmp();
  writeFileSync(join(emptyDir, "rionext.sqlite"), "");
  const empty = spawnSync(process.execPath, [cli, "audit", "camp_id", "--data-dir", emptyDir, "--json"], {
    encoding: "utf8",
  });
  assert.equal(empty.status, 2);
  assert.match(empty.stderr, /audit_database_unreadable/);
  assert.match(empty.stderr, /empty, corrupt or not a RioNext database/);
  assert.match(empty.stderr, /data directory must be writable|offline copy/);

  const corruptDir = tmp();
  writeFileSync(join(corruptDir, "rionext.sqlite"), "this is not a sqlite database");
  const corrupt = spawnSync(process.execPath, [cli, "audit", "camp_id", "--data-dir", corruptDir, "--json"], {
    encoding: "utf8",
  });
  assert.equal(corrupt.status, 2);
  assert.match(corrupt.stderr, /audit_database_unreadable/);
  assert.match(corrupt.stderr, /offline copy|writable/);

  const missingDir = tmp();
  const missing = spawnSync(process.execPath, [cli, "audit", "camp_id", "--data-dir", missingDir, "--json"], {
    encoding: "utf8",
  });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /audit_database_missing/);
  assert.match(missing.stderr, /check --data-dir/);
});
