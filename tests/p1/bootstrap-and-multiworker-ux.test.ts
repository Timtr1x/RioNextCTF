import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { parseArgs } from "../../src/cli/args.ts";
import {
  applyCliHostExecuteConcurrency,
  hasExplicitHostExecuteLimit,
  hasExplicitHostModelLimit,
  parseExecutionPolicyFlags,
  pickRunSource,
  seedChallengeStep,
  specFromInput,
} from "../../src/cli/run-spec.ts";
import { makeRuntimeConfig, resolveRuntimeConfig } from "../../src/contracts/config.ts";
import { Engine, openEngine } from "../../src/controller/engine.ts";
import { DomainError } from "../../src/domain/errors.ts";
import { buildKaliFlagSpec } from "../../src/domain/quick-spec.ts";
import type { RunLease } from "../../src/domain/types.ts";
import { loadKaliSpec } from "../../src/eval/helpers.ts";
import { envLockKeys } from "../../src/gateway/dispatch.ts";
import { ProviderCatalog } from "../../src/provider/catalog.ts";
import type { TurnChooser } from "../../src/runtime/pi/scripted-stream.ts";
import { FakeDockerCli, type DockerExecResult, type DockerRunOpts } from "../../src/tools/docker-cli.ts";
import { startUiServer, type UiServer } from "../../src/web/server.ts";

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function elf64(): Buffer {
  const b = Buffer.alloc(256);
  b.writeUInt32BE(0x7f454c46, 0);
  b[4] = 2;
  b[5] = 1;
  b.writeUInt16LE(3, 16);
  b.writeUInt16LE(0x3e, 18);
  return b;
}

function withSolver(dir: string): void {
  const cat = new ProviderCatalog(dir);
  const provider = cat.addProvider({
    display_name: "wp7-test",
    protocol: "OPENAI_CHAT_COMPLETIONS",
    base_url: "http://127.0.0.1:1/v1/chat/completions",
    api_key: "sk-wp7-test",
  });
  const model = cat.addModel({ provider_id: provider.id, name: "wp7-model" });
  cat.assignSlot("solver", model.id);
}

function toolResultsFrom(messages: unknown[]): Array<{ name: string; text: string }> {
  const out: Array<{ name: string; text: string }> = [];
  for (const raw of messages) {
    const m = raw as { role?: string; toolName?: string; content?: { text?: string }[] };
    if (m.role !== "toolResult") continue;
    const text = (m.content ?? []).map((c) => c.text ?? "").join("");
    out.push({ name: String(m.toolName ?? ""), text });
  }
  return out;
}

test("WP7-1: buildKaliFlagSpec runs Execute on cycle 0 and embeds target URL in bootstrap question", async () => {
  const dir = tmp("rn-wp7-1-");
  try {
    const runOrder: string[] = [];
    const targetUrl = "http://target-flag.internal:8080/login";

    const chooseExecute: TurnChooser = (ctx) => {
      const results = toolResultsFrom(ctx.messages);
      if (results.length === 0) runOrder.push("execute");
      const obsRes = results.find((r) => r.name === "submit_observation");
      if (!obsRes) {
        return {
          type: "tool_calls",
          calls: [{ name: "submit_observation", arguments: { subject: "bootstrap_http", body: { status: 200 } } }],
        };
      }
      const obsId = (JSON.parse(obsRes.text) as { canonical_ids: { observation_id: string } }).canonical_ids.observation_id;
      return {
        type: "tool_calls",
        calls: [
          {
            name: "finish_step",
            arguments: { disposition: "resolved", summary: "probed target entrypoint", evidence_refs: [obsId] },
          },
        ],
      };
    };

    const chooseDecide: TurnChooser = (ctx) => {
      const results = toolResultsFrom(ctx.messages);
      if (results.length === 0) runOrder.push("decide");
      if (!results.some((r) => r.name === "propose_plan")) {
        return {
          type: "tool_calls",
          calls: [{ name: "propose_plan", arguments: { operations: [], no_change_reason: "done" } }],
        };
      }
      return { type: "tool_calls", calls: [{ name: "finish_decision", arguments: { summary: "reviewed" } }] };
    };

    const engine = openEngine(dir, { chooseDecide, chooseExecute, silent: true, maxCycles: 8, pollWaitMs: 30 });
    try {
      const spec = buildKaliFlagSpec({
        url: targetUrl,
        provider: "prv_test",
        model: "wp7-model",
      });
      assert.equal(spec.execution_policy?.bootstrap_first, true);
      engine.createCampaign(spec);

      const steps = engine.storage.list("steps", spec.campaign_id);
      assert.equal(steps.length, 1);
      assert.equal(steps[0]!.status, "ready");
      assert.equal(steps[0]!.method_family, "http-probe");
      assert.equal(steps[0]!.fingerprint, `bootstrap:${spec.campaign_id}`);
      assert.ok(
        String(steps[0]!.question).includes(targetUrl),
        `bootstrap question must include target URL, got: ${String(steps[0]!.question)}`,
      );

      await engine.start(spec.campaign_id);
      assert.equal(runOrder[0], "execute", "buildKaliFlagSpec must skip cycle-0 Decide and run Execute first");
      assert.equal(runOrder[1], "decide", "Decide should run only after cycle-0 Execute completes");
    } finally {
      engine.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WP7-2: --input campaign seeds only challenge triage step and runs cycle-0 Execute with zero cycle-0 Decide", async () => {
  const dir = tmp("rn-wp7-2-");
  try {
    withSolver(dir);
    const binPath = join(dir, "crackme");
    writeFileSync(binPath, elf64());
    const loaded = specFromInput({ kind: "input", path: binPath }, dir);
    const spec = loaded.spec as { campaign_id: string; execution_policy?: { bootstrap_first?: boolean } };
    assert.equal(spec.execution_policy?.bootstrap_first, true);

    const runOrder: string[] = [];
    let decideCalls = 0;

    const chooseDecide: TurnChooser = (ctx) => {
      const results = toolResultsFrom(ctx.messages);
      if (results.length === 0) {
        decideCalls += 1;
        runOrder.push("decide");
      }
      if (!results.some((r) => r.name === "propose_plan")) {
        return {
          type: "tool_calls",
          calls: [{ name: "propose_plan", arguments: { operations: [], no_change_reason: "done" } }],
        };
      }
      return { type: "tool_calls", calls: [{ name: "finish_decision", arguments: { summary: "done" } }] };
    };

    const chooseExecute: TurnChooser = (ctx) => {
      const results = toolResultsFrom(ctx.messages);
      if (results.length === 0) runOrder.push("execute");
      const obsRes = results.find((r) => r.name === "submit_observation");
      if (!obsRes) {
        return {
          type: "tool_calls",
          calls: [{ name: "submit_observation", arguments: { subject: "elf_strings", body: { flag: "FLAG{input_fast}" } } }],
        };
      }
      const obsId = (JSON.parse(obsRes.text) as { canonical_ids: { observation_id: string } }).canonical_ids.observation_id;
      if (!results.some((r) => r.name === "submit_fact")) {
        return {
          type: "tool_calls",
          calls: [
            {
              name: "submit_fact",
              arguments: { fact_key: "flag_recovered", proposition: "FLAG{input_fast}", support_refs: [obsId] },
            },
          ],
        };
      }
      return {
        type: "tool_calls",
        calls: [{ name: "finish_step", arguments: { disposition: "resolved", summary: "solved on cycle 0", evidence_refs: [obsId] } }],
      };
    };

    const engine = openEngine(dir, { chooseDecide, chooseExecute, silent: true, maxCycles: 8, pollWaitMs: 30 });
    try {
      const rec = engine.createCampaign(loaded.spec);
      // Challenge campaign must NOT auto-seed a generic web http-probe bootstrap step.
      assert.equal(engine.storage.list("steps", rec.id).length, 0);

      seedChallengeStep(engine.storage, rec.id, loaded.seed!);
      const steps = engine.storage.list("steps", rec.id);
      assert.equal(steps.length, 1);
      assert.equal(steps[0]!.method_family, "reverse-native");
      assert.equal(steps[0]!.priority, 10);
      assert.equal(steps[0]!.status, "ready");

      const beforeCamp = engine.storage.getCampaign(rec.id);
      assert.equal(beforeCamp.requested_seq, 0, "seedChallengeStep must pass request_review:false");
      assert.equal(beforeCamp.reviewed_seq, 0);

      await engine.start(rec.id);
      assert.deepEqual(runOrder, ["execute"]);
      assert.equal(decideCalls, 0, "cycle-0 Decide must be skipped completely when Execute solves the seeded step");
      assert.equal(engine.storage.getCampaign(rec.id).state, "awaiting_verify");
    } finally {
      engine.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WP7-3: CLI concurrency auto-matching, explicit host limits, and execution policy flag parsing", () => {
  const dir = tmp("rn-wp7-3-");
  try {
    // 1. hasExplicitHostExecuteLimit
    assert.equal(hasExplicitHostExecuteLimit(dir, {}, {}), false);
    assert.equal(hasExplicitHostExecuteLimit(dir, { "max-concurrent-execute": "2" }, {}), true);
    assert.equal(hasExplicitHostExecuteLimit(dir, {}, { RIONEXT_MAX_CONCURRENT_EXECUTE: "2" }), true);

    // runtime.json without max_concurrent_execute does NOT count as explicit host execute limit
    writeFileSync(join(dir, "runtime.json"), JSON.stringify({ max_inflight_model_calls: 4 }));
    assert.equal(hasExplicitHostExecuteLimit(dir, {}, {}), false);

    // runtime.json with max_concurrent_execute DOES count
    writeFileSync(join(dir, "runtime.json"), JSON.stringify({ max_concurrent_execute: 1 }));
    assert.equal(hasExplicitHostExecuteLimit(dir, {}, {}), true);

    // 2. applyCliHostExecuteConcurrency
    const cfgAuto = makeRuntimeConfig(dir);
    assert.equal(cfgAuto.max_concurrent_execute, 1);
    assert.equal(cfgAuto.max_inflight_model_calls, 8);
    const rAuto2 = applyCliHostExecuteConcurrency(cfgAuto, 2, { explicitHostLimit: false });
    assert.deepEqual(rAuto2, { adjusted: true, capped: false, effective: 2 });
    assert.equal(cfgAuto.max_concurrent_execute, 2);
    assert.equal(cfgAuto.max_inflight_model_calls, 8);

    const cfgAuto8 = makeRuntimeConfig(dir);
    const rAuto8 = applyCliHostExecuteConcurrency(cfgAuto8, 8, { explicitHostLimit: false });
    assert.deepEqual(rAuto8, { adjusted: true, capped: false, effective: 8 });
    assert.equal(cfgAuto8.max_concurrent_execute, 8);
    assert.equal(cfgAuto8.max_inflight_model_calls, 9, "must raise max_inflight_model_calls to at least execute + 1");

    const cfgExplicit = makeRuntimeConfig(dir);
    const rExplicit = applyCliHostExecuteConcurrency(cfgExplicit, 4, { explicitHostLimit: true });
    assert.deepEqual(rExplicit, { adjusted: false, capped: true, effective: 1 });
    assert.equal(cfgExplicit.max_concurrent_execute, 1, "must not override explicit host ceiling");

    const cfgAlreadyHigh = makeRuntimeConfig(dir);
    cfgAlreadyHigh.max_concurrent_execute = 4;
    const rNoop = applyCliHostExecuteConcurrency(cfgAlreadyHigh, 2, { explicitHostLimit: true });
    assert.deepEqual(rNoop, { adjusted: false, capped: false, effective: 2 });

    // 3. parseExecutionPolicyFlags & parseArgs boolean behavior
    assert.deepEqual(parseExecutionPolicyFlags({}), {});
    assert.deepEqual(parseExecutionPolicyFlags({ bootstrap: true }), { bootstrap_first: true });
    assert.deepEqual(parseExecutionPolicyFlags({ "no-bootstrap": true }), { bootstrap_first: false });
    assert.deepEqual(parseExecutionPolicyFlags({ "concurrent-decide": true }), { concurrent_decide: true });
    assert.deepEqual(parseExecutionPolicyFlags({ "no-concurrent-decide": true }), { concurrent_decide: false });
    assert.deepEqual(parseExecutionPolicyFlags({ "no-bootstrap": true, "concurrent-decide": true }), {
      bootstrap_first: false,
      concurrent_decide: true,
    });

    const parsedBool = parseArgs(["run", "--bootstrap", "--concurrent-decide", "http://lab.internal/"]);
    assert.equal(parsedBool.flags.bootstrap, true);
    assert.equal(parsedBool.flags["concurrent-decide"], true);
    assert.deepEqual(parsedBool.positional, ["http://lab.internal/"]);

    assert.throws(
      () => parseExecutionPolicyFlags({ bootstrap: true, "no-bootstrap": true }),
      (e: unknown) => e instanceof DomainError && e.code === "bootstrap_flag_conflict",
    );
    assert.throws(
      () => parseExecutionPolicyFlags({ "concurrent-decide": true, "no-concurrent-decide": true }),
      (e: unknown) => e instanceof DomainError && e.code === "concurrent_decide_flag_conflict",
    );

    // 4. CLI fails loudly (exit code 2) when policy flags are passed to unsupported commands
    const cli = join(process.cwd(), "dist/src/cli/index.js");
    const badCmd = spawnSync(process.execPath, [cli, "status", "--bootstrap", "--data-dir", dir], { encoding: "utf8" });
    assert.equal(badCmd.status, 2);
    assert.match(badCmd.stderr, /--bootstrap/);

    const conflictCmd = spawnSync(
      process.execPath,
      [cli, "create", "--url", "http://lab.internal/", "--bootstrap", "--no-bootstrap", "--data-dir", dir],
      { encoding: "utf8" },
    );
    assert.equal(conflictCmd.status, 2);
    assert.match(conflictCmd.stderr, /bootstrap_flag_conflict/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

class RendezvousExecDocker extends FakeDockerCli {
  inflight = 0;
  overlap = false;
  onBothInFlight: (() => void) | null = null;
  private waiter: (() => void) | null = null;

  override async runAsync(argv: string[], opts?: DockerRunOpts): Promise<DockerExecResult> {
    if (argv[0] === "exec") {
      this.inflight += 1;
      if (this.inflight === 1) {
        await new Promise<void>((resolve) => {
          this.waiter = resolve;
        });
      } else {
        this.overlap = true;
        this.onBothInFlight?.();
        this.waiter?.();
      }
      this.inflight -= 1;
      return {
        stdout: JSON.stringify({ ok: true, url: "https://lab.internal/", elements: [] }),
        stderr: "",
        code: 0,
        timedOut: false,
      };
    }
    return super.run(argv, opts);
  }
}

function claimRunLease(engine: Engine, campaignId: string, ctrl: { campaign_id: string; owner: string; generation: number }): RunLease {
  const claimed = engine.storage.claimNextStep(campaignId, ctrl, 1, 60_000);
  if (!claimed) throw new Error("expected claimable step");
  return {
    run_id: claimed.run_id,
    campaign_id: campaignId,
    step_id: claimed.step_id,
    mode: "execute",
    kind: claimed.kind,
    attempt_no: claimed.attempt_no,
    fence: claimed.fence,
    cancel_epoch: engine.storage.getCampaign(campaignId).cancel_epoch,
    deadline_ms: Date.now() + 60_000,
    lease_owner: ctrl.owner,
    controller_generation: claimed.controller_generation,
    continuation_of: null,
  };
}

test("WP7-4: multi-worker DispatchGate allows concurrent hits to same target host with per-run locks while single-worker keeps target:<host>", async () => {
  const dir = tmp("rn-wp7-4-");
  try {
    // Pure helper contract check
    assert.deepEqual(
      envLockKeys("c1", { kind: "playwright", op: "goto", url: "https://lab.internal/" }, "run_1", false).sort(),
      ["target:lab.internal", "workspace:c1:run_1"],
    );
    assert.deepEqual(
      envLockKeys("c1", { kind: "playwright", op: "goto", url: "https://lab.internal/" }, "run_1", true).sort(),
      ["target:lab.internal:run_1", "workspace:c1:run_1"],
    );

    // Multi-worker concurrent dispatchAsync to the same target URL
    const docker = new RendezvousExecDocker();
    const cfg = makeRuntimeConfig(dir);
    cfg.max_concurrent_execute = 2;
    const e = new Engine(cfg, {
      silent: true,
      maxCycles: 1,
      dockerCli: docker,
      kaliResolve: (h) => (h === "lab.internal" ? ["10.0.0.8"] : [h]),
    });
    try {
      const multiSpec = loadKaliSpec("wp7-multi");
      multiSpec.execution_policy = { max_execute_workers: 2 };
      e.createCampaign(multiSpec);
      e.storage.setCampaignState("wp7-multi", "active", { kind: "user", id: "t" });
      const root = String(e.storage.list("goals", "wp7-multi")[0]!.id);
      for (const n of [1, 2]) {
        e.storage.proposeStepDirect({
          campaign_id: "wp7-multi",
          producer_id: "t",
          submission_id: `wp7-m-${n}`,
          question: `probe ${n}`,
          kind: "explore",
          goal_refs: [root],
          preconditions: { op: "all", of: [] },
          method_family: "http-probe",
          expected_observations: [],
          completion_criteria: "done",
          fingerprint: `wp7-m-fp-${n}`,
          reopen_rule: { kind: "never" },
          request_review: false,
          authority: { source: "system", producer: "test", reason: "seed" },
        });
      }
      const lock = e.storage.acquireControllerLock("wp7-multi", "ctrl-wp7", 60_000);
      const ctrl = { campaign_id: "wp7-multi", owner: "ctrl-wp7", generation: lock.generation };
      const leaseA = claimRunLease(e, "wp7-multi", ctrl);
      const leaseB = claimRunLease(e, "wp7-multi", ctrl);

      let locksWhileOverlapping: string[] = [];
      docker.onBothInFlight = () => {
        locksWhileOverlapping = e.storage
          .listResourceLocks("wp7-multi")
          .map((l) => String(l.lock_key))
          .sort();
      };

      const [resA, resB] = await Promise.all([
        e.dispatchGate.dispatchAsync({
          lease: leaseA,
          purpose: "playwright",
          payload: { kind: "playwright", op: "goto", url: "https://lab.internal/" },
          effect: "unknown",
          envTool: true,
        }),
        e.dispatchGate.dispatchAsync({
          lease: leaseB,
          purpose: "playwright",
          payload: { kind: "playwright", op: "goto", url: "https://lab.internal/" },
          effect: "unknown",
          envTool: true,
        }),
      ]);

      assert.equal(docker.overlap, true, "both workers must overlap against https://lab.internal/");
      assert.equal(resA.status, "sent", JSON.stringify(resA));
      assert.equal(resB.status, "sent", JSON.stringify(resB));
      assert.ok(locksWhileOverlapping.includes(`target:lab.internal:${leaseA.run_id}`), JSON.stringify(locksWhileOverlapping));
      assert.ok(locksWhileOverlapping.includes(`target:lab.internal:${leaseB.run_id}`), JSON.stringify(locksWhileOverlapping));
      assert.ok(!locksWhileOverlapping.includes("target:lab.internal"), JSON.stringify(locksWhileOverlapping));
      assert.equal(e.storage.listResourceLocks("wp7-multi").length, 0, "locks release cleanly on settle");

      // Single-worker campaign preserves exact target:lab.internal lock key
      const singleSpec = loadKaliSpec("wp7-single");
      singleSpec.execution_policy = { max_execute_workers: 1 };
      e.createCampaign(singleSpec);
      e.storage.setCampaignState("wp7-single", "active", { kind: "user", id: "t" });
      const sRoot = String(e.storage.list("goals", "wp7-single")[0]!.id);
      e.storage.proposeStepDirect({
        campaign_id: "wp7-single",
        producer_id: "t",
        submission_id: "wp7-s-1",
        question: "single probe",
        kind: "explore",
        goal_refs: [sRoot],
        preconditions: { op: "all", of: [] },
        method_family: "http-probe",
        expected_observations: [],
        completion_criteria: "done",
        fingerprint: "wp7-s-fp-1",
        reopen_rule: { kind: "never" },
        request_review: false,
        authority: { source: "system", producer: "test", reason: "seed" },
      });
      const sLock = e.storage.acquireControllerLock("wp7-single", "ctrl-wp7-s", 60_000);
      const sLease = claimRunLease(e, "wp7-single", {
        campaign_id: "wp7-single",
        owner: "ctrl-wp7-s",
        generation: sLock.generation,
      });
      let singleLocks: string[] = [];
      const origRunAsync = docker.runAsync.bind(docker);
      docker.runAsync = async (argv: string[], opts?: DockerRunOpts) => {
        if (argv[0] === "exec") {
          singleLocks = e.storage.listResourceLocks("wp7-single").map((l) => String(l.lock_key));
          return {
            stdout: JSON.stringify({ ok: true, url: "https://lab.internal/", elements: [] }),
            stderr: "",
            code: 0,
            timedOut: false,
          };
        }
        return origRunAsync(argv, opts);
      };
      const sRes = await e.dispatchGate.dispatchAsync({
        lease: sLease,
        purpose: "playwright",
        payload: { kind: "playwright", op: "goto", url: "https://lab.internal/" },
        effect: "unknown",
        envTool: true,
      });
      assert.equal(sRes.status, "sent");
      assert.ok(singleLocks.includes("target:lab.internal"), JSON.stringify(singleLocks));
    } finally {
      e.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WP7-5: Web API exposes concurrency limits in /api/config and accepts/validates execution_policy in POST /api/campaigns", async (t) => {
  const dir = tmp("rn-wp7-5-");
  withSolver(dir);
  const runtime = resolveRuntimeConfig(dir, { "max-concurrent-execute": "3", "max-inflight-model-calls": "6" }, {});
  const ui: UiServer = await startUiServer({ dataDir: dir, port: 0, serveStatic: false, maxCycles: 2, runtime });
  t.after(async () => {
    await ui.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const api = async (path: string, body?: unknown) => {
    const res = await fetch(`${ui.url}${path}`, {
      method: body !== undefined ? "POST" : "GET",
      headers: body !== undefined ? { "content-type": "application/json" } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  // 1. GET /api/config exposes host concurrency limits
  const cfgRes = await api("/api/config");
  assert.equal(cfgRes.status, 200);
  const limits = cfgRes.body.limits as Record<string, unknown>;
  assert.equal(limits.max_concurrent_execute, 3);
  assert.equal(limits.max_inflight_model_calls, 6);

  // 2. POST /api/campaigns accepts mode=assessment, goal, workers, bootstrap_first, concurrent_decide
  const createAssess = await api("/api/campaigns", {
    url: "http://lab.internal/",
    mode: "assessment",
    goal: "verify authz and IDOR boundaries",
    workers: 4,
    bootstrap_first: false,
    concurrent_decide: true,
  });
  assert.equal(createAssess.status, 200, JSON.stringify(createAssess.body));
  const campId = String(createAssess.body.id);
  const camp = ui.host.control.storage.getCampaign(campId);
  assert.equal(camp.spec.mode, "assessment");
  assert.match(camp.spec.root_goal.statement, /verify authz and IDOR boundaries/);
  assert.deepEqual(camp.spec.execution_policy, {
    max_execute_workers: 4,
    bootstrap_first: false,
    concurrent_decide: true,
  });
  // bootstrap_first=false means no auto-seeded bootstrap step
  assert.equal(ui.host.control.storage.list("steps", campId).length, 0);

  const view = await api(`/api/campaigns/${campId}`);
  const cap = view.body.execution_capacity as {
    requested_workers: number;
    runtime_limit_per_campaign: number;
    effective_workers: number;
  };
  assert.equal(cap.requested_workers, 4);
  assert.equal(cap.runtime_limit_per_campaign, 3);
  assert.equal(cap.effective_workers, 3);

  // 3. Rejects non-boolean bootstrap_first / concurrent_decide
  const badBootstrap = await api("/api/campaigns", {
    url: "http://lab2.internal/",
    bootstrap_first: "true",
  });
  assert.equal(badBootstrap.status, 400);
  assert.equal((badBootstrap.body.error as Record<string, unknown>).code, "invalid_execution_policy");

  const badConcurrent = await api("/api/campaigns", {
    url: "http://lab2.internal/",
    concurrent_decide: 1,
  });
  assert.equal(badConcurrent.status, 400);
  assert.equal((badConcurrent.body.error as Record<string, unknown>).code, "invalid_execution_policy");
});

function parseTrailingJson(stdout: string): Record<string, unknown> {
  const idx = stdout.indexOf("\n{");
  const jsonText = idx >= 0 ? stdout.slice(idx + 1) : stdout;
  return JSON.parse(jsonText) as Record<string, unknown>;
}

test("WP7-6: parseArgs, pickRunSource, and parseExecutionPolicyFlags reject malformed boolean switch values and extra positionals", () => {
  const dir = tmp("rn-wp7-6-");
  try {
    // Valid positional URL with --bootstrap switch
    const okPos = parseArgs(["run", "--bootstrap", "http://lab.internal/"]);
    assert.deepEqual(parseExecutionPolicyFlags(okPos.flags), { bootstrap_first: true });
    assert.deepEqual(pickRunSource(okPos.flags, okPos.positional), { kind: "url", url: "http://lab.internal/" });

    // Valid --key=value syntax (splits at first '=' preserving query string)
    const okEq = parseArgs(["run", "--mode=assessment", "--workers=2", "--url=http://lab.internal/?a=1&b=2"]);
    assert.equal(okEq.flags.mode, "assessment");
    assert.equal(okEq.flags.workers, "2");
    assert.equal(okEq.flags.url, "http://lab.internal/?a=1&b=2");
    assert.deepEqual(pickRunSource(okEq.flags, okEq.positional), {
      kind: "url",
      url: "http://lab.internal/?a=1&b=2",
      mode: "assessment",
    });

    // Rejected: stray value after boolean switches becomes unexpected positional arg
    for (const argv of [
      ["run", "--url", "http://lab.internal/", "--bootstrap", "false"],
      ["run", "--url", "http://lab.internal/", "--bootstrap", "foo"],
      ["run", "--url", "http://lab.internal/", "--concurrent-decide", "false"],
      ["run", "--bootstrap", "false", "http://lab.internal/"],
    ]) {
      const parsed = parseArgs(argv);
      assert.throws(
        () => pickRunSource(parsed.flags, parsed.positional),
        (e: unknown) => e instanceof DomainError && e.code === "unexpected_argument",
        `expected unexpected_argument for ${argv.join(" ")}`,
      );
    }

    // Rejected: --flag=value on boolean switches hits parseExecutionPolicyFlags
    const eqBoot = parseArgs(["run", "--url", "http://lab.internal/", "--bootstrap=false"]);
    assert.equal(eqBoot.flags.bootstrap, "false");
    assert.throws(
      () => parseExecutionPolicyFlags(eqBoot.flags),
      (e: unknown) => e instanceof DomainError && e.code === "invalid_bootstrap_flag",
    );

    const eqConc = parseArgs(["run", "--url", "http://lab.internal/", "--concurrent-decide=false"]);
    assert.equal(eqConc.flags["concurrent-decide"], "false");
    assert.throws(
      () => parseExecutionPolicyFlags(eqConc.flags),
      (e: unknown) => e instanceof DomainError && e.code === "invalid_concurrent_decide_flag",
    );

    // End-to-end CLI process rejects all malformed switch forms with exit code 2
    const cli = join(process.cwd(), "dist/src/cli/index.js");
    for (const [args, expectedErr] of [
      [["create", "--url", "http://lab.internal/", "--bootstrap", "false", "--data-dir", dir], /unexpected_argument/],
      [["create", "--url", "http://lab.internal/", "--bootstrap", "foo", "--data-dir", dir], /unexpected_argument/],
      [["create", "--url", "http://lab.internal/", "--bootstrap=false", "--data-dir", dir], /invalid_bootstrap_flag/],
      [["create", "--url", "http://lab.internal/", "--concurrent-decide", "false", "--data-dir", dir], /unexpected_argument/],
    ] as const) {
      const res = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
      assert.equal(res.status, 2, `expected exit 2 for ${args.join(" ")}, got ${res.status}: ${res.stderr}`);
      assert.match(res.stderr, expectedErr);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WP7-7: hasExplicitHostModelLimit and applyCliHostExecuteConcurrency respect explicit max_inflight_model_calls ceiling", () => {
  const dir = tmp("rn-wp7-7-");
  try {
    assert.equal(hasExplicitHostModelLimit(dir, {}, {}), false);
    assert.equal(hasExplicitHostModelLimit(dir, { "max-inflight-model-calls": "2" }, {}), true);
    assert.equal(hasExplicitHostModelLimit(dir, {}, { RIONEXT_MAX_INFLIGHT_MODEL_CALLS: "2" }), true);

    // runtime.json with only max_concurrent_execute does NOT count as explicit model limit
    writeFileSync(join(dir, "runtime.json"), JSON.stringify({ max_concurrent_execute: 2 }));
    assert.equal(hasExplicitHostModelLimit(dir, {}, {}), false);

    // runtime.json with explicit max_inflight_model_calls: 2 DOES count and prevents auto-raising
    writeFileSync(join(dir, "runtime.json"), JSON.stringify({ max_inflight_model_calls: 2 }));
    assert.equal(hasExplicitHostExecuteLimit(dir, {}, {}), false);
    assert.equal(hasExplicitHostModelLimit(dir, {}, {}), true);

    const cfg = resolveRuntimeConfig(dir, {}, {});
    assert.equal(cfg.max_concurrent_execute, 1);
    assert.equal(cfg.max_inflight_model_calls, 2);

    const res = applyCliHostExecuteConcurrency(cfg, 4, {
      explicitHostLimit: hasExplicitHostExecuteLimit(dir, {}, {}),
      explicitModelLimit: hasExplicitHostModelLimit(dir, {}, {}),
    });
    assert.deepEqual(res, { adjusted: true, capped: false, effective: 4 });
    assert.equal(cfg.max_concurrent_execute, 4);
    assert.equal(cfg.max_inflight_model_calls, 2, "explicit max_inflight_model_calls ceiling must not be raised");

    // End-to-end CLI run respects explicit max_inflight_model_calls: 2 from runtime.json
    withSolver(dir);
    const cli = join(process.cwd(), "dist/src/cli/index.js");
    const runRes = spawnSync(
      process.execPath,
      [
        cli,
        "run",
        "--url",
        "http://lab.internal/",
        "--workers",
        "4",
        "--progress-ms",
        "0",
        "--max-cycles",
        "0",
        "--json",
        "--data-dir",
        dir,
      ],
      { encoding: "utf8" },
    );
    assert.equal(runRes.status, 0, runRes.stderr + runRes.stdout);
    const body = parseTrailingJson(runRes.stdout);
    const execCap = body.execution_capacity as { requested_workers: number; runtime_limit_per_campaign: number; effective_workers: number };
    const provCap = body.provider_capacity as { limit: number };
    assert.equal(execCap.requested_workers, 4);
    assert.equal(execCap.runtime_limit_per_campaign, 4);
    assert.equal(execCap.effective_workers, 4);
    assert.equal(provCap.limit, 2, "CLI provider semaphore must honor explicit runtime.json max_inflight_model_calls=2");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WP7-8: CLI run resume honors explicit --workers scale-up and scale-down without duplicate concurrency notices", () => {
  const dir = tmp("rn-wp7-8-");
  try {
    withSolver(dir);
    const cli = join(process.cwd(), "dist/src/cli/index.js");
    const url = "http://lab.internal/";
    const campId = "camp_lab-internal";

    // 1. Create with --workers 1
    const created = spawnSync(
      process.execPath,
      [cli, "create", "--url", url, "--workers", "1", "--data-dir", dir],
      { encoding: "utf8" },
    );
    assert.equal(created.status, 0, created.stderr + created.stdout);

    const readPersistedWorkers = (): number | undefined => {
      const e = openEngine(dir, { silent: true, maxCycles: 1 });
      try {
        return e.storage.getCampaign(campId).spec.execution_policy?.max_execute_workers;
      } finally {
        e.close();
      }
    };
    assert.equal(readPersistedWorkers(), 1);

    // 2. Resume via `run --workers 8` (scale-up past default model cap 8 -> auto-matches to 8 and model cap 9)
    const up = spawnSync(
      process.execPath,
      [cli, "run", "--url", url, "--workers", "8", "--progress-ms", "0", "--max-cycles", "0", "--data-dir", dir],
      { encoding: "utf8" },
    );
    assert.equal(up.status, 0, up.stderr + up.stdout);
    assert.equal(readPersistedWorkers(), 8, "run resume must persist explicit --workers scale-up");
    const upNotices = up.stderr.match(/auto-matched host concurrency|capped by explicit host limit/g) ?? [];
    assert.equal(upNotices.length, 1, `expected single concurrency notice on scale-up, got: ${up.stderr}`);
    assert.match(up.stderr, /max_concurrent_execute=8 \(requested 8, max_inflight_model_calls=9\)/);

    // 3. Resume without --workers keeps persisted 8 and recreates engine with semaphore capacity 9
    const keep = spawnSync(
      process.execPath,
      [cli, "run", "--url", url, "--progress-ms", "0", "--max-cycles", "0", "--json", "--data-dir", dir],
      { encoding: "utf8" },
    );
    assert.equal(keep.status, 0, keep.stderr + keep.stdout);
    const keepBody = parseTrailingJson(keep.stdout);
    assert.equal(keepBody.created, false);
    const keepExec = keepBody.execution_capacity as { requested_workers: number; runtime_limit_per_campaign: number; effective_workers: number };
    const keepProv = keepBody.provider_capacity as { limit: number };
    assert.equal(keepExec.requested_workers, 8);
    assert.equal(keepExec.runtime_limit_per_campaign, 8);
    assert.equal(keepExec.effective_workers, 8);
    assert.equal(keepProv.limit, 9);

    // 4. Resume via `run --workers 2` (scale-down from 8 -> 2)
    const down2 = spawnSync(
      process.execPath,
      [cli, "run", "--url", url, "--workers", "2", "--progress-ms", "0", "--max-cycles", "0", "--data-dir", dir],
      { encoding: "utf8" },
    );
    assert.equal(down2.status, 0, down2.stderr + down2.stdout);
    assert.equal(readPersistedWorkers(), 2, "run resume must persist explicit --workers scale-down");
    const down2Notices = down2.stderr.match(/auto-matched host concurrency|capped by explicit host limit/g) ?? [];
    assert.equal(down2Notices.length, 1, `expected single concurrency notice on scale-down, got: ${down2.stderr}`);
    assert.match(down2.stderr, /max_concurrent_execute=2 \(requested 2, max_inflight_model_calls=8\)/);

    // 5. Resume via `run --workers 1` (scale-down to 1 -> no adjustment notice)
    const down1 = spawnSync(
      process.execPath,
      [cli, "run", "--url", url, "--workers", "1", "--progress-ms", "0", "--max-cycles", "0", "--data-dir", dir],
      { encoding: "utf8" },
    );
    assert.equal(down1.status, 0, down1.stderr + down1.stdout);
    assert.equal(readPersistedWorkers(), 1);
    assert.equal((down1.stderr.match(/auto-matched host concurrency|capped by explicit host limit/g) ?? []).length, 0, `expected no concurrency notice at workers=1, got: ${down1.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WP7-9: run/start that stop on --max-cycles with a non-terminal campaign print a resume notice (non-JSON only)", () => {
  const dir = tmp("rn-wp7-9-");
  try {
    withSolver(dir);
    const cli = join(process.cwd(), "dist/src/cli/index.js");
    const url = "http://lab.internal/";
    const campId = "camp_lab-internal";

    const created = spawnSync(
      process.execPath,
      [cli, "create", "--url", url, "--data-dir", dir],
      { encoding: "utf8" },
    );
    assert.equal(created.status, 0, created.stderr + created.stdout);
    assert.doesNotMatch(created.stderr, /controller stopped/, "create must not print the stopped-early notice");

    // --max-cycles 0 drives no controller cycles; the campaign is still
    // non-terminal, so a human-readable run must say how to resume.
    const started = spawnSync(
      process.execPath,
      [cli, "start", campId, "--max-cycles", "0", "--progress-ms", "0", "--data-dir", dir],
      { encoding: "utf8" },
    );
    assert.equal(started.status, 0, started.stderr + started.stdout);
    assert.match(
      started.stderr,
      new RegExp(`controller stopped after 0 cycles; campaign ${campId} is still \\w+\\. Resume: rionext start ${campId} --max-cycles`),
    );

    // JSON consumers get the state in the payload, not a stderr notice.
    const startedJson = spawnSync(
      process.execPath,
      [cli, "start", campId, "--max-cycles", "0", "--progress-ms", "0", "--json", "--data-dir", dir],
      { encoding: "utf8" },
    );
    assert.equal(startedJson.status, 0, startedJson.stderr + startedJson.stdout);
    assert.doesNotMatch(startedJson.stderr, /controller stopped/);
    assert.ok(["created", "active"].includes(String(parseTrailingJson(startedJson.stdout).state)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("LIVE-1: driving process stays alive while an Execute waits on handle-less async work (event-loop drain regression)", () => {
  const dir = tmp("rn-live-1-");
  try {
    // Child process: the first docker exec only resolves via an unref'd
    // timer, so for ~2.5s the Execute is pending with zero ref'd handles of
    // its own. Before the fix, the controller's unref'd poll race let Node
    // drain the event loop and the process exited mid-Execute (unsettled
    // top-level await, exit 0) without start() ever returning.
    const engineUrl = pathToFileURL(join(process.cwd(), "dist/src/controller/engine.js")).href;
    const specUrl = pathToFileURL(join(process.cwd(), "dist/src/domain/quick-spec.js")).href;
    const child = [
      `import { openEngine } from ${JSON.stringify(engineUrl)};`,
      `import { buildKaliFlagSpec } from ${JSON.stringify(specUrl)};`,
      `const dir = process.argv[2];`,
      `const OK = (stdout) => ({ stdout: stdout ?? "ok", stderr: "", code: 0, timedOut: false });`,
      `class GateDocker {`,
      `  constructor() {`,
      `    this.released = false;`,
      `    this.gate = new Promise((resolve) => {`,
      `      const t = setTimeout(() => { this.released = true; resolve(); }, 2500);`,
      `      t.unref();`,
      `    });`,
      `  }`,
      `  available() { return true; }`,
      `  answer(argv) {`,
      `    if (argv[0] === "image") return OK("sha256:fake\\n");`,
      `    if (argv[0] === "inspect" && argv.some((a) => a.includes("Config.Labels"))) return OK(JSON.stringify({ "rionext.from": "master" }));`,
      `    if (argv[0] === "inspect" && argv.includes("{{.State.Running}}")) return OK("true\\n");`,
      `    return OK("file-content");`,
      `  }`,
      `  run(argv) { return this.answer(argv); }`,
      `  async runAsync(argv) { if (!this.released) await this.gate; return this.answer(argv); }`,
      `}`,
      `function toolNames(messages) {`,
      `  const out = [];`,
      `  for (const m of messages) if (m && m.role === "toolResult" && typeof m.toolName === "string") out.push(m.toolName);`,
      `  return out;`,
      `}`,
      `let engine;`,
      `const spec = buildKaliFlagSpec({ url: "http://target-flag.internal:8080/login", provider: "prv_test", model: "wp7-model" });`,
      `const chooseExecute = (ctx) => {`,
      `  const called = toolNames(ctx.messages);`,
      `  if (called.includes("finish_step")) return { type: "text", text: "done" };`,
      `  if (called.includes("kali_run")) {`,
      `    const obs = engine.storage.list("observations", spec.campaign_id);`,
      `    const last = obs[obs.length - 1];`,
      `    return { type: "tool_calls", calls: [{ name: "finish_step", arguments: { disposition: "resolved", summary: "done", evidence_refs: last ? [String(last.id)] : [] } }] };`,
      `  }`,
      `  return { type: "tool_calls", calls: [{ name: "kali_run", arguments: { kind: "kali", bin: "cat", args: ["readme"] } }] };`,
      `};`,
      `const chooseDecide = (ctx) => {`,
      `  const called = toolNames(ctx.messages);`,
      `  if (!called.includes("propose_plan")) return { type: "tool_calls", calls: [{ name: "propose_plan", arguments: { operations: [], no_change_reason: "done" } }] };`,
      `  return { type: "tool_calls", calls: [{ name: "finish_decision", arguments: { summary: "reviewed" } }] };`,
      `};`,
      `engine = openEngine(dir, { chooseDecide, chooseExecute, silent: true, maxCycles: 40, pollWaitMs: 100, dockerCli: new GateDocker(), kaliResolve: () => ["10.6.6.6"] });`,
      `engine.createCampaign(spec);`,
      `await engine.start(spec.campaign_id);`,
      `console.log("START_RETURNED state=" + engine.storage.getCampaign(spec.campaign_id).state);`,
      `engine.close();`,
    ].join("\n");
    const childPath = join(dir, "child.mjs");
    writeFileSync(childPath, child);
    const res = spawnSync(process.execPath, [childPath, dir], { encoding: "utf8", timeout: 30_000 });
    assert.equal(res.status, 0, `child exited ${res.status}: ${res.stderr}\n${res.stdout}`);
    assert.match(res.stdout, /START_RETURNED state=/, `controller drained mid-Execute; child output: ${res.stdout}\nstderr: ${res.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("LIVE-2: failed Decide with remaining ready steps continues executing instead of busy-spinning maxCycles", async () => {
  const dir = tmp("rn-live-2-");
  try {
    let decideCalls = 0;
    let executeCalls = 0;

    const chooseDecide: TurnChooser = (ctx) => {
      const results = toolResultsFrom(ctx.messages);
      if (results.length === 0) decideCalls += 1;
      // First Decide fails (simulates transient 429 / incomplete_protocol)
      if (decideCalls === 1) {
        return { type: "text", text: "transient failure without finish_decision" };
      }
      if (!results.some((r) => r.name === "propose_plan")) {
        return {
          type: "tool_calls",
          calls: [{ name: "propose_plan", arguments: { operations: [], no_change_reason: "done" } }],
        };
      }
      return { type: "tool_calls", calls: [{ name: "finish_decision", arguments: { summary: "recovered" } }] };
    };

    const chooseExecute: TurnChooser = (ctx) => {
      const results = toolResultsFrom(ctx.messages);
      if (results.length === 0) executeCalls += 1;
      const obsRes = results.find((r) => r.name === "submit_observation");
      if (!obsRes) {
        return {
          type: "tool_calls",
          calls: [{ name: "submit_observation", arguments: { subject: `obs_${executeCalls}`, body: { n: executeCalls } } }],
        };
      }
      const obsId = (JSON.parse(obsRes.text) as { canonical_ids: { observation_id: string } }).canonical_ids.observation_id;
      return {
        type: "tool_calls",
        calls: [{ name: "finish_step", arguments: { disposition: "resolved", summary: `done ${executeCalls}`, evidence_refs: [obsId] } }],
      };
    };

    const engine = openEngine(dir, { chooseDecide, chooseExecute, silent: true, maxCycles: 30, pollWaitMs: 20 });
    try {
      const spec = buildKaliFlagSpec({ url: "http://target-live2.internal/", provider: "prv_test", model: "wp7-model" });
      engine.createCampaign(spec);
      const rootGoal = String(engine.storage.list("goals", spec.campaign_id)[0]!.id);
      // Seed a second ready step so after bootstrap Execute finishes and Decide#1 fails,
      // ready_steps > 0 while requested_seq > reviewed_seq.
      engine.storage.proposeStepDirect({
        campaign_id: spec.campaign_id,
        producer_id: "test",
        submission_id: "seed-second",
        question: "second probe step",
        kind: "explore",
        goal_refs: [rootGoal],
        preconditions: { op: "all", of: [] },
        method_family: "http-probe",
        expected_observations: [],
        completion_criteria: "done",
        fingerprint: "live2-second-step",
        reopen_rule: { kind: "never" },
        request_review: false,
      });

      await engine.start(spec.campaign_id);
      assert.equal(executeCalls, 2, "must execute the remaining ready step after Decide#1 fails");
      assert.ok(decideCalls >= 2, `Decide must re-run after the second step advances requested_seq (got ${decideCalls})`);
    } finally {
      engine.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
