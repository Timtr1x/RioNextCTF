import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { DomainError } from "../domain/errors.ts";
import { hashJson } from "../domain/fingerprint.ts";
import { ContainerInitCoordinator, processInitCoordinator } from "./container-init.ts";
import type { DockerCli, DockerExecResult } from "./docker-cli.ts";
import { ProcessDockerCli } from "./docker-cli.ts";
import {
  checkEgress,
  checkRedirect,
  ipv4ToInt,
  isLoopbackHost,
  isValidIpv4Cidr,
  parseAllowList,
  parseDestination,
  type AllowEntry,
  type ResolveFn,
} from "./egress.ts";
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
export interface PlaywrightCookieInput {
  name: string;
  value: string;
  url?: string;
  domain?: string;
  path?: string;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
}

export interface PlaywrightCmd {
  op: string;
  url?: string;
  ref?: string;
  selector?: string;
  text?: string;
  key?: string;
  identity?: string;
  headers?: Record<string, string>;
  cookies?: PlaywrightCookieInput[];
  script?: string;
  timeout_ms?: number;
  redirects?: string[];
}

export interface TrafficReplayCmd {
  traffic_id?: string;
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
  follow_redirects?: boolean;
  timeout_ms?: number;
}

export interface KaliSharedSpec {
  name: string;
  mountHost: string;
  containerRoot: string;
  limits?: { memory?: string; cpus?: string };
}

export const DEFAULT_SHARED_LIMITS = { memory: "16g", cpus: "8" } as const;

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
  /** Optional safe upstream proxy URL (or falls back to RIONEXT_UPSTREAM_PROXY). */
  upstreamProxy?: string;
  /** Optional per-host egress rate cap per window; defaults to DEFAULT_KALI_LIMITS.ratePerHost (20). */
  ratePerHost?: number;
  /** Optional sync-first fast window (ms) for async background scanners before auto-backgrounding. */
  fastWindowMs?: number;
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

const ALLOWED_UPSTREAM_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks5:", "socks5h:", "socks4:", "socks4a:"]);

export function sanitizeUpstreamProxy(raw: string | undefined): string | null {
  const s = (raw ?? "").trim();
  if (!s) return null;
  if (/[\s\0;|`'"\\$<>]/.test(s) || /key|secret|token|password/i.test(s)) return null;
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return null;
  }
  if (!ALLOWED_UPSTREAM_PROXY_PROTOCOLS.has(url.protocol)) return null;
  if (url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  if (!host || !/^[a-z0-9._:\[\]-]+$/.test(host)) return null;
  if (url.port) {
    const p = Number(url.port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) return null;
  }
  return s;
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
  const safeProxy = sanitizeUpstreamProxy(opts.upstreamProxy ?? process.env.RIONEXT_UPSTREAM_PROXY);
  if (safeProxy) {
    env.HTTP_PROXY = safeProxy;
    env.HTTPS_PROXY = safeProxy;
    env.ALL_PROXY = safeProxy;
    env.http_proxy = safeProxy;
    env.https_proxy = safeProxy;
    env.all_proxy = safeProxy;
    env.NO_PROXY = "127.0.0.1,localhost,::1";
    env.no_proxy = "127.0.0.1,localhost,::1";
  }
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
    ...(safeProxy ? { upstreamProxy: safeProxy } : {}),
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
    if (e.cidr && isValidIpv4Cidr(e.cidr)) {
      ips.add(e.cidr);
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
  for (const [k, v] of Object.entries(env)) {
    if (banned.test(k) || /key|secret|token|password/i.test(k)) {
      if (k !== "HOME" && k !== "LANG" && k !== "RIONEXT_CAMPAIGN" && k !== "RIONEXT_ALLOW_IPS" && k !== "DISABLE_UPDATE_CHECK") {
        throw new DomainError("kali_env", `refusing to pass ${k} into the container`, "denied");
      }
    }
    if (/_PROXY$/i.test(k) && (/:\/\/[^/]*@/.test(v) || /key|secret|token|password/i.test(v))) {
      throw new DomainError("kali_env", `refusing to pass credentials in ${k} into the container`, "denied");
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

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DomainError("cancelled", "rate limit wait cancelled", "cancelled"));
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DomainError("cancelled", "rate limit wait cancelled", "cancelled"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class HostRateLimit {
  private readonly hits = new Map<string, number[]>();
  private readonly max: number;
  private readonly windowMs: number;

  constructor(
    max = DEFAULT_KALI_LIMITS.ratePerHost,
    windowMs = DEFAULT_KALI_LIMITS.rateWindowMs,
  ) {
    this.max = max;
    this.windowMs = windowMs;
  }

  private effectiveLimit(limitOverride?: number): number {
    if (limitOverride !== undefined && Number.isFinite(limitOverride) && limitOverride > 0) {
      return Math.floor(limitOverride);
    }
    return this.max;
  }

  admit(host: string, limitOverride?: number, now = Date.now()): boolean {
    const limit = this.effectiveLimit(limitOverride);
    const cut = now - this.windowMs;
    const prev = (this.hits.get(host) ?? []).filter((t) => t > cut);
    if (prev.length >= limit) {
      this.hits.set(host, prev);
      return false;
    }
    prev.push(now);
    this.hits.set(host, prev);
    return true;
  }

  async admitAsync(
    host: string,
    limitOverride?: number,
    maxWaitMs = 1_500,
    signal?: AbortSignal,
    nowFn: () => number = Date.now,
  ): Promise<boolean> {
    const now = nowFn();
    if (this.admit(host, limitOverride, now)) return true;
    const limit = this.effectiveLimit(limitOverride);
    const cut = now - this.windowMs;
    const prev = (this.hits.get(host) ?? []).filter((t) => t > cut);
    if (prev.length < limit) return this.admit(host, limitOverride, nowFn());
    const oldestBlocking = prev[prev.length - limit];
    if (oldestBlocking === undefined) return false;
    const waitMs = oldestBlocking + this.windowMs - now + 1;
    if (waitMs <= 0) return this.admit(host, limitOverride, nowFn());
    if (waitMs > maxWaitMs) return false;
    await abortableDelay(waitMs, signal);
    return this.admit(host, limitOverride, nowFn());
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
    mkdirSync(join(opts.workspaceHost, "shared"), { recursive: true });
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
  private async admitExecAsync(
    opts: KaliStartOpts,
    bin: string,
    args: string[],
    extra?: { url?: string; redirects?: string[]; signal?: AbortSignal },
  ): Promise<void> {
    assertKaliArgv(bin, args, opts.capabilities);
    const allow = parseAllowList(opts.allowAssets);
    if (allow.length > 0) {
      assertNoFileSourcedTargetFlags(bin, args);
    }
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
    const targets = collectExecNetTargets(bin, args, extra?.url);
    if (allow.length > 0) {
      assertRequiredNetTargets(bin, args, targets, extra?.url);
    }
    for (const dest of targets) await presolve(dest);
    if (extra?.url) {
      for (const loc of extra.redirects ?? []) await presolve(loc);
    }
    const syncResolve = (host: string): string[] => {
      const hit = pre.get(host);
      if (hit) return hit;
      throw new DomainError("dns_failed", `dns_failed:${host}`, "denied");
    };
    const ratedHosts = new Set<string>();
    for (const dest of targets) {
      const redirects = extra?.url && dest === extra.url ? (extra.redirects ?? []) : [];
      await this.admitNetAsync(dest, allow, syncResolve, redirects, opts.ratePerHost, extra?.signal, ratedHosts);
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
    if (allow.length > 0) {
      assertNoFileSourcedTargetFlags(bin, args);
    }
    const resolve = opts.resolve ?? ((h: string) => defaultResolve(h));
    const targets = collectExecNetTargets(bin, args, extra?.url);
    if (allow.length > 0) {
      assertRequiredNetTargets(bin, args, targets, extra?.url);
    }
    const ratedHosts = new Set<string>();
    for (const dest of targets) {
      const redirects = extra?.url && dest === extra.url ? (extra.redirects ?? []) : [];
      this.admitNet(dest, allow, resolve, redirects, opts.ratePerHost, ratedHosts);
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
    mkdirSync(join(opts.workspaceHost, "shared"), { recursive: true });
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
    } else if ((opts.fastWindowMs ?? 0) > 0) {
      const deadline = Date.now() + Math.max(0, opts.fastWindowMs!);
      const pollSteps = [100, 150, 250];
      let stepIdx = 0;
      while (true) {
        if (signal?.aborted) {
          await this.cancelExecution(opts, executionId).catch(() => "unknown" as const);
          break;
        }
        if (this.containerEndStatus(opts, executionId) != null) {
          return { ...this.collectBackground(opts, executionId), pending: false as const };
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const waitMs = Math.min(pollSteps[Math.min(stepIdx, pollSteps.length - 1)]!, remaining);
        stepIdx += 1;
        await delayAbortable(waitMs, signal);
      }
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
    cmd: PlaywrightCmd,
    signal?: AbortSignal,
  ): Promise<DockerExecResult & { truncated: boolean; container: string }> {
    if (!PLAYWRIGHT_OPS.has(cmd.op)) {
      throw new DomainError("playwright_op", `unknown playwright op ${cmd.op}`, "invalid_input");
    }
    if (cmd.op === "goto" && cmd.url) {
      const allow = parseAllowList(opts.allowAssets);
      const resolve = opts.resolve ?? ((h: string) => defaultResolve(h));
      await this.admitNetAsync(cmd.url, allow, resolve, cmd.redirects ?? [], opts.ratePerHost, signal);
    }
    const spec = await this.ensureAsync(opts, signal);
    const sharedDir = `${containerRootOf(opts)}/shared/sessions`;
    const pwInput = opts.runId
      ? { ...cmd, session_id: opts.runId, run_dir: runRootOf(opts), shared_dir: sharedDir, identity: cmd.identity }
      : { ...cmd, shared_dir: sharedDir, identity: cmd.identity };
    const result = await this.docker.runAsync(["exec", "-i", spec.name, "node", "/opt/rionext/pw-ctl.mjs"], {
      input: JSON.stringify(pwInput),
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

  async replayTrafficAsync(
    opts: KaliStartOpts,
    cmd: TrafficReplayCmd,
    signal?: AbortSignal,
  ): Promise<DockerExecResult & { truncated: boolean; container: string }> {
    const validated = validateTrafficReplayInput(cmd);
    const allow = parseAllowList(opts.allowAssets);
    const resolve = opts.resolve ?? ((h: string) => defaultResolve(h));
    const ratedHosts = new Set<string>();
    const startMs = Date.now();

    let currentUrl = validated.url;
    let currentMethod = validated.method;
    let currentHeaders = { ...validated.headers };
    let currentBody = validated.body;
    const maxHops = validated.followRedirects ? 5 : 0;

    const initialDest = assertReplayDestinationAllowed(currentUrl);
    const initialIsLoopback = isLoopbackHost(initialDest.host);
    await this.admitNetAsync(currentUrl, allow, resolve, [], opts.ratePerHost, signal, ratedHosts);
    const spec = await this.ensureAsync(opts, signal);

    for (let hop = 0; hop <= maxHops; hop++) {
      if (hop > 0) {
        assertReplayDestinationAllowed(currentUrl, initialIsLoopback);
        await this.admitNetAsync(currentUrl, allow, resolve, [], opts.ratePerHost, signal, ratedHosts);
      }
      const curlArgv = buildReplayCurlArgv(
        spec.name,
        currentMethod,
        currentUrl,
        currentHeaders,
        currentBody !== undefined,
        validated.maxTimeSec,
      );
      const result = await this.docker.runAsync(curlArgv, {
        input: currentBody,
        timeoutMs: validated.timeoutMs + 5_000,
        maxBytes: DEFAULT_KALI_LIMITS.maxOutputBytes,
        signal,
      });
      if (result.code !== 0 || result.timedOut || result.aborted || result.spawnFailed) {
        const truncated =
          result.stdout.length >= DEFAULT_KALI_LIMITS.maxOutputBytes ||
          result.stderr.length >= DEFAULT_KALI_LIMITS.maxOutputBytes;
        const failed = {
          ...result,
          truncated,
          container: spec.name,
          ...(signal?.aborted ? { aborted: true } : {}),
        };
        this.last.set(opts.runId ?? opts.campaignId, failed);
        return failed;
      }
      const parsed = parseCurlHttpResponse(result.stdout);
      const isRedirect =
        validated.followRedirects &&
        parsed.status !== null &&
        REDIRECT_STATUSES.has(parsed.status) &&
        typeof parsed.headers.location === "string" &&
        parsed.headers.location.trim().length > 0;
      if (isRedirect) {
        if (hop >= maxHops) {
          throw new DomainError("redirect_limit", "exceeded max redirect hops", "denied");
        }
        const nextUrl = resolveRedirectUrl(currentUrl, parsed.headers.location!);
        if (new URL(nextUrl).origin !== new URL(currentUrl).origin) {
          currentHeaders = stripSensitiveRedirectHeaders(currentHeaders);
        }
        if (POST_TO_GET_STATUSES.has(parsed.status!) && currentMethod === "POST") {
          currentMethod = "GET";
          currentBody = undefined;
          currentHeaders = stripBodyHeaders(currentHeaders);
        }
        currentUrl = nextUrl;
        continue;
      }
      const receipt = {
        ok: true,
        method: currentMethod,
        url: currentUrl,
        status: parsed.status,
        req_headers: currentHeaders,
        req_body: (currentBody ?? "").slice(0, 32 * 1024),
        res_headers: parsed.headers,
        res_body: parsed.body.slice(0, 64 * 1024),
        duration_ms: Date.now() - startMs,
        hops: hop,
      };
      const out = {
        stdout: JSON.stringify(receipt),
        stderr: result.stderr,
        code: 0,
        timedOut: false,
        truncated: result.stdout.length >= DEFAULT_KALI_LIMITS.maxOutputBytes,
        container: spec.name,
        ...(signal?.aborted ? { aborted: true } : {}),
      };
      this.last.set(opts.runId ?? opts.campaignId, out);
      return out;
    }

    throw new DomainError("redirect_limit", "exceeded max redirect hops", "denied");
  }

  async writeWorkspaceAsync(
    opts: KaliStartOpts,
    path: string,
    content: string,
    signal?: AbortSignal,
  ): Promise<DockerExecResult & { truncated: boolean; container: string }> {
    const target = resolveWorkspaceWriteTarget(opts, path);
    if (content.length > DEFAULT_KALI_LIMITS.maxOutputBytes) {
      throw new DomainError("disk_cap", "workspace write exceeds output cap", "denied");
    }
    mkdirSync(opts.workspaceHost, { recursive: true });
    const used = workspaceBytes(opts.workspaceHost);
    if (used + content.length > DEFAULT_KALI_LIMITS.maxWorkspaceBytes) {
      throw new DomainError("disk_cap", "workspace disk occupancy exceeds limit", "denied");
    }
    mkdirSync(dirname(target.hostDest), { recursive: true });
    writeFileSync(target.hostDest, content, "utf8");
    const spec = await this.ensureAsync(opts, signal);
    const body = JSON.stringify({ ok: true, path: target.containerPath, bytes: Buffer.byteLength(content, "utf8") });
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
    const target = resolveWorkspaceWriteTarget(opts, path);
    if (content.length > DEFAULT_KALI_LIMITS.maxOutputBytes) {
      throw new DomainError("disk_cap", "workspace write exceeds output cap", "denied");
    }
    mkdirSync(opts.workspaceHost, { recursive: true });
    const used = workspaceBytes(opts.workspaceHost);
    if (used + content.length > DEFAULT_KALI_LIMITS.maxWorkspaceBytes) {
      throw new DomainError("disk_cap", "workspace disk occupancy exceeds limit", "denied");
    }
    mkdirSync(dirname(target.hostDest), { recursive: true });
    writeFileSync(target.hostDest, content, "utf8");
    const spec = this.ensure(opts);
    const body = JSON.stringify({ ok: true, path: target.containerPath, bytes: Buffer.byteLength(content, "utf8") });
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
    cmd: PlaywrightCmd,
  ): DockerExecResult & { truncated: boolean; container: string } {
    if (!PLAYWRIGHT_OPS.has(cmd.op)) {
      throw new DomainError("playwright_op", `unknown playwright op ${cmd.op}`, "invalid_input");
    }
    if (cmd.op === "goto" && cmd.url) {
      const allow = parseAllowList(opts.allowAssets);
      const resolve = opts.resolve ?? ((h: string) => defaultResolve(h));
      this.admitNet(cmd.url, allow, resolve, cmd.redirects ?? [], opts.ratePerHost);
    }
    const spec = this.ensure(opts);
    const sharedDir = `${containerRootOf(opts)}/shared/sessions`;
    const pwInput = opts.runId
      ? { ...cmd, session_id: opts.runId, run_dir: runRootOf(opts), shared_dir: sharedDir, identity: cmd.identity }
      : { ...cmd, shared_dir: sharedDir, identity: cmd.identity };
    const result = this.docker.run(["exec", "-i", spec.name, "node", "/opt/rionext/pw-ctl.mjs"], {
      input: JSON.stringify(pwInput),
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

  replayTraffic(
    opts: KaliStartOpts,
    cmd: TrafficReplayCmd,
  ): DockerExecResult & { truncated: boolean; container: string } {
    const validated = validateTrafficReplayInput(cmd);
    const allow = parseAllowList(opts.allowAssets);
    const resolve = opts.resolve ?? ((h: string) => defaultResolve(h));
    const ratedHosts = new Set<string>();
    const startMs = Date.now();

    let currentUrl = validated.url;
    let currentMethod = validated.method;
    let currentHeaders = { ...validated.headers };
    let currentBody = validated.body;
    const maxHops = validated.followRedirects ? 5 : 0;

    const initialDest = assertReplayDestinationAllowed(currentUrl);
    const initialIsLoopback = isLoopbackHost(initialDest.host);
    this.admitNet(currentUrl, allow, resolve, [], opts.ratePerHost, ratedHosts);
    const spec = this.ensure(opts);

    for (let hop = 0; hop <= maxHops; hop++) {
      if (hop > 0) {
        assertReplayDestinationAllowed(currentUrl, initialIsLoopback);
        this.admitNet(currentUrl, allow, resolve, [], opts.ratePerHost, ratedHosts);
      }
      const curlArgv = buildReplayCurlArgv(
        spec.name,
        currentMethod,
        currentUrl,
        currentHeaders,
        currentBody !== undefined,
        validated.maxTimeSec,
      );
      const result = this.docker.run(curlArgv, {
        input: currentBody,
        timeoutMs: validated.timeoutMs + 5_000,
        maxBytes: DEFAULT_KALI_LIMITS.maxOutputBytes,
      });
      if (result.code !== 0 || result.timedOut || result.aborted || result.spawnFailed) {
        const truncated =
          result.stdout.length >= DEFAULT_KALI_LIMITS.maxOutputBytes ||
          result.stderr.length >= DEFAULT_KALI_LIMITS.maxOutputBytes;
        const failed = { ...result, truncated, container: spec.name };
        this.last.set(opts.runId ?? opts.campaignId, failed);
        return failed;
      }
      const parsed = parseCurlHttpResponse(result.stdout);
      const isRedirect =
        validated.followRedirects &&
        parsed.status !== null &&
        REDIRECT_STATUSES.has(parsed.status) &&
        typeof parsed.headers.location === "string" &&
        parsed.headers.location.trim().length > 0;
      if (isRedirect) {
        if (hop >= maxHops) {
          throw new DomainError("redirect_limit", "exceeded max redirect hops", "denied");
        }
        const nextUrl = resolveRedirectUrl(currentUrl, parsed.headers.location!);
        if (new URL(nextUrl).origin !== new URL(currentUrl).origin) {
          currentHeaders = stripSensitiveRedirectHeaders(currentHeaders);
        }
        if (POST_TO_GET_STATUSES.has(parsed.status!) && currentMethod === "POST") {
          currentMethod = "GET";
          currentBody = undefined;
          currentHeaders = stripBodyHeaders(currentHeaders);
        }
        currentUrl = nextUrl;
        continue;
      }
      const receipt = {
        ok: true,
        method: currentMethod,
        url: currentUrl,
        status: parsed.status,
        req_headers: currentHeaders,
        req_body: (currentBody ?? "").slice(0, 32 * 1024),
        res_headers: parsed.headers,
        res_body: parsed.body.slice(0, 64 * 1024),
        duration_ms: Date.now() - startMs,
        hops: hop,
      };
      const out = {
        stdout: JSON.stringify(receipt),
        stderr: result.stderr,
        code: 0,
        timedOut: false,
        truncated: result.stdout.length >= DEFAULT_KALI_LIMITS.maxOutputBytes,
        container: spec.name,
      };
      this.last.set(opts.runId ?? opts.campaignId, out);
      return out;
    }

    throw new DomainError("redirect_limit", "exceeded max redirect hops", "denied");
  }

  /** Fire-and-forget browser session cleanup for a finished run. Never throws. */
  closePlaywrightSession(opts: KaliStartOpts): void {
    if (!opts.runId) return;
    try {
      void this.docker
        .runAsync(["exec", "-i", opts.shared?.name ?? containerName(opts.campaignId), "node", "/opt/rionext/pw-ctl.mjs"], {
          input: JSON.stringify({
            op: "close",
            session_id: opts.runId,
            shared_dir: `${containerRootOf(opts)}/shared/sessions`,
          }),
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

  private admitNet(
    raw: string,
    allow: AllowEntry[],
    resolve: ResolveFn,
    redirects: string[],
    ratePerHost?: number,
    ratedHosts?: Set<string>,
  ): void {
    const dest = parseDestination(raw);
    const first = checkEgress(dest, allow, resolve);
    if (!first.ok) throw new DomainError("egress_denied", first.reason, "denied");
    if (!ratedHosts?.has(dest.host)) {
      if (!this.rate.admit(dest.host, ratePerHost)) {
        throw new DomainError("rate_limited", `rate limit for ${dest.host}`, "denied");
      }
      ratedHosts?.add(dest.host);
    }
    for (const loc of redirects) {
      const hop = checkRedirect(loc, allow, resolve);
      if (!hop.ok) throw new DomainError("redirect_denied", hop.reason, "denied");
      if (!this.rate.admit(hop.dest.host, ratePerHost)) {
        throw new DomainError("rate_limited", `rate limit for ${hop.dest.host}`, "denied");
      }
    }
  }

  private async admitNetAsync(
    raw: string,
    allow: AllowEntry[],
    resolve: ResolveFn,
    redirects: string[],
    ratePerHost?: number,
    signal?: AbortSignal,
    ratedHosts?: Set<string>,
  ): Promise<void> {
    const dest = parseDestination(raw);
    const first = checkEgress(dest, allow, resolve);
    if (!first.ok) throw new DomainError("egress_denied", first.reason, "denied");
    if (!ratedHosts?.has(dest.host)) {
      const ok = await this.rate.admitAsync(dest.host, ratePerHost, 1_500, signal);
      if (!ok) throw new DomainError("rate_limited", `rate limit for ${dest.host}`, "denied");
      ratedHosts?.add(dest.host);
    }
    for (const loc of redirects) {
      const hop = checkRedirect(loc, allow, resolve);
      if (!hop.ok) throw new DomainError("redirect_denied", hop.reason, "denied");
      const ok = await this.rate.admitAsync(hop.dest.host, ratePerHost, 1_500, signal);
      if (!ok) throw new DomainError("rate_limited", `rate limit for ${hop.dest.host}`, "denied");
    }
  }
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const POST_TO_GET_STATUSES = new Set([301, 302, 303]);
const INTERNAL_DAEMON_PORTS = new Set([18765, 18766]);
const RFC7230_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HEADER_VALUE_CTL_RE = /[\x00-\x08\x0a-\x1f\x7f]/;

function isShorthandIpv4Url(raw: string): boolean {
  const trimmed = raw.trim();
  let afterScheme: string | null = null;
  const schemeMatch = trimmed.match(/^[a-zA-Z][a-zA-Z0-9+.-]*:[\\/]+(.+)$/);
  if (schemeMatch) {
    afterScheme = schemeMatch[1]!;
  } else {
    const relMatch = trimmed.match(/^[\\/]+(.+)$/);
    if (relMatch) afterScheme = relMatch[1]!;
  }
  if (!afterScheme) return false;
  const normalizedSep = afterScheme.replace(/\\/g, "/");
  if (isShorthandIpv4Target(normalizedSep)) return true;
  const splitIdx = normalizedSep.search(/[/?#]/);
  const authority = splitIdx >= 0 ? normalizedSep.slice(0, splitIdx) : normalizedSep;
  const atIdx = authority.lastIndexOf("@");
  const hostPort = atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
  const hp = hostPort.match(/^([^:]+?)(?::(\d{1,5}))?$/);
  if (hp && hp[1]!.endsWith(".")) {
    const stripped = `${hp[1]!.slice(0, -1)}${hp[2] ? `:${hp[2]}` : ""}`;
    if (isShorthandIpv4Target(stripped)) return true;
  }
  return false;
}

function assertReplayDestinationAllowed(rawUrl: string, initialIsLoopback?: boolean) {
  const dest = parseDestination(rawUrl);
  if (isLoopbackHost(dest.host)) {
    if (INTERNAL_DAEMON_PORTS.has(dest.port)) {
      throw new DomainError(
        "egress_denied",
        `internal container daemon port ${dest.port} on loopback is denied`,
        "denied",
      );
    }
    if (initialIsLoopback === false) {
      throw new DomainError(
        "egress_denied",
        `cross-origin redirect from non-loopback target to loopback host ${dest.host} is denied`,
        "denied",
      );
    }
  }
  return dest;
}

function validateTrafficReplayInput(cmd: TrafficReplayCmd): {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | undefined;
  followRedirects: boolean;
  timeoutMs: number;
  maxTimeSec: number;
} {
  const method = String(cmd.method || "GET").trim().toUpperCase();
  if (!/^[A-Z]{1,16}$/.test(method)) {
    throw new DomainError("invalid_input", `invalid HTTP method: ${method}`, "invalid_input");
  }
  const url = String(cmd.url || "").trim();
  if (!url) {
    throw new DomainError("invalid_input", "traffic_replay requires a url", "invalid_input");
  }
  if (isShorthandIpv4Url(url)) {
    throw new DomainError("egress_denied", `shorthand IPv4 target is not allowed: ${url}`, "denied");
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new DomainError("invalid_input", `invalid traffic_replay url: ${url}`, "invalid_input");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new DomainError("egress_denied", `unsupported traffic_replay protocol: ${parsed.protocol}`, "denied");
  }
  const normalizedUrl = parsed.toString();
  assertReplayDestinationAllowed(normalizedUrl);
  const headers: Record<string, string> = {};
  if (cmd.headers && typeof cmd.headers === "object") {
    for (const [k, v] of Object.entries(cmd.headers)) {
      const ks = String(k);
      const vs = String(v);
      if (!RFC7230_HEADER_NAME_RE.test(ks) || HEADER_VALUE_CTL_RE.test(vs)) {
        throw new DomainError("invalid_input", `invalid header: ${ks}`, "invalid_input");
      }
      headers[ks] = vs;
    }
  }
  const timeoutMs = Math.max(
    1_000,
    Math.min(DEFAULT_KALI_LIMITS.maxRuntimeMs, Number(cmd.timeout_ms ?? 15_000) || 15_000),
  );
  const maxTimeSec = Math.max(1, Math.ceil(timeoutMs / 1000));
  return {
    method,
    url: normalizedUrl,
    headers,
    body: cmd.body,
    followRedirects: Boolean(cmd.follow_redirects),
    timeoutMs,
    maxTimeSec,
  };
}

function buildReplayCurlArgv(
  container: string,
  method: string,
  url: string,
  headers: Record<string, string>,
  hasBody: boolean,
  maxTimeSec: number,
): string[] {
  const argv = [
    "exec",
    "-i",
    container,
    "curl",
    "-sS",
    "-i",
    "-g",
    "--path-as-is",
    "--max-time",
    String(maxTimeSec),
    "-X",
    method,
  ];
  for (const [k, v] of Object.entries(headers)) {
    argv.push("-H", `${k}: ${v}`);
  }
  if (hasBody) {
    argv.push("--data-binary", "@-");
  }
  argv.push("--", url);
  return argv;
}

function resolveRedirectUrl(currentUrl: string, location: string): string {
  const trimmed = location.trim();
  if (/[\r\n\0]/.test(trimmed)) {
    throw new DomainError("egress_denied", "redirect location contains CR/LF/NUL", "denied");
  }
  if (isShorthandIpv4Url(trimmed)) {
    throw new DomainError("egress_denied", `shorthand IPv4 redirect target is not allowed: ${trimmed}`, "denied");
  }
  let resolved: URL;
  try {
    resolved = new URL(trimmed, currentUrl);
  } catch {
    throw new DomainError("egress_denied", `invalid redirect location: ${trimmed}`, "denied");
  }
  if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
    throw new DomainError("egress_denied", `redirect protocol not allowed: ${resolved.protocol}`, "denied");
  }
  return resolved.toString();
}

function stripBodyHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const low = k.toLowerCase();
    if (low === "content-length" || low === "content-type") continue;
    out[k] = v;
  }
  return out;
}

function stripSensitiveRedirectHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const low = k.toLowerCase();
    if (low === "authorization" || low === "cookie") continue;
    out[k] = v;
  }
  return out;
}

function parseCurlHttpResponse(raw: string): { status: number | null; headers: Record<string, string>; body: string } {
  let rest = raw;
  let status: number | null = null;
  let headers: Record<string, string> = {};

  while (true) {
    const crlfSep = rest.indexOf("\r\n\r\n");
    const lfSep = rest.indexOf("\n\n");
    let sepIdx = -1;
    let sepLen = 0;
    if (crlfSep >= 0 && (lfSep < 0 || crlfSep < lfSep)) {
      sepIdx = crlfSep;
      sepLen = 4;
    } else if (lfSep >= 0) {
      sepIdx = lfSep;
      sepLen = 2;
    }
    if (sepIdx < 0) {
      return { status, headers, body: rest };
    }
    const headerBlock = rest.slice(0, sepIdx);
    const after = rest.slice(sepIdx + sepLen);
    const lines = headerBlock.split(/\r?\n/);
    const statusLine = lines[0] ?? "";
    const m = statusLine.match(/^HTTP\/\d+(?:\.\d+)?\s+(\d{3})(?:\s+(.*))?$/i);
    if (!m) {
      return { status, headers, body: rest };
    }
    const code = Number(m[1]);
    const reason = String(m[2] ?? "").toLowerCase();
    const parsedHeaders: Record<string, string> = {};
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i]!;
      const colon = line.indexOf(":");
      if (colon <= 0) continue;
      const name = line.slice(0, colon).trim().toLowerCase();
      const val = line.slice(colon + 1).trim();
      if (!name) continue;
      if (name in parsedHeaders) {
        parsedHeaders[name] =
          name === "set-cookie" ? `${parsedHeaders[name]}\n${val}` : `${parsedHeaders[name]}, ${val}`;
      } else {
        parsedHeaders[name] = val;
      }
    }
    status = code;
    headers = parsedHeaders;
    rest = after;
    const isInterim = (code >= 100 && code < 200) || (code === 200 && reason.includes("connection established"));
    if (isInterim && /^HTTP\/\d+(?:\.\d+)?\s+\d{3}/i.test(rest)) {
      continue;
    }
    return { status, headers, body: rest };
  }
}

const ANY_SCHEME_URL_START_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const ANY_SCHEME_URL_TEST_RE = /[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const ANY_SCHEME_URL_GLOBAL_RE = /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s'"]+/g;
const KNOWN_URL_SCHEMES = [
  "https", "http", "ftps", "sftp", "tftp", "ftp",
  "gopher", "dict", "file", "scp",
  "ldaps", "ldap", "smb", "ssh", "wss", "ws", "tcp",
  "socks5h", "socks5", "socks4a", "socks4",
  "imaps", "imap", "pop3s", "pop3", "smtps", "smtp", "telnet", "rtsp", "mqtt",
];
const EXACT_KNOWN_SCHEME_RE = new RegExp(`^(?:${KNOWN_URL_SCHEMES.join("|")})$`, "i");
const ATTACHED_KNOWN_SCHEME_RE = new RegExp(`^[A-Za-z0-9]+?(${KNOWN_URL_SCHEMES.join("|")})$`, "i");
const FLAG_EQ_PREFIX_RE = /^--?[A-Za-z0-9][A-Za-z0-9._-]*$/;
const STANDALONE_IPV4_RE = /^(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{1,5}))?$/;
const IPV4_WITH_SUFFIX_RE = /^(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{1,5}))?([/?#].*)$/;
const IPV6_LITERAL_TARGET_RE = /^\[[0-9a-fA-F:]+\](?::(\d{1,5}))?(?:[/?#].*)?$/;
const BARE_DOMAIN_HOST_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;
const BARE_HOST_BINS = new Set([
  "curl",
  "wget",
  "httpx",
  "httpx-toolkit",
  "httpx-pd",
  "whatweb",
  "nikto",
  "nmap",
  "dig",
  "whois",
  "kerbrute",
  "ping",
  "traceroute",
]);
/** Bare-host tools that do not accept local filenames as positional arguments. */
const STRICT_BARE_HOST_BINS = new Set([
  "curl",
  "wget",
  "nmap",
  "httpx",
  "httpx-toolkit",
  "httpx-pd",
  "whatweb",
  "nikto",
  "dig",
  "whois",
  "ping",
  "traceroute",
]);
const LIST_FLAG_TARGET_BINS = new Set([
  "httpx",
  "httpx-toolkit",
  "httpx-pd",
  "nuclei",
  "katana",
  "dalfox",
]);
const DOMAIN_FLAG_D_BINS = new Set(["dig", "whois", "subfinder", "dnsx", "kerbrute", "gobuster"]);
const LOCAL_NON_NET_BINS = new Set([
  "cat", "head", "tail", "ls", "find", "grep", "rg", "wc", "file",
  "bash", "sh", "python3", "ctf-python", "mkdir", "chmod", "tee", "rm", "cp", "mv",
  "jq", "base64", "sed", "awk", "sort", "uniq", "tr", "cut", "xargs",
  "xxd", "hexdump", "od", "sha256sum", "md5sum", "strings", "zip", "unzip", "7z", "tar",
  "readelf", "objdump", "nm", "ldd", "gdb", "checksec", "r2", "rabin2", "rasm2", "radiff2",
  "strace", "ltrace", "patchelf", "ROPgadget", "one_gadget", "gcc", "g++", "make",
  "binwalk", "foremost", "exiftool", "steghide", "stegseek", "zsteg", "pngcheck",
  "identify", "convert", "ffmpeg", "ffprobe", "zbarimg", "tesseract", "zipinfo",
  "qpdf", "pdfinfo", "pdftotext", "pdftoppm", "tshark", "tcpdump", "capinfos", "john", "hashcat", "gp",
]);
const ALLOWED_PROXY_SCHEMES = new Set(["http:", "https:", "socks4:", "socks4a:", "socks5:", "socks5h:"]);
const PROXY_FLAG_NAMES = new Set([
  "proxy",
  "proxy1.0",
  "preproxy",
  "socks4",
  "socks4a",
  "socks5",
  "socks5-hostname",
  "http-proxy",
  "https-proxy",
  "socks-proxy",
  "all-proxy",
  "proxies",
  "useproxy",
  "replay-proxy",
]);
const CURL_BOOL_SHORT_FLAGS = new Set([
  "p", "Z", "B", "a", "s", "S", "k", "L", "i", "I", "v", "N", "f", "g", "G", "O", "J",
  "0", "1", "2", "3", "4", "6", "q", "l", "n", "R", "j", "M", "V", "#",
]);
const WGET_BOOL_SHORT_FLAGS = new Set([
  "q", "v", "c", "b", "d", "H", "F", "r", "k", "p", "N", "m", "S", "E", "4", "6", "K", "x",
]);
const GOBUSTER_BOOL_SHORT_FLAGS = new Set([
  "k", "q", "z", "v", "r", "n", "e", "l", "f",
]);
const SQLMAP_BOOL_SHORT_FLAGS = new Set(["a", "b", "f", "o"]);
const NON_TARGET_VALUE_FLAGS_BY_BIN: Record<string, ReadonlySet<string>> = {
  curl: new Set([
    "H", "header", "b", "cookie", "c", "cookie-jar",
    "d", "data", "data-raw", "data-binary", "data-urlencode", "data-ascii", "json",
    "A", "user-agent", "X", "request", "F", "form", "form-string",
    "o", "output", "D", "dump-header", "T", "upload-file",
    "u", "user", "U", "proxy-user", "proxy-header",
    "w", "write-out", "e", "referer", "E", "cert", "key", "cacert", "capath",
    "m", "max-time", "connect-timeout", "r", "range", "K", "config",
    "retry", "retry-delay", "retry-max-time", "max-redirs", "limit-rate",
    "trace", "trace-ascii", "stderr",
  ]),
  wget: new Set([
    "O", "output-document", "o", "output-file", "a", "append-output",
    "P", "directory-prefix", "U", "user-agent", "t", "tries",
    "T", "timeout", "dns-timeout", "connect-timeout", "read-timeout",
    "w", "wait", "waitretry", "limit-rate", "Q", "quota", "l", "level",
    "i", "input-file", "header", "method",
    "post-data", "post-file", "body-data", "body-file",
    "load-cookies", "save-cookies",
    "user", "password", "http-user", "http-password", "proxy-user", "proxy-password",
    "certificate", "private-key", "ca-certificate", "ca-directory",
  ]),
  ffuf: new Set([
    "w", "H", "b", "d", "X", "o", "of", "od",
    "mc", "fc", "ms", "fs", "fw", "ml", "fl", "mw", "mr", "fr", "mt", "ft",
    "e", "t", "rate", "p", "timeout", "maxtime", "maxtime-job",
    "mode", "input-cmd", "input-num", "request", "request-proto", "config",
  ]),
  feroxbuster: new Set([
    "w", "wordlist", "H", "header", "b", "cookies", "x", "extensions",
    "o", "output", "t", "threads", "d", "depth", "s", "status-codes",
    "C", "filter-status", "S", "filter-size", "W", "filter-words",
    "L", "filter-lines", "X", "filter-regex", "T", "timeout",
    "a", "user-agent", "m", "methods", "data", "rate-limit", "time-limit",
    "config", "scan-limit", "parallel", "replay-codes",
  ]),
  gobuster: new Set([
    "w", "wordlist", "H", "headers", "b", "status-codes-blacklist",
    "s", "status-codes", "c", "cookies", "a", "useragent", "x", "extensions",
    "o", "output", "t", "threads", "m", "method",
    "timeout", "delay", "exclude-length", "U", "username", "P", "password", "pattern",
  ]),
  nmap: new Set([
    "p", "exclude-ports", "top-ports",
    "oN", "oX", "oG", "oA", "oS",
    "script", "script-args", "script-args-file",
    "T", "iL", "max-retries", "host-timeout", "scan-delay",
    "min-rate", "max-rate", "datadir", "e", "g", "source-port",
  ]),
  sqlmap: new Set([
    "data", "cookie", "headers", "H", "user-agent", "A", "method",
    "param-del", "p", "dbms", "os", "technique", "level", "risk",
    "threads", "timeout", "retries", "delay", "prefix", "suffix", "tamper",
    "output-dir", "r", "l", "m", "c", "D", "T", "C",
    "sql-query", "file-read", "file-write", "file-dest", "os-cmd",
    "auth-type", "auth-cred",
  ]),
  nuclei: new Set([
    "t", "templates", "w", "workflows", "tags", "etags", "severity", "s", "es",
    "id", "eid", "H", "header", "o", "output", "je", "jsonl-export",
    "me", "markdown-export", "rl", "rate-limit", "c", "concurrency",
    "bs", "bulk-size", "timeout", "retries", "l", "list", "config", "var",
  ]),
  httpx: new Set([
    "l", "x", "p", "ports", "path", "body", "H", "header", "o", "output",
    "mc", "fc", "ms", "mr", "fs", "fr", "t", "threads", "rl", "rate-limit",
    "timeout", "retries", "oa", "srd",
  ]),
  nikto: new Set([
    "o", "output", "Format", "F", "p", "port", "id", "useragent",
    "Tuning", "Plugins", "Pause", "timeout", "maxtime", "config", "Save",
  ]),
  whatweb: new Set([
    "i", "input-file", "a", "aggression", "U", "user-agent", "u", "user",
    "t", "max-threads", "H", "header", "cookie",
    "log-brief", "log-verbose", "log-xml", "log-json", "log-sql", "log-object",
  ]),
  kerbrute: new Set([
    "t", "threads", "delay", "o", "output", "user", "hash-file",
  ]),
  subfinder: new Set([
    "o", "output", "t", "timeout", "rl", "rate-limit", "r", "rL",
    "config", "pc", "sources", "exclude-sources",
  ]),
  dnsx: new Set([
    "o", "output", "t", "rl", "r", "l", "w",
  ]),
  ping: new Set(["c", "i", "W", "w", "s", "t", "I"]),
  dig: new Set(["p", "t", "c", "k"]),
  whois: new Set(["p"]),
};
const LOCAL_FILE_EXTENSIONS = new Set([
  ".txt", ".json", ".xml", ".yaml", ".yml", ".py", ".sh", ".js", ".mjs", ".ts",
  ".html", ".htm", ".css", ".csv", ".log", ".out", ".err", ".pcap", ".pcapng", ".cap",
  ".zip", ".tar", ".gz", ".tgz", ".elf", ".exe", ".dll", ".so", ".bin", ".pem",
  ".crt", ".key", ".csr", ".db", ".sqlite", ".md", ".conf", ".cfg", ".ini",
  ".wordlist", ".dic", ".lst", ".gnmap", ".nse",
]);

function denyEgressArg(message: string): never {
  throw new DomainError("egress_denied", message, "denied");
}

function intToIpv4(n: number): string {
  const u = n >>> 0;
  return `${(u >>> 24) & 255}.${(u >>> 16) & 255}.${(u >>> 8) & 255}.${u & 255}`;
}

function ipv4CidrBounds(raw: string): [string, string] | null {
  const m = raw.match(/^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/);
  if (!m) return null;
  const base = ipv4ToInt(m[1]!);
  const bits = Number(m[2]);
  if (base === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return null;
  const mask = bits === 0 ? 0 : bits === 32 ? 0xffffffff : (~((1 << (32 - bits)) - 1)) >>> 0;
  const first = (base & mask) >>> 0;
  const last = (first | (~mask >>> 0)) >>> 0;
  return [intToIpv4(first), intToIpv4(last)];
}

function parseNmapOctetRange(part: string): [number, number] | null {
  if (part === "*") return [0, 255];
  let min = 255;
  let max = 0;
  for (const seg of part.split(",")) {
    if (!seg) return null;
    if (/^\d{1,3}$/.test(seg)) {
      const v = Number(seg);
      if (v < 0 || v > 255) return null;
      if (v < min) min = v;
      if (v > max) max = v;
      continue;
    }
    const rm = seg.match(/^(\d{1,3})?-(\d{1,3})?$/);
    if (!rm || (!rm[1] && !rm[2])) return null;
    const lo = rm[1] ? Number(rm[1]) : 0;
    const hi = rm[2] ? Number(rm[2]) : 255;
    if (lo < 0 || lo > 255 || hi < 0 || hi > 255) return null;
    const a = Math.min(lo, hi);
    const b = Math.max(lo, hi);
    if (a < min) min = a;
    if (b > max) max = b;
  }
  return min <= max ? [min, max] : null;
}

function ipv4RangeBounds(raw: string): [string, string] | null {
  const full = raw.match(/^(\d{1,3}(?:\.\d{1,3}){3})-(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (full) {
    if (ipv4ToInt(full[1]!) !== null && ipv4ToInt(full[2]!) !== null) {
      return [full[1]!, full[2]!];
    }
    return null;
  }
  const parts = raw.split(".");
  if (parts.length !== 4) return null;
  if (!parts.some((p) => p.includes("-") || p.includes(",") || p === "*")) return null;
  const mins: number[] = [];
  const maxs: number[] = [];
  for (const p of parts) {
    const r = parseNmapOctetRange(p);
    if (!r) return null;
    mins.push(r[0]);
    maxs.push(r[1]);
  }
  return [mins.join("."), maxs.join(".")];
}

function isStandaloneIpv4(raw: string): boolean {
  const m = raw.match(STANDALONE_IPV4_RE);
  if (!m) return false;
  if (ipv4ToInt(m[1]!) === null) return false;
  if (m[2] !== undefined) {
    const p = Number(m[2]);
    if (!Number.isInteger(p) || p < 1 || p > 65535) return false;
  }
  return true;
}

function extractIpv4Targets(bin: string, raw: string): string[] | null {
  if (isStandaloneIpv4(raw)) return [raw];
  const allowCidr = bin !== "curl" && bin !== "wget";
  if (allowCidr) {
    const cidr = ipv4CidrBounds(raw);
    if (cidr) return cidr[0] === cidr[1] ? [cidr[0]] : [cidr[0], cidr[1]];
  }
  const range = ipv4RangeBounds(raw);
  if (range) return range[0] === range[1] ? [range[0]] : [range[0], range[1]];
  const m = raw.match(IPV4_WITH_SUFFIX_RE);
  if (m && ipv4ToInt(m[1]!) !== null) {
    if (m[2] !== undefined) {
      const p = Number(m[2]);
      if (!Number.isInteger(p) || p < 1 || p > 65535) return null;
    }
    return [`http://${raw}`];
  }
  const v6 = raw.match(IPV6_LITERAL_TARGET_RE);
  if (v6) {
    if (v6[1] !== undefined) {
      const p = Number(v6[1]);
      if (!Number.isInteger(p) || p < 1 || p > 65535) return null;
    }
    return [raw.includes("/") || raw.includes("?") || raw.includes("#") ? `http://${raw}` : raw];
  }
  return null;
}

function hasLocalFileExtension(raw: string): boolean {
  const withoutPort = raw.replace(/:\d{1,5}$/, "").replace(/\.$/, "").toLowerCase();
  const dot = withoutPort.lastIndexOf(".");
  if (dot < 0) return false;
  return LOCAL_FILE_EXTENSIONS.has(withoutPort.slice(dot));
}

function isLocalPathLike(raw: string): boolean {
  return raw.startsWith("/") || raw.startsWith("./") || raw.startsWith("../") || raw.startsWith("~");
}

function isPureHelpOrVersionArgs(args: string[]): boolean {
  if (args.length === 0) return false;
  return args.every((a) => a === "--help" || a === "-h" || a === "--version" || a === "-V" || a === "-VV");
}

function normalizeFlagName(flag: string): string {
  return flag.startsWith("--") ? flag.slice(2) : flag.startsWith("-") ? flag.slice(1) : flag;
}

function extractAnySchemeUrls(token: string): string[] {
  if (!token.includes("://")) return [];
  const results: string[] = [];
  for (const m of token.matchAll(ANY_SCHEME_URL_GLOBAL_RE)) {
    let url = m[0];
    if (m.index === 1 && token.startsWith("-") && !token.startsWith("--")) {
      const sep = url.indexOf("://");
      const schemePart = url.slice(0, sep);
      if (!EXACT_KNOWN_SCHEME_RE.test(schemePart)) {
        const stripped = schemePart.match(ATTACHED_KNOWN_SCHEME_RE);
        if (stripped?.[1]) {
          url = `${stripped[1]}${url.slice(sep)}`;
        }
      }
    }
    results.push(url);
  }
  return results;
}

function isShorthandIpv4Target(raw: string): boolean {
  if (!raw || isLocalPathLike(raw)) return false;
  const splitIdx = raw.search(/[/?#]/);
  const authority = splitIdx >= 0 ? raw.slice(0, splitIdx) : raw;
  if (!authority) return false;
  const atIdx = authority.lastIndexOf("@");
  const hostPort = atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
  const hp = hostPort.match(/^([^:]+?)(?::(\d{1,5}))?$/);
  if (!hp) return false;
  const host = hp[1]!;
  if (hp[2] !== undefined) {
    const p = Number(hp[2]);
    if (!Number.isInteger(p) || p < 1 || p > 65535) return false;
  }
  if (/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(host) && ipv4ToInt(host) !== null) {
    return false;
  }
  const parts = host.split(".");
  if (parts.length < 1 || parts.length > 4) return false;
  return parts.every((p) => /^(?:0[xX][0-9a-fA-F]+|0[0-7]+|\d+)$/.test(p));
}

function extractBareDomainTarget(raw: string, allowLocalFileExt = false): string | null {
  if (!raw || isLocalPathLike(raw)) return null;
  const splitIdx = raw.search(/[/?#]/);
  const authority = splitIdx >= 0 ? raw.slice(0, splitIdx) : raw;
  const suffix = splitIdx >= 0 ? raw.slice(splitIdx) : "";
  if (!authority) return null;
  const atIdx = authority.lastIndexOf("@");
  const hostPort = atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
  const hp = hostPort.match(/^([^:]+?)(?::(\d{1,5}))?$/);
  if (!hp) return null;
  const rawHost = hp[1]!;
  const portStr = hp[2];
  if (portStr !== undefined) {
    const p = Number(portStr);
    if (!Number.isInteger(p) || p < 1 || p > 65535) return null;
  }
  const hasTrailingDot = rawHost.endsWith(".");
  const host = hasTrailingDot ? rawHost.slice(0, -1) : rawHost;
  if (atIdx >= 0 && ipv4ToInt(host) !== null) {
    const hostWithPort = portStr ? `${host}:${portStr}` : host;
    return suffix || portStr ? `http://${hostWithPort}${suffix}` : hostWithPort;
  }
  if (!BARE_DOMAIN_HOST_RE.test(host)) return null;
  // Only treat LOCAL_FILE_EXTENSIONS as local files when token is a bare filename with no :port, no /path, no @, and no trailing dot.
  if (!allowLocalFileExt && !suffix && portStr === undefined && atIdx < 0 && !hasTrailingDot && hasLocalFileExtension(host)) {
    return null;
  }
  const hostWithPort = portStr ? `${host}:${portStr}` : host;
  return suffix || portStr ? `http://${hostWithPort}${suffix}` : hostWithPort;
}

function parseProxyTarget(raw: string | undefined, flag: string): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) denyEgressArg(`missing or empty proxy target for ${flag}`);
  if (/[\s\0;|`]/.test(trimmed) || trimmed.includes("$(") || trimmed.includes("${")) {
    denyEgressArg(`invalid proxy target for ${flag}`);
  }
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed);
  let origProtocol = "";
  let url: URL;
  try {
    if (hasScheme) {
      const parsed = new URL(trimmed);
      origProtocol = parsed.protocol;
      if (!ALLOWED_PROXY_SCHEMES.has(origProtocol)) {
        denyEgressArg(`disallowed proxy protocol ${origProtocol} for ${flag}`);
      }
      url = origProtocol === "http:" || origProtocol === "https:"
        ? parsed
        : new URL(`http://${trimmed.slice(trimmed.indexOf("://") + 3)}`);
    } else {
      url = new URL(`http://${trimmed}`);
    }
  } catch (err) {
    if (err instanceof DomainError) throw err;
    denyEgressArg(`malformed proxy target for ${flag}: ${trimmed}`);
  }
  const rawHost = url.hostname.toLowerCase();
  const host = rawHost.startsWith("[") ? rawHost : rawHost.replace(/\.$/, "");
  if (!host || !/^[a-z0-9._:\[\]-]+$/.test(host)) {
    denyEgressArg(`invalid proxy host for ${flag}: ${trimmed}`);
  }
  const defaultPort = origProtocol === "https:" ? 443 : origProtocol === "http:" ? 80 : 1080;
  const port = url.port ? Number(url.port) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    denyEgressArg(`invalid proxy port for ${flag}: ${trimmed}`);
  }
  return `http://${host}:${port}`;
}

function splitColonFields(raw: string): string[] | null {
  const fields: string[] = [];
  let cur = "";
  let inBracket = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === "[") {
      if (inBracket) return null;
      inBracket = true;
      cur += ch;
    } else if (ch === "]") {
      if (!inBracket) return null;
      inBracket = false;
      cur += ch;
    } else if (ch === ":" && !inBracket) {
      fields.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (inBracket) return null;
  fields.push(cur);
  return fields;
}

function parseResolveTargets(raw: string | undefined): string[] {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) denyEgressArg("missing or empty --resolve value");
  const normalized = trimmed.startsWith("+") ? trimmed.slice(1) : trimmed;
  const hostEnd = normalized.startsWith("[") ? normalized.indexOf("]:") : normalized.indexOf(":");
  if (hostEnd <= 0) denyEgressArg(`malformed --resolve value: ${trimmed}`);
  const firstColon = normalized.startsWith("[") ? hostEnd + 1 : hostEnd;
  const secondColon = normalized.indexOf(":", firstColon + 1);
  if (secondColon <= firstColon + 1) denyEgressArg(`malformed --resolve value: ${trimmed}`);
  const portStr = normalized.slice(firstColon + 1, secondColon);
  if (!/^\d{1,5}$/.test(portStr)) denyEgressArg(`invalid --resolve port: ${trimmed}`);
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    denyEgressArg(`invalid --resolve port: ${trimmed}`);
  }
  const addrsRaw = normalized.slice(secondColon + 1);
  if (!addrsRaw) denyEgressArg(`missing --resolve address: ${trimmed}`);
  const targets: string[] = [];
  for (const part of addrsRaw.split(",")) {
    const addr = part.trim();
    if (!addr) denyEgressArg(`empty --resolve address: ${trimmed}`);
    if (ipv4ToInt(addr) !== null) {
      targets.push(`http://${addr}:${port}`);
    } else if (/^\[[0-9a-fA-F:]+\]$/.test(addr)) {
      targets.push(`http://${addr}:${port}`);
    } else if (/^[0-9a-fA-F:]+$/.test(addr) && addr.includes(":")) {
      targets.push(`http://[${addr}]:${port}`);
    } else {
      denyEgressArg(`invalid --resolve address: ${addr}`);
    }
  }
  return targets;
}

function parseConnectToTargets(raw: string | undefined): string[] {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) denyEgressArg("missing or empty --connect-to value");
  const fields = splitColonFields(trimmed);
  if (!fields || fields.length !== 4) {
    denyEgressArg(`malformed --connect-to value: ${trimmed}`);
  }
  const [host1, port1, host2, port2] = fields as [string, string, string, string];
  const targetHostRaw = (host2 || host1).trim();
  if (!targetHostRaw) {
    denyEgressArg(`--connect-to requires an explicit target host: ${trimmed}`);
  }
  const targetHost = targetHostRaw.startsWith("[") ? targetHostRaw : targetHostRaw.replace(/\.$/, "");
  if (!/^[A-Za-z0-9._:\[\]-]+$/.test(targetHost)) {
    denyEgressArg(`invalid --connect-to target host: ${trimmed}`);
  }
  const effectivePortRaw = (port2 || port1).trim();
  let portPart = "";
  if (effectivePortRaw) {
    if (!/^\d{1,5}$/.test(effectivePortRaw)) {
      denyEgressArg(`invalid --connect-to target port: ${trimmed}`);
    }
    const p = Number(effectivePortRaw);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      denyEgressArg(`invalid --connect-to target port: ${trimmed}`);
    }
    portPart = `:${p}`;
  }
  return [`http://${targetHost}${portPart}`];
}

const SSH_BOOL_SHORT_FLAGS = new Set([
  "4", "6", "A", "a", "C", "f", "G", "g", "K", "k", "M", "N", "n", "q", "s", "T", "t", "V", "v", "X", "x", "Y", "y",
]);
const SCP_BOOL_SHORT_FLAGS = new Set(["3", "4", "6", "A", "B", "C", "O", "p", "q", "R", "r", "s", "T", "v"]);
const NC_BOOL_SHORT_FLAGS = new Set([
  "4", "6", "b", "C", "d", "D", "F", "h", "k", "n", "N", "r", "t", "u", "U", "v", "V", "z", "Z",
]);
const FEROXBUSTER_SHORT_VALUE_FLAGS = new Set([
  "w", "H", "b", "x", "o", "t", "d", "s", "C", "S", "W", "L", "X", "T", "a", "m", "R", "N", "G",
]);

function assertNoFileSourcedTargetFlags(bin: string, args: string[]): void {
  if (bin === "netexec") {
    const parsed = parseNetexecArgs(args);
    if (parsed.fileTargets.length > 0) {
      denyEgressArg(`netexec file target list is not allowed under egress allowlist: ${parsed.fileTargets[0]}`);
    }
  }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") break;
    if (!a.startsWith("-")) continue;
    const eqIdx = a.indexOf("=");
    const hasFlagEq = eqIdx > 0 && FLAG_EQ_PREFIX_RE.test(a.slice(0, eqIdx));
    const flagName = hasFlagEq ? a.slice(0, eqIdx) : a;
    const norm = normalizeFlagName(flagName);

    if (bin === "curl") {
      if (norm === "K" || norm === "config") {
        denyEgressArg(`file-sourced target flag ${flagName} is not allowed under egress allowlist`);
      }
      if (!a.startsWith("--")) {
        const kIdx = a.indexOf("K", 1);
        if (kIdx >= 1 && [...a.slice(1, kIdx)].every((ch) => CURL_BOOL_SHORT_FLAGS.has(ch))) {
          denyEgressArg(`file-sourced target flag ${a} is not allowed under egress allowlist`);
        }
      }
      continue;
    }

    if (bin === "wget") {
      if (norm === "i" || norm === "input-file") {
        denyEgressArg(`file-sourced target flag ${flagName} is not allowed under egress allowlist`);
      }
      if (!a.startsWith("--")) {
        const iIdx = a.indexOf("i", 1);
        if (iIdx >= 1 && [...a.slice(1, iIdx)].every((ch) => WGET_BOOL_SHORT_FLAGS.has(ch))) {
          denyEgressArg(`file-sourced target flag ${a} is not allowed under egress allowlist`);
        }
      }
      continue;
    }

    if (bin === "nmap") {
      if (norm === "iL" || norm === "iR" || (!a.startsWith("--") && (a.startsWith("-iL") || a.startsWith("-iR")))) {
        denyEgressArg(`file-sourced target flag ${flagName} is not allowed under egress allowlist`);
      }
      continue;
    }

    if (bin === "feroxbuster") {
      if (norm === "stdin" || norm === "config" || norm === "resume-from") {
        denyEgressArg(`file-sourced target flag ${flagName} is not allowed under egress allowlist`);
      }
      continue;
    }

    if (bin === "subfinder") {
      if (
        norm === "dL" ||
        norm === "list" ||
        norm === "config" ||
        norm === "pc" ||
        norm === "provider-config" ||
        (!a.startsWith("--") &&
          (a.startsWith("-dL") || a.startsWith("-pc") || a.startsWith("-config") || a.startsWith("-provider-config")))
      ) {
        denyEgressArg(`file-sourced target flag ${flagName} is not allowed under egress allowlist`);
      }
      continue;
    }

    if (bin === "ssh" || bin === "scp") {
      if (norm === "F" || (!a.startsWith("--") && a.startsWith("-F"))) {
        denyEgressArg(`${bin} config file flag ${flagName} is not allowed under egress allowlist`);
      }
      if (!a.startsWith("--")) {
        const bools = bin === "ssh" ? SSH_BOOL_SHORT_FLAGS : SCP_BOOL_SHORT_FLAGS;
        const fIdx = a.indexOf("F", 1);
        if (fIdx >= 1 && [...a.slice(1, fIdx)].every((ch) => bools.has(ch))) {
          denyEgressArg(`${bin} config file flag ${a} is not allowed under egress allowlist`);
        }
      }
      continue;
    }

    if (bin === "nc" || bin === "ncat") {
      if (norm === "l" || norm === "listen") {
        denyEgressArg(`${bin} listen mode (${flagName}) is not allowed under egress allowlist`);
      }
      if (!a.startsWith("--")) {
        const lIdx = a.indexOf("l", 1);
        if (lIdx >= 1 && [...a.slice(1, lIdx)].every((ch) => NC_BOOL_SHORT_FLAGS.has(ch))) {
          denyEgressArg(`${bin} listen mode (${a}) is not allowed under egress allowlist`);
        }
      }
      continue;
    }

    if (LIST_FLAG_TARGET_BINS.has(bin)) {
      if (norm === "l" || norm === "list") {
        denyEgressArg(`file-sourced target flag ${flagName} is not allowed under egress allowlist`);
      }
    }
  }
}

function consumesNonTargetValue(bin: string, flag: string): boolean {
  const canonicalBin = bin === "httpx-toolkit" || bin === "httpx-pd" ? "httpx" : bin;
  const binFlags = NON_TARGET_VALUE_FLAGS_BY_BIN[canonicalBin];
  if (!binFlags) return false;
  return binFlags.has(normalizeFlagName(flag));
}

/**
 * Extract genuine network targets from CLI arguments without mistaking local
 * filenames (wordlist.txt, payload.json, exp.py) or POST bodies (`curl -d`)
 * for DNS hostnames.
 */
export function extractNetTargetsFromArgs(bin: string, args: string[]): string[] {
  if (bin === "ldapsearch") return extractLdapsearchTargets(args);
  if (bin === "smbclient") return extractSmbclientTargets(args);
  if (bin === "rpcclient") return extractRpcclientTargets(args);
  if (bin === "ssh" || bin === "scp") return extractSshScpTargets(bin, args);
  if (bin === "netexec") return parseNetexecArgs(args).targets;
  if (bin === "git") return parseGitArgs(args).targets;
  if (bin === "interactsh-client") return extractInteractshTargets(args);
  if (TCP_CLIENT_BINS.has(bin)) return tcpDestsFromArgs(bin, args, false);

  const out = new Set<string>();
  const addAnySchemeUrls = (token: string): boolean => {
    const urls = extractAnySchemeUrls(token);
    for (const u of urls) out.add(u);
    return urls.length > 0;
  };
  const addTargetFlagValue = (val: string, allowSingleLabel = true): void => {
    const trimmed = val.trim();
    if (!trimmed || trimmed.startsWith("-")) return;
    if (ANY_SCHEME_URL_START_RE.test(trimmed)) {
      if (isShorthandIpv4Url(trimmed)) {
        denyEgressArg(`shorthand IPv4 target is not allowed: ${trimmed}`);
      }
      out.add(trimmed);
      return;
    }
    if (addAnySchemeUrls(trimmed)) return;
    if (isShorthandIpv4Target(trimmed)) {
      denyEgressArg(`shorthand IPv4 target is not allowed: ${trimmed}`);
    }
    const ipTargets = extractIpv4Targets(bin, trimmed);
    if (ipTargets) {
      for (const t of ipTargets) out.add(t);
      return;
    }
    if (isLocalPathLike(trimmed)) return;
    const bare = extractBareDomainTarget(trimmed, true);
    if (bare) {
      out.add(bare);
      return;
    }
    if (!allowSingleLabel) return;
    const splitIdx = trimmed.search(/[/?#]/);
    const authority = splitIdx >= 0 ? trimmed.slice(0, splitIdx) : trimmed;
    const suffix = splitIdx >= 0 ? trimmed.slice(splitIdx) : "";
    const hasPort = /:\d{1,5}$/.test(authority);
    if (!authority) return;
    const normAuth = authority.replace(/^([^:]+?)\.(?=:\d{1,5}$|$)/, "$1");
    if (/^[A-Za-z0-9.-]+(?::\d{1,5})?$/.test(normAuth)) {
      out.add(suffix || hasPort ? `http://${normAuth}${suffix}` : normAuth);
    }
  };
  const addDomainListValue = (val: string): void => {
    for (const part of val.split(",")) {
      if (part.trim()) addTargetFlagValue(part.trim());
    }
  };
  const isTargetFlagName = (norm: string): boolean =>
    norm === "url" ||
    norm === "host" ||
    norm === "target" ||
    (norm === "u" && bin !== "curl" && bin !== "whatweb" && !LOCAL_NON_NET_BINS.has(bin)) ||
    (norm === "h" && bin !== "curl" && bin !== "wget" && !LOCAL_NON_NET_BINS.has(bin)) ||
    ((norm === "d" || norm === "domain") && DOMAIN_FLAG_D_BINS.has(bin)) ||
    (norm === "dc" && bin === "kerbrute");

  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;

    if (!afterDoubleDash && a === "--") {
      afterDoubleDash = true;
      continue;
    }

    if (!afterDoubleDash && a.startsWith("-")) {
      const eqIdx = a.indexOf("=");
      const hasFlagEq = eqIdx > 0 && FLAG_EQ_PREFIX_RE.test(a.slice(0, eqIdx));
      const flagName = hasFlagEq ? a.slice(0, eqIdx) : a;
      const eqVal = hasFlagEq ? a.slice(eqIdx + 1) : undefined;
      const norm = normalizeFlagName(flagName);

      if (norm === "resolve") {
        const val = hasFlagEq ? eqVal : args[++i];
        for (const t of parseResolveTargets(val)) out.add(t);
        continue;
      }
      if (norm === "connect-to") {
        const val = hasFlagEq ? eqVal : args[++i];
        for (const t of parseConnectToTargets(val)) out.add(t);
        continue;
      }
      if (norm === "doh-url") {
        const val = hasFlagEq ? eqVal : args[++i];
        if (!val || !val.trim()) denyEgressArg("missing or empty --doh-url value");
        addTargetFlagValue(val);
        continue;
      }

      if (PROXY_FLAG_NAMES.has(norm)) {
        const val = hasFlagEq ? eqVal : args[++i];
        out.add(parseProxyTarget(val, flagName));
        continue;
      }

      if (bin === "feroxbuster" && !a.startsWith("--") && a.length > 1) {
        for (let j = 1; j < a.length; j++) {
          const ch = a[j]!;
          if (ch === "u") {
            const rest = a.slice(j + 1);
            const val = rest.length > 0 ? (rest.startsWith("=") ? rest.slice(1) : rest) : args[++i];
            if (val !== undefined) addTargetFlagValue(val, true);
            break;
          }
          if (ch === "p" || ch === "P") {
            const rest = a.slice(j + 1);
            const val = rest.length > 0 ? (rest.startsWith("=") ? rest.slice(1) : rest) : args[++i];
            out.add(parseProxyTarget(val, `-${ch}`));
            break;
          }
          if (FEROXBUSTER_SHORT_VALUE_FLAGS.has(ch)) {
            if (j + 1 === a.length && i + 1 < args.length) {
              const next = args[i + 1];
              if (next !== undefined && !next.startsWith("-") && !ANY_SCHEME_URL_TEST_RE.test(next)) {
                i++;
              }
            }
            break;
          }
        }
        continue;
      }

      if (bin === "gobuster") {
        if (norm === "p") {
          const val = hasFlagEq ? eqVal : args[++i];
          out.add(parseProxyTarget(val, flagName));
          continue;
        }
        if (a.startsWith("-p") && !a.startsWith("--") && a.length > 2) {
          const rest = a.slice(2);
          out.add(parseProxyTarget(rest.startsWith("=") ? rest.slice(1) : rest, "-p"));
          continue;
        }
        if (!a.startsWith("--")) {
          const pIdx = a.indexOf("p", 1);
          if (pIdx > 1 && [...a.slice(1, pIdx)].every((ch) => GOBUSTER_BOOL_SHORT_FLAGS.has(ch))) {
            const rest = a.slice(pIdx + 1);
            const val = rest.length === 0 ? args[++i] : rest.startsWith("=") ? rest.slice(1) : rest;
            out.add(parseProxyTarget(val, "-p"));
            continue;
          }
        }
      }

      if (bin === "subfinder") {
        if (norm === "d" || norm === "domain") {
          const val = hasFlagEq ? eqVal : args[++i];
          if (val !== undefined) addDomainListValue(val);
          continue;
        }
        if (a.startsWith("-d") && !a.startsWith("--") && !a.startsWith("-dL") && !a.startsWith("-domain") && a.length > 2) {
          const rest = a.slice(2);
          addDomainListValue(rest.startsWith("=") ? rest.slice(1) : rest);
          continue;
        }
      }

      if (bin === "curl" || bin === "ffuf") {
        if (norm === "x") {
          const val = hasFlagEq ? eqVal : args[++i];
          out.add(parseProxyTarget(val, flagName));
          continue;
        }
        if (a.startsWith("-x") && !a.startsWith("--") && a.length > 2) {
          const rest = a.slice(2);
          out.add(parseProxyTarget(rest.startsWith("=") ? rest.slice(1) : rest, "-x"));
          continue;
        }
        if (bin === "curl" && !a.startsWith("--")) {
          const xIdx = a.indexOf("x", 1);
          if (xIdx > 1 && [...a.slice(1, xIdx)].every((ch) => CURL_BOOL_SHORT_FLAGS.has(ch))) {
            const rest = a.slice(xIdx + 1);
            const val = rest.length === 0 ? args[++i] : rest.startsWith("=") ? rest.slice(1) : rest;
            out.add(parseProxyTarget(val, "-x"));
            continue;
          }
        }
      }

      if (bin === "wget") {
        let wgetExecCmd: string | undefined;
        if (norm === "e" || norm === "execute") {
          wgetExecCmd = hasFlagEq ? (eqVal ?? "") : (args[++i] ?? "");
        } else if (a.startsWith("-e") && !a.startsWith("--") && a.length > 2) {
          wgetExecCmd = a.slice(2);
        } else if (!a.startsWith("--")) {
          const eIdx = a.indexOf("e", 1);
          if (eIdx > 1 && [...a.slice(1, eIdx)].every((ch) => WGET_BOOL_SHORT_FLAGS.has(ch))) {
            const rest = a.slice(eIdx + 1);
            wgetExecCmd = rest.length === 0 ? (args[++i] ?? "") : rest.startsWith("=") ? rest.slice(1) : rest;
          }
        }
        if (wgetExecCmd !== undefined) {
          const pm = wgetExecCmd.match(/^\s*(?:https?|ftp|all)[_-]?proxy\s*=\s*(.+)$/i);
          if (pm) {
            out.add(parseProxyTarget(pm[1], flagName));
          } else {
            addAnySchemeUrls(wgetExecCmd);
          }
          continue;
        }
      }

      if (bin === "sqlmap" && !a.startsWith("--")) {
        const uIdx = a.indexOf("u", 1);
        if (uIdx > 1 && [...a.slice(1, uIdx)].every((ch) => SQLMAP_BOOL_SHORT_FLAGS.has(ch))) {
          const rest = a.slice(uIdx + 1);
          const val = rest.length === 0 ? args[++i] : rest.startsWith("=") ? rest.slice(1) : rest;
          if (val !== undefined) addTargetFlagValue(val);
          continue;
        }
      }

      if (hasFlagEq) {
        if (isTargetFlagName(norm)) {
          addTargetFlagValue(eqVal!);
          continue;
        }
        addAnySchemeUrls(a);
        continue;
      }

      if (isTargetFlagName(norm)) {
        if (i + 1 < args.length) addTargetFlagValue(args[++i]!);
        continue;
      }

      if (bin !== "curl" && bin !== "whatweb" && !LOCAL_NON_NET_BINS.has(bin) && a.startsWith("-u") && !a.startsWith("--") && a.length > 2) {
        const rest = a.slice(2);
        addTargetFlagValue(rest.startsWith("=") ? rest.slice(1) : rest, bin === "feroxbuster");
        continue;
      }
      if (bin !== "curl" && bin !== "wget" && !LOCAL_NON_NET_BINS.has(bin) && a.startsWith("-h") && !a.startsWith("--") && a.length > 2) {
        const rest = a.slice(2);
        addTargetFlagValue(rest.startsWith("=") ? rest.slice(1) : rest, false);
        continue;
      }

      addAnySchemeUrls(a);

      if (consumesNonTargetValue(bin, a)) {
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith("-") && !ANY_SCHEME_URL_TEST_RE.test(next)) {
          i++;
        }
        continue;
      }

      continue;
    }

    if (bin === "dig" && a.startsWith("@") && a.length > 1) {
      addTargetFlagValue(a.slice(1));
      continue;
    }

    if (addAnySchemeUrls(a)) {
      continue;
    }
    if (BARE_HOST_BINS.has(bin) && isShorthandIpv4Target(a)) {
      denyEgressArg(`shorthand IPv4 target is not allowed: ${a}`);
    }
    const ipTargets = extractIpv4Targets(bin, a);
    if (ipTargets) {
      for (const t of ipTargets) out.add(t);
      continue;
    }
    if (BARE_HOST_BINS.has(bin)) {
      const bare = extractBareDomainTarget(a, STRICT_BARE_HOST_BINS.has(bin));
      if (bare) out.add(bare);
    }
  }
  return [...out];
}

function nmapScanPorts(args: string[]): number[] {
  const ports = new Set<number>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    let raw: string | undefined;
    if (arg === "-p") raw = args[++i];
    else if (arg.startsWith("-p") && !arg.startsWith("--") && arg.length > 2) raw = arg.slice(2).replace(/^=/, "");
    if (!raw) continue;
    for (const part of raw.split(",")) {
      if (/^\d{1,5}$/.test(part)) {
        const port = Number(part);
        if (port >= 1 && port <= 65535) ports.add(port);
        continue;
      }
      const range = part.match(/^(\d{1,5})-(\d{1,5})$/);
      if (!range) continue;
      const first = Number(range[1]);
      const last = Number(range[2]);
      if (first < 1 || last > 65535 || last < first || last - first > 256) continue;
      for (let port = first; port <= last; port++) ports.add(port);
    }
  }
  return [...ports];
}

function collectExecNetTargets(bin: string, args: string[], extraUrl?: string): string[] {
  const targets = extractNetTargetsFromArgs(bin, args);
  if (extraUrl) targets.unshift(extraUrl);
  if (bin !== "nmap") return [...new Set(targets)];
  const ports = nmapScanPorts(args);
  if (ports.length === 0) return [...new Set(targets)];
  const out = new Set<string>();
  for (const target of targets) {
    const hasPort = target.includes("://") || (target.startsWith("[") ? /\]:\d+$/.test(target) : /:\d+$/.test(target));
    if (hasPort) out.add(target);
    else for (const port of ports) out.add(`${target}:${port}`);
  }
  return [...out];
}

function parseValidPortStr(raw: string | undefined): string | null {
  if (!raw || !/^\d{1,5}$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? String(n) : null;
}

function normalizeExtractedHost(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const host = trimmed.startsWith("[") ? trimmed : trimmed.replace(/\.$/, "");
  if (!host) return null;
  if (isShorthandIpv4Target(host)) {
    denyEgressArg(`shorthand IPv4 target is not allowed: ${trimmed}`);
  }
  if (!/^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9._-]+)(?::\d{1,5})?$/.test(host)) return null;
  return host;
}

const LDAPSEARCH_SHORT_VALUE_FLAGS = new Set([
  "b", "s", "a", "l", "z", "f", "D", "w", "y", "O", "R", "U", "X", "Y", "o", "e", "E", "S", "T", "F", "d", "P",
]);

function extractLdapsearchTargets(args: string[]): string[] {
  const out = new Set<string>();
  const rawUris: string[] = [];
  const rawHosts: string[] = [];
  let port: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") break;
    if (a.startsWith("-") && !a.startsWith("--") && a.length > 1) {
      let consumedTarget = false;
      for (let j = 1; j < a.length; j++) {
        const ch = a[j]!;
        if (ch === "H") {
          const rest = a.slice(j + 1);
          const val = rest.length > 0 ? rest.replace(/^=/, "") : args[++i];
          if (val) rawUris.push(val);
          consumedTarget = true;
          break;
        }
        if (ch === "h") {
          const rest = a.slice(j + 1);
          const val = rest.length > 0 ? rest.replace(/^=/, "") : args[++i];
          if (val) rawHosts.push(val);
          consumedTarget = true;
          break;
        }
        if (ch === "p") {
          const rest = a.slice(j + 1);
          const val = rest.length > 0 ? rest.replace(/^=/, "") : args[++i];
          port = parseValidPortStr(val);
          consumedTarget = true;
          break;
        }
        if (LDAPSEARCH_SHORT_VALUE_FLAGS.has(ch)) {
          if (j + 1 === a.length && i + 1 < args.length) i++;
          break;
        }
      }
      if (!consumedTarget) {
        for (const u of extractAnySchemeUrls(a)) out.add(u);
      }
      continue;
    }
    for (const u of extractAnySchemeUrls(a)) out.add(u);
  }
  for (const val of rawUris) {
    for (const part of val.split(/[\s,]+/)) {
      const t = part.trim();
      if (!t) continue;
      if (ANY_SCHEME_URL_START_RE.test(t)) {
        if (isShorthandIpv4Url(t)) denyEgressArg(`shorthand IPv4 target is not allowed: ${t}`);
        out.add(t);
      } else {
        const host = normalizeExtractedHost(t);
        if (host) out.add(`ldap://${host}`);
      }
    }
  }
  for (const val of rawHosts) {
    const host = normalizeExtractedHost(val);
    if (!host) continue;
    const hasPort = !host.endsWith("]") && /:\d{1,5}$/.test(host);
    out.add(`ldap://${host}${!hasPort && port ? `:${port}` : ""}`);
  }
  return [...out];
}

const SMBCLIENT_VALUE_FLAGS = new Set([
  "U", "W", "c", "d", "m", "O", "b", "T", "D", "A", "p", "l", "n", "t", "s", "M", "R",
  "user", "workgroup", "command", "debuglevel", "max-protocol", "socket-options",
  "send-buffer", "tar", "directory", "authentication-file", "port", "log-basename",
  "name-resolve", "timeout", "configfile", "option", "message",
]);

function extractUncHost(raw: string): string | null {
  const norm = raw.trim().replace(/\\/g, "/");
  const m = norm.match(/^\/\/(\[[^\]]+\]|[^/\s]+)(?:\/.*)?$/);
  if (!m) return null;
  return normalizeExtractedHost(m[1]!);
}

function extractSmbclientTargets(args: string[]): string[] {
  const out = new Set<string>();
  const rawHosts: string[] = [];
  let port: string | null = null;
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!afterDoubleDash && a === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && a.startsWith("-") && a !== "-") {
      if (a.startsWith("--")) {
        const eqIdx = a.indexOf("=");
        const hasEq = eqIdx > 0 && FLAG_EQ_PREFIX_RE.test(a.slice(0, eqIdx));
        const flagName = hasEq ? a.slice(0, eqIdx) : a;
        const eqVal = hasEq ? a.slice(eqIdx + 1) : undefined;
        const norm = normalizeFlagName(flagName);
        if (norm === "port") {
          port = parseValidPortStr(hasEq ? eqVal : args[++i]);
          continue;
        }
        if (norm === "list" || norm === "ip-address" || norm === "message") {
          const val = hasEq ? eqVal : args[++i];
          if (val) rawHosts.push(val);
          continue;
        }
        for (const u of extractAnySchemeUrls(a)) out.add(u);
        if (!hasEq && SMBCLIENT_VALUE_FLAGS.has(norm) && i + 1 < args.length) {
          i++;
        }
        continue;
      }
      let consumedTarget = false;
      for (let j = 1; j < a.length; j++) {
        const ch = a[j]!;
        if (ch === "L" || ch === "I" || ch === "M") {
          const rest = a.slice(j + 1);
          const val = rest.length > 0 ? rest.replace(/^=/, "") : args[++i];
          if (val) rawHosts.push(val);
          consumedTarget = true;
          break;
        }
        if (ch === "p") {
          const rest = a.slice(j + 1);
          const val = rest.length > 0 ? rest.replace(/^=/, "") : args[++i];
          port = parseValidPortStr(val);
          consumedTarget = true;
          break;
        }
        if (SMBCLIENT_VALUE_FLAGS.has(ch)) {
          if (j + 1 === a.length && i + 1 < args.length) i++;
          break;
        }
      }
      if (!consumedTarget) {
        for (const u of extractAnySchemeUrls(a)) out.add(u);
      }
      continue;
    }
    const urls = extractAnySchemeUrls(a);
    if (urls.length > 0) {
      for (const u of urls) out.add(u);
      continue;
    }
    const unc = extractUncHost(a);
    if (unc) rawHosts.push(unc);
  }
  for (const rawHost of rawHosts) {
    const unc = extractUncHost(rawHost);
    const host = unc ?? normalizeExtractedHost(rawHost.replace(/^[\\/]+/, "").split(/[\\/]/)[0] ?? "");
    if (!host) continue;
    const hasPort = !host.endsWith("]") && /:\d{1,5}$/.test(host);
    out.add(`smb://${host}${!hasPort && port ? `:${port}` : ""}`);
  }
  return [...out];
}

function extractRpcclientTargets(args: string[]): string[] {
  const out = new Set<string>();
  let port: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") break;
    if ((a === "-p" || a === "--port") && i + 1 < args.length) {
      port = parseValidPortStr(args[++i]);
    } else if (a.startsWith("--port=")) {
      port = parseValidPortStr(a.slice("--port=".length));
    }
  }
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!afterDoubleDash && a === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && a.startsWith("-")) {
      const eqIdx = a.indexOf("=");
      const hasEq = eqIdx > 0 && FLAG_EQ_PREFIX_RE.test(a.slice(0, eqIdx));
      const flagName = hasEq ? a.slice(0, eqIdx) : a;
      const norm = normalizeFlagName(flagName);
      for (const u of extractAnySchemeUrls(a)) out.add(u);
      if (!hasEq && SMBCLIENT_VALUE_FLAGS.has(norm) && i + 1 < args.length) {
        i++;
      }
      continue;
    }
    const urls = extractAnySchemeUrls(a);
    if (urls.length > 0) {
      for (const u of urls) out.add(u);
      continue;
    }
    const binding = a.match(/^ncacn_[a-z0-9_]+:(\[[^\]]+\]|[^\[/\\\s]+)/i);
    if (binding) {
      const host = normalizeExtractedHost(binding[1]!);
      if (host) out.add(`smb://${host}${port ? `:${port}` : ""}`);
      continue;
    }
    const unc = extractUncHost(a);
    const host = unc ?? normalizeExtractedHost(a.replace(/^[\\/]+/, "").split(/[\\/]/)[0] ?? "");
    if (host) {
      const hasPort = !host.endsWith("]") && /:\d{1,5}$/.test(host);
      out.add(`smb://${host}${!hasPort && port ? `:${port}` : ""}`);
    }
  }
  return [...out];
}

const SSH_VALUE_FLAGS = new Set([
  "b", "B", "c", "D", "E", "e", "F", "I", "i", "J", "L", "l", "m", "O", "o", "p", "P", "Q", "R", "S", "W", "w",
]);
const SCP_VALUE_FLAGS = new Set(["c", "D", "F", "i", "J", "l", "o", "P", "S", "X"]);
const SSH_DANGEROUS_OPTIONS = new Set([
  "proxycommand",
  "include",
  "localcommand",
  "permitlocalcommand",
  "knownhostscommand",
  "remotecommand",
]);

function stripOuterQuotes(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function parseSshScpArgs(bin: "ssh" | "scp", args: string[], enforceAllow: boolean): string[] {
  const directUrls = new Set<string>();
  const hostSpecs: Array<{ raw: string; explicitPort?: string | null }> = [];
  const boolFlags = bin === "ssh" ? SSH_BOOL_SHORT_FLAGS : SCP_BOOL_SHORT_FLAGS;
  const valueFlags = bin === "ssh" ? SSH_VALUE_FLAGS : SCP_VALUE_FLAGS;
  const portFlag = bin === "ssh" ? "p" : "P";
  let port: string | null = null;

  const addJumpHosts = (raw: string): void => {
    for (const part of raw.split(",")) {
      const t = part.trim();
      if (!t || t.toLowerCase() === "none") continue;
      if (ANY_SCHEME_URL_START_RE.test(t)) {
        if (isShorthandIpv4Url(t)) denyEgressArg(`shorthand IPv4 target is not allowed: ${t}`);
        directUrls.add(t);
      } else {
        hostSpecs.push({ raw: t, explicitPort: null });
      }
    }
  };

  const handleOption = (opt: string): void => {
    const trimmed = opt.trim();
    if (!trimmed) return;
    const om = trimmed.match(/^([A-Za-z][A-Za-z0-9_-]*)\s*(?:=\s*|\s+)(.*)$/);
    if (!om) {
      if (enforceAllow && SSH_DANGEROUS_OPTIONS.has(trimmed.toLowerCase())) {
        denyEgressArg(`${bin} option -o ${trimmed} is not allowed under egress allowlist`);
      }
      return;
    }
    const key = om[1]!.toLowerCase();
    const rawVal = stripOuterQuotes(om[2]!);
    if (SSH_DANGEROUS_OPTIONS.has(key)) {
      if (enforceAllow) {
        denyEgressArg(`${bin} option -o ${om[1]} is not allowed under egress allowlist`);
      }
      return;
    }
    if (key === "proxyjump" && rawVal) {
      addJumpHosts(rawVal);
    } else if (key === "hostname" && rawVal) {
      hostSpecs.push({ raw: rawVal });
    } else if (key === "port" && rawVal) {
      const p = parseValidPortStr(rawVal);
      if (p) port = p;
    }
  };

  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!afterDoubleDash && a === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && a.startsWith("-") && a !== "-") {
      if (a.startsWith("--")) continue;
      for (let j = 1; j < a.length; j++) {
        const ch = a[j]!;
        if (valueFlags.has(ch)) {
          const rest = a.slice(j + 1);
          const val = rest.length > 0 ? rest : args[++i];
          if (ch === "F") {
            if (enforceAllow) {
              denyEgressArg(`${bin} config file flag ${a} is not allowed under egress allowlist`);
            }
          } else if (ch === portFlag) {
            port = parseValidPortStr(val?.replace(/^=/, ""));
          } else if (ch === "J") {
            if (val !== undefined) {
              addJumpHosts(val);
            } else if (enforceAllow) {
              denyEgressArg(`${bin} missing jump host for -J`);
            }
          } else if (ch === "o") {
            if (val !== undefined) {
              handleOption(val);
            } else if (enforceAllow) {
              denyEgressArg(`${bin} missing value for -o`);
            }
          }
          break;
        }
        if (boolFlags.has(ch)) continue;
      }
      continue;
    }
    if (ANY_SCHEME_URL_START_RE.test(a)) {
      if (isShorthandIpv4Url(a)) denyEgressArg(`shorthand IPv4 target is not allowed: ${a}`);
      if (/^(?:scp|sftp):\/\//i.test(a)) {
        directUrls.add(`ssh://${a.slice(a.indexOf("://") + 3)}`);
      } else {
        directUrls.add(a);
      }
      if (bin === "ssh") break;
      continue;
    }
    if (bin === "ssh") {
      hostSpecs.push({ raw: a });
      break;
    }
    // scp: extract [user@]host:path (ignoring local paths and Windows drive letters)
    if (!isLocalPathLike(a) && !/^[A-Za-z]:[\\/]/.test(a)) {
      if (a.includes(":")) {
        const beforeSlash = a.split("/")[0] ?? a;
        if ((beforeSlash.match(/:/g)?.length ?? 0) > 1 && !beforeSlash.includes("[")) {
          if (enforceAllow) {
            denyEgressArg(`scp unparseable host token is not allowed under egress allowlist: ${a}`);
          }
          continue;
        }
        const m = a.match(/^(?:[^@:/\s]+@)?(\[[^\]]+\]|[^:/\s]+):(.*)$/);
        if (m) {
          hostSpecs.push({ raw: m[1]! });
        } else if (enforceAllow) {
          denyEgressArg(`scp unparseable remote target is not allowed under egress allowlist: ${a}`);
        }
      }
    }
  }

  const out = new Set<string>(directUrls);
  for (const entry of hostSpecs) {
    const stripped = entry.raw.includes("@") ? entry.raw.slice(entry.raw.lastIndexOf("@") + 1) : entry.raw;
    const host = normalizeExtractedHost(stripped);
    if (!host) {
      if (enforceAllow) {
        denyEgressArg(`${bin} unparseable host token is not allowed under egress allowlist: ${entry.raw}`);
      }
      continue;
    }
    const hasPort = !host.endsWith("]") && /:\d{1,5}$/.test(host);
    const usePort = entry.explicitPort !== undefined ? entry.explicitPort : port;
    out.add(`ssh://${host}${!hasPort && usePort ? `:${usePort}` : ""}`);
  }
  return [...out];
}

function extractSshScpTargets(bin: "ssh" | "scp", args: string[]): string[] {
  return parseSshScpArgs(bin, args, false);
}

const NETEXEC_PROTOCOL_DEFAULTS: Record<string, { scheme: "smb" | "ldap" | "ssh" | "tcp"; port?: number }> = {
  smb: { scheme: "smb" },
  ldap: { scheme: "ldap" },
  ssh: { scheme: "ssh" },
  winrm: { scheme: "tcp", port: 5985 },
  mssql: { scheme: "tcp", port: 1433 },
  rdp: { scheme: "tcp", port: 3389 },
  ftp: { scheme: "tcp", port: 21 },
  wmi: { scheme: "tcp", port: 135 },
  vnc: { scheme: "tcp", port: 5900 },
  nfs: { scheme: "tcp", port: 2049 },
};
const NETEXEC_ONE_VAL_FLAGS = new Set([
  "u", "p", "H", "d", "M", "o", "x", "X", "t", "port", "timeout", "jitter",
  "share", "aesKey", "log", "exec-method", "smb-timeout", "dns-server",
  "kdcHost", "id", "server", "server-host", "server-port", "obfs",
  "ntds", "dpapi", "domain", "username", "password", "hash",
]);
const NETEXEC_TWO_VAL_FLAGS = new Set(["get-file", "put-file"]);

function parseNetexecArgs(args: string[]): { protocol: string | null; targets: string[]; fileTargets: string[] } {
  const targets = new Set<string>();
  const fileTargets: string[] = [];
  let port: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") break;
    if (a === "--port" && i + 1 < args.length) {
      port = parseValidPortStr(args[++i]);
    } else if (a.startsWith("--port=")) {
      port = parseValidPortStr(a.slice("--port=".length));
    }
  }
  let protocol: string | null = null;
  const positionalTargets: string[] = [];
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!afterDoubleDash && a === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && a.startsWith("-")) {
      const eqIdx = a.indexOf("=");
      const hasEq = eqIdx > 0 && FLAG_EQ_PREFIX_RE.test(a.slice(0, eqIdx));
      const flagName = hasEq ? a.slice(0, eqIdx) : a;
      const eqVal = hasEq ? a.slice(eqIdx + 1) : undefined;
      const norm = normalizeFlagName(flagName);
      if (norm === "kdcHost") {
        const val = hasEq ? eqVal : args[++i];
        const host = val ? normalizeExtractedHost(val) : null;
        if (host) targets.add(`tcp://${host}:88`);
        continue;
      }
      if (norm === "dns-server") {
        const val = hasEq ? eqVal : args[++i];
        const host = val ? normalizeExtractedHost(val) : null;
        if (host) targets.add(`tcp://${host}:53`);
        continue;
      }
      if (!hasEq && NETEXEC_TWO_VAL_FLAGS.has(norm)) {
        if (i + 1 < args.length && !args[i + 1]!.startsWith("-")) i++;
        if (i + 1 < args.length && !args[i + 1]!.startsWith("-")) i++;
        continue;
      }
      if (!hasEq && NETEXEC_ONE_VAL_FLAGS.has(norm) && i + 1 < args.length && !args[i + 1]!.startsWith("-")) {
        i++;
      }
      continue;
    }
    if (!protocol) {
      protocol = a.toLowerCase();
      continue;
    }
    positionalTargets.push(a);
  }
  const protoInfo = (protocol && NETEXEC_PROTOCOL_DEFAULTS[protocol]) || { scheme: "tcp" as const, port: 445 };
  const formatTarget = (host: string): string => {
    if (protoInfo.scheme === "smb") return `smb://${host}${port ? `:${port}` : ""}`;
    if (protoInfo.scheme === "ldap") {
      if (port === "636") return `ldaps://${host}:636`;
      return `ldap://${host}${port ? `:${port}` : ""}`;
    }
    if (protoInfo.scheme === "ssh") return `ssh://${host}${port ? `:${port}` : ""}`;
    return `tcp://${host}:${port ?? protoInfo.port ?? 445}`;
  };
  for (const raw of positionalTargets) {
    const cidr = ipv4CidrBounds(raw);
    if (cidr) {
      targets.add(formatTarget(cidr[0]));
      if (cidr[1] !== cidr[0]) targets.add(formatTarget(cidr[1]));
      continue;
    }
    const range = ipv4RangeBounds(raw);
    if (range) {
      targets.add(formatTarget(range[0]));
      if (range[1] !== range[0]) targets.add(formatTarget(range[1]));
      continue;
    }
    if (isLocalPathLike(raw) || hasLocalFileExtension(raw) || raw.includes("/") || raw.includes("\\")) {
      fileTargets.push(raw);
      continue;
    }
    if (ANY_SCHEME_URL_START_RE.test(raw)) {
      if (isShorthandIpv4Url(raw)) denyEgressArg(`shorthand IPv4 target is not allowed: ${raw}`);
      targets.add(raw);
      continue;
    }
    const host = normalizeExtractedHost(raw);
    if (host) {
      targets.add(formatTarget(host));
    } else {
      fileTargets.push(raw);
    }
  }
  return { protocol, targets: [...targets], fileTargets };
}

const GIT_GLOBAL_VALUE_FLAGS = new Set(["C", "c", "git-dir", "work-tree", "namespace", "config-env"]);
const GIT_NETWORK_SUBCMDS = new Set(["clone", "fetch", "pull", "push", "ls-remote", "submodule"]);
const GIT_NET_VALUE_FLAGS = new Set([
  "b", "branch", "o", "origin", "depth", "reference", "filter", "upload-pack", "u",
  "receive-pack", "config", "c", "jobs", "j", "refmap", "recurse-submodules", "remote",
]);

function isDangerousGitConfigKey(key: string): boolean {
  const k = key.trim().toLowerCase();
  return (
    k === "core.sshcommand" ||
    k === "core.gitproxy" ||
    k.startsWith("url.") ||
    k.startsWith("protocol.") ||
    k.startsWith("credential.") ||
    k.startsWith("uploadpack.") ||
    k.startsWith("receivepack.") ||
    k.startsWith("remote.")
  );
}

function inspectGitConfigEntry(kv: string, enforceAllow: boolean, out: Set<string>): void {
  const trimmed = kv.trim();
  if (!trimmed) return;
  const eq = trimmed.indexOf("=");
  const key = (eq >= 0 ? trimmed.slice(0, eq) : trimmed).trim().toLowerCase();
  if (enforceAllow && isDangerousGitConfigKey(key)) {
    denyEgressArg(`git config override ${key} is not allowed under egress allowlist`);
  }
  const pm = trimmed.match(/^((?:https?|all)(?:\..+)?\.proxy)\s*=\s*(.+)$/i);
  if (pm) {
    out.add(parseProxyTarget(pm[2], "-c"));
  }
  for (const u of extractAnySchemeUrls(trimmed)) {
    if (isShorthandIpv4Url(u)) denyEgressArg(`shorthand IPv4 target is not allowed: ${u}`);
    out.add(u);
  }
}

function addGitRemoteSpec(raw: string, out: Set<string>): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (ANY_SCHEME_URL_START_RE.test(trimmed)) {
    if (isShorthandIpv4Url(trimmed)) denyEgressArg(`shorthand IPv4 target is not allowed: ${trimmed}`);
    out.add(trimmed);
    return true;
  }
  if (!isLocalPathLike(trimmed) && !/^[A-Za-z]:[\\/]/.test(trimmed)) {
    const m = trimmed.match(/^(?:[^@:/\s]+@)?(\[[^\]]+\]|[A-Za-z0-9._-]+):(.+)$/);
    if (m) {
      const host = normalizeExtractedHost(m[1]!);
      if (host) {
        out.add(`ssh://${host}`);
        return true;
      }
    }
  }
  return false;
}

function parseGitArgs(args: string[], enforceAllow = false): { isNetworkSubcmd: boolean; targets: string[] } {
  const out = new Set<string>();
  let subcmd: string | null = null;
  let subcmdIdx = -1;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") break;
    if (a.startsWith("-")) {
      const eqIdx = a.indexOf("=");
      const hasEq = eqIdx > 0 && FLAG_EQ_PREFIX_RE.test(a.slice(0, eqIdx));
      const flagName = hasEq ? a.slice(0, eqIdx) : a;
      const eqVal = hasEq ? a.slice(eqIdx + 1) : undefined;
      const norm = normalizeFlagName(flagName);
      if (a === "-c") {
        const kv = args[++i];
        if (kv) inspectGitConfigEntry(kv, enforceAllow, out);
        continue;
      }
      if (a.startsWith("-c") && !a.startsWith("--") && a.length > 2) {
        const rest = a.slice(2);
        inspectGitConfigEntry(rest.startsWith("=") ? rest.slice(1) : rest, enforceAllow, out);
        continue;
      }
      if (norm === "config") {
        const kv = hasEq ? eqVal : args[++i];
        if (kv) inspectGitConfigEntry(kv, enforceAllow, out);
        continue;
      }
      if (norm === "config-env") {
        const kv = hasEq ? eqVal : args[++i];
        if (kv && enforceAllow) {
          const eq = kv.indexOf("=");
          const key = (eq >= 0 ? kv.slice(0, eq) : kv).trim();
          if (isDangerousGitConfigKey(key)) {
            denyEgressArg(`git config override ${key} is not allowed under egress allowlist`);
          }
        }
        continue;
      }
      if (a.startsWith("-C") && !a.startsWith("--") && a.length > 2) {
        continue;
      }
      if (!hasEq && GIT_GLOBAL_VALUE_FLAGS.has(norm) && i + 1 < args.length) {
        i++;
      }
      continue;
    }
    subcmd = a.toLowerCase();
    subcmdIdx = i;
    break;
  }

  let isNetworkSubcmd = subcmd !== null && GIT_NETWORK_SUBCMDS.has(subcmd);
  let remoteAction: string | null = null;

  if (subcmdIdx >= 0) {
    let afterDoubleDash = false;
    for (let i = subcmdIdx + 1; i < args.length; i++) {
      const a = args[i]!;
      if (!afterDoubleDash && a === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && a.startsWith("-")) {
        const eqIdx = a.indexOf("=");
        const hasEq = eqIdx > 0 && FLAG_EQ_PREFIX_RE.test(a.slice(0, eqIdx));
        const flagName = hasEq ? a.slice(0, eqIdx) : a;
        const eqVal = hasEq ? a.slice(eqIdx + 1) : undefined;
        const norm = normalizeFlagName(flagName);
        if (a === "-c") {
          const kv = args[++i];
          if (kv) inspectGitConfigEntry(kv, enforceAllow, out);
          continue;
        }
        if (a.startsWith("-c") && !a.startsWith("--") && a.length > 2) {
          const rest = a.slice(2);
          inspectGitConfigEntry(rest.startsWith("=") ? rest.slice(1) : rest, enforceAllow, out);
          continue;
        }
        if (norm === "config") {
          const kv = hasEq ? eqVal : args[++i];
          if (kv) inspectGitConfigEntry(kv, enforceAllow, out);
          continue;
        }
        if (subcmd === "archive" && norm === "remote") {
          isNetworkSubcmd = true;
          const val = hasEq ? eqVal : args[++i];
          if (val) {
            const added = addGitRemoteSpec(val, out);
            if (!added && enforceAllow) {
              denyEgressArg(`git archive --remote requires an explicit in-scope URL under egress allowlist: ${val}`);
            }
          } else if (enforceAllow) {
            denyEgressArg("git archive --remote requires an explicit in-scope URL under egress allowlist");
          }
          continue;
        }
        if (!hasEq && GIT_NET_VALUE_FLAGS.has(norm) && i + 1 < args.length) {
          i++;
        }
        continue;
      }
      if (subcmd === "remote" && !remoteAction) {
        remoteAction = a.toLowerCase();
        if (remoteAction === "update" || remoteAction === "add" || remoteAction === "set-url") {
          isNetworkSubcmd = true;
        }
        continue;
      }
      if (isNetworkSubcmd) {
        addGitRemoteSpec(a, out);
      }
    }
  }

  for (const a of args) {
    for (const u of extractAnySchemeUrls(a)) {
      if (isShorthandIpv4Url(u)) denyEgressArg(`shorthand IPv4 target is not allowed: ${u}`);
      out.add(u);
    }
  }
  return { isNetworkSubcmd, targets: [...out] };
}

function extractInteractshTargets(args: string[]): string[] {
  const out = new Set<string>();
  const addServers = (val: string): void => {
    for (const part of val.split(",")) {
      const t = part.trim();
      if (!t) continue;
      if (ANY_SCHEME_URL_START_RE.test(t)) {
        if (isShorthandIpv4Url(t)) denyEgressArg(`shorthand IPv4 target is not allowed: ${t}`);
        out.add(t);
      } else {
        const host = normalizeExtractedHost(t);
        if (host) out.add(`https://${host}`);
      }
    }
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") break;
    if (a.startsWith("-")) {
      const eqIdx = a.indexOf("=");
      const hasEq = eqIdx > 0 && FLAG_EQ_PREFIX_RE.test(a.slice(0, eqIdx));
      const flagName = hasEq ? a.slice(0, eqIdx) : a;
      const eqVal = hasEq ? a.slice(eqIdx + 1) : undefined;
      const norm = normalizeFlagName(flagName);
      if (norm === "s" || norm === "server") {
        const val = hasEq ? eqVal : args[++i];
        if (val) addServers(val);
        continue;
      }
    }
    for (const u of extractAnySchemeUrls(a)) out.add(u);
  }
  return [...out];
}

/** nc/ncat/socat take raw host+port args; pair them so the port is egress-checked. */
const TCP_CLIENT_BINS = new Set(["nc", "ncat", "socat"]);
const NC_VALUE_FLAGS = new Set([
  "w", "p", "P", "s", "i", "q", "T", "I", "O", "X", "e", "c", "o", "m",
  "wait", "source-port", "source", "proxy-type", "proxy-auth", "exec", "sh-exec", "output", "idle-timeout",
]);
const SOCAT_ALLOWED_CONNECT_RE =
  /^(?:TCP(?:4|6)?(?:-CONNECT)?|OPENSSL(?:-CONNECT)?|SSL):(\[[^\]]+\]|[A-Za-z0-9._-]+):(\d{1,5})$/i;
const SOCAT_STDIO_RE = /^(?:STDIO|STDIN|STDOUT|STDERR)$/i;
const SOCAT_FILE_RE = /^(?:OPEN|CREATE|GOPEN):(.+)$/i;
const SOCAT_NUM_VALUE_FLAGS = new Set(["-b", "-t", "-T"]);

function isAllowedSocatWorkspaceFile(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) return false;
  if (!trimmed.startsWith("/workspace/")) return false;
  const norm = posix.normalize(trimmed);
  return norm.startsWith("/workspace/") && norm.length > "/workspace/".length;
}

function tcpDestsFromArgs(bin: string, args: string[], enforceAllow: boolean): string[] {
  const out = new Set<string>();
    for (const a of args) {
    for (const u of extractAnySchemeUrls(a)) out.add(u);
  }
  if (bin === "socat") {
    let afterDoubleDash = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (!afterDoubleDash && a === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && a !== "-" && a.startsWith("-")) {
        if (SOCAT_NUM_VALUE_FLAGS.has(a) && i + 1 < args.length && /^\d+(?:\.\d+)?$/.test(args[i + 1]!)) {
          i++;
        }
        continue;
      }
      const segments = a.split("!!");
      for (const seg of segments) {
        const trimmedSeg = seg.trim();
        if (!trimmedSeg) {
          if (enforceAllow) {
            denyEgressArg(`socat empty address segment is not allowed under egress allowlist: ${a}`);
          }
          continue;
        }
        const base = trimmedSeg.split(",")[0] ?? trimmedSeg;
        if (base === "-" || SOCAT_STDIO_RE.test(base)) {
          continue;
        }
        const fm = base.match(SOCAT_FILE_RE);
        if (fm && isAllowedSocatWorkspaceFile(fm[1]!)) {
          continue;
        }
        const m = base.match(SOCAT_ALLOWED_CONNECT_RE);
        if (m) {
          const host = normalizeExtractedHost(m[1]!);
          const port = parseValidPortStr(m[2]);
          if (host && port) {
            out.add(`tcp://${host}:${port}`);
            continue;
          }
        }
        if (enforceAllow) {
          denyEgressArg(`socat address spec is not allowed under egress allowlist: ${a}`);
        }
      }
    }
    return [...out];
  }
  let host: string | null = null;
  let port: string | null = null;
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!afterDoubleDash && a === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && a.startsWith("-") && a !== "-") {
      if (a.startsWith("--")) {
        const eqIdx = a.indexOf("=");
        const hasEq = eqIdx > 0 && FLAG_EQ_PREFIX_RE.test(a.slice(0, eqIdx));
        const flagName = hasEq ? a.slice(0, eqIdx) : a;
        const eqVal = hasEq ? a.slice(eqIdx + 1) : undefined;
        const norm = normalizeFlagName(flagName);
        if (norm === "proxy") {
          const val = hasEq ? eqVal : args[++i];
          out.add(parseProxyTarget(val, flagName));
          continue;
        }
        if (!hasEq && NC_VALUE_FLAGS.has(norm) && i + 1 < args.length) {
          i++;
        }
        continue;
      }
      for (let j = 1; j < a.length; j++) {
        const ch = a[j]!;
        if (ch === "x") {
          const rest = a.slice(j + 1);
          const val = rest.length > 0 ? (rest.startsWith("=") ? rest.slice(1) : rest) : args[++i];
          out.add(parseProxyTarget(val, "-x"));
          break;
        }
        if (NC_VALUE_FLAGS.has(ch)) {
          if (j + 1 === a.length && i + 1 < args.length) {
            i++;
          }
          break;
        }
        if (NC_BOOL_SHORT_FLAGS.has(ch)) continue;
      }
      continue;
    }
    if (/^\d{1,5}$/.test(a)) {
      if (!port) port = parseValidPortStr(a);
      continue;
    }
    if (!host) {
      const h = normalizeExtractedHost(a);
      if (h) host = h;
    }
  }
  if (host && port) out.add(`tcp://${host}:${port}`);
  return [...out];
}

function assertMitmdumpOfflineArgs(args: string[]): void {
  if (isPureHelpOrVersionArgs(args)) return;
  let hasNoServer = false;
  let hasRfile = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") break;
    if (!a.startsWith("-") || a === "-") continue;
    if (a.startsWith("--")) {
      const eqIdx = a.indexOf("=");
      const hasEq = eqIdx > 0 && FLAG_EQ_PREFIX_RE.test(a.slice(0, eqIdx));
      const flagName = hasEq ? a.slice(0, eqIdx) : a;
      const eqVal = hasEq ? a.slice(eqIdx + 1) : undefined;
      const norm = normalizeFlagName(flagName);
      if (
        norm === "client-replay" ||
        norm === "server-replay" ||
        norm === "mode" ||
        norm === "listen-port" ||
        norm === "listen-host"
      ) {
        denyEgressArg(`mitmdump flag ${flagName} is not allowed under egress allowlist (offline -n -r mode only)`);
      }
      if (norm === "set") {
        const val = (hasEq ? eqVal : args[++i]) ?? "";
        if (/^(?:mode|listen_port|listen_host|client_replay|server_replay|server|upstream_cert)\s*=/i.test(val.trim())) {
          denyEgressArg(`mitmdump --set ${val} is not allowed under egress allowlist (offline -n -r mode only)`);
        }
        continue;
      }
      if (norm === "no-server") {
        hasNoServer = true;
        continue;
      }
      if (norm === "rfile") {
        const val = hasEq ? eqVal : args[++i];
        if (val && val.trim()) hasRfile = true;
        continue;
      }
      continue;
    }
    for (let j = 1; j < a.length; j++) {
      const ch = a[j]!;
      if (ch === "C" || ch === "S" || ch === "m" || ch === "p") {
        denyEgressArg(`mitmdump flag -${ch} is not allowed under egress allowlist (offline -n -r mode only)`);
      }
      if (ch === "n") {
        hasNoServer = true;
        continue;
      }
      if (ch === "r") {
        const rest = a.slice(j + 1);
        const val = rest.length > 0 ? rest.replace(/^=/, "") : args[++i];
        if (val && val.trim()) hasRfile = true;
        break;
      }
      if (ch === "w" || ch === "s") {
        if (j + 1 === a.length && i + 1 < args.length) i++;
        break;
      }
    }
  }
  if (!hasNoServer || !hasRfile) {
    denyEgressArg("mitmdump is restricted to offline dump reading (-n -r <file>) under egress allowlist");
  }
}

function assertRequiredNetTargets(bin: string, args: string[], targets: string[], extraUrl?: string): void {
  if (isPureHelpOrVersionArgs(args)) return;
  if (bin === "socat") {
    tcpDestsFromArgs("socat", args, true);
    return;
  }
  if (bin === "mitmdump") {
    assertMitmdumpOfflineArgs(args);
    return;
  }
  if (bin === "ssh" || bin === "scp") {
    parseSshScpArgs(bin, args, true);
    if (targets.length === 0) {
      denyEgressArg(`${bin} requires an explicit in-scope target`);
    }
    return;
  }
  if ((bin === "curl" || bin === "wget") && !extraUrl && targets.length === 0) {
    denyEgressArg(`${bin} requires an explicit in-scope target`);
  }
  if ((bin === "nc" || bin === "ncat") && targets.length === 0) {
    denyEgressArg(`${bin} requires an explicit in-scope host and port`);
  }
  if (bin === "interactsh-client" && targets.length === 0) {
    denyEgressArg("interactsh-client requires an explicit in-scope -server under egress allowlist");
  }
  if (bin === "git") {
    const parsed = parseGitArgs(args, true);
    if (parsed.isNetworkSubcmd && targets.length === 0) {
      denyEgressArg("git network subcommand requires an explicit in-scope URL under egress allowlist");
    }
    return;
  }
  if (bin === "netexec") {
    const isSubcmdHelp = args.length <= 2 && args.some((a) => a === "--help" || a === "-h");
    if (!isSubcmdHelp && targets.length === 0) {
      denyEgressArg("netexec requires an explicit in-scope target");
    }
  }
  if (
    (bin === "ldapsearch" ||
      bin === "smbclient" ||
      bin === "rpcclient" ||
      bin === "feroxbuster" ||
      bin === "subfinder") &&
    targets.length === 0
  ) {
    denyEgressArg(`${bin} requires an explicit in-scope target`);
  }
}

export function shQuote(s: string): string {
  return `'${s.replace(/\0/g, "").replace(/'/g, `'\\''`)}'`;
}

function resolveWorkspaceWriteTarget(
  opts: KaliStartOpts,
  rawPath: string,
): { hostDest: string; containerPath: string } {
  let rel = workspaceRelPath(rawPath).replace(/\\/g, "/").replace(/^\/+/, "");
  const containerRoot = containerRootOf(opts).replace(/\/+$/, "");
  if (containerRoot.startsWith("/workspace/")) {
    const subPrefix = `${containerRoot.slice("/workspace/".length)}/`;
    if (rel.startsWith(subPrefix) && rel.slice(subPrefix.length).length > 0) {
      rel = rel.slice(subPrefix.length);
    }
  }
  if (opts.runId) {
    const runPrefix = `runs/${opts.runId}/`;
    if (rel.startsWith(runPrefix) && rel.slice(runPrefix.length).length > 0) {
      rel = rel.slice(runPrefix.length);
    }
  }
  if (!rel || rel.replace(/\/+$/, "") === "shared") {
    throw new DomainError("kali_argv", "workspace write path must name a file", "invalid_input");
  }
  if (rel.startsWith("shared/")) {
    return {
      hostDest: join(opts.workspaceHost, rel),
      containerPath: `${containerRoot}/${rel}`,
    };
  }
  const baseDir = runDirHost(opts) ?? opts.workspaceHost;
  return {
    hostDest: join(baseDir, rel),
    containerPath: `${runRootOf(opts)}/${rel}`,
  };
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

function delayAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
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
