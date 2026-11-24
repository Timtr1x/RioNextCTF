/**
 * C16 / VR02–VR04: the read-only legacy lifecycle audit.
 *
 * VR02 maps to conflicting settle/reconcile history, state/phase/operation/
 * lock contradictions, and missing provenance/finish/container identity.
 * VR03 maps to negative buckets and the budget conservation equation.
 * VR04 maps to per-invocation open responsibilities vs the campaign account.
 * Every test snapshots the write-side tables around the audit to prove it
 * never changes the account or the lifecycle rows.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { makeRuntimeConfig } from "../../src/contracts/config.ts";
import { Engine } from "../../src/controller/engine.ts";
import type { RunLease } from "../../src/domain/types.ts";
import { loadDemoSpec } from "../../src/eval/helpers.ts";
import { InvocationResolution } from "../../src/gateway/invocation-resolution.ts";
import { auditCampaign, formatLifecycleAudit } from "../../src/gateway/lifecycle-audit.ts";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "rn-audit-"));
}

function boot(id: string): Engine {
  const e = new Engine(makeRuntimeConfig(tmp()), { silent: true, maxCycles: 1 });
  e.createCampaign(loadDemoSpec(id));
  e.storage.setCampaignState(id, "active", { kind: "user", id: "t" });
  return e;
}

function decideLease(e: Engine, campaignId: string): RunLease {
  const run = e.storage.claimDecideAsOwner(campaignId, "ctrl")!;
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
    lease_owner: "ctrl",
    controller_generation: run.controller_generation,
    continuation_of: null,
  };
}

function prepare(
  e: Engine,
  lease: RunLease,
  campaignId: string,
  id: string,
  calls = 1,
  tokens = 100,
  effectClass?: "pure" | "read" | "workspace_write" | "external_write" | "unknown",
): InvocationResolution {
  const resolution = new InvocationResolution(e.storage);
  resolution.prepareAndReserve({
    id,
    campaign_id: campaignId,
    run_id: lease.run_id,
    kind: "tool",
    purpose: "audit",
    fence: lease.fence,
    cancel_epoch: 0,
    effect_class: effectClass,
    reserved_calls: calls,
    reserved_tokens: tokens,
  });
  return resolution;
}

function insertEntry(
  e: Engine,
  campaignId: string,
  id: string,
  key: string,
  kind: "reserve" | "liability" | "settle" | "reconcile" | "review_resolution",
  amount = 1,
): void {
  e.storage.store.db
    .prepare(
      `INSERT INTO budget_entries(id, campaign_id, idempotency_key, kind, amount, resource, created_at)
       VALUES (?, ?, ?, ?, ?, 'mixed', ?)`,
    )
    .run(id, campaignId, key, kind, amount, new Date().toISOString());
}

function snapshot(e: Engine, campaignId: string): Record<string, unknown> {
  const db = e.storage.store.db;
  return {
    account: db.prepare("SELECT * FROM budget_accounts WHERE campaign_id = ?").get(campaignId),
    entries: db.prepare("SELECT * FROM budget_entries WHERE campaign_id = ? ORDER BY id").all(campaignId),
    invocations: db
      .prepare(
        "SELECT id, state, budget_phase, revision, reserved_calls, reserved_tokens, reserved_cost, actual_tokens, actual_cost, external_id, execution_handle FROM invocations WHERE campaign_id = ? ORDER BY id",
      )
      .all(campaignId),
    operations: db.prepare("SELECT * FROM operations WHERE campaign_id = ? ORDER BY execution_id").all(campaignId),
    locks: db.prepare("SELECT * FROM resource_locks WHERE campaign_id = ? ORDER BY lock_key").all(campaignId),
    runs: db
      .prepare("SELECT id, state, finish_requested, finish_submission_id, finish_acceptance_json FROM task_runs WHERE campaign_id = ? ORDER BY id")
      .all(campaignId),
    event_count: (db.prepare("SELECT COUNT(*) AS c FROM events WHERE campaign_id = ?").get(campaignId) as { c: number }).c,
  };
}

test("VR02: audit reports conflicting terminal history, contradictory operations/locks and missing provenance", () => {
  const id = "audit02";
  const e = boot(id);
  try {
    const lease = decideLease(e, id);

    // 1) Two terminal authorities for the same invocation: settle + reconcile.
    const conflict = prepare(e, lease, id, "inv_conflict", 1, 100);
    insertEntry(e, id, "legacy_settle_conflict", "settle:inv_conflict", "settle");
    insertEntry(e, id, "legacy_reconcile_conflict", "reconcile:rec:inv_conflict", "reconcile");
    e.storage.store.db
      .prepare("UPDATE invocations SET state = 'completed', budget_phase = 'legacy_review' WHERE id = 'inv_conflict'")
      .run();
    assert.equal(conflict.inspect("inv_conflict").phase, "legacy_review");

    // 2) A historical conflict already closed by an audited recorded_only review.
    prepare(e, lease, id, "inv_review", 1, 50);
    e.storage.store.db
      .prepare(
        `UPDATE budget_accounts SET reserved_calls = reserved_calls - 1, reserved_tokens = reserved_tokens - 50,
           spent_calls = spent_calls + 1, spent_tokens = spent_tokens + 50
         WHERE campaign_id = ?`,
      )
      .run(id);
    insertEntry(e, id, "legacy_settle_review", "settle:inv_review", "settle");
    insertEntry(e, id, "legacy_reconcile_review", "reconcile:rec:inv_review", "reconcile");
    e.storage.store.db
      .prepare(
        `INSERT INTO budget_entries(id, campaign_id, idempotency_key, kind, amount, resource, invocation_id, created_at, details_json)
         VALUES ('review_inv_review', ?, 'inv:inv_review:review', 'review_resolution', 0, 'mixed', 'inv_review', ?,
                 '{"source":"adjudicate.completed","resolved_phase":"reconciled","account_effect":"recorded_only","actor":{"kind":"user","id":"cli"},"basis":"legacy invoice"}')`,
      )
      .run(id, new Date().toISOString());
    e.storage.store.db
      .prepare("UPDATE invocations SET state = 'completed', budget_phase = 'reconciled' WHERE id = 'inv_review'")
      .run();

    // 3) An old active tool row with no ledger, no handle and no event.
    e.storage.store.db
      .prepare(
        `INSERT INTO invocations(id, campaign_id, run_id, kind, state, fence, cancel_epoch, budget_phase, external_id, created_at, updated_at)
         VALUES ('inv_active_missing', ?, ?, 'tool', 'running', 1, 0, 'none', 'kali_inv_active_missing', ?, ?)`,
      )
      .run(id, lease.run_id, new Date().toISOString(), new Date().toISOString());

    // 4) Operation contradictions: one running op on a terminal invocation,
    //    one op pointing at a missing invocation.
    const now = new Date().toISOString();
    e.storage.store.db
      .prepare(
        `INSERT INTO operations(execution_id, campaign_id, invocation_id, state, created_at)
         VALUES ('kali_inv_conflict', ?, 'inv_conflict', 'running', ?)`,
      )
      .run(id, now);
    e.storage.store.db
      .prepare(
        `INSERT INTO operations(execution_id, campaign_id, invocation_id, state, created_at)
         VALUES ('kali_orphan', ?, 'inv_missing_row', 'running', ?)`,
      )
      .run(id, now);

    // 5) A known-effect lock left behind by a terminal invocation and an
    //    unknown-effect lock retained for the same row.
    e.storage.acquireResourceLock(id, `workspace:${id}:run_1`, "inv_conflict", true);
    e.storage.acquireResourceLock(id, "target:example.test", "inv_conflict", false);

    // 6) A submitted finish without the formal v7 receipt, plus a run that
    //    only requested finish (markFinishRequested is not an accepted finish).
    e.storage.store.db
      .prepare(
        `INSERT INTO task_runs(id, campaign_id, step_id, mode, kind, attempt_no, lease_owner, fence, deadline_ms, state, finish_requested,
           finish_submission_id, finish_submitted_at, created_at, updated_at)
         VALUES ('run_legacy_finish', ?, NULL, 'execute', 'execute', 1, 'ctrl', 1, ?, 'finished', 1, 'sub_legacy', ?, ?, ?)`,
      )
      .run(id, Date.now() + 60_000, now, now, now);
    e.storage.store.db
      .prepare(
        `INSERT INTO task_runs(id, campaign_id, step_id, mode, kind, attempt_no, lease_owner, fence, deadline_ms, state, finish_requested,
           created_at, updated_at)
         VALUES ('run_requested_only', ?, NULL, 'execute', 'execute', 1, 'ctrl', 1, ?, 'running', 1, ?, ?)`,
      )
      .run(id, Date.now() + 60_000, now, now);

    const before = snapshot(e, id);
    const report = auditCampaign(e.storage.store.db, id);
    const after = snapshot(e, id);
    assert.deepEqual(after, before, "the audit does not mutate account, ledger, lifecycle rows, locks or events");

    const codes = new Set(report.issues.map((i) => i.code));
    assert.ok(codes.has("invocation_conflicting_ledger"), "settle+reconcile conflict is reported");
    assert.ok(codes.has("legacy_review_unresolved"), "unresolved legacy_review requires adjudication");
    assert.ok(codes.has("invocation_missing_ledger"), "active row without reservation history is reported");
    assert.ok(codes.has("invocation_missing_execution_handle"), "active tool row without a handle is reported");
    assert.ok(codes.has("invocation_missing_provenance"), "row without lifecycle events is reported");
    assert.ok(codes.has("operation_state_conflict"), "running operation on a terminal invocation is reported");
    assert.ok(codes.has("operation_orphan_invocation"), "operation pointing at a missing invocation is reported");
    assert.ok(codes.has("resource_lock_stale_known"), "known-effect lock on a terminal invocation is reported");
    assert.ok(codes.has("resource_lock_unknown_effect_retained"), "unknown-effect lock is surfaced, not silently released");
    assert.ok(codes.has("run_finish_submitted_without_receipt"), "submitted finish without a formal receipt is reported");
    assert.ok(codes.has("run_finish_requested_without_receipt"), "a finish request is not described as accepted");
    assert.ok(codes.has("review_recorded_only_limitation"), "recorded_only is surfaced as a limitation");

    assert.equal(report.read_only, true);
    assert.match(report.read_only_scope, /wal/i);
    assert.match(report.read_only_scope, /offline copy/);
    assert.ok(report.limitations.some((l) => /wal/i.test(l)));
    assert.equal(report.ok, false);
    assert.equal(report.summary.legacy_review_count, 1);
    assert.equal(report.summary.recorded_only_count, 1);
    assert.equal(report.summary.review_marker_invalid_count, 0);
    assert.equal(report.summary.missing_finish_receipt_count, 1);
    assert.equal(report.summary.finish_submitted_without_receipt_count, 1);
    assert.equal(report.summary.finish_requested_without_receipt_count, 1);
    assert.ok(report.budget.unresolved.some((u) => u.invocation_id === "inv_conflict" && u.phase === "legacy_review"));
    const reviewed = report.invocations.find((i) => i.id === "inv_review")!;
    assert.equal(reviewed.review?.recorded_only, true);
    assert.equal(reviewed.conflict, "multiple_final_entries");
    assert.equal(reviewed.effective_conflict, null, "the review marker supersedes the historical conflict");
    assert.ok(report.limitations.some((l) => l.includes("recorded_only")));
    assert.ok(report.limitations.some((l) => l.includes("legacy_review")));
    assert.match(formatLifecycleAudit(report), /READ-ONLY/);
    assert.match(formatLifecycleAudit(report), /legacy_review_unresolved/);
  } finally {
    e.close();
  }
});

test("VR02: a v6 database is audited read-only without running the v7 migration", () => {
  const id = "audit02v6";
  const dir = tmp();
  const e = new Engine(makeRuntimeConfig(dir), { silent: true, maxCycles: 1 });
  e.createCampaign(loadDemoSpec(id));
  e.storage.setCampaignState(id, "active", { kind: "user", id: "t" });
  const lease = decideLease(e, id);
  try {
    prepare(e, lease, id, "inv_v6", 1, 100);
    insertEntry(e, id, "legacy_settle_v6", "settle:inv_v6", "settle");
    insertEntry(e, id, "legacy_reconcile_v6", "reconcile:rec:inv_v6", "reconcile");
    e.storage.store.db.prepare("UPDATE invocations SET state = 'completed' WHERE id = 'inv_v6'").run();
    // Rewind the physical schema to v6: the audit must not need (or add) the
    // v7 columns, and must derive the conflict from the old ledger keys.
    e.storage.store.db.exec("ALTER TABLE invocations DROP COLUMN revision");
    e.storage.store.db.exec("ALTER TABLE invocations DROP COLUMN budget_phase");
    e.storage.store.db.exec("ALTER TABLE task_runs DROP COLUMN finish_acceptance_json");
    e.storage.store.db.exec("ALTER TABLE budget_entries DROP COLUMN details_json");
    e.storage.store.db.prepare("DELETE FROM schema_migrations WHERE version = 7").run();
    e.storage.store.db
      .prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (6, ?)")
      .run(new Date().toISOString());
  } finally {
    e.close();
  }

  const dbPath = join(dir, "rionext.sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true, enableForeignKeyConstraints: true });
  try {
    const report = auditCampaign(db, id);
    assert.equal(report.schema_version, 6);
    assert.equal(report.read_only, true);
    assert.ok(report.issues.some((i) => i.code === "schema_legacy_read_only"));
    const inv = report.invocations.find((i) => i.id === "inv_v6")!;
    assert.equal(inv.conflict, "multiple_final_entries");
    assert.equal(inv.phase, "legacy_review");
    assert.equal(report.schema_version, 6);
    const version = db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number };
    assert.equal(Number(version.v), 6, "the audit did not migrate the database");
    const cols = (db.prepare("PRAGMA table_info(invocations)").all() as { name: string }[]).map((c) => c.name);
    assert.equal(cols.includes("budget_phase"), false, "the audit did not add v7 columns");
  } finally {
    db.close();
  }
});

test("P2: an invalid review marker does not mask the underlying legacy conflict", () => {
  const id = "audit_bad_review";
  const e = boot(id);
  try {
    const lease = decideLease(e, id);
    prepare(e, lease, id, "inv_bad_review", 1, 100);
    insertEntry(e, id, "legacy_settle_bad_review", "settle:inv_bad_review", "settle");
    insertEntry(e, id, "legacy_reconcile_bad_review", "reconcile:rec:inv_bad_review", "reconcile");
    e.storage.store.db
      .prepare(
        `INSERT INTO budget_entries(id, campaign_id, idempotency_key, kind, amount, resource, invocation_id, created_at, details_json)
         VALUES ('bad_review_marker', ?, 'inv:inv_bad_review:review', 'review_resolution', 0, 'mixed', 'inv_bad_review', ?,
                 '{"account_effect":"recorded_only","actor":{"kind":"user","id":"cli"},"basis":"claimed but incomplete"}')`,
      )
      .run(id, new Date().toISOString());
    e.storage.store.db
      .prepare("UPDATE invocations SET state = 'completed', budget_phase = 'reconciled' WHERE id = 'inv_bad_review'")
      .run();

    const report = auditCampaign(e.storage.store.db, id);
    assert.equal(report.summary.review_marker_invalid_count, 1);
    const invalid = report.issues.find((i) => i.code === "review_marker_invalid")!;
    assert.ok(invalid, "the corrupt marker is named");
    assert.equal(invalid.severity, "error");
    assert.match(String(invalid.details?.invalid_reason), /resolved_phase/);
    const conflict = report.issues.find((i) => i.code === "invocation_conflicting_ledger")!;
    assert.ok(conflict, "the underlying conflict is still reported");
    assert.equal(conflict.severity, "error", "an invalid marker cannot downgrade the conflict to a warning");
    assert.ok(report.issues.some((i) => i.code === "legacy_review_unresolved"));

    const inv = report.invocations.find((i) => i.id === "inv_bad_review")!;
    assert.equal(inv.review?.valid, false);
    assert.equal(inv.phase, "legacy_review");
    assert.equal(inv.effective_conflict, "multiple_final_entries", "the conflict is not masked as reconciled");
    assert.match(String(inv.review?.invalid_reason), /resolved_phase/);
    assert.equal(report.ok, false);
  } finally {
    e.close();
  }
});

test("P2: a review resolution event without a review marker is not trusted", () => {
  const id = "audit_missing_review";
  const e = boot(id);
  try {
    const now = new Date().toISOString();
    e.storage.store.db
      .prepare(
        `INSERT INTO invocations(id, campaign_id, run_id, kind, state, fence, cancel_epoch, created_at, updated_at)
         VALUES ('inv_missing_marker', ?, 'run_missing', 'tool', 'completed', 1, 0, ?, ?)`,
      )
      .run(id, now, now);
    e.storage.appendEvent(
      id,
      "invocation.budget_review_resolved",
      { invocation_id: "inv_missing_marker", verdict: "completed" },
      { kind: "user", id: "cli" },
      "inv_missing_marker",
    );
    const report = auditCampaign(e.storage.store.db, id);
    const issue = report.issues.find(
      (i) => i.code === "review_marker_invalid" && i.entity_id === "inv_missing_marker",
    )!;
    assert.ok(issue, "the missing marker is named");
    assert.equal(issue.severity, "error");
    assert.equal(issue.details?.invalid_reason, "marker_missing");
    assert.equal(report.summary.review_marker_invalid_count, 1);
    assert.equal(report.ok, false);
  } finally {
    e.close();
  }
});

test("P1: an active local tool without a handle is info; an external effect stays an error", () => {
  const id = "audit_local_tool";
  const e = boot(id);
  try {
    const lease = decideLease(e, id);
    const local = prepare(e, lease, id, "inv_local_read", 1, 10, "read");
    local.beginSend("inv_local_read");
    const external = prepare(e, lease, id, "inv_external_write", 1, 10, "external_write");
    external.beginSend("inv_external_write");

    const report = auditCampaign(e.storage.store.db, id);
    const localIssues = report.issues.filter((i) => i.entity_id === "inv_local_read");
    const externalIssues = report.issues.filter((i) => i.entity_id === "inv_external_write");
    assert.ok(localIssues.some((i) => i.code === "local_tool_without_execution_handle" && i.severity === "info"));
    assert.equal(
      localIssues.some((i) => i.code === "invocation_missing_execution_handle"),
      false,
      "a pure local tool is not an external execution-identity fault",
    );
    assert.ok(
      externalIssues.some((i) => i.code === "invocation_missing_execution_handle" && i.severity === "error"),
      "an external_write tool without a handle remains an error",
    );
    assert.equal(report.summary.missing_execution_identity_count, 1, "only the external-effect row is counted");
  } finally {
    e.close();
  }
});

test("P1: total is included in negative checks and unmetered residual buckets are reported", () => {
  const id = "audit_unmetered";
  const e = boot(id);
  try {
    const lease = decideLease(e, id);
    prepare(e, lease, id, "inv_unmetered", 1, 100);
    e.storage.store.db
      .prepare(
        `UPDATE budget_accounts
         SET total_calls = -1, reserved_cost = 5, liability_cost = 2
         WHERE campaign_id = ?`,
      )
      .run(id);
    const report = auditCampaign(e.storage.store.db, id);
    const calls = report.budget.resources.calls;
    assert.equal(calls.metered, false);
    assert.ok(calls.negative.includes("total"), "a negative total is a negative bucket");
    assert.deepEqual(calls.residual_buckets, ["reserved"]);
    assert.deepEqual(report.budget.resources.cost.residual_buckets, ["reserved", "liability"]);
    assert.ok(
      report.issues.some((i) => i.code === "budget_negative" && i.details?.resource === "calls" && i.details?.total === -1),
    );
    assert.ok(report.issues.some((i) => i.code === "budget_unmetered_residual" && i.details?.resource === "calls"));
    assert.ok(report.issues.some((i) => i.code === "budget_unmetered_residual" && i.details?.resource === "cost"));
  } finally {
    e.close();
  }
});

test("P2: legacy_review bucket ambiguity is separated from a certain aggregate mismatch", () => {
  const id = "audit_legacy_delta";
  const e = boot(id);
  try {
    const lease = decideLease(e, id);
    prepare(e, lease, id, "inv_legacy_delta", 2, 200);
    insertEntry(e, id, "legacy_settle_delta", "settle:inv_legacy_delta", "settle");
    insertEntry(e, id, "legacy_reconcile_delta", "reconcile:rec:inv_legacy_delta", "reconcile");
    e.storage.store.db
      .prepare("UPDATE invocations SET state = 'completed', budget_phase = 'legacy_review' WHERE id = 'inv_legacy_delta'")
      .run();

    const ambiguous = auditCampaign(e.storage.store.db, id);
    assert.equal(ambiguous.invocations.find((i) => i.id === "inv_legacy_delta")?.phase, "legacy_review");
    assert.equal(ambiguous.budget.aggregate.consistent, true, "legacy placement alone is not a certain mismatch");
    assert.equal(ambiguous.budget.aggregate.legacy_review_ambiguous, true);
    assert.deepEqual(ambiguous.budget.aggregate.certain_delta_reserved, { calls: 0, tokens: 0, cost: 0 });
    assert.deepEqual(ambiguous.budget.aggregate.certain_delta_total, { calls: 0, tokens: 0, cost: 0 });
    assert.deepEqual(ambiguous.budget.aggregate.ambiguous_delta_reserved, { calls: 2, tokens: 200, cost: 0 });
    assert.deepEqual(ambiguous.budget.aggregate.ambiguous_delta_total, { calls: 2, tokens: 200, cost: 0 });
    assert.equal(ambiguous.issues.some((i) => i.code === "budget_aggregate_mismatch"), false);
    assert.ok(ambiguous.issues.some((i) => i.code === "budget_aggregate_ambiguous"));

    // Add one reserved call that no open or legacy bucket can explain.
    e.storage.store.db
      .prepare("UPDATE budget_accounts SET reserved_calls = reserved_calls + 1 WHERE campaign_id = ?")
      .run(id);
    const certain = auditCampaign(e.storage.store.db, id);
    assert.equal(certain.budget.aggregate.consistent, false);
    assert.deepEqual(certain.budget.aggregate.certain_delta_reserved, { calls: 1, tokens: 0, cost: 0 });
    assert.deepEqual(certain.budget.aggregate.certain_delta_total, { calls: 1, tokens: 0, cost: 0 });
    assert.deepEqual(certain.budget.aggregate.ambiguous_delta_reserved, { calls: 2, tokens: 200, cost: 0 });
    assert.deepEqual(certain.budget.aggregate.ambiguous_delta_total, { calls: 2, tokens: 200, cost: 0 });
    const mismatch = certain.issues.find((i) => i.code === "budget_aggregate_mismatch")!;
    assert.ok(mismatch, "the unexplained part is a certain mismatch");
    assert.deepEqual(mismatch.details?.certain_delta_total, { calls: 1, tokens: 0, cost: 0 });
    assert.ok(certain.issues.some((i) => i.code === "budget_aggregate_ambiguous"));
  } finally {
    e.close();
  }
});

test("VR03: negative buckets and the conservation equation are reported", () => {
  const id = "audit03";
  const e = boot(id);
  try {
    const lease = decideLease(e, id);
    prepare(e, lease, id, "inv_budget", 2, 200);
    e.storage.store.db
      .prepare(
        `UPDATE budget_accounts SET free_calls = -5, reserved_tokens = -2, spent_cost = -1
         WHERE campaign_id = ?`,
      )
      .run(id);

    const before = snapshot(e, id);
    const report = auditCampaign(e.storage.store.db, id);
    assert.deepEqual(snapshot(e, id), before, "negative findings are reported without repairing the account");

    assert.deepEqual(report.budget.resources.calls.negative, ["free"]);
    assert.deepEqual(report.budget.resources.tokens.negative, ["reserved"]);
    assert.deepEqual(report.budget.resources.cost.negative, ["spent"]);
    assert.equal(report.budget.resources.calls.conservation.ok, false);
    assert.equal(report.budget.resources.tokens.conservation.ok, false);
    assert.equal(report.budget.resources.calls.metered, true);
    assert.equal(report.budget.resources.cost.metered, false, "demo cost cap is unmetered (total=0)");
    const negative = report.issues.filter((i) => i.code === "budget_negative");
    assert.ok(negative.some((i) => i.details?.resource === "calls"));
    assert.ok(negative.some((i) => i.details?.resource === "tokens"));
    assert.ok(negative.some((i) => i.details?.resource === "cost"));
    assert.ok(report.issues.some((i) => i.code === "budget_conservation" && i.details?.resource === "calls"));
    assert.ok(report.issues.some((i) => i.code === "budget_conservation" && i.details?.resource === "tokens"));
    assert.equal(report.ok, false);
  } finally {
    e.close();
  }
});

test("VR04: open invocation responsibilities are reconciled against the campaign account", () => {
  const id = "audit04";
  const e = boot(id);
  try {
    const lease = decideLease(e, id);
    prepare(e, lease, id, "inv_open_a", 2, 200);
    prepare(e, lease, id, "inv_open_b", 1, 50);

    const clean = auditCampaign(e.storage.store.db, id);
    assert.equal(clean.budget.aggregate.consistent, true);
    assert.deepEqual(clean.budget.aggregate.invocation_reserved, { calls: 3, tokens: 250, cost: 0 });
    assert.deepEqual(clean.budget.aggregate.account_reserved, { calls: 3, tokens: 250, cost: 0 });
    assert.deepEqual(clean.budget.aggregate.delta_reserved, { calls: 0, tokens: 0, cost: 0 });
    assert.equal(clean.issues.some((i) => i.code === "budget_aggregate_mismatch"), false);
    assert.equal(clean.budget.unresolved.length, 2);

    // The account now claims one fewer reserved call than the open invocation
    // rows declare: free went up, so conservation still holds and only the
    // per-invocation aggregate check can see the contradiction.
    e.storage.store.db
      .prepare("UPDATE budget_accounts SET reserved_calls = reserved_calls - 1, free_calls = free_calls + 1 WHERE campaign_id = ?")
      .run(id);
    const before = snapshot(e, id);
    const report = auditCampaign(e.storage.store.db, id);
    assert.deepEqual(snapshot(e, id), before, "aggregate mismatch is reported without moving money");
    assert.equal(report.budget.resources.calls.conservation.ok, true);
    assert.equal(report.budget.aggregate.consistent, false);
    assert.equal(report.budget.aggregate.delta_reserved.calls, -1);
    assert.ok(report.issues.some((i) => i.code === "budget_aggregate_mismatch"));
    assert.equal(report.budget.entries.unattributed, 0);
    assert.equal(report.budget.unresolved.filter((u) => u.phase === "reserved").length, 2);
  } finally {
    e.close();
  }
});
