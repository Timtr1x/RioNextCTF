/**
 * C12–C13: IV01–IV20 — one invocation-resolution authority, explicit budget
 * phases, exactly-once settlement, and a close gate that names unclosed
 * responsibilities. Every assertion goes through the production paths:
 * InvocationResolution, DispatchGate, ModelGateway and commitCompletion.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import { commitCompletion, enterClosing } from "../../src/controller/close.ts";
import { makeRuntimeConfig } from "../../src/contracts/config.ts";
import { Engine } from "../../src/controller/engine.ts";
import { DomainError } from "../../src/domain/errors.ts";
import type { RunLease } from "../../src/domain/types.ts";
import { loadDemoSpec } from "../../src/eval/helpers.ts";
import { BudgetLedger } from "../../src/gateway/budget-ledger.ts";
import { DispatchGate, type DispatchRequest } from "../../src/gateway/dispatch.ts";
import { InvocationBook } from "../../src/gateway/invocation.ts";
import { InvocationResolution } from "../../src/gateway/invocation-resolution.ts";
import { ModelGateway } from "../../src/gateway/gateways.ts";
import { Semaphore } from "../../src/gateway/semaphore.ts";
import { EMPTY_USAGE, SCRIPTED_MODEL } from "../../src/runtime/pi/scripted-stream.ts";
import {
  FileEffectAdapter,
  type EffectAdapter,
  type ExecutionDescriptor,
  type ExecutionEvidence,
} from "../../src/tools/effect-adapter.ts";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "rn-iv-"));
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

function stepLease(e: Engine, campaignId: string): RunLease {
  const root = String(e.storage.list("goals", campaignId)[0]!.id);
  e.storage.proposeStepDirect({
    campaign_id: campaignId,
    producer_id: "t",
    submission_id: `s-${Math.random()}`,
    question: "work",
    kind: "explore",
    goal_refs: [root],
    preconditions: { op: "all", of: [] },
    method_family: "x",
    expected_observations: [],
    completion_criteria: "c",
    fingerprint: `fp-${Math.random()}`,
    reopen_rule: { kind: "never" },
  });
  const claimed = e.storage.claimNextStepAsOwner(campaignId, "ctrl", 1)!;
  return {
    run_id: claimed.run_id,
    campaign_id: campaignId,
    step_id: claimed.step_id,
    mode: "execute",
    kind: claimed.kind,
    attempt_no: claimed.attempt_no,
    fence: claimed.fence,
    cancel_epoch: 0,
    deadline_ms: Date.now() + 60_000,
    lease_owner: "ctrl",
    controller_generation: claimed.controller_generation,
    continuation_of: null,
  };
}

function crashAndReclaim(e: Engine, campaignId: string): void {
  e.storage.store.db.prepare("UPDATE task_runs SET deadline_ms = 0 WHERE campaign_id = ?").run(campaignId);
  e.storage.store.db.prepare("UPDATE controller_locks SET lease_until = 0 WHERE campaign_id = ?").run(campaignId);
  e.storage.recoverStaleRuns(campaignId);
}

function phase(e: Engine, invocationId: string): string {
  return String(e.invocations.get(invocationId).budget_phase);
}

function state(e: Engine, invocationId: string): string {
  return String(e.invocations.get(invocationId).state);
}

function entries(e: Engine, campaignId: string, key: string): Record<string, unknown>[] {
  return e.storage.store.db
    .prepare("SELECT * FROM budget_entries WHERE campaign_id = ? AND idempotency_key = ? ORDER BY created_at")
    .all(campaignId, key) as Record<string, unknown>[];
}

function allEntries(e: Engine, campaignId: string): Record<string, unknown>[] {
  return e.storage.store.db
    .prepare("SELECT * FROM budget_entries WHERE campaign_id = ? ORDER BY created_at, rowid")
    .all(campaignId) as Record<string, unknown>[];
}

function account(e: Engine, campaignId: string): Record<string, unknown> {
  return e.storage.store.db.prepare("SELECT * FROM budget_accounts WHERE campaign_id = ?").get(campaignId) as Record<string, unknown>;
}

function dispatchRequest(lease: RunLease): DispatchRequest {
  return { lease, purpose: "fx", payload: { op: "touch" }, effect: "external_write", envTool: true };
}

/** File effect that lands immediately, with a gateable receipt. */
class DeferredFileAdapter implements EffectAdapter {
  gate: Promise<void> | null = null;
  readonly inner: FileEffectAdapter;
  constructor(root: string) {
    this.inner = new FileEffectAdapter(root);
  }
  describe(invocationId: string): ExecutionDescriptor {
    return this.inner.describe(invocationId);
  }
  send(invocationId: string, payload: unknown): { execution_id: string } {
    return this.inner.send(invocationId, payload);
  }
  async sendAsync(invocationId: string, payload: unknown): Promise<{ execution_id: string }> {
    const r = this.inner.send(invocationId, payload);
    if (this.gate) await this.gate;
    return r;
  }
  query(executionId: string): "unknown" | "completed" | "failed" {
    return this.inner.query(executionId);
  }
  queryEvidence(executionId: string): ExecutionEvidence {
    return this.inner.queryEvidence(executionId);
  }
  sendCount(): number {
    return this.inner.sendCount();
  }
}

/** The effect lands, then the receipt throws after the crash window. */
class DeferredThrowAdapter implements EffectAdapter {
  gate: Promise<void> | null = null;
  readonly inner: FileEffectAdapter;
  constructor(root: string) {
    this.inner = new FileEffectAdapter(root);
  }
  describe(invocationId: string): ExecutionDescriptor {
    return this.inner.describe(invocationId);
  }
  send(invocationId: string, payload: unknown): { execution_id: string } {
    return this.inner.send(invocationId, payload);
  }
  async sendAsync(invocationId: string, payload: unknown): Promise<{ execution_id: string }> {
    this.inner.send(invocationId, payload);
    if (this.gate) await this.gate;
    throw new Error("late transport error");
  }
  query(executionId: string): "unknown" | "completed" | "failed" {
    return this.inner.query(executionId);
  }
  queryEvidence(executionId: string): ExecutionEvidence {
    return this.inner.queryEvidence(executionId);
  }
  sendCount(): number {
    return this.inner.sendCount();
  }
}

/** Evidence adapter whose answers the test scripts per handle. */
class ScriptedEvidenceAdapter implements EffectAdapter {
  evidence = new Map<string, ExecutionEvidence | Promise<ExecutionEvidence>>();
  describe(invocationId: string): ExecutionDescriptor {
    return { handle: `stub_${invocationId}`, queryable: true, replaySafe: false };
  }
  send(invocationId: string): { execution_id: string } {
    return { execution_id: `stub_${invocationId}` };
  }
  sendAsync(invocationId: string): Promise<{ execution_id: string }> {
    return Promise.resolve({ execution_id: `stub_${invocationId}` });
  }
  query(): "unknown" {
    return "unknown";
  }
  async queryEvidence(handle: string): Promise<ExecutionEvidence> {
    return await (this.evidence.get(handle) ?? { status: "unknown", reason: "none" });
  }
  sendCount(): number {
    return 0;
  }
}

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

// ---------------------------------------------------------------------------
// IV01–IV02: prepare+reserve atomicity and the canonical ledger keys
// ---------------------------------------------------------------------------

test("IV01: prepare+reserve is atomic — a budget refusal or ledger failure leaves no row, entry or event", () => {
  const e = boot("iv01");
  const resolution = new InvocationResolution(e.storage);
  const lease = decideLease(e, "iv01");

  e.storage.store.db
    .prepare("UPDATE budget_accounts SET total_calls = 1, free_calls = 0 WHERE campaign_id = ?")
    .run("iv01");
  const before = account(e, "iv01");
  assert.throws(
    () =>
      resolution.prepareAndReserve({
        campaign_id: "iv01",
        run_id: lease.run_id,
        kind: "model",
        purpose: "decide",
        fence: lease.fence,
        cancel_epoch: 0,
        reserved_calls: 1,
        reserved_tokens: 16,
      }),
    (err: unknown) => err instanceof Error && /budget_exhausted|root budget cap/.test(err.message),
  );
  assert.equal(e.storage.list("invocations", "iv01").length, 0, "no invocation row leaked");
  assert.equal(allEntries(e, "iv01").length, 0, "no ledger entry leaked");
  assert.deepEqual(account(e, "iv01"), before, "account unchanged");
  assert.equal(
    e.storage.list("events", "iv01").filter((r) => r.type === "invocation.prepared").length,
    0,
    "the prepared event rolled back with the row",
  );

  // A ledger-level failure AFTER the row and account update must also roll back.
  e.storage.store.db
    .prepare("UPDATE budget_accounts SET total_calls = 10, free_calls = 10 WHERE campaign_id = ?")
    .run("iv01");
  e.storage.store.db
    .prepare(
      `INSERT INTO budget_entries(id, campaign_id, idempotency_key, kind, amount, resource, created_at)
       VALUES ('blocker', 'iv01', 'inv:inv_dup:reserve', 'reserve', 1, 'mixed', ?)`,
    )
    .run(new Date().toISOString());
  const beforeDup = account(e, "iv01");
  assert.throws(
    () =>
      resolution.prepareAndReserve({
        id: "inv_dup",
        campaign_id: "iv01",
        run_id: lease.run_id,
        kind: "tool",
        purpose: "fx",
        fence: lease.fence,
        cancel_epoch: 0,
        reserved_calls: 1,
      }),
    /UNIQUE|constraint/i,
  );
  assert.equal(
    (e.storage.store.db.prepare("SELECT COUNT(*) AS c FROM invocations WHERE id = 'inv_dup'").get() as { c: number }).c,
    0,
  );
  assert.deepEqual(account(e, "iv01"), beforeDup, "the account update rolled back with the ledger insert");
  assert.equal(entries(e, "iv01", "inv:inv_dup:reserve").length, 1, "only the pre-existing blocker remains");
  e.close();
});

test("IV02: a successful prepare+reserve writes the canonical key, phase and per-resource details", () => {
  const e = boot("iv02");
  const resolution = new InvocationResolution(e.storage);
  const lease = decideLease(e, "iv02");
  e.storage.store.db
    .prepare("UPDATE budget_accounts SET total_cost_micro = 1000, free_cost = 1000 WHERE campaign_id = ?")
    .run("iv02");
  const before = account(e, "iv02");
  const inv = resolution.prepareAndReserve({
    id: "inv_ok",
    campaign_id: "iv02",
    run_id: lease.run_id,
    kind: "model",
    purpose: "decide",
    fence: lease.fence,
    cancel_epoch: 0,
    reserved_calls: 1,
    reserved_tokens: 100,
    reserved_cost: 5,
  });
  assert.equal(inv.budget_phase, "reserved");
  assert.equal(phase(e, "inv_ok"), "reserved");
  assert.equal(state(e, "inv_ok"), "prepared");
  const entry = entries(e, "iv02", "inv:inv_ok:reserve")[0]!;
  assert.equal(entry.kind, "reserve");
  const details = JSON.parse(String(entry.details_json)) as {
    source: string;
    resources: Record<string, { before: Record<string, number>; after: Record<string, number> }>;
  };
  assert.equal(details.source, "prepare");
  assert.equal(details.resources.calls!.before.free, Number(before.free_calls));
  assert.equal(details.resources.calls!.after.free, Number(before.free_calls) - 1);
  assert.equal(details.resources.tokens!.after.reserved, 100);
  assert.equal(details.resources.cost!.after.reserved, 5);
  const after = account(e, "iv02");
  assert.equal(Number(after.reserved_calls), 1);
  assert.equal(Number(after.reserved_tokens), 100);
  assert.equal(Number(after.reserved_cost), 5);
  assert.equal(Number(after.free_calls), Number(before.free_calls) - 1);
  e.close();
});

// ---------------------------------------------------------------------------
// IV03–IV04: real deferred returns and late throws
// ---------------------------------------------------------------------------

test("IV03: a real deferred return settles once and only after the transport answered", async () => {
  const e = boot("iv03");
  const lease = stepLease(e, "iv03");
  const adapter = new DeferredFileAdapter(join(e.config.data_dir, "fx"));
  let release!: () => void;
  adapter.gate = new Promise<void>((resolve) => (release = resolve));
  const book = new InvocationBook(e.storage);
  const gate = new DispatchGate(e.storage, e.budget, book, adapter);
  const pending = gate.dispatchAsync(dispatchRequest(lease));
  for (let i = 0; i < 20 && adapter.sendCount() !== 1; i += 1) await tick();
  assert.equal(adapter.sendCount(), 1);
  const invId = String(book.nonTerminal("iv03")[0]!.id);
  assert.equal(state(e, invId), "running", "permit+pre-send CAS made it live before the adapter answered");
  assert.equal(phase(e, invId), "reserved", "the reservation stays open while the receipt is pending");
  assert.equal(Number(account(e, "iv03").spent_calls), 0);

  release();
  const result = await pending;
  assert.equal(result.status, "sent");
  assert.equal(result.late, undefined);
  assert.equal(state(e, invId), "completed");
  assert.equal(phase(e, invId), "settled");
  assert.equal(Number(account(e, "iv03").spent_calls), 1);
  assert.equal(Number(account(e, "iv03").reserved_calls), 0);
  assert.equal(entries(e, "iv03", `inv:${invId}:final`).length, 1, "one final authority entry");
  e.close();
});

test("IV04: a late thrown receipt after reconciliation only archives evidence", async () => {
  const e = boot("iv04");
  const lease = stepLease(e, "iv04");
  const adapter = new DeferredThrowAdapter(join(e.config.data_dir, "fx"));
  let release!: () => void;
  adapter.gate = new Promise<void>((resolve) => (release = resolve));
  const book = new InvocationBook(e.storage);
  const gate = new DispatchGate(e.storage, e.budget, book, adapter);
  const pending = gate.dispatchAsync(dispatchRequest(lease));
  for (let i = 0; i < 20 && adapter.sendCount() !== 1; i += 1) await tick();
  const invId = String(book.nonTerminal("iv04")[0]!.id);
  crashAndReclaim(e, "iv04");
  const rec = await gate.recover("iv04");
  assert.equal(rec.reconciled, 1);
  const settled = account(e, "iv04");
  assert.equal(Number(settled.spent_calls), 1);
  assert.equal(phase(e, invId), "settled", "a live reservation closes directly at the evidence");

  release();
  const result = await pending;
  assert.equal(result.reason, "already_settled");
  assert.equal(state(e, invId), "reconciled", "the terminal state stands");
  const after = account(e, "iv04");
  assert.equal(Number(after.spent_calls), 1, "the late throw does not charge twice");
  assert.equal(Number(after.liability_calls), 0);
  assert.match(String(e.invocations.get(invId).error_json), /late_archive/);
  assert.equal(entries(e, "iv04", `inv:${invId}:final`).length, 1);
  e.close();
});

// ---------------------------------------------------------------------------
// IV05–IV07: terminal ordering and conflicting evidence
// ---------------------------------------------------------------------------

async function dispatchWithEvidence(
  e: Engine,
  campaignId: string,
  adapter: ScriptedEvidenceAdapter,
): Promise<{ gate: DispatchGate; invId: string }> {
  const lease = stepLease(e, campaignId);
  const gate = new DispatchGate(e.storage, e.budget, new InvocationBook(e.storage), adapter);
  const invId = gate.markDispatchingOnly(dispatchRequest(lease));
  crashAndReclaim(e, campaignId);
  return { gate, invId };
}

test("IV05: completed first, unknown second — the stale unknown never rolls the terminal state back", async () => {
  const e = boot("iv05");
  const adapterA = new ScriptedEvidenceAdapter();
  const adapterB = new ScriptedEvidenceAdapter();
  const gateA = new DispatchGate(e.storage, e.budget, new InvocationBook(e.storage), adapterA);
  const gateB = new DispatchGate(e.storage, e.budget, new InvocationBook(e.storage), adapterB);
  const lease = stepLease(e, "iv05");
  const invId = gateA.markDispatchingOnly(dispatchRequest(lease));
  crashAndReclaim(e, "iv05");
  const handle = `stub_${invId}`;
  let resolveA!: (v: ExecutionEvidence) => void;
  let resolveB!: (v: ExecutionEvidence) => void;
  adapterA.evidence.set(handle, new Promise((r) => (resolveA = r)));
  adapterB.evidence.set(handle, new Promise((r) => (resolveB = r)));
  const recA = gateA.recover("iv05");
  const recB = gateB.recover("iv05");
  resolveA({ status: "completed", evidenceRef: "a-log" });
  await recA;
  resolveB({ status: "unknown", reason: "timeout" });
  await recB;
  assert.equal(state(e, invId), "reconciled");
  assert.equal(phase(e, invId), "settled", "the completed evidence closed the reservation directly");
  assert.equal(Number(account(e, "iv05").spent_calls), 1);
  assert.equal(Number(account(e, "iv05").liability_calls), 0);
  assert.equal(entries(e, "iv05", `inv:${invId}:final`).length, 1);
  e.close();
});

test("IV06: unknown first, completed second — the later evidence closes the live liability exactly once", async () => {
  const e = boot("iv06");
  const adapterA = new ScriptedEvidenceAdapter();
  const adapterB = new ScriptedEvidenceAdapter();
  const gateA = new DispatchGate(e.storage, e.budget, new InvocationBook(e.storage), adapterA);
  const gateB = new DispatchGate(e.storage, e.budget, new InvocationBook(e.storage), adapterB);
  const lease = stepLease(e, "iv06");
  const invId = gateA.markDispatchingOnly(dispatchRequest(lease));
  crashAndReclaim(e, "iv06");
  const handle = `stub_${invId}`;
  let resolveB!: (v: ExecutionEvidence) => void;
  adapterA.evidence.set(handle, { status: "unknown", reason: "timeout" });
  adapterB.evidence.set(handle, new Promise((r) => (resolveB = r)));
  await gateA.recover("iv06");
  assert.equal(state(e, invId), "uncertain");
  assert.equal(phase(e, invId), "liability");
  assert.equal(Number(account(e, "iv06").liability_calls), 1);
  assert.equal(Number(account(e, "iv06").spent_calls), 0);
  const pendingB = gateB.recover("iv06");
  resolveB({ status: "completed", evidenceRef: "b-log" });
  await pendingB;
  assert.equal(state(e, invId), "reconciled");
  assert.equal(phase(e, invId), "reconciled");
  assert.equal(Number(account(e, "iv06").spent_calls), 1);
  assert.equal(Number(account(e, "iv06").liability_calls), 0);
  assert.equal(entries(e, "iv06", `inv:${invId}:final`).length, 1);
  e.close();
});

test("IV07: failed first, completed second — the conflict is archived, not overwritten", async () => {
  const e = boot("iv07");
  const adapterA = new ScriptedEvidenceAdapter();
  const adapterB = new ScriptedEvidenceAdapter();
  const gateA = new DispatchGate(e.storage, e.budget, new InvocationBook(e.storage), adapterA);
  const gateB = new DispatchGate(e.storage, e.budget, new InvocationBook(e.storage), adapterB);
  const lease = stepLease(e, "iv07");
  const invId = gateA.markDispatchingOnly(dispatchRequest(lease));
  crashAndReclaim(e, "iv07");
  const handle = `stub_${invId}`;
  let resolveB!: (v: ExecutionEvidence) => void;
  adapterA.evidence.set(handle, { status: "failed", evidenceRef: "exit-137", effect: "possible" });
  adapterB.evidence.set(handle, new Promise((r) => (resolveB = r)));
  // Both recoveries read the live row before either writes; the first
  // terminal answer wins and the loser's evidence is archived.
  const pendingB = gateB.recover("iv07");
  await gateA.recover("iv07");
  assert.equal(state(e, invId), "failed_known");
  const spent = Number(account(e, "iv07").spent_calls);
  resolveB({ status: "completed", evidenceRef: "b-log" });
  await pendingB;
  const row = e.invocations.get(invId);
  assert.equal(row.state, "failed_known", "the first terminal answer wins");
  assert.match(String(row.error_json), /effect:possible/, "the failure reason survives");
  assert.match(String(row.error_json), /late_archive/, "the losing completion is archived");
  assert.equal(Number(account(e, "iv07").spent_calls), spent, "no second settlement");
  assert.equal(entries(e, "iv07", `inv:${invId}:final`).length, 1);
  e.close();
});

// ---------------------------------------------------------------------------
// IV08–IV10: unknown usage, reserve fallback and orphan-vs-late-terminal races
// ---------------------------------------------------------------------------

function message(usage: { totalTokens?: number } | undefined, stopReason: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    api: "openai-completions",
    provider: "scripted",
    model: "scripted",
    ...(usage ? { usage: { ...EMPTY_USAGE, ...usage } } : {}),
    stopReason,
    errorMessage: undefined,
    timestamp: Date.now(),
  } as unknown as AssistantMessage;
}

function controllableStream(): { stream: AssistantMessageEventStream; finish: (msg: AssistantMessage) => void } {
  const stream = createAssistantMessageEventStream();
  return {
    stream,
    finish: (msg) => stream.push({ type: "done", reason: msg.stopReason as never, message: msg }),
  };
}

function modelContext(): { systemPrompt: string; messages: { role: "user"; content: string; timestamp: number }[] } {
  return { systemPrompt: "sys", messages: [{ role: "user", content: "hi", timestamp: Date.now() }] };
}

test("IV08: a transport failure after the stream exists charges the reserve but writes no unknown actual usage", async () => {
  const e = boot("iv08");
  const run = e.storage.claimDecideAsOwner("iv08", "t")!;
  const lease: RunLease = {
    run_id: run.run_id,
    campaign_id: "iv08",
    step_id: null,
    mode: "decide",
    kind: "decide",
    attempt_no: 1,
    fence: run.fence,
    cancel_epoch: 0,
    deadline_ms: Date.now() + 60_000,
    lease_owner: "t",
    controller_generation: run.controller_generation,
    continuation_of: null,
  };
  const inner = () => ({ result: () => Promise.reject(new Error("transport exploded")) }) as unknown as AssistantMessageEventStream;
  const gw = new ModelGateway(e.storage, e.budget, new InvocationBook(e.storage), inner as never, lease, "m", "p", 16);
  const s = await Promise.resolve(gw.stream(SCRIPTED_MODEL, modelContext()));
  await assert.rejects(s.result(), /transport exploded/);
  await tick();
  const inv = e.storage.list("invocations", "iv08")[0]!;
  assert.equal(inv.state, "failed_known");
  assert.equal(Number(inv.actual_tokens), 0, "unknown usage is never presented as measured usage");
  assert.equal(Number(account(e, "iv08").spent_tokens), 16, "the reserve is charged conservatively");
  assert.equal(Number(account(e, "iv08").liability_tokens), 0);
  assert.equal(phase(e, String(inv.id)), "reconciled");
  const final = entries(e, "iv08", `inv:${String(inv.id)}:final`)[0]!;
  assert.equal(final.kind, "reconcile");
  e.close();
});

test("IV09: ok without provider usage falls back to the existing reservation, once", async () => {
  const e = boot("iv09");
  const run = e.storage.claimDecideAsOwner("iv09", "t")!;
  const lease: RunLease = {
    run_id: run.run_id,
    campaign_id: "iv09",
    step_id: null,
    mode: "decide",
    kind: "decide",
    attempt_no: 1,
    fence: run.fence,
    cancel_epoch: 0,
    deadline_ms: Date.now() + 60_000,
    lease_owner: "t",
    controller_generation: run.controller_generation,
    continuation_of: null,
  };
  const ctl = controllableStream();
  const gw = new ModelGateway(e.storage, e.budget, new InvocationBook(e.storage), (() => ctl.stream) as never, lease, "m", "p", 16);
  const s = await Promise.resolve(gw.stream(SCRIPTED_MODEL, modelContext()));
  ctl.finish(message(undefined, "stop"));
  await s.result();
  await tick();
  const inv = e.storage.list("invocations", "iv09")[0]!;
  assert.equal(inv.state, "completed");
  assert.equal(Number(inv.actual_tokens), 16, "the reservation is the documented fallback");
  assert.equal(Number(account(e, "iv09").spent_tokens), 16);
  assert.equal(Number(account(e, "iv09").reserved_tokens), 0);
  assert.equal(phase(e, String(inv.id)), "settled");
  assert.equal(entries(e, "iv09", `inv:${String(inv.id)}:final`).length, 1);
  e.close();
});

test("IV10: an orphan reconciliation and a late terminal result charge only once", async () => {
  const e = boot("iv10");
  const run = e.storage.claimDecideAsOwner("iv10", "t")!;
  const lease: RunLease = {
    run_id: run.run_id,
    campaign_id: "iv10",
    step_id: null,
    mode: "decide",
    kind: "decide",
    attempt_no: 1,
    fence: run.fence,
    cancel_epoch: 0,
    deadline_ms: Date.now() + 60_000,
    lease_owner: "t",
    controller_generation: run.controller_generation,
    continuation_of: null,
  };
  const ctl = controllableStream();
  const gw = new ModelGateway(e.storage, e.budget, new InvocationBook(e.storage), (() => ctl.stream) as never, lease, "m", "p", 16);
  const s = await Promise.resolve(gw.stream(SCRIPTED_MODEL, modelContext()));
  const inv = e.storage.list("invocations", "iv10")[0]!;
  crashAndReclaim(e, "iv10");
  const gate = new DispatchGate(e.storage, e.budget, new InvocationBook(e.storage), new ScriptedEvidenceAdapter());
  await gate.recover("iv10");
  assert.equal(String(e.invocations.get(String(inv.id)).state), "failed_known");
  assert.equal(Number(account(e, "iv10").spent_tokens), 16, "the orphan charged the reserve");
  ctl.finish(message({ totalTokens: 5 }, "stop"));
  await s.result();
  await tick();
  const row = e.invocations.get(String(inv.id));
  assert.equal(Number(account(e, "iv10").spent_tokens), 16, "the late success does not charge again");
  assert.equal(Number(row.actual_tokens), 0, "the late usage is evidence, not a second settlement");
  assert.match(String(row.error_json), /late_archive/);
  e.close();
});

// ---------------------------------------------------------------------------
// IV11–IV13: repeat recovery, repeat callbacks and post-CAS budget rollback
// ---------------------------------------------------------------------------

test("IV11: ten recoveries of the same unknown keep one liability and one reservation transition", async () => {
  const e = boot("iv11");
  const adapter = new ScriptedEvidenceAdapter();
  const { gate, invId } = await dispatchWithEvidence(e, "iv11", adapter);
  for (let i = 0; i < 10; i += 1) {
    const rec = await gate.recover("iv11");
    assert.equal(rec.reconciled, 0, `round ${i}: nothing resolved without evidence`);
  }
  assert.equal(state(e, invId), "uncertain");
  assert.equal(phase(e, invId), "liability");
  const snap = account(e, "iv11");
  assert.equal(Number(snap.liability_calls), 1, "one liability, not one per recovery");
  assert.equal(Number(snap.reserved_calls), 0);
  assert.equal(Number(snap.spent_calls), 0);
  assert.equal(entries(e, "iv11", `inv:${invId}:liability`).length, 1);
  assert.equal(entries(e, "iv11", `inv:${invId}:final`).length, 0);
  const events = e.storage.list("events", "iv11").filter((r) => String(r.type) === "invocation.uncertain");
  assert.ok(events.length <= 2, `uncertain events dedupe, got ${events.length}`);
  e.close();
});

test("IV12: a repeated normal callback after completion only archives and never charges twice", async () => {
  const e = boot("iv12");
  const lease = stepLease(e, "iv12");
  const adapter = new FileEffectAdapter(join(e.config.data_dir, "fx"));
  const gate = new DispatchGate(e.storage, e.budget, new InvocationBook(e.storage), adapter);
  const req = dispatchRequest(lease);
  const first = await gate.dispatchAsync(req);
  assert.equal(first.status, "sent");
  assert.equal(Number(account(e, "iv12").spent_calls), 1);
  const late = gate.sendFailed(req, first.invocation_id, new Error("late transport error"));
  assert.equal(late.reason, "already_settled");
  assert.equal(state(e, first.invocation_id), "completed");
  assert.equal(phase(e, first.invocation_id), "settled");
  assert.equal(Number(account(e, "iv12").spent_calls), 1);
  assert.equal(Number(account(e, "iv12").liability_calls), 0);
  assert.equal(entries(e, "iv12", `inv:${first.invocation_id}:final`).length, 1);
  assert.match(String(e.invocations.get(first.invocation_id).error_json), /late_archive/);
  e.close();
});

test("IV13: a budget failure after the CAS rolls the state change back and parks the row for review", () => {
  const e = boot("iv13");
  const resolution = new InvocationResolution(e.storage);
  const lease = decideLease(e, "iv13");
  const inv = resolution.prepareAndReserve({
    id: "inv_iv13",
    campaign_id: "iv13",
    run_id: lease.run_id,
    kind: "model",
    purpose: "decide",
    fence: lease.fence,
    cancel_epoch: 0,
    reserved_calls: 1,
    reserved_tokens: 10,
  });
  assert.equal(resolution.beginDispatch(inv.id), true);
  assert.equal(resolution.beginSend(inv.id).committed, true);
  const before = e.invocations.get(inv.id);
  assert.equal(String(before.state), "running");
  // Simulate a reservation already consumed outside this invocation's phase.
  e.storage.store.db.prepare("UPDATE budget_accounts SET reserved_calls = 0 WHERE campaign_id = ?").run("iv13");
  const result = resolution.commit({
    invocationId: inv.id,
    fromStates: ["running"],
    toState: "completed",
    budget: {
      action: "settle",
      reserved: { calls: 1, tokens: 10 },
      actual: { calls: 1, tokens: 10, cost: 0 },
      source: "iv13.forced_budget_failure",
    },
  });
  assert.equal(result.committed, false);
  assert.equal(result.reason, "budget_conflict");
  const after = e.invocations.get(inv.id);
  assert.equal(String(after.state), "running", "the CAS rolled back with the failed budget move");
  assert.equal(Number(after.revision), Number(before.revision), "no revision was committed");
  assert.equal(String(after.budget_phase), "legacy_review", "the contradiction is parked for audit");
  assert.equal(Number(account(e, "iv13").spent_calls), 0);
  assert.equal(entries(e, "iv13", `inv:${inv.id}:final`).length, 0);
  const resp = resolution.budgetResponsibilities("iv13");
  assert.ok(resp.legacy.some((r) => r.invocation_id === inv.id));
  e.close();
});

// ---------------------------------------------------------------------------
// IV14–IV15: conservation and over-reservation
// ---------------------------------------------------------------------------

test("IV14: calls, tokens and cost conserve across reserve -> settle with per-resource details", () => {
  const e = boot("iv14");
  const resolution = new InvocationResolution(e.storage);
  const lease = decideLease(e, "iv14");
  e.storage.store.db
    .prepare(
      `UPDATE budget_accounts SET
         total_calls = 10, free_calls = 10,
         total_tokens = 1000, free_tokens = 1000,
         total_cost_micro = 1000, free_cost = 1000
       WHERE campaign_id = ?`,
    )
    .run("iv14");
  const inv = resolution.prepareAndReserve({
    id: "inv_iv14",
    campaign_id: "iv14",
    run_id: lease.run_id,
    kind: "model",
    purpose: "decide",
    fence: lease.fence,
    cancel_epoch: 0,
    reserved_calls: 1,
    reserved_tokens: 100,
    reserved_cost: 50,
  });
  const result = resolution.commit({
    invocationId: inv.id,
    fromStates: ["prepared"],
    toState: "completed",
    budget: {
      action: "settle",
      reserved: { calls: 1, tokens: 100, cost: 50 },
      actual: { calls: 1, tokens: 40, cost: 20 },
      source: "iv14.settle",
    },
  });
  assert.equal(result.committed, true);
  const snap = account(e, "iv14");
  for (const [total, free, reserved, liability, spent, overrun] of [
    ["total_calls", "free_calls", "reserved_calls", "liability_calls", "spent_calls", "overrun_calls"],
    ["total_tokens", "free_tokens", "reserved_tokens", "liability_tokens", "spent_tokens", "overrun_tokens"],
    ["total_cost_micro", "free_cost", "reserved_cost", "liability_cost", "spent_cost", "overrun_cost"],
  ] as const) {
    assert.equal(
      Number(snap[free]) + Number(snap[reserved]) + Number(snap[liability]) + Number(snap[spent]),
      Number(snap[total]),
      `${free} buckets conserve ${total}`,
    );
    assert.equal(Number(snap[overrun]), 0, `${overrun} stays zero when actual <= reserved`);
  }
  assert.equal(Number(snap.free_calls), 9);
  assert.equal(Number(snap.spent_calls), 1);
  assert.equal(Number(snap.free_tokens), 960);
  assert.equal(Number(snap.spent_tokens), 40);
  assert.equal(Number(snap.free_cost), 980);
  assert.equal(Number(snap.spent_cost), 20);
  const final = entries(e, "iv14", `inv:${inv.id}:final`)[0]!;
  const details = JSON.parse(String(final.details_json)) as {
    source: string;
    resources: Record<string, { before: Record<string, number>; after: Record<string, number> }>;
  };
  assert.equal(details.source, "iv14.settle");
  assert.equal(details.resources.calls!.before.reserved, 1);
  assert.equal(details.resources.calls!.after.spent, 1);
  assert.equal(details.resources.tokens!.after.free, 960);
  e.close();
});

test("IV15: actual usage above the reservation records overrun instead of clamping the reserve", () => {
  const e = boot("iv15");
  const resolution = new InvocationResolution(e.storage);
  const lease = decideLease(e, "iv15");
  e.storage.store.db
    .prepare("UPDATE budget_accounts SET total_calls = 2, free_calls = 2, overrun_calls = 0 WHERE campaign_id = ?")
    .run("iv15");
  const inv = resolution.prepareAndReserve({
    id: "inv_iv15",
    campaign_id: "iv15",
    run_id: lease.run_id,
    kind: "tool",
    purpose: "fx",
    fence: lease.fence,
    cancel_epoch: 0,
    reserved_calls: 1,
  });
  const result = resolution.commit({
    invocationId: inv.id,
    fromStates: ["prepared"],
    toState: "completed",
    budget: {
      action: "settle",
      reserved: { calls: 1 },
      actual: { calls: 5 },
      source: "iv15.overrun",
    },
  });
  assert.equal(result.committed, true);
  const snap = account(e, "iv15");
  assert.equal(Number(snap.spent_calls), 5);
  assert.equal(Number(snap.free_calls), 0);
  assert.ok(Number(snap.overrun_calls) > 0, "the excess is visible as overrun");
  assert.equal(Number(snap.overrun_calls), 3, "1 free unit absorbs part, 3 are overrun");
  assert.equal(e.budget.canAdmit("iv15", 1, 0, 0), false);
  e.close();
});

// ---------------------------------------------------------------------------
// IV16–IV17: the close gate names open money and legacy review blocks
// ---------------------------------------------------------------------------

test("IV16: an unclosed reservation blocks ordinary completion and names the invocation", () => {
  const e = boot("iv16");
  const resolution = new InvocationResolution(e.storage);
  const lease = decideLease(e, "iv16");
  const inv = resolution.prepareAndReserve({
    id: "inv_iv16",
    campaign_id: "iv16",
    run_id: lease.run_id,
    kind: "tool",
    purpose: "fx",
    fence: lease.fence,
    cancel_epoch: 0,
    reserved_calls: 1,
  });
  // A terminal-looking row whose reservation was never closed: the bug shape
  // C12–C13 must catch rather than trust.
  e.storage.store.db.prepare("UPDATE invocations SET state = 'completed' WHERE id = ?").run(inv.id);
  const resp = resolution.budgetResponsibilities("iv16");
  assert.deepEqual(resp.open.map((r) => r.invocation_id), [inv.id]);
  const { H } = enterClosing(e, "iv16");
  const committed = commitCompletion(e, "iv16", H);
  assert.equal(committed.ok, false);
  if (!committed.ok) {
    assert.match(committed.reason, /unclosed_budget:/);
    assert.ok(committed.reason.includes(inv.id), "the blocking invocation is named");
  }
  assert.notEqual(e.storage.getCampaign("iv16").state, "completed");
  e.close();
});

test("IV17: legacy_review never auto-converts and blocks completion", () => {
  const e = boot("iv17");
  const resolution = new InvocationResolution(e.storage);
  const lease = decideLease(e, "iv17");
  const inv = resolution.prepareAndReserve({
    id: "inv_iv17",
    campaign_id: "iv17",
    run_id: lease.run_id,
    kind: "tool",
    purpose: "fx",
    fence: lease.fence,
    cancel_epoch: 0,
    reserved_calls: 1,
  });
  e.storage.store.db.prepare("UPDATE invocations SET budget_phase = 'legacy_review' WHERE id = ?").run(inv.id);
  const attempted = resolution.commit({
    invocationId: inv.id,
    fromStates: ["prepared"],
    toState: "completed",
    budget: {
      action: "settle",
      reserved: { calls: 1 },
      actual: { calls: 1 },
      source: "iv17.attempt",
    },
  });
  assert.equal(attempted.committed, false);
  assert.equal(attempted.reason, "legacy_review");
  assert.equal(phase(e, inv.id), "legacy_review", "the review phase is preserved");
  assert.equal(Number(account(e, "iv17").spent_calls), 0, "nothing is charged from a reviewed phase");
  assert.equal(entries(e, "iv17", `inv:${inv.id}:final`).length, 0);
  const { H } = enterClosing(e, "iv17");
  const committed = commitCompletion(e, "iv17", H);
  assert.equal(committed.ok, false);
  if (!committed.ok) {
    assert.match(committed.reason, /legacy_review:/);
    assert.ok(committed.reason.includes(inv.id));
  }
  e.close();
});

// ---------------------------------------------------------------------------
// IV18–IV20: pre-send CAS, trusted usage after closure, observer fault safety
// ---------------------------------------------------------------------------

test("IV18: after recovery releases a prepared model call, a revived run cannot send it", async () => {
  const e = boot("iv18");
  const run = e.storage.claimDecideAsOwner("iv18", "t")!;
  const lease: RunLease = {
    run_id: run.run_id,
    campaign_id: "iv18",
    step_id: null,
    mode: "decide",
    kind: "decide",
    attempt_no: 1,
    fence: run.fence,
    cancel_epoch: 0,
    deadline_ms: Date.now() + 60_000,
    lease_owner: "t",
    controller_generation: run.controller_generation,
    continuation_of: null,
  };
  const sem = new Semaphore(1);
  const blocker = await sem.acquire();
  let innerCalls = 0;
  const inner = () => {
    innerCalls += 1;
    return createAssistantMessageEventStream();
  };
  const gw = new ModelGateway(e.storage, e.budget, new InvocationBook(e.storage), inner as never, lease, "m", "p", 16, { semaphore: sem });
  const pending = Promise.resolve(gw.stream(SCRIPTED_MODEL, modelContext()));
  for (let i = 0; i < 20 && sem.queued !== 1; i += 1) await tick();
  assert.equal(sem.queued, 1, "the call is queued after prepare+reserve");
  const inv = e.storage.list("invocations", "iv18")[0]!;
  assert.equal(String(inv.budget_phase), "reserved");

  crashAndReclaim(e, "iv18");
  const gate = new DispatchGate(e.storage, e.budget, new InvocationBook(e.storage), new ScriptedEvidenceAdapter());
  await gate.recover("iv18");
  assert.equal(String(e.invocations.get(String(inv.id)).state), "failed_known");
  assert.equal(Number(account(e, "iv18").spent_tokens), 16, "the orphan was charged once");

  // Forge a live run/lock again: revalidation passes, the pre-send CAS must not.
  e.storage.store.db
    .prepare("UPDATE task_runs SET state = 'running', deadline_ms = ? WHERE id = ?")
    .run(Date.now() + 60_000, lease.run_id);
  e.storage.store.db
    .prepare("UPDATE controller_locks SET lease_until = ? WHERE campaign_id = ?")
    .run(Date.now() + 60_000, "iv18");
  blocker.release();
  const s = await pending;
  const result = (await s.result()) as { stopReason?: string; errorMessage?: string | null };
  assert.equal(result.stopReason, "error");
  assert.match(String(result.errorMessage), /invocation_settled/);
  assert.equal(innerCalls, 0, "the provider was never called after the budget was resolved");
  assert.equal(sem.active, 0, "the queued permit was released");
  assert.equal(Number(account(e, "iv18").spent_tokens), 16, "still exactly one charge");
  e.close();
});

test("IV19: trusted usage after an unknown settles the liability only; the Step is untouched", () => {
  const e = boot("iv19");
  const lease = stepLease(e, "iv19");
  const resolution = new InvocationResolution(e.storage);
  e.storage.store.db
    .prepare("UPDATE budget_accounts SET total_tokens = 1000, free_tokens = 1000 WHERE campaign_id = ?")
    .run("iv19");
  const inv = resolution.prepareAndReserve({
    id: "inv_iv19",
    campaign_id: "iv19",
    run_id: lease.run_id,
    kind: "tool",
    purpose: "fx",
    fence: lease.fence,
    cancel_epoch: 0,
    reserved_calls: 1,
    reserved_tokens: 100,
  });
  assert.equal(resolution.beginDispatch(inv.id), true);
  assert.equal(resolution.beginSend(inv.id, { emitDispatchEvent: false }).committed, true);
  const gate = new DispatchGate(e.storage, e.budget, new InvocationBook(e.storage), new ScriptedEvidenceAdapter());
  const failed = gate.sendFailed(
    { lease, purpose: "fx", payload: { op: "touch" }, effect: "external_write", envTool: true },
    inv.id,
    new Error("transport unknown"),
  );
  assert.equal(failed.status, "in_flight");
  assert.equal(state(e, inv.id), "uncertain");
  assert.equal(phase(e, inv.id), "liability");
  const stepBefore = e.storage.store.db.prepare("SELECT status, revision FROM steps WHERE id = ?").get(lease.step_id) as {
    status: string;
    revision: number;
  };

  const settled = resolution.settleTrustedUsage("iv19", inv.id, { calls: 1, tokens: 37 }, "provider_receipt");
  assert.equal(settled.committed, true);
  assert.equal(phase(e, inv.id), "reconciled");
  assert.equal(state(e, inv.id), "uncertain", "usage settles the budget responsibility, not the invocation verdict");
  const row = e.invocations.get(inv.id);
  assert.equal(Number(row.actual_tokens), 37);
  assert.match(String(row.error_json), /transport unknown/, "the uncertainty reason survives budget-only settlement");
  assert.equal(Number(account(e, "iv19").spent_tokens), 37);
  assert.equal(Number(account(e, "iv19").liability_tokens), 0);
  assert.equal(Number(account(e, "iv19").reserved_tokens), 0);
  const stepAfter = e.storage.store.db.prepare("SELECT status, revision FROM steps WHERE id = ?").get(lease.step_id) as {
    status: string;
    revision: number;
  };
  assert.deepEqual(stepAfter, stepBefore, "no Step was changed by budget-only settlement");

  const again = resolution.settleTrustedUsage("iv19", inv.id, { calls: 1, tokens: 37 }, "duplicate_receipt");
  assert.equal(again.committed, false);
  assert.equal(again.reason, "not_liability");
  assert.equal(Number(account(e, "iv19").spent_tokens), 37, "a duplicate trusted usage never charges twice");
  e.close();
});

test("IV20: a terminal observer DB failure is caught and the permit is still released", async () => {
  const e = boot("iv20");
  const run = e.storage.claimDecideAsOwner("iv20", "t")!;
  const lease: RunLease = {
    run_id: run.run_id,
    campaign_id: "iv20",
    step_id: null,
    mode: "decide",
    kind: "decide",
    attempt_no: 1,
    fence: run.fence,
    cancel_epoch: 0,
    deadline_ms: Date.now() + 60_000,
    lease_owner: "t",
    controller_generation: run.controller_generation,
    continuation_of: null,
  };
  const sem = new Semaphore(1);
  const ctl = controllableStream();
  const gw = new ModelGateway(e.storage, e.budget, new InvocationBook(e.storage), (() => ctl.stream) as never, lease, "m", "p", 16, {
    semaphore: sem,
  });
  const s = await Promise.resolve(gw.stream(SCRIPTED_MODEL, modelContext()));
  assert.equal(sem.active, 1, "the permit is held while the transport is live");
  e.storage.store.close();
  ctl.finish(message({ totalTokens: 5 }, "stop"));
  for (let i = 0; i < 20 && (sem.active as number) !== 0; i += 1) await tick();
  assert.equal(sem.active, 0, "the permit is released even when the observer's DB write fails");
  assert.match(String(gw.lastError), /settle_ok_failed/);
});

// ---------------------------------------------------------------------------
// Review round 2: P1-1/P1-2 close and audited budget adjudication
// ---------------------------------------------------------------------------

/** Test-only: make completion gates pass so close behavior is isolated. */
function forceClosable(e: Engine, campaignId: string): void {
  const base = e.snapshot(campaignId);
  const closable = {
    ...base,
    mode: "goal_seeking" as const,
    state: "active" as const,
    in_flight_runs: 0,
    in_flight_invocations: 0,
    uncertain_invocations: 0,
    unconsumed_events: 0,
    pending_decision: false,
    pending_important_proposals: 0,
    ready_steps: 0,
    blocked_steps: 0,
    frontier_size: 0,
    new_observation_since_progress: false,
    root_goal_satisfied: true,
    pending_goal_claim: false,
    findings: [],
    coverage: [],
  };
  (e as unknown as { snapshot: (id: string) => unknown }).snapshot = () => closable;
}

test("R2-P1-1: trusted usage closes the ledger before the verdict, then adjudication and completion both succeed", () => {
  const e = boot("p11");
  const resolution = new InvocationResolution(e.storage);
  const lease = stepLease(e, "p11");
  const inv = resolution.prepareAndReserve({
    id: "inv_p11",
    campaign_id: "p11",
    run_id: lease.run_id,
    kind: "tool",
    purpose: "fx",
    fence: lease.fence,
    cancel_epoch: 0,
    reserved_calls: 1,
    reserved_tokens: 100,
  });
  assert.equal(resolution.beginDispatch(inv.id), true);
  assert.equal(resolution.beginSend(inv.id, { emitDispatchEvent: false }).committed, true);
  const gate = new DispatchGate(e.storage, e.budget, new InvocationBook(e.storage), new ScriptedEvidenceAdapter());
  const failed = gate.sendFailed(
    { lease, purpose: "fx", payload: { op: "touch" }, effect: "external_write", envTool: true },
    inv.id,
    new Error("transport unknown"),
  );
  assert.equal(failed.status, "in_flight");
  const settled = resolution.settleTrustedUsage("p11", inv.id, { calls: 1, tokens: 37 }, "provider_receipt");
  assert.equal(settled.committed, true);
  assert.equal(phase(e, inv.id), "reconciled");
  assert.equal(state(e, inv.id), "uncertain", "usage settlement is budget-only");

  // P1-1: the ledger is closed, but the terminal verdict must still be writable.
  const done = e.adjudicate("p11", inv.id, "confirmed_completed", "provider receipt confirms completion");
  assert.equal(done.state, "reconciled");
  assert.equal(done.budget_phase, "reconciled");
  assert.equal(done.budget_action, "state_only");
  assert.equal(Number(account(e, "p11").spent_tokens), 37, "no second settlement");
  assert.equal(Number(account(e, "p11").liability_tokens), 0);
  assert.equal(new InvocationResolution(e.storage).budgetResponsibilities("p11").open.length, 0);

  forceClosable(e, "p11");
  const { H } = enterClosing(e, "p11");
  const committed = commitCompletion(e, "p11", H);
  assert.deepEqual(committed.ok, true, "the campaign can close after budget-only settlement + verdict");
  assert.equal(e.storage.getCampaign("p11").state, "completed");
  e.close();
});

test("R2-P1-1b: a late terminal result after trusted usage writes the state once, never a second charge", async () => {
  const e = boot("p11b");
  const run = e.storage.claimDecideAsOwner("p11b", "t")!;
  const lease: RunLease = {
    run_id: run.run_id,
    campaign_id: "p11b",
    step_id: null,
    mode: "decide",
    kind: "decide",
    attempt_no: 1,
    fence: run.fence,
    cancel_epoch: 0,
    deadline_ms: Date.now() + 60_000,
    lease_owner: "t",
    controller_generation: run.controller_generation,
    continuation_of: null,
  };
  const ctl = controllableStream();
  const gw = new ModelGateway(e.storage, e.budget, new InvocationBook(e.storage), (() => ctl.stream) as never, lease, "m", "p", 16);
  const s = await Promise.resolve(gw.stream(SCRIPTED_MODEL, modelContext()));
  const inv = e.storage.list("invocations", "p11b")[0]!;
  const resolution = new InvocationResolution(e.storage);
  // Simulated live-running recovery converts the reservation to a liability.
  assert.equal(
    resolution.commit({
      invocationId: String(inv.id),
      fromStates: ["running"],
      toState: "running",
      preserveState: true,
      budget: { action: "liability", reserved: { calls: 1, tokens: 16 }, source: "r2.live_running" },
    }).committed,
    true,
  );
  assert.equal(resolution.settleTrustedUsage("p11b", String(inv.id), { calls: 1, tokens: 7 }, "provider_receipt").committed, true);
  assert.equal(phase(e, String(inv.id)), "reconciled");
  assert.equal(state(e, String(inv.id)), "running", "budget settlement still leaves the verdict open");
  assert.equal(Number(account(e, "p11b").spent_tokens), 7);

  ctl.finish(message({ totalTokens: 99 }, "stop"));
  await s.result();
  await tick();
  assert.equal(state(e, String(inv.id)), "completed", "the late trusted result still writes the terminal state");
  assert.equal(Number(account(e, "p11b").spent_tokens), 7, "the closed ledger is not charged again");
  assert.equal(Number(e.invocations.get(String(inv.id)).actual_tokens), 7, "the late estimate does not overwrite measured usage");
  assert.equal(
    e.storage.list("events", "p11b").filter((r) => String(r.type) === "invocation.budget_already_closed").length,
    1,
    "the downgraded charge is audited",
  );
  e.close();
});

test("R2-P1-2a: legacy_review needs an audited adjudication; conflict entries are preserved and the close unblocks", () => {
  const e = boot("p12a");
  const resolution = new InvocationResolution(e.storage);
  const lease = decideLease(e, "p12a");
  const inv = resolution.prepareAndReserve({
    id: "inv_p12a",
    campaign_id: "p12a",
    run_id: lease.run_id,
    kind: "tool",
    purpose: "fx",
    fence: lease.fence,
    cancel_epoch: 0,
    reserved_calls: 1,
    reserved_tokens: 100,
  });
  // Simulate the historical settle already consuming the reservation: the
  // conflict is real, but no open bucket is left for this invocation.
  e.storage.store.db
    .prepare(
      `UPDATE budget_accounts SET reserved_calls = 0, reserved_tokens = 0,
         spent_calls = spent_calls + 1, spent_tokens = spent_tokens + 100
       WHERE campaign_id = ?`,
    )
    .run("p12a");
  const now = new Date().toISOString();
  e.storage.store.db
    .prepare(
      `INSERT INTO budget_entries(id, campaign_id, idempotency_key, kind, amount, resource, created_at)
       VALUES (?, ?, ?, 'settle', 1, 'mixed', ?)`,
    )
    .run("legacy_settle_p12a", "p12a", `settle:${inv.id}`, now);
  e.storage.store.db
    .prepare(
      `INSERT INTO budget_entries(id, campaign_id, idempotency_key, kind, amount, resource, created_at)
       VALUES (?, ?, ?, 'reconcile', 1, 'mixed', ?)`,
    )
    .run("legacy_reconcile_p12a", "p12a", `reconcile:${inv.id}`, now);
  e.storage.store.db
    .prepare("UPDATE invocations SET state = 'completed', budget_phase = 'legacy_review' WHERE id = ?")
    .run(inv.id);
  assert.equal(resolution.inspect(inv.id).phase, "legacy_review");
  assert.equal(resolution.budgetResponsibilities("p12a").legacy.length, 1);

  // No silent no-op and no zero release without evidence.
  assert.throws(
    () => e.adjudicate("p12a", inv.id, "confirmed_completed", "reviewed"),
    (err: unknown) => err instanceof DomainError && err.code === "budget_adjudication_required",
  );
  assert.throws(
    () => e.adjudicate("p12a", inv.id, "confirmed_completed", "", { actual: { calls: 1, tokens: 37, cost: 0 }, basis: "" }),
    (err: unknown) => err instanceof DomainError && err.code === "adjudication_basis_required",
  );
  assert.throws(
    () => e.adjudicate("p12a", inv.id, "confirmed_completed", "reviewed", { basis: "some basis" }),
    (err: unknown) => err instanceof DomainError && err.code === "adjudication_actual_required",
  );

  const before = account(e, "p12a");
  const done = e.adjudicate("p12a", inv.id, "confirmed_completed", "target log reviewed", {
    actual: { calls: 1, tokens: 37, cost: 0 },
    basis: "target log line 18 + provider invoice",
  });
  assert.equal(done.state, "completed");
  assert.equal(done.budget_phase, "reconciled");
  assert.equal(done.budget_action, "adjudicated");
  assert.equal(resolution.inspect(inv.id).phase, "reconciled");
  const review = entries(e, "p12a", `inv:${inv.id}:review`)[0]!;
  assert.equal(review.kind, "review_resolution");
  const details = JSON.parse(String(review.details_json)) as {
    account_effect: string;
    actor: { kind: string; id: string };
    basis: string;
    actual: { calls: number; tokens: number };
    previous_phase: string;
  };
  assert.equal(details.account_effect, "recorded_only");
  assert.equal(details.actor.id, "cli");
  assert.match(details.basis, /target log line 18/);
  assert.equal(details.actual.tokens, 37);
  assert.equal(details.previous_phase, "legacy_review");
  assert.ok(entries(e, "p12a", `settle:${inv.id}`).length === 1, "the old settle entry is preserved");
  assert.ok(entries(e, "p12a", `reconcile:${inv.id}`).length === 1, "the old reconcile entry is preserved");
  assert.deepEqual(account(e, "p12a"), before, "review resolution records, never guesses at bucket moves");
  assert.equal(
    e.storage.list("events", "p12a").filter((r) => String(r.type) === "invocation.budget_review_resolved").length,
    1,
  );
  assert.equal(resolution.budgetResponsibilities("p12a").legacy.length, 0);
  assert.equal(resolution.budgetResponsibilities("p12a").open.length, 0);
  const again = e.adjudicate("p12a", inv.id, "confirmed_completed", "repeat review", {
    actual: { calls: 1, tokens: 37, cost: 0 },
    basis: "same evidence",
  });
  assert.equal(again.state, "completed");
  assert.equal(entries(e, "p12a", `inv:${inv.id}:review`).length, 1, "a resolved review is not re-marked");
  assert.equal(Number(account(e, "p12a").spent_tokens), 100, "recorded-only remains recorded-only");

  forceClosable(e, "p12a");
  const { H } = enterClosing(e, "p12a");
  assert.deepEqual(commitCompletion(e, "p12a", H).ok, true);
  e.close();
});

test("R2-P1-2e: legacy_review with only an open reserve settles that bucket under audit", () => {
  const e = boot("p12e");
  const resolution = new InvocationResolution(e.storage);
  const lease = decideLease(e, "p12e");
  const inv = resolution.prepareAndReserve({
    id: "inv_p12e",
    campaign_id: "p12e",
    run_id: lease.run_id,
    kind: "tool",
    purpose: "fx",
    fence: lease.fence,
    cancel_epoch: 0,
    reserved_calls: 1,
    reserved_tokens: 100,
  });
  e.storage.store.db
    .prepare("UPDATE invocations SET state = 'completed', budget_phase = 'legacy_review' WHERE id = ?")
    .run(inv.id);
  assert.equal(resolution.inspect(inv.id).phase, "legacy_review");
  const done = e.adjudicate("p12e", inv.id, "confirmed_completed", "provider log reviewed", {
    actual: { calls: 1, tokens: 37, cost: 0 },
    basis: "provider log + invoice",
  });
  assert.equal(done.state, "completed");
  assert.equal(done.budget_phase, "settled");
  assert.equal(Number(account(e, "p12e").reserved_tokens), 0, "the open reserve is settled");
  assert.equal(Number(account(e, "p12e").spent_tokens), 37);
  const review = entries(e, "p12e", `inv:${inv.id}:review`)[0]!;
  const details = JSON.parse(String(review.details_json)) as { account_effect: string; resolved_phase: string };
  assert.equal(details.account_effect, "settled");
  assert.equal(details.resolved_phase, "settled");
  assert.equal(entries(e, "p12e", `inv:${inv.id}:final`).length, 1);
  assert.equal(
    e.storage.list("events", "p12e").filter((r) => String(r.type) === "invocation.budget_settled").length,
    1,
  );
  assert.equal(resolution.budgetResponsibilities("p12e").open.length, 0);
  forceClosable(e, "p12e");
  const { H } = enterClosing(e, "p12e");
  assert.deepEqual(commitCompletion(e, "p12e", H).ok, true);
  e.close();
});

test("R2-P1-B: recover parks a no-ledger crash window in legacy_review and adjudication still charges actual", async () => {
  const e = boot("p12f");
  const resolution = new InvocationResolution(e.storage);
  const book = new InvocationBook(e.storage);
  const lease = decideLease(e, "p12f");
  const inv = book.prepare({
    id: "inv_p12f",
    campaign_id: "p12f",
    run_id: lease.run_id,
    kind: "tool",
    purpose: "fx",
    fence: lease.fence,
    cancel_epoch: 0,
    reserved_calls: 1,
    reserved_tokens: 10,
  });
  assert.equal(resolution.inspect(inv.id).phase, "none");
  crashAndReclaim(e, "p12f");
  const gate = new DispatchGate(e.storage, e.budget, new InvocationBook(e.storage), new ScriptedEvidenceAdapter());
  const rec = await gate.recover("p12f");
  assert.equal(rec.prepared_released, 0, "no reserve entry exists to release");
  assert.equal(phase(e, inv.id), "legacy_review", "the crash window is surfaced for audit");
  assert.equal(state(e, inv.id), "prepared");
  assert.equal(Number(account(e, "p12f").spent_calls), 0);
  assert.equal(Number(account(e, "p12f").spent_tokens), 0);
  // No free call budget: the zero-moved charge must surface as overrun.
  e.storage.store.db
    .prepare("UPDATE budget_accounts SET total_calls = 1, free_calls = 0, overrun_calls = 0 WHERE campaign_id = ?")
    .run("p12f");

  const done = e.adjudicate("p12f", inv.id, "confirmed_completed", "provider log reviewed", {
    actual: { calls: 1, tokens: 10, cost: 0 },
    basis: "provider request id + response captured",
  });
  assert.equal(done.state, "reconciled");
  assert.equal(done.budget_phase, "settled");
  assert.equal(Number(account(e, "p12f").spent_calls), 1, "actual is charged with zero moved reservation");
  assert.equal(Number(account(e, "p12f").spent_tokens), 10);
  assert.equal(Number(account(e, "p12f").overrun_calls), 1, "no free calls means overrun, not a clamp");
  assert.equal(Number(account(e, "p12f").reserved_calls), 0);
  const review = entries(e, "p12f", `inv:${inv.id}:review`)[0]!;
  const details = JSON.parse(String(review.details_json)) as { account_effect: string; resolved_phase: string };
  assert.equal(details.account_effect, "settled");
  assert.equal(details.resolved_phase, "settled");
  assert.equal(resolution.budgetResponsibilities("p12f").legacy.length, 0);
  forceClosable(e, "p12f");
  const { H } = enterClosing(e, "p12f");
  assert.deepEqual(commitCompletion(e, "p12f", H).ok, true);
  e.close();
});

test("R2-P2: legacy conflict with an unconsumed reserve bucket settles it instead of recorded_only", () => {
  const e = boot("p2h");
  const resolution = new InvocationResolution(e.storage);
  const lease = decideLease(e, "p2h");
  const inv = resolution.prepareAndReserve({
    id: "inv_p2h",
    campaign_id: "p2h",
    run_id: lease.run_id,
    kind: "tool",
    purpose: "fx",
    fence: lease.fence,
    cancel_epoch: 0,
    reserved_calls: 1,
    reserved_tokens: 100,
  });
  const now = new Date().toISOString();
  e.storage.store.db
    .prepare(
      `INSERT INTO budget_entries(id, campaign_id, idempotency_key, kind, amount, resource, created_at)
       VALUES ('legacy_settle_p2h', 'p2h', ?, 'settle', 1, 'mixed', ?)`,
    )
    .run(`settle:${inv.id}`, now);
  e.storage.store.db
    .prepare(
      `INSERT INTO budget_entries(id, campaign_id, idempotency_key, kind, amount, resource, created_at)
       VALUES ('legacy_reconcile_p2h', 'p2h', ?, 'reconcile', 1, 'mixed', ?)`,
    )
    .run(`reconcile:${inv.id}`, now);
  e.storage.store.db
    .prepare("UPDATE invocations SET state = 'completed', budget_phase = 'legacy_review' WHERE id = ?")
    .run(inv.id);
  const done = e.adjudicate("p2h", inv.id, "confirmed_completed", "target log reviewed", {
    actual: { calls: 1, tokens: 37, cost: 0 },
    basis: "target log line 18",
  });
  assert.equal(done.budget_phase, "settled");
  assert.equal(Number(account(e, "p2h").reserved_tokens), 0, "the untouched reserve is consumed, not left behind");
  assert.equal(Number(account(e, "p2h").spent_tokens), 37);
  const review = entries(e, "p2h", `inv:${inv.id}:review`)[0]!;
  const details = JSON.parse(String(review.details_json)) as { account_effect: string };
  assert.equal(details.account_effect, "settled");
  assert.equal(resolution.budgetResponsibilities("p2h").legacy.length, 0);
  e.close();
});

test("R2-P2: ambiguous reserve+liability buckets and a short bucket keep legacy_review", () => {
  const ambiguous = boot("p2i");
  const r1 = new InvocationResolution(ambiguous.storage);
  const l1 = decideLease(ambiguous, "p2i");
  const i1 = r1.prepareAndReserve({
    id: "inv_p2i",
    campaign_id: "p2i",
    run_id: l1.run_id,
    kind: "tool",
    purpose: "fx",
    fence: l1.fence,
    cancel_epoch: 0,
    reserved_calls: 1,
    reserved_tokens: 100,
  });
  ambiguous.storage.store.db
    .prepare(
      `INSERT INTO budget_entries(id, campaign_id, idempotency_key, kind, amount, resource, created_at)
       VALUES ('legacy_liability_p2i', 'p2i', ?, 'liability', 1, 'mixed', ?)`,
    )
    .run(`liability:${i1.id}`, new Date().toISOString());
  ambiguous.storage.store.db
    .prepare(
      `UPDATE budget_accounts SET liability_calls = 1, liability_tokens = 100 WHERE campaign_id = ?`,
    )
    .run("p2i");
  ambiguous.storage.store.db
    .prepare("UPDATE invocations SET state = 'completed', budget_phase = 'legacy_review' WHERE id = ?")
    .run(i1.id);
  const blocked = ambiguous.adjudicate("p2i", i1.id, "confirmed_completed", "reviewed", {
    actual: { calls: 1, tokens: 37, cost: 0 },
    basis: "invoice",
  });
  assert.equal(blocked.budget_action, "legacy_review_ambiguous_buckets");
  assert.equal(phase(ambiguous, i1.id), "legacy_review");
  assert.equal(entries(ambiguous, "p2i", `inv:${i1.id}:review`).length, 0, "no review marker on refusal");
  ambiguous.close();

  const short = boot("p2j");
  const r2 = new InvocationResolution(short.storage);
  const book = new InvocationBook(short.storage);
  const l2 = decideLease(short, "p2j");
  const i2 = book.prepare({
    id: "inv_p2j",
    campaign_id: "p2j",
    run_id: l2.run_id,
    kind: "tool",
    purpose: "fx",
    fence: l2.fence,
    cancel_epoch: 0,
    reserved_calls: 1,
    reserved_tokens: 100,
  });
  short.storage.store.db
    .prepare(
      `INSERT INTO budget_entries(id, campaign_id, idempotency_key, kind, amount, resource, created_at)
       VALUES ('legacy_liability_p2j', 'p2j', ?, 'liability', 1, 'mixed', ?)`,
    )
    .run(`liability:${i2.id}`, new Date().toISOString());
  short.storage.store.db
    .prepare("UPDATE budget_accounts SET liability_calls = 0, liability_tokens = 50 WHERE campaign_id = ?")
    .run("p2j");
  short.storage.store.db
    .prepare("UPDATE invocations SET state = 'failed_known', budget_phase = 'legacy_review' WHERE id = ?")
    .run(i2.id);
  const shortResult = short.adjudicate("p2j", i2.id, "confirmed_not_sent", "reviewed", {
    actual: { calls: 1, tokens: 0, cost: 0 },
    basis: "registry empty",
  });
  assert.equal(shortResult.budget_action, "legacy_review_bucket_shortfall:liability");
  assert.equal(phase(short, i2.id), "legacy_review");
  assert.equal(Number(account(short, "p2j").spent_tokens), 0);
  assert.equal(r2.budgetResponsibilities("p2j").legacy.length, 1);
  short.close();
});

test("R2-P1-2b: the no-reserve crash window is adjudicated with an explicit actual, not invented money", () => {
  const e = boot("p12b");
  const resolution = new InvocationResolution(e.storage);
  const book = new InvocationBook(e.storage);
  const lease = decideLease(e, "p12b");
  const inv = book.prepare({
    id: "inv_p12b",
    campaign_id: "p12b",
    run_id: lease.run_id,
    kind: "tool",
    purpose: "fx",
    fence: lease.fence,
    cancel_epoch: 0,
    reserved_calls: 1,
    reserved_tokens: 10,
  });
  book.mark(inv.id, "dispatching");
  assert.equal(resolution.inspect(inv.id).phase, "none", "no reserve entry exists");
  const before = account(e, "p12b");
  const notSent = e.adjudicate("p12b", inv.id, "confirmed_not_sent", "container registry has no entry", {
    actual: { calls: 0, tokens: 0, cost: 0 },
    basis: "container registry query returned no execution",
  });
  assert.equal(notSent.state, "failed_known");
  assert.equal(notSent.budget_phase, "settled");
  assert.equal(Number(account(e, "p12b").spent_calls), 0);
  assert.equal(Number(account(e, "p12b").free_calls), Number(before.free_calls), "no free budget is invented");
  assert.equal(entries(e, "p12b", `inv:${inv.id}:final`).length, 1);

  const inv2 = book.prepare({
    id: "inv_p12b_done",
    campaign_id: "p12b",
    run_id: lease.run_id,
    kind: "tool",
    purpose: "fx",
    fence: lease.fence,
    cancel_epoch: 0,
    reserved_calls: 1,
    reserved_tokens: 10,
  });
  book.mark(inv2.id, "dispatching");
  const completed = e.adjudicate("p12b", inv2.id, "confirmed_completed", "provider accepted the call", {
    actual: { calls: 1, tokens: 10, cost: 0 },
    basis: "provider request id listed in its audit log",
  });
  assert.equal(completed.budget_phase, "settled");
  assert.equal(Number(account(e, "p12b").spent_calls), 1, "the explicit actual is charged once");
  assert.equal(Number(account(e, "p12b").spent_tokens), 10);
  e.close();
});

test("R2-P1-2c: completed+reserved is settled by an audited adjudication and no-money resolution is refused", () => {
  const e = boot("p12c");
  const resolution = new InvocationResolution(e.storage);
  const lease = decideLease(e, "p12c");
  const inv = resolution.prepareAndReserve({
    id: "inv_p12c",
    campaign_id: "p12c",
    run_id: lease.run_id,
    kind: "model",
    purpose: "decide",
    fence: lease.fence,
    cancel_epoch: 0,
    reserved_calls: 1,
    reserved_tokens: 100,
  });
  e.storage.store.db.prepare("UPDATE invocations SET state = 'completed' WHERE id = ?").run(inv.id);
  assert.equal(resolution.inspect(inv.id).phase, "reserved");
  assert.throws(
    () => e.adjudicate("p12c", inv.id, "confirmed_completed", "seen in logs"),
    (err: unknown) => err instanceof DomainError && err.code === "budget_adjudication_required",
  );
  assert.throws(
    () => e.adjudicate("p12c", inv.id, "confirmed_completed", "seen in logs", { basis: "some basis" }),
    (err: unknown) => err instanceof DomainError && err.code === "adjudication_actual_required",
  );
  const done = e.adjudicate("p12c", inv.id, "confirmed_completed", "seen in logs", {
    actual: { calls: 1, tokens: 37, cost: 0 },
    basis: "provider response captured in transcript",
  });
  assert.equal(done.state, "completed");
  assert.equal(done.budget_phase, "settled");
  assert.equal(Number(e.invocations.get(inv.id).actual_tokens), 37);
  assert.equal(Number(account(e, "p12c").spent_tokens), 37);
  assert.equal(Number(account(e, "p12c").reserved_tokens), 0);
  assert.equal(Number(account(e, "p12c").liability_tokens), 0);
  assert.equal(resolution.budgetResponsibilities("p12c").open.length, 0);
  forceClosable(e, "p12c");
  const { H } = enterClosing(e, "p12c");
  assert.deepEqual(commitCompletion(e, "p12c", H).ok, true);
  e.close();
});

test("R2-P1-2d: failed_known+liability is reconciled by an audited not-sent adjudication", () => {
  const e = boot("p12d");
  const resolution = new InvocationResolution(e.storage);
  const lease = decideLease(e, "p12d");
  const inv = resolution.prepareAndReserve({
    id: "inv_p12d",
    campaign_id: "p12d",
    run_id: lease.run_id,
    kind: "tool",
    purpose: "fx",
    fence: lease.fence,
    cancel_epoch: 0,
    reserved_calls: 1,
    reserved_tokens: 100,
  });
  const uncertain = resolution.commit({
    invocationId: inv.id,
    fromStates: ["prepared"],
    toState: "failed_known",
    error: "transport failed",
    budget: { action: "liability", reserved: { calls: 1, tokens: 100 }, source: "r2.liability" },
  });
  assert.equal(uncertain.committed, true);
  assert.equal(phase(e, inv.id), "liability");
  assert.equal(Number(account(e, "p12d").liability_tokens), 100);
  assert.throws(
    () => e.adjudicate("p12d", inv.id, "confirmed_not_sent", ""),
    (err: unknown) => err instanceof DomainError && err.code === "budget_adjudication_required",
  );
  assert.throws(
    () => e.adjudicate("p12d", inv.id, "confirmed_not_sent", "", { actual: { calls: 1, tokens: 0, cost: 0 }, basis: "  " }),
    (err: unknown) => err instanceof DomainError && err.code === "adjudication_basis_required",
  );
  const done = e.adjudicate("p12d", inv.id, "confirmed_not_sent", "no exit record", {
    actual: { calls: 1, tokens: 0, cost: 0 },
    basis: "container exit records missing and run fenced",
  });
  assert.equal(done.state, "failed_known");
  assert.equal(done.budget_phase, "reconciled");
  assert.equal(Number(account(e, "p12d").liability_tokens), 0);
  assert.equal(Number(account(e, "p12d").spent_tokens), 0, "proven not-sent releases the liability");
  assert.equal(resolution.budgetResponsibilities("p12d").open.length, 0);
  forceClosable(e, "p12d");
  const { H } = enterClosing(e, "p12d");
  assert.deepEqual(commitCompletion(e, "p12d", H).ok, true);
  e.close();
});

// ---------------------------------------------------------------------------
// Review round 2: P1-3 durable parking, P1-4 no state rollback
// ---------------------------------------------------------------------------

test("R2-P1-3: a permanent close blocker parks the campaign blocked instead of spinning closing/active", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rn-iv-"));
  const e = new Engine(makeRuntimeConfig(dir), { silent: true, maxCycles: 5 });
  e.createCampaign(loadDemoSpec("p13"));
  e.storage.setCampaignState("p13", "active", { kind: "user", id: "t" });
  const resolution = new InvocationResolution(e.storage);
  // A synthetic run id: do not hold the controller lock that runLoop needs.
  const inv = resolution.prepareAndReserve({
    id: "inv_p13",
    campaign_id: "p13",
    run_id: "run_p13_orphan",
    kind: "tool",
    purpose: "fx",
    fence: 1,
    cancel_epoch: 0,
    reserved_calls: 1,
  });
  e.storage.store.db.prepare("UPDATE invocations SET state = 'completed', budget_phase = 'legacy_review' WHERE id = ?").run(inv.id);
  forceClosable(e, "p13");
  // No Decide work in this focused loop test.
  (e as unknown as { runDecide: () => Promise<null> }).runDecide = async () => null;

  await e.runLoop("p13");

  const camp = e.storage.getCampaign("p13");
  assert.equal(camp.state, "blocked", "the campaign is parked, not bounced back to active");
  assert.equal(e.storage.admissionOpen("p13"), false, "unresolved budget keeps admission closed");
  assert.ok(e.storage.latestReport("p13"), "a blocked report is written");
  const events = e.storage.list("events", "p13").map((row) => ({
    type: String(row.type),
    payload: JSON.parse(String(row.payload_json)) as Record<string, unknown>,
  }));
  assert.equal(
    events.filter((ev) => ev.type === "campaign.state_changed" && ev.payload.to === "blocked").length,
    1,
    "one durable park event",
  );
  assert.equal(
    events.filter((ev) => ev.type === "campaign.state_changed" && ev.payload.from === "closing" && ev.payload.to === "active").length,
    0,
    "no closing->active spin",
  );
  assert.ok(events.some((ev) => ev.type === "control.changed" && ev.payload.command === "park_blocked"));
  assert.ok(e.logs.some((line) => line.includes("parked blocked")));
  // Even a stale admission_open=1 row cannot admit while blocked.
  e.storage.store.db.prepare("UPDATE campaigns SET admission_open = 1 WHERE id = ?").run("p13");
  assert.equal(e.storage.admissionOpen("p13"), false, "blocked is never admitting");
  e.close();
});

test("R2-P1-4: a concurrent beginSend is not rolled back by a still-running recovery decision", async () => {
  const e = boot("p14");
  const lease = stepLease(e, "p14");
  const adapter = new ScriptedEvidenceAdapter();
  const gate = new DispatchGate(e.storage, e.budget, new InvocationBook(e.storage), adapter);
  const invId = gate.markDispatchingOnly(dispatchRequest(lease));
  const handle = `stub_${invId}`;
  let resolveEvidence!: (value: ExecutionEvidence) => void;
  adapter.evidence.set(handle, new Promise((resolve) => (resolveEvidence = resolve)));
  const pending = gate.recover("p14");
  // The evidence query is awaiting outside the transaction; the sender wins
  // the pre-send CAS in the meantime.
  const began = new InvocationResolution(e.storage).beginSend(invId, { emitDispatchEvent: false });
  assert.equal(began.committed, true);
  assert.equal(state(e, invId), "running");
  e.storage.store.db.prepare("UPDATE invocations SET error_json = ? WHERE id = ?").run(JSON.stringify("old uncertainty"), invId);
  resolveEvidence({ status: "running", evidenceRef: "still-alive" });
  const rec = await pending;
  assert.equal(rec.still_running, 1);
  assert.equal(state(e, invId), "running", "preserveState must not revert running to dispatching");
  assert.equal(phase(e, invId), "liability");
  assert.equal(Number(account(e, "p14").liability_calls), 1);
  assert.equal(String(e.invocations.get(invId).error_json), JSON.stringify("old uncertainty"), "still_running keeps the reason");
  e.close();
});

// ---------------------------------------------------------------------------
// Review round 2: P2 hardening
// ---------------------------------------------------------------------------

test("R2-P2: a late conflict does not downgrade a row another writer just settled", () => {
  const e = boot("p2a");
  const resolution = new InvocationResolution(e.storage);
  const lease = decideLease(e, "p2a");
  const inv = resolution.prepareAndReserve({
    id: "inv_p2a",
    campaign_id: "p2a",
    run_id: lease.run_id,
    kind: "tool",
    purpose: "fx",
    fence: lease.fence,
    cancel_epoch: 0,
    reserved_calls: 1,
  });
  const now = new Date().toISOString();
  e.storage.store.db
    .prepare(
      `INSERT INTO budget_entries(id, campaign_id, idempotency_key, kind, amount, resource, created_at)
       VALUES ('conflict_settle_p2a', 'p2a', ?, 'settle', 1, 'mixed', ?)`,
    )
    .run(`settle:${inv.id}`, now);
  e.storage.store.db
    .prepare(
      `INSERT INTO budget_entries(id, campaign_id, idempotency_key, kind, amount, resource, created_at)
       VALUES ('conflict_reconcile_p2a', 'p2a', ?, 'reconcile', 1, 'mixed', ?)`,
    )
    .run(`reconcile:${inv.id}`, now);
  // Another process has just closed the row.
  e.storage.store.db.prepare("UPDATE invocations SET state = 'completed', budget_phase = 'settled' WHERE id = ?").run(inv.id);
  const attempted = resolution.commit({
    invocationId: inv.id,
    fromStates: ["prepared"],
    toState: "completed",
    budget: { action: "settle", reserved: { calls: 1 }, actual: { calls: 1 }, source: "p2a.late" },
  });
  assert.equal(attempted.committed, false);
  assert.equal(attempted.reason, "legacy_review");
  assert.equal(phase(e, inv.id), "settled", "markLegacyReview must not overwrite a settled row");
  assert.equal(
    e.storage.list("events", "p2a").filter((r) => String(r.type) === "invocation.budget_conflict").length,
    0,
    "no conflict downgrade event is written",
  );
  e.close();
});

test("R2-P2: external_id is a real revision-bumping write inside the resolution commit", () => {
  const e = boot("p2b");
  const resolution = new InvocationResolution(e.storage);
  const lease = decideLease(e, "p2b");
  const inv = resolution.prepareAndReserve({
    id: "inv_p2b",
    campaign_id: "p2b",
    run_id: lease.run_id,
    kind: "tool",
    purpose: "fx",
    fence: lease.fence,
    cancel_epoch: 0,
    reserved_calls: 1,
  });
  assert.equal(resolution.beginDispatch(inv.id), true);
  assert.equal(resolution.beginSend(inv.id, { emitDispatchEvent: false }).committed, true);
  const before = Number(e.invocations.get(inv.id).revision);
  const committed = resolution.commit({
    invocationId: inv.id,
    fromStates: ["running"],
    toState: "completed",
    executionId: "ex_p2b",
    budget: { action: "settle", reserved: { calls: 1 }, actual: { calls: 1 }, source: "p2b.completed" },
  });
  assert.equal(committed.committed, true);
  const row = e.invocations.get(inv.id);
  assert.equal(row.external_id, "ex_p2b");
  assert.equal(Number(row.revision), before + 2, "state CAS (+1) and external_id (+1) each bump revision");
  e.close();
});

test("R2-P2: repeated late archives keep the first terminal reason, bounded, with no nested archive", () => {
  const e = boot("p2c");
  const resolution = new InvocationResolution(e.storage);
  const lease = decideLease(e, "p2c");
  const inv = resolution.prepareAndReserve({
    id: "inv_p2c",
    campaign_id: "p2c",
    run_id: lease.run_id,
    kind: "tool",
    purpose: "fx",
    fence: lease.fence,
    cancel_epoch: 0,
    reserved_calls: 1,
  });
  e.storage.store.db
    .prepare("UPDATE invocations SET state = 'completed', error_json = ? WHERE id = ?")
    .run(JSON.stringify("first terminal reason"), inv.id);
  resolution.archiveLateResult("p2c", inv.id, { note: "late one" });
  resolution.archiveLateResult("p2c", inv.id, { note: "late two" });
  const first = JSON.parse(String(e.invocations.get(inv.id).error_json)) as {
    late_archive: { note: string };
    previous_error: string;
  };
  assert.equal(first.late_archive.note, "late two");
  assert.equal(first.previous_error, JSON.stringify("first terminal reason"));
  assert.ok(!first.previous_error.includes("late_archive"), "previous_error is not a nested archive");

  const longReason = "x".repeat(3000);
  e.storage.store.db.prepare("UPDATE invocations SET error_json = ? WHERE id = ?").run(JSON.stringify(longReason), inv.id);
  resolution.archiveLateResult("p2c", inv.id, { note: "late three" });
  const second = JSON.parse(String(e.invocations.get(inv.id).error_json)) as { previous_error: string };
  assert.ok(second.previous_error.length <= 2001, `bounded previous_error, got ${second.previous_error.length}`);
  assert.ok(second.previous_error.length < longReason.length);
  e.close();
});

test("R2-P2: legacy markLiability refuses to drive the reserved bucket negative", () => {
  const e = boot("p2d");
  const ledger = new BudgetLedger(e.storage);
  ledger.reserve("p2d", "legacy-p2d", 1, 0, 0);
  e.storage.store.db.prepare("UPDATE budget_accounts SET reserved_calls = 0 WHERE campaign_id = ?").run("p2d");
  assert.throws(
    () => ledger.markLiability("p2d", "legacy-p2d", 1, 0, 0),
    (err: unknown) => err instanceof DomainError && err.code === "budget_invariant",
  );
  e.close();
});

test("R2-P2: unmetered resources track spent without negative free or invented overrun", () => {
  const callsUnmetered = boot("p2e");
  callsUnmetered.storage.store.db
    .prepare(
      `UPDATE budget_accounts SET total_calls = 0, free_calls = 0,
         total_tokens = 1000, free_tokens = 1000,
         total_cost_micro = 0, free_cost = 0 WHERE campaign_id = ?`,
    )
    .run("p2e");
  const r1 = new InvocationResolution(callsUnmetered.storage);
  const l1 = decideLease(callsUnmetered, "p2e");
  const i1 = r1.prepareAndReserve({
    id: "inv_p2e",
    campaign_id: "p2e",
    run_id: l1.run_id,
    kind: "tool",
    purpose: "fx",
    fence: l1.fence,
    cancel_epoch: 0,
    reserved_calls: 1,
    reserved_tokens: 100,
  });
  assert.equal(Number(account(callsUnmetered, "p2e").free_calls), 0, "unmetered calls never go negative");
  assert.equal(Number(account(callsUnmetered, "p2e").reserved_calls), 1);
  assert.equal(Number(account(callsUnmetered, "p2e").free_tokens), 900);
  assert.equal(
    r1.commit({
      invocationId: i1.id,
      fromStates: ["prepared"],
      toState: "completed",
      budget: { action: "settle", reserved: { calls: 1, tokens: 100 }, actual: { calls: 1, tokens: 100 }, source: "p2e.a" },
    }).committed,
    true,
  );
  assert.equal(Number(account(callsUnmetered, "p2e").spent_calls), 1);
  assert.equal(Number(account(callsUnmetered, "p2e").free_calls), 0);
  assert.equal(Number(account(callsUnmetered, "p2e").overrun_calls), 0);
  assert.equal(callsUnmetered.budget.canAdmit("p2e", 1, 0, 0), true, "unmetered calls do not block admission");
  callsUnmetered.close();

  const tokensUnmetered = boot("p2f");
  tokensUnmetered.storage.store.db
    .prepare(
      `UPDATE budget_accounts SET total_calls = 10, free_calls = 10,
         total_tokens = 0, free_tokens = 0,
         total_cost_micro = 0, free_cost = 0 WHERE campaign_id = ?`,
    )
    .run("p2f");
  const r2 = new InvocationResolution(tokensUnmetered.storage);
  const l2 = decideLease(tokensUnmetered, "p2f");
  const i2 = r2.prepareAndReserve({
    id: "inv_p2f",
    campaign_id: "p2f",
    run_id: l2.run_id,
    kind: "model",
    purpose: "decide",
    fence: l2.fence,
    cancel_epoch: 0,
    reserved_calls: 1,
    reserved_tokens: 16,
  });
  assert.equal(Number(account(tokensUnmetered, "p2f").free_tokens), 0, "unmetered tokens never go negative");
  assert.equal(Number(account(tokensUnmetered, "p2f").free_calls), 9);
  assert.equal(
    r2.commit({
      invocationId: i2.id,
      fromStates: ["prepared"],
      toState: "completed",
      budget: { action: "settle", reserved: { calls: 1, tokens: 16 }, actual: { calls: 1, tokens: 18 }, source: "p2f.b" },
    }).committed,
    true,
  );
  assert.equal(Number(account(tokensUnmetered, "p2f").spent_tokens), 18);
  assert.equal(Number(account(tokensUnmetered, "p2f").free_tokens), 0);
  assert.equal(Number(account(tokensUnmetered, "p2f").overrun_tokens), 0);
  assert.equal(tokensUnmetered.budget.canAdmit("p2f", 1, 0, 0), true);
  tokensUnmetered.close();
});

test("R2-P2: invalid provider usage becomes an auditable uncertain liability, not a stuck running row", async () => {
  const e = boot("p2g");
  const run = e.storage.claimDecideAsOwner("p2g", "t")!;
  const lease: RunLease = {
    run_id: run.run_id,
    campaign_id: "p2g",
    step_id: null,
    mode: "decide",
    kind: "decide",
    attempt_no: 1,
    fence: run.fence,
    cancel_epoch: 0,
    deadline_ms: Date.now() + 60_000,
    lease_owner: "t",
    controller_generation: run.controller_generation,
    continuation_of: null,
  };
  const ctl = controllableStream();
  const gw = new ModelGateway(e.storage, e.budget, new InvocationBook(e.storage), (() => ctl.stream) as never, lease, "m", "p", 16);
  const s = await Promise.resolve(gw.stream(SCRIPTED_MODEL, modelContext()));
  ctl.finish(message({ totalTokens: -5 }, "stop"));
  await s.result();
  await tick();
  const inv = e.storage.list("invocations", "p2g")[0]!;
  assert.equal(inv.state, "uncertain");
  assert.match(String(inv.error_json), /invalid_usage/);
  assert.equal(phase(e, String(inv.id)), "liability");
  assert.equal(Number(inv.actual_tokens), 0, "invalid usage is never written as actual");
  assert.equal(Number(account(e, "p2g").liability_tokens), 16);
  assert.equal(Number(account(e, "p2g").spent_tokens), 0);
  assert.equal(Number(account(e, "p2g").reserved_tokens), 0);
  assert.equal(
    e.storage.list("events", "p2g").filter((r) => String(r.type) === "invocation.usage_rejected").length,
    1,
    "the invalid usage is evented",
  );
  e.close();
});
