/**
 * C10: InvocationBook v7 fields — every state write bumps revision, prepare
 * starts at revision 0 / phase "none", and markCas accepts optional
 * expectedRevision/fromPhases guards while old call shapes keep working.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BudgetLedger } from "../../src/gateway/budget-ledger.ts";
import { DispatchGate } from "../../src/gateway/dispatch.ts";
import { InvocationBook } from "../../src/gateway/invocation.ts";
import { ArtifactStore } from "../../src/storage/artifacts.ts";
import { Store } from "../../src/storage/db.ts";
import { StorageService } from "../../src/storage/service.ts";
import { FileEffectAdapter } from "../../src/tools/effect-adapter.ts";

function boot() {
  const dir = mkdtempSync(join(tmpdir(), "rn-invrev-"));
  const store = new Store(join(dir, "rionext.sqlite"));
  const now = new Date().toISOString();
  store.db
    .prepare("INSERT INTO campaigns(id, spec_json, state, created_at, updated_at) VALUES ('camp_rev', '{}', 'active', ?, ?)")
    .run(now, now);
  const storage = new StorageService(store, new ArtifactStore(join(dir, "artifacts")));
  return { dir, storage, book: new InvocationBook(storage), close: () => store.close() };
}

function prepare(book: InvocationBook, id: string) {
  return book.prepare({
    campaign_id: "camp_rev",
    run_id: "run_rev",
    kind: "model",
    purpose: "decide",
    fence: 1,
    cancel_epoch: 0,
    reserved_calls: 1,
    reserved_tokens: 16,
    id,
  });
}

test("C10: prepare records revision 0 and budget_phase none", () => {
  const e = boot();
  try {
    const inv = prepare(e.book, "inv_rev");
    assert.equal(inv.revision, 0);
    assert.equal(inv.budget_phase, "none");
    const row = e.book.get("inv_rev");
    assert.equal(Number(row.revision), 0);
    assert.equal(row.budget_phase, "none");
  } finally {
    e.close();
  }
});

test("C10: mark and markCas each bump revision by one", () => {
  const e = boot();
  try {
    prepare(e.book, "inv_rev");
    e.book.mark("inv_rev", "dispatching");
    assert.equal(Number(e.book.get("inv_rev").revision), 1);
    e.book.mark("inv_rev", "running", { budget_phase: "reserved" });
    const running = e.book.get("inv_rev");
    assert.equal(Number(running.revision), 2);
    assert.equal(running.budget_phase, "reserved");

    assert.equal(e.book.markCas("inv_rev", ["running"], "completed", {}, { expectedRevision: 2 }), true);
    const done = e.book.get("inv_rev");
    assert.equal(Number(done.revision), 3);
    assert.equal(done.state, "completed");

    // A stale revision or state no longer matches: no write, no revision bump.
    assert.equal(e.book.markCas("inv_rev", ["completed"], "uncertain", {}, { expectedRevision: 2 }), false);
    assert.equal(e.book.markCas("inv_rev", ["running"], "uncertain", {}, { expectedRevision: 3 }), false);
    assert.equal(Number(e.book.get("inv_rev").revision), 3);
  } finally {
    e.close();
  }
});

test("C10: markCas guards on phase and keeps the legacy call shape working", () => {
  const e = boot();
  try {
    prepare(e.book, "inv_phase");
    e.book.mark("inv_phase", "running", { budget_phase: "reserved" });
    const rev = Number(e.book.get("inv_phase").revision);

    assert.equal(
      e.book.markCas("inv_phase", ["running"], "completed", {}, { expectedRevision: rev, fromPhases: ["none"] }),
      false,
      "the phase guard refuses a non-matching phase",
    );
    assert.equal(
      e.book.markCas("inv_phase", ["running"], "completed", { budget_phase: "settled" }, { expectedRevision: rev, fromPhases: ["reserved"] }),
      true,
    );
    const done = e.book.get("inv_phase");
    assert.equal(done.budget_phase, "settled");
    assert.equal(Number(done.revision), rev + 1);

    // Old two-argument/three-argument call shapes remain compatible.
    prepare(e.book, "inv_plain");
    assert.equal(e.book.markCas("inv_plain", ["prepared"], "running"), true);
    assert.equal(Number(e.book.get("inv_plain").revision), 1);
    assert.equal(e.book.get("inv_plain").budget_phase, "none");
  } finally {
    e.close();
  }
});

test("C10: markCas never fails open on empty or misplaced guards", () => {
  const e = boot();
  try {
    prepare(e.book, "inv_guard");
    e.book.mark("inv_guard", "running", { budget_phase: "reserved" });
    const rev = Number(e.book.get("inv_guard").revision);

    assert.throws(
      () => e.book.markCas("inv_guard", ["running"], "completed", {}, { fromPhases: [] }),
      /empty_from_phases/,
      "an empty phase list is rejected instead of becoming an unguarded CAS",
    );
    assert.throws(
      () => e.book.markCas("inv_guard", ["running"], "completed", { expectedRevision: rev }),
      /misplaced_cas_guard:expectedRevision/,
      "a guard in extra is rejected instead of being silently ignored",
    );
    assert.throws(
      () => e.book.markCas("inv_guard", ["running"], "completed", { fromPhases: ["reserved"] }),
      /misplaced_cas_guard:fromPhases/,
    );

    const row = e.book.get("inv_guard");
    assert.equal(row.state, "running");
    assert.equal(row.budget_phase, "reserved");
    assert.equal(Number(row.revision), rev);
  } finally {
    e.close();
  }
});

test("C10: setExternalId bumps revision; a late archive only annotates", () => {
  const e = boot();
  try {
    prepare(e.book, "inv_ext");
    e.book.setExternalId("inv_ext", "ex_1");
    let row = e.book.get("inv_ext");
    assert.equal(row.external_id, "ex_1");
    assert.equal(Number(row.revision), 1);

    e.book.mark("inv_ext", "completed", { budget_phase: "settled" });
    const rev = Number(e.book.get("inv_ext").revision);
    const gate = new DispatchGate(
      e.storage,
      new BudgetLedger(e.storage),
      e.book,
      new FileEffectAdapter(join(e.dir, "fx")),
    );
    gate.archiveLateResult("camp_rev", "inv_ext", { note: "late answer" });

    row = e.book.get("inv_ext");
    assert.equal(Number(row.revision), rev, "archiving a late result does not bump revision");
    assert.equal(row.state, "completed");
    assert.equal(row.budget_phase, "settled");
    assert.match(String(row.error_json), /late_archive/, "the late answer is still recorded");
  } finally {
    e.close();
  }
});

test("C10: invalid revision or phase input is rejected before writing", () => {
  const e = boot();
  try {
    prepare(e.book, "inv_bad");
    assert.throws(
      () => e.book.markCas("inv_bad", ["prepared"], "running", {}, { expectedRevision: -1 }),
      /invalid_expected_revision/,
    );
    assert.throws(() => e.book.mark("inv_bad", "running", { budget_phase: "bogus" }), /invalid_budget_phase/);
    assert.equal(Number(e.book.get("inv_bad").revision), 0);
    assert.equal(e.book.get("inv_bad").state, "prepared");
  } finally {
    e.close();
  }
});
