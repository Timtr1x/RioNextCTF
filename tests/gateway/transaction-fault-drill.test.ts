/**
 * C16 fault drill: a failure inside the one transaction that owns the
 * invocation CAS, the budget conversion and the resource-lock release must
 * roll back all three. There is no half settlement and a restarted process
 * can retry from the pre-transaction state.
 *
 * The injection is a SQLite trigger created directly by this test on a
 * temporary database. It is not reachable from model arguments, the HTTP API
 * or a production environment variable: no production code reads a fault
 * switch, and the trigger only exists in this test's private DB file.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { makeRuntimeConfig } from "../../src/contracts/config.ts";
import { Engine } from "../../src/controller/engine.ts";
import type { RunLease } from "../../src/domain/types.ts";
import { loadDemoSpec } from "../../src/eval/helpers.ts";
import { InvocationResolution } from "../../src/gateway/invocation-resolution.ts";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "rn-fault-drill-"));
}

function boot(dir: string, id: string): { engine: Engine; lease: RunLease } {
  const engine = new Engine(makeRuntimeConfig(dir), { silent: true, maxCycles: 1 });
  engine.createCampaign(loadDemoSpec(id));
  engine.storage.setCampaignState(id, "active", { kind: "user", id: "t" });
  const run = engine.storage.claimDecideAsOwner(id, "ctrl")!;
  return {
    engine,
    lease: {
      run_id: run.run_id,
      campaign_id: id,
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
    },
  };
}

function prepare(engine: Engine, lease: RunLease, campaignId: string, id: string): InvocationResolution {
  const resolution = new InvocationResolution(engine.storage);
  resolution.prepareAndReserve({
    id,
    campaign_id: campaignId,
    run_id: lease.run_id,
    kind: "tool",
    purpose: "fault-drill",
    fence: lease.fence,
    cancel_epoch: 0,
    reserved_calls: 1,
    reserved_tokens: 100,
  });
  return resolution;
}

function snapshot(engine: Engine, campaignId: string, invocationId: string): Record<string, unknown> {
  const db = engine.storage.store.db;
  return {
    invocation: db
      .prepare(
        "SELECT state, budget_phase, revision, actual_tokens, actual_cost FROM invocations WHERE id = ?",
      )
      .get(invocationId),
    account: db.prepare("SELECT * FROM budget_accounts WHERE campaign_id = ?").get(campaignId),
    entries: db
      .prepare("SELECT id, kind, idempotency_key, amount FROM budget_entries WHERE campaign_id = ? ORDER BY id")
      .all(campaignId),
    locks: db.prepare("SELECT lock_key, invocation_id, effect_known FROM resource_locks WHERE campaign_id = ? ORDER BY lock_key").all(campaignId),
    event_count: (db.prepare("SELECT COUNT(*) AS c FROM events WHERE campaign_id = ?").get(campaignId) as { c: number }).c,
  };
}

function settleCommit(resolution: InvocationResolution, campaignId: string, invocationId: string, releaseLocks: boolean) {
  return resolution.commit({
    invocationId,
    campaignId,
    fromStates: ["running"],
    toState: "completed",
    budget: {
      action: "settle",
      reserved: { calls: 1, tokens: 100, cost: 0 },
      actual: { calls: 1, tokens: 37, cost: 0 },
      source: "fault_drill",
    },
    releaseLocks,
  });
}

test("C16 fault drill: a failure at the budget write rolls back CAS and ledger; restart retries cleanly", () => {
  const dir = tmp();
  const campaignId = "fault_budget";
  const { engine, lease } = boot(dir, campaignId);
  const resolution = prepare(engine, lease, campaignId, "inv_fault_budget");
  assert.equal(resolution.beginSend("inv_fault_budget").committed, true);

  engine.storage.store.db.exec(
    `CREATE TRIGGER fail_budget_write
     BEFORE UPDATE OF spent_calls ON budget_accounts
     BEGIN
       SELECT RAISE(ABORT, 'injected_budget_failure');
     END;`,
  );
  const before = snapshot(engine, campaignId, "inv_fault_budget");
  assert.throws(() => settleCommit(resolution, campaignId, "inv_fault_budget", false), /injected_budget_failure/);
  assert.deepEqual(snapshot(engine, campaignId, "inv_fault_budget"), before, "CAS and the ledger move rolled back together");

  engine.close();
  // Restart: the rollback is durable, and the injected trigger is still only
  // a row in this test database — dropping it is the test's next step.
  const reopened = new Engine(makeRuntimeConfig(dir), { silent: true, maxCycles: 1 });
  try {
    assert.deepEqual(snapshot(reopened, campaignId, "inv_fault_budget"), before, "restart observes the pre-failure state");
    reopened.storage.store.db.exec("DROP TRIGGER fail_budget_write");
    const retry = new InvocationResolution(reopened.storage);
    const done = settleCommit(retry, campaignId, "inv_fault_budget", false);
    assert.equal(done.committed, true);
    assert.equal(done.budget_phase, "settled");
    const account = reopened.storage.store.db
      .prepare("SELECT reserved_tokens, spent_tokens, free_tokens FROM budget_accounts WHERE campaign_id = ?")
      .get(campaignId) as { reserved_tokens: number; spent_tokens: number; free_tokens: number };
    assert.equal(Number(account.reserved_tokens), 0);
    assert.equal(Number(account.spent_tokens), 37, "the actual usage is charged exactly once after the retry");
    assert.equal(Number(account.free_tokens), 9_999_963);
    const finals = reopened.storage.store.db
      .prepare("SELECT COUNT(*) AS c FROM budget_entries WHERE campaign_id = ? AND idempotency_key = ?")
      .get(campaignId, "inv:inv_fault_budget:final") as { c: number };
    assert.equal(Number(finals.c), 1, "one final entry, not a half-written pair");
  } finally {
    reopened.close();
  }
});

test("C16 fault drill: a failure during lock release rolls back CAS and budget; restart adjudicates once", () => {
  const dir = tmp();
  const campaignId = "fault_lock";
  const { engine, lease } = boot(dir, campaignId);
  const resolution = prepare(engine, lease, campaignId, "inv_fault_lock");
  assert.equal(resolution.beginSend("inv_fault_lock").committed, true);
  assert.equal(engine.storage.acquireResourceLock(campaignId, `workspace:${campaignId}:${lease.run_id}`, "inv_fault_lock", true), true);

  engine.storage.store.db.exec(
    `CREATE TRIGGER fail_lock_release
     BEFORE DELETE ON resource_locks
     WHEN OLD.invocation_id = 'inv_fault_lock'
     BEGIN
       SELECT RAISE(ABORT, 'injected_lock_release_failure');
     END;`,
  );
  const before = snapshot(engine, campaignId, "inv_fault_lock");
  assert.throws(
    () => settleCommit(resolution, campaignId, "inv_fault_lock", true),
    /injected_lock_release_failure/,
  );
  assert.deepEqual(
    snapshot(engine, campaignId, "inv_fault_lock"),
    before,
    "the CAS, the settled entry, the account move and the lock delete all rolled back",
  );

  engine.close();
  const reopened = new Engine(makeRuntimeConfig(dir), { silent: true, maxCycles: 1 });
  try {
    assert.deepEqual(snapshot(reopened, campaignId, "inv_fault_lock"), before, "restart observes a live reservation and its lock");
    const locks = reopened.storage.listResourceLocks(campaignId);
    assert.equal(locks.length, 1);
    reopened.storage.store.db.exec("DROP TRIGGER fail_lock_release");

    const done = reopened.adjudicate(campaignId, "inv_fault_lock", "confirmed_completed", "fault drill retry", {
      actual: { calls: 1, tokens: 37, cost: 0 },
      basis: "transaction rollback drill; no half settlement observed",
    });
    assert.equal(done.state, "reconciled");
    assert.equal(done.budget_phase, "settled");
    assert.equal(reopened.storage.listResourceLocks(campaignId).length, 0, "the audited path releases the lock");
    const account = reopened.storage.store.db
      .prepare("SELECT reserved_tokens, spent_tokens FROM budget_accounts WHERE campaign_id = ?")
      .get(campaignId) as { reserved_tokens: number; spent_tokens: number };
    assert.equal(Number(account.reserved_tokens), 0);
    assert.equal(Number(account.spent_tokens), 37);

    const again = reopened.adjudicate(campaignId, "inv_fault_lock", "confirmed_completed", "repeat", {
      actual: { calls: 1, tokens: 37, cost: 0 },
      basis: "repeat is an idempotent no-op",
    });
    assert.equal(again.state, "reconciled");
    const after = reopened.storage.store.db
      .prepare("SELECT spent_tokens FROM budget_accounts WHERE campaign_id = ?")
      .get(campaignId) as { spent_tokens: number };
    assert.equal(Number(after.spent_tokens), 37, "a repeated adjudication does not charge twice");
    const finals = reopened.storage.store.db
      .prepare("SELECT COUNT(*) AS c FROM budget_entries WHERE campaign_id = ? AND idempotency_key = ?")
      .get(campaignId, "inv:inv_fault_lock:final") as { c: number };
    assert.equal(Number(finals.c), 1);
  } finally {
    reopened.close();
  }
});
