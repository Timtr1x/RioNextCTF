/**
 * C14 / KP01–KP14: real execution evidence and cancellation confirmation.
 * A controlled Docker fake, not a real daemon: these tests prove the decision
 * table (trusted exit -> liveness probe -> container state) and the cancel
 * state machine (identity -> TERM -> grace -> KILL -> reliable recheck).
 * Real-Docker acceptance is separate and is not claimed here.
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { KaliEffectAdapter } from "../../src/tools/kali-adapter.ts";
import type { DockerCli, DockerExecResult, DockerRunOpts } from "../../src/tools/docker-cli.ts";
import {
  KaliRuntime,
  containerName,
  readExecRecord,
  writeExecRecord,
  type ExecRecord,
  type KaliStartOpts,
} from "../../src/tools/kali-runtime.ts";

const OK: DockerExecResult = { stdout: "", stderr: "", code: 0, timedOut: false };

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "rn-kp-"));
}

function optsFor(dir: string, campaignId: string, shared?: { name: string; mountHost: string }): KaliStartOpts {
  return {
    campaignId,
    workspaceHost: join(dir, "workspace", campaignId),
    dbPath: join(dir, "rionext.sqlite"),
    secretsPath: join(dir, "provider-secrets.json"),
    artifactRoot: join(dir, "artifacts"),
    dataDir: dir,
    allowAssets: [],
    network: "none",
    capabilities: ["ctf"],
    cancelGraceMs: 1,
    shared: shared ? { ...shared, containerRoot: `/workspace/${campaignId}` } : undefined,
  };
}

function ownedName(opts: KaliStartOpts): string {
  return opts.shared?.name ?? containerName(opts.campaignId);
}

function recordFor(
  executionId: string,
  container: string,
  phase: ExecRecord["phase"],
  containerId: string | null,
  extra: Partial<ExecRecord> = {},
): ExecRecord {
  return {
    format_version: 2,
    execution_id: executionId,
    container,
    ...(containerId ? { container_id: containerId } : {}),
    campaign_id: "kp",
    run_id: null,
    argv_preview: [],
    phase,
    source: phase === "intent" ? "host" : "container",
    started_at: new Date().toISOString(),
    ...extra,
  };
}

function writeRecord(dir: string, opts: KaliStartOpts, executionId: string, suffix: string, rec: ExecRecord): string {
  const ops = join(dir, "workspace", opts.campaignId, ".rionext-ops");
  mkdirSync(ops, { recursive: true });
  const path = join(ops, `${executionId}${suffix}`);
  writeExecRecord(path, rec);
  return path;
}

function recordPath(dir: string, opts: KaliStartOpts, executionId: string, suffix: string): string {
  return join(dir, "workspace", opts.campaignId, ".rionext-ops", `${executionId}${suffix}`);
}

/** Controlled Docker: containers with ids, scripted probe/signal replies. */
class ControlledDocker implements DockerCli {
  readonly calls: string[][] = [];
  readonly containers = new Map<string, { id: string; running: boolean; labels: Record<string, string> }>();
  readonly signalLog: { signal: string; script: string }[] = [];
  probeQueue: (DockerExecResult | string)[] = [];
  probeHandler: (() => DockerExecResult | string) | null = null;
  probeCalls = 0;
  foreground: DockerExecResult = { ...OK };
  background: DockerExecResult = { ...OK };
  throwExec = false;

  add(name: string, id = `cid-${name}`, running = true): void {
    this.containers.set(name, { id, running, labels: { "rionext.from": "master" } });
  }

  available(): boolean {
    return true;
  }

  run(argv: string[], opts?: DockerRunOpts): DockerExecResult {
    return this.handle(argv, opts);
  }

  async runAsync(argv: string[], opts?: DockerRunOpts): Promise<DockerExecResult> {
    return this.handle(argv, opts);
  }

  private handle(argv: string[], _opts?: DockerRunOpts): DockerExecResult {
    this.calls.push([...argv]);
    if (argv[0] === "image" && argv[1] === "inspect") return { ...OK, stdout: "sha256:master\n" };
    if (argv[0] === "run" && argv.includes("-d")) {
      const name = nameFrom(argv);
      if (!name) return { ...OK, stdout: "cid\n" };
      if (this.containers.has(name)) return { ...OK, code: 1, stderr: `Conflict. The container name "/${name}" is already in use.` };
      this.containers.set(name, { id: `cid-${name}`, running: true, labels: labelsFrom(argv) });
      return { ...OK, stdout: name };
    }
    if (argv[0] === "exec") {
      const script = String(argv[argv.length - 1] ?? "");
      if (script.includes("# rionext-probe-v2")) {
        this.probeCalls += 1;
        const raw = this.probeHandler ? this.probeHandler() : (this.probeQueue.shift() ?? "no_marker");
        return typeof raw === "string" ? { ...OK, stdout: `${raw}\n` } : raw;
      }
      if (script.includes("# rionext-signal-v2")) {
        const m = script.match(/SIG='([^']+)'/);
        this.signalLog.push({ signal: m?.[1] ?? "?", script });
        return { ...OK, stdout: "group_sent\n" };
      }
      if (argv.includes("-d")) return this.background;
      if (this.throwExec) throw new Error("docker exec crashed before any evidence");
      return this.foreground;
    }
    if (argv[0] === "inspect") {
      const name = argv[argv.length - 1] ?? "";
      const box = this.containers.get(name);
      if (!box) return { ...OK, code: 1, stderr: `Error: No such object: ${name}` };
      if (argv.some((a) => a.includes("Config.Labels"))) return { ...OK, stdout: JSON.stringify(box.labels) };
      if (argv.some((a) => a.includes("{{.Id}}"))) return { ...OK, stdout: `${box.id}\n` };
      return { ...OK, stdout: box.running ? "true\n" : "false\n" };
    }
    if (argv[0] === "kill" || argv[0] === "rm") {
      const name = argv[argv.length - 1] ?? "";
      const box = this.containers.get(name);
      if (box) {
        if (argv[0] === "rm") this.containers.delete(name);
        else box.running = false;
      }
      return { ...OK };
    }
    return { ...OK };
  }
}

function nameFrom(argv: string[]): string | null {
  const i = argv.indexOf("--name");
  return i >= 0 ? (argv[i + 1] ?? null) : null;
}

function labelsFrom(argv: string[]): Record<string, string> {
  const labels: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== "--label") continue;
    const raw = argv[i + 1] ?? "";
    const eq = raw.indexOf("=");
    if (eq > 0) labels[raw.slice(0, eq)] = raw.slice(eq + 1);
  }
  return labels;
}

function probeScripts(docker: ControlledDocker): string[][] {
  return docker.calls.filter((c) => c[0] === "exec" && String(c[c.length - 1]).includes("# rionext-probe-v2"));
}

test("KP01: a missing container without an exit record is unknown, and a legacy record without identity is not strong", async () => {
  const dir = tmp();
  const docker = new ControlledDocker();
  const rt = new KaliRuntime(docker);
  const opts = optsFor(dir, "kp01");
  const id = "kali_inv_kp01";
  // v2 intent identity exists, but the container vanished and no exit record did.
  writeRecord(dir, opts, id, ".intent.json", recordFor(id, ownedName(opts), "intent", "cid-gone"));
  // Even a v2-looking host ended record must never be terminal (only the
  // in-container end record with pid/pgid is).
  writeRecord(dir, opts, id, ".json", {
    format_version: 2,
    execution_id: id,
    container: ownedName(opts),
    container_id: "cid-gone",
    run_id: null,
    argv_preview: ["nmap"],
    phase: "ended",
    source: "host",
    started_at: new Date().toISOString(),
    ended_at: new Date().toISOString(),
    code: 0,
  });
  // A legacy record without identity is equally weak.
  writeRecord(dir, opts, `${id}_legacy`, ".json", {
    execution_id: `${id}_legacy`,
    container: ownedName(opts),
    run_id: null,
    argv_preview: ["nmap"],
    phase: "ended",
    started_at: new Date().toISOString(),
    ended_at: new Date().toISOString(),
    code: 0,
  });

  const adapter = new KaliEffectAdapter(rt, () => opts);
  const ev = await adapter.queryEvidence(id);
  assert.equal(ev.status, "unknown", "container missing + no trusted exit is unknown");
  assert.equal(await rt.backgroundStatusAsync(opts, id), "unknown");
  assert.equal(await rt.backgroundStatusAsync(opts, `${id}_legacy`), "unknown");
  assert.notEqual(await rt.cancelExecution(opts, id), "already_done", "host ended never means already_done");
});

test("KP02: a failed or empty probe is unknown and never confirms cancellation", async () => {
  const dir = tmp();
  const docker = new ControlledDocker();
  const rt = new KaliRuntime(docker);
  const opts = optsFor(dir, "kp02");
  const id = "kali_inv_kp02";
  const name = ownedName(opts);
  docker.add(name);
  writeRecord(dir, opts, id, ".start.json", recordFor(id, name, "started", `cid-${name}`, { pid: 100, pgid: 100 }));

  docker.probeQueue = [{ ...OK, code: 1, stderr: "daemon exploded" }, { ...OK, stdout: "" }];
  const adapter = new KaliEffectAdapter(rt, () => opts);
  assert.equal((await adapter.queryEvidence(id)).status, "unknown", "probe error is unknown");
  assert.equal((await adapter.queryEvidence(id)).status, "unknown", "empty probe output is unknown");
  docker.probeHandler = () => {
    throw new Error("probe threw");
  };
  assert.equal((await adapter.queryEvidence(id)).status, "unknown", "a thrown probe is unknown");
  docker.probeHandler = null;

  // A stale confirmed cancel must not survive an unknown attempt, and terminal
  // fields from an old record must not be copied into the cancel metadata.
  writeRecord(dir, opts, id, ".cancel.json", {
    format_version: 2,
    execution_id: id,
    container: name,
    container_id: `cid-${name}`,
    run_id: null,
    argv_preview: [],
    phase: "cancelled",
    source: "host",
    code: 9,
    ended_at: new Date().toISOString(),
    timed_out: true,
    cancel_requested: true,
    cancel_confirmed: true,
    started_at: new Date().toISOString(),
  });
  docker.probeQueue = [{ ...OK, code: 1, stderr: "daemon exploded" }];
  assert.equal(await rt.cancelExecution(opts, id), "unknown");
  assert.equal(docker.signalLog.length, 0, "a failed probe never authorizes a signal");
  const cancel = readExecRecord(recordPath(dir, opts, id, ".cancel.json"));
  assert.equal(cancel?.cancel_requested, true);
  assert.equal(cancel?.cancel_confirmed, false, "unknown clears a stale confirmation");
  assert.equal(cancel?.code, undefined);
  assert.equal(cancel?.ended_at, undefined);
  assert.equal(cancel?.timed_out, undefined);
  assert.equal(readExecRecord(recordPath(dir, opts, id, ".json"))?.cancel_confirmed, false);
});

test("KP03: a reused container name is unknown for query and cancel, and is never signaled", async () => {
  const dir = tmp();
  const docker = new ControlledDocker();
  const rt = new KaliRuntime(docker);
  const opts = optsFor(dir, "kp03");
  const id = "kali_inv_kp03";
  const name = ownedName(opts);
  docker.add(name, "cid-the-new-one");
  writeRecord(dir, opts, id, ".start.json", recordFor(id, name, "started", "cid-the-original", { pid: 100, pgid: 100 }));

  const adapter = new KaliEffectAdapter(rt, () => opts);
  const ev = await adapter.queryEvidence(id);
  assert.equal(ev.status, "unknown");
  assert.match(ev.status === "unknown" ? ev.reason : "", /name_reused/);

  const before = probeScripts(docker).length;
  assert.equal(await rt.cancelExecution(opts, id), "unknown");
  assert.equal(probeScripts(docker).length, before, "no probe against a reused name");
  assert.equal(docker.signalLog.length, 0);
});

test("KP03b: conflicting container ids in the records are unknown, not probed", async () => {
  const dir = tmp();
  const docker = new ControlledDocker();
  const rt = new KaliRuntime(docker);
  const opts = optsFor(dir, "kp03b");
  const id = "kali_inv_kp03b";
  const name = ownedName(opts);
  docker.add(name, "cid-current");
  writeRecord(dir, opts, id, ".intent.json", recordFor(id, name, "intent", "cid-a"));
  writeRecord(dir, opts, id, ".start.json", recordFor(id, name, "started", "cid-b", { pid: 100, pgid: 100 }));
  const adapter = new KaliEffectAdapter(rt, () => opts);
  const ev = await adapter.queryEvidence(id);
  assert.equal(ev.status, "unknown");
  assert.match(ev.status === "unknown" ? ev.reason : "", /identity_conflict/);
  const before = probeScripts(docker).length;
  assert.equal(await rt.cancelExecution(opts, id), "unknown");
  assert.equal(probeScripts(docker).length, before);
  assert.equal(docker.signalLog.length, 0);
});

test("KP04: PID reuse is unknown and never signals the new process", async () => {
  const dir = tmp();
  const docker = new ControlledDocker();
  const rt = new KaliRuntime(docker);
  const opts = optsFor(dir, "kp04");
  const id = "kali_inv_kp04";
  const name = ownedName(opts);
  docker.add(name);
  writeRecord(dir, opts, id, ".start.json", recordFor(id, name, "started", `cid-${name}`, { pid: 321, pgid: 321 }));

  docker.probeQueue = ["pid_mismatch 321"];
  const adapter = new KaliEffectAdapter(rt, () => opts);
  const ev = await adapter.queryEvidence(id);
  assert.equal(ev.status, "unknown");
  assert.match(ev.status === "unknown" ? ev.reason : "", /pid_reused/);

  docker.probeQueue = ["pid_mismatch 321"];
  assert.equal(await rt.cancelExecution(opts, id), "unknown");
  assert.equal(docker.signalLog.length, 0);
  assert.notEqual(readExecRecord(recordPath(dir, opts, id, ".cancel.json"))?.cancel_confirmed, true);
});

test("KP05: TERM that is not enough escalates to KILL; only a reliable dead probe confirms", async () => {
  const dir = tmp();
  const docker = new ControlledDocker();
  const rt = new KaliRuntime(docker);
  const opts = optsFor(dir, "kp05");
  const id = "kali_inv_kp05";
  const name = ownedName(opts);
  docker.add(name);
  const startPath = writeRecord(
    dir,
    opts,
    id,
    ".start.json",
    recordFor(id, name, "started", `cid-${name}`, { pid: 222, pgid: 222 }),
  );

  docker.probeQueue = ["alive 222 222", "alive 222 222", "dead"];
  assert.equal(await rt.cancelExecution(opts, id), "confirmed");
  assert.deepEqual(
    docker.signalLog.map((s) => s.signal),
    ["TERM", "KILL"],
  );
  assert.match(docker.signalLog[0]!.script, /kill -TERM "-\$G"/);
  assert.match(docker.signalLog[1]!.script, /kill -KILL "-\$G"/);

  const cancel = readExecRecord(recordPath(dir, opts, id, ".cancel.json"));
  assert.equal(cancel?.cancel_requested, true);
  assert.equal(cancel?.cancel_confirmed, true);
  assert.equal(readExecRecord(recordPath(dir, opts, id, ".json"))?.cancel_confirmed, true);
  // Cancellation metadata never rewrites the container facts as ended.
  assert.equal(readExecRecord(startPath)?.phase, "started");
  assert.equal(readExecRecord(recordPath(dir, opts, id, ".end.json")), null);
});

test("KP06: killing the host CLI does not end the record; a later container exit still completes", async () => {
  const dir = tmp();
  const docker = new ControlledDocker();
  const rt = new KaliRuntime(docker);
  const opts = { ...optsFor(dir, "kp06"), controllerGeneration: 3, fence: 9 };
  const id = "kali_inv_kp06";
  docker.add(ownedName(opts)); // the init fast path must not abort before exec
  const ctl = new AbortController();
  ctl.abort();
  docker.foreground = { ...OK, code: 1, aborted: true };
  docker.probeQueue = ["dead"]; // the cancel probe finds no live process
  await rt.execAsync(opts, "bash", ["x"], { executionId: id, signal: ctl.signal });

  assert.equal(readExecRecord(recordPath(dir, opts, id, ".json"))?.phase, "started", "host abort wrote no ended record");
  assert.equal(readExecRecord(recordPath(dir, opts, id, ".end.json")), null);
  const intent = readExecRecord(recordPath(dir, opts, id, ".intent.json"));
  assert.equal(intent?.controller_generation, 3);
  assert.equal(intent?.fence, 9);
  assert.equal(intent?.container_id, `cid-${ownedName(opts)}`);

  // The container wrapper finishes normally after the host was killed.
  writeRecord(
    dir,
    opts,
    id,
    ".end.json",
    recordFor(id, ownedName(opts), "ended", `cid-${ownedName(opts)}`, {
      pid: 400,
      pgid: 400,
      code: 0,
      signal: null,
      timed_out: false,
      ended_at: new Date().toISOString(),
    }),
  );
  const adapter = new KaliEffectAdapter(rt, () => opts);
  assert.equal((await adapter.queryEvidence(id)).status, "completed");
});

test("KP07: a foreground launch crash without a container record stays unknown", async () => {
  const dir = tmp();
  const docker = new ControlledDocker();
  const rt = new KaliRuntime(docker);
  const opts = optsFor(dir, "kp07");
  const id = "kali_inv_kp07";
  docker.foreground = { ...OK, code: 1, stderr: "docker exec crashed", spawnFailed: true };
  await rt.execAsync(opts, "bash", ["x"], { executionId: id });
  assert.equal(readExecRecord(recordPath(dir, opts, id, ".json"))?.phase, "started");
  assert.equal(readExecRecord(recordPath(dir, opts, id, ".end.json")), null);
  const wrapper = join(dir, "workspace", "kp07", ".rionext-ops", `${id}.sh`);
  const script = readFileSync(wrapper, "utf8");
  assert.match(script, /rionext unified exec wrapper v2/);
  assert.match(script, /write_atomic "\$START"/);
  assert.match(script, /write_atomic "\$END"/);
  assert.match(script, /\.tmp\.\$\$\./); // tmp names include the wrapper pid
  assert.match(script, /timeout -k "\$KILL_AFTER" "\$CAP"/);
  assert.match(script, /"watchdog":\{"timeout_sec":/);
  assert.match(script, /REST=\$\{STAT##\*\) \}/);

  docker.probeQueue = ["no_marker"];
  const adapter = new KaliEffectAdapter(rt, () => opts);
  const ev = await adapter.queryEvidence(id);
  assert.equal(ev.status, "unknown", "host spawn failure proves nothing about the process");
});

test("KP08: a background wrapper crash without a container record stays unknown", async () => {
  const dir = tmp();
  const docker = new ControlledDocker();
  const rt = new KaliRuntime(docker);
  const opts = optsFor(dir, "kp08");
  const id = "kali_inv_kp08";
  const sent = await rt.execAsync(opts, "cat", ["x"], { executionId: id, background: true });
  assert.equal(sent.pending, true);
  // The fake accepted docker exec -d but the wrapper never wrote start/end.
  assert.equal(readExecRecord(recordPath(dir, opts, id, ".start.json")), null);
  assert.equal(readExecRecord(recordPath(dir, opts, id, ".end.json")), null);
  const script = readFileSync(join(dir, "workspace", "kp08", ".rionext-ops", `${id}.sh`), "utf8");
  assert.match(script, /rionext unified exec wrapper v2/);
  assert.match(script, /BACKGROUND=1/);
  assert.match(script, /write_atomic "\$START"/);
  assert.match(script, /write_atomic "\$END"/);

  // collectBackground may return output/code, but it must not manufacture an
  // ended record when the container wrote neither end nor exit.
  rt.collectBackground(opts, id);
  assert.equal(readExecRecord(recordPath(dir, opts, id, ".json"))?.phase, "started");
  assert.equal(readExecRecord(recordPath(dir, opts, id, ".end.json")), null);

  docker.probeQueue = ["no_marker"];
  const adapter = new KaliEffectAdapter(rt, () => opts);
  assert.equal((await adapter.queryEvidence(id)).status, "unknown");
});

test("KP09: half-written and concurrent records are ignored; only a complete end record is evidence", async () => {
  const dir = tmp();
  const docker = new ControlledDocker();
  const rt = new KaliRuntime(docker);
  const opts = optsFor(dir, "kp09");
  const id = "kali_inv_kp09";
  const name = ownedName(opts);
  docker.add(name);
  const endPath = recordPath(dir, opts, id, ".end.json");
  mkdirSync(join(dir, "workspace", "kp09", ".rionext-ops"), { recursive: true });
  writeFileSync(endPath, '{"format_version":2,"execution_id":"kali_inv_kp09"');
  writeFileSync(`${endPath}.tmp-orphan`, '{"half":true');
  writeRecord(dir, opts, id, ".intent.json", recordFor(id, name, "intent", `cid-${name}`));

  docker.probeQueue = ["no_marker"];
  const adapter = new KaliEffectAdapter(rt, () => opts);
  assert.equal((await adapter.queryEvidence(id)).status, "unknown");
  assert.equal(readExecRecord(endPath), null, "a truncated record is not parsed");

  await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      Promise.resolve().then(() =>
        writeExecRecord(endPath, recordFor(id, name, "ended", `cid-${name}`, { pid: 500 + i, pgid: 500 + i, code: i, ended_at: new Date().toISOString() })),
      ),
    ),
  );
  const winner = readExecRecord(endPath);
  assert.ok(winner, "the last complete atomic write is readable");
  assert.equal(winner.phase, "ended");
  const leftover = readdirSync(join(dir, "workspace", "kp09", ".rionext-ops")).filter((f) => f.includes(".tmp-") && !f.endsWith(".tmp-orphan"));
  assert.deepEqual(leftover, [], "temporary files are removed after rename");

  writeExecRecord(endPath, recordFor(id, name, "ended", `cid-${name}`, { pid: 600, pgid: 600, code: 0, signal: null, ended_at: new Date().toISOString() }));
  assert.equal((await adapter.queryEvidence(id)).status, "completed");
});

test("KP10: a generic send throw caches no failed evidence; the query stays honest", async () => {
  const dir = tmp();
  const docker = new ControlledDocker();
  const rt = new KaliRuntime(docker);
  const opts = optsFor(dir, "kp10");
  const id = "kali_kp10";
  docker.throwExec = true;
  const adapter = new KaliEffectAdapter(rt, () => opts);
  await assert.rejects(() => adapter.sendAsync("kp10", { kind: "kali", bin: "cat", args: ["x"] }));
  assert.equal(readExecRecord(recordPath(dir, opts, id, ".json"))?.phase, "started");

  docker.probeQueue = ["no_marker"];
  const ev = await adapter.queryEvidence(id);
  assert.equal(ev.status, "unknown", "a throw is not a failed effect");
  assert.notEqual(ev.status, "failed");
});

test("KP11: a shared container query probes the shared name, never a derived per-campaign name", async () => {
  const dir = tmp();
  const docker = new ControlledDocker();
  const rt = new KaliRuntime(docker);
  const shared = { name: "rionext-kali-contest", mountHost: join(dir, "workspace") };
  const opts = optsFor(dir, "kp11", shared);
  const id = "kali_inv_kp11";
  docker.add(shared.name);
  writeRecord(
    dir,
    opts,
    id,
    ".start.json",
    recordFor(id, shared.name, "started", `cid-${shared.name}`, { pid: 700, pgid: 700 }),
  );
  docker.probeQueue = ["alive 700 700"];

  const adapter = new KaliEffectAdapter(rt, () => opts);
  const ev = await adapter.queryEvidence(id);
  assert.equal(ev.status, "running");
  assert.match(ev.status === "running" ? ev.evidenceRef : "", /\.start\.json$/);
  const names = docker.calls.filter((c) => c[0] === "inspect" || c[0] === "exec").map((c) => c[c.length - 1]);
  assert.ok(names.some((n) => String(n).includes(shared.name) || String(n).includes("rionext-kali-contest")));
  assert.equal(docker.calls.some((c) => c.includes(containerName("kp11"))), false, "no per-campaign container was touched");
});

test("KP12: a browser receipt without an execution record stays unknown, not completed", async () => {
  const dir = tmp();
  const docker = new ControlledDocker();
  const rt = new KaliRuntime(docker);
  const opts = optsFor(dir, "kp12");
  const adapter = new KaliEffectAdapter(rt, () => opts);
  const sent = await adapter.sendAsync("kp12", { kind: "playwright", op: "snapshot" });
  assert.equal(sent.pending, true, "an empty browser receipt is not a completed action");
  docker.probeQueue = ["no_marker"];
  const ev = await adapter.queryEvidence("kali_inv_kp12");
  assert.equal(ev.status, "unknown", "a code-0 browser receipt is not an execution-end fact");
});

test("KP13: a trusted container end record outranks liveness and container state", async () => {
  const dir = tmp();
  const docker = new ControlledDocker();
  const rt = new KaliRuntime(docker);
  const opts = optsFor(dir, "kp13");
  const id = "kali_inv_kp13";
  const name = ownedName(opts);
  docker.add(name); // the container is still running
  writeRecord(
    dir,
    opts,
    id,
    ".end.json",
    recordFor(id, name, "ended", `cid-${name}`, {
      pid: 800,
      pgid: 800,
      code: 7,
      signal: null,
      timed_out: false,
      ended_at: new Date().toISOString(),
    }),
  );
  docker.probeQueue = ["alive 800 800"];

  const adapter = new KaliEffectAdapter(rt, () => opts);
  const ev = await adapter.queryEvidence(id);
  assert.equal(ev.status, "failed");
  assert.equal(ev.status === "failed" ? ev.effect : "", "possible");
  assert.match(ev.status === "failed" ? ev.evidenceRef : "", /\.end\.json$/);
  assert.equal(docker.probeCalls, 0, "the exit record is consulted before probing");
  assert.equal(await rt.backgroundStatusAsync(opts, id), "failed");
});

test("C14-P1-1: aborted/timedOut/spawnFailed foreground results are in-flight, not completed", async () => {
  const dir = tmp();
  const docker = new ControlledDocker();
  const rt = new KaliRuntime(docker);
  const opts = optsFor(dir, "p11");
  const name = ownedName(opts);
  docker.add(name);
  const adapter = new KaliEffectAdapter(rt, () => opts);

  docker.foreground = { ...OK, timedOut: true };
  const timedOut = await adapter.sendAsync("p11a", { kind: "kali", bin: "bash", args: ["-c", "true"] });
  assert.equal(timedOut.pending, true, "host timeout cannot settle");

  docker.foreground = { ...OK, code: 1, spawnFailed: true };
  const spawnFailed = await adapter.sendAsync("p11b", { kind: "kali", bin: "bash", args: ["-c", "true"] });
  assert.equal(spawnFailed.pending, true, "spawn failure cannot settle");

  // The fake ignores the signal and even returns code 0; the runtime must
  // still mark the host side aborted and the adapter must keep it in flight.
  // The cancel probe also fails, so cancellation itself stays unknown.
  docker.foreground = { ...OK, code: 0 };
  docker.probeQueue = [{ ...OK, code: 1, stderr: "probe failed" }];
  const ctl = new AbortController();
  ctl.abort();
  const aborted = await adapter.sendAsync("p11c", { kind: "kali", bin: "bash", args: ["-c", "true"] }, ctl.signal);
  assert.equal(aborted.pending, true, "abort + unknown cancel cannot settle");
  assert.notEqual(
    readExecRecord(recordPath(dir, opts, "kali_p11c", ".cancel.json"))?.cancel_confirmed,
    true,
  );

  // Compatibility shortcut: an ordinary attached code-0 result stays settled
  // even when the fake wrapper did not create an end record.
  docker.foreground = { ...OK, code: 0, stderr: "" };
  const normal = await adapter.sendAsync("p11d", { kind: "kali", bin: "bash", args: ["-c", "true"] });
  assert.equal(normal.pending, false, "normal host-attached code 0 remains the settled fast path");
});

test("C14: a failed background exec -d with unknown cancel stays in flight (async and sync)", async () => {
  const dir = tmp();
  const docker = new ControlledDocker();
  const rt = new KaliRuntime(docker);
  const opts = { ...optsFor(dir, "p11bg"), allowAssets: ["10.0.0.1"] };
  const name = ownedName(opts);
  docker.add(name);
  const adapter = new KaliEffectAdapter(rt, () => opts);
  const args = ["-q", "--spider", "http://10.0.0.1/"];

  docker.background = { ...OK, code: 1, stderr: "docker exec -d failed" };
  docker.probeQueue = [{ ...OK, code: 1, stderr: "probe failed" }];
  const sent = await adapter.sendAsync("p11bg", { kind: "kali", bin: "wget", args });
  assert.equal(sent.pending, true, "exec -d failure + unknown cancel remains in flight");
  assert.notEqual(
    readExecRecord(recordPath(dir, opts, "kali_p11bg", ".cancel.json"))?.cancel_confirmed,
    true,
  );

  docker.probeQueue = [{ ...OK, code: 1, stderr: "probe failed" }];
  const sync = rt.exec(opts, "wget", args, { executionId: "kali_p11bgs", background: true });
  assert.equal(sync.pending, true, "the sync path also cancels before deciding");
  assert.notEqual(
    readExecRecord(recordPath(dir, opts, "kali_p11bgs", ".cancel.json"))?.cancel_confirmed,
    true,
  );
});

test("C14: exec -d failure with a trusted end returns in-flight for both async and sync", async () => {
  const dir = tmp();
  const docker = new ControlledDocker();
  const rt = new KaliRuntime(docker);
  const opts = optsFor(dir, "p11end");
  const name = ownedName(opts);
  docker.add(name);
  const ended = (id: string) =>
    recordFor(id, name, "ended", `cid-${name}`, {
      pid: 111,
      pgid: 111,
      code: 0,
      signal: null,
      timed_out: false,
      ended_at: new Date().toISOString(),
    });

  docker.background = { ...OK, code: 1, stderr: "docker exec -d failed" };
  const asyncId = "kali_p11end_async";
  writeRecord(dir, opts, asyncId, ".end.json", ended(asyncId));
  const asyncOut = await rt.execAsync(opts, "cat", ["x"], { executionId: asyncId, background: true });
  assert.equal(asyncOut.pending, true, "already_done keeps the launch in flight for end recovery");
  assert.equal(rt.containerEndStatus(opts, asyncId), "completed");

  docker.background = { ...OK, code: 1, stderr: "docker exec -d failed" };
  const syncId = "kali_p11end_sync";
  writeRecord(dir, opts, syncId, ".end.json", ended(syncId));
  const syncOut = rt.exec(opts, "cat", ["x"], { executionId: syncId, background: true });
  assert.equal(syncOut.pending, true, "the sync path also keeps already_done in flight");
  assert.equal(rt.containerEndStatus(opts, syncId), "completed");
});

test("KP14: cancel without a record issues a bounded probe and confirms nothing it cannot prove", async () => {
  const dir = tmp();
  const docker = new ControlledDocker();
  const rt = new KaliRuntime(docker);
  const opts = optsFor(dir, "kp14");
  const id = "kali_inv_kp14";
  const name = ownedName(opts);
  docker.add(name);
  docker.probeQueue = ["no_marker"];
  assert.equal(await rt.cancelExecution(opts, id), "unknown");
  assert.equal(docker.probeCalls, 1, "a bounded query was issued even without a record");
  assert.equal(docker.signalLog.length, 0);
  const cancel = readExecRecord(recordPath(dir, opts, id, ".cancel.json"));
  assert.equal(cancel?.cancel_requested, true);
  assert.notEqual(cancel?.cancel_confirmed, true);
  assert.equal(readExecRecord(recordPath(dir, opts, id, ".end.json")), null);
});
