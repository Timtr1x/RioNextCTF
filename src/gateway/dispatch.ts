import { DomainError } from "../domain/errors.ts";
import { newId } from "../domain/ids.ts";
import type { EffectClass, InvocationState, RunLease } from "../domain/types.ts";
import { defaultDescriptor, type EffectAdapter, type ExecutionEvidence } from "../tools/effect-adapter.ts";
import { isKaliPayload } from "../tools/kali-adapter.ts";
import { isLoopbackHost, parseDestination } from "../tools/egress.ts";
import type { BudgetLedger } from "./budget-ledger.ts";
import type { InvocationBook } from "./invocation.ts";
import {
  InvocationResolution,
  type BudgetAdjudication,
  type BudgetAmounts,
  type BudgetUsage,
  type ResolutionEvent,
} from "./invocation-resolution.ts";
import type { StorageService } from "../storage/service.ts";

export function envLockKeys(
  campaignId: string,
  payload: unknown,
  runId?: string,
  multiWorker = false,
): string[] {
  const keys = new Set<string>();
  if (isKaliPayload(payload)) {
    // Run-private workspace: no campaign-wide serialization (C4). The shared
    // input/ tree is read-only; results hand off through artifacts.
    keys.add(`workspace:${campaignId}:${runId ?? "legacy"}`);
    const url = (payload as { url?: string }).url;
    if (typeof url === "string" && url) {
      try {
        const dest = parseDestination(url);
        if (!isLoopbackHost(dest.host)) {
          keys.add(multiWorker ? `target:${dest.host}:${runId ?? "legacy"}` : `target:${dest.host}`);
        }
      } catch {
        // malformed dest is denied later at egress
      }
    }
  } else {
    keys.add(`world:${campaignId}`);
  }
  return [...keys];
}

export interface DispatchRequest {
  lease: RunLease;
  purpose: string;
  payload: unknown;
  effect: EffectClass;
  envTool: boolean;
  /** Worker cancellation: killing this signal kills only this invocation's process. */
  signal?: AbortSignal;
}

export interface DispatchResult {
  status: "sent" | "rejected" | "in_flight";
  reason?: string;
  invocation_id: string;
  execution_id?: string;
  pending?: boolean;
  /** The invocation was already settled elsewhere; this answer only annotated. */
  late?: boolean;
}

/**
 * Optional audited budget decision that accompanies a manual adjudication.
 * Required for legacy_review and for a terminal invocation whose budget phase
 * is still reserved/liability; no zero release happens without a basis.
 */
export interface AdjudicationBudget {
  actual?: BudgetUsage;
  basis?: string;
}

export interface AdjudicationResult {
  state: string;
  budget_phase?: string;
  budget_action?: string;
}

function reservedOf(row: Record<string, unknown>): BudgetAmounts {
  return {
    calls: Number(row.reserved_calls ?? 0),
    tokens: Number(row.reserved_tokens ?? 0),
    cost: Number(row.reserved_cost ?? 0),
  };
}

function asUsage(amounts: BudgetAmounts): BudgetUsage {
  return { calls: amounts.calls, tokens: amounts.tokens, cost: amounts.cost };
}

function noCharge(): BudgetAmounts {
  return { calls: 0, tokens: 0, cost: 0 };
}

function atLeastOneCall(amounts: BudgetAmounts): BudgetAmounts {
  return { calls: amounts.calls > 0 ? amounts.calls : 1, tokens: 0, cost: 0 };
}

export class DispatchGate {
  private readonly resolution: InvocationResolution;

  constructor(
    private readonly storage: StorageService,
    private readonly budget: BudgetLedger,
    private readonly invocations: InvocationBook,
    private readonly adapter: EffectAdapter,
  ) {
    this.resolution = new InvocationResolution(storage);
  }

  dispatch(req: DispatchRequest): DispatchResult {
    const permit = this.permit(req);
    if (!permit.ok) {
      return { status: "rejected", reason: permit.reason, invocation_id: permit.invocation_id };
    }
    const began = this.resolution.beginSend(permit.invocation_id, { emitDispatchEvent: false });
    if (!began.committed) {
      return this.notSentAfterRecovery(permit.invocation_id, began.reason);
    }
    try {
      return this.afterSend(req, permit.invocation_id, this.adapter.send(permit.invocation_id, req.payload));
    } catch (err) {
      return this.sendFailed(req, permit.invocation_id, err);
    }
  }

  /**
   * Async dispatch for worker paths. The permit (budget, locks, invocation) is
   * still written in one short transaction; the actual send awaits outside it,
   * and the settle writes afterwards. The event loop stays free during sends.
   */
  async dispatchAsync(req: DispatchRequest): Promise<DispatchResult> {
    const permit = this.permit(req);
    if (!permit.ok) {
      return { status: "rejected", reason: permit.reason, invocation_id: permit.invocation_id };
    }
    const began = this.resolution.beginSend(permit.invocation_id, { emitDispatchEvent: false });
    if (!began.committed) {
      return this.notSentAfterRecovery(permit.invocation_id, began.reason);
    }
    try {
      const sent = await this.adapter.sendAsync(permit.invocation_id, req.payload, req.signal);
      return this.afterSend(req, permit.invocation_id, sent);
    } catch (err) {
      return this.sendFailed(req, permit.invocation_id, err);
    }
  }

  /**
   * The pre-send CAS lost: recovery already released or converted this
   * reservation (or another terminal writer won). Nothing is sent and nothing
   * is settled again; the caller only reports the outcome.
   */
  private notSentAfterRecovery(invocationId: string, reason = "already_settled"): DispatchResult {
    const row = this.invocations.get(invocationId);
    const state = String(row.state);
    if (state === "uncertain" || state === "dispatching" || state === "running") {
      return { status: "in_flight", reason, invocation_id: invocationId };
    }
    return { status: "rejected", reason, invocation_id: invocationId };
  }

  /** Linearization point: dispatching is written in the same transaction that
   *  grants the send permit. Adapter send happens after that commit. */
  private permit(req: DispatchRequest): { ok: true; invocation_id: string } | { ok: false; reason: string; invocation_id: string } {
    return this.storage.store.transaction(() => {
      const camp = this.storage.getCampaign(req.lease.campaign_id);
      if (camp.cancel_epoch > req.lease.cancel_epoch || camp.state === "cancelled") {
        return { ok: false as const, reason: "cancel_epoch", invocation_id: "none" };
      }
      if (!this.storage.admissionOpen(req.lease.campaign_id) && req.envTool) {
        return { ok: false as const, reason: "admission_closed", invocation_id: "none" };
      }
      const run = this.storage.getRun(req.lease.run_id);
      if (String(run.state) !== "claimed" && String(run.state) !== "running") {
        // A run reclaimed or settled elsewhere must not emit more side effects.
        return { ok: false as const, reason: "run_not_live", invocation_id: "none" };
      }
      if (Number(run.fence) !== req.lease.fence) {
        return { ok: false as const, reason: "stale_fence", invocation_id: "none" };
      }
      // A run whose real lease lapsed cannot send, even before recovery marks it.
      if (Date.now() >= Number(run.deadline_ms)) {
        return { ok: false as const, reason: "lease_expired", invocation_id: "none" };
      }
      // L09: a claimed controller generation must exist and still hold the
      // lock. Pre-v6 NULL generations never inherit current send authority.
      if (run.controller_generation == null) {
        return { ok: false as const, reason: "controller_lost", invocation_id: "none" };
      }
      {
        const lock = this.storage.store.db
          .prepare("SELECT 1 FROM controller_locks WHERE campaign_id = ? AND generation = ? AND lease_until > ?")
          .get(req.lease.campaign_id, Number(run.controller_generation), Date.now());
        if (!lock) return { ok: false as const, reason: "controller_lost", invocation_id: "none" };
      }
      if (req.envTool && !this.storage.envAdmissionOpen(req.lease.run_id)) {
        return { ok: false as const, reason: "finish_closed_env", invocation_id: "none" };
      }
      if (!this.budget.canAdmit(req.lease.campaign_id, 1, 0, 0)) {
        throw new DomainError("budget_exhausted", "dispatch blocked", "budget");
      }
      // The execution handle is computed and persisted BEFORE the send — after
      // a crash the recovery path can query by handle even without a receipt.
      const invId = newId("inv");
      const desc = this.adapter.describe?.(invId, req.payload) ?? defaultDescriptor(invId);
      const inv = this.resolution.prepareAndReserve({
        id: invId,
        campaign_id: req.lease.campaign_id,
        run_id: req.lease.run_id,
        kind: "tool",
        purpose: req.purpose,
        fence: req.lease.fence,
        cancel_epoch: req.lease.cancel_epoch,
        effect_class: req.effect,
        reserved_calls: 1,
        execution_handle: desc.handle,
      });
      if (req.envTool) {
        const multiWorker = (camp.spec.execution_policy?.max_execute_workers ?? 1) > 1;
        for (const key of envLockKeys(req.lease.campaign_id, req.payload, req.lease.run_id, multiWorker)) {
          if (!this.storage.acquireResourceLock(req.lease.campaign_id, key, inv.id, false)) {
            throw new DomainError("resource_locked", `resource lock held: ${key}`, "denied");
          }
        }
      }
      if (!this.resolution.beginDispatch(inv.id)) {
        // The freshly inserted row cannot be terminal; failing here means the
        // permit transaction must roll back rather than send unowned.
        throw new DomainError("dispatch_race", "invocation could not enter dispatching", "protocol_error");
      }
      return { ok: true as const, invocation_id: inv.id };
    });
  }

  /**
   * Settlement after the adapter answers. Everything — state CAS, receipt
   * write, budget transition, lock release — happens in ONE short transaction
   * per invocation (P1-03): if recovery or anyone else already settled, the
   * late answer only annotates evidence and never settles a second time.
   */
  private afterSend(req: DispatchRequest, invocationId: string, sent: { execution_id: string; pending?: boolean }): DispatchResult {
    const row = this.invocations.get(invocationId);
    const late = (): DispatchResult => {
      return { status: "sent", invocation_id: invocationId, execution_id: sent.execution_id, pending: sent.pending, late: true };
    };
    if (sent.pending) {
      const committed = this.resolution.commit({
        invocationId,
        campaignId: req.lease.campaign_id,
        fromStates: ["dispatching", "running"],
        toState: "running",
        status: sent.execution_id,
        executionId: sent.execution_id,
        budget: { action: "keep" },
        operation: {
          executionId: sent.execution_id,
          state: "running",
          nextPollAt: new Date(Date.now() + 2_000).toISOString(),
        },
        lateBody: { execution_id: sent.execution_id, pending: true, note: "late pending receipt" },
      });
      if (!committed.committed) return late();
      return { status: "sent", invocation_id: invocationId, execution_id: sent.execution_id, pending: true };
    }
    const reserved = reservedOf(row);
    const committed = this.resolution.commit({
      invocationId,
      campaignId: req.lease.campaign_id,
      fromStates: ["dispatching", "running", "uncertain"],
      toState: "completed",
      executionId: sent.execution_id,
      budget: {
        action: "auto",
        reserved: asUsage(reserved),
        actual: asUsage(atLeastOneCall(reserved)),
        source: "dispatch.completed",
      },
      operation: { executionId: sent.execution_id, state: "completed" },
      releaseLocks: true,
      lateBody: { execution_id: sent.execution_id, note: "late completion receipt" },
    });
    if (!committed.committed) return late();
    return { status: "sent", invocation_id: invocationId, execution_id: sent.execution_id };
  }

  /** Terminal settlement for an adapter failure. Public so late callbacks and
   *  recovery flows share the same CAS commit as the normal path (P1-03). */
  sendFailed(req: DispatchRequest, invocationId: string, err: unknown): DispatchResult {
    const row = this.invocations.get(invocationId);
    const reserved = reservedOf(row);
    if (
      err instanceof DomainError &&
      (err.category === "denied" || err.category === "invalid_input" || err.category === "protocol_error")
    ) {
      const committed = this.resolution.commit({
        invocationId,
        campaignId: req.lease.campaign_id,
        fromStates: ["dispatching", "running"],
        toState: "failed_known",
        error: String(err),
        budget: {
          action: "auto",
          reserved: asUsage(reserved),
          actual: asUsage(atLeastOneCall(reserved)),
          source: "dispatch.failed_known",
        },
        releaseLocks: true,
        lateBody: { error: String(err), note: "late known failure" },
      });
      if (!committed.committed) {
        return { status: "rejected", reason: "already_settled", invocation_id: invocationId };
      }
      return { status: "rejected", reason: `${err.code}:${err.message}`, invocation_id: invocationId };
    }
    const committed = this.resolution.commit({
      invocationId,
      campaignId: req.lease.campaign_id,
      fromStates: ["dispatching", "running"],
      toState: "uncertain",
      error: String(err),
      budget: { action: "liability", reserved: asUsage(reserved), source: "dispatch.uncertain" },
      lateBody: { error: String(err), note: "late transport failure" },
    });
    if (!committed.committed) {
      return { status: "in_flight", reason: "already_settled", invocation_id: invocationId };
    }
    return { status: "in_flight", reason: String(err), invocation_id: invocationId };
  }

  /** Record dispatching without sending. Used to simulate crash after permit, before adapter. */
  markDispatchingOnly(req: DispatchRequest): string {
    return this.storage.store.transaction(() => {
      const invId = newId("inv");
      const desc = this.adapter.describe?.(invId, req.payload) ?? defaultDescriptor(invId);
      const inv = this.resolution.prepareAndReserve({
        id: invId,
        campaign_id: req.lease.campaign_id,
        run_id: req.lease.run_id,
        kind: "tool",
        purpose: req.purpose,
        fence: req.lease.fence,
        cancel_epoch: req.lease.cancel_epoch,
        effect_class: req.effect,
        reserved_calls: 1,
        execution_handle: desc.handle,
      });
      if (!this.resolution.beginDispatch(inv.id)) throw new DomainError("dispatch_race", "invocation could not enter dispatching", "protocol_error");
      return inv.id;
    });
  }

  /**
   * Recovery decision table (H04 §6.7). The load-bearing rules:
   *  - prepared releases its reservation only when the owning run's send right
   *    is provably revoked (the run is no longer live); a live run keeps it.
   *  - dispatching/running/uncertain without a usable handle stays uncertain —
   *    "no receipt" is not proof of "never sent". Ever.
   *  - completed/failed/not_started reconcile exactly once per invocation key.
   *  - Nothing here re-sends; replay decisions belong to a new decide cycle.
   *
   * Evidence queries (provider/Docker/disk) happen outside every transaction;
   * the decision itself is one resolution commit.
   */
  async recover(
    campaignId: string,
    invocationId?: string,
    activeRunIds?: ReadonlySet<string>,
  ): Promise<{ prepared_released: number; marked_uncertain: number; reconciled: number; still_running: number }> {
    const rows = this.invocations
      .nonTerminal(campaignId)
      .filter((row) => !invocationId || String(row.id) === invocationId);
    let prepared_released = 0;
    let marked_uncertain = 0;
    let reconciled = 0;
    let still_running = 0;
    for (const row of rows) {
      const id = String(row.id);
      const state = String(row.state) as InvocationState;
      const reserved = reservedOf(row);
      const runId = row.run_id ? String(row.run_id) : "";
      if (String(row.kind) === "model") {
        // Model invocations belong to the worker's stream lifecycle, not the
        // adapter. Only reconcile orphans whose run already settled; a live
        // run's in-flight stream is none of recover's business.
        const run = runId
          ? (this.storage.store.db.prepare("SELECT state FROM task_runs WHERE id = ?").get(runId) as
              | { state: string }
              | undefined)
          : undefined;
        if (!run || (String(run.state) !== "claimed" && String(run.state) !== "running")) {
          // An orphaned model call whose run settled without settling the
          // stream: assume it was charged, reconcile the reserve honestly.
          this.resolution.commit({
            invocationId: id,
            campaignId,
            fromStates: ["prepared", "dispatching", "running", "uncertain"],
            toState: "failed_known",
            error: "run_settled",
            budget: {
              action: "auto",
              reserved: asUsage(reserved),
              actual: asUsage(reserved),
              source: "recover.model_orphan",
            },
            lateBody: { source: "recover.model_orphan", outcome: "run_settled" },
          });
        }
        continue;
      }
      // A dispatch still in flight on a run THIS process is driving is not
      // recover's business: its owner will settle it. Crashed runs (not driven
      // here) fall through to the normal liability/uncertain reconciliation.
      if (runId && activeRunIds?.has(runId)) {
        continue;
      }
      const runLive = this.runCurrentlyLive(runId);
      if (state === "prepared") {
        if (runLive) continue; // the owner may still send; never race it
        // The send right is revoked with the run: provably never sent.
        const committed = this.resolution.commit({
          invocationId: id,
          campaignId,
          fromStates: ["prepared"],
          toState: "failed_known",
          error: "not_dispatched",
          budget: {
            action: "release",
            reserved: asUsage(reserved),
            actual: asUsage(noCharge()),
            source: "recover.prepared_revoked",
          },
          lateBody: { source: "recover.prepared_revoked", outcome: "not_dispatched" },
        });
        if (committed.committed) prepared_released += 1;
        continue;
      }
      if (state !== "dispatching" && state !== "running" && state !== "uncertain") continue;
      const handle = row.execution_handle
        ? String(row.execution_handle)
        : row.external_id
          ? String(row.external_id)
          : null;
      if (!handle) {
        // No handle and no receipt: unknowable. Keep the locks and the slot.
        const committed = this.resolution.commit({
          invocationId: id,
          campaignId,
          fromStates: ["dispatching", "running", "uncertain"],
          toState: "uncertain",
          error: "unqueryable",
          budget: { action: "liability", reserved: asUsage(reserved), source: "recover.unqueryable" },
          events: [this.recoveryEvent(id, runId, null, "unqueryable")],
          lateBody: { source: "recover.unqueryable", outcome: "unqueryable" },
        });
        if (committed.committed) marked_uncertain += 1;
        continue;
      }
      const ev = await this.queryEvidence(handle);
      if (ev.status === "running") {
        const committed = this.resolution.commit({
          invocationId: id,
          campaignId,
          fromStates: ["dispatching", "running", "uncertain"],
          toState: state,
          // The evidence query awaited outside the transaction; beginSend may
          // have advanced dispatching -> running meanwhile. Keep the live state.
          preserveState: true,
          preserveError: true,
          budget: { action: "liability", reserved: asUsage(reserved), source: "recover.still_running" },
          operation: { executionId: handle, state: "running", nextPollAt: new Date(Date.now() + 2_000).toISOString() },
          lateBody: { source: "recover.still_running", outcome: "running", evidence: ev },
        });
        if (committed.committed) still_running += 1;
      } else if (ev.status === "completed") {
        const committed = this.resolution.commit({
          invocationId: id,
          campaignId,
          fromStates: ["dispatching", "running", "uncertain"],
          toState: "reconciled",
          budget: {
            action: "auto",
            reserved: asUsage(reserved),
            actual: asUsage(reserved),
            source: "recover.completed",
          },
          releaseLocks: true,
          operation: { executionId: handle, state: "completed" },
          events: [this.recoveryEvent(id, runId, ev.evidenceRef, "completed")],
          lateBody: { source: "recover.completed", outcome: "completed", evidence: ev },
        });
        if (committed.committed) reconciled += 1;
      } else if (ev.status === "failed") {
        // Execution failed; its earlier effects may exist (ev.effect). The
        // reserved budget converts to a final at zero proven spend — never
        // silently zero-cost through an unknown bucket.
        const committed = this.resolution.commit({
          invocationId: id,
          campaignId,
          fromStates: ["dispatching", "running", "uncertain"],
          toState: "failed_known",
          error: `evidence:${ev.evidenceRef} effect:${ev.effect}`,
          budget: {
            action: "auto",
            reserved: asUsage(reserved),
            actual: asUsage(noCharge()),
            source: "recover.failed",
          },
          releaseLocks: true,
          operation: { executionId: handle, state: "failed" },
          events: [this.recoveryEvent(id, runId, ev.evidenceRef, `failed:${ev.effect}`)],
          lateBody: { source: "recover.failed", outcome: `failed:${ev.effect}`, evidence: ev },
        });
        if (committed.committed) reconciled += 1;
      } else if (ev.status === "not_started" && !runLive) {
        // Positive not-started proof AND the send right revoked with the run.
        const committed = this.resolution.commit({
          invocationId: id,
          campaignId,
          fromStates: ["dispatching", "running", "uncertain"],
          toState: "failed_known",
          error: "not_dispatched",
          budget: {
            action: "auto",
            reserved: asUsage(reserved),
            actual: asUsage(noCharge()),
            source: "recover.not_started",
          },
          releaseLocks: true,
          operation: { executionId: handle, state: "failed" },
          events: [this.recoveryEvent(id, runId, ev.evidenceRef, "not_started")],
          lateBody: { source: "recover.not_started", outcome: "not_started", evidence: ev },
        });
        if (committed.committed) reconciled += 1;
      } else {
        // unknown (or a not_started we cannot act on): keep everything. The CAS
        // means a stale query can never roll back a terminal state a peer or a
        // late callback already reached (P1-04).
        const outcome = ev.status === "unknown" ? ev.reason : "not_started_unrevoked";
        const committed = this.resolution.commit({
          invocationId: id,
          campaignId,
          fromStates: ["dispatching", "running", "uncertain"],
          toState: "uncertain",
          error: outcome,
          budget: { action: "liability", reserved: asUsage(reserved), source: "recover.uncertain" },
          operation: { executionId: handle, state: "unknown" },
          events: [this.recoveryEvent(id, runId, null, outcome)],
          lateBody: { source: "recover.uncertain", outcome, evidence: ev },
        });
        if (committed.committed) marked_uncertain += 1;
      }
    }
    return { prepared_released, marked_uncertain, reconciled, still_running };
  }

  private recoveryEvent(invocationId: string, runId: string, evidenceRef: string | null, outcome: string): ResolutionEvent {
    return {
      type: "invocation.uncertain",
      payload: { invocation_id: invocationId, run_id: runId, handle: evidenceRef, outcome },
      actor: { kind: "controller", id: "recover" },
      entityId: invocationId,
      dedupe: { outcome, evidenceRef },
    };
  }

  private runCurrentlyLive(runId: string): boolean {
    if (!runId) return false;
    const run = this.storage.store.db
      .prepare("SELECT state, deadline_ms FROM task_runs WHERE id = ?")
      .get(runId) as { state: string; deadline_ms: number } | undefined;
    if (!run) return false;
    return (run.state === "claimed" || run.state === "running") && Number(run.deadline_ms) > Date.now();
  }

  private async queryEvidence(handle: string): Promise<ExecutionEvidence> {
    if (this.adapter.queryEvidence) {
      try {
        return await this.adapter.queryEvidence(handle);
      } catch (err) {
        return { status: "unknown", reason: `query_error:${err instanceof Error ? err.message : String(err)}` };
      }
    }
    const q = this.adapter.queryAsync ? await this.adapter.queryAsync(handle) : this.adapter.query(handle);
    if (q === "completed") return { status: "completed", evidenceRef: "legacy_query" };
    if (q === "failed") return { status: "failed", evidenceRef: "legacy_query", effect: "possible" };
    return { status: "unknown", reason: "legacy_query_unknown" };
  }

  /**
   * Trusted manual adjudication for an unresolvable unknown (H04 §6.8).
   * Records the actor, basis and original state; only "acknowledged_unknown"
   * keeps the invocation uncertain (it still blocks an ordinary close).
   * Idempotent per invocation: terminal states are returned unchanged.
   */
  adjudicate(
    campaignId: string,
    invocationId: string,
    verdict: "confirmed_not_sent" | "confirmed_completed" | "acknowledged_unknown",
    note: string,
    actor: { kind: "user" | "controller"; id: string } = { kind: "user", id: "manual" },
    budget?: AdjudicationBudget,
  ): AdjudicationResult {
    const inv = this.invocations.get(invocationId);
    if (String(inv.campaign_id) !== campaignId) {
      throw new DomainError("cross_campaign_ref", "invocation belongs to another campaign", "denied");
    }
    const facts = this.resolution.inspect(invocationId);
    const state = String(inv.state);
    const terminal = state === "completed" || state === "failed_known" || state === "reconciled";
    const basis = String(budget?.basis ?? note ?? "").trim();
    const reserved = reservedOf(inv);
    const auditEvent = (previous: string): ResolutionEvent => ({
      type: "invocation.reconciled",
      payload: {
        invocation_id: invocationId,
        verdict,
        note: note.slice(0, 400),
        basis: basis.slice(0, 400),
        previous_state: previous,
        previous_phase: facts.phase,
      },
      actor,
      entityId: invocationId,
    });
    const useVerdict = (): BudgetAdjudication["verdict"] =>
      verdict === "confirmed_completed" ? "completed" : verdict === "confirmed_not_sent" ? "not_sent" : "usage";
    const defaultActual = (): BudgetUsage =>
      verdict === "confirmed_completed"
        ? asUsage(reserved)
        : verdict === "confirmed_not_sent"
          ? asUsage(noCharge())
          : asUsage(reserved);
    const adjudication = (actual: BudgetUsage): BudgetAdjudication => ({
      verdict: useVerdict(),
      actual,
      basis,
      actor,
    });

    if (terminal) {
      // A terminal row can still carry money: reserved after a crash between
      // run settlement and delivery, or a liability from an unknown outcome.
      // legacy_review is included: only this audited path may resolve it.
      if (facts.phase === "legacy_review" || facts.phase === "reserved" || facts.phase === "liability") {
        if (!budget) {
          throw new DomainError(
            "budget_adjudication_required",
            `invocation is terminal but its budget phase is ${facts.phase}; provide actual and basis`,
            "invalid_input",
            { invocation_id: invocationId, phase: facts.phase },
          );
        }
        if (!basis) {
          throw new DomainError("adjudication_basis_required", "budget adjudication requires an evidence basis", "invalid_input");
        }
        if (!budget.actual) {
          throw new DomainError(
            "adjudication_actual_required",
            "a terminal or legacy_review budget adjudication requires explicit actual amounts",
            "invalid_input",
            { invocation_id: invocationId, phase: facts.phase },
          );
        }
        const actual = budget.actual;
        const committed = this.resolution.commit({
          invocationId,
          campaignId,
          fromStates: [state as InvocationState],
          toState: state as InvocationState,
          preserveState: true,
          preserveError: true,
          actualTokens: typeof actual.tokens === "number" ? actual.tokens : undefined,
          actualCost: typeof actual.cost === "number" ? actual.cost : undefined,
          adjudication: adjudication(actual),
          releaseLocks: verdict !== "acknowledged_unknown",
          events: [auditEvent(state)],
        });
        return {
          state: committed.committed ? committed.state : state,
          budget_phase: committed.budget_phase,
          budget_action: committed.committed ? "adjudicated" : committed.reason,
        };
      }
      // Terminal and already settled/reconciled (or a legacy terminal row with
      // no ledger history): nothing to settle. Idempotent no-op.
      return { state, budget_phase: facts.phase };
    }

    if (facts.phase === "legacy_review") {
      if (!budget) {
        throw new DomainError(
          "budget_adjudication_required",
          "legacy_review requires an audited budget adjudication (actual + basis)",
          "invalid_input",
          { invocation_id: invocationId },
        );
      }
      if (!basis) {
        throw new DomainError("adjudication_basis_required", "budget adjudication requires an evidence basis", "invalid_input");
      }
      if (!budget.actual) {
        throw new DomainError(
          "adjudication_actual_required",
          "legacy_review requires explicit actual amounts",
          "invalid_input",
          { invocation_id: invocationId },
        );
      }
      const target: InvocationState =
        verdict === "confirmed_completed" ? "reconciled" : verdict === "confirmed_not_sent" ? "failed_known" : "uncertain";
      const actual = budget.actual;
      const committed = this.resolution.commit({
        invocationId,
        campaignId,
        fromStates: ["prepared", "dispatching", "running", "uncertain"],
        toState: target,
        actualTokens: typeof actual.tokens === "number" ? actual.tokens : undefined,
        actualCost: typeof actual.cost === "number" ? actual.cost : undefined,
        adjudication: adjudication(actual),
        releaseLocks: verdict !== "acknowledged_unknown",
        events: [auditEvent(state)],
      });
      return {
        state: committed.committed ? committed.state : String(this.invocations.get(invocationId).state),
        budget_phase: committed.budget_phase,
        budget_action: committed.committed ? "adjudicated" : committed.reason,
      };
    }

    if (facts.closed) {
      // P1-1: the ledger is closed, but the invocation may still need its
      // terminal verdict written. Move the state with budget=keep; if the
      // operator supplied actual usage, record it as an audit event only.
      if (budget && !budget.actual) {
        throw new DomainError(
          "adjudication_actual_required",
          "budget adjudication requires explicit calls/tokens/cost actuals",
          "invalid_input",
          { invocation_id: invocationId },
        );
      }
      const target: InvocationState =
        verdict === "confirmed_completed" ? "reconciled" : verdict === "confirmed_not_sent" ? "failed_known" : "uncertain";
      const committed = this.resolution.commit({
        invocationId,
        campaignId,
        fromStates: ["prepared", "dispatching", "running", "uncertain"],
        toState: target,
        ...(budget
          ? { adjudication: adjudication(budget.actual ?? defaultActual()) }
          : { budget: { action: "keep" as const } }),
        error:
          verdict === "acknowledged_unknown"
            ? `acknowledged_unknown ${note}`.slice(0, 400)
            : `adjudicated:${verdict === "confirmed_completed" ? "completed" : "not_sent"} ${note}`.slice(0, 400),
        releaseLocks: verdict !== "acknowledged_unknown",
        events: [auditEvent(state)],
      });
      return {
        state: committed.committed ? committed.state : String(this.invocations.get(invocationId).state),
        budget_phase: committed.budget_phase,
        budget_action: committed.committed ? "state_only" : committed.reason,
      };
    }

    if (verdict === "acknowledged_unknown") {
      // Keep the uncertainty and (unless the operator explicitly supplied
      // actual usage) the liability in place.
      const committed = this.resolution.commit({
        invocationId,
        campaignId,
        fromStates: ["prepared", "dispatching", "running", "uncertain"],
        toState: "uncertain",
        error: `acknowledged_unknown ${note}`.slice(0, 400),
        // A basis-only acknowledgement is not a budget adjudication: keep the
        // liability untouched. Only an explicit actual settles it.
        ...(budget && budget.actual
          ? { adjudication: adjudication(budget.actual) }
          : { budget: { action: "keep" as const } }),
        releaseLocks: false,
        events: [auditEvent(state)],
      });
      return {
        state: committed.committed ? committed.state : String(this.invocations.get(invocationId).state),
        budget_phase: committed.budget_phase,
        budget_action: committed.committed ? (budget && budget.actual ? "adjudicated" : "kept") : committed.reason,
      };
    }

    // Open (reserved/liability) or no-reserve (none) phase: settle with the
    // explicit actual, or the verdict's documented default. A zero release
    // still requires the evidence basis above.
    if (!basis) {
      throw new DomainError("adjudication_basis_required", "budget adjudication requires an evidence basis", "invalid_input");
    }
    if (budget && !budget.actual) {
      throw new DomainError(
        "adjudication_actual_required",
        "budget adjudication requires explicit calls/tokens/cost actuals",
        "invalid_input",
        { invocation_id: invocationId },
      );
    }
    const target: InvocationState = verdict === "confirmed_completed" ? "reconciled" : "failed_known";
    const actual = budget?.actual ?? defaultActual();
    const committed = this.resolution.commit({
      invocationId,
      campaignId,
      fromStates: ["prepared", "dispatching", "running", "uncertain"],
      toState: target,
      error: `adjudicated:${verdict === "confirmed_completed" ? "completed" : "not_sent"} ${note}`.slice(0, 400),
      actualTokens: typeof actual.tokens === "number" ? actual.tokens : undefined,
      actualCost: typeof actual.cost === "number" ? actual.cost : undefined,
      adjudication: adjudication(actual),
      releaseLocks: true,
      events: [auditEvent(state)],
    });
    return {
      state: committed.committed ? committed.state : String(this.invocations.get(invocationId).state),
      budget_phase: committed.budget_phase,
      budget_action: committed.committed ? "adjudicated" : committed.reason,
    };
  }

  /**
   * Annotation-only archive for a callback that lost the CAS. The resolution
   * authority owns the single implementation: no state, phase, revision or
   * budget change; the terminal writer's CAS token stays valid evidence.
   */
  archiveLateResult(campaignId: string, invocationId: string, body: unknown): void {
    this.resolution.archiveLateResult(campaignId, invocationId, body);
  }
}
