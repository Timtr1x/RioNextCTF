import { DomainError } from "../domain/errors.ts";
import type { EffectAdapter, ExecutionDescriptor, ExecutionEvidence } from "./effect-adapter.ts";
import { isKnownKaliBin, shouldBackgroundKali } from "./kali-profile.ts";
import type { KaliStartOpts, KaliRuntime } from "./kali-runtime.ts";

export interface KaliPayload {
  kind: "kali" | "browser" | "playwright" | "kali_write" | "traffic_replay";
  bin?: string;
  args?: string[];
  url?: string;
  redirects?: string[];
  op?: string;
  path?: string;
  content?: string;
  ref?: string;
  selector?: string;
  text?: string;
  key?: string;
  identity?: string;
  headers?: Record<string, string>;
  cookies?: Array<{
    name: string;
    value: string;
    url?: string;
    domain?: string;
    path?: string;
    httpOnly?: boolean;
    secure?: boolean;
    sameSite?: "Strict" | "Lax" | "None";
  }>;
  script?: string;
  traffic_id?: string;
  method?: string;
  body?: string;
  follow_redirects?: boolean;
  timeout_ms?: number;
}

export function isKaliPayload(payload: unknown): payload is KaliPayload {
  if (!payload || typeof payload !== "object") return false;
  const p = payload as { kind?: unknown; bin?: unknown; url?: unknown; op?: unknown };
  if (
    p.kind === "kali" ||
    p.kind === "browser" ||
    p.kind === "playwright" ||
    p.kind === "kali_write" ||
    p.kind === "traffic_replay"
  ) {
    return true;
  }
  if (p.op === "write") return true;
  return typeof p.bin === "string" && isKnownKaliBin(p.bin);
}

/** A host result that cannot prove the container process ended yet. */
function isInFlight(result: {
  pending?: boolean;
  aborted?: boolean;
  timedOut?: boolean;
  spawnFailed?: boolean;
}): boolean {
  return Boolean(result.pending || result.aborted || result.timedOut || result.spawnFailed);
}

/** A browser/write receipt is only usable when it is structured JSON. An
 *  empty or malformed receipt is not evidence of a completed action. */
function hasStructuredReceipt(stdout: string): boolean {
  const text = stdout.trim();
  if (!text) return false;
  try {
    const parsed = JSON.parse(text) as unknown;
    return Boolean(parsed && typeof parsed === "object");
  } catch {
    return false;
  }
}

/** Explicit docker-client failures on stderr, even when the CLI exit was 0. */
function looksLikeHostError(stderr: string): boolean {
  return /Cannot connect to the Docker daemon|error during connect|Error response from daemon|permission denied while trying to connect|docker: (?:Error|Cannot)|client\.(?:ContainerExec|ContainerInspect)|connection refused|The system cannot find the file specified/i.test(
    stderr,
  );
}

export class KaliEffectAdapter implements EffectAdapter {
  private n = 0;

  constructor(
    private readonly runtime: KaliRuntime,
    private readonly optsFor: (invocationId: string) => KaliStartOpts,
  ) {}

  send(invocationId: string, payload: unknown): { execution_id: string; pending?: boolean } {
    if (!isKaliPayload(payload)) throw new DomainError("kali_payload", "not a kali payload", "invalid_input");
    this.n += 1;
    const execution_id = `kali_${invocationId}`;
    const opts = this.optsFor(invocationId);
    const receiptEffect =
      payload.kind === "playwright" ||
      payload.kind === "browser" ||
      payload.kind === "kali_write" ||
      payload.kind === "traffic_replay" ||
      payload.op === "write";
    try {
      let execCall = false;
      const result =
        payload.kind === "playwright" || payload.kind === "browser"
          ? this.runtime.playwright(opts, {
              op: payload.kind === "browser" ? "goto" : String(payload.op ?? "snapshot"),
              url: payload.url,
              ref: payload.ref,
              selector: payload.selector,
              text: payload.text,
              key: payload.key,
              identity: payload.identity,
              headers: payload.headers,
              cookies: payload.cookies,
              script: payload.script,
              timeout_ms: payload.timeout_ms,
              redirects: payload.redirects,
            })
          : payload.kind === "traffic_replay"
            ? this.runtime.replayTraffic(opts, {
                traffic_id: payload.traffic_id,
                method: String(payload.method ?? "GET"),
                url: String(payload.url ?? ""),
                headers: payload.headers,
                body: payload.body,
                follow_redirects: payload.follow_redirects,
                timeout_ms: payload.timeout_ms,
              })
            : payload.kind === "kali_write" || payload.op === "write"
              ? this.runtime.writeWorkspace(opts, String(payload.path ?? ""), String(payload.content ?? ""))
              : ((execCall = true),
                this.runtime.exec(opts, String(payload.bin ?? "nmap"), payload.args ?? [], {
                  url: payload.url,
                  redirects: payload.redirects,
                  timeout_ms: payload.timeout_ms,
                  executionId: execution_id,
                  background: shouldBackgroundKali(String(payload.bin ?? "nmap"), payload.timeout_ms),
                }));
      // An aborted/timed-out/spawn-failed host call is not a terminal result:
      // the container process may still be alive. Nonzero exits and explicit
      // host errors are checked once against the trusted end record. Browser
      // and write keep their existing conservative query semantics.
      let pending = execCall ? this.execPending(opts, execution_id, result) : isInFlight(result);
      if (!pending && receiptEffect && (result.code !== 0 || !hasStructuredReceipt(result.stdout))) {
        pending = true;
      }
      (payload as KaliPayload & { _result?: unknown })._result = {
        stdout: result.stdout,
        stderr: result.stderr,
        code: result.code,
        truncated: result.truncated,
        container: result.container,
        timedOut: result.timedOut,
        pending,
      };
      return { execution_id, pending };
    } catch (err) {
      // No evidence exists that the effect failed; a generic throw may happen
      // after the container process started. Leave the query to the records.
      throw err;
    }
  }

  async sendAsync(
    invocationId: string,
    payload: unknown,
    signal?: AbortSignal,
  ): Promise<{ execution_id: string; pending?: boolean }> {
    if (!isKaliPayload(payload)) throw new DomainError("kali_payload", "not a kali payload", "invalid_input");
    this.n += 1;
    const execution_id = `kali_${invocationId}`;
    const opts = this.optsFor(invocationId);
    const receiptEffect =
      payload.kind === "playwright" ||
      payload.kind === "browser" ||
      payload.kind === "kali_write" ||
      payload.kind === "traffic_replay" ||
      payload.op === "write";
    try {
      let execCall = false;
      const result =
        payload.kind === "playwright" || payload.kind === "browser"
          ? await this.runtime.playwrightAsync(
              opts,
              {
                op: payload.kind === "browser" ? "goto" : String(payload.op ?? "snapshot"),
                url: payload.url,
                ref: payload.ref,
                selector: payload.selector,
                text: payload.text,
                key: payload.key,
                identity: payload.identity,
                headers: payload.headers,
                cookies: payload.cookies,
                script: payload.script,
                timeout_ms: payload.timeout_ms,
                redirects: payload.redirects,
              },
              signal,
            )
          : payload.kind === "traffic_replay"
            ? await this.runtime.replayTrafficAsync(
                opts,
                {
                  traffic_id: payload.traffic_id,
                  method: String(payload.method ?? "GET"),
                  url: String(payload.url ?? ""),
                  headers: payload.headers,
                  body: payload.body,
                  follow_redirects: payload.follow_redirects,
                  timeout_ms: payload.timeout_ms,
                },
                signal,
              )
            : payload.kind === "kali_write" || payload.op === "write"
              ? await this.runtime.writeWorkspaceAsync(opts, String(payload.path ?? ""), String(payload.content ?? ""), signal)
              : ((execCall = true),
                await this.runtime.execAsync(opts, String(payload.bin ?? "nmap"), payload.args ?? [], {
                  url: payload.url,
                  redirects: payload.redirects,
                  timeout_ms: payload.timeout_ms,
                  executionId: execution_id,
                  background: shouldBackgroundKali(String(payload.bin ?? "nmap"), payload.timeout_ms),
                  signal,
                }));
      let pending = execCall ? this.execPending(opts, execution_id, result) : isInFlight(result);
      if (!pending && receiptEffect && (result.code !== 0 || !hasStructuredReceipt(result.stdout))) {
        pending = true;
      }
      (payload as KaliPayload & { _result?: unknown })._result = {
        stdout: result.stdout,
        stderr: result.stderr,
        code: result.code,
        truncated: result.truncated,
        container: result.container,
        timedOut: result.timedOut,
        pending,
      };
      return { execution_id, pending };
    } catch (err) {
      // See send(): a generic throw is not evidence of failure.
      throw err;
    }
  }

  /** Suspicious kali exec results are checked once against the container end
   *  record. A normal attached docker exec that returns code 0 with no host
   *  error keeps the compatibility shortcut: it is treated as settled without
   *  an extra end read. The real wrapper still writes its end record for
   *  recovery; only failure/abort/unknown paths are forced in flight.
   *  When timedOut is true (e.g. a fast-window scanner exiting 124/137 with a
   *  trusted v2 .end.json, or a host CLI timeout without .end.json), check
   *  containerEndStatus so trusted in-container timeouts settle inline while
   *  host-side timeouts without .end.json remain pending (C14-P1-1). */
  private execPending(
    opts: KaliStartOpts,
    executionId: string,
    result: {
      stdout: string;
      stderr: string;
      code: number;
      timedOut: boolean;
      pending?: boolean;
      aborted?: boolean;
      spawnFailed?: boolean;
    },
  ): boolean {
    if (result.pending || result.aborted || result.spawnFailed) return true;
    if (result.timedOut) return this.runtime.containerEndStatus(opts, executionId) == null;
    if (result.code === 0 && !looksLikeHostError(result.stderr)) return false;
    return this.runtime.containerEndStatus(opts, executionId) == null;
  }

  describe(invocationId: string): ExecutionDescriptor {
    // The handle is deterministic and pre-persisted in the permit transaction;
    // kali execution is never blindly replayable.
    return { handle: `kali_${invocationId}`, queryable: true, replaySafe: false };
  }

  /** Evidence-grade query (C14): trusted in-container exit record, then a
   *  bounded liveness probe, then the container state. Memory receipts are not
   *  evidence; a missing container or record is never proof of not_started. */
  async queryEvidence(executionId: string): Promise<ExecutionEvidence> {
    try {
      const invId = executionId.startsWith("kali_") ? executionId.slice("kali_".length) : "";
      if (!invId) return { status: "unknown", reason: "no_record" };
      const opts = this.optsFor(invId);
      const ev = await this.runtime.queryExecution(opts, executionId);
      if (ev.status === "completed") return { status: "completed", evidenceRef: ev.evidenceRef ?? "container_end" };
      if (ev.status === "failed") {
        // A nonzero exit says the command failed; it says nothing about the
        // effects it produced before failing.
        return { status: "failed", evidenceRef: ev.evidenceRef ?? "container_end", effect: "possible" };
      }
      if (ev.status === "running") return { status: "running", evidenceRef: ev.evidenceRef ?? "probe" };
      return { status: "unknown", reason: ev.reason ?? "unknown" };
    } catch (err) {
      return { status: "unknown", reason: `query_error:${err instanceof Error ? err.message : String(err)}` };
    }
  }

  query(executionId: string): "unknown" | "completed" | "failed" {
    try {
      const invId = executionId.startsWith("kali_") ? executionId.slice("kali_".length) : "";
      if (invId) return this.runtime.backgroundStatus(this.optsFor(invId), executionId);
    } catch {
      // invocation missing after restart
    }
    return "unknown";
  }

  /** Same as query but without spawnSync on the polling path. */
  async queryAsync(executionId: string): Promise<"unknown" | "completed" | "failed"> {
    try {
      const invId = executionId.startsWith("kali_") ? executionId.slice("kali_".length) : "";
      if (invId) return await this.runtime.backgroundStatusAsync(this.optsFor(invId), executionId);
    } catch {
      // invocation missing after restart
    }
    return "unknown";
  }

  sendCount(): number {
    return this.n;
  }

  cancel(campaignId: string): void {
    this.runtime.kill(campaignId);
  }
}

export class RoutingEffectAdapter implements EffectAdapter {
  constructor(
    private readonly file: EffectAdapter,
    private readonly kali: KaliEffectAdapter,
  ) {}

  send(invocationId: string, payload: unknown): { execution_id: string } {
    if (isKaliPayload(payload)) return this.kali.send(invocationId, payload);
    return this.file.send(invocationId, payload);
  }

  sendAsync(invocationId: string, payload: unknown, signal?: AbortSignal): Promise<{ execution_id: string; pending?: boolean }> {
    if (isKaliPayload(payload)) return this.kali.sendAsync(invocationId, payload, signal);
    return this.file.sendAsync(invocationId, payload, signal);
  }

  query(executionId: string): "unknown" | "completed" | "failed" {
    if (executionId.startsWith("kali_")) return this.kali.query(executionId);
    return this.file.query(executionId);
  }

  queryAsync(executionId: string): Promise<"unknown" | "completed" | "failed"> {
    if (executionId.startsWith("kali_")) return this.kali.queryAsync(executionId);
    return Promise.resolve(this.file.query(executionId));
  }

  describe(invocationId: string, payload: unknown): ExecutionDescriptor {
    if (isKaliPayload(payload)) return this.kali.describe(invocationId);
    return this.file.describe ? this.file.describe(invocationId, payload) : { handle: `ex_${invocationId}`, queryable: true, replaySafe: true };
  }

  async queryEvidence(executionId: string): Promise<ExecutionEvidence> {
    if (executionId.startsWith("kali_")) return this.kali.queryEvidence(executionId);
    if (this.file.queryEvidence) return this.file.queryEvidence(executionId);
    const q = this.file.query(executionId);
    return q === "unknown" ? { status: "unknown", reason: "legacy_query" } : { status: q, evidenceRef: "legacy" } as ExecutionEvidence;
  }

  sendCount(): number {
    return this.file.sendCount() + this.kali.sendCount();
  }
}
