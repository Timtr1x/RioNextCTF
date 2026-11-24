/**
 * C11 DL/AU regressions.
 *
 * DL — write authority: a taken-over / expired / generation-less worker cannot
 * write checkpoints, world state, business entities or finalization records;
 * trusted system writes stay available for seeding and stay labelled.
 *
 * AU — accepted finishes: reception writes a durable receipt; application is a
 * separate trusted recovery step that survives a crash, a stranded
 * lease_expired row and a fresh lease renewal, is idempotent, conflicts on
 * different content, and never overwrites a successor run.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { makeRuntimeConfig } from "../../src/contracts/config.ts";
import type { WriteAuthority } from "../../src/contracts/authority.ts";
import { Engine } from "../../src/controller/engine.ts";
import { RunScope } from "../../src/controller/run-scope.ts";
import { leaseWatchSignal } from "../../src/gateway/deadline.ts";
import { ModelGateway } from "../../src/gateway/gateways.ts";
import { InvocationBook } from "../../src/gateway/invocation.ts";
import { EVENT_TYPES } from "../../src/domain/types.ts";
import { SCRIPTED_MODEL, createTextStream } from "../../src/runtime/pi/scripted-stream.ts";
import { seedChallengeStep } from "../../src/cli/run-spec.ts";
import { DomainError } from "../../src/domain/errors.ts";
import type { ControllerLease, RunLease, TaskOutcome } from "../../src/domain/types.ts";
import { loadDemoSpec } from "../../src/eval/helpers.ts";

function boot(id: string): Engine {
  const e = new Engine(makeRuntimeConfig(mkdtempSync(join(tmpdir(), "rn-c11-"))), { silent: true, maxCycles: 1 });
  e.createCampaign(loadDemoSpec(id));
  e.storage.setCampaignState(id, "active", { kind: "user", id: "t" });
  return e;
}

function seedStep(e: Engine, id: string, fp: string): void {
  const root = String(e.storage.list("goals", id)[0]!.id);
  e.storage.proposeStepDirect({
    campaign_id: id,
    producer_id: "t",
    submission_id: `s-${fp}`,
    question: "work",
    kind: "explore",
    goal_refs: [root],
    preconditions: { op: "all", of: [] },
    method_family: "generic",
    expected_observations: [],
    completion_criteria: "done",
    fingerprint: fp,
    reopen_rule: { kind: "always" },
  });
}

function ctrlFor(e: Engine, id: string, owner = "ctrl"): ControllerLease {
  const acq = e.storage.acquireControllerLock(id, owner, 60_000);
  return { campaign_id: id, owner, generation: acq.generation };
}

function takeover(e: Engine, id: string): ControllerLease {
  e.storage.store.db.prepare("UPDATE controller_locks SET lease_until = 0 WHERE campaign_id = ?").run(id);
  return ctrlFor(e, id, "ctrl2");
}

function leaseOf(
  id: string,
  claimed: { run_id: string; fence: number; controller_generation: number; step_id?: string },
  owner = "ctrl",
  stepId: string | null = claimed.step_id ?? null,
): RunLease {
  return {
    run_id: claimed.run_id,
    campaign_id: id,
    step_id: stepId,
    mode: "execute",
    kind: "explore",
    attempt_no: 1,
    fence: claimed.fence,
    cancel_epoch: 0,
    deadline_ms: Date.now() + 60_000,
    lease_owner: owner,
    controller_generation: claimed.controller_generation,
    continuation_of: null,
  };
}

function worker(lease: RunLease): WriteAuthority {
  return { source: "worker", producer: lease.run_id, run: lease };
}

function system(reason = "test_seed"): WriteAuthority {
  return { source: "system", producer: "test", reason };
}

function recovery(run?: RunLease): WriteAuthority {
  return { source: "recovery", producer: "test", reason: "test_finish_recovery", run };
}

function isLeaseDenial(err: unknown): boolean {
  return err instanceof DomainError && (err.code === "lease_lost" || err.code === "stale_fence");
}

function outcome(lease: RunLease, reason: TaskOutcome["reason"], summary: string): TaskOutcome {
  return {
    run_id: lease.run_id,
    step_id: lease.step_id,
    mode: "execute",
    reason,
    summary,
    observation_ids: [],
    fact_ids: [],
    finding_ids: [],
    blocked_on: reason === "blocked" ? "blocked_by_test" : null,
    reopen_rule: reason === "blocked" ? { kind: "never" } : null,
    finish_requested: true,
    protocol_error: null,
  };
}

function acceptBlocked(e: Engine, lease: RunLease, submissionId = "fin-1", summary = "accepted"): void {
  const res = e.storage.submitRunOutcome({
    campaign_id: lease.campaign_id,
    run_id: lease.run_id,
    fence: lease.fence,
    controller_generation: lease.controller_generation,
    submission_id: submissionId,
    payload: { disposition: "blocked", summary, blocked_on: "blocked_by_test", evidence_refs: [] },
    observation_ids: [],
    fact_ids: [],
    finding_ids: [],
    source: "primary",
    authority: worker(lease),
  });
  assert.equal(res.accepted, true);
  assert.equal(res.conflict, false);
}

function receiptOf(e: Engine, runId: string): Record<string, unknown> {
  return JSON.parse(String(e.storage.getRun(runId).finish_acceptance_json)) as Record<string, unknown>;
}

function writeReceipt(e: Engine, runId: string, receipt: unknown): void {
  e.storage.store.db
    .prepare("UPDATE task_runs SET finish_acceptance_json = ? WHERE id = ?")
    .run(JSON.stringify(receipt), runId);
}

function rejectionReasons(e: Engine, campaignId: string): string[] {
  return e.storage
    .list("events", campaignId)
    .filter((row) => String(row.type) === "run.finish_acceptance_rejected")
    .map((row) => String((JSON.parse(String(row.payload_json)) as { reason?: unknown }).reason ?? ""));
}

function expectRejectedOnce(
  e: Engine,
  campaignId: string,
  runId: string,
  expectedReason: string,
): void {
  assert.equal(String(e.storage.getRun(runId).state), "running", "a rejected receipt leaves the run untouched");
  assert.deepEqual(rejectionReasons(e, campaignId), [expectedReason], "one fail-closed rejection event");
  assert.equal(e.storage.recoverPendingFinishes(campaignId), 0, "recovery never degrades the receipt to legacy");
  assert.deepEqual(rejectionReasons(e, campaignId), [expectedReason], "repeated recovery keeps one rejection event");
}

function acceptedRun(id: string): { e: Engine; lease: RunLease } {
  const e = boot(id);
  seedStep(e, id, `${id}-fp`);
  const ctrl = ctrlFor(e, id);
  const claimed = e.storage.claimNextStep(id, ctrl, 1)!;
  const lease = leaseOf(id, claimed);
  acceptBlocked(e, lease, `${id}-fin`, `${id} accepted`);
  return { e, lease };
}

test("DL-1: a superseded worker cannot write checkpoints, world, business or finalization state", () => {
  const e = boot("dl1");
  const id = "dl1";
  seedStep(e, id, "dl1-fp");
  const c1 = ctrlFor(e, id);
  const claimed = e.storage.claimNextStep(id, c1, 1)!;
  const lease = leaseOf(id, claimed);
  takeover(e, id);

  const writes: [string, () => unknown][] = [
    ["recordObservation", () =>
      e.storage.recordObservation({
        campaign_id: id, producer_id: lease.run_id, submission_id: "dl1-obs", run_id: lease.run_id,
        attempt_id: lease.run_id, subject: "s", body: {}, artifact_refs: [], conditions: {}, env_rev: "env-1",
        authority: worker(lease),
      })],
    ["submitFact", () =>
      e.storage.submitFact({
        campaign_id: id, producer_id: lease.run_id, submission_id: "dl1-fact", run_id: lease.run_id,
        proposition: "p", support_refs: [], conditions: {}, authority: worker(lease),
      })],
    ["submitFinding", () =>
      e.storage.submitFinding({
        campaign_id: id, producer_id: lease.run_id, submission_id: "dl1-find", run_id: lease.run_id,
        claim: "c", evidence_refs: [], dedup_key: "k", authority: worker(lease),
      })],
    ["proposeStepDirect", () =>
      e.storage.proposeStepDirect({
        campaign_id: id, producer_id: lease.run_id, submission_id: "dl1-step", run_id: lease.run_id,
        question: "q", kind: "explore", goal_refs: [], preconditions: { op: "all", of: [] },
        method_family: "x", expected_observations: [], completion_criteria: "c",
        fingerprint: "dl1-new-fp", reopen_rule: { kind: "never" }, authority: worker(lease),
      })],
    ["applyProposalBatch", () =>
      e.storage.applyProposalBatch({
        campaign_id: id, producer_id: lease.run_id, submission_id: "dl1-batch", run_id: lease.run_id,
        operations: [], authority: worker(lease),
      })],
    ["saveCheckpoint(authority)", () =>
      e.storage.saveCheckpoint({ campaign_id: id, run_id: lease.run_id, note: "n", authority: worker(lease) })],
    ["saveCheckpoint(legacy lease)", () =>
      e.storage.saveCheckpoint({ campaign_id: id, run_id: lease.run_id, note: "n", lease })],
    ["saveWorld(authority)", () => e.storage.saveWorld(id, { env_rev: "env-x" }, worker(lease))],
    ["saveWorld(legacy lease)", () => e.storage.saveWorld(id, { env_rev: "env-x" }, undefined, lease)],
    ["recordPrimaryStop", () =>
      e.storage.recordPrimaryStop(id, lease.run_id, "turn_cap", lease.step_id, "x", worker(lease))],
    ["beginFinalization", () =>
      e.storage.beginFinalization(id, lease.run_id, "turn_cap", lease.step_id, worker(lease))],
    ["markFinalizationFailed", () =>
      e.storage.markFinalizationFailed(id, lease.run_id, "x", lease.step_id, worker(lease))],
    ["markFinishRequested", () =>
      e.storage.markFinishRequested(id, lease.run_id, lease.fence, worker(lease))],
  ];
  for (const [name, fn] of writes) {
    assert.throws(fn, (err: unknown) => isLeaseDenial(err), name);
  }

  // The trusted system path is explicit and still works after takeover.
  const cp = e.storage.saveCheckpoint({ campaign_id: id, run_id: lease.run_id, note: "seed", authority: system() });
  assert.ok(cp.id);
  assert.doesNotThrow(() => e.storage.saveWorld(id, { env_rev: "env-seed" }, system()));
  assert.equal(e.storage.getWorld<{ env_rev: string }>(id, { env_rev: "" }).env_rev, "env-seed");
  // ...but a trusted write must say why.
  assert.throws(
    () => e.storage.saveCheckpoint({ campaign_id: id, run_id: lease.run_id, note: "x", authority: { source: "system", producer: "t", reason: "" } }),
    (err: unknown) => err instanceof DomainError && err.code === "authority_reason_required",
  );
  e.close();
});

test("DL-2: a null controller generation is never a valid worker generation", () => {
  const e = boot("dl2");
  const id = "dl2";
  seedStep(e, id, "dl2-fp");
  const c1 = ctrlFor(e, id);
  const claimed = e.storage.claimNextStep(id, c1, 1)!;
  const lease = leaseOf(id, claimed);
  const noGen: RunLease = { ...lease, controller_generation: null };
  assert.throws(
    () => e.storage.saveCheckpoint({ campaign_id: id, run_id: lease.run_id, note: "n", authority: worker(noGen) }),
    (err: unknown) => err instanceof DomainError && err.code === "lease_lost",
  );
  assert.throws(
    () => e.storage.saveWorld(id, { env_rev: "x" }, worker(noGen)),
    (err: unknown) => err instanceof DomainError && err.code === "lease_lost",
  );
  // A pre-v6 row (NULL generation) cannot be written through a numbered lease.
  e.storage.store.db.prepare("UPDATE task_runs SET controller_generation = NULL WHERE id = ?").run(lease.run_id);
  assert.throws(
    () => e.storage.recordObservation({
      campaign_id: id, producer_id: lease.run_id, submission_id: "dl2-obs", run_id: lease.run_id,
      attempt_id: lease.run_id, subject: "s", body: {}, artifact_refs: [], conditions: {}, env_rev: "env-1",
      authority: worker(lease),
    }),
    (err: unknown) => err instanceof DomainError && err.code === "lease_lost",
  );
  e.close();
});

test("DL-3: an expired deadline rejects worker writes before recovery marks the run", () => {
  const e = boot("dl3");
  const id = "dl3";
  seedStep(e, id, "dl3-fp");
  const c1 = ctrlFor(e, id);
  const claimed = e.storage.claimNextStep(id, c1, 1)!;
  const lease = leaseOf(id, claimed);
  e.storage.store.db.prepare("UPDATE task_runs SET deadline_ms = ? WHERE id = ?").run(Date.now() - 1, lease.run_id);
  const writes: (() => unknown)[] = [
    () => e.storage.saveCheckpoint({ campaign_id: id, run_id: lease.run_id, note: "n", authority: worker(lease) }),
    () => e.storage.saveWorld(id, { env_rev: "x" }, worker(lease)),
    () => e.storage.recordPrimaryStop(id, lease.run_id, "deadline", lease.step_id, "late", worker(lease)),
    () => e.storage.beginFinalization(id, lease.run_id, "deadline", lease.step_id, worker(lease)),
  ];
  for (const fn of writes) {
    assert.throws(fn, (err: unknown) => err instanceof DomainError && err.code === "lease_lost");
  }
  e.close();
});

test("DL-4: the non-env ToolGateway path checks run state, generation and lock", async () => {
  const e = boot("dl4");
  const id = "dl4";
  seedStep(e, id, "dl4-fp");
  const c1 = ctrlFor(e, id);
  const claimed = e.storage.claimNextStep(id, c1, 1)!;
  const lease = leaseOf(id, claimed);
  const { ToolGateway } = await import("../../src/gateway/gateways.ts");
  const tg = new ToolGateway(e.storage, e.budget, e.invocations, lease, e.dispatchGate, 10);
  // non-env (effect pure) tool: still gated by authority.
  const okRun = await tg.admit({ name: "graph_query", args: {}, lease, effect: "pure", envTool: false });
  assert.equal(okRun.allowed, true);
  takeover(e, id);
  const denied = await tg.admit({ name: "graph_query", args: {}, lease, effect: "pure", envTool: false });
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason, "controller_lost");
  // a reclaimed/expired run cannot use non-env tools either
  const e2 = boot("dl4b");
  seedStep(e2, "dl4b", "dl4b-fp");
  const c2 = ctrlFor(e2, "dl4b");
  const claimed2 = e2.storage.claimNextStep("dl4b", c2, 1)!;
  const lease2 = leaseOf("dl4b", claimed2);
  e2.storage.store.db.prepare("UPDATE task_runs SET state = 'lease_expired' WHERE id = ?").run(lease2.run_id);
  const tg2 = new ToolGateway(e2.storage, e2.budget, e2.invocations, lease2, e2.dispatchGate, 10);
  const stale = await tg2.admit({ name: "graph_query", args: {}, lease: lease2, effect: "pure", envTool: false });
  assert.equal(stale.allowed, false);
  assert.equal(stale.reason, "run_not_live");
  e.close();
  e2.close();
});

test("AU-1: an accepted finish crashes before application and is applied exactly once", () => {
  const e = boot("au1");
  const id = "au1";
  seedStep(e, id, "au1-fp");
  const c1 = ctrlFor(e, id);
  const claimed = e.storage.claimNextStep(id, c1, 1)!;
  const lease = leaseOf(id, claimed);
  acceptBlocked(e, lease);
  const receipt = JSON.parse(String(e.storage.getRun(lease.run_id).finish_acceptance_json)) as {
    submission_id: string; owner: string; controller_generation: number; fence: number;
    payload_hash: string; accepted_seq: number;
  };
  assert.equal(receipt.submission_id, "fin-1");
  assert.equal(receipt.owner, "ctrl");
  assert.equal(receipt.fence, lease.fence);
  assert.equal(receipt.controller_generation, lease.controller_generation);
  assert.match(receipt.payload_hash, /^[0-9a-f]{64}$/);
  assert.ok(receipt.accepted_seq > 0);

  // Crash before finishRun: the run still looks live but its lease has lapsed.
  e.storage.store.db.prepare("UPDATE task_runs SET deadline_ms = ? WHERE id = ?").run(Date.now() - 1, lease.run_id);
  assert.equal(e.storage.recoverStaleRuns(id), 1);
  assert.equal(String(e.storage.getRun(lease.run_id).state), "finished");
  assert.equal(String(e.storage.getRun(lease.run_id).end_reason), "blocked");
  assert.equal(String(e.storage.list("steps", id)[0]!.status), "blocked");

  const eventsAfterFirst = e.storage.list("events", id).length;
  const revisionAfterFirst = Number(e.storage.list("steps", id)[0]!.revision);
  assert.equal(e.storage.recoverStaleRuns(id), 0);
  assert.equal(e.storage.list("events", id).length, eventsAfterFirst, "no duplicate application");
  assert.equal(Number(e.storage.list("steps", id)[0]!.revision), revisionAfterFirst);
  e.close();
});

test("AU-2: a stranded lease_expired receipt is recovered, not lost forever", () => {
  const e = boot("au2");
  const id = "au2";
  seedStep(e, id, "au2-fp");
  const c1 = ctrlFor(e, id);
  const claimed = e.storage.claimNextStep(id, c1, 1)!;
  const lease = leaseOf(id, claimed);
  acceptBlocked(e, lease, "stranded", "recovered after takeover");
  // Simulate the pre-fix take-over sweep: the run was revoked before the
  // accepted finish was applied, so it is no longer claimed/running.
  e.storage.store.db
    .prepare("UPDATE task_runs SET state = 'lease_expired', end_reason = 'controller_takeover', deadline_ms = 0 WHERE id = ?")
    .run(lease.run_id);
  e.storage.store.db
    .prepare("UPDATE steps SET status = 'deferred', last_failure = 'controller_takeover', active_run_id = NULL WHERE id = ?")
    .run(claimed.step_id);

  assert.equal(e.storage.recoverPendingFinishes(id), 1, "the stranded receipt is picked up");
  const run = e.storage.getRun(lease.run_id);
  assert.equal(String(run.state), "finished");
  assert.equal(String(run.end_reason), "blocked");
  assert.equal(String(e.storage.list("steps", id)[0]!.status), "blocked", "the accepted outcome repairs the deferred step");
  assert.equal(e.storage.recoverPendingFinishes(id), 0, "idempotent");
  e.close();
});

test("AU-3: with a successor run the old receipt is archived only", () => {
  const e = boot("au3");
  const id = "au3";
  seedStep(e, id, "au3-fp");
  const c1 = ctrlFor(e, id);
  const a = e.storage.claimNextStep(id, c1, 1)!;
  const leaseA = leaseOf(id, a);
  acceptBlocked(e, leaseA, "old-fin", "old conclusion");
  // Takeover + revocation, then B reclaims the same step.
  e.storage.store.db
    .prepare("UPDATE task_runs SET state = 'lease_expired', end_reason = 'controller_takeover' WHERE id = ?")
    .run(a.run_id);
  e.storage.store.db.prepare("UPDATE steps SET status = 'ready', active_run_id = NULL WHERE id = ?").run(a.step_id);
  const c2 = takeover(e, id);
  const b = e.storage.claimNextStep(id, c2, 1)!;
  assert.ok(b);
  assert.equal(b.step_id, a.step_id);
  const requestedBefore = e.storage.getCampaign(id).requested_seq;
  const stepRevisionBefore = Number(e.storage.list("steps", id)[0]!.revision);

  const applied = e.storage.applyAcceptedFinish(id, a.run_id, recovery(leaseA));
  assert.equal(applied.applied, true);
  assert.equal(applied.archived, true);

  const runA = e.storage.getRun(a.run_id);
  assert.equal(String(runA.state), "finished");
  assert.equal(String(runA.end_reason), "blocked", "the accepted outcome is archived on A");
  const step = e.storage.store.db.prepare("SELECT status, active_run_id FROM steps WHERE id = ?").get(a.step_id) as {
    status: string;
    active_run_id: string | null;
  };
  assert.equal(step.status, "running", "the successor's step is untouched");
  assert.equal(step.active_run_id, b.run_id);
  assert.equal(Number(e.storage.list("steps", id)[0]!.revision), stepRevisionBefore, "no step revision bump");
  const camp = e.storage.store.db.prepare("SELECT execute_run_id FROM campaigns WHERE id = ?").get(id) as { execute_run_id: string | null };
  assert.equal(camp.execute_run_id, b.run_id, "the successor owns the execute slot");
  assert.equal(e.storage.getCampaign(id).requested_seq, requestedBefore, "no re-plan requested from a superseded finish");
  const types = e.storage.list("events", id).map((r) => String(r.type));
  assert.ok(types.includes("run.finish_archived"));
  assert.equal(
    types.filter((t) => t === "run.finished").length,
    0,
    "an archived finish is not a conclusion event",
  );
  e.close();
});

test("AU-4: duplicate acceptance is idempotent across renewals; different content conflicts", () => {
  const e = boot("au4");
  const id = "au4";
  seedStep(e, id, "au4-fp");
  const c1 = ctrlFor(e, id);
  const claimed = e.storage.claimNextStep(id, c1, 1)!;
  const lease = leaseOf(id, claimed);
  acceptBlocked(e, lease, "dup-sub", "same");
  // A renewal moves the deadline; the payload hash must not change.
  const renewed = e.storage.heartbeatRun(c1, { run_id: lease.run_id, fence: lease.fence }, Date.now() + 120_000);
  assert.equal(renewed.renewed, true);
  const again = e.storage.submitRunOutcome({
    campaign_id: id,
    run_id: lease.run_id,
    fence: lease.fence,
    controller_generation: lease.controller_generation,
    submission_id: "dup-sub",
    payload: { disposition: "blocked", summary: "same", blocked_on: "blocked_by_test", evidence_refs: [] },
    observation_ids: [],
    fact_ids: [],
    finding_ids: [],
    source: "primary",
    authority: worker(lease),
  });
  assert.equal(again.accepted, true);
  assert.equal(again.duplicate, true);
  assert.equal(again.conflict, false, "a renewal never turns a duplicate into a conflict");

  const conflict = e.storage.submitRunOutcome({
    campaign_id: id,
    run_id: lease.run_id,
    fence: lease.fence,
    controller_generation: lease.controller_generation,
    submission_id: "different",
    payload: { disposition: "blocked", summary: "different content", blocked_on: "blocked_by_test", evidence_refs: [] },
    observation_ids: [],
    fact_ids: [],
    finding_ids: [],
    source: "primary",
    authority: worker(lease),
  });
  assert.equal(conflict.accepted, false);
  assert.equal(conflict.conflict, true);
  const stored = JSON.parse(String(e.storage.getRun(lease.run_id).finish_payload_json)) as { submission_id: string };
  assert.equal(stored.submission_id, "dup-sub", "the accepted finish is never overwritten");
  e.close();
});

test("AU-5: engine.runWorker applies an in-lease receipt even if the lease expires before settle", async () => {
  const e = boot("au5");
  const id = "au5";
  seedStep(e, id, "au5-fp");
  const c1 = ctrlFor(e, id);
  const claimed = e.storage.claimNextStep(id, c1, 1)!;
  const lease = leaseOf(id, claimed);
  acceptBlocked(e, lease, "engine-fin", "accepted inside the lease");
  const fake = {
    start: async () => {},
    settle: async () => {
      // The deadline lapses between reception and the engine's settle path.
      e.storage.store.db.prepare("UPDATE task_runs SET deadline_ms = ? WHERE id = ?").run(Date.now() - 1, lease.run_id);
      return outcome(lease, "blocked", "accepted inside the lease");
    },
    abort: () => {},
    modelGateway: null,
    toolGateway: null,
  };
  e.factory.create = (() => fake) as never;
  const result = await e.runWorker(lease);
  assert.equal(result.reason, "blocked");
  const run = e.storage.getRun(lease.run_id);
  assert.equal(String(run.state), "finished", "the accepted finish is not dropped at the deadline boundary");
  assert.equal(String(run.end_reason), "blocked");
  e.close();
});

test("AU-6: a receipt accepted before a takeover is applied idempotently afterwards", () => {
  const e = boot("au6");
  const id = "au6";
  seedStep(e, id, "au6-fp");
  const c1 = ctrlFor(e, id);
  const claimed = e.storage.claimNextStep(id, c1, 1)!;
  const lease = leaseOf(id, claimed);
  acceptBlocked(e, lease, "pre-takeover", "accepted before takeover");
  // The controller generation moves on while the run is still nominally live.
  takeover(e, id);
  const first = e.storage.applyAcceptedFinish(id, lease.run_id, recovery(lease));
  assert.equal(first.applied, true);
  assert.equal(first.archived, false);
  assert.equal(String(e.storage.getRun(lease.run_id).state), "finished");
  assert.equal(String(e.storage.list("steps", id)[0]!.status), "blocked");
  const second = e.storage.applyAcceptedFinish(id, lease.run_id, recovery(lease));
  assert.equal(second.applied, false, "idempotent");
  assert.equal(second.reason, "already_finished");
  assert.equal(e.storage.recoverPendingFinishes(id), 0);
  e.close();
});

test("P2-2: a forged fence or a lost worker cannot replay an accepted payload", () => {
  const e = boot("neg1");
  const id = "neg1";
  seedStep(e, id, "neg1-fp");
  const c1 = ctrlFor(e, id);
  const claimed = e.storage.claimNextStep(id, c1, 1)!;
  const lease = leaseOf(id, claimed);
  acceptBlocked(e, lease, "replay-sub", "original");
  const replay = (auth: WriteAuthority, fence: number): unknown =>
    e.storage.submitRunOutcome({
      campaign_id: id,
      run_id: lease.run_id,
      fence,
      controller_generation: lease.controller_generation,
      submission_id: "replay-sub",
      payload: { disposition: "blocked", summary: "original", blocked_on: "blocked_by_test", evidence_refs: [] },
      observation_ids: [],
      fact_ids: [],
      finding_ids: [],
      source: "primary",
      authority: auth,
    });
  // forged fence with the real worker authority
  assert.throws(
    () => replay(worker({ ...lease, fence: lease.fence + 1 }), lease.fence + 1),
    (err: unknown) => err instanceof DomainError && (err.code === "stale_fence" || err.code === "lease_lost"),
  );
  // lost worker (same payload) after takeover
  takeover(e, id);
  assert.throws(
    () => replay(worker(lease), lease.fence),
    (err: unknown) => err instanceof DomainError && err.code === "lease_lost",
  );
  // a new finish from the lost worker is refused too
  assert.throws(
    () => e.storage.submitRunOutcome({
      campaign_id: id,
      run_id: lease.run_id,
      fence: lease.fence,
      controller_generation: lease.controller_generation,
      submission_id: "new-sub",
      payload: { disposition: "blocked", summary: "new", blocked_on: "blocked_by_test", evidence_refs: [] },
      observation_ids: [],
      fact_ids: [],
      finding_ids: [],
      source: "primary",
      authority: worker(lease),
    }),
    (err: unknown) => err instanceof DomainError && err.code === "lease_lost",
  );
  // the accepted payload was never replaced and no duplicate was accepted
  assert.equal(JSON.parse(String(e.storage.getRun(lease.run_id).finish_payload_json)).submission_id, "replay-sub");
  assert.equal(String(e.storage.getRun(lease.run_id).state), "running");
  e.close();
});

test("P2-4: applyAcceptedFinish needs explicit recovery/controller authority and never applies legacy payloads", () => {
  const e = boot("neg2");
  const id = "neg2";
  seedStep(e, id, "neg2-fp");
  const c1 = ctrlFor(e, id);
  const claimed = e.storage.claimNextStep(id, c1, 1)!;
  const lease = leaseOf(id, claimed);
  acceptBlocked(e, lease, "legacy-sub", "legacy");
  // Simulate a pre-C11 row: payload persisted, no receipt snapshot.
  e.storage.store.db.prepare("UPDATE task_runs SET finish_acceptance_json = NULL WHERE id = ?").run(lease.run_id);
  assert.throws(
    () => e.storage.applyAcceptedFinish(id, lease.run_id, system()),
    (err: unknown) => err instanceof DomainError && err.code === "finish_apply_authority",
  );
  assert.throws(
    () => e.storage.applyAcceptedFinish(id, lease.run_id, worker(lease)),
    (err: unknown) => err instanceof DomainError && err.code === "finish_apply_authority",
  );
  assert.throws(
    () => e.storage.applyAcceptedFinish(id, lease.run_id, undefined as never),
    (err: unknown) => err instanceof DomainError && err.code === "finish_apply_authority",
  );
  const denied = e.storage.applyAcceptedFinish(id, lease.run_id, recovery(lease));
  assert.equal(denied.applied, false);
  assert.equal(denied.reason, "legacy_payload_requires_legacy_recovery");
  assert.equal(String(e.storage.getRun(lease.run_id).state), "running");
  // Only the explicit recovery sweep may consume the legacy payload.
  e.storage.store.db.prepare("UPDATE task_runs SET deadline_ms = 0 WHERE id = ?").run(lease.run_id);
  assert.equal(e.storage.recoverPendingFinishes(id), 1);
  assert.equal(String(e.storage.getRun(lease.run_id).state), "finished");
  assert.equal(String(e.storage.getRun(lease.run_id).end_reason), "blocked");
  e.close();
});

test("P2-5: a corrupt receipt fails closed and is never degraded into a legacy payload", () => {
  const e = boot("neg3");
  const id = "neg3";
  seedStep(e, id, "neg3-fp");
  const c1 = ctrlFor(e, id);
  const claimed = e.storage.claimNextStep(id, c1, 1)!;
  const lease = leaseOf(id, claimed);
  acceptBlocked(e, lease, "corrupt-sub", "accepted");
  e.storage.store.db.prepare("UPDATE task_runs SET finish_acceptance_json = ? WHERE id = ?").run("{not json", lease.run_id);

  const replay = e.storage.submitRunOutcome({
    campaign_id: id,
    run_id: lease.run_id,
    fence: lease.fence,
    controller_generation: lease.controller_generation,
    submission_id: "corrupt-sub",
    payload: { disposition: "blocked", summary: "accepted", blocked_on: "blocked_by_test", evidence_refs: [] },
    observation_ids: [],
    fact_ids: [],
    finding_ids: [],
    source: "primary",
    authority: worker(lease),
  });
  assert.equal(replay.accepted, false);
  assert.equal(replay.duplicate, false);
  assert.equal(replay.error, "finish_receipt_corrupt");

  const applied = e.storage.applyAcceptedFinish(id, lease.run_id, recovery(lease));
  assert.equal(applied.applied, false);
  assert.equal(applied.reason, "finish_receipt_corrupt");
  assert.equal(e.storage.recoverPendingFinishes(id), 0, "recovery refuses to fall back to legacy");
  assert.equal(e.storage.recoverPendingFinishes(id), 0);
  assert.equal(String(e.storage.getRun(lease.run_id).state), "running");
  const rejections = e.storage
    .list("events", id)
    .filter((row) => String(row.type) === "run.finish_acceptance_rejected");
  assert.equal(rejections.length, 1, "the integrity fault is audited exactly once");
  e.close();
});

test("AU08: corrupt receipt shapes fail closed without a legacy fallback", () => {
  const cases: {
    name: string;
    value: (receipt: Record<string, unknown>) => unknown;
    error: string;
  }[] = [
    { name: "non_object", value: () => null, error: "receipt_not_object" },
    { name: "array", value: () => [], error: "receipt_not_object" },
    { name: "fence_invalid", value: (r) => ({ ...r, fence: "1" }), error: "receipt_fence_invalid" },
    {
      name: "payload_hash_missing",
      value: (r) => {
        const x = { ...r };
        delete x.payload_hash;
        return x;
      },
      error: "receipt_payload_hash_missing",
    },
    {
      name: "submission_missing",
      value: (r) => {
        const x = { ...r };
        delete x.submission_id;
        return x;
      },
      error: "receipt_submission_missing",
    },
  ];
  for (const c of cases) {
    const id = `au08-${c.name}`;
    const { e, lease } = acceptedRun(id);
    try {
      writeReceipt(e, lease.run_id, c.value(receiptOf(e, lease.run_id)));
      const applied = e.storage.applyAcceptedFinish(id, lease.run_id, recovery(lease));
      assert.equal(applied.applied, false, c.name);
      assert.equal(applied.reason, "finish_receipt_corrupt", c.name);
      expectRejectedOnce(e, id, lease.run_id, `receipt_corrupt:${c.error}`);
    } finally {
      e.close();
    }
  }
});

test("AU10: receipt fence mismatch fails closed and is rejected once", () => {
  const id = "au10";
  const { e, lease } = acceptedRun(id);
  try {
    const receipt = receiptOf(e, lease.run_id);
    receipt.fence = Number(receipt.fence) + 1;
    writeReceipt(e, lease.run_id, receipt);
    const applied = e.storage.applyAcceptedFinish(id, lease.run_id, recovery(lease));
    assert.equal(applied.applied, false);
    assert.equal(applied.reason, "receipt_fence_mismatch");
    expectRejectedOnce(e, id, lease.run_id, "receipt_fence_mismatch");
  } finally {
    e.close();
  }
});

test("AU11: receipt controller generation null or mismatched fails closed", () => {
  // Null receipt generation.
  {
    const id = "au11-null";
    const { e, lease } = acceptedRun(id);
    try {
      const receipt = receiptOf(e, lease.run_id);
      receipt.controller_generation = null;
      writeReceipt(e, lease.run_id, receipt);
      const applied = e.storage.applyAcceptedFinish(id, lease.run_id, recovery(lease));
      assert.equal(applied.applied, false);
      assert.equal(applied.reason, "receipt_generation_missing");
      expectRejectedOnce(e, id, lease.run_id, "receipt_generation_missing");
    } finally {
      e.close();
    }
  }
  // Numeric mismatch.
  {
    const id = "au11-mismatch";
    const { e, lease } = acceptedRun(id);
    try {
      const receipt = receiptOf(e, lease.run_id);
      receipt.controller_generation = Number(receipt.controller_generation) + 1;
      writeReceipt(e, lease.run_id, receipt);
      const applied = e.storage.applyAcceptedFinish(id, lease.run_id, recovery(lease));
      assert.equal(applied.applied, false);
      assert.equal(applied.reason, "receipt_generation_mismatch");
      expectRejectedOnce(e, id, lease.run_id, "receipt_generation_mismatch");
    } finally {
      e.close();
    }
  }
  // A run row with a NULL generation is not a match either.
  {
    const id = "au11-run-null";
    const { e, lease } = acceptedRun(id);
    try {
      e.storage.store.db.prepare("UPDATE task_runs SET controller_generation = NULL WHERE id = ?").run(lease.run_id);
      const applied = e.storage.applyAcceptedFinish(id, lease.run_id, recovery(lease));
      assert.equal(applied.applied, false);
      assert.equal(applied.reason, "receipt_generation_missing");
      expectRejectedOnce(e, id, lease.run_id, "receipt_generation_missing");
    } finally {
      e.close();
    }
  }
});

test("AU12: receipt owner empty or mismatched fails closed", () => {
  // Empty receipt owner.
  {
    const id = "au12-empty";
    const { e, lease } = acceptedRun(id);
    try {
      const receipt = receiptOf(e, lease.run_id);
      receipt.owner = "";
      writeReceipt(e, lease.run_id, receipt);
      const applied = e.storage.applyAcceptedFinish(id, lease.run_id, recovery(lease));
      assert.equal(applied.applied, false);
      assert.equal(applied.reason, "receipt_owner_missing");
      expectRejectedOnce(e, id, lease.run_id, "receipt_owner_missing");
    } finally {
      e.close();
    }
  }
  // Non-empty mismatch.
  {
    const id = "au12-mismatch";
    const { e, lease } = acceptedRun(id);
    try {
      const receipt = receiptOf(e, lease.run_id);
      receipt.owner = "other-owner";
      writeReceipt(e, lease.run_id, receipt);
      const applied = e.storage.applyAcceptedFinish(id, lease.run_id, recovery(lease));
      assert.equal(applied.applied, false);
      assert.equal(applied.reason, "receipt_owner_mismatch");
      expectRejectedOnce(e, id, lease.run_id, "receipt_owner_mismatch");
    } finally {
      e.close();
    }
  }
  // Empty run owner is not a match either.
  {
    const id = "au12-run-empty";
    const { e, lease } = acceptedRun(id);
    try {
      e.storage.store.db.prepare("UPDATE task_runs SET lease_owner = '' WHERE id = ?").run(lease.run_id);
      const applied = e.storage.applyAcceptedFinish(id, lease.run_id, recovery(lease));
      assert.equal(applied.applied, false);
      assert.equal(applied.reason, "receipt_owner_missing");
      expectRejectedOnce(e, id, lease.run_id, "receipt_owner_missing");
    } finally {
      e.close();
    }
  }
});

test("AU13: receipt submission id or payload hash mismatch fails closed", () => {
  // Receipt submission differs from task_runs.finish_submission_id.
  {
    const id = "au13-submission";
    const { e, lease } = acceptedRun(id);
    try {
      const receipt = receiptOf(e, lease.run_id);
      receipt.submission_id = "another-submission";
      writeReceipt(e, lease.run_id, receipt);
      const applied = e.storage.applyAcceptedFinish(id, lease.run_id, recovery(lease));
      assert.equal(applied.applied, false);
      assert.equal(applied.reason, "receipt_submission_mismatch");
      expectRejectedOnce(e, id, lease.run_id, "receipt_submission_mismatch");
    } finally {
      e.close();
    }
  }
  // The row side differs as well.
  {
    const id = "au13-row-submission";
    const { e, lease } = acceptedRun(id);
    try {
      e.storage.store.db.prepare("UPDATE task_runs SET finish_submission_id = 'row-other' WHERE id = ?").run(lease.run_id);
      const applied = e.storage.applyAcceptedFinish(id, lease.run_id, recovery(lease));
      assert.equal(applied.applied, false);
      assert.equal(applied.reason, "receipt_submission_mismatch");
      expectRejectedOnce(e, id, lease.run_id, "receipt_submission_mismatch");
    } finally {
      e.close();
    }
  }
  // Payload hash differs from the stored canonical payload.
  {
    const id = "au13-hash";
    const { e, lease } = acceptedRun(id);
    try {
      const receipt = receiptOf(e, lease.run_id);
      receipt.payload_hash = "0".repeat(64);
      writeReceipt(e, lease.run_id, receipt);
      const applied = e.storage.applyAcceptedFinish(id, lease.run_id, recovery(lease));
      assert.equal(applied.applied, false);
      assert.equal(applied.reason, "receipt_payload_hash_mismatch");
      expectRejectedOnce(e, id, lease.run_id, "receipt_payload_hash_mismatch");
    } finally {
      e.close();
    }
  }
});

test("P2-6: a recovery_pending step stays conservatively parked; only takeover parks are repaired", () => {
  const e = boot("neg4");
  const id = "neg4";
  seedStep(e, id, "neg4-fp");
  const c1 = ctrlFor(e, id);
  const claimed = e.storage.claimNextStep(id, c1, 1)!;
  const lease = leaseOf(id, claimed);
  acceptBlocked(e, lease, "parked-sub", "accepted");
  e.storage.store.db
    .prepare("UPDATE task_runs SET state = 'lease_expired', end_reason = 'controller_takeover', deadline_ms = 0 WHERE id = ?")
    .run(lease.run_id);
  e.storage.store.db
    .prepare("UPDATE steps SET status = 'deferred', last_failure = 'recovery_pending', active_run_id = NULL WHERE id = ?")
    .run(claimed.step_id);
  const requestedBefore = e.storage.getCampaign(id).requested_seq;
  assert.equal(e.storage.recoverPendingFinishes(id), 1);
  const run = e.storage.getRun(lease.run_id);
  assert.equal(String(run.state), "finished");
  const step = e.storage.store.db.prepare("SELECT status, last_failure FROM steps WHERE id = ?").get(claimed.step_id) as {
    status: string;
    last_failure: string;
  };
  assert.equal(step.status, "deferred", "unknown external effects keep the step parked");
  assert.equal(step.last_failure, "recovery_pending");
  assert.equal(e.storage.getCampaign(id).requested_seq, requestedBefore, "no re-plan from a conservative park");
  const types = e.storage.list("events", id).map((row) => String(row.type));
  assert.ok(types.includes("run.finish_archived"));
  assert.equal(types.filter((t) => t === "run.finished").length, 0);
  e.close();
});

test("P2-7: decide archives emit run.finish_archived; new events are registered", () => {
  assert.ok((EVENT_TYPES as readonly string[]).includes("run.finish_archived"));
  assert.ok((EVENT_TYPES as readonly string[]).includes("run.finish_acceptance_rejected"));
  const e = boot("neg5");
  const id = "neg5";
  const c1 = ctrlFor(e, id);
  const a = e.storage.claimDecide(id, c1)!;
  assert.ok(a);
  const leaseA: RunLease = {
    run_id: a.run_id,
    campaign_id: id,
    step_id: null,
    mode: "decide",
    kind: "decide",
    attempt_no: 1,
    fence: a.fence,
    cancel_epoch: 0,
    deadline_ms: Date.now() + 60_000,
    lease_owner: c1.owner,
    controller_generation: a.controller_generation,
    continuation_of: null,
  };
  const submitted = e.storage.submitRunOutcome({
    campaign_id: id,
    run_id: a.run_id,
    fence: a.fence,
    controller_generation: a.controller_generation,
    submission_id: "decide-fin",
    payload: { disposition: "blocked", summary: "decide parked", blocked_on: "blocked_by_test", evidence_refs: [] },
    observation_ids: [],
    fact_ids: [],
    finding_ids: [],
    source: "primary",
    authority: worker(leaseA),
  });
  assert.equal(submitted.accepted, true);
  // A successor decide exists: the old conclusion may only be archived.
  e.storage.store.db.prepare("UPDATE campaigns SET decide_lock_owner = NULL WHERE id = ?").run(id);
  const b = e.storage.claimDecide(id, c1);
  assert.ok(b);
  assert.notEqual(b.run_id, a.run_id);
  const applied = e.storage.applyAcceptedFinish(id, a.run_id, recovery(leaseA));
  assert.equal(applied.applied, true);
  assert.equal(applied.archived, true);
  assert.equal(String(e.storage.getRun(a.run_id).state), "finished");
  const types = e.storage.list("events", id).map((row) => String(row.type));
  assert.ok(types.includes("run.finish_archived"));
  assert.equal(types.filter((t) => t === "run.finished").length, 0);
  const lock = e.storage.store.db.prepare("SELECT decide_lock_owner FROM campaigns WHERE id = ?").get(id) as {
    decide_lock_owner: string | null;
  };
  assert.equal(lock.decide_lock_owner, c1.owner, "the successor's decide lock is untouched");
  e.close();
});

test("P2-8: ModelGateway refuses a run with a NULL controller generation", async () => {
  const e = boot("neg6");
  const id = "neg6";
  const run = e.storage.claimDecideAsOwner(id, "ctrl")!;
  e.storage.store.db.prepare("UPDATE task_runs SET controller_generation = NULL WHERE id = ?").run(run.run_id);
  const lease: RunLease = {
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
  };
  let sends = 0;
  const mg = new ModelGateway(
    e.storage,
    e.budget,
    new InvocationBook(e.storage),
    (() => {
      sends += 1;
      return createTextStream(SCRIPTED_MODEL, "nope");
    }) as never,
    lease,
    "m",
    "p",
    16,
  );
  const stream = await Promise.resolve(
    mg.stream(SCRIPTED_MODEL, { systemPrompt: "s", messages: [{ role: "user", content: "x", timestamp: Date.now() }] }),
  );
  const result = (await stream.result()) as { stopReason?: string; errorMessage?: string | null };
  assert.equal(result.stopReason, "error");
  assert.match(String(result.errorMessage), /controller_lost/);
  assert.equal(sends, 0, "the provider was never called");
  e.close();
});

test("P2-3: batch inner writes inherit authority; CLI seeding declares system authority", () => {
  const e = boot("neg7");
  const id = "neg7";
  const decide = e.storage.claimDecideAsOwner(id, "t")!;
  const result = e.storage.applyProposalBatch({
    campaign_id: id,
    producer_id: decide.run_id,
    submission_id: "inner-batch",
    run_id: decide.run_id,
    operations: [{ op: "propose_step", question: "inner write", kind: "explore", methodFamily: "generic" }],
    authority: system("batch_seed"),
  });
  assert.equal(result.status, "ok");
  assert.equal(e.storage.list("steps", id).length, 1, "the inner propose_step kept the explicit system authority");
  e.close();

  const e2 = boot("neg8");
  seedChallengeStep(e2.storage, "neg8", { question: "seeded", method_family: "http-probe", fingerprint: "neg8-fp" });
  const steps = e2.storage.list("steps", "neg8");
  assert.equal(steps.length, 1);
  assert.equal(String(steps[0]!.question), "seeded");
  e2.close();
});

test("P2-1: a setup failure after scope creation still disposes the scope", async () => {
  const e = boot("neg9");
  const id = "neg9";
  seedStep(e, id, "neg9-fp");
  const c1 = ctrlFor(e, id);
  const claimed = e.storage.claimNextStep(id, c1, 1)!;
  const lease = leaseOf(id, claimed);
  const sessions: (string | undefined)[] = [];
  (e.kali as unknown as { closePlaywrightSession: (opts: { runId?: string }) => void }).closePlaywrightSession = (opts) => {
    sessions.push(opts.runId);
  };
  const original = e.storage.getCampaign.bind(e.storage);
  let failed = false;
  (e.storage as unknown as { getCampaign: (cid: string) => unknown }).getCampaign = (cid: string) => {
    if (!failed) {
      failed = true;
      throw new Error("campaign read blew up during setup");
    }
    return original(cid);
  };
  const internals = e as unknown as {
    activeWorkers: Map<string, unknown>;
    runScopes: Map<string, unknown>;
  };
  await assert.rejects(e.runWorker(lease), /campaign read blew up during setup/);
  (e.storage as unknown as { getCampaign: (cid: string) => unknown }).getCampaign = original;
  assert.equal(internals.activeWorkers.size, 0);
  assert.equal(internals.runScopes.size, 0);
  assert.deepEqual(sessions, [lease.run_id], "the browser session is still closed");
  e.close();
});

test("SC-1: RunScope dispose is idempotent and one failing cleanup cannot block another", () => {
  const scope = new RunScope();
  let cleanups = 0;
  scope.defer(() => {
    throw new Error("broken cleanup");
  });
  scope.defer(() => {
    cleanups += 1;
  });
  const first = scope.dispose();
  assert.equal(first.errors.length, 1);
  assert.equal(cleanups, 1);
  assert.equal(first.disposed, 2);
  const second = scope.dispose();
  assert.equal(second, first, "the same report is returned; nothing runs twice");
  assert.equal(cleanups, 1);
  assert.equal(scope.disposed, true);
});

test("SC-2: abort is idempotent and onAbort runs once", () => {
  const scope = new RunScope();
  let aborts = 0;
  scope.onAbort(() => {
    aborts += 1;
  });
  scope.abort("first");
  scope.abort("second");
  assert.equal(aborts, 1);
  assert.equal(scope.aborted, true);
  assert.equal(scope.reason, "first", "the first abort reason wins");
  scope.dispose();
  assert.equal(aborts, 1);
});

test("SC-3: scope timers stop on dispose; the lease watcher stops polling after abort", async () => {
  const scope = new RunScope();
  let ticks = 0;
  scope.interval(() => {
    ticks += 1;
  }, 2);
  await new Promise((r) => setTimeout(r, 12));
  scope.dispose();
  const after = ticks;
  await new Promise((r) => setTimeout(r, 12));
  assert.equal(ticks, after, "no interval fires after dispose");

  let polls = 0;
  const storage = {
    getRun: () => {
      polls += 1;
      return { deadline_ms: Date.now() - 1 };
    },
  };
  const watch = leaseWatchSignal(storage, "run_x", 2);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(watch.aborted, true);
  assert.ok(polls <= 2, `polling stops after abort (polls=${polls})`);
  watch.dispose();
  watch.dispose();
  watch.stop();
  assert.equal(watch.aborted, true);
});

test("SC-4: engine.runWorker always clears the active registry and the browser session", async () => {
  const e = boot("sc4");
  const id = "sc4";
  seedStep(e, id, "sc4-fp");
  const c1 = ctrlFor(e, id);
  const claimed = e.storage.claimNextStep(id, c1, 1)!;
  const lease = leaseOf(id, claimed);
  const sessions: (string | undefined)[] = [];
  (e.kali as unknown as { closePlaywrightSession: (opts: { runId?: string }) => void }).closePlaywrightSession = (opts) => {
    sessions.push(opts.runId);
  };
  const internals = e as unknown as {
    activeWorkers: Map<string, unknown>;
    runScopes: Map<string, unknown>;
  };
  const fake = {
    start: async () => {},
    settle: async () => outcome(lease, "blocked", "ok"),
    abort: () => {},
    modelGateway: null,
    toolGateway: null,
  };
  e.factory.create = (() => fake) as never;
  await e.runWorker(lease);
  assert.deepEqual(sessions, [lease.run_id], "session closed on the success path");
  assert.equal(internals.activeWorkers.size, 0);
  assert.equal(internals.runScopes.size, 0);

  // Failure path: a rejected settle still runs the scope cleanups.
  seedStep(e, id, "sc4b-fp");
  const claimed2 = e.storage.claimNextStep(id, c1, 1)!;
  assert.ok(claimed2, "a second slot exists only if capacity allows");
  const lease2 = leaseOf(id, claimed2);
  const failing = {
    start: async () => {},
    settle: () => Promise.reject(new Error("worker blew up")),
    abort: () => {},
    modelGateway: null,
    toolGateway: null,
  };
  e.factory.create = (() => failing) as never;
  await assert.rejects(e.runWorker(lease2), /worker blew up/);
  assert.ok(sessions.includes(lease2.run_id), "session closed on the exception path");
  assert.equal(internals.activeWorkers.size, 0);
  assert.equal(internals.runScopes.size, 0);
  e.close();
});
