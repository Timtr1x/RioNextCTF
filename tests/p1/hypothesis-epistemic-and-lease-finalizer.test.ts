/**
 * Regression coverage for the Target-4 post-mortem fixes:
 *  - structured, falsifiable hypotheses atomically linked to verify steps
 *  - proposal failures / immediately-blocked steps surface as warnings, never silently
 *  - Decide sees an epistemic audit; Execute sees the verification target criteria
 *  - a confirmed verdict unblocks dependent steps; derived claims never dispute observations
 *  - Finalizer classification reads the live DB lease deadline, not the stale claim snapshot
 *  - CLI --workers >= 2 defaults concurrent_decide on (opt-out still wins)
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { makeRuntimeConfig } from "../../src/contracts/config.ts";
import { buildContextPack } from "../../src/context/builder.ts";
import { buildModelGraphView } from "../../src/context/model-view.ts";
import { Engine, openEngine } from "../../src/controller/engine.ts";
import type { CampaignSpec, RunLease, TaskOutcome } from "../../src/domain/types.ts";
import { loadDemoSpec } from "../../src/eval/helpers.ts";
import { ProviderCatalog } from "../../src/provider/catalog.ts";
import type { PiWorker } from "../../src/runtime/pi/factory.ts";
import type { TurnChooser } from "../../src/runtime/pi/scripted-stream.ts";

function tmp(prefix = "rn-epi-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function boot(id: string, specOverrides?: (spec: CampaignSpec) => void): Engine {
  const e = new Engine(makeRuntimeConfig(tmp()), { silent: true, maxCycles: 1 });
  const spec = loadDemoSpec(id);
  specOverrides?.(spec);
  e.createCampaign(spec);
  e.storage.setCampaignState(id, "active", { kind: "user", id: "t" });
  return e;
}

function seedEvidence(e: Engine, campaignId: string, runId: string): string {
  const o = e.storage.recordObservation({
    campaign_id: campaignId,
    producer_id: "t",
    submission_id: `obs-${runId}-${Math.random().toString(16).slice(2)}`,
    run_id: runId,
    attempt_id: runId,
    subject: "evidence",
    body: { note: "raw evidence" },
    artifact_refs: [],
    conditions: {},
    env_rev: "env-1",
  });
  return o.canonical_ids.observation_id!;
}

function runOutcome(runId: string): TaskOutcome {
  return {
    run_id: runId,
    step_id: null,
    mode: "decide",
    reason: "resolved",
    summary: "done",
    observation_ids: [],
    fact_ids: [],
    finding_ids: [],
    blocked_on: null,
    reopen_rule: null,
    finish_requested: true,
    protocol_error: null,
  };
}

function leaseForClaim(
  e: Engine,
  campaignId: string,
  claimed: { run_id: string; step_id: string; fence: number; controller_generation: number; kind: RunLease["kind"]; attempt_no: number },
  mode: "execute" | "decide",
  deadlineMs: number,
): RunLease {
  return {
    run_id: claimed.run_id,
    campaign_id: campaignId,
    step_id: mode === "execute" ? claimed.step_id : null,
    mode,
    kind: claimed.kind,
    attempt_no: claimed.attempt_no,
    fence: claimed.fence,
    cancel_epoch: e.storage.getCampaign(campaignId).cancel_epoch,
    deadline_ms: deadlineMs,
    lease_owner: "t",
    controller_generation: claimed.controller_generation,
    continuation_of: null,
  };
}

const TEST_SPEC = {
  target_surface: "POST /upload (.php) then GET /testfile.txt within the 1.4s processing window",
  confirm_if: "GET /testfile.txt executes the uploaded PHP (marker output)",
  falsify_if: "GET /testfile.txt returns 404 or the static upload after the window",
};

test("H01: structured propose_hypothesis + verify_method atomically creates a linked verify step with propagated criteria", () => {
  const e = boot("h01");
  try {
    const decide = e.storage.claimDecideAsOwner("h01", "t")!;
    const obs = seedEvidence(e, "h01", decide.run_id);
    const res = e.storage.applyProposalBatch({
      campaign_id: "h01",
      producer_id: decide.run_id,
      submission_id: "h01-batch",
      run_id: decide.run_id,
      operations: [
        {
          op: "propose_hypothesis",
          proposition: "the upload race exposes the .php file at /testfile.txt during processing",
          support_refs: [obs],
          fact_key: "race_window",
          ...TEST_SPEC,
          verify_method: "race-condition",
        },
      ],
    });
    assert.equal(res.status, "ok");
    const factId = res.canonical_ids.fact_id;
    assert.ok(factId, `expected fact_id in canonical_ids, got ${JSON.stringify(res.canonical_ids)}`);
    assert.equal(res.extra?.warnings, undefined, "a fully-specified hypothesis must not warn");

    const fact = e.storage.list("facts", "h01").find((f) => f.id === factId)!;
    assert.equal(fact.fact_key, "race_window");
    assert.equal(fact.epistemic_status, "proposed", "derived hypothesis stays proposed until verified");
    assert.equal(fact.source_grade, "derived");

    // Model-facing projection exposes the key + falsification criteria.
    const view = buildModelGraphView(e.storage, "h01", { softBudget: 1_000_000 });
    const modelFact = view.facts.find((f) => f.id === factId)!;
    assert.equal(modelFact.fact_key, "race_window");
    assert.deepEqual(modelFact.test_criteria, TEST_SPEC);

    // The atomic verify step carries the exact surface / criteria for Execute.
    const verifyStep = e.storage.list("steps", "h01").find((s) => s.kind === "verify")!;
    assert.ok(verifyStep, "verify_method must schedule a verify step in the same batch");
    assert.equal(verifyStep.priority, 10);
    assert.equal(verifyStep.status, "ready");
    assert.match(String(verifyStep.question), /testfile\.txt/);
    assert.match(String(verifyStep.question), /Confirm iff:/);
    const expected = JSON.parse(String(verifyStep.expected_observations_json)) as string[];
    assert.ok(expected.some((x) => x.startsWith("surface: POST /upload")), JSON.stringify(expected));
    assert.ok(expected.some((x) => x.startsWith("confirm_if:")), JSON.stringify(expected));

    // Execute's current_step embeds the verification target + criteria.
    e.storage.finishRun("h01", decide.run_id, runOutcome(decide.run_id));
    const claimed = e.storage.claimNextStepAsOwner("h01", "t", 1)!;
    assert.equal(claimed.step_id, verifyStep.id);
    const lease = leaseForClaim(e, "h01", claimed, "execute", Date.now() + 60_000);
    const pack = buildContextPack(e.storage, lease);
    const current = (pack.user_payload as { current_step: { verification_target?: { id: string; test_criteria?: unknown } } }).current_step;
    assert.equal(current.verification_target?.id, factId);
    assert.deepEqual(current.verification_target?.test_criteria, TEST_SPEC);
  } finally {
    e.close();
  }
});

test("H02: a rejected propose_hypothesis returns its exact missing refs as a warning, never silently dropped", () => {
  const e = boot("h02");
  try {
    const decide = e.storage.claimDecideAsOwner("h02", "t")!;
    const res = e.storage.applyProposalBatch({
      campaign_id: "h02",
      producer_id: decide.run_id,
      submission_id: "h02-batch",
      run_id: decide.run_id,
      operations: [
        {
          op: "propose_hypothesis",
          proposition: "race window exists",
          // The Target-4 failure: a typo'd ref (art_ vs obs_) was silently swallowed.
          support_refs: ["obs_905bfea7_typo"],
          ...TEST_SPEC,
        },
      ],
    });
    assert.equal(res.status, "ok", "the batch itself still commits; the failure is reported, not hidden");
    const warnings = (res.extra?.warnings ?? []) as Array<Record<string, unknown>>;
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0]!.op, "propose_hypothesis");
    assert.equal(warnings[0]!.status, "rejected");
    assert.deepEqual(warnings[0]!.missing_refs, ["obs_905bfea7_typo"]);
    assert.equal(e.storage.list("facts", "h02").length, 0, "no fact is minted from missing evidence");
  } finally {
    e.close();
  }
});

test("H03: an immediately-blocked step warns with missing keys, and Decide's epistemic audit surfaces it plus unverified hypotheses", () => {
  const e = boot("h03");
  try {
    const decide = e.storage.claimDecideAsOwner("h03", "t")!;
    const obs = seedEvidence(e, "h03", decide.run_id);
    const res = e.storage.applyProposalBatch({
      campaign_id: "h03",
      producer_id: decide.run_id,
      submission_id: "h03-batch",
      run_id: decide.run_id,
      operations: [
        {
          op: "propose_hypothesis",
          proposition: "race window exists",
          support_refs: [obs],
          fact_key: "race_window",
          ...TEST_SPEC,
        },
        {
          op: "propose_step",
          question: "exploit the race once the target is reachable",
          kind: "explore",
          methodFamily: "race-condition",
          // Invented precondition key: no such fact exists, so this step is dead on arrival.
          preconditions: { op: "atom", key: "target_reachable" },
        },
      ],
    });
    const warnings = (res.extra?.warnings ?? []) as Array<Record<string, unknown>>;
    const blockedWarn = warnings.find((w) => w.status === "blocked");
    assert.ok(blockedWarn, `expected a blocked-step warning, got ${JSON.stringify(warnings)}`);
    assert.deepEqual(blockedWarn!.missing_precondition_keys, ["target_reachable"]);
    assert.deepEqual(blockedWarn!.available_fact_keys, []);

    const stepId = String(blockedWarn!.step_id);
    const step = e.storage.list("steps", "h03").find((s) => s.id === stepId)!;
    assert.equal(step.status, "blocked");
    assert.equal(step.blocked_reason, "unknown_precondition");

    const view = buildModelGraphView(e.storage, "h03", { softBudget: 1_000_000 });
    assert.equal(view.steps.find((s) => s.id === stepId)?.blocked_reason, "unknown_precondition");

    const lease: RunLease = {
      run_id: decide.run_id,
      campaign_id: "h03",
      step_id: null,
      mode: "decide",
      kind: "decide",
      attempt_no: 1,
      fence: decide.fence,
      cancel_epoch: e.storage.getCampaign("h03").cancel_epoch,
      deadline_ms: Date.now() + 60_000,
      lease_owner: "t",
      controller_generation: decide.controller_generation,
      continuation_of: null,
    };
    const pack = buildContextPack(e.storage, lease);
    const audit = (pack.user_payload as { epistemic_audit?: Record<string, unknown> }).epistemic_audit;
    assert.ok(audit, "decide context must carry the epistemic audit when hypotheses/blocked steps are open");
    const unverified = audit!.unverified_hypotheses as Array<{ fact_id: string; has_active_verify_step: boolean; test_criteria?: unknown }>;
    assert.equal(unverified.length, 1);
    assert.equal(unverified[0]!.has_active_verify_step, false);
    assert.deepEqual(unverified[0]!.test_criteria, TEST_SPEC);
    const blocked = audit!.blocked_steps as Array<{ step_id: string; blocked_reason: string; missing_precondition_keys?: string[] }>;
    assert.equal(blocked.length, 1);
    assert.equal(blocked[0]!.step_id, stepId);
    assert.deepEqual(blocked[0]!.missing_precondition_keys, ["target_reachable"]);
  } finally {
    e.close();
  }
});

function runVerdictScenario(id: string, verdict: "confirmed" | "refuted"): Engine {
  const e = boot(id, (spec) => {
    spec.verification_policy = { require_independent_verify: false, oracle_id: "none" };
  });
  const decide = e.storage.claimDecideAsOwner(id, "t")!;
  const obs = seedEvidence(e, id, decide.run_id);
  const hyp = e.storage.submitFact({
    campaign_id: id,
    producer_id: "t",
    submission_id: `hyp-${id}`,
    run_id: decide.run_id,
    proposition: "race window is exploitable",
    fact_key: "race_window",
    support_refs: [obs],
    conditions: { ...TEST_SPEC },
    source_grade: "derived",
  });
  const hypId = hyp.canonical_ids.fact_id!;
  const root = String(e.storage.list("goals", id)[0]!.id);
  const dependent = e.storage.proposeStepDirect({
    campaign_id: id,
    producer_id: "t",
    submission_id: `dep-${id}`,
    run_id: decide.run_id,
    question: "exploit the verified race",
    kind: "explore",
    goal_refs: [root],
    preconditions: { op: "atom", fact_id: hypId },
    method_family: "race-condition",
    expected_observations: [],
    completion_criteria: "observe",
    fingerprint: `dep-fp-${id}`,
    reopen_rule: { kind: "always" },
    request_review: false,
  });
  const depStepId = dependent.canonical_ids.step_id!;
  assert.equal(e.storage.list("steps", id).find((s) => s.id === depStepId)?.status, "blocked", "dependent waits on the unverified hypothesis");

  e.storage.applyProposalBatch({
    campaign_id: id,
    producer_id: decide.run_id,
    submission_id: `ver-${id}`,
    run_id: decide.run_id,
    operations: [{ op: "request_verification", finding_or_fact_id: hypId, method: "race-condition" }],
  });
  e.storage.finishRun(id, decide.run_id, runOutcome(decide.run_id));
  const run = e.storage.claimNextStepAsOwner(id, "t", 1)!;
  assert.equal(run.kind, "verify");
  const fresh = seedEvidence(e, id, run.run_id);
  const submitted = e.storage.submitRunOutcome({
    campaign_id: id,
    run_id: run.run_id,
    fence: run.fence,
    submission_id: `fin-${run.run_id}`,
    payload: {
      disposition: "resolved",
      summary: `verdict ${verdict}`,
      evidence_refs: [fresh],
      verification_result: { target_id: hypId, verdict, evidence_refs: [fresh], rationale: "direct race test" },
    } as never,
    observation_ids: [],
    fact_ids: [],
    finding_ids: [],
    source: "primary",
  });
  assert.equal(submitted.accepted, true, `verify finish rejected: ${submitted.error ?? ""}`);
  e.storage.finishRun(id, run.run_id, runOutcome(run.run_id));

  const fact = e.storage.list("facts", id).find((f) => f.id === hypId)!;
  const dep = e.storage.list("steps", id).find((s) => s.id === depStepId)!;
  if (verdict === "confirmed") {
    assert.equal(fact.epistemic_status, "accepted");
    assert.equal(fact.source_grade, "verified");
    // No manual recomputeStepReadiness call: the verdict path itself must unblock.
    assert.equal(dep.status, "ready", "confirmed verdict unblocks the dependent step immediately");
  } else {
    assert.equal(fact.epistemic_status, "disputed");
    assert.equal(dep.status, "blocked", "refuted hypothesis keeps the dependent step blocked");
  }
  return e;
}

test("H04: a confirmed fact verdict unblocks its dependent step immediately; a refuted verdict disputes the hypothesis", () => {
  const confirmed = runVerdictScenario("h04a", "confirmed");
  confirmed.close();
  const refuted = runVerdictScenario("h04b", "refuted");
  refuted.close();
});

test("H05: a derived hypothesis never disputes an accepted observed fact", () => {
  const e = boot("h05", (spec) => {
    spec.verification_policy = { require_independent_verify: false, oracle_id: "none" };
  });
  try {
    const run = e.storage.claimDecideAsOwner("h05", "t")!;
    const obs = seedEvidence(e, "h05", run.run_id);
    const observed = e.storage.submitFact({
      campaign_id: "h05",
      producer_id: "t",
      submission_id: "h05-observed",
      run_id: run.run_id,
      proposition: "GET /testfile.txt returns the uploaded content",
      fact_key: "testfile_state",
      support_refs: [obs],
      conditions: {},
      source_grade: "observed",
    });
    const observedId = observed.canonical_ids.fact_id!;
    assert.equal(e.storage.list("facts", "h05").find((f) => f.id === observedId)?.epistemic_status, "accepted");

    const derived = e.storage.submitFact({
      campaign_id: "h05",
      producer_id: "t",
      submission_id: "h05-derived",
      run_id: run.run_id,
      proposition: "GET /testfile.txt returns 404",
      fact_key: "testfile_state",
      support_refs: [obs],
      conditions: {},
      source_grade: "derived",
    });
    const facts = e.storage.list("facts", "h05");
    assert.equal(facts.find((f) => f.id === observedId)?.epistemic_status, "accepted", "unverified inference must not dispute direct observation");
    assert.equal(facts.find((f) => f.id === derived.canonical_ids.fact_id)?.epistemic_status, "proposed");
  } finally {
    e.close();
  }
});

async function runDirectWorker(id: string, expiredDb: boolean): Promise<{ e: Engine; outcome: TaskOutcome; worker: PiWorker; runId: string }> {
  const cfg = makeRuntimeConfig(tmp("rn-lease-"));
  cfg.max_execute_turns_per_run = 1; // first primary turn hits the turn cap
  let engine!: Engine;
  const chooseExecute: TurnChooser = (ctx) => {
    const toolNames = (ctx.tools ?? []).map((t) => t.name);
    if (toolNames.length === 1 && toolNames[0] === "finish_step") {
      return {
        type: "tool_calls",
        calls: [
          {
            name: "finish_step",
            arguments: {
              disposition: "deferred",
              summary: "finalizer preserved the primary work",
              next_action: "continue the race test",
              reopen_rule: { kind: "never" },
            },
          },
        ],
      };
    }
    if (expiredDb) {
      // The live lease lapses mid-run (no heartbeat renewal in this direct drive).
      engine.storage.store.db
        .prepare("UPDATE task_runs SET deadline_ms = ? WHERE campaign_id = ? AND mode = 'execute'")
        .run(Date.now() - 1_000, id);
    }
    return { type: "text", text: "primary stops without finish_step" };
  };
  engine = new Engine(cfg, { silent: true, maxCycles: 1, chooseExecute });
  engine.createCampaign(loadDemoSpec(id));
  engine.storage.setCampaignState(id, "active", { kind: "user", id: "t" });
  const root = String(engine.storage.list("goals", id)[0]!.id);
  engine.storage.proposeStepDirect({
    campaign_id: id,
    producer_id: "t",
    submission_id: `seed-${id}`,
    question: "probe the upload window",
    kind: "explore",
    goal_refs: [root],
    preconditions: { op: "all", of: [] },
    method_family: "race-condition",
    expected_observations: [],
    completion_criteria: "observe",
    fingerprint: `fp-${id}`,
    reopen_rule: { kind: "never" },
    request_review: false,
  });
  const claimed = engine.storage.claimNextStepAsOwner(id, "t", 1)!;
  // Stale snapshot for the renewed case (claim-time deadline already past);
  // a fresh-looking snapshot for the expired case (DB lapses during the run).
  const lease = leaseForClaim(engine, id, claimed, "execute", expiredDb ? Date.now() + 300_000 : Date.now() - 60_000);
  if (!expiredDb) {
    engine.storage.store.db.prepare("UPDATE task_runs SET deadline_ms = ? WHERE id = ?").run(Date.now() + 300_000, claimed.run_id);
  }
  const pack = buildContextPack(engine.storage, lease);
  const worker = engine.factory.create("execute", claimed.run_id) as unknown as PiWorker;
  await worker.start(lease, pack, new AbortController().signal);
  const outcome = await worker.settle();
  return { e: engine, outcome, worker, runId: claimed.run_id };
}

test("H06: turn_cap with a stale lease snapshot but a renewed DB deadline still runs the Finalizer", async () => {
  const { e, outcome, worker, runId } = await runDirectWorker("h06", false);
  try {
    assert.equal(worker.primaryStop, "turn_cap", "stale snapshot must not misclassify turn_cap as deadline");
    assert.equal(outcome.reason, "deferred", "the Finalizer's finish_step is the run outcome");
    assert.match(outcome.summary, /finalizer preserved/);
    assert.equal(Number(e.storage.getRun(runId).finalize_attempted), 1);
    assert.equal(e.storage.list("events", "h06").filter((ev) => ev.type === "run.finalization_started").length, 1);
  } finally {
    e.close();
  }
});

test("H07: a genuinely expired DB deadline classifies as deadline and blocks the Finalizer", async () => {
  const { e, outcome, worker, runId } = await runDirectWorker("h07", true);
  try {
    assert.equal(worker.primaryStop, "deadline");
    assert.equal(outcome.reason, "budget");
    assert.equal(Number(e.storage.getRun(runId).finalize_attempted), 0);
    assert.equal(e.storage.list("events", "h07").filter((ev) => ev.type === "run.finalization_started").length, 0);
  } finally {
    e.close();
  }
});

test("H08: CLI --workers >= 2 defaults concurrent_decide on; --no-concurrent-decide and --workers 1 do not", () => {
  const dir = tmp("rn-cli-workers-");
  try {
    const catalog = new ProviderCatalog(dir);
    const provider = catalog.addProvider({
      display_name: "epi-test",
      protocol: "OPENAI_CHAT_COMPLETIONS",
      base_url: "http://127.0.0.1:1/v1/chat/completions",
      api_key: "sk-epi-test",
    });
    const model = catalog.addModel({ provider_id: provider.id, name: "epi-model" });
    catalog.assignSlot("solver", model.id);

    const cli = join(process.cwd(), "dist/src/cli/index.js");
    const create = (args: string[]) => {
      const res = spawnSync(process.execPath, [cli, "create", ...args, "--data-dir", dir], { encoding: "utf8" });
      assert.equal(res.status, 0, res.stderr + res.stdout);
    };
    const persistedPolicy = (campaignId: string) => {
      const e = openEngine(dir, { silent: true, maxCycles: 1 });
      try {
        return e.storage.getCampaign(campaignId).spec.execution_policy;
      } finally {
        e.close();
      }
    };

    create(["--url", "http://lab.internal/", "--workers", "2"]);
    assert.deepEqual(persistedPolicy("camp_lab-internal"), {
      bootstrap_first: true,
      concurrent_decide: true,
      max_execute_workers: 2,
    });

    create(["--url", "http://lab2.internal/", "--workers", "2", "--no-concurrent-decide"]);
    assert.equal(persistedPolicy("camp_lab2-internal")?.concurrent_decide, false, "explicit opt-out wins over the multi-worker default");
    assert.equal(persistedPolicy("camp_lab2-internal")?.max_execute_workers, 2);

    create(["--url", "http://lab3.internal/", "--workers", "1"]);
    assert.notEqual(persistedPolicy("camp_lab3-internal")?.concurrent_decide, true, "single-worker runs keep the sequential Decide default");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
