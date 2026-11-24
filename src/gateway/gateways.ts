import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { AssistantMessageEventStream, Context, Model } from "@earendil-works/pi-ai";
import type { WriteAuthority } from "../contracts/authority.ts";
import { DomainError, denied } from "../domain/errors.ts";
import { hashJson } from "../domain/fingerprint.ts";
import type { EffectClass, RunLease } from "../domain/types.ts";
import { createScriptedAbortStream, createScriptedErrorStream, isUsageTrusted } from "../runtime/pi/scripted-stream.ts";
import type { StorageService } from "../storage/service.ts";
import { BudgetLedger } from "./budget-ledger.ts";
import { cancellationSignal, leaseWatchSignal, runWithLeaseWatch } from "./deadline.ts";
import { QueueDeadlineError, type Permit, type Semaphore } from "./semaphore.ts";
import type { DispatchGate } from "./dispatch.ts";
import { InvocationBook, type InvocationRecord } from "./invocation.ts";
import { InvocationResolution } from "./invocation-resolution.ts";
import { assertSafeToolPath, isPolicyInjectionText } from "./sandbox.ts";
import { join } from "node:path";

export function guardToolArgs(storage: StorageService, campaignId: string, args: unknown): string | null {
  if (!args || typeof args !== "object") return null;
  const obj = args as Record<string, unknown>;
  const path = obj.path ?? obj.file ?? obj.target_path;
  if (typeof path !== "string") return null;
  const camp = storage.getCampaign(campaignId);
  const dataDir = storage.store.path === ":memory:" ? process.cwd() : join(storage.store.path, "..");
  try {
    assertSafeToolPath(
      {
        workspace: join(dataDir, "workspace", campaignId),
        db_path: storage.store.path,
        secrets_path: join(dataDir, "provider-secrets.json"),
        artifact_root: join(dataDir, "artifacts"),
      },
      path,
    );
  } catch (err) {
    return err instanceof Error ? err.message : "path_denied";
  }
  void camp;
  return null;
}

export function ingestToolOutputAsData(
  storage: StorageService,
  campaignId: string,
  runId: string,
  text: string,
  authorityOrLease?: WriteAuthority | RunLease,
): void {
  if (!isPolicyInjectionText(text)) return;
  const authority = authorityOrLease && "source" in authorityOrLease ? authorityOrLease : undefined;
  const lease = authorityOrLease && !("source" in authorityOrLease) ? authorityOrLease : undefined;
  try {
    storage.recordObservation({
      campaign_id: campaignId,
      producer_id: runId,
      submission_id: `inj-${Date.now()}`,
      run_id: runId,
      attempt_id: runId,
      subject: "untrusted_tool_text",
      body: { text, treated_as: "data" },
      artifact_refs: [],
      conditions: {},
      env_rev: storage.getCampaign(campaignId).spec.environment_revision,
      authority,
      lease,
    });
  } catch (err) {
    // A fenced-off run's raw dump is dropped, never written: the run is dead
    // and its outputs must not land as new business state. Other faults raise.
    if (err instanceof DomainError && err.code === "lease_lost") return;
    throw err;
  }
}

export interface ToolInvokeRequest {
  name: string;
  args: unknown;
  lease: RunLease;
  effect: EffectClass;
  envTool: boolean;
  /** Worker cancellation: aborts only this invocation's process. */
  signal?: AbortSignal;
  controlPlane?: "terminal";
}

export interface ToolInvokeResult {
  invocation_id: string;
  blocked: boolean;
  reason?: string;
  allowed: boolean;
}

export interface ModelCallRecord {
  purpose: string;
  reserved_tokens: number;
  max_tokens: number;
  thinking_level: string;
  force_tool: string | null;
}

export class ModelGateway {
  modelSends = 0;
  lastError: string | null = null;
  closed = false;
  phase: "primary" | "finalizing" = "primary";
  lastCall: ModelCallRecord | null = null;
  private readonly finalizeMaxTokens: number;
  private readonly resolution: InvocationResolution;
  /** Worker-internal abort switch and the Engine/RunScope signal. */
  private readonly workerSignals: AbortSignal[];
  /** Gateway lifecycle: close aborts queued and in-flight calls, idempotently. */
  private readonly closeCtrl = new AbortController();

  constructor(
    private readonly storage: StorageService,
    private readonly budget: BudgetLedger,
    private readonly invocations: InvocationBook,
    private readonly inner: StreamFn,
    private readonly lease: RunLease,
    private readonly modelId: string,
    private readonly providerName = "scripted",
    private readonly reserveTokens = 16,
    extra: {
      finalizeMaxTokens?: number;
      semaphore?: Semaphore;
      /** Cancellation sources owned by the worker/engine (not the caller). */
      signals?: readonly AbortSignal[];
    } = {},
  ) {
    this.finalizeMaxTokens = Math.max(1, extra.finalizeMaxTokens ?? 12800);
    this.sem = extra.semaphore ?? null;
    this.workerSignals = (extra.signals ?? []).filter(Boolean);
    this.resolution = new InvocationResolution(storage);
  }

  private readonly sem: Semaphore | null;

  closeAdmission(): void {
    if (this.closed) return;
    this.closed = true;
    // A closed gateway is cancelled, not merely refusing new work: queued
    // callers must leave the semaphore queue instead of waiting for a slot.
    this.closeCtrl.abort("gateway_closed");
  }

  private preCancelled(): string | null {
    if (this.closed) return "gateway_closed";
    if (this.closeCtrl.signal.aborted) return "gateway_closed";
    for (const signal of this.workerSignals) if (signal.aborted) return "cancelled";
    return null;
  }

  private abortStream(model: Model<string>, reason: string): AssistantMessageEventStream {
    return createScriptedAbortStream(model, reason);
  }

  /** Fixed campaign/call deadline, whichever comes first. */
  private callDeadline(campDeadline: number | null | undefined, callOpts: unknown): { at: number; reason: string } | undefined {
    const candidates: Array<{ at: number; reason: string }> = [];
    if (campDeadline != null && Number.isFinite(Number(campDeadline)) && Number(campDeadline) > 0) {
      candidates.push({ at: Number(campDeadline), reason: "campaign_deadline" });
    }
    const timeout = Number((callOpts as { timeoutMs?: unknown } | null)?.timeoutMs);
    if (Number.isFinite(timeout) && timeout > 0) {
      candidates.push({ at: Date.now() + timeout, reason: "call_timeout" });
    }
    candidates.sort((a, b) => a.at - b.at);
    return candidates[0];
  }


  setPhase(phase: "primary" | "finalizing"): void {
    this.phase = phase;
  }

  /**
   * Re-check admission against the database after a queued wait, right before
   * the provider call. A campaign paused/cancelled or a run reclaimed while we
   * queued must release the slot without ever sending (spec H01 §3.4).
   */
  private revalidateBeforeSend(): string | null {
    let camp;
    try {
      camp = this.storage.getCampaign(this.lease.campaign_id);
    } catch {
      return "campaign_not_found";
    }
    if (camp.cancel_epoch > this.lease.cancel_epoch || camp.state === "cancelled") return "campaign cancelled";
    // Paused or hard-stopped while queueing: release the slot, never send.
    if (camp.state === "paused" || camp.state === "budget_paused") return "campaign_not_active";
    if (this.lease.mode === "execute" && !this.storage.admissionOpen(this.lease.campaign_id)) return "admission closed";
    let run;
    try {
      run = this.storage.getRun(this.lease.run_id);
    } catch {
      return "run_not_live";
    }
    if (String(run.state) !== "claimed" && String(run.state) !== "running") return "run_not_live";
    if (Number(run.fence) !== this.lease.fence) return "stale_fence";
    // Same rule as assertWorkerWrite: a run without a controller generation
    // (pre-v6 row) is never a valid worker, and the owning generation must
    // still hold the live lock.
    if (run.controller_generation == null) return "controller_lost";
    const runOwner = String(run.lease_owner ?? "");
    if (!runOwner) return "controller_lost";
    const lock = this.storage.store.db
      .prepare("SELECT 1 FROM controller_locks WHERE campaign_id = ? AND owner = ? AND generation = ? AND lease_until > ?")
      .get(this.lease.campaign_id, runOwner, Number(run.controller_generation), Date.now());
    if (!lock) return "controller_lost";
    // Fresh DB deadline, not the snapshot taken when the lease was created.
    if (Date.now() >= Number(run.deadline_ms)) return "lease_expired";
    return null;
  }

  /**
   * Queue for a provider slot, revalidate, send, and observe termination.
   * The permit is held until the underlying stream actually finishes — an
   * abort signal alone does not prove the provider connection is gone (S15).
   */
  private async sendGated(
    callModel: Model<string>,
    context: Context,
    callOpts: unknown,
    inv: InvocationRecord,
    settle: SettleOnce,
  ): Promise<AssistantMessageEventStream> {
    let permit: Permit | null = null;
    const callSignal = (callOpts as { signal?: AbortSignal } | null)?.signal;
    // The run lease is watched in the database (renewals move the row), while
    // the campaign hard deadline and the provider call timeout are fixed for
    // this call. Both feed the same cancellation switch as the worker signals.
    const watch = leaseWatchSignal(this.storage, this.lease.run_id);
    const campDeadline = (() => {
      try {
        return this.storage.getCampaign(this.lease.campaign_id).spec.budget.deadline_ms;
      } catch {
        return null;
      }
    })();
    const deadline = this.callDeadline(campDeadline, callOpts);
    const cancel = cancellationSignal(
      [
        ...this.workerSignals.map((signal) => ({ signal, reason: "cancelled" })),
        { signal: this.closeCtrl.signal, reason: "gateway_closed" },
        { signal: callSignal, reason: "queue_aborted" },
        { signal: watch.signal, reason: "lease_expired" },
      ],
      deadline,
    );
    const cleanup = (): void => {
      try {
        permit?.release();
      } finally {
        permit = null;
        cancel.dispose();
        watch.stop();
      }
    };
    const failClean = (reason: string): AssistantMessageEventStream => {
      cleanup();
      this.lastError = reason;
      return errorStream(callModel, reason);
    };
    const neverSent = (reason: string): AssistantMessageEventStream => {
      cleanup();
      this.lastError = reason;
      try {
        settle.neverSent(reason);
      } catch (err) {
        // A DB fault here must not turn a controlled denial into an unhandled
        // rejection; recovery settles the still-open prepared row later.
        this.lastError = `settle_never_sent_failed:${err instanceof Error ? err.message : String(err)}`;
      }
      return errorStream(callModel, reason);
    };

    if (this.sem) {
      try {
        permit = await this.sem.acquire({ signal: cancel.signal, deadlineAt: deadline?.at });
      } catch (err) {
        // Never granted => provably never sent: release the reservation.
        const reason =
          cancel.reason ??
          (deadline && Date.now() >= deadline.at
            ? deadline.reason
            : err instanceof QueueDeadlineError
              ? "queue_deadline"
              : "queue_aborted");
        return neverSent(reason);
      }
      // Grant vs cancel in the same turn: acquire() resolved the permit, but
      // the abort may have fired before this await continuation ran. The call
      // was still never sent, so release the slot and the reserve together.
      if (cancel.signal.aborted) {
        return neverSent(cancel.reason ?? "queue_aborted");
      }
    }
    if (!this.sem && cancel.signal.aborted) {
      return neverSent(cancel.reason ?? "queue_aborted");
    }
    // Whether or not a queue exists, revalidate against the database right
    // before sending (H01 §3.4 step 4): a campaign paused/cancelled or a run
    // reclaimed while we prepared/queued must never reach the provider.
    let deny: string | null;
    try {
      deny = this.revalidateBeforeSend();
    } catch (err) {
      // The lock/admission query failed before any send: release the slot and
      // the cancellation watchers, then release the reserve as never-sent.
      return neverSent(`admission_check_failed:${err instanceof Error ? err.message : String(err)}`);
    }
    if (deny) {
      return neverSent(deny);
    }
    // Pre-send CAS: recovery may have released this prepared reservation (the
    // run's send right was revoked) or converted it to a liability. Either
    // way the CAS fails and no provider request is made — a settled budget is
    // never revived by a slow sender.
    let began: ReturnType<InvocationResolution["beginSend"]>;
    try {
      began = this.resolution.beginSend(inv.id);
    } catch (err) {
      // The transaction may have committed without telling us; leave the row
      // to recovery but never leak the permit or the cancellation watchers.
      return failClean(`send_admission_failed:${err instanceof Error ? err.message : String(err)}`);
    }
    if (!began.committed) {
      cleanup();
      this.lastError = "invocation_settled";
      return errorStream(callModel, "invocation_settled");
    }
    // The provider sees the same combined signal: worker/engine abort, caller
    // abort, gateway close, lease loss and the fixed deadline all reach the
    // transport instead of only the queue.
    const protectedOpts = { ...(callOpts as Record<string, unknown>), signal: cancel.signal };
    this.modelSends += 1;
    let raw: AssistantMessageEventStream;
    try {
      raw = await this.inner(callModel, context, protectedOpts as never);
    } catch (err) {
      // This is an explicit provider-construction failure: the caller reports
      // it as never-sent. The unified commit itself never infers "not sent"
      // merely from the absence of a Stream object.
      const reason = err instanceof Error ? err.message : String(err);
      return neverSent(reason);
    }
    // Terminal observation independent of the consumer: budget and slot settle
    // exactly once when the stream truly ends, even if nobody calls result().
    const orig = raw.result.bind(raw) as () => Promise<SettleMessage>;
    const terminal = orig();
    const observe = (settleFn: () => void, label: string): void => {
      try {
        settleFn();
      } catch (err) {
        // The observer's own DB failure must never become an unhandled
        // rejection. The invocation stays non-terminal in the database, so
        // recovery/adjudication can still settle it later; the slot is real
        // transport state and is released here.
        this.lastError = `${label}:${err instanceof Error ? err.message : String(err)}`;
      } finally {
        cleanup();
      }
    };
    void terminal
      .then(
        (msg) => observe(() => settle.ok(msg), "settle_ok_failed"),
        (err) => observe(() => settle.err(err), "settle_err_failed"),
      )
      .catch((err: unknown) => {
        // Belt and braces: a throwing cleanup must not escape as an unhandled
        // rejection either.
        this.lastError = `settle_observer_failed:${err instanceof Error ? err.message : String(err)}`;
      });
    // Every consumer shares the one underlying promise: no double settle, and
    // errors still propagate to whoever awaits result().
    (raw as unknown as { result: () => Promise<unknown> }).result = () => terminal;
    return raw;
  }


  finalizeReserveTokens(): number {
    return this.finalizeMaxTokens;
  }

  stream: StreamFn = (model: Model<string>, context: Context, options) => {
    if (this.closed) {
      return errorStream(model, "gateway admission closed");
    }
    // Already-cancelled worker/engine or caller: no reservation is created for
    // a call that provably cannot be sent. Cancellation reports an abort
    // stream (the agent's cancelled classification), not a provider error.
    const pre = this.preCancelled();
    if (pre === "gateway_closed") return errorStream(model, "gateway_closed");
    if (pre) return this.abortStream(model, pre);
    if (options?.signal?.aborted) return this.abortStream(model, "cancelled");
    const camp = this.storage.getCampaign(this.lease.campaign_id);
    if (camp.cancel_epoch > this.lease.cancel_epoch || camp.state === "cancelled") {
      return errorStream(model, "campaign cancelled");
    }
    if (!this.storage.admissionOpen(this.lease.campaign_id) && this.lease.mode === "execute") {
      return errorStream(model, "admission closed");
    }
    const deadlineDeny = admissionDeadline(this.storage, this.lease);
    if (deadlineDeny) {
      this.lastError = deadlineDeny;
      return errorStream(model, deadlineDeny);
    }
    const finalizing = this.phase === "finalizing";
    const reserveTokens = Math.max(1, finalizing ? this.finalizeMaxTokens : this.reserveTokens);
    const purpose = finalizing ? "execute_finalize" : this.lease.mode;
    const forceTool = finalizing ? "finish_step" : null;
    const thinkingLevel = finalizing ? "low" : String(options?.reasoning ?? camp.spec.model_policy.thinking_level);
    this.lastCall = {
      purpose,
      reserved_tokens: reserveTokens,
      max_tokens: reserveTokens,
      thinking_level: thinkingLevel,
      force_tool: forceTool,
    };
    if (!this.budget.canAdmit(this.lease.campaign_id, 1, reserveTokens, 0)) {
      this.lastError = "budget_exhausted";
      return errorStream(model, "budget_exhausted");
    }
    // Prepare + reserve are one transaction: a budget refusal leaves neither
    // a prepared row nor a half-written ledger entry behind.
    const inv = this.resolution.prepareAndReserve({
      campaign_id: this.lease.campaign_id,
      run_id: this.lease.run_id,
      kind: "model",
      purpose,
      fence: this.lease.fence,
      cancel_epoch: this.lease.cancel_epoch,
      prompt_hash: hashJson({ system: context.systemPrompt, n: context.messages.length }),
      requested_model: this.modelId,
      provider: this.providerName,
      reserved_calls: 1,
      reserved_tokens: reserveTokens,
    });
    // One settle for every terminal path — success, provider error, queue
    // denial, or a thrown send. Repeat settlement is a no-op (S13).
    const settle = new SettleOnce(this.resolution, this.lease.campaign_id, inv);
    const callModel = { ...model, maxTokens: reserveTokens };
    const callOpts = {
      ...options,
      maxTokens: reserveTokens,
      reasoning: finalizing ? ("low" as const) : options?.reasoning,
    };
    // Provider concurrency cap: the stream waits for a free slot before the
    // provider call starts; the slot frees when the stream settles. The
    // (possibly queued) stream still settles the invocation and the budget
    // reserve through `settle` on its real termination.
    return this.sendGated(callModel, context, callOpts, inv, settle);
  };
}

export class ToolGateway {
  toolSends = 0;
  envSends = 0;
  blockedAfterFinish = 0;
  closed = false;
  private readonly resolution: InvocationResolution;

  constructor(
    private readonly storage: StorageService,
    private readonly budget: BudgetLedger,
    private readonly invocations: InvocationBook,
    private readonly lease: RunLease,
    private readonly dispatchGate?: DispatchGate,
    private readonly maxToolCalls = 24,
  ) {
    this.resolution = new InvocationResolution(storage);
  }

  closeAdmission(): void {
    this.closed = true;
  }

  /** Explicit provenance for every business-state write this gateway makes. */
  private authority(): WriteAuthority {
    return { source: "worker", producer: this.lease.run_id, run: this.lease };
  }

  async admit(req: ToolInvokeRequest): Promise<ToolInvokeResult> {
    if (this.closed) {
      return { invocation_id: "none", blocked: true, reason: "gateway_closed", allowed: false };
    }
    const camp = this.storage.getCampaign(this.lease.campaign_id);
    if (camp.cancel_epoch !== this.lease.cancel_epoch && camp.cancel_epoch > this.lease.cancel_epoch) {
      return { invocation_id: "none", blocked: true, reason: "cancel_epoch", allowed: false };
    }
    const run = this.storage.getRun(this.lease.run_id);
    if (Number(run.fence) !== this.lease.fence) {
      return { invocation_id: "none", blocked: true, reason: "stale_fence", allowed: false };
    }
    // Run state, controller generation and its live lock are authority for
    // every tool, non-env ones included: a taken-over run may not keep
    // mutating plan state or minting checkpoints even without an env send.
    const runState = String(run.state);
    if (runState !== "claimed" && runState !== "running") {
      return { invocation_id: "none", blocked: true, reason: "run_not_live", allowed: false };
    }
    const runGeneration = run.controller_generation == null ? null : Number(run.controller_generation);
    const runOwner = String(run.lease_owner ?? "");
    if (runGeneration == null || !runOwner) {
      return { invocation_id: "none", blocked: true, reason: "controller_lost", allowed: false };
    }
    const lock = this.storage.store.db
      .prepare("SELECT 1 FROM controller_locks WHERE campaign_id = ? AND owner = ? AND generation = ? AND lease_until > ?")
      .get(this.lease.campaign_id, runOwner, runGeneration, Date.now());
    if (!lock) {
      return { invocation_id: "none", blocked: true, reason: "controller_lost", allowed: false };
    }
    const terminal = req.controlPlane === "terminal";
    if (!terminal) {
      const deadlineDeny = admissionDeadline(this.storage, this.lease);
      if (deadlineDeny) {
        return { invocation_id: "none", blocked: true, reason: deadlineDeny, allowed: false };
      }
    }
    const allow = this.storage.getCampaign(this.lease.campaign_id).spec.tool_allowlist;
    if (!terminal && allow.length > 0 && !allow.includes(req.name)) {
      return { invocation_id: "none", blocked: true, reason: "tool_not_allowlisted", allowed: false };
    }
    if (req.envTool && !this.storage.envAdmissionOpen(this.lease.run_id)) {
      this.blockedAfterFinish += 1;
      return { invocation_id: "none", blocked: true, reason: "finish_closed_env", allowed: false };
    }
    const pathDenied = guardToolArgs(this.storage, this.lease.campaign_id, req.args);
    if (pathDenied) {
      return { invocation_id: "none", blocked: true, reason: pathDenied, allowed: false };
    }
    if (!terminal) {
      const used = Number(
        (this.storage.store.db.prepare("SELECT COUNT(*) AS c FROM invocations WHERE run_id = ? AND kind = 'tool'").get(this.lease.run_id) as { c: number }).c,
      );
      if (used >= this.maxToolCalls) {
        return { invocation_id: "none", blocked: true, reason: "run_tool_cap", allowed: false };
      }
    }
    if (req.envTool) {
      if (!this.dispatchGate) {
        return { invocation_id: "none", blocked: true, reason: "no_dispatch_gate", allowed: false };
      }
      try {
        const timed = await runWithLeaseWatch(this.storage, this.lease.run_id, (deadlineSignal) =>
          this.dispatchGate!.dispatchAsync({
            lease: this.lease,
            purpose: req.name,
            payload: req.args,
            effect: req.effect,
            envTool: true,
            // worker abort OR the run's real lease lapse kills just this invocation
            signal: req.signal ? AbortSignal.any([req.signal, deadlineSignal]) : deadlineSignal,
          }),
        );
        if (!timed.ok || !timed.value) {
          return { invocation_id: "none", blocked: true, reason: timed.residual, allowed: false };
        }
        if (timed.value.status !== "sent") {
          if (timed.value.reason === "finish_closed_env") this.blockedAfterFinish += 1;
          return {
            invocation_id: timed.value.invocation_id,
            blocked: true,
            reason: timed.value.reason ?? timed.value.status,
            allowed: false,
          };
        }
        this.toolSends += 1;
        this.envSends += 1;
        ingestToolOutputAsData(this.storage, this.lease.campaign_id, this.lease.run_id, JSON.stringify(req.args ?? {}), this.authority());
        return { invocation_id: timed.value.invocation_id, blocked: false, allowed: true };
      } catch (err) {
        const reason = err instanceof DomainError ? err.code : String(err);
        return { invocation_id: "none", blocked: true, reason, allowed: false };
      }
    }
    if (terminal) {
      ingestToolOutputAsData(this.storage, this.lease.campaign_id, this.lease.run_id, JSON.stringify(req.args ?? {}), this.authority());
      return { invocation_id: "terminal", blocked: false, allowed: true };
    }
    if (!this.budget.canAdmit(this.lease.campaign_id, 1, 0, 0)) {
      throw new DomainError("budget_exhausted", "tool call exceeds root cap", "budget");
    }
    // prepare+reserve+dispatching are one transaction. The terminal commit
    // then uses the same resolution authority as every external call.
    const inv = this.storage.store.transaction(() => {
      const i = this.resolution.prepareAndReserve({
        campaign_id: this.lease.campaign_id,
        run_id: this.lease.run_id,
        kind: "tool",
        purpose: req.name,
        fence: this.lease.fence,
        cancel_epoch: this.lease.cancel_epoch,
        effect_class: req.effect,
        reserved_calls: 1,
      });
      if (!this.resolution.beginDispatch(i.id)) {
        throw new DomainError("dispatch_race", "invocation could not enter dispatching", "protocol_error");
      }
      return i;
    });
    const committed = this.resolution.commit({
      invocationId: inv.id,
      campaignId: this.lease.campaign_id,
      fromStates: ["dispatching", "running", "prepared"],
      toState: "completed",
      budget: {
        action: "auto",
        reserved: { calls: 1, tokens: 0, cost: 0 },
        actual: { calls: 1, tokens: 0, cost: 0 },
        source: "tool.local.completed",
      },
    });
    if (!committed.committed) {
      return { invocation_id: inv.id, blocked: true, reason: committed.reason ?? "settle_conflict", allowed: false };
    }
    this.toolSends += 1;
    ingestToolOutputAsData(this.storage, this.lease.campaign_id, this.lease.run_id, JSON.stringify(req.args ?? {}), this.authority());
    return { invocation_id: inv.id, blocked: false, allowed: true };
  }
}

function admissionDeadline(storage: StorageService, lease: RunLease): string | null {
  // The lease object is a snapshot taken at claim time; heartbeat renewals move
  // only the database row. Authority is the row: deadline <= now is expired.
  const dbDeadline = freshRunDeadlineMs(storage, lease);
  if (Date.now() >= dbDeadline) return "lease_expired";
  const camp = storage.getCampaign(lease.campaign_id);
  if (camp.spec.budget.deadline_ms != null && Date.now() >= Number(camp.spec.budget.deadline_ms)) return "campaign_deadline";
  return null;
}

/** Current database deadline for the lease's run; 0 when unreadable (expired). */
function freshRunDeadlineMs(storage: StorageService, lease: RunLease): number {
  try {
    return Number(storage.getRun(lease.run_id).deadline_ms);
  } catch {
    return 0;
  }
}

interface SettleMessage {
  usage?: { totalTokens?: number };
  stopReason?: string;
  errorMessage?: string | null;
}

/** Provider usage must be a finite non-negative integer before it can settle. */
function parseUsageTokens(value: unknown, fallback: number): { ok: true; tokens: number } | { ok: false; reason: string } {
  if (value === undefined || value === null) return { ok: true, tokens: fallback };
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    return { ok: false, reason: `total_tokens:${String(value)}` };
  }
  return { ok: true, tokens: value };
}

/**
 * Exactly-once settlement of a model invocation and its budget reservation.
 * Every path goes through InvocationResolution.commit:
 * ok():        trusted stream termination; usage wins, the existing reserve is
 *              the fallback when the provider reported none.
 * neverSent(): no provider request left this process; the reservation is
 *              released but the historical actualCalls=reserved-calls shape is
 *              kept (a denied/queued call still consumed its admitted slot).
 * err():       transport failure AFTER the stream existed — the request may
 *              have been processed, so the reserve becomes a conservative
 *              liability finalized at the estimate. Unknown usage is never
 *              written into actual_tokens/actual_cost.
 */
class SettleOnce {
  private done = false;

  constructor(
    private readonly resolution: InvocationResolution,
    private readonly campaignId: string,
    private readonly inv: InvocationRecord,
  ) {}

  private reserved(): { calls: number; tokens: number; cost: number } {
    return { calls: this.inv.reserved_calls, tokens: this.inv.reserved_tokens, cost: this.inv.reserved_cost };
  }

  ok(msg: SettleMessage): void {
    if (this.done) return;
    // A message without provider-attested usage carries only a synthetic
    // display number (scripted streams default to 12, or the provider omitted
    // the usage field entirely). That number is never trusted as measured.
    if (!isUsageTrusted(msg)) {
      // aborted/error: unknown usage is a conservative liability at the
      // reserve, never a fabricated actual. Successful streams keep their
      // completed state and settle at the same reserved estimate.
      if (msg.stopReason === "aborted" || msg.stopReason === "error") this.unknownUsage(msg);
      else this.estimatedUsage(msg);
      return;
    }
    // Validate before marking done: invalid provider usage must not be written
    // as measured usage, and it must not strand a live row without an event.
    const parsed = parseUsageTokens(msg.usage?.totalTokens, this.inv.reserved_tokens);
    if (!parsed.ok) {
      const reserved = this.reserved();
      const outcome = this.resolution.commit({
        invocationId: this.inv.id,
        campaignId: this.campaignId,
        fromStates: ["prepared", "dispatching", "running", "uncertain"],
        toState: "uncertain",
        error: `invalid_usage:${parsed.reason}`,
        budget: { action: "liability", reserved, source: "model.stream.invalid_usage" },
        events: [
          {
            type: "invocation.usage_rejected",
            payload: {
              invocation_id: this.inv.id,
              reason: parsed.reason,
              usage: msg.usage ?? null,
              stop_reason: msg.stopReason ?? null,
            },
            actor: { kind: "adapter", id: "gateway" },
          },
        ],
      });
      this.done = true;
      if (!outcome.committed) {
        this.resolution.recordUsageRejected(this.campaignId, this.inv.id, {
          reason: parsed.reason,
          usage: msg.usage ?? null,
          stop_reason: msg.stopReason ?? null,
        });
      }
      return;
    }
    const failed = msg.stopReason === "error" || msg.stopReason === "aborted";
    const tokens = parsed.tokens;
    const reserved = this.reserved();
    this.resolution.commit({
      invocationId: this.inv.id,
      campaignId: this.campaignId,
      fromStates: ["prepared", "dispatching", "running", "uncertain"],
      toState: failed ? "failed_known" : "completed",
      error: msg.errorMessage ?? undefined,
      status: msg.stopReason,
      actualTokens: tokens,
      budget: {
        action: "auto",
        reserved,
        actual: { calls: reserved.calls, tokens, cost: reserved.cost },
        source: "model.stream.ok",
      },
      lateBody: { kind: "model_result", stop_reason: msg.stopReason ?? null, usage: msg.usage ?? null, note: "late model result" },
    });
    // Only a committed settlement closes this observer. If the DB transaction
    // threw, the prepared/dispatching row stays for recovery and a later
    // observation may still settle it.
    this.done = true;
  }

  /**
   * The stream completed but the provider did not report usage. The documented
   * fallback is the existing reservation: the call is completed and charged at
   * the reserve estimate, never at the scripted display number or zero.
   */
  private estimatedUsage(msg: SettleMessage): void {
    const reserved = this.reserved();
    this.resolution.commit({
      invocationId: this.inv.id,
      campaignId: this.campaignId,
      fromStates: ["prepared", "dispatching", "running", "uncertain"],
      toState: "completed",
      error: msg.errorMessage ?? undefined,
      status: msg.stopReason,
      // The old fallback for a successful stream: the reserve is the estimate.
      actualTokens: reserved.tokens,
      budget: {
        action: "auto",
        reserved,
        actual: { calls: reserved.calls, tokens: reserved.tokens, cost: reserved.cost },
        source: "model.stream.estimated_usage",
      },
      lateBody: {
        kind: "model_result",
        stop_reason: msg.stopReason ?? null,
        usage: null,
        note: "provider usage missing; reserved estimate charged",
      },
    });
    this.done = true;
  }

  /**
   * The transport ended as abort/error but usage is unknown. Keep the reserve
   * as the conservative liability-final; never write actual_tokens/actual_cost
   * from a synthetic message value.
   */
  private unknownUsage(msg: SettleMessage): void {
    const reserved = this.reserved();
    const failed = msg.stopReason === "aborted" || msg.stopReason === "error";
    this.resolution.commit({
      invocationId: this.inv.id,
      campaignId: this.campaignId,
      fromStates: ["prepared", "dispatching", "running", "uncertain"],
      // A successful stream with unknown usage is completed; only an aborted
      // or errored transport is failed. Money is conservative in both cases.
      toState: failed ? "failed_known" : "completed",
      error: failed ? (msg.errorMessage ?? `unknown_usage:${msg.stopReason ?? "error"}`) : undefined,
      status: msg.stopReason,
      // No actualTokens actualCost: unknown is not zero and not measured.
      budget: {
        action: "reconcile",
        reserved,
        actual: reserved,
        source: failed
          ? msg.stopReason === "aborted"
            ? "model.stream.aborted_unknown_usage"
            : "model.stream.error_unknown_usage"
          : "model.stream.completed_unknown_usage",
      },
      lateBody: {
        kind: "model_unknown_usage",
        stop_reason: msg.stopReason ?? null,
        error: msg.errorMessage ?? null,
        note: "provider did not report trustworthy usage; reserve charged",
      },
    });
    this.done = true;
  }

  neverSent(reason: string): void {
    if (this.done) return;
    const reserved = this.reserved();
    this.resolution.commit({
      invocationId: this.inv.id,
      campaignId: this.campaignId,
      fromStates: ["prepared", "dispatching", "running", "uncertain"],
      toState: "failed_known",
      error: `not_dispatched:${reason}`,
      budget: {
        action: "auto",
        reserved,
        actual: { calls: reserved.calls, tokens: 0, cost: 0 },
        source: "model.stream.never_sent",
      },
      lateBody: { kind: "model_never_sent", reason },
    });
    this.done = true;
  }

  err(err: unknown): void {
    if (this.done) return;
    const reserved = this.reserved();
    this.resolution.commit({
      invocationId: this.inv.id,
      campaignId: this.campaignId,
      fromStates: ["prepared", "dispatching", "running", "uncertain"],
      toState: "failed_known",
      error: String(err),
      // No actualTokens actualCost: the usage is unknown, so it must not be
      // presented as measured usage. The budget still conservatively charges
      // the reserve through liability -> final.
      budget: {
        action: "reconcile",
        reserved,
        actual: reserved,
        source: "model.stream.transport_error",
      },
      lateBody: { kind: "model_transport_error", error: String(err) },
    });
    this.done = true;
  }
}

function errorStream(model: Model<string>, message: string): AssistantMessageEventStream {
  return createScriptedErrorStream(model, message);
}

export { denied };
