import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DomainError } from "../domain/errors.ts";
import { hashJson } from "../domain/fingerprint.ts";
import { ContainerInitCoordinator, processInitCoordinator } from "./container-init.ts";
import type { DockerCli, DockerExecResult } from "./docker-cli.ts";
import { ProcessDockerCli } from "./docker-cli.ts";
import { checkEgress, checkRedirect, isLoopbackHost, parseAllowList, parseDestination, type AllowEntry, type ResolveFn } from "./egress.ts";
import {
  assertKaliArgv,
  DEFAULT_KALI_LIMITS,
  KALI_IMAGE,
  KALI_KEEPER_NAME,
  KALI_MASTER_TAG,
  PLAYWRIGHT_OPS,
  shouldBackgroundKali,
  workspaceRelPath,
  type ToolCapability,
} from "./kali-profile.ts";

/**
 * Shared-container mode (contest supervisor): several campaigns exec into ONE
 * container. The container mounts `mountHost` (the workspace parent dir) at
 * /workspace; each campaign's container-side root is `containerRoot`
 * (/workspace/<campaignId>). Host-side paths (workspaceHost, opFiles, artifact
 * staging) stay per-campaign and are unchanged.
 */
export interface KaliSharedSpec {
  name: string;
  mountHost: string;
  containerRoot: string;
}

export interface KaliStartOpts {
  campaignId: string;
  workspaceHost: string;
  dbPath: string;
  secretsPath: string;
  artifactRoot: string;
  dataDir: string;
  allowAssets: string[];
  network: "none" | "allowlist" | "bridge";
  image?: string;
  resolve?: ResolveFn;
  /** Resolved tool capabilities drive the binary allowlist; absent means legacy web. */
  capabilities?: ToolCapability[];
  /** Per-run private working directory under the campaign root (C4). */
  runId?: string;
  /** Controller generation / run fence when the caller has them (C14). */
  controllerGeneration?: number | null;
  fence?: number | null;
  /** Grace between TERM and KILL during cancellation; tests inject a small value. */
  cancelGraceMs?: number;
  shared?: KaliSharedSpec;
  /** Container resource overrides; defaults come from DEFAULT_KALI_LIMITS. */
  limits?: { memory?: string; cpus?: string };
}

export interface ContainerSpec {
  name: string;
  argv: string[];
  mounts: { host: string; container: string; mode: "rw" | "ro" }[];
  env: Record<string, string>;
  network: string;
  image: string;
  /** Config identity: same container name + different fingerprint is a conflict. */
  fingerprint: string;
}

export function containerName(campaignId: string): string {
  return `rionext-kali-${campaignId.replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 40)}`;
}

export function dockerVolumePath(hostPath: string): string {
  const n = hostPath.replace(/\\/g, "/");
  const m = n.match(/^([A-Za-z]):(.*)$/);
  if (m) return `/${m[1]!.toLowerCase()}${m[2]}`;
  return n;
}

const here = dirname(fileURLToPath(import.meta.url));

/** Host entrypoint overlay. Avoids rebuilding the 12.9GB master for script-only fixes. */
export function kaliEntrypointHost(): string | undefined {
  const candidates = [
    join(process.cwd(), "docker/kali/entrypoint.sh"),
    join(here, "../../../docker/kali/entrypoint.sh"),
    join(here, "../../../../docker/kali/entrypoint.sh"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return undefined;
}

function forbiddenMount(host: string, forbidden: string[]): boolean {
  const a = host.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return forbidden.some((f) => {
    const b = f.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    if (!b) return false;
    // Mounting the secret itself, or a parent of it, would leak controller files.
    return a === b || b.startsWith(`${a}/`);
  });
}

export function buildContainerSpec(opts: KaliStartOpts): ContainerSpec {
  const name = opts.shared?.name ?? containerName(opts.campaignId);
  const mountHost = opts.shared?.mountHost ?? opts.workspaceHost;
  const containerRoot = opts.shared?.containerRoot ?? "/workspace";
  mkdirSync(mountHost, { recursive: true });
  const workspace = dockerVolumePath(mountHost);
  const forbidden = [opts.dbPath, opts.secretsPath, opts.artifactRoot, opts.dataDir].filter(Boolean);
  if (forbiddenMount(mountHost, forbidden.filter((p) => p !== mountHost))) {
    throw new DomainError("kali_mount", "workspace collides with controller paths", "denied");
  }
  const env: Record<string, string> = {
    HOME: "/home/rionext",
    LANG: "C.UTF-8",
    RIONEXT_CAMPAIGN: opts.campaignId,
    PLAYWRIGHT_BROWSERS_PATH: "/opt/pw-browsers",
    DISABLE_UPDATE_CHECK: "true",
  };
  const mounts = [{ host: mountHost, container: "/workspace", mode: "rw" as const }];
  const argv: string[] = [
    "run",
    "-d",
    "--name",
    name,
    "--hostname",
    "kali",
    "--workdir",
    containerRoot,
    "--memory",
    opts.limits?.memory ?? DEFAULT_KALI_LIMITS.memory,
    "--cpus",
    opts.limits?.cpus ?? DEFAULT_KALI_LIMITS.cpus,
    "--pids-limit",
    String(DEFAULT_KALI_LIMITS.pids),
    "--cap-drop",
    "ALL",
    "--cap-add",
    "NET_RAW",
    "--cap-add",
    "NET_BIND_SERVICE",
    "--security-opt",
    "no-new-privileges=true",
    "--tmpfs",
    "/tmp:rw,nosuid,size=512m",
    "--tmpfs",
    "/dev/shm:rw,size=512m",
    "--shm-size",
    "512m",
    "-v",
    `${workspace}:/workspace:rw`,
  ];
  const entrypointHost = kaliEntrypointHost();
  if (entrypointHost) {
    argv.push("-v", `${dockerVolumePath(entrypointHost)}:/usr/local/bin/rionext-entrypoint:ro`);
    // Windows bind mounts often lack +x; sh can still run the overlay.
    argv.push("--entrypoint", "/bin/sh");
  }
  const network = opts.network === "none" ? "none" : "bridge";
  argv.push("--network", network);
  if (opts.network === "allowlist") {
    const ips = collectAllowIps(opts.allowAssets, opts.resolve ?? defaultResolve);
    env.RIONEXT_ALLOW_IPS = ips.join(",");
  }
  for (const [k, v] of Object.entries(env)) {
    argv.push("-e", `${k}=${v}`);
  }
  // The fingerprint pins the config identity of this container name: image,
  // mounts, network and the security-relevant limits. Two different configs
  // sharing one name is an explicit conflict, never a silent rebuild. The
  // --workdir is intentionally excluded: for shared containers it is the first
  // creator's per-campaign root, while every exec passes its own -w anyway.
  const fingerprint = hashJson({
    image: opts.image ?? KALI_IMAGE,
    network,
    mountHost: dockerVolumePath(mountHost),
    memory: opts.limits?.memory ?? DEFAULT_KALI_LIMITS.memory,
    cpus: opts.limits?.cpus ?? DEFAULT_KALI_LIMITS.cpus,
    pids: DEFAULT_KALI_LIMITS.pids,
    entrypoint: Boolean(entrypointHost),
  });
  argv.push("--label", `rionext.campaign=${opts.campaignId}`);
  argv.push("--label", "rionext.from=master");
  argv.push("--label", `rionext.fp=${fingerprint}`);
  if (entrypointHost) {
    argv.push(opts.image ?? KALI_IMAGE, "/usr/local/bin/rionext-entrypoint", "sleep", "infinity");
  } else {
    argv.push(opts.image ?? KALI_IMAGE, "sleep", "infinity");
  }
  assertNoSecretEnv(env);
  assertMountsSafe(mounts, forbidden);
  return { name, argv, mounts, env, network, image: opts.image ?? KALI_IMAGE, fingerprint };
}

export function collectAllowIps(assets: string[], resolve: ResolveFn): string[] {
  const allow = parseAllowList(assets);
  const ips = new Set<string>();
  for (const e of allow) {
    if (e.cidr) {
      const base = e.cidr.split("/")[0];
      if (base) ips.add(base);
    }
    if (e.host) {
      try {
        for (const ip of resolve(e.host)) ips.add(ip);
      } catch {
        // host-only entries still go through gateway DNS check at exec time
      }
    }
  }
  return [...ips];
}

const resolveCache = new Map<string, string[]>();

function isIpv4(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

/** Parse `getent hosts` / similar lines: `117.21.200.176  alias fqdn`. */
export function parseGetentHosts(stdout: string): string[] {
  const ips: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const ip = line.trim().split(/\s+/)[0];
    if (ip && isIpv4(ip)) ips.push(ip);
  }
  return [...new Set(ips)];
}

/**
 * OS GetAddrInfo (`dns.lookup`), not c-ares `resolve4`.
 * resolve4 walks every adapter DNS server and stops on REFUSED, so a stale
 * VMware/campus resolver can fail while Windows lookup still works.
 */
export function systemLookup4(host: string): string[] {
  const script = `require("node:dns").lookup(${JSON.stringify(host)},{family:4,all:true},(e,a)=>{if(e){process.stderr.write(String(e.message||e));process.exit(1)}process.stdout.write((a||[]).map((x)=>x.address).join("\\n"))})`;
  const r = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", timeout: 5_000, windowsHide: true });
  if (r.status !== 0) return [];
  return [...new Set(String(r.stdout).split(/\s+/).map((s) => s.trim()).filter((s) => isIpv4(s)))];
}

function dockerResolve4(host: string): string[] {
  const r = spawnSync(
    "docker",
    ["run", "--rm", "--network", "bridge", "--entrypoint", "getent", KALI_IMAGE, "hosts", host],
    { encoding: "utf8", timeout: 20_000, windowsHide: true },
  );
  if ((r.status ?? 1) !== 0) return [];
  return parseGetentHosts(String(r.stdout ?? ""));
}

function defaultResolve(host: string): string[] {
  if (isIpv4(host)) return [host];
  const cached = resolveCache.get(host);
  if (cached) return cached;
  const fromOs = systemLookup4(host);
  if (fromOs.length) {
    resolveCache.set(host, fromOs);
    return fromOs;
  }
  const fromDocker = dockerResolve4(host);
  if (fromDocker.length) {
    resolveCache.set(host, fromDocker);
    return fromDocker;
  }
  throw new DomainError("dns_failed", `dns_failed:${host}`, "denied");
}

/** Async DNS for worker paths: native dns.promises first, docker getent as the
 *  cold fallback. Never spawnSync's a child for a warm lookup. */
export async function defaultResolveAsync(host: string): Promise<string[]> {
  if (isIpv4(host)) return [host];
  const cached = resolveCache.get(host);
  if (cached) return cached;
  try {
    const { lookup } = await import("node:dns/promises");
    const rows = await lookup(host, { family: 4, all: true });
    const ips = [...new Set(rows.map((r) => r.address).filter((a) => isIpv4(a)))];
    if (ips.length) {
      resolveCache.set(host, ips);
      return ips;
    }
  } catch {
    // fall through to the container resolver
  }
  const fromDocker = dockerResolve4(host);
  if (fromDocker.length) {
    resolveCache.set(host, fromDocker);
    return fromDocker;
  }
  throw new DomainError("dns_failed", `dns_failed:${host}`, "denied");
}

/** Async workspace size, fs.promises throughout. */
export async function workspaceBytesAsync(root: string): Promise<number> {
  if (!existsSync(root)) return 0;
  let n = 0;
  const walk = async (dir: string): Promise<void> => {
    for (const name of await readdir(dir)) {
      const p = join(dir, name);
      const st = await stat(p);
      if (st.isDirectory()) await walk(p);
      else n += st.size;
    }
  };
  await walk(root);
  return n;
}

export function assertNoSecretEnv(env: Record<string, string>): void {
  const banned = /^(AWS_|OPENAI|ANTHROPIC|API_KEY|TOKEN|SECRET|PASSWORD|RIONEXT_PROVIDER)/i;
  for (const k of Object.keys(env)) {
    if (banned.test(k) || /key|secret|token|password/i.test(k)) {
      if (k !== "HOME" && k !== "LANG" && k !== "RIONEXT_CAMPAIGN" && k !== "RIONEXT_ALLOW_IPS" && k !== "DISABLE_UPDATE_CHECK") {
        throw new DomainError("kali_env", `refusing to pass ${k} into the container`, "denied");
      }
    }
  }
}

export function assertMountsSafe(
  mounts: { host: string; container: string }[],
  forbidden: string[],
): void {
  for (const m of mounts) {
    if (m.container !== "/workspace") {
      throw new DomainError("kali_mount", `unexpected container mount ${m.container}`, "denied");
    }
    if (forbiddenMount(m.host, forbidden)) {
      throw new DomainError("kali_mount", "refusing to mount controller db/secrets/artifacts", "denied");
    }
  }
}

export function workspaceBytes(root: string): number {
  if (!existsSync(root)) return 0;
  let n = 0;
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else n += st.size;
    }
  };
  walk(root);
  return n;
}

export class HostRateLimit {
  private readonly hits = new Map<string, number[]>();
  constructor(
    private readonly max = DEFAULT_KALI_LIMITS.ratePerHost,
    private readonly windowMs = DEFAULT_KALI_LIMITS.rateWindowMs,
  ) {}

  admit(host: string, now = Date.now()): boolean {
    const cut = now - this.windowMs;
    const prev = (this.hits.get(host) ?? []).filter((t) => t > cut);
    if (prev.length >= this.max) return false;
    prev.push(now);
    this.hits.set(host, prev);
    return true;
  }
}

export class KaliRuntime {
  private readonly rate = new HostRateLimit();
  private readonly last = new Map<string, DockerExecResult & { truncated: boolean; container: string }>();

  private readonly docker: DockerCli;
  private readonly coordinator: ContainerInitCoordinator;

  constructor(docker?: DockerCli, coordinator?: ContainerInitCoordinator) {
    this.docker = docker ?? new ProcessDockerCli();
    this.coordinator = coordinator ?? processInitCoordinator;
  }

  takeLast(campaignId: string): (DockerExecResult & { truncated: boolean; container: string }) | undefined {
    const r = this.last.get(campaignId);
    this.last.delete(campaignId);
    return r;
  }

  spec(opts: KaliStartOpts): ContainerSpec {
    return buildContainerSpec(opts);
  }

  requireMasterImage(image = KALI_IMAGE): string {
    const r = this.docker.run(["image", "inspect", "-f", "{{.Id}}", image], { timeoutMs: 8_000 });
    if (r.code !== 0 || !r.stdout.trim()) {
      throw new DomainError(
        "kali_master_missing",
        `master image ${image} is not present. Build once with: rionext kali build`,
        "protocol_error",
      );
    }
    return r.stdout.trim();
  }

  protectMaster(image = KALI_IMAGE): { image_id: string; master_id: string; keeper: string; created: boolean } {
    const image_id = this.requireMasterImage(image);
    const master_id = this.requireMasterImage(KALI_MASTER_TAG);
    const inspect = this.docker.run(["inspect", "-f", "{{.Id}}", KALI_KEEPER_NAME], { timeoutMs: 5_000 });
    if (inspect.code === 0 && inspect.stdout.trim()) {
      return { image_id, master_id, keeper: KALI_KEEPER_NAME, created: false };
    }
    const created = this.docker.run(
      ["create", "--name", KALI_KEEPER_NAME, "--label", "rionext.role=master-keep", image, "true"],
      { timeoutMs: 15_000 },
    );
    if (created.code !== 0 && !/already in use|Conflict/i.test(created.stderr)) {
      throw new DomainError("kali_keeper", created.stderr || "failed to pin master image", "protocol_error");
    }
    return { image_id, master_id, keeper: KALI_KEEPER_NAME, created: created.code === 0 };
  }

  ensure(opts: KaliStartOpts): ContainerSpec {
    this.requireMasterImage(opts.image ?? KALI_IMAGE);
    const spec = this.spec(opts);
    const key = spec.name;
    const fp = spec.fingerprint;
    const verified = this.coordinator.verifiedFingerprint(key);
    if (verified != null && verified !== fp) throw initConflict(key);
    // A worker-path init may be running in this process: wait it out, then reuse.
    for (let i = 0; i < 600 && this.coordinator.inFlight(key); i += 1) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
    if (this.inspectRunningSync(key)) {
      if (verified === fp) return spec;
      this.verifyOwnedMatchSync(key, spec);
      this.coordinator.markVerified(key, fp);
      return spec;
    }
    const lock = acquireInitLock(opts.dataDir, key, fp);
    if (!lock) {
      const reused = this.awaitPeerInitSync(opts.dataDir, key, spec);
      if (reused) {
        this.coordinator.markVerified(key, fp);
        return spec;
      }
      throw new DomainError("kali_init_locked", `container ${key} is being initialized by another process`, "protocol_error");
    }
    try {
      return this.createExclusiveSync(spec);
    } finally {
      lock.release();
    }
  }

  private createExclusiveSync(spec: ContainerSpec): ContainerSpec {
    const key = spec.name;
    const fp = spec.fingerprint;
    // Re-inspect under the lock: a peer may have finished while we waited.
    if (this.inspectRunningSync(key)) {
      this.verifyOwnedMatchSync(key, spec);
      this.coordinator.markVerified(key, fp);
      return spec;
    }
    const state = this.inspectStateAndLabelsSync(key);
    if (state.exists && !state.running) {
      // Exited container: only ever remove one this project owns (K10).
      if (!ownedByThisProject(state.labels)) throw foreignConflict(key);
      this.docker.run(["rm", "-f", key], { timeoutMs: 10_000 });
      this.coordinator.invalidate(key);
    }
    const created = this.docker.run(spec.argv, { timeoutMs: 30_000 });
    if (created.code !== 0) {
      if (/already in use|Conflict/i.test(created.stderr)) {
        // Lost a create race: reconcile by inspection, never rm -f.
        this.verifyOwnedMatchSync(key, spec);
        if (this.inspectRunningSync(key)) {
          this.coordinator.markVerified(key, fp);
          return spec;
        }
      }
      throw new DomainError("kali_start", created.stderr || "docker run failed", "protocol_error");
    }
    for (let i = 0; i < 25; i++) {
      if (this.inspectRunningSync(key)) {
        this.verifyOwnedMatchSync(key, spec);
        this.coordinator.markVerified(key, fp);
        return spec;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
    const died = this.docker.run(["inspect", "-f", "{{.State.Status}} {{.State.ExitCode}}", key], { timeoutMs: 5_000 });
    throw new DomainError(
      "kali_start",
      `campaign container ${key} exited before exec (${died.stdout.trim() || "missing"})`,
      "protocol_error",
    );
  }

  /** Async admission for worker paths: DNS resolves via dns.promises, disk scan via fs.promises. */
  private async admitExecAsync(opts: KaliStartOpts, bin: string, args: string[], extra?: { url?: string; redirects?: string[] }): Promise<void> {
    assertKaliArgv(bin, args, opts.capabilities);
    const allow = parseAllowList(opts.allowAssets);
    const resolveAsync = opts.resolve
      ? (h: string) => Promise.resolve(opts.resolve!(h))
      : (h: string) => defaultResolveAsync(h);
    const pre = new Map<string, string[]>();
    const presolve = async (raw: string): Promise<void> => {
      try {
        const d = parseDestination(raw);
        if (!isLoopbackHost(d.host) && !pre.has(d.host)) pre.set(d.host, await resolveAsync(d.host));
      } catch {
        // malformed dest is denied later by the sync checks
      }
    };
    if (extra?.url) {
      await presolve(extra.url);
      for (const loc of extra.redirects ?? []) await presolve(loc);
    } else if (TCP_CLIENT_BINS.has(bin)) {
      const dest = tcpDestFromArgs(bin, args);
      if (dest) await presolve(dest);
    } else if (looksLikeHostArg(args)) {
      const dest = args.find((a) => a.includes(".") && !a.startsWith("-"));
      if (dest) await presolve(dest);
    }
    const syncResolve = (host: string): string[] => {
      const hit = pre.get(host);
      if (hit) return hit;
      throw new DomainError("dns_failed", `dns_failed:${host}`, "denied");
    };
    if (extra?.url) this.admitNet(extra.url, allow, syncResolve, extra.redirects ?? []);
    else if (TCP_CLIENT_BINS.has(bin)) {
      const dest = tcpDestFromArgs(bin, args);
      if (dest) this.admitNet(dest, allow, syncResolve, []);
    } else if (looksLikeHostArg(args)) {
      const dest = args.find((a) => a.includes(".") && !a.startsWith("-"));
      if (dest) this.admitNet(dest, allow, syncResolve, []);
    }
    const used = await workspaceBytesAsync(opts.workspaceHost);
    if (used > DEFAULT_KALI_LIMITS.maxWorkspaceBytes) {
      throw new DomainError("disk_cap", "workspace disk occupancy exceeds limit", "denied");
    }
  }

  /** Admission shared by exec and execAsync: argv allowlist, egress, disk cap. */
  private admitExec(opts: KaliStartOpts, bin: string, args: string[], extra?: { url?: string; redirects?: string[] }): void {
    assertKaliArgv(bin, args, opts.capabilities);
    const allow = parseAllowList(opts.allowAssets);
    const resolve = opts.resolve ?? ((h: string) => defaultResolve(h));
    if (extra?.url) this.admitNet(extra.url, allow, resolve, extra.redirects ?? []);
    else if (TCP_CLIENT_BINS.has(bin)) {
      const dest = tcpDestFromArgs(bin, args);
      if (dest) this.admitNet(dest, allow, resolve, []);
    } else if (looksLikeHostArg(args)) {
      const dest = args.find((a) => a.includes(".") && !a.startsWith("-"));
      if (dest) this.admitNet(dest, allow, resolve, []);
    }
    const used = workspaceBytes(opts.workspaceHost);
    if (used > DEFAULT_KALI_LIMITS.maxWorkspaceBytes) {
      throw new DomainError("disk_cap", "workspace disk occupancy exceeds limit", "denied");
    }
  }

  /**
   * Async exec for worker paths: admission is identical to exec, but the actual
   * docker call awaits a spawned process, so a long foreground tool never blocks
   * the event loop (other workers and heartbeats keep running).
   */
  async execAsync(
    opts: KaliStartOpts,
    bin: string,
    args: string[],
    extra?: { url?: string; redirects?: string[]; timeout_ms?: number; executionId?: string; background?: boolean; signal?: AbortSignal },
  ): Promise<DockerExecResult & { truncated: boolean; container: string; pending?: boolean }> {
    await this.admitExecAsync(opts, bin, args, extra);
    const spec = await this.ensureAsync(opts, extra?.signal);
    const background = extra?.background ?? shouldBackgroundKali(bin, extra?.timeout_ms);
    if (background) {
      const executionId = extra?.executionId ?? `kali_${opts.campaignId}_${Date.now()}`;
      return this.execBackgroundAsync(opts, spec.name, bin, args, executionId, extra?.timeout_ms, extra?.signal);
    }
    const capSec = Math.ceil((extra?.timeout_ms ?? DEFAULT_KALI_LIMITS.maxRuntimeMs) / 1000);
    runDirHost(opts);
    const executionId = extra?.executionId ?? `kali_${opts.campaignId}_${Date.now()}`;
    const files = opFiles(opts.workspaceHost, executionId, containerRootOf(opts));
    const containerId = await this.inspectContainerIdAsync(spec.name);
    const intent = this.prepareExecution(opts, spec.name, containerId, bin, args, executionId, files, capSec, false);
    const result = await this.docker.runAsync(["exec", "-w", runRootOf(opts), spec.name, "sh", files.containerSh], {
      timeoutMs: (extra?.timeout_ms ?? DEFAULT_KALI_LIMITS.maxRuntimeMs) + 5_000,
      maxBytes: DEFAULT_KALI_LIMITS.maxOutputBytes,
      signal: extra?.signal,
    });
    const hostSideAborted = Boolean(extra?.signal?.aborted || result.aborted);
    if (hostSideAborted) {
      // Killing the host docker client does not stop the in-container process.
      // Terminate the process group by its persisted marker and confirm.
      await this.cancelExecution(opts, executionId).catch(() => "unknown");
    }
    const truncated =
      result.stdout.length >= DEFAULT_KALI_LIMITS.maxOutputBytes ||
      result.stderr.length >= DEFAULT_KALI_LIMITS.maxOutputBytes;
    // Only the in-container wrapper writes a terminal end fact. The host never
    // projects an ended record, even for a normal attached exit.
    void intent;
    const out = {
      ...result,
      truncated,
      container: spec.name,
      // The host signal was aborted: even a normal-looking CLI exit must stay
      // in flight for evidence/recovery.
      ...(hostSideAborted ? { aborted: true } : {}),
    };
    this.last.set(opts.runId ?? opts.campaignId, out);
    return out;
  }

  private async ensureAsync(opts: KaliStartOpts, signal?: AbortSignal): Promise<ContainerSpec> {
    this.requireMasterImage(opts.image ?? KALI_IMAGE);
    const spec = this.spec(opts);
    const key = spec.name;
    const fp = spec.fingerprint;
    const verified = this.coordinator.verifiedFingerprint(key);
    if (verified != null && verified !== fp) throw initConflict(key);
    if (await this.inspectRunningAsync(key, signal)) {
      // Fast path: verified once per process, one inspect per exec afterwards.
      if (verified === fp) return spec;
      await this.verifyOwnedMatchAsync(key, spec);
      this.coordinator.markVerified(key, fp);
      return spec;
    }
    // Cold path: one creator per container name per process; the rest join.
    // The creator runs without the caller's signal so one worker cancelling
    // cannot fail its peers; each waiter cancels only its own wait (K05).
    const joined = this.coordinator.join(key, fp, () => this.createExclusiveAsync(opts, spec));
    if (!signal) return joined;
    if (signal.aborted) throw new DomainError("cancelled", "init wait cancelled", "cancelled");
    return Promise.race([
      joined,
      new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new DomainError("cancelled", "init wait cancelled", "cancelled")), {
          once: true,
        });
      }),
    ]);
  }

  private async createExclusiveAsync(opts: KaliStartOpts, spec: ContainerSpec): Promise<ContainerSpec> {
    const key = spec.name;
    const fp = spec.fingerprint;
    const lock = acquireInitLock(opts.dataDir, key, fp);
    if (!lock) {
      // Another process is initializing: wait for the container to appear.
      const reused = await this.awaitPeerInitAsync(opts.dataDir, key, spec);
      if (reused) {
        this.coordinator.markVerified(key, fp);
        return spec;
      }
      throw new DomainError("kali_init_locked", `container ${key} is being initialized by another process`, "protocol_error");
    }
    try {
      if (await this.inspectRunningAsync(key)) {
        await this.verifyOwnedMatchAsync(key, spec);
        this.coordinator.markVerified(key, fp);
        return spec;
      }
      const state = await this.inspectStateAndLabelsAsync(key);
      if (state.exists && !state.running) {
        if (!ownedByThisProject(state.labels)) throw foreignConflict(key);
        await this.docker.runAsync(["rm", "-f", key], { timeoutMs: 10_000 });
        this.coordinator.invalidate(key);
      }
      const created = await this.docker.runAsync(spec.argv, { timeoutMs: 30_000 });
      if (created.code !== 0) {
        if (/already in use|Conflict/i.test(created.stderr)) {
          // Lost a create race: reconcile by inspection, never rm -f (K09).
          await this.verifyOwnedMatchAsync(key, spec);
          if (await this.inspectRunningAsync(key)) {
            this.coordinator.markVerified(key, fp);
            return spec;
          }
        }
        throw new DomainError("kali_start", created.stderr || "docker run failed", "protocol_error");
      }
      for (let i = 0; i < 25; i++) {
        if (await this.inspectRunningAsync(key)) {
          await this.verifyOwnedMatchAsync(key, spec);
          this.coordinator.markVerified(key, fp);
          return spec;
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      const died = await this.docker.runAsync(["inspect", "-f", "{{.State.Status}} {{.State.ExitCode}}", key], { timeoutMs: 5_000 });
      throw new DomainError(
        "kali_start",
        `campaign container ${key} exited before exec (${died.stdout.trim() || "missing"})`,
        "protocol_error",
      );
    } finally {
      lock.release();
    }
  }

  private async inspectRunningAsync(name: string, signal?: AbortSignal): Promise<boolean> {
    const r = await this.docker.runAsync(["inspect", "-f", "{{.State.Running}}", name], { timeoutMs: 5_000, signal });
    return r.code === 0 && r.stdout.trim() === "true";
  }

  private inspectRunningSync(name: string): boolean {
    const r = this.docker.run(["inspect", "-f", "{{.State.Running}}", name], { timeoutMs: 5_000 });
    return r.code === 0 && r.stdout.trim() === "true";
  }

  private async inspectStateAndLabelsAsync(name: string): Promise<{ exists: boolean; running: boolean; labels: Record<string, string> }> {
    const state = await this.docker.runAsync(["inspect", "-f", "{{.State.Running}}", name], { timeoutMs: 5_000 });
    if (state.code !== 0) return { exists: false, running: false, labels: {} };
    return { exists: true, running: state.stdout.trim() === "true", labels: await this.inspectLabelsAsync(name) };
  }

  private inspectStateAndLabelsSync(name: string): { exists: boolean; running: boolean; labels: Record<string, string> } {
    const state = this.docker.run(["inspect", "-f", "{{.State.Running}}", name], { timeoutMs: 5_000 });
    if (state.code !== 0) return { exists: false, running: false, labels: {} };
    return { exists: true, running: state.stdout.trim() === "true", labels: this.inspectLabelsSync(name) };
  }

  private async inspectLabelsAsync(name: string): Promise<Record<string, string>> {
    const r = await this.docker.runAsync(["inspect", "-f", "{{json .Config.Labels}}", name], { timeoutMs: 5_000 });
    return parseLabels(r.stdout);
  }

  private inspectLabelsSync(name: string): Record<string, string> {
    const r = this.docker.run(["inspect", "-f", "{{json .Config.Labels}}", name], { timeoutMs: 5_000 });
    return parseLabels(r.stdout);
  }

  /**
   * An existing container under our name must be one this project created with
   * the same configuration. Foreign or mismatched containers are an explicit
   * conflict — they are never removed or silently reused (K10).
   */
  private async verifyOwnedMatchAsync(name: string, spec: ContainerSpec): Promise<void> {
    assertOwnedMatch(name, spec, await this.inspectLabelsAsync(name));
  }

  private verifyOwnedMatchSync(name: string, spec: ContainerSpec): void {
    assertOwnedMatch(name, spec, this.inspectLabelsSync(name));
  }

  /** The init lock is held by a peer: poll for the container it is creating. */
  private async awaitPeerInitAsync(dataDir: string, name: string, spec: ContainerSpec): Promise<boolean> {
    for (let i = 0; i < 300; i++) {
      await new Promise((r) => setTimeout(r, 200));
      if (await this.inspectRunningAsync(name)) {
        await this.verifyOwnedMatchAsync(name, spec);
        return true;
      }
      if (!initLockHeldByOthers(dataDir, name)) return false;
    }
    return false;
  }

  private awaitPeerInitSync(dataDir: string, name: string, spec: ContainerSpec): boolean {
    for (let i = 0; i < 600; i++) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      if (this.inspectRunningSync(name)) {
        this.verifyOwnedMatchSync(name, spec);
        return true;
      }
      if (!initLockHeldByOthers(dataDir, name)) return false;
    }
    return false;
  }

  private async execBackgroundAsync(
    opts: KaliStartOpts,
    container: string,
    bin: string,
    args: string[],
    executionId: string,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<DockerExecResult & { truncated: boolean; container: string; pending: boolean }> {
    runDirHost(opts);
    const files = opFiles(opts.workspaceHost, executionId, containerRootOf(opts));
    const capSec = Math.ceil((timeoutMs ?? DEFAULT_KALI_LIMITS.maxBackgroundRuntimeMs) / 1000);
    const containerId = await this.inspectContainerIdAsync(container);
    this.prepareExecution(opts, container, containerId, bin, args, executionId, files, capSec, true);
    const started = await this.docker.runAsync(["exec", "-d", "-w", runRootOf(opts), container, "sh", files.containerSh], {
      timeoutMs: 15_000,
      signal,
    });
    if (started.code !== 0) {
      // A host CLI failure is not proof that the container process never
      // started. Query/cancel once; only a confirmed-dead outcome is a known
      // failure. An unknown outcome stays in flight for recovery.
      const outcome = await this.cancelExecution(opts, executionId).catch(() => "unknown" as const);
      // Only a confirmed-dead container proves this launch cannot be running.
      // already_done means a trusted container end exists: recovery must read
      // that end instead of turning the host error into protocol_error.
      if (outcome === "confirmed") {
        throw new DomainError("kali_start", started.stderr || "background exec failed", "protocol_error");
      }
      const inFlight = {
        stdout: JSON.stringify({ pending: true, execution_id: executionId, path: files.containerOut, uncertain: true }),
        stderr: started.stderr || "background exec failed; state unknown",
        code: started.code,
        timedOut: started.timedOut,
        truncated: false,
        container,
        pending: true as const,
      };
      this.last.set(opts.runId ?? opts.campaignId, inFlight);
      return inFlight;
    }
    if (signal?.aborted) {
      await this.cancelExecution(opts, executionId).catch(() => "unknown" as const);
    }
    const out = {
      stdout: JSON.stringify({ pending: true, execution_id: executionId, path: files.containerOut }),
      stderr: "",
      code: 0,
      timedOut: false,
      truncated: false,
      container,
      pending: true as const,
    };
    this.last.set(opts.runId ?? opts.campaignId, out);
    return out;
  }

  async playwrightAsync(
    opts: KaliStartOpts,
    cmd: { op: string; url?: string; ref?: string; selector?: string; text?: string; key?: string; timeout_ms?: number; redirects?: string[] },
    signal?: AbortSignal,
  ): Promise<DockerExecResult & { truncated: boolean; container: string }> {
    if (!PLAYWRIGHT_OPS.has(cmd.op)) {
      throw new DomainError("playwright_op", `unknown playwright op ${cmd.op}`, "invalid_input");
    }
    if (cmd.op === "goto" && cmd.url) {
      const allow = parseAllowList(opts.allowAssets);
      const resolve = opts.resolve ?? ((h: string) => defaultResolve(h));
      this.admitNet(cmd.url, allow, resolve, cmd.redirects ?? []);
    }
    const spec = await this.ensureAsync(opts, signal);
    const result = await this.docker.runAsync(["exec", "-i", spec.name, "node", "/opt/rionext/pw-ctl.mjs"], {
      input: JSON.stringify(opts.runId ? { ...cmd, session_id: opts.runId, run_dir: runRootOf(opts) } : cmd),
      timeoutMs: Math.max(DEFAULT_KALI_LIMITS.maxRuntimeMs, cmd.timeout_ms ?? 0) + 5_000,
      maxBytes: DEFAULT_KALI_LIMITS.maxOutputBytes,
      signal,
    });
    const truncated =
      result.stdout.length >= DEFAULT_KALI_LIMITS.maxOutputBytes ||
      result.stderr.length >= DEFAULT_KALI_LIMITS.maxOutputBytes;
    const out = {
      ...result,
      truncated,
      container: spec.name,
      ...(signal?.aborted ? { aborted: true } : {}),
    };
    this.last.set(opts.runId ?? opts.campaignId, out);
    return out;
  }

  async writeWorkspaceAsync(
    opts: KaliStartOpts,
    path: string,
    content: string,
    signal?: AbortSignal,
  ): Promise<DockerExecResult & { truncated: boolean; container: string }> {
    const rel = workspaceRelPath(path);
    if (content.length > DEFAULT_KALI_LIMITS.maxOutputBytes) {
      throw new DomainError("disk_cap", "workspace write exceeds output cap", "denied");
    }
    mkdirSync(opts.workspaceHost, { recursive: true });
    const used = workspaceBytes(opts.workspaceHost);
    if (used + content.length > DEFAULT_KALI_LIMITS.maxWorkspaceBytes) {
      throw new DomainError("disk_cap", "workspace disk occupancy exceeds limit", "denied");
    }
    const baseDir = runDirHost(opts) ?? opts.workspaceHost;
    const dest = join(baseDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content, "utf8");
    const spec = await this.ensureAsync(opts, signal);
    const body = JSON.stringify({ ok: true, path: `/workspace/${rel.replace(/\\/g, "/")}`, bytes: Buffer.byteLength(content, "utf8") });
    const out = {
      stdout: body,
      stderr: "",
      code: 0,
      timedOut: false,
      truncated: false,
      container: spec.name,
    };
    this.last.set(opts.runId ?? opts.campaignId, out);
    return out;
  }

  exec(
    opts: KaliStartOpts,
    bin: string,
    args: string[],
    extra?: { url?: string; redirects?: string[]; timeout_ms?: number; executionId?: string; background?: boolean },
  ): DockerExecResult & { truncated: boolean; container: string; pending?: boolean } {
    this.admitExec(opts, bin, args, extra);
    const spec = this.ensure(opts);
    const background = extra?.background ?? shouldBackgroundKali(bin, extra?.timeout_ms);
    if (background) {
      const executionId = extra?.executionId ?? `kali_${opts.campaignId}_${Date.now()}`;
      return this.execBackground(opts, spec.name, bin, args, executionId, extra?.timeout_ms);
    }
    const capSec = Math.ceil((extra?.timeout_ms ?? DEFAULT_KALI_LIMITS.maxRuntimeMs) / 1000);
    runDirHost(opts);
    const executionId = extra?.executionId ?? `kali_${opts.campaignId}_${Date.now()}`;
    const files = opFiles(opts.workspaceHost, executionId, containerRootOf(opts));
    const containerId = this.inspectContainerIdSync(spec.name);
    const intent = this.prepareExecution(opts, spec.name, containerId, bin, args, executionId, files, capSec, false);
    const result = this.docker.run(["exec", "-w", runRootOf(opts), spec.name, "sh", files.containerSh], {
      timeoutMs: (extra?.timeout_ms ?? DEFAULT_KALI_LIMITS.maxRuntimeMs) + 5_000,
      maxBytes: DEFAULT_KALI_LIMITS.maxOutputBytes,
    });
    const truncated =
      result.stdout.length >= DEFAULT_KALI_LIMITS.maxOutputBytes ||
      result.stderr.length >= DEFAULT_KALI_LIMITS.maxOutputBytes;
    void intent; // host-side results never become terminal records
    const out = { ...result, truncated, container: spec.name };
    this.last.set(opts.runId ?? opts.campaignId, out);
    return out;
  }

  collectBackground(
    opts: KaliStartOpts,
    executionId: string,
  ): DockerExecResult & { truncated: boolean; container: string; pending?: boolean } {
    const files = opFiles(opts.workspaceHost, executionId, containerRootOf(opts));
    const container = containerOf(opts);
    const bundle = readExecutionBundle(files, executionId, container);
    const stdout = existsSync(files.out) ? readFileSync(files.out, "utf8") : "";
    const stderr = existsSync(files.err) ? readFileSync(files.err, "utf8") : "";
    const end = trustedEndRecord(bundle, executionId, container);
    // The returned code is only a display/ingest value. It never writes an end
    // record: with no container end the execution stays non-terminal.
    const code = end?.code ?? bundle.exitRaw ?? 1;
    const truncated =
      stdout.length >= DEFAULT_KALI_LIMITS.maxOutputBytes || stderr.length >= DEFAULT_KALI_LIMITS.maxOutputBytes;
    const out = {
      stdout: stdout.slice(0, DEFAULT_KALI_LIMITS.maxOutputBytes),
      stderr: stderr.slice(0, DEFAULT_KALI_LIMITS.maxOutputBytes),
      code,
      timedOut: code === 124 || code === 137,
      truncated,
      container,
      pending: false,
    };
    this.last.set(opts.runId ?? opts.campaignId, out);
    return out;
  }

  backgroundStatus(opts: KaliStartOpts, executionId: string): "unknown" | "completed" | "failed" {
    const files = opFiles(opts.workspaceHost, executionId, containerRootOf(opts));
    const container = containerOf(opts);
    const bundle = readExecutionBundle(files, executionId, container);
    return exitStatus(bundle, executionId, container);
  }

  /** Polling-friendly variant: fs.promises and runAsync, no spawnSync. The
   *  persistent exec record covers foreground commands, whose exit never
   *  writes an .exit file (E15). A container that is merely running is never
   *  evidence that this invocation completed or failed. */
  async backgroundStatusAsync(opts: KaliStartOpts, executionId: string): Promise<"unknown" | "completed" | "failed"> {
    const files = opFiles(opts.workspaceHost, executionId, containerRootOf(opts));
    const container = containerOf(opts);
    const bundle = readExecutionBundle(files, executionId, container);
    return exitStatus(bundle, executionId, container);
  }

  /** Cheap terminal check used by the send layer: reads only the trusted
   *  in-container end record (no Docker call, no probe). */
  containerEndStatus(opts: KaliStartOpts, executionId: string): "completed" | "failed" | null {
    const container = containerOf(opts);
    const files = opFiles(opts.workspaceHost, executionId, containerRootOf(opts));
    const bundle = readExecutionBundle(files, executionId, container);
    const end = trustedEndRecord(bundle, executionId, container);
    if (!end) return null;
    return end.code === 0 ? "completed" : "failed";
  }

  /**
   * Evidence-grade query (C14): a trusted in-container exit record first, then
   * a bounded liveness probe, then the container state. "The container is
   * running" never proves this invocation is running; a missing container or
   * a missing record is never proof of not_started.
   */
  async queryExecution(opts: KaliStartOpts, executionId: string): Promise<KaliExecutionEvidence> {
    const container = containerOf(opts);
    const files = opFiles(opts.workspaceHost, executionId, containerRootOf(opts));
    try {
      const bundle = readExecutionBundle(files, executionId, container);
      const end = trustedEndRecord(bundle, executionId, container);
      if (end) return terminalEvidence(end.code!, files.end, end, container);

      const state = await this.inspectContainerStateAsync(container);
      if (state.state === "unknown") return { status: "unknown", reason: `container_state_unknown:${state.reason}` };
      const identity = identityContainerId(bundle, executionId, container);
      if (identity.conflict) return { status: "unknown", reason: "container_identity_conflict" };
      if (state.state !== "missing" && identity.id) {
        const id = await this.inspectContainerIdStrictAsync(container);
        if (id.kind === "unknown") return { status: "unknown", reason: `container_id_unknown:${id.reason}` };
        if (id.kind === "missing") return { status: "unknown", reason: "container_missing_after_state" };
        if (id.id !== identity.id) return { status: "unknown", reason: "container_name_reused" };
      }
      if (state.state !== "running") return { status: "unknown", reason: `container_${state.state}_no_exit_record` };

      const pid = bundle.start?.pid ?? readNumberFile(files.pid);
      const pgid = bundle.start?.pgid ?? readNumberFile(files.pgid);
      const probe = await this.probeExecutionAsync(container, executionId, pid, pgid, containerRootOf(opts));
      if (probe.kind === "alive" || probe.kind === "descendant") {
        return {
          status: "running",
          evidenceRef: existsSync(files.start) ? files.start : existsSync(files.intent) ? files.intent : files.pid,
          container,
          ...(probe.pid ? { pid: probe.pid } : {}),
          ...(probe.pgid ? { pgid: probe.pgid } : {}),
        };
      }
      if (probe.kind === "dead") return { status: "unknown", reason: "process_gone_no_exit_record", container };
      if (probe.kind === "no_marker") return { status: "unknown", reason: "no_start_confirmation", container };
      if (probe.kind === "unknown") return { status: "unknown", reason: `probe_${probe.reason}`, container };
      return { status: "unknown", reason: "probe_unknown", container };
    } catch (err) {
      return { status: "unknown", reason: `query_error:${err instanceof Error ? err.message : String(err)}` };
    }
  }

  /**
   * Cancel exactly one invocation's in-container process group (C14):
   * identity -> TERM group -> bounded grace -> KILL group -> reliable recheck.
   * A failed/empty probe, an identity mismatch, pid reuse, or an unconfirmed
   * descendant is always "unknown" and never writes an ended record. Host
   * docker CLI exit codes and aborts prove nothing about the container.
   */
  async cancelExecution(opts: KaliStartOpts, executionId: string): Promise<"confirmed" | "already_done" | "unknown"> {
    const container = containerOf(opts);
    const files = opFiles(opts.workspaceHost, executionId, containerRootOf(opts));
    const bundle = readExecutionBundle(files, executionId, container);
    const end = trustedEndRecord(bundle, executionId, container);
    if (end) return "already_done";
    const unknown = (): "unknown" => {
      this.clearCancelConfirmation(files);
      return "unknown";
    };
    for (const rec of [bundle.intent, bundle.start, bundle.legacy, bundle.cancel]) {
      if (rec && rec.container && rec.container !== container) return unknown();
    }
    const recordedIds = new Set(
      [bundle.start, bundle.intent, bundle.legacy, bundle.cancel]
        .map((r) => r?.container_id)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    );
    if (recordedIds.size > 1) return unknown(); // contradictory identity
    const expectedId = recordedIds.size === 1 ? [...recordedIds][0]! : null;
    const hasRecord = Boolean(bundle.intent || bundle.start || bundle.legacy || bundle.cancel);

    const state = await this.inspectContainerStateAsync(container);
    if (state.state === "unknown") return unknown();
    if (state.state === "missing") {
      this.writeCancelState(opts, files, bundle, executionId, true);
      return "confirmed"; // no container, so no live in-container process
    }
    const currentId = await this.inspectContainerIdStrictAsync(container);
    if (currentId.kind === "unknown") return unknown();
    if (currentId.kind === "missing") {
      this.writeCancelState(opts, files, bundle, executionId, true);
      return "confirmed";
    }
    if (expectedId && currentId.id !== expectedId) return unknown(); // name reused
    if (state.state === "exited") {
      this.writeCancelState(opts, files, bundle, executionId, true);
      return "confirmed"; // stopped container has no live processes
    }
    // A record without a container id is not strong identity. With no record
    // at all, issue the bounded marker query anyway; never signal blind.
    if (hasRecord && !expectedId) return unknown();

    let pid = bundle.start?.pid ?? readNumberFile(files.pid) ?? undefined;
    let pgid = bundle.start?.pgid ?? readNumberFile(files.pgid) ?? undefined;
    this.writeCancelState(opts, files, bundle, executionId, false);

    let probe = await this.probeExecutionAsync(container, executionId, pid ?? null, pgid ?? null, containerRootOf(opts));
    if (probe.kind === "dead") {
      this.writeCancelState(opts, files, bundle, executionId, true);
      return "confirmed";
    }
    if (probe.kind !== "alive" && probe.kind !== "descendant") return unknown();
    // The probe may have found a descendant in a different process group (or
    // the marker process itself). Signal exactly what the probe attributed to
    // this invocation; the recorded group is only the fallback target.
    pid = probe.pid ?? pid;
    pgid = probe.pgid ?? pgid;

    const grace = cancelGraceMs(opts);
    // TERM the process group, then re-check. A host docker exit code here is
    // never evidence; only the probe is.
    await this.signalExecutionAsync(container, executionId, pid ?? null, pgid ?? null, "TERM");
    await delay(grace);
    probe = await this.probeExecutionAsync(container, executionId, pid ?? null, pgid ?? null, containerRootOf(opts));
    if (probe.kind === "dead") {
      this.writeCancelState(opts, files, bundle, executionId, true);
      return "confirmed";
    }
    if (probe.kind !== "alive" && probe.kind !== "descendant") return unknown();
    pid = probe.pid ?? pid;
    pgid = probe.pgid ?? pgid;

    // TERM was not enough (or was not observable): escalate to KILL, then
    // require a reliable dead probe before confirming.
    await this.signalExecutionAsync(container, executionId, pid ?? null, pgid ?? null, "KILL");
    await delay(grace);
    probe = await this.probeExecutionAsync(container, executionId, pid ?? null, pgid ?? null, containerRootOf(opts));
    if (probe.kind === "dead") {
      this.writeCancelState(opts, files, bundle, executionId, true);
      return "confirmed";
    }
    return unknown();
  }

  /** Synchronous cancellation for the legacy sync exec paths. Same decision
   *  table as cancelExecution: identity -> TERM -> grace -> KILL -> probe. */
  cancelExecutionSync(opts: KaliStartOpts, executionId: string): "confirmed" | "already_done" | "unknown" {
    const container = containerOf(opts);
    const files = opFiles(opts.workspaceHost, executionId, containerRootOf(opts));
    const bundle = readExecutionBundle(files, executionId, container);
    const end = trustedEndRecord(bundle, executionId, container);
    if (end) return "already_done";
    const unknown = (): "unknown" => {
      this.clearCancelConfirmation(files);
      return "unknown";
    };
    for (const rec of [bundle.intent, bundle.start, bundle.legacy, bundle.cancel]) {
      if (rec && rec.container && rec.container !== container) return unknown();
    }
    const recordedIds = new Set(
      [bundle.start, bundle.intent, bundle.legacy, bundle.cancel]
        .map((r) => r?.container_id)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    );
    if (recordedIds.size > 1) return unknown();
    const expectedId = recordedIds.size === 1 ? [...recordedIds][0]! : null;
    const hasRecord = Boolean(bundle.intent || bundle.start || bundle.legacy || bundle.cancel);

    const state = this.inspectContainerStateStrictSync(container);
    if (state.state === "unknown") return unknown();
    if (state.state === "missing") {
      this.writeCancelState(opts, files, bundle, executionId, true);
      return "confirmed";
    }
    const currentId = this.inspectContainerIdStrictSync(container);
    if (currentId.kind === "unknown") return unknown();
    if (currentId.kind === "missing") {
      this.writeCancelState(opts, files, bundle, executionId, true);
      return "confirmed";
    }
    if (expectedId && currentId.id !== expectedId) return unknown();
    if (state.state === "exited") {
      this.writeCancelState(opts, files, bundle, executionId, true);
      return "confirmed";
    }
    if (hasRecord && !expectedId) return unknown();

    let pid = bundle.start?.pid ?? readNumberFile(files.pid) ?? undefined;
    let pgid = bundle.start?.pgid ?? readNumberFile(files.pgid) ?? undefined;
    this.writeCancelState(opts, files, bundle, executionId, false);

    let probe = this.probeExecutionSync(container, executionId, pid ?? null, pgid ?? null, containerRootOf(opts));
    if (probe.kind === "dead") {
      this.writeCancelState(opts, files, bundle, executionId, true);
      return "confirmed";
    }
    if (probe.kind !== "alive" && probe.kind !== "descendant") return unknown();
    pid = probe.pid ?? pid;
    pgid = probe.pgid ?? pgid;

    const grace = cancelGraceMs(opts);
    this.signalExecutionSync(container, executionId, pid ?? null, pgid ?? null, "TERM");
    sleepSync(grace);
    probe = this.probeExecutionSync(container, executionId, pid ?? null, pgid ?? null, containerRootOf(opts));
    if (probe.kind === "dead") {
      this.writeCancelState(opts, files, bundle, executionId, true);
      return "confirmed";
    }
    if (probe.kind !== "alive" && probe.kind !== "descendant") return unknown();
    pid = probe.pid ?? pid;
    pgid = probe.pgid ?? pgid;

    this.signalExecutionSync(container, executionId, pid ?? null, pgid ?? null, "KILL");
    sleepSync(grace);
    probe = this.probeExecutionSync(container, executionId, pid ?? null, pgid ?? null, containerRootOf(opts));
    if (probe.kind === "dead") {
      this.writeCancelState(opts, files, bundle, executionId, true);
      return "confirmed";
    }
    return unknown();
  }

  private probeExecutionSync(
    container: string,
    executionId: string,
    pid: number | null,
    pgid: number | null,
    containerRoot: string,
  ): ProbeResult {
    const files = opFiles("", executionId, containerRoot);
    const cmd = probeCommand(executionId, pid, pgid, files.containerPid, files.containerPgid);
    try {
      return parseProbeResult(this.docker.run(["exec", container, "sh", "-c", cmd], { timeoutMs: 8_000 }));
    } catch (err) {
      return { kind: "unknown", reason: `probe_error:${err instanceof Error ? err.message : String(err)}` };
    }
  }

  private signalExecutionSync(
    container: string,
    executionId: string,
    pid: number | null,
    pgid: number | null,
    signal: "TERM" | "KILL",
  ): boolean {
    const cmd = signalCommand(executionId, pid, pgid, signal);
    try {
      const r = this.docker.run(["exec", container, "sh", "-c", cmd], { timeoutMs: 8_000 });
      return r.code === 0 && /(?:group|pid|marker)_sent/.test(r.stdout);
    } catch {
      return false;
    }
  }

  private inspectContainerStateStrictSync(
    name: string,
  ): { state: "running" | "exited" | "missing" | "unknown"; reason?: string } {
    let r: DockerExecResult;
    try {
      r = this.docker.run(["inspect", "-f", "{{.State.Running}}", name], { timeoutMs: 5_000 });
    } catch (err) {
      return { state: "unknown", reason: `inspect_error:${err instanceof Error ? err.message : String(err)}` };
    }
    if (r.code === 0) {
      const out = r.stdout.trim();
      if (out === "true") return { state: "running" };
      if (out === "false") return { state: "exited" };
      return { state: "unknown", reason: `unexpected_output:${out}` };
    }
    if (isMissingDockerObject(r.stderr)) return { state: "missing" };
    return { state: "unknown", reason: `inspect_failed:${r.stderr.trim() || `code_${r.code}`}` };
  }

  private inspectContainerIdStrictSync(
    name: string,
  ): { kind: "id"; id: string } | { kind: "missing" } | { kind: "unknown"; reason: string } {
    let r: DockerExecResult;
    try {
      r = this.docker.run(["inspect", "-f", "{{.Id}}", name], { timeoutMs: 5_000 });
    } catch (err) {
      return { kind: "unknown", reason: `inspect_error:${err instanceof Error ? err.message : String(err)}` };
    }
    if (r.code === 0) {
      const id = r.stdout.trim();
      return id ? { kind: "id", id } : { kind: "unknown", reason: "empty_container_id" };
    }
    if (isMissingDockerObject(r.stderr)) return { kind: "missing" };
    return { kind: "unknown", reason: `inspect_failed:${r.stderr.trim() || `code_${r.code}`}` };
  }

  /** A failed attempt must not leave a stale cancel_confirmed=true visible. */
  private clearCancelConfirmation(files: ReturnType<typeof opFiles>): void {
    const now = new Date().toISOString();
    const cancel = readExecRecord(files.cancel);
    if (cancel) writeExecRecord(files.cancel, { ...cancel, cancel_confirmed: false, cancel_updated_at: now });
    const legacy = readExecRecord(files.json);
    if (legacy && legacy.phase !== "ended" && legacy.cancel_confirmed) {
      writeExecRecord(files.json, { ...legacy, cancel_confirmed: false });
    }
  }

  /** Host-side launch intent + the single generated container wrapper used by
   *  foreground and background execution. The wrapper owns start/end facts. */
  private prepareExecution(
    opts: KaliStartOpts,
    container: string,
    containerId: string | null,
    bin: string,
    args: string[],
    executionId: string,
    files: ReturnType<typeof opFiles>,
    capSec: number,
    background: boolean,
  ): ExecRecord {
    const startedAt = new Date().toISOString();
    const killAfterSec = watchdogKillAfterSec(capSec);
    const intent: ExecRecord = {
      format_version: EXEC_RECORD_FORMAT_VERSION,
      execution_id: executionId,
      phase: "intent",
      source: "host",
      container,
      ...(containerId ? { container_id: containerId } : {}),
      campaign_id: opts.campaignId,
      run_id: opts.runId ?? null,
      controller_generation: opts.controllerGeneration ?? null,
      fence: opts.fence ?? null,
      argv_preview: [bin, ...args].slice(0, 12),
      watchdog: { timeout_sec: capSec, kill_after_sec: killAfterSec },
      started_at: startedAt,
    };
    writeExecRecord(files.intent, intent);
    const legacy = readExecRecord(files.json);
    if (legacy?.phase !== "ended") {
      // Old readers expect the legacy record to exist right after launch.
      writeExecRecord(files.json, { ...intent, phase: "started" });
    }
    mkdirSync(dirname(files.sh), { recursive: true });
    writeFileSync(
      files.sh,
      buildExecWrapper({
        executionId,
        container,
        containerId,
        campaignId: opts.campaignId,
        runId: opts.runId ?? null,
        controllerGeneration: opts.controllerGeneration ?? null,
        fence: opts.fence ?? null,
        background,
        capSec,
        killAfterSec,
        argvPreview: [bin, ...args].slice(0, 12),
        command: [bin, ...args].map(shQuote).join(" "),
        files,
      }),
      { encoding: "utf8" },
    );
    return intent;
  }

  private writeCancelState(
    opts: KaliStartOpts,
    files: ReturnType<typeof opFiles>,
    bundle: ExecutionBundle,
    executionId: string,
    confirmed: boolean,
  ): void {
    const now = new Date().toISOString();
    // Identity metadata only: never spread an old terminal phase, code, signal,
    // timed_out, or cancel_confirmed from a previous attempt.
    const base = bundle.start ?? bundle.intent ?? bundle.legacy;
    const cancel: ExecRecord = {
      format_version: EXEC_RECORD_FORMAT_VERSION,
      execution_id: executionId,
      phase: "cancelled",
      source: "host",
      container: base?.container ?? containerOf(opts),
      ...(base?.container_id ? { container_id: base.container_id } : {}),
      ...(base?.campaign_id ? { campaign_id: base.campaign_id } : {}),
      run_id: base?.run_id ?? opts.runId ?? null,
      controller_generation: base?.controller_generation ?? opts.controllerGeneration ?? null,
      fence: base?.fence ?? opts.fence ?? null,
      argv_preview: base?.argv_preview ?? [],
      started_at: base?.started_at ?? now,
      ...(base?.pid ? { pid: base.pid } : {}),
      ...(base?.pgid ? { pgid: base.pgid } : {}),
      ...(base?.watchdog ? { watchdog: base.watchdog } : {}),
      cancel_requested: true,
      cancel_confirmed: confirmed,
      cancel_updated_at: now,
    };
    writeExecRecord(files.cancel, cancel);
    const legacy = readExecRecord(files.json);
    if (legacy && legacy.phase !== "ended") {
      writeExecRecord(files.json, {
        ...legacy,
        cancel_requested: true,
        cancel_confirmed: confirmed,
      });
    } else if (!legacy && base) {
      // Keep old readers working, but only as a non-terminal projection.
      writeExecRecord(files.json, {
        ...base,
        phase: "started",
        cancel_requested: true,
        cancel_confirmed: confirmed,
      });
    }
  }

  /** Probe one invocation's process group by pid marker + RIONEXT_EXEC env.
   *  Empty output, a failed docker exec, a reused pid, or a live group whose
   *  member cannot be tied to the invocation is always unknown. */
  private async probeExecutionAsync(
    container: string,
    executionId: string,
    pid: number | null,
    pgid: number | null,
    containerRoot: string,
  ): Promise<ProbeResult> {
    const files = opFiles("", executionId, containerRoot); // only container paths are used below
    const cmd = probeCommand(executionId, pid, pgid, files.containerPid, files.containerPgid);
    let r: DockerExecResult;
    try {
      r = await this.docker.runAsync(["exec", container, "sh", "-c", cmd], { timeoutMs: 8_000 });
    } catch (err) {
      return { kind: "unknown", reason: `probe_error:${err instanceof Error ? err.message : String(err)}` };
    }
    return parseProbeResult(r);
  }

  private async signalExecutionAsync(
    container: string,
    executionId: string,
    pid: number | null,
    pgid: number | null,
    signal: "TERM" | "KILL",
  ): Promise<boolean> {
    const cmd = signalCommand(executionId, pid, pgid, signal);
    try {
      const r = await this.docker.runAsync(["exec", container, "sh", "-c", cmd], { timeoutMs: 8_000 });
      return r.code === 0 && /(?:group|pid|marker)_sent/.test(r.stdout);
    } catch {
      // A thrown host call proves nothing; only the following probe can confirm.
      return false;
    }
  }

  private async inspectContainerStateAsync(
    name: string,
  ): Promise<{ state: "running" | "exited" | "missing" | "unknown"; reason?: string }> {
    let r: DockerExecResult;
    try {
      r = await this.docker.runAsync(["inspect", "-f", "{{.State.Running}}", name], { timeoutMs: 5_000 });
    } catch (err) {
      return { state: "unknown", reason: `inspect_error:${err instanceof Error ? err.message : String(err)}` };
    }
    if (r.code === 0) {
      const out = r.stdout.trim();
      if (out === "true") return { state: "running" };
      if (out === "false") return { state: "exited" };
      return { state: "unknown", reason: `unexpected_output:${out}` };
    }
    if (isMissingDockerObject(r.stderr)) return { state: "missing" };
    return { state: "unknown", reason: `inspect_failed:${r.stderr.trim() || `code_${r.code}`}` };
  }

  private async inspectContainerIdStrictAsync(
    name: string,
  ): Promise<{ kind: "id"; id: string } | { kind: "missing" } | { kind: "unknown"; reason: string }> {
    let r: DockerExecResult;
    try {
      r = await this.docker.runAsync(["inspect", "-f", "{{.Id}}", name], { timeoutMs: 5_000 });
    } catch (err) {
      return { kind: "unknown", reason: `inspect_error:${err instanceof Error ? err.message : String(err)}` };
    }
    if (r.code === 0) {
      const id = r.stdout.trim();
      return id ? { kind: "id", id } : { kind: "unknown", reason: "empty_container_id" };
    }
    if (isMissingDockerObject(r.stderr)) return { kind: "missing" };
    return { kind: "unknown", reason: `inspect_failed:${r.stderr.trim() || `code_${r.code}`}` };
  }

  private inspectContainerIdSync(name: string): string | null {
    const r = this.docker.run(["inspect", "-f", "{{.Id}}", name], { timeoutMs: 5_000 });
    if (r.code !== 0) return null;
    const id = r.stdout.trim();
    return id || null;
  }

  private async inspectContainerIdAsync(name: string): Promise<string | null> {
    const r = await this.docker.runAsync(["inspect", "-f", "{{.Id}}", name], { timeoutMs: 5_000 });
    if (r.code !== 0) return null;
    const id = r.stdout.trim();
    return id || null;
  }

  inspectCampaignAsync(campaignId: string): Promise<"running" | "exited" | "missing"> {
    return this.inspectNameAsync(containerName(campaignId));
  }

  private async inspectNameAsync(name: string): Promise<"running" | "exited" | "missing"> {
    const r = await this.docker.runAsync(["inspect", "-f", "{{.State.Running}}", name], { timeoutMs: 5_000 });
    if (r.code !== 0) return "missing";
    return r.stdout.trim() === "true" ? "running" : "exited";
  }

  private execBackground(
    opts: KaliStartOpts,
    container: string,
    bin: string,
    args: string[],
    executionId: string,
    timeoutMs?: number,
  ): DockerExecResult & { truncated: boolean; container: string; pending: boolean } {
    runDirHost(opts);
    const files = opFiles(opts.workspaceHost, executionId, containerRootOf(opts));
    const capSec = Math.ceil((timeoutMs ?? DEFAULT_KALI_LIMITS.maxBackgroundRuntimeMs) / 1000);
    const containerId = this.inspectContainerIdSync(container);
    this.prepareExecution(opts, container, containerId, bin, args, executionId, files, capSec, true);
    let started: DockerExecResult;
    try {
      started = this.docker.run(["exec", "-d", "-w", runRootOf(opts), container, "sh", files.containerSh], {
        timeoutMs: 15_000,
      });
    } catch (err) {
      const outcome = this.cancelExecutionSync(opts, executionId);
      if (outcome === "confirmed") {
        throw new DomainError("kali_start", err instanceof Error ? err.message : String(err), "protocol_error");
      }
      // unknown or already_done: keep it in flight; recovery reads the end.
      const inFlight = this.backgroundInFlight(opts, files, container, executionId, {
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
        code: 1,
        timedOut: false,
      });
      this.last.set(opts.runId ?? opts.campaignId, inFlight);
      return inFlight;
    }
    if (started.code !== 0) {
      const outcome = this.cancelExecutionSync(opts, executionId);
      if (outcome === "confirmed") {
        throw new DomainError("kali_start", started.stderr || "background exec failed", "protocol_error");
      }
      // unknown or already_done: keep it in flight; recovery reads the end.
      const inFlight = this.backgroundInFlight(opts, files, container, executionId, started);
      this.last.set(opts.runId ?? opts.campaignId, inFlight);
      return inFlight;
    }
    const out = {
      stdout: JSON.stringify({ pending: true, execution_id: executionId, path: files.containerOut }),
      stderr: "",
      code: 0,
      timedOut: false,
      truncated: false,
      container,
      pending: true as const,
    };
    this.last.set(opts.runId ?? opts.campaignId, out);
    return out;
  }

  private backgroundInFlight(
    _opts: KaliStartOpts,
    files: OpFiles,
    container: string,
    executionId: string,
    result: DockerExecResult,
  ): DockerExecResult & { truncated: boolean; container: string; pending: true } {
    return {
      stdout: JSON.stringify({ pending: true, execution_id: executionId, path: files.containerOut, uncertain: true }),
      stderr: result.stderr || "background exec failed; state unknown",
      code: result.code,
      timedOut: result.timedOut,
      truncated: false,
      container,
      pending: true,
    };
  }

  writeWorkspace(
    opts: KaliStartOpts,
    path: string,
    content: string,
  ): DockerExecResult & { truncated: boolean; container: string } {
    const rel = workspaceRelPath(path);
    if (content.length > DEFAULT_KALI_LIMITS.maxOutputBytes) {
      throw new DomainError("disk_cap", "workspace write exceeds output cap", "denied");
    }
    mkdirSync(opts.workspaceHost, { recursive: true });
    const used = workspaceBytes(opts.workspaceHost);
    if (used + content.length > DEFAULT_KALI_LIMITS.maxWorkspaceBytes) {
      throw new DomainError("disk_cap", "workspace disk occupancy exceeds limit", "denied");
    }
    const baseDir = runDirHost(opts) ?? opts.workspaceHost;
    const dest = join(baseDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content, "utf8");
    const spec = this.ensure(opts);
    const body = JSON.stringify({ ok: true, path: `/workspace/${rel.replace(/\\/g, "/")}`, bytes: Buffer.byteLength(content, "utf8") });
    const out = {
      stdout: body,
      stderr: "",
      code: 0,
      timedOut: false,
      truncated: false,
      container: spec.name,
    };
    this.last.set(opts.runId ?? opts.campaignId, out);
    return out;
  }

  playwright(
    opts: KaliStartOpts,
    cmd: { op: string; url?: string; ref?: string; selector?: string; text?: string; key?: string; timeout_ms?: number; redirects?: string[] },
  ): DockerExecResult & { truncated: boolean; container: string } {
    if (!PLAYWRIGHT_OPS.has(cmd.op)) {
      throw new DomainError("playwright_op", `unknown playwright op ${cmd.op}`, "invalid_input");
    }
    if (cmd.op === "goto" && cmd.url) {
      const allow = parseAllowList(opts.allowAssets);
      const resolve = opts.resolve ?? ((h: string) => defaultResolve(h));
      this.admitNet(cmd.url, allow, resolve, cmd.redirects ?? []);
    }
    const spec = this.ensure(opts);
    const result = this.docker.run(["exec", "-i", spec.name, "node", "/opt/rionext/pw-ctl.mjs"], {
      input: JSON.stringify(opts.runId ? { ...cmd, session_id: opts.runId, run_dir: runRootOf(opts) } : cmd),
      timeoutMs: Math.max(DEFAULT_KALI_LIMITS.maxRuntimeMs, cmd.timeout_ms ?? 0) + 5_000,
      maxBytes: DEFAULT_KALI_LIMITS.maxOutputBytes,
    });
    const truncated =
      result.stdout.length >= DEFAULT_KALI_LIMITS.maxOutputBytes ||
      result.stderr.length >= DEFAULT_KALI_LIMITS.maxOutputBytes;
    const out = { ...result, truncated, container: spec.name };
    this.last.set(opts.runId ?? opts.campaignId, out);
    return out;
  }

  /** Fire-and-forget browser session cleanup for a finished run. Never throws. */
  closePlaywrightSession(opts: KaliStartOpts): void {
    if (!opts.runId) return;
    try {
      void this.docker
        .runAsync(["exec", "-i", opts.shared?.name ?? containerName(opts.campaignId), "node", "/opt/rionext/pw-ctl.mjs"], {
          input: JSON.stringify({ op: "close", session_id: opts.runId }),
          timeoutMs: 8_000,
        })
        .catch(() => {
          // daemon down or container gone: the session dies with them anyway
        });
    } catch {
      // best effort only
    }
  }

  kill(campaignId: string): void {
    this.killName(containerName(campaignId));
  }

  /** Kill + rm a container by literal name (shared contest container included). */
  killName(name: string): void {
    if (name === KALI_KEEPER_NAME) {
      throw new DomainError("kali_keeper", "refusing to kill the master keeper", "denied");
    }
    this.docker.run(["kill", name], { timeoutMs: 10_000 });
    this.docker.run(["rm", "-f", name], { timeoutMs: 10_000 });
    this.coordinator.invalidate(name);
  }

  inspectName(name: string): "running" | "exited" | "missing" {
    const r = this.docker.run(["inspect", "-f", "{{.State.Running}}", name], { timeoutMs: 5_000 });
    if (r.code !== 0 || !r.stdout.trim()) return "missing";
    return r.stdout.trim() === "true" ? "running" : "exited";
  }

  inspectCampaign(campaignId: string): "running" | "exited" | "missing" {
    return this.inspectName(containerName(campaignId));
  }

  /** Raw `docker exec <name> sh -c <script>` for supervisor-side container
   *  maintenance (egress replay). Not model-facing; no argv allowlist here. */
  execShell(name: string, script: string, timeoutMs = 15_000): DockerExecResult {
    return this.docker.run(["exec", name, "sh", "-c", script], { timeoutMs, maxBytes: 65_536 });
  }

  /** Campaign-level legacy query without an execution handle: there is nothing
   *  to prove a specific invocation's outcome, so it never infers failure from
   *  the container state (C14). */
  query(_campaignId: string): "unknown" | "completed" | "failed" {
    return "unknown";
  }

  private admitNet(raw: string, allow: AllowEntry[], resolve: ResolveFn, redirects: string[]): void {
    const dest = parseDestination(raw);
    const first = checkEgress(dest, allow, resolve);
    if (!first.ok) throw new DomainError("egress_denied", first.reason, "denied");
    if (!this.rate.admit(dest.host)) throw new DomainError("rate_limited", `rate limit for ${dest.host}`, "denied");
    for (const loc of redirects) {
      const hop = checkRedirect(loc, allow, resolve);
      if (!hop.ok) throw new DomainError("redirect_denied", hop.reason, "denied");
      if (!this.rate.admit(hop.dest.host)) throw new DomainError("rate_limited", `rate limit for ${hop.dest.host}`, "denied");
    }
  }
}

function looksLikeHostArg(args: string[]): boolean {
  return args.some(
    (a) =>
      /^https?:\/\//.test(a) ||
      /^\d{1,3}(\.\d{1,3}){3}/.test(a) ||
      (/^[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(a) && !a.startsWith("-")),
  );
}

/** nc/ncat/socat take raw host+port args; pair them so the port is egress-checked. */
const TCP_CLIENT_BINS = new Set(["nc", "ncat", "socat"]);

function tcpDestFromArgs(bin: string, args: string[]): string | null {
  if (bin === "socat") {
    for (const a of args) {
      const m = a.match(/^TCP[46]?:([A-Za-z0-9.-]+):(\d{1,5})$/);
      if (m) return `tcp://${m[1]}:${m[2]}`;
    }
    return null;
  }
  let host: string | null = null;
  let port: string | null = null;
  for (const a of args) {
    if (a.startsWith("-")) continue;
    if (/^\d{1,5}$/.test(a)) {
      if (!port) port = a;
      continue;
    }
    if (!host && /^[A-Za-z0-9.-]+$/.test(a)) host = a;
  }
  return host && port ? `tcp://${host}:${port}` : null;
}

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function parseLabels(stdout: string): Record<string, string> {
  try {
    const parsed = JSON.parse(stdout.trim() || "{}") as unknown;
    if (parsed && typeof parsed === "object") return parsed as Record<string, string>;
  } catch {
    // unparseable inspect output: treat as unlabeled
  }
  return {};
}

function ownedByThisProject(labels: Record<string, string>): boolean {
  return labels["rionext.from"] === "master";
}

function initConflict(name: string): DomainError {
  return new DomainError(
    "kali_init_conflict",
    `container ${name} is already initialized with a different configuration`,
    "denied",
  );
}

function foreignConflict(name: string): DomainError {
  return new DomainError(
    "kali_init_conflict",
    `container ${name} exists but is not owned by this project; refusing to remove or reuse it`,
    "denied",
  );
}

function assertOwnedMatch(name: string, spec: ContainerSpec, labels: Record<string, string>): void {
  if (!ownedByThisProject(labels)) throw foreignConflict(name);
  // Containers created before fingerprints existed carry no fp label; accept
  // them as owned (their config predates conflict detection).
  const fp = labels["rionext.fp"];
  if (fp != null && fp !== spec.fingerprint) throw initConflict(name);
}

/**
 * Cross-process init maintenance lock: a file in the data dir's locks/ folder,
 * created O_EXCL, self-describing, with a TTL so a crashed initializer cannot
 * block later attempts forever. Init is bounded by the docker call timeouts
 * (well under the TTL). The lock never authorizes deleting a container — it
 * only serializes creation; ownership checks stay authoritative.
 */
const INIT_LOCK_TTL_MS = 120_000;

interface InitLockHandle {
  release(): void;
}

function initLockPath(dataDir: string, name: string): string {
  return join(dataDir, "locks", `init-${name.replace(/[^a-zA-Z0-9_.-]/g, "_")}.lock`);
}

export function acquireInitLock(dataDir: string, name: string, fingerprint: string): InitLockHandle | null {
  const path = initLockPath(dataDir, name);
  mkdirSync(dirname(path), { recursive: true });
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(path, JSON.stringify({ token, pid: process.pid, name, fingerprint, at: Date.now() }), {
        encoding: "utf8",
        flag: "wx",
      });
      return {
        release: () => {
          try {
            const cur = JSON.parse(readFileSync(path, "utf8")) as { token?: string };
            if (cur.token === token) rmSyncSilent(path);
          } catch {
            // lock file already gone or replaced
          }
        },
      };
    } catch {
      // EEXIST: held by someone else — maybe stale
      if (!initLockHeldByOthers(dataDir, name) && attempt === 0) {
        rmSyncSilent(path);
        continue;
      }
      return null;
    }
  }
  return null;
}

/** True when a fresh lock file for this name exists (any holder). */
export function initLockHeldByOthers(dataDir: string, name: string): boolean {
  try {
    const raw = JSON.parse(readFileSync(initLockPath(dataDir, name), "utf8")) as { at?: number };
    return typeof raw.at === "number" && Date.now() - raw.at < INIT_LOCK_TTL_MS;
  } catch {
    return false;
  }
}

function rmSyncSilent(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // already gone
  }
}

function containerRootOf(opts: KaliStartOpts): string {
  return opts.shared?.containerRoot ?? "/workspace";
}

/** Container-side cwd: the campaign root, or the run's private dir under it. */
function runRootOf(opts: KaliStartOpts): string {
  const base = containerRootOf(opts);
  return opts.runId ? `${base}/runs/${opts.runId}` : base;
}

/** Host-side run dir; created on demand so the container -w target exists. */
function runDirHost(opts: KaliStartOpts): string | null {
  if (!opts.runId) return null;
  const dir = join(opts.workspaceHost, "runs", opts.runId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export interface OpFiles {
  sh: string;
  out: string;
  err: string;
  exit: string;
  /** Legacy combined record (old readers and host projections). */
  json: string;
  pid: string;
  pgid: string;
  /** C14 split records: host intent, in-container start, in-container end. */
  intent: string;
  start: string;
  end: string;
  cancel: string;
  containerSh: string;
  containerOut: string;
  containerErr: string;
  containerExit: string;
  containerJson: string;
  containerPid: string;
  containerPgid: string;
  containerIntent: string;
  containerStart: string;
  containerEnd: string;
}

function opFiles(workspaceHost: string, executionId: string, containerRoot = "/workspace"): OpFiles {
  const id = executionId.replace(/[^a-zA-Z0-9_.-]/g, "_");
  const dir = join(workspaceHost, ".rionext-ops");
  return {
    sh: join(dir, `${id}.sh`),
    out: join(dir, `${id}.out`),
    err: join(dir, `${id}.err`),
    exit: join(dir, `${id}.exit`),
    json: join(dir, `${id}.json`),
    pid: join(dir, `${id}.pid`),
    pgid: join(dir, `${id}.pgid`),
    intent: join(dir, `${id}.intent.json`),
    start: join(dir, `${id}.start.json`),
    end: join(dir, `${id}.end.json`),
    cancel: join(dir, `${id}.cancel.json`),
    containerSh: `${containerRoot}/.rionext-ops/${id}.sh`,
    containerOut: `${containerRoot}/.rionext-ops/${id}.out`,
    containerErr: `${containerRoot}/.rionext-ops/${id}.err`,
    containerExit: `${containerRoot}/.rionext-ops/${id}.exit`,
    containerJson: `${containerRoot}/.rionext-ops/${id}.json`,
    containerPid: `${containerRoot}/.rionext-ops/${id}.pid`,
    containerPgid: `${containerRoot}/.rionext-ops/${id}.pgid`,
    containerIntent: `${containerRoot}/.rionext-ops/${id}.intent.json`,
    containerStart: `${containerRoot}/.rionext-ops/${id}.start.json`,
    containerEnd: `${containerRoot}/.rionext-ops/${id}.end.json`,
  };
}

function containerOf(opts: KaliStartOpts): string {
  // Shared contest containers are named explicitly; never derive a per-campaign
  // name for them (the old adapter inspected the wrong container).
  return opts.shared?.name ?? containerName(opts.campaignId);
}

export const EXEC_RECORD_FORMAT_VERSION = 2;

/**
 * The persistent per-execution identity (C14). `intent` is host-written before
 * launch; `started` and `ended` are written inside the container. A record
 * without format_version >= 2 and a container_id is legacy evidence only.
 */
export interface ExecRecord {
  format_version?: number;
  execution_id: string;
  container: string;
  /** Docker container ID when known: a reused NAME never matches (E16/P1-05). */
  container_id?: string;
  campaign_id?: string;
  run_id: string | null;
  controller_generation?: number | null;
  fence?: number | null;
  argv_preview: string[];
  phase: "intent" | "started" | "ended" | "cancelled";
  source?: "host" | "container";
  started_at: string;
  ended_at?: string;
  code?: number;
  /** 128+n when the wrapper observed a signal exit. */
  signal?: number | null;
  timed_out?: boolean;
  pid?: number;
  pgid?: number;
  /** The wrapper watchdog: in-container `timeout` plus a KILL-after grace. */
  watchdog?: { timeout_sec: number; kill_after_sec: number };
  cancel_requested?: boolean;
  cancel_confirmed?: boolean;
  cancel_updated_at?: string;
}

function recordNonce(): string {
  return `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** tmp + unique nonce + rename: readers never observe a half-written record. */
export function writeExecRecord(path: string, record: ExecRecord): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${recordNonce()}`;
  try {
    writeFileSync(tmp, JSON.stringify(record), "utf8");
    // rename over the target is atomic on POSIX and on Windows (Node maps to
    // MoveFileEx with REPLACE_EXISTING).
    renameSync(tmp, path);
  } finally {
    rmSyncSilent(tmp);
  }
}

export function readExecRecord(path: string): ExecRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as ExecRecord;
    if (!parsed || typeof parsed.execution_id !== "string") return null;
    if (parsed.format_version != null && (typeof parsed.format_version !== "number" || parsed.format_version < 1)) return null;
    if (parsed.phase != null && !["intent", "started", "ended", "cancelled"].includes(parsed.phase)) return null;
    return parsed;
  } catch {
    return null;
  }
}

interface ExecutionBundle {
  intent: ExecRecord | null;
  start: ExecRecord | null;
  end: ExecRecord | null;
  legacy: ExecRecord | null;
  cancel: ExecRecord | null;
  exitRaw: number | null;
}

function readExecutionBundle(files: OpFiles, executionId: string, _container: string): ExecutionBundle {
  const pick = (path: string): ExecRecord | null => {
    const rec = readExecRecord(path);
    return rec && rec.execution_id === executionId ? rec : null;
  };
  return {
    intent: pick(files.intent),
    start: pick(files.start),
    end: pick(files.end),
    legacy: pick(files.json),
    cancel: pick(files.cancel),
    exitRaw: readNumberFile(files.exit, true),
  };
}

function isStrongRecord(rec: ExecRecord | null, executionId: string, container: string): rec is ExecRecord {
  return Boolean(
    rec &&
      rec.execution_id === executionId &&
      rec.container === container &&
      typeof rec.format_version === "number" &&
      rec.format_version >= EXEC_RECORD_FORMAT_VERSION &&
      typeof rec.container_id === "string" &&
      rec.container_id.length > 0,
  );
}

function trustedEndRecord(bundle: ExecutionBundle, executionId: string, container: string): ExecRecord | null {
  const rec = bundle.end;
  if (!isStrongRecord(rec, executionId, container)) return null;
  if (rec.phase !== "ended" || rec.source !== "container") return null;
  if (typeof rec.code !== "number" || !Number.isFinite(rec.code)) return null;
  // Only an in-container end fact with the real process identity is terminal.
  if (!rec.pid || !rec.pgid) return null;
  return rec;
}

function exitStatus(bundle: ExecutionBundle, executionId: string, container: string): "unknown" | "completed" | "failed" {
  const end = trustedEndRecord(bundle, executionId, container);
  if (end) return end.code === 0 ? "completed" : "failed";
  // A bare legacy .exit, a host-side projection, a missing container, or an
  // absent record is never terminal evidence.
  return "unknown";
}

function identityContainerId(
  bundle: ExecutionBundle,
  executionId: string,
  container: string,
): { id: string | null; conflict: boolean } {
  const ids = new Set<string>();
  // The host intent carries the container id before launch; start/legacy may
  // also be present. Conflicting ids are an identity conflict, not a reason to
  // probe or signal.
  for (const rec of [bundle.start, bundle.intent, bundle.legacy]) {
    if (isStrongRecord(rec, executionId, container) && rec.container_id) ids.add(rec.container_id);
  }
  return { id: ids.size === 1 ? [...ids][0]! : null, conflict: ids.size > 1 };
}

export type KaliExecutionStatus = "running" | "completed" | "failed" | "unknown";

export interface KaliExecutionEvidence {
  status: KaliExecutionStatus;
  evidenceRef?: string;
  reason?: string;
  effect?: "possible";
  code?: number;
  signal?: number | null;
  container?: string;
  container_id?: string;
  pid?: number;
  pgid?: number;
}

function terminalEvidence(
  code: number,
  evidenceRef: string,
  record: ExecRecord,
  container: string,
): KaliExecutionEvidence {
  const common = {
    evidenceRef,
    code,
    container,
    ...(record.container_id ? { container_id: record.container_id } : {}),
    ...(record.pid ? { pid: record.pid } : {}),
    ...(record.pgid ? { pgid: record.pgid } : {}),
    ...(record.signal != null ? { signal: record.signal } : {}),
  };
  if (code === 0) return { status: "completed", ...common };
  return { status: "failed", ...common, effect: "possible" };
}

type ProbeResult =
  | { kind: "alive" | "descendant"; pid?: number; pgid?: number }
  | { kind: "dead" }
  | { kind: "no_marker" }
  | { kind: "unknown"; reason: string };

function parseProbeResult(r: DockerExecResult): ProbeResult {
  if (r.code !== 0) return { kind: "unknown", reason: `probe_exit_${r.code}` };
  const line = r.stdout.trim().split(/\r?\n/)[0] ?? "";
  if (!line) return { kind: "unknown", reason: "probe_empty" };
  const [word, pRaw, gRaw] = line.split(/\s+/);
  const p = Number(pRaw);
  const g = Number(gRaw);
  switch (word) {
    case "alive":
      return { kind: "alive", ...(Number.isInteger(p) && p > 0 ? { pid: p } : {}), ...(Number.isInteger(g) && g > 0 ? { pgid: g } : {}) };
    case "descendant":
      return { kind: "descendant", ...(Number.isInteger(p) && p > 0 ? { pid: p } : {}), ...(Number.isInteger(g) && g > 0 ? { pgid: g } : {}) };
    case "dead":
      return { kind: "dead" };
    case "no_marker":
      return { kind: "no_marker" };
    case "pid_mismatch":
      return { kind: "unknown", reason: "pid_reused" };
    case "group_unknown":
      return { kind: "unknown", reason: "group_unconfirmed" };
    default:
      return { kind: "unknown", reason: `probe_unexpected:${line}` };
  }
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function readNumberFile(path: string, allowZero = false): number | null {
  try {
    const raw = readFileSync(path, "utf8").trim();
    if (!/^\d+$/.test(raw)) return null;
    const n = Number(raw);
    if (!Number.isSafeInteger(n)) return null;
    return n > 0 || (allowZero && n === 0) ? n : null;
  } catch {
    return null;
  }
}

function cancelGraceMs(opts: KaliStartOpts): number {
  const raw = opts.cancelGraceMs ?? 1_000;
  if (!Number.isFinite(raw)) return 1_000;
  return Math.max(0, Math.min(10_000, Math.floor(raw)));
}

/** Bounded KILL grace for the in-container timeout watchdog. */
function watchdogKillAfterSec(capSec: number): number {
  return Math.max(1, Math.min(30, Math.ceil(capSec / 10)));
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isMissingDockerObject(stderr: string): boolean {
  return /no such (object|container)|not found|does not exist|no such id/i.test(stderr);
}

function jsonPrefix(value: Record<string, unknown>): string {
  const text = JSON.stringify(value);
  return text.endsWith("}") ? text.slice(0, -1) : text;
}

interface WrapperPlan {
  executionId: string;
  container: string;
  containerId: string | null;
  campaignId: string;
  runId: string | null;
  controllerGeneration: number | null;
  fence: number | null;
  background: boolean;
  capSec: number;
  killAfterSec: number;
  argvPreview: string[];
  command: string;
  files: OpFiles;
}

/**
 * One generated wrapper for foreground and background runs. It re-execs under
 * setsid when available so the recorded PGID is a dedicated process group; it
 * writes the start record before spawning and the end record after waiting.
 * Both records are tmp+nonce+rename, and only this in-container wrapper ever
 * writes them.
 */
function buildExecWrapper(plan: WrapperPlan): string {
  const startPrefix = jsonPrefix({
    format_version: EXEC_RECORD_FORMAT_VERSION,
    execution_id: plan.executionId,
    source: "container",
    phase: "started",
    container: plan.container,
    ...(plan.containerId ? { container_id: plan.containerId } : {}),
    campaign_id: plan.campaignId,
    run_id: plan.runId,
    controller_generation: plan.controllerGeneration,
    fence: plan.fence,
    argv_preview: plan.argvPreview,
    watchdog: { timeout_sec: plan.capSec, kill_after_sec: plan.killAfterSec },
  });
  const endPrefix = jsonPrefix({
    format_version: EXEC_RECORD_FORMAT_VERSION,
    execution_id: plan.executionId,
    source: "container",
    phase: "ended",
    container: plan.container,
    ...(plan.containerId ? { container_id: plan.containerId } : {}),
    campaign_id: plan.campaignId,
    run_id: plan.runId,
    controller_generation: plan.controllerGeneration,
    fence: plan.fence,
    argv_preview: plan.argvPreview,
    watchdog: { timeout_sec: plan.capSec, kill_after_sec: plan.killAfterSec },
  });
  return [
    "#!/bin/sh",
    "# rionext unified exec wrapper v2 (foreground/background)",
    "set +e",
    `EXEC_ID=${shQuote(plan.executionId)}`,
    `OPS=${shQuote(dirname(plan.files.containerStart))}`,
    `START=${shQuote(plan.files.containerStart)}`,
    `END=${shQuote(plan.files.containerEnd)}`,
    `PIDFILE=${shQuote(plan.files.containerPid)}`,
    `PGIDFILE=${shQuote(plan.files.containerPgid)}`,
    `OUT=${shQuote(plan.files.containerOut)}`,
    `ERR=${shQuote(plan.files.containerErr)}`,
    `EXITFILE=${shQuote(plan.files.containerExit)}`,
    `CONTAINER=${shQuote(plan.container)}`,
    `CONTAINER_ID=${shQuote(plan.containerId ?? "")}`,
    `CAP=${shQuote(String(plan.capSec))}`,
    `KILL_AFTER=${shQuote(String(plan.killAfterSec))}`,
    `BACKGROUND=${plan.background ? "1" : "0"}`,
    `START_PREFIX=${shQuote(startPrefix)}`,
    `END_PREFIX=${shQuote(endPrefix)}`,
    'NONCE="$$-$(date +%s%N 2>/dev/null || date +%s)-${RANDOM:-0}"',
    "N=0",
    "write_atomic() {",
    "  target=$1",
    "  content=$2",
    "  N=$((N + 1))",
    '  tmp="${target}.tmp.$$.${NONCE}.${N}"',
    '  printf \'%s\\n\' "$content" > "$tmp" 2>/dev/null && mv -f "$tmp" "$target" 2>/dev/null',
    '  rm -f "$tmp" 2>/dev/null',
    "}",
    'mkdir -p "$OPS" 2>/dev/null || true',
    'export RIONEXT_EXEC="$EXEC_ID"',
    'if [ -z "${RIONEXT_EXEC_SETSID:-}" ] && command -v setsid >/dev/null 2>&1; then',
    "  # Only use setsid when -w propagates the child status (util-linux does;",
    "  # some BusyBox builds return 0 immediately).",
    "  setsid -w sh -c 'exit 7' >/dev/null 2>&1",
    "  SETSID_RC=$?",
    '  if [ "$SETSID_RC" -eq 7 ]; then',
    "    export RIONEXT_EXEC_SETSID=1",
    '    exec setsid -w sh "$0" "$@"',
    "  fi",
    "fi",
    "unset RIONEXT_EXEC_SETSID",
    "PID=$$",
    'STAT=$(cat "/proc/$$/stat" 2>/dev/null)',
    'REST=${STAT##*) }',
    "PGID=$(printf '%s\\n' \"$REST\" | awk '{print $3}' 2>/dev/null)",
    'case "$PGID" in \'\'|*[!0-9]*) PGID="" ;; esac',
    'if [ -z "$PGID" ]; then PGID=$(ps -o pgid= -p $$ 2>/dev/null | tr -d \' \'); fi',
    'case "$PGID" in \'\'|*[!0-9]*) PGID=$PID ;; esac',
    'if [ -z "$CONTAINER_ID" ]; then',
    "  CONTAINER_ID=$(sed -n 's/.*docker-\\([0-9a-f]\\{12,\\}\\).*/\\1/p' /proc/self/cgroup 2>/dev/null | head -n1)",
    "fi",
    'write_atomic "$PIDFILE" "$PID"',
    'write_atomic "$PGIDFILE" "$PGID"',
    'NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)',
    'write_atomic "$START" "$(printf \'%s,"pid":%s,"pgid":%s,"started_at":"%s"}\' "$START_PREFIX" "$PID" "$PGID" "$NOW")"',
    'CHILD=""',
    "write_end() {",
    "  code=$1",
    '  now=$(date -u +%Y-%m-%dT%H:%M:%SZ)',
    "  sig=null",
    '  if [ "$code" -gt 128 ] 2>/dev/null && [ "$code" -lt 160 ] 2>/dev/null; then',
    "    sig=$((code - 128))",
    "  fi",
    "  tflag=false",
    '  { [ "$code" -eq 124 ] || [ "$code" -eq 137 ]; } 2>/dev/null && tflag=true',
    '  write_atomic "$END" "$(printf \'%s,"pid":%s,"pgid":%s,"code":%s,"signal":%s,"timed_out":%s,"ended_at":"%s"}\' "$END_PREFIX" "$PID" "$PGID" "$code" "$sig" "$tflag" "$now")"',
    "}",
    "on_signal() {",
    "  trap '' TERM INT HUP",
    '  if [ -n "$CHILD" ]; then kill -TERM "$CHILD" 2>/dev/null || true; fi',
    "  # A cancelled wrapper cannot prove its descendants are gone: no end fact.",
    "  exit 143",
    "}",
    "trap 'on_signal' TERM INT HUP",
    'if [ "$BACKGROUND" = "1" ]; then',
    `  timeout -k "$KILL_AFTER" "$CAP" ${plan.command} > "$OUT" 2> "$ERR" &`,
    "else",
    `  timeout -k "$KILL_AFTER" "$CAP" ${plan.command} &`,
    "fi",
    "CHILD=$!",
    'wait "$CHILD"',
    "CODE=$?",
    "trap - TERM INT HUP",
    'write_end "$CODE"',
    'if [ "$BACKGROUND" = "1" ]; then',
    '  write_atomic "$EXITFILE" "$CODE"',
    "fi",
    'exit "$CODE"',
    "",
  ].join("\n");
}

export function probeCommand(
  executionId: string,
  pid: number | null,
  pgid: number | null,
  pidPath: string,
  pgidPath: string,
): string {
  return [
    "# rionext-probe-v2",
    `ID=${shQuote(executionId)}`,
    `P=${shQuote(pid == null ? "" : String(pid))}`,
    `G=${shQuote(pgid == null ? "" : String(pgid))}`,
    `PIDFILE=${shQuote(pidPath)}`,
    `PGIDFILE=${shQuote(pgidPath)}`,
    'if [ -z "$P" ] && [ -f "$PIDFILE" ]; then P=$(cat "$PIDFILE" 2>/dev/null); fi',
    'if [ -z "$G" ] && [ -f "$PGIDFILE" ]; then G=$(cat "$PGIDFILE" 2>/dev/null); fi',
    'case "$P" in \'\'|*[!0-9]*) P="" ;; esac',
    'case "$G" in \'\'|*[!0-9]*) G="" ;; esac',
    "# comm may contain spaces and ')'; parse pgrp after the last ') '.",
    "pgid_of() {",
    '  st=$(cat "/proc/$1/stat" 2>/dev/null)',
    '  r=${st##*) }',
    '  printf \'%s\\n\' "$r" | awk \'{print $3}\' 2>/dev/null',
    "}",
    'if [ -n "$P" ] && [ -d "/proc/$P" ]; then',
    '  if tr "\\000" "\\n" < "/proc/$P/environ" 2>/dev/null | grep -Fqx "RIONEXT_EXEC=$ID"; then',
    '    ag=$(pgid_of "$P")',
    '    [ -n "$ag" ] && G=$ag',
    '    echo "alive $P $G"',
    "  else",
    '    echo "pid_mismatch $P"',
    "  fi",
    "  exit 0",
    "fi",
    'for f in /proc/[0-9]*/environ; do',
    '  [ -r "$f" ] || continue',
    '  if tr "\\000" "\\n" < "$f" 2>/dev/null | grep -Fqx "RIONEXT_EXEC=$ID"; then',
    '    mp=${f#/proc/}; mp=${mp%/environ}',
    '    mg=$(pgid_of "$mp")',
    '    if [ -z "$P" ]; then',
    '      echo "alive $mp $mg"',
    "    else",
    '      echo "descendant $mp $mg"',
    "    fi",
    "    exit 0",
    "  fi",
    "done",
    'if [ -z "$P" ]; then echo "no_marker"; exit 0; fi',
    "# No marker process remains. The recorded group being empty proves no",
    "# attributable process is left; a group that still has members is unknown",
    "# because it may be shared with unrelated processes.",
    'if [ -n "$G" ] && [ "$G" -gt 1 ] 2>/dev/null; then',
    '  if kill -0 "-$G" 2>/dev/null; then',
    '    echo "group_unknown $G"',
    "  else",
    '    echo "dead"',
    "  fi",
    "else",
    '  echo "group_unknown"',
    "fi",
    "exit 0",
  ].join("\n");
}

export function signalCommand(executionId: string, pid: number | null, pgid: number | null, signal: "TERM" | "KILL"): string {
  return [
    "# rionext-signal-v2",
    `ID=${shQuote(executionId)}`,
    `P=${shQuote(pid == null ? "" : String(pid))}`,
    `G=${shQuote(pgid == null ? "" : String(pgid))}`,
    `SIG=${shQuote(signal)}`,
    'case "$P" in \'\'|*[!0-9]*) P="" ;; esac',
    'case "$G" in \'\'|*[!0-9]*) G="" ;; esac',
    'if [ -n "$G" ] && [ "$G" -gt 1 ] 2>/dev/null && [ "$G" = "$P" ]; then',
    `  if kill -${signal} "-$G" 2>/dev/null; then echo group_sent; exit 0; fi`,
    "fi",
    'if [ -n "$P" ] && [ "$P" -gt 1 ] 2>/dev/null; then',
    '  if [ -r "/proc/$P/environ" ] && tr "\\000" "\\n" < "/proc/$P/environ" 2>/dev/null | grep -Fqx "RIONEXT_EXEC=$ID"; then',
    `    if kill -${signal} "$P" 2>/dev/null; then echo pid_sent; exit 0; fi`,
    "  fi",
    "fi",
    "sent=0",
    'for f in /proc/[0-9]*/environ; do',
    '  [ -r "$f" ] || continue',
    '  if tr "\\000" "\\n" < "$f" 2>/dev/null | grep -Fqx "RIONEXT_EXEC=$ID"; then',
    '    mp=${f#/proc/}; mp=${mp%/environ}',
    `    if [ "$mp" -gt 1 ] 2>/dev/null; then kill -${signal} "$mp" 2>/dev/null && sent=1; fi`,
    "  fi",
    "done",
    '[ "$sent" = 1 ] && { echo marker_sent; exit 0; }',
    'echo "signal_failed"',
    "exit 0",
  ].join("\n");
}
