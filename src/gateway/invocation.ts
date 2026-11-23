import { newId } from "../domain/ids.ts";
import type { BudgetPhase, EffectClass, InvocationKind, InvocationState } from "../domain/types.ts";
import { isBudgetPhase } from "../domain/types.ts";
import { nowIso } from "../storage/db.ts";
import type { StorageService } from "../storage/service.ts";

export interface InvocationRecord {
  id: string;
  campaign_id: string;
  run_id: string;
  kind: InvocationKind;
  state: InvocationState;
  revision: number;
  budget_phase: BudgetPhase;
  fence: number;
  cancel_epoch: number;
  effect_class: EffectClass | null;
  reserved_calls: number;
  reserved_tokens: number;
  reserved_cost: number;
}

/**
 * Optional optimistic guards for markCas. `expectedRevision` pins the exact
 * row revision; `fromPhases` pins the allowed budget phase(s). Omitted guards
 * keep the pre-v7 behavior, so existing callers need no changes.
 */
export interface InvocationCasExpectation {
  expectedRevision?: number;
  fromPhases?: readonly BudgetPhase[];
  /** Budget-only annotations keep the existing error_json (audit reason). */
  keepError?: boolean;
}

function budgetPhaseFromExtra(extra: Record<string, unknown> | undefined): BudgetPhase | null {
  const raw = extra?.budget_phase;
  if (raw === undefined || raw === null) return null;
  if (!isBudgetPhase(raw)) throw new Error(`invalid_budget_phase:${String(raw)}`);
  return raw;
}

/** Guards belong in the fifth markCas argument. A guard left in `extra` would
 *  otherwise be ignored and the CAS would silently run unguarded. */
function rejectMisplacedGuards(extra: Record<string, unknown> | undefined): void {
  if (!extra) return;
  for (const key of ["expectedRevision", "fromPhases"] as const) {
    if (Object.prototype.hasOwnProperty.call(extra, key)) {
      throw new Error(`misplaced_cas_guard:${key}`);
    }
  }
}

export class InvocationBook {
  constructor(private readonly storage: StorageService) {}

  prepare(args: {
    campaign_id: string;
    run_id: string;
    kind: InvocationKind;
    purpose: string;
    fence: number;
    cancel_epoch: number;
    effect_class?: EffectClass;
    idempotency_key?: string;
    prompt_hash?: string;
    requested_model?: string;
    provider?: string;
    reserved_calls?: number;
    reserved_tokens?: number;
    reserved_cost?: number;
    /** Pre-send execution identity (H04): persisted with the permit. */
    execution_handle?: string;
    /** Initial budget phase; production prepare starts at "none" and the
     *  reservation path advances it (C12–C13). */
    budget_phase?: BudgetPhase;
    /** Caller-chosen id (the permit needs the id to describe the handle). */
    id?: string;
  }): InvocationRecord {
    const id = args.id ?? newId("inv");
    const now = nowIso();
    const budgetPhase = args.budget_phase ?? "none";
    if (!isBudgetPhase(budgetPhase)) throw new Error(`invalid_budget_phase:${String(budgetPhase)}`);
    this.storage.store.db
      .prepare(
        `INSERT INTO invocations(id, campaign_id, run_id, kind, purpose, idempotency_key, state, dispatch_epoch, fence, cancel_epoch, effect_class, reserved_cost, reserved_tokens, reserved_calls, prompt_hash, requested_model, provider, execution_handle, revision, budget_phase, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'prepared', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      )
      .run(
        id,
        args.campaign_id,
        args.run_id,
        args.kind,
        args.purpose,
        args.idempotency_key ?? null,
        args.fence,
        args.cancel_epoch,
        args.effect_class ?? null,
        args.reserved_cost ?? 0,
        args.reserved_tokens ?? 0,
        args.reserved_calls ?? 0,
        args.prompt_hash ?? null,
        args.requested_model ?? null,
        args.provider ?? null,
        args.execution_handle ?? null,
        budgetPhase,
        now,
        now,
      );
    this.storage.appendEvent(args.campaign_id, "invocation.prepared", { invocation_id: id, kind: args.kind }, { kind: "adapter", id: "gateway" }, id);
    return {
      id,
      campaign_id: args.campaign_id,
      run_id: args.run_id,
      kind: args.kind,
      state: "prepared",
      revision: 0,
      budget_phase: budgetPhase,
      fence: args.fence,
      cancel_epoch: args.cancel_epoch,
      effect_class: args.effect_class ?? null,
      reserved_calls: args.reserved_calls ?? 0,
      reserved_tokens: args.reserved_tokens ?? 0,
      reserved_cost: args.reserved_cost ?? 0,
    };
  }

  /** Every state write bumps revision, so callbacks can prove the row they
   *  saw. `extra.budget_phase`, when set, advances the budget phase; the
   *  ledger-specific transitions are owned by the resolution path (C12–C13). */
  mark(id: string, state: InvocationState, extra?: Record<string, unknown>): void {
    const actualTokens = typeof extra?.actual_tokens === "number" ? extra.actual_tokens : null;
    const actualCost = typeof extra?.actual_cost === "number" ? extra.actual_cost : null;
    const budgetPhase = budgetPhaseFromExtra(extra);
    this.storage.store.db
      .prepare(
        `UPDATE invocations SET state = ?, status = ?, error_json = ?,
           actual_tokens = COALESCE(?, actual_tokens), actual_cost = COALESCE(?, actual_cost),
           budget_phase = COALESCE(?, budget_phase), revision = revision + 1, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        state,
        String(extra?.status ?? state),
        extra?.error ? JSON.stringify(extra.error) : null,
        actualTokens,
        actualCost,
        budgetPhase,
        nowIso(),
        id,
      );
    if (state === "dispatching") {
      const row = this.storage.store.db.prepare("SELECT campaign_id FROM invocations WHERE id = ?").get(id) as { campaign_id: string };
      this.storage.appendEvent(row.campaign_id, "invocation.dispatched", { invocation_id: id }, { kind: "adapter", id: "gateway" }, id);
    }
  }

  /**
   * Compare-and-set: apply the transition only when the invocation is still in
   * one of `fromStates`. A terminal state reached by anyone else wins — a late
   * callback or a stale recovery query can never roll it back (P1-03/P1-04).
   *
   * Optional guards extend the same compare-and-set to the v7 revision and
   * budget phase. Existing callers keep working because omitted guards add no
   * predicate; every successful CAS still bumps revision by one. An empty
   * fromPhases list is a programming error, not "no guard": it throws so a
   * caller cannot accidentally fail open.
   */
  markCas(
    id: string,
    fromStates: readonly InvocationState[],
    toState: InvocationState,
    extra?: Record<string, unknown>,
    expect: InvocationCasExpectation = {},
  ): boolean {
    rejectMisplacedGuards(extra);
    const actualTokens = typeof extra?.actual_tokens === "number" ? extra.actual_tokens : null;
    const actualCost = typeof extra?.actual_cost === "number" ? extra.actual_cost : null;
    const budgetPhase = budgetPhaseFromExtra(extra);
    const guards: string[] = [];
    const guardParams: (string | number)[] = [];
    if (expect.expectedRevision !== undefined) {
      if (!Number.isInteger(expect.expectedRevision) || expect.expectedRevision < 0) {
        throw new Error(`invalid_expected_revision:${String(expect.expectedRevision)}`);
      }
      guards.push("revision = ?");
      guardParams.push(expect.expectedRevision);
    }
    if (expect.fromPhases !== undefined) {
      if (expect.fromPhases.length === 0) throw new Error("empty_from_phases");
      for (const phase of expect.fromPhases) {
        if (!isBudgetPhase(phase)) throw new Error(`invalid_budget_phase:${String(phase)}`);
      }
      guards.push(`budget_phase IN (${expect.fromPhases.map(() => "?").join(",")})`);
      guardParams.push(...expect.fromPhases);
    }
    const guardSql = guards.length > 0 ? ` AND ${guards.join(" AND ")}` : "";
    const placeholders = fromStates.map(() => "?").join(",");
    const errorAssignment = expect.keepError ? "error_json = error_json" : "error_json = ?";
    const params: (string | number | null)[] = [
      toState,
      String(extra?.status ?? toState),
      ...(expect.keepError ? [] : [extra?.error ? JSON.stringify(extra.error) : null]),
      actualTokens,
      actualCost,
      budgetPhase,
      nowIso(),
      id,
      ...fromStates,
      ...guardParams,
    ];
    const row = this.storage.store.db
      .prepare(
        `UPDATE invocations SET state = ?, status = ?, ${errorAssignment},
           actual_tokens = COALESCE(?, actual_tokens), actual_cost = COALESCE(?, actual_cost),
           budget_phase = COALESCE(?, budget_phase), revision = revision + 1, updated_at = ?
         WHERE id = ? AND state IN (${placeholders})${guardSql}`,
      )
      .run(...params);
    return Number(row.changes) > 0;
  }

  /** Records the adapter's post-send id. This is a real row update, so it
   *  bumps revision like every other invocation write. */
  setExternalId(id: string, executionId: string): void {
    this.storage.store.db
      .prepare("UPDATE invocations SET external_id = ?, revision = revision + 1, updated_at = ? WHERE id = ?")
      .run(executionId, nowIso(), id);
  }

  get(id: string): Record<string, unknown> {
    const row = this.storage.store.db.prepare("SELECT * FROM invocations WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`invocation ${id} missing`);
    return row;
  }

  nonTerminal(campaignId: string): Record<string, unknown>[] {
    return this.storage.store.db
      .prepare("SELECT * FROM invocations WHERE campaign_id = ? AND state IN ('prepared','dispatching','running','uncertain')")
      .all(campaignId) as Record<string, unknown>[];
  }
}
