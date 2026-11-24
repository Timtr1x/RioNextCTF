/**
 * C14 real-script integration: execute the generated wrapper, probe, and
 * signal commands as real Linux processes. This is NOT Docker acceptance:
 * the container is a local temp root and the DockerCli fake only maps
 * exec/inspect onto local `sh`. Windows or a root account (where the
 * write-failure case is meaningless) skips explicitly.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { DockerCli, DockerExecResult, DockerRunOpts } from "../../src/tools/docker-cli.ts";
import { ContainerInitCoordinator } from "../../src/tools/container-init.ts";
import {
  KaliRuntime,
  probeCommand,
  readExecRecord,
  type ExecRecord,
  type KaliStartOpts,
} from "../../src/tools/kali-runtime.ts";

const OK: DockerExecResult = { stdout: "", stderr: "", code: 0, timedOut: false };

const IS_LINUX = process.platform === "linux";
function hasCmd(cmd: string): boolean {
  if (!IS_LINUX) return false;
  return spawnSync("sh", ["-c", `command -v ${cmd} >/dev/null 2>&1`], { timeout: 5_000 }).status === 0;
}
function statusCheck(command: string, expected: number): boolean {
  if (!IS_LINUX) return false;
  const r = spawnSync("sh", ["-c", `${command} >/dev/null 2>&1; [ $? -eq ${expected} ]`], { timeout: 10_000 });
  return r.status === 0;
}
const HAS_POSIX =
  IS_LINUX && hasCmd("sh") && statusCheck("timeout 5 sh -c 'exit 7'", 7);
const HAS_SETSID = HAS_POSIX && hasCmd("setsid") && statusCheck("setsid -w sh -c 'exit 7'", 7);
const IS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "rn-linux-wrap-"));
}

/** Owner-local init coordinator: the shared name is reused across cases. */
function localRuntime(docker: DockerCli): KaliRuntime {
  return new KaliRuntime(docker, new ContainerInitCoordinator());
}

function localOpts(dir: string): KaliStartOpts {
  const root = join(dir, "shared-root");
  mkdirSync(root, { recursive: true });
  return {
    campaignId: "local",
    workspaceHost: root,
    dbPath: join(dir, "rionext.sqlite"),
    secretsPath: join(dir, "provider-secrets.json"),
    artifactRoot: join(dir, "artifacts"),
    dataDir: dir,
    allowAssets: [],
    network: "none",
    capabilities: ["ctf"],
    cancelGraceMs: 200,
    shared: { name: "local-shared", mountHost: root, containerRoot: root },
  };
}

function opsPath(opts: KaliStartOpts, executionId: string, suffix: string): string {
  return join(opts.shared!.containerRoot, ".rionext-ops", `${executionId}${suffix}`);
}

async function waitFor(predicate: () => boolean, timeoutMs = 15_000, stepMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error("timed out waiting for condition");
}

function killMarkers(executionId: string): void {
  const script = [
    "for f in /proc/[0-9]*/environ; do",
    '  [ -r "$f" ] || continue',
    `  if tr '\\000' '\\n' < "$f" 2>/dev/null | grep -Fqx 'RIONEXT_EXEC=${executionId}'; then`,
    "    p=${f#/proc/}; p=${p%/environ}",
    '    kill -9 "$p" 2>/dev/null || true',
    "  fi",
    "done",
  ].join("\n");
  spawnSync("sh", ["-c", script], { timeout: 10_000 });
}

/**
 * Executes the generated wrapper/probe/signal scripts against a local
 * directory used as the container root. Only Docker's process boundary is
 * simulated; the shell code under test is the real generated code.
 */
class LocalShDocker implements DockerCli {
  readonly containers = new Map<string, { id: string; running: boolean; labels: Record<string, string> }>();
  readonly probeOutputs: string[] = [];
  readonly signalScripts: string[] = [];
  beforeForeground: (() => void) | null = null;

  available(): boolean {
    return true;
  }

  run(argv: string[], opts?: DockerRunOpts): DockerExecResult {
    return this.handle(argv, opts);
  }

  async runAsync(argv: string[], opts?: DockerRunOpts): Promise<DockerExecResult> {
    // Foreground wrapper execution must not block the Node event loop: the
    // test cancels while the wrapper is still running.
    if (argv[0] === "exec" && argv[1] === "-w") {
      const script = String(argv[argv.length - 1] ?? "");
      this.beforeForeground?.();
      return this.shellAsync([script], opts);
    }
    return this.handle(argv, opts);
  }

  private handle(argv: string[], opts?: DockerRunOpts): DockerExecResult {
    if (argv[0] === "image" && argv[1] === "inspect") return { ...OK, stdout: "sha256:local\n" };
    if (argv[0] === "run" && argv.includes("-d")) {
      const name = nameFrom(argv);
      if (name) this.containers.set(name, { id: `cid-${name}`, running: true, labels: labelsFrom(argv) });
      return { ...OK, stdout: name ?? "cid" };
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
      if (box) box.running = false;
      if (argv[0] === "rm") this.containers.delete(name);
      return { ...OK };
    }
    if (argv[0] === "exec") {
      const script = String(argv[argv.length - 1] ?? "");
      if (script.includes("# rionext-probe-v2")) {
        const r = this.shell(["-c", script], opts);
        const line = r.stdout.trim().split(/\r?\n/)[0] ?? "";
        if (line) this.probeOutputs.push(line);
        return r;
      }
      if (script.includes("# rionext-signal-v2")) {
        this.signalScripts.push(script);
        return this.shell(["-c", script], opts);
      }
      if (argv.includes("-d")) {
        const child = spawn("sh", [script], { detached: true, stdio: "ignore" });
        child.unref();
        return { ...OK };
      }
      if (argv[1] === "-w") {
        this.beforeForeground?.();
        return this.shell([script], opts);
      }
      return { ...OK };
    }
    return { ...OK };
  }

  private shellAsync(args: string[], opts?: DockerRunOpts): Promise<DockerExecResult> {
    return new Promise((resolve) => {
      const child = spawn("sh", args, { stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, opts?.timeoutMs ?? 60_000);
      timer.unref();
      child.stdout.on("data", (d) => {
        stdout += String(d);
      });
      child.stderr.on("data", (d) => {
        stderr += String(d);
      });
      child.on("error", () => {
        clearTimeout(timer);
        resolve({ stdout, stderr: `${stderr}\nspawn failed`, code: 1, timedOut, spawnFailed: true });
      });
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        resolve({
          stdout,
          stderr,
          code: code ?? (signal ? 128 + 15 : timedOut ? 124 : 1),
          timedOut,
        });
      });
    });
  }

  private shell(args: string[], opts?: DockerRunOpts): DockerExecResult {
    const r = spawnSync("sh", args, {
      encoding: "utf8",
      timeout: opts?.timeoutMs ?? 60_000,
      maxBuffer: 4_000_000,
    });
    const timedOut = r.error?.name === "ETIMEDOUT" || /ETIMEDOUT/.test(String(r.error ?? ""));
    return {
      stdout: String(r.stdout ?? ""),
      stderr: String(r.stderr ?? ""),
      code: r.status ?? (r.signal ? 128 + 15 : timedOut ? 124 : 1),
      timedOut,
    };
  }
}

function nameFrom(argv: string[]): string | null {
  const i = argv.indexOf("--name");
  return i >= 0 ? (argv[i + 1] ?? null) : null;
}

function labelsFrom(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== "--label") continue;
    const raw = argv[i + 1] ?? "";
    const eq = raw.indexOf("=");
    if (eq > 0) out[raw.slice(0, eq)] = raw.slice(eq + 1);
  }
  return out;
}

function readEnd(opts: KaliStartOpts, executionId: string): ExecRecord | null {
  return readExecRecord(opsPath(opts, executionId, ".end.json"));
}

test("probe command parses pgrp after the last ')' and does not filter markers by pgid", () => {
  const script = probeCommand("kali_probe", null, null, "/workspace/.rionext-ops/x.pid", "/workspace/.rionext-ops/x.pgid");
  assert.match(script, /r=\$\{st##\*\) \}/);
  assert.match(script, /echo "descendant \$mp \$mg"/);
  assert.doesNotMatch(script, /\[ "\$mg" = "\$G" \]/);
  assert.match(script, /pgid_of\(\)/);
});

test("Linux integration: generated wrapper records a normal foreground exit on a shared root", { skip: !HAS_POSIX }, async () => {
  const dir = tmp();
  const docker = new LocalShDocker();
  const rt = localRuntime(docker);
  const opts = localOpts(dir);
  const id = "kali_local_ok";
  const r = await rt.execAsync(opts, "sh", ["-c", "exit 0"], { executionId: id, timeout_ms: 30_000 });
  assert.equal(r.code, 0);

  const end = readEnd(opts, id);
  assert.ok(end, "container end record exists");
  assert.equal(end!.source, "container");
  assert.equal(end!.phase, "ended");
  assert.equal(end!.code, 0);
  assert.ok(end!.pid && end!.pgid, "real pid/pgid recorded");
  assert.equal(end!.container, "local-shared");
  assert.equal(end!.watchdog?.timeout_sec, 30);
  assert.ok(end!.watchdog?.kill_after_sec);
  // The host projection stays non-terminal.
  assert.equal(readExecRecord(opsPath(opts, id, ".json"))?.phase, "started");
  assert.equal(await rt.backgroundStatusAsync(opts, id), "completed");
  const ev = await rt.queryExecution(opts, id);
  assert.equal(ev.status, "completed");
  assert.match(ev.evidenceRef ?? "", /\.end\.json$/);
});

test("Linux integration: background wrapper records its end and collectBackground reads it", { skip: !HAS_POSIX }, async () => {
  const dir = tmp();
  const docker = new LocalShDocker();
  const rt = localRuntime(docker);
  const opts = localOpts(dir);
  const id = "kali_local_bg";
  await rt.execAsync(opts, "sh", ["-c", "echo hello; exit 0"], {
    executionId: id,
    timeout_ms: 30_000,
    background: true,
  });
  await waitFor(() => readEnd(opts, id) != null);
  const end = readEnd(opts, id)!;
  assert.equal(end.code, 0);
  assert.ok(end.pid && end.pgid);
  const collected = rt.collectBackground(opts, id);
  assert.equal(collected.code, 0);
  assert.match(collected.stdout, /hello/);
  assert.equal(await rt.backgroundStatusAsync(opts, id), "completed");
});

test("Linux integration: the in-container timeout uses KILL-after and records the watchdog", { skip: !HAS_POSIX }, async () => {
  const dir = tmp();
  const docker = new LocalShDocker();
  const rt = localRuntime(docker);
  const opts = localOpts(dir);
  const id = "kali_local_watchdog";
  const r = await rt.execAsync(opts, "sh", ["-c", "trap '' TERM; sleep 30"], {
    executionId: id,
    timeout_ms: 1_000,
  });
  assert.ok(r.code === 124 || r.code === 137, "timeout exits after the KILL-after grace");
  const end = readEnd(opts, id)!;
  assert.ok(end.code === 124 || end.code === 137);
  assert.equal(end.timed_out, true);
  assert.equal(end.watchdog?.timeout_sec, 1);
  assert.equal(end.watchdog?.kill_after_sec, 1);
});

test("Linux integration: a TERM-ignoring child stays unknown until KILL confirms", { skip: !HAS_SETSID }, async () => {
  const dir = tmp();
  const docker = new LocalShDocker();
  const rt = localRuntime(docker);
  const opts = localOpts(dir);
  const id = "kali_local_term";
  const running = rt.execAsync(opts, "sh", ["-c", "trap '' TERM; sleep 30"], {
    executionId: id,
    timeout_ms: 60_000,
  });
  try {
    await waitFor(() => existsSync(opsPath(opts, id, ".start.json")));
    assert.equal(await rt.cancelExecution(opts, id), "confirmed");
    await running.catch(() => undefined);
    assert.ok(
      docker.probeOutputs.some((o) => o.startsWith("descendant")),
      "the TERM-ignoring descendant was observed",
    );
    assert.equal(docker.signalScripts.length, 2, "TERM then KILL");
    assert.match(docker.signalScripts[0]!, /kill -TERM/);
    assert.match(docker.signalScripts[1]!, /kill -KILL/);
    assert.equal(readExecRecord(opsPath(opts, id, ".cancel.json"))?.cancel_confirmed, true);
    assert.equal(readEnd(opts, id), null, "cancellation never writes an end fact");
  } finally {
    killMarkers(id);
  }
});

test("Linux integration: a daemonized child in another pgid is found and killed", { skip: !HAS_SETSID }, async () => {
  const dir = tmp();
  const docker = new LocalShDocker();
  const rt = localRuntime(docker);
  const opts = localOpts(dir);
  const id = "kali_local_daemon";
  const command = `setsid sh -c "trap '' TERM; sleep 30" >/dev/null 2>&1; sleep 30`;
  const running = rt.execAsync(opts, "sh", ["-c", command], { executionId: id, timeout_ms: 60_000 });
  try {
    await waitFor(() => existsSync(opsPath(opts, id, ".start.json")));
    assert.equal(await rt.cancelExecution(opts, id), "confirmed");
    await running.catch(() => undefined);
    assert.ok(
      docker.probeOutputs.some((o) => o.startsWith("descendant")),
      "the daemon marker was found even though its pgid differed",
    );
    assert.equal(docker.signalScripts.length, 2);
    assert.equal(readExecRecord(opsPath(opts, id, ".cancel.json"))?.cancel_confirmed, true);
    assert.equal(readEnd(opts, id), null);
  } finally {
    killMarkers(id);
  }
});

test("Linux integration: start/end write failure never manufactures terminal evidence", { skip: !HAS_POSIX || IS_ROOT }, async () => {
  const dir = tmp();
  const docker = new LocalShDocker();
  const rt = localRuntime(docker);
  const opts = localOpts(dir);
  const id = "kali_local_nofiles";
  const ops = join(opts.shared!.containerRoot, ".rionext-ops");
  docker.beforeForeground = () => chmodSync(ops, 0o500);
  try {
    const r = await rt.execAsync(opts, "sh", ["-c", "exit 0"], { executionId: id, timeout_ms: 30_000 });
    assert.equal(r.code, 0);
  } finally {
    chmodSync(ops, 0o700);
  }
  assert.equal(readEnd(opts, id), null);
  assert.equal(readExecRecord(opsPath(opts, id, ".start.json")), null);
  assert.equal(readExecRecord(opsPath(opts, id, ".json"))?.phase, "started");
  const ev = await rt.queryExecution(opts, id);
  assert.equal(ev.status, "unknown");
  assert.equal(await rt.backgroundStatusAsync(opts, id), "unknown");
});
