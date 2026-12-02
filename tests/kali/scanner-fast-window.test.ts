import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { makeRuntimeConfig } from "../../src/contracts/config.ts";
import { Engine, type EngineOptions } from "../../src/controller/engine.ts";
import type { RunLease } from "../../src/domain/types.ts";
import { loadKaliSpec } from "../../src/eval/helpers.ts";
import { FakeDockerCli, type DockerExecResult, type DockerRunOpts } from "../../src/tools/docker-cli.ts";
import { containerName, readExecRecord, writeExecRecord } from "../../src/tools/kali-runtime.ts";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "rn-wp3-"));
}

function makeEngine(dir: string, docker: FakeDockerCli, extra: Partial<EngineOptions> = {}): Engine {
  return new Engine(makeRuntimeConfig(dir), {
    silent: true,
    maxCycles: 1,
    dockerCli: docker,
    kaliResolve: (h) => (h === "lab.internal" ? ["10.0.0.8"] : [h]),
    ...extra,
  });
}

function makeLease(e: Engine, campaignId: string): RunLease {
  e.storage.setCampaignState(campaignId, "active", { kind: "user", id: "t" });
  const root = e.storage.store.db
    .prepare("SELECT id FROM goals WHERE campaign_id = ? AND is_root = 1")
    .get(campaignId) as { id: string };
  e.storage.proposeStepDirect({
    campaign_id: campaignId,
    producer_id: "p",
    submission_id: `st-${campaignId}`,
    run_id: "seed",
    question: "scan lab",
    kind: "explore",
    goal_refs: [root.id],
    preconditions: { op: "all", of: [] },
    method_family: "http",
    expected_observations: [],
    completion_criteria: "observe",
    fingerprint: `fp-${campaignId}`,
    reopen_rule: { kind: "never" },
  });
  const claimed = e.storage.claimNextStepAsOwner(campaignId, "owner-a", 1);
  if (!claimed) throw new Error("no execute slot");
  return {
    run_id: claimed.run_id,
    campaign_id: campaignId,
    step_id: claimed.step_id,
    mode: "execute",
    kind: claimed.kind,
    attempt_no: claimed.attempt_no,
    fence: claimed.fence,
    cancel_epoch: e.storage.getCampaign(campaignId).cancel_epoch,
    deadline_ms: Date.now() + 60_000,
    lease_owner: "owner-a",
    controller_generation: null,
    continuation_of: null,
  };
}

class HookedDockerCli extends FakeDockerCli {
  onBackgroundExec: ((executionId: string, argv: string[]) => void) | null = null;
  probeReply: string | null = null;

  override run(argv: string[], opts?: DockerRunOpts): DockerExecResult {
    if (argv[0] === "exec") {
      const script = String(argv[argv.length - 1] ?? "");
      if (this.probeReply !== null && script.includes("# rionext-probe-v2")) {
        this.calls.push([...argv]);
        return { stdout: `${this.probeReply}\n`, stderr: "", code: 0, timedOut: false };
      }
      if (script.includes("# rionext-signal-v2")) {
        this.calls.push([...argv]);
        return { stdout: "group_sent\n", stderr: "", code: 0, timedOut: false };
      }
    }
    const res = super.run(argv, opts);
    if (argv[0] === "exec" && argv.includes("-d") && res.code === 0) {
      const shPath = String(argv[argv.length - 1] ?? "");
      const executionId = basename(shPath).replace(/\.sh$/, "");
      this.onBackgroundExec?.(executionId, argv);
    }
    return res;
  }
}

function writeTrustedEnd(
  opsDir: string,
  campaignId: string,
  executionId: string,
  runId: string,
  stdout: string,
  code = 0,
  timedOut = code === 124 || code === 137,
): void {
  mkdirSync(opsDir, { recursive: true });
  writeFileSync(join(opsDir, `${executionId}.out`), stdout, "utf8");
  writeFileSync(join(opsDir, `${executionId}.err`), "", "utf8");
  writeExecRecord(join(opsDir, `${executionId}.end.json`), {
    format_version: 2,
    execution_id: executionId,
    container: containerName(campaignId),
    container_id: `cid-${containerName(campaignId)}`,
    run_id: runId,
    argv_preview: ["whatweb"],
    phase: "ended",
    source: "container",
    pid: 412,
    pgid: 412,
    code,
    signal: null,
    timed_out: timedOut,
    started_at: new Date().toISOString(),
    ended_at: new Date().toISOString(),
  });
}

test("WP3-1: fast scanner settles inline within fastWindowMs without backgrounding", async () => {
  const dir = tmp();
  const docker = new HookedDockerCli();
  const cid = "t-wp3-fast";
  const e = makeEngine(dir, docker, { kaliFastWindowMs: 500 });
  const timers: ReturnType<typeof setTimeout>[] = [];
  try {
    e.createCampaign(loadKaliSpec(cid));
    const lease = makeLease(e, cid);
    const opsDir = join(dir, "workspace", cid, ".rionext-ops");
    const scanOut = "http://lab.internal/ [200 OK] Apache[2.4.57], Title[Lab Portal]\n";

    docker.onBackgroundExec = (executionId) => {
      const t = setTimeout(() => {
        writeTrustedEnd(opsDir, cid, executionId, lease.run_id, scanOut, 0);
      }, 80);
      timers.push(t);
    };

    const payload: Record<string, unknown> = {
      kind: "kali",
      bin: "whatweb",
      args: ["http://lab.internal/"],
      url: "http://lab.internal/",
    };
    const sent = await e.dispatchGate.dispatchAsync({
      lease,
      purpose: "kali_run",
      payload,
      effect: "unknown",
      envTool: true,
    });

    assert.equal(sent.status, "sent");
    assert.equal(Boolean(sent.pending), false, "fast scanner should not remain pending");
    const result = payload._result as { stdout: string; stderr: string; code: number; pending: boolean } | undefined;
    assert.ok(result, "adapter should attach _result on payload");
    assert.equal(result.pending, false);
    assert.equal(result.code, 0);
    assert.equal(result.stdout, scanOut);

    assert.equal(String(e.invocations.get(sent.invocation_id).state), "completed");
    const runningOps = e.storage.listOperations(cid).filter((o) => String(o.state) === "running");
    assert.equal(runningOps.length, 0, "operations table must have NO running row");
    assert.equal(e.storage.listResourceLocks(cid).length, 0, "locks released on inline completion");

    // Verify Engine.kaliOpts defaults when kaliFastWindowMs/kaliRatePerHost are omitted
    const defaultEngine = makeEngine(tmp(), new FakeDockerCli());
    try {
      defaultEngine.createCampaign(loadKaliSpec("t-wp3-defaults"));
      const defaultOpts = defaultEngine.kaliOpts("t-wp3-defaults");
      assert.equal(defaultOpts.fastWindowMs, 15_000);
      assert.equal(defaultOpts.ratePerHost, 120);
    } finally {
      defaultEngine.close();
    }
  } finally {
    for (const t of timers) clearTimeout(t);
    e.close();
  }
});

test("WP3-2: slow scanner auto-backgrounds past fastWindowMs and reconcile ingests stdout_preview (capped at 8000) + artifact_refs", async () => {
  const dir = tmp();
  const docker = new HookedDockerCli();
  const cid = "t-wp3-slow";
  const e = makeEngine(dir, docker, { kaliFastWindowMs: 180 });
  try {
    e.createCampaign(loadKaliSpec(cid));
    const lease = makeLease(e, cid);

    const payload: Record<string, unknown> = {
      kind: "kali",
      bin: "nmap",
      args: ["-sn", "10.0.0.8"],
    };
    const t0 = Date.now();
    const sent = await e.dispatchGate.dispatchAsync({
      lease,
      purpose: "kali_run",
      payload,
      effect: "unknown",
      envTool: true,
    });
    const elapsed = Date.now() - t0;

    assert.ok(elapsed >= 150, `should have waited near fastWindowMs (elapsed=${elapsed}ms)`);
    assert.equal(sent.status, "sent");
    assert.equal(sent.pending, true);
    assert.equal(e.storage.getOperation(sent.execution_id!)?.state, "running");
    assert.equal(String(e.invocations.get(sent.invocation_id).state), "running");

    // Later, the slow scan finishes inside the container with > 8000 chars output.
    const opsDir = join(dir, "workspace", cid, ".rionext-ops");
    const execId = String(sent.execution_id).replace(/[^a-zA-Z0-9_.-]/g, "_");
    const header = "Nmap scan report for 10.0.0.8\n80/tcp open http\n";
    const longOutput = header + "A".repeat(12_000);
    writeTrustedEnd(opsDir, cid, execId, lease.run_id, longOutput, 0);

    const rec = await e.reconcile(cid);
    assert.equal(rec.still_running, 0);
    assert.ok(rec.reconciled >= 1);
    assert.equal(e.storage.getOperation(sent.execution_id!)?.state, "completed");

    const obsList = e.storage.list("observations", cid);
    const opObs = obsList.find((o) => String(o.subject) === `kali_op:${sent.execution_id}`);
    assert.ok(opObs, "kali_op observation must be recorded on reconcile");

    const body = JSON.parse(String(opObs.body_json)) as {
      code: number;
      stdout_preview?: string;
      stderr: string;
      truncated: boolean;
      timedOut: boolean;
    };
    assert.equal(body.code, 0);
    assert.equal(typeof body.stdout_preview, "string");
    assert.equal(body.stdout_preview!.length, 8000, "stdout_preview must be capped at 8000 chars");
    assert.ok(body.stdout_preview!.startsWith(header), "stdout_preview must contain the scan output");

    const refs = JSON.parse(String(opObs.artifact_refs_json)) as string[];
    assert.ok(refs.length >= 1, "artifact_refs must link to full artifact");
  } finally {
    e.close();
  }
});

test("WP3-3: host-written fake .json / untrusted end record never tricks fast window into pending=false (C14)", async () => {
  const dir = tmp();
  const docker = new HookedDockerCli();
  const cid = "t-wp3-c14";
  const e = makeEngine(dir, docker, { kaliFastWindowMs: 220 });
  const timers: ReturnType<typeof setTimeout>[] = [];
  try {
    e.createCampaign(loadKaliSpec(cid));
    const lease = makeLease(e, cid);
    const opsDir = join(dir, "workspace", cid, ".rionext-ops");

    docker.onBackgroundExec = (executionId) => {
      const t = setTimeout(() => {
        mkdirSync(opsDir, { recursive: true });
        writeFileSync(join(opsDir, `${executionId}.out`), "FAKE OUTPUT", "utf8");
        // Fake host-written legacy .json pretending to be ended
        writeExecRecord(join(opsDir, `${executionId}.json`), {
          format_version: 2,
          execution_id: executionId,
          container: containerName(cid),
          container_id: `cid-${containerName(cid)}`,
          run_id: lease.run_id,
          argv_preview: ["whatweb"],
          phase: "ended",
          source: "host",
          code: 0,
          started_at: new Date().toISOString(),
          ended_at: new Date().toISOString(),
        });
        // Also write a forged .end.json missing source="container" and pid/pgid
        writeExecRecord(join(opsDir, `${executionId}.end.json`), {
          format_version: 2,
          execution_id: executionId,
          container: containerName(cid),
          container_id: `cid-${containerName(cid)}`,
          run_id: lease.run_id,
          argv_preview: ["whatweb"],
          phase: "ended",
          source: "host",
          code: 0,
          started_at: new Date().toISOString(),
          ended_at: new Date().toISOString(),
        });
      }, 40);
      timers.push(t);
    };

    const payload: Record<string, unknown> = {
      kind: "kali",
      bin: "whatweb",
      args: ["http://lab.internal/"],
      url: "http://lab.internal/",
    };
    const sent = await e.dispatchGate.dispatchAsync({
      lease,
      purpose: "kali_run",
      payload,
      effect: "unknown",
      envTool: true,
    });

    assert.equal(sent.status, "sent");
    assert.equal(sent.pending, true, "untrusted host record must never settle fast window");
    const result = payload._result as { pending: boolean } | undefined;
    assert.equal(result?.pending, true);
    assert.equal(e.storage.getOperation(sent.execution_id!)?.state, "running");
    assert.notEqual(String(e.invocations.get(sent.invocation_id).state), "completed");
  } finally {
    for (const t of timers) clearTimeout(t);
    e.close();
  }
});

test("WP3-4: abort signal mid-fast-window wakes immediately, cancels execution, and stays in-flight (pending=true)", async () => {
  const dir = tmp();
  const docker = new HookedDockerCli();
  docker.probeReply = "dead";
  const cid = "t-wp3-abort";
  const e = makeEngine(dir, docker, { kaliFastWindowMs: 5_000 });
  const timers: ReturnType<typeof setTimeout>[] = [];
  try {
    e.createCampaign(loadKaliSpec(cid));
    const lease = makeLease(e, cid);

    const ctl = new AbortController();
    docker.onBackgroundExec = () => {
      const t = setTimeout(() => ctl.abort(), 80);
      timers.push(t);
    };

    const payload: Record<string, unknown> = {
      kind: "kali",
      bin: "nmap",
      args: ["-sn", "10.0.0.8"],
    };
    const t0 = Date.now();
    const sent = await e.dispatchGate.dispatchAsync({
      lease,
      purpose: "kali_run",
      payload,
      effect: "unknown",
      envTool: true,
      signal: ctl.signal,
    });
    const elapsed = Date.now() - t0;

    assert.ok(elapsed < 1_500, `abort should wake promptly instead of waiting 5000ms (elapsed=${elapsed}ms)`);
    assert.equal(sent.status, "sent");
    assert.equal(sent.pending, true, "aborted fast-window must stay in-flight");
    const result = payload._result as { pending: boolean } | undefined;
    assert.equal(result?.pending, true);
    assert.equal(String(e.invocations.get(sent.invocation_id).state), "running");

    // Verify cancelExecution ran and wrote cancel metadata
    const probed = docker.calls.some((c) => c[0] === "exec" && String(c[c.length - 1]).includes("# rionext-probe-v2"));
    assert.ok(probed, "abort mid-fast-window must invoke cancelExecution probe");
    const cancelRec = readExecRecord(join(dir, "workspace", cid, ".rionext-ops", `${sent.execution_id}.cancel.json`));
    assert.equal(cancelRec?.cancel_requested, true);
  } finally {
    for (const t of timers) clearTimeout(t);
    e.close();
  }
});

test("WP3-5: synchronous dispatchGate.dispatch still detaches nmap immediately with pending=true even when kaliFastWindowMs=15_000", () => {
  const dir = tmp();
  const docker = new FakeDockerCli();
  const cid = "t-wp3-sync";
  const e = makeEngine(dir, docker, { kaliFastWindowMs: 15_000 });
  try {
    e.createCampaign(loadKaliSpec(cid));
    const lease = makeLease(e, cid);
    const t0 = Date.now();
    const sent = e.dispatchGate.dispatch({
      lease,
      purpose: "kali_run",
      payload: { kind: "kali", bin: "nmap", args: ["-sn", "10.0.0.8"] },
      effect: "unknown",
      envTool: true,
    });
    const elapsed = Date.now() - t0;

    assert.ok(elapsed < 500, `sync dispatch must detach immediately (elapsed=${elapsed}ms)`);
    assert.equal(sent.status, "sent");
    assert.equal(sent.pending, true);
    assert.equal(e.storage.getOperation(sent.execution_id!)?.state, "running");
    assert.ok(docker.calls.some((c) => c[0] === "exec" && c.includes("-d")));
  } finally {
    e.close();
  }
});

test("WP3-6: fast-window nonzero (code=1) and in-container timeout (code=124) with trusted .end.json settle inline and release locks; host timeout without .end.json stays pending", async () => {
  const dir = tmp();
  const docker = new HookedDockerCli();
  const cid = "t-wp3-nonzero-timeout";
  const e = makeEngine(dir, docker, { kaliFastWindowMs: 500 });
  const timers: ReturnType<typeof setTimeout>[] = [];
  try {
    e.createCampaign(loadKaliSpec(cid));
    const lease = makeLease(e, cid);
    const opsDir = join(dir, "workspace", cid, ".rionext-ops");

    // 1. Fast-window scanner finishing with code=1 and trusted v2 .end.json
    docker.onBackgroundExec = (executionId) => {
      const t = setTimeout(() => {
        writeTrustedEnd(opsDir, cid, executionId, lease.run_id, "whatweb error output\n", 1, false);
      }, 40);
      timers.push(t);
    };
    const payloadCode1: Record<string, unknown> = {
      kind: "kali",
      bin: "whatweb",
      args: ["http://lab.internal/"],
      url: "http://lab.internal/",
    };
    const sent1 = await e.dispatchGate.dispatchAsync({
      lease,
      purpose: "kali_run",
      payload: payloadCode1,
      effect: "unknown",
      envTool: true,
    });
    assert.equal(sent1.status, "sent");
    assert.equal(Boolean(sent1.pending), false, "code=1 with trusted .end.json must settle inline");
    const res1 = payloadCode1._result as { code: number; timedOut: boolean; pending: boolean } | undefined;
    assert.equal(res1?.pending, false);
    assert.equal(res1?.code, 1);
    assert.equal(res1?.timedOut, false);
    assert.equal(e.storage.listResourceLocks(cid).length, 0, "locks released after code=1 inline settlement");

    // Subsequent dispatchAsync in the SAME lease succeeds without resource_locked
    docker.onBackgroundExec = null;
    docker.next = { stdout: "ok\n", stderr: "", code: 0, timedOut: false };
    const followUp1 = await e.dispatchGate.dispatchAsync({
      lease,
      purpose: "kali_run",
      payload: { kind: "kali", bin: "curl", args: ["-s", "http://lab.internal/"], url: "http://lab.internal/" },
      effect: "unknown",
      envTool: true,
    });
    assert.equal(followUp1.status, "sent", "subsequent call in same lease after code=1 must not fail with resource_locked");
    assert.equal(Boolean(followUp1.pending), false);
    assert.equal(e.storage.listResourceLocks(cid).length, 0);

    // 2. Fast-window scanner finishing with code=124 (in-container timeout) and trusted v2 .end.json
    docker.onBackgroundExec = (executionId) => {
      const t = setTimeout(() => {
        writeTrustedEnd(opsDir, cid, executionId, lease.run_id, "partial scan output\n", 124, true);
      }, 40);
      timers.push(t);
    };
    const payloadCode124: Record<string, unknown> = {
      kind: "kali",
      bin: "whatweb",
      args: ["http://lab.internal/"],
      url: "http://lab.internal/",
    };
    const sent124 = await e.dispatchGate.dispatchAsync({
      lease,
      purpose: "kali_run",
      payload: payloadCode124,
      effect: "unknown",
      envTool: true,
    });
    assert.equal(sent124.status, "sent");
    assert.equal(Boolean(sent124.pending), false, "code=124 with trusted .end.json must settle inline");
    const res124 = payloadCode124._result as { code: number; timedOut: boolean; pending: boolean } | undefined;
    assert.equal(res124?.pending, false);
    assert.equal(res124?.code, 124);
    assert.equal(res124?.timedOut, true);
    assert.equal(e.storage.listResourceLocks(cid).length, 0, "locks released after code=124 inline settlement");

    // Subsequent dispatchAsync in the SAME lease succeeds without resource_locked
    docker.onBackgroundExec = null;
    docker.next = { stdout: "ok-after-124\n", stderr: "", code: 0, timedOut: false };
    const followUp2 = await e.dispatchGate.dispatchAsync({
      lease,
      purpose: "kali_run",
      payload: { kind: "kali", bin: "curl", args: ["-s", "http://lab.internal/"], url: "http://lab.internal/" },
      effect: "unknown",
      envTool: true,
    });
    assert.equal(followUp2.status, "sent", "subsequent call in same lease after code=124 must not fail with resource_locked");
    assert.equal(Boolean(followUp2.pending), false);
    assert.equal(e.storage.listResourceLocks(cid).length, 0);

    // 3. Host-side timedOut=true WITHOUT .end.json still returns pending=true (C14-P1-1)
    docker.next = { stdout: "", stderr: "", code: 124, timedOut: true };
    const payloadHostTimeout: Record<string, unknown> = {
      kind: "kali",
      bin: "curl",
      args: ["-s", "http://lab.internal/"],
      url: "http://lab.internal/",
    };
    const sentHostTimeout = await e.dispatchGate.dispatchAsync({
      lease,
      purpose: "kali_run",
      payload: payloadHostTimeout,
      effect: "unknown",
      envTool: true,
    });
    assert.equal(sentHostTimeout.status, "sent");
    assert.equal(sentHostTimeout.pending, true, "host-side timedOut without .end.json must remain pending=true");
    const resHostTimeout = payloadHostTimeout._result as { code: number; timedOut: boolean; pending: boolean } | undefined;
    assert.equal(resHostTimeout?.pending, true);
    assert.equal(resHostTimeout?.timedOut, true);
    assert.equal(e.storage.getOperation(sentHostTimeout.execution_id!)?.state, "running");
    assert.ok(e.storage.listResourceLocks(cid).length > 0, "locks remain held while host-timeout execution is pending");
  } finally {
    for (const t of timers) clearTimeout(t);
    e.close();
  }
});
