import { DomainError } from "../domain/errors.ts";
import type { ActorKind, BudgetPhase, InvocationState } from "../domain/types.ts";
import { isBudgetPhase } from "../domain/types.ts";
import { nowIso } from "../storage/db.ts";
import type { StorageService } from "../storage/service.ts";
import { BudgetLedger } from "./budget-ledger.ts";
import { InvocationBook, type InvocationRecord } from "./invocation.ts";

/**
 * C12–C13: the single terminal authority for invocations and their budget.
 *
 * Every terminal transition (normal return, failure, recovery, adjudication,
 * model settle, local tool settle) goes through `commit()`: one short
 * transaction performs the revision+state+phase CAS, the ledger move with
 * per-resource before/after details, operation/lock updates and the audit
 * events. Anything that waits — a provider stream, a Docker query, evidence
 * polling — happens before or after, never inside.
 *
 * Ledger authority keys
 *   inv:<id>:reserve    the reservation (kind "reserve")
 *   inv:<id>:liability  the reservation converted to an unknown-outcome liability
 *   inv:<id>:final      the one and only final entry (kind "settle" or "reconcile")
 *
 * Pre-v7 rows used `<id>`, `liability:<id>`, `settle:<id>`,
 * `reconcile:<id>`/`reconcile:rec:<id>`. Those are classified for
 * compatibility, but this class never *writes* them, so the old
 * settle/reconcile pair can no longer double-charge the same reservation.
 *
 * Phase machine
 *   none -> reserved -> settled
 *                     -> liability -> reconciled
 *   legacy_review is terminal-until-audited and never auto-transitions.
 */

export type BudgetResource = "calls" | "tokens" | "cost";

export interface BudgetAmounts {
  calls: number;
  tokens: number;
  cost: number;
}

export type BudgetUsage = Partial<BudgetAmounts>;

export type BudgetDirective =
  | { action: "keep" }
  | { action: "release"; reserved: BudgetUsage; actual?: BudgetUsage; source: string }
  | { action: "settle"; reserved: BudgetUsage; actual: BudgetUsage; source: string }
  | { action: "liability"; reserved: BudgetUsage; source: string }
  | { action: "reconcile"; reserved: BudgetUsage; actual: BudgetUsage; source: string }
  /** Choose settle (reserved) or reconcile (liability) from the live phase. */
  | { action: "auto"; reserved: BudgetUsage; actual: BudgetUsage; source: string };

export interface ResolutionEvent {
  type: string;
  payload: unknown;
  actor?: { kind: ActorKind; id: string };
  entityId?: string;
  /** Recovery uncertainty events dedupe the same outcome per invocation. */
  dedupe?: { outcome: string; evidenceRef: string | null };
}

/**
 * Explicit, audited budget adjudication. This is the only path allowed to
 * resolve legacy_review, and the only path that may settle a terminal
 * invocation whose budget phase is still open. The basis is stored with the
 * actor and actual amounts; zero-release requires a non-empty basis.
 */
export interface BudgetAdjudication {
  verdict: "completed" | "not_sent" | "usage";
  actual: BudgetUsage;
  basis: string;
  actor: { kind: ActorKind; id: string };
}

export interface ResolutionCommit {
  invocationId: string;
  /** When set, the invocation must belong to this campaign. */
  campaignId?: string;
  fromStates: readonly InvocationState[];
  toState: InvocationState;
  /** Written to error_json exactly like InvocationBook.mark/markCas. */
  error?: unknown;
  /** Budget-only settlement keeps the existing audit reason in error_json. */
  preserveError?: boolean;
  status?: string;
  /** Only a caller with trusted usage may write these; unknown values stay null. */
  actualTokens?: number;
  actualCost?: number;
  executionId?: string;
  budget?: BudgetDirective;
  /** Audited adjudication; mutually exclusive with a charging `budget`. */
  adjudication?: BudgetAdjudication;
  operation?: { executionId: string; state: string; nextPollAt?: string | null };
  releaseLocks?: boolean;
  /** The effective phase must be one of these, else nothing is written. */
  requirePhases?: readonly BudgetPhase[];
  /** Keep the live row state (a concurrent beginSend may have advanced it). */
  preserveState?: boolean;
  events?: readonly ResolutionEvent[];
  /** Archive this evidence instead of resettling when the commit loses. */
  lateBody?: unknown;
}

export interface ResolutionResult {
  committed: boolean;
  reason?: string;
  state: InvocationState;
  budget_phase: BudgetPhase;
  revision: number;
  /** What the ledger did, for callers that report outcomes. */
  ledger: "unchanged" | "reserved" | "liability" | "settled" | "reconciled";
}

export interface BudgetResponsibility {
  invocation_id: string;
  state: string;
  budget_phase: BudgetPhase;
}

export interface ResolutionInspection {
  invocation_id: string;
  state: InvocationState;
  stored_phase: BudgetPhase;
  phase: BudgetPhase;
  closed: boolean;
  conflict: string | null;
  reserved: BudgetAmounts;
}

export interface PrepareReserveArgs {
  campaign_id: string;
  run_id: string;
  kind: "model" | "tool";
  purpose: string;
  fence: number;
  cancel_epoch: number;
  effect_class?: "pure" | "read" | "workspace_write" | "external_write" | "unknown";
  idempotency_key?: string;
  prompt_hash?: string;
  requested_model?: string;
  provider?: string;
  execution_handle?: string;
  reserved_calls?: number;
  reserved_tokens?: number;
  reserved_cost?: number;
  id?: string;
}

interface InvocationRow {
  id: string;
  campaign_id: string;
  run_id: string;
  state: InvocationState;
  budget_phase: BudgetPhase;
  revision: number;
  reserved_calls: number;
  reserved_tokens: number;
  reserved_cost: number;
  error_json: string | null;
}

interface LedgerRow {
  id: string;
  idempotency_key: string;
  kind: string;
  amount: number;
  resource: string;
  details_json: string | null;
}

type FinalKind = "settle" | "reconcile";

interface LedgerFacts {
  storedPhase: BudgetPhase;
  phase: BudgetPhase;
  closed: boolean;
  conflict: string | null;
  reserve: LedgerRow | null;
  liability: LedgerRow | null;
  finals: LedgerRow[];
  /** Audited review-resolution marker (`inv:<id>:review`). */
  review: LedgerRow | null;
}

interface AccountResource {
  total: number;
  free: number;
  reserved: number;
  liability: number;
  spent: number;
  overrun: number;
}

type AccountView = Record<BudgetResource, AccountResource>;

interface PlannedOp {
  kind: "liability" | "final";
  finalKind?: FinalKind;
  reserved: BudgetAmounts;
  actual: BudgetAmounts;
  source: string;
  fromPhase: BudgetPhase;
  toPhase: BudgetPhase;
  basis?: string;
  actor?: { kind: ActorKind; id: string };
}

interface BudgetPlan {
  ok: boolean;
  reason?: string;
  ops: PlannedOp[];
  targetPhase: BudgetPhase | null;
}

const RESOURCES: readonly BudgetResource[] = ["calls", "tokens", "cost"];

const ACCOUNT_COLUMNS: Record<BudgetResource, { total: string; free: string; reserved: string; liability: string; spent: string; overrun: string }> = {
  calls: {
    total: "total_calls",
    free: "free_calls",
    reserved: "reserved_calls",
    liability: "liability_calls",
    spent: "spent_calls",
    overrun: "overrun_calls",
  },
  tokens: {
    total: "total_tokens",
    free: "free_tokens",
    reserved: "reserved_tokens",
    liability: "liability_tokens",
    spent: "spent_tokens",
    overrun: "overrun_tokens",
  },
  cost: {
    total: "total_cost_micro",
    free: "free_cost",
    reserved: "reserved_cost",
    liability: "liability_cost",
    spent: "spent_cost",
    overrun: "overrun_cost",
  },
};

/** Internal signal: the ledger contradicts the phase. Never auto-corrected. */
class BudgetLedgerConflict extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "BudgetLedgerConflict";
  }
}

function amount(value: unknown, field: string): number {
  const n = Number(value ?? 0);
  if (!Number.isInteger(n) || n < 0) throw new Error(`invalid_budget_amount:${field}:${String(value)}`);
  return n;
}

function amountsFrom(value: BudgetUsage | undefined, field: string): BudgetAmounts {
  return {
    calls: amount(value?.calls, `${field}.calls`),
    tokens: amount(value?.tokens, `${field}.tokens`),
    cost: amount(value?.cost, `${field}.cost`),
  };
}

function isZero(a: BudgetAmounts): boolean {
  return a.calls === 0 && a.tokens === 0 && a.cost === 0;
}

function finalKindOf(entry: LedgerRow, invocationId: string): FinalKind {
  if (entry.idempotency_key === `inv:${invocationId}:final`) {
    return entry.kind === "reconcile" ? "reconcile" : "settle";
  }
  if (entry.idempotency_key === `settle:${invocationId}`) return "settle";
  return "reconcile";
}

/** The closed phase recorded by an audited legacy-review resolution marker. */
function reviewResolvedPhase(entry: LedgerRow): BudgetPhase {
  try {
    const details = JSON.parse(entry.details_json ?? "{}") as { resolved_phase?: unknown };
    if (details.resolved_phase === "settled" || details.resolved_phase === "reconciled") return details.resolved_phase;
  } catch {
    // fall through
  }
  return "reconciled";
}

function truncate(text: string, max = 2000): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Keeps the FIRST terminal reason when a row is archived repeatedly. */
function firstTerminalReason(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && "late_archive" in (parsed as Record<string, unknown>)) {
      const previous = (parsed as { previous_error?: unknown }).previous_error;
      return typeof previous === "string" ? truncate(previous) : null;
    }
    return truncate(raw);
  } catch {
    return truncate(raw);
  }
}

function directiveReserved(d: BudgetDirective): BudgetUsage | undefined {
  return "reserved" in d ? d.reserved : undefined;
}

function directiveActual(d: BudgetDirective): BudgetUsage | undefined {
  return "actual" in d ? d.actual : undefined;
}

function cloneAccount(view: AccountView): AccountView {
  return {
    calls: { ...view.calls },
    tokens: { ...view.tokens },
    cost: { ...view.cost },
  };
}

export class InvocationResolution {
  private readonly book: InvocationBook;
  private readonly ledger: BudgetLedger;

  constructor(private readonly storage: StorageService) {
    this.book = new InvocationBook(storage);
    this.ledger = new BudgetLedger(storage);
  }

  /**
   * Model/tool preparation and its reservation in ONE transaction. A budget
   * refusal rolls the invocation row and its event back; there is no window
   * where a prepared row exists without the reservation that proves it.
   */
  prepareAndReserve(args: PrepareReserveArgs): InvocationRecord {
    return this.storage.store.transaction(() => {
      const calls = amount(args.reserved_calls, "reserved_calls");
      const tokens = amount(args.reserved_tokens, "reserved_tokens");
      const cost = amount(args.reserved_cost, "reserved_cost");
      if (!this.ledger.canAdmit(args.campaign_id, calls, tokens, cost)) {
        throw new DomainError("budget_exhausted", "root budget cap reached", "budget", {
          campaignId: args.campaign_id,
          calls,
          tokens,
          cost,
        });
      }
      const before = this.account(args.campaign_id);
      const amountByResource: BudgetAmounts = { calls, tokens, cost };
      for (const r of RESOURCES) {
        if (before[r].total > 0 && before[r].free < amountByResource[r]) {
          throw new DomainError("budget_exhausted", "root budget cap reached", "budget", {
            campaignId: args.campaign_id,
            resource: r,
            requested: amountByResource[r],
            free: before[r].free,
          });
        }
      }
      const inv = this.book.prepare({
        campaign_id: args.campaign_id,
        run_id: args.run_id,
        kind: args.kind,
        purpose: args.purpose,
        fence: args.fence,
        cancel_epoch: args.cancel_epoch,
        effect_class: args.effect_class,
        idempotency_key: args.idempotency_key,
        prompt_hash: args.prompt_hash,
        requested_model: args.requested_model,
        provider: args.provider,
        execution_handle: args.execution_handle,
        reserved_calls: calls,
        reserved_tokens: tokens,
        reserved_cost: cost,
        budget_phase: "reserved",
        id: args.id,
      });
      const after = cloneAccount(before);
      for (const r of RESOURCES) {
        // total == 0 means this resource has no configured cap: it is
        // unmetered. Track reserved/spent for visibility, but never drive
        // free below zero or invent overrun for an unbounded resource.
        if (after[r].total > 0) after[r].free -= amountByResource[r];
        after[r].reserved += amountByResource[r];
      }
      this.writeAccount(args.campaign_id, after);
      this.insertEntry(args.campaign_id, inv.id, `inv:${inv.id}:reserve`, "reserve", calls, {
        source: "prepare",
        route: "none->reserved",
        from_phase: "none",
        to_phase: "reserved",
        reserved: amountByResource,
        actual: null,
        resources: this.detailResources(before, after),
      });
      return inv;
    });
  }

  /** prepared -> dispatching. Emits the historical invocation.dispatched event. */
  beginDispatch(invocationId: string): boolean {
    return this.commit({
      invocationId,
      fromStates: ["prepared"],
      toState: "dispatching",
      budget: { action: "keep" },
      requirePhases: ["reserved", "none"],
      events: [
        {
          type: "invocation.dispatched",
          payload: { invocation_id: invocationId },
          actor: { kind: "adapter", id: "gateway" },
        },
      ],
    }).committed;
  }

  /**
   * The last check before anything leaves the process. The CAS proves this
   * process still owns a live reservation; recovery releasing the prepared
   * row (or converting it to a liability) makes this fail, so a revived
   * sender can never emit the effect after its budget was already resolved.
   */
  beginSend(invocationId: string, opts: { emitDispatchEvent?: boolean } = {}): ResolutionResult {
    return this.commit({
      invocationId,
      fromStates: ["prepared", "dispatching"],
      toState: "running",
      budget: { action: "keep" },
      requirePhases: ["reserved"],
      events:
        opts.emitDispatchEvent === false
          ? []
          : [
              {
                type: "invocation.dispatched",
                payload: { invocation_id: invocationId },
                actor: { kind: "adapter", id: "gateway" },
              },
            ],
    });
  }

  /**
   * The one terminal/phase commit. A lost CAS, a closed phase or a conflicting
   * ledger only archives the supplied evidence; terminal state and money are
   * never rolled back.
   */
  commit(req: ResolutionCommit): ResolutionResult {
    let outcome: ResolutionResult;
    try {
      outcome = this.storage.store.transaction(() => this.commitTx(req));
    } catch (err) {
      if (err instanceof BudgetLedgerConflict) {
        const row = this.row(req.invocationId);
        this.markLegacyReview(row, err.reason);
        if (req.campaignId === undefined || row.campaign_id === req.campaignId) {
          if (req.lateBody !== undefined) {
            this.archiveLateResult(row.campaign_id, row.id, { conflict: err.reason, body: req.lateBody });
          }
        }
        return {
          committed: false,
          reason: "budget_conflict",
          state: row.state,
          budget_phase: "legacy_review",
          revision: row.revision,
          ledger: "unchanged",
        };
      }
      throw err;
    }
    if (!outcome.committed && req.lateBody !== undefined) {
      const row = this.row(req.invocationId);
      this.archiveLateResult(row.campaign_id, req.invocationId, req.lateBody);
    }
    return outcome;
  }

  /** Audit-only note for usage that failed validation; never touches money. */
  recordUsageRejected(campaignId: string, invocationId: string, body: Record<string, unknown>): void {
    const row = this.row(invocationId);
    if (row.campaign_id !== campaignId) {
      throw new DomainError("cross_campaign_ref", "usage evidence campaign mismatch", "denied");
    }
    this.storage.store.transaction(() => {
      this.appendEvent(row, {
        type: "invocation.usage_rejected",
        payload: { invocation_id: invocationId, ...body },
        actor: { kind: "adapter", id: "gateway" },
      });
    });
  }

  /** Archives late evidence without state, phase, revision or budget changes. */
  archiveLateResult(campaignId: string, invocationId: string, body: unknown): void {
    const row = this.row(invocationId);
    if (row.campaign_id !== campaignId) {
      throw new DomainError("cross_campaign_ref", "late result campaign mismatch", "denied");
    }
    // Keep the FIRST terminal writer's reason under previous_error, bounded:
    // repeated late archives must not nest JSON without limit.
    const payload: Record<string, unknown> = { late_archive: body, observed_at: nowIso() };
    const previous = firstTerminalReason(row.error_json);
    if (previous) payload.previous_error = previous;
    this.storage.store.db
      .prepare("UPDATE invocations SET error_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(payload), nowIso(), invocationId);
  }

  /**
   * Trusted usage arriving after an uncertain outcome settles the budget
   * liability only. The invocation state and every Step stay untouched;
   * a closed or legacy-reviewed row is never charged twice.
   */
  settleTrustedUsage(
    campaignId: string,
    invocationId: string,
    usage: BudgetUsage,
    source = "trusted_usage",
  ): ResolutionResult {
    const row = this.row(invocationId);
    if (row.campaign_id !== campaignId) {
      throw new DomainError("cross_campaign_ref", "usage settlement campaign mismatch", "denied");
    }
    const facts = this.classify(row);
    if (facts.phase !== "liability") {
      // Annotation only. No ledger entry and no state/phase change.
      this.storage.store.transaction(() => {
        this.appendEvent(row, {
          type: "invocation.usage_observed",
          payload: {
            invocation_id: invocationId,
            usage,
            source,
            ignored: facts.phase === "legacy_review" ? "legacy_review" : "budget_not_liability",
          },
          actor: { kind: "user", id: source },
        });
      });
      return {
        committed: false,
        reason: facts.phase === "legacy_review" ? "legacy_review" : "not_liability",
        state: row.state,
        budget_phase: facts.phase,
        revision: row.revision,
        ledger: "unchanged",
      };
    }
    const reserved: BudgetAmounts = {
      calls: row.reserved_calls,
      tokens: row.reserved_tokens,
      cost: row.reserved_cost,
    };
    const actual: BudgetAmounts = {
      calls: usage.calls ?? reserved.calls,
      tokens: usage.tokens ?? reserved.tokens,
      cost: usage.cost ?? reserved.cost,
    };
    return this.commit({
      invocationId,
      campaignId,
      fromStates: ["prepared", "dispatching", "running", "uncertain", "completed", "failed_known", "reconciled"],
      toState: row.state,
      // Never roll back a beginSend that advanced the row after our read.
      preserveState: true,
      // Budget-only: the uncertainty reason stays in error_json.
      preserveError: true,
      actualTokens: typeof usage.tokens === "number" ? usage.tokens : undefined,
      actualCost: typeof usage.cost === "number" ? usage.cost : undefined,
      budget: { action: "reconcile", reserved, actual, source },
      events: [
        {
          type: "invocation.usage_settled",
          payload: { invocation_id: invocationId, usage: actual, source },
          actor: { kind: "user", id: source },
        },
      ],
    });
  }

  /** Read the effective phase without changing anything. */
  inspect(invocationId: string): ResolutionInspection {
    const row = this.row(invocationId);
    const facts = this.classify(row);
    return {
      invocation_id: row.id,
      state: row.state,
      stored_phase: row.budget_phase,
      phase: facts.phase,
      closed: facts.closed,
      conflict: facts.conflict,
      reserved: {
        calls: row.reserved_calls,
        tokens: row.reserved_tokens,
        cost: row.reserved_cost,
      },
    };
  }

  /**
   * Unclosed budget responsibilities for the ordinary close gate. `open`
   * still owns reserved or liability money; `legacy` needs a human/audit
   * decision and blocks closing exactly like an uncertain invocation.
   */
  budgetResponsibilities(campaignId: string): { open: BudgetResponsibility[]; legacy: BudgetResponsibility[] } {
    const rows = this.storage.store.db
      .prepare("SELECT id, state, budget_phase FROM invocations WHERE campaign_id = ? ORDER BY created_at")
      .all(campaignId) as { id: string; state: string; budget_phase: string }[];
    const open: BudgetResponsibility[] = [];
    const legacy: BudgetResponsibility[] = [];
    for (const raw of rows) {
      const row: InvocationRow = {
        id: String(raw.id),
        campaign_id: campaignId,
        run_id: "",
        state: String(raw.state) as InvocationState,
        budget_phase: isBudgetPhase(raw.budget_phase) ? raw.budget_phase : "none",
        revision: 0,
        reserved_calls: 0,
        reserved_tokens: 0,
        reserved_cost: 0,
        error_json: null,
      };
      const facts = this.classify(row);
      const item: BudgetResponsibility = { invocation_id: row.id, state: row.state, budget_phase: facts.phase };
      if (facts.phase === "legacy_review") legacy.push(item);
      else if (facts.phase === "reserved" || facts.phase === "liability") open.push(item);
    }
    return { open, legacy };
  }

  // ---------------------------------------------------------------------
  // commit internals
  // ---------------------------------------------------------------------

  private commitTx(req: ResolutionCommit): ResolutionResult {
    if (req.fromStates.length === 0) throw new Error("empty_from_states");
    if (req.budget && req.adjudication) throw new Error("budget_or_adjudication");
    const row = this.row(req.invocationId);
    if (req.campaignId !== undefined && row.campaign_id !== req.campaignId) {
      throw new DomainError("cross_campaign_ref", "invocation belongs to another campaign", "denied");
    }
    const facts = this.classify(row);

    // The pre-send CAS is never negotiable: even an auditable review cannot
    // revive a sender that lost its reservation or reached a closed phase.
    if (req.requirePhases && !req.requirePhases.includes(facts.phase)) {
      return this.notCommitted(row, "phase_mismatch", facts.phase, "unchanged");
    }

    const adjudication = req.adjudication;
    if (adjudication) this.validateAdjudication(adjudication);

    if (facts.phase === "legacy_review") {
      // Only an explicit, audited adjudication may leave legacy_review. The
      // old conflicting entries stay in place; a review marker plus event
      // records who decided, on what basis, and with which actual amounts.
      if (adjudication) return this.resolveLegacyReviewTx(row, facts, req, adjudication);
      if (row.budget_phase !== "legacy_review" && facts.conflict) this.markLegacyReview(row, facts.conflict);
      return this.notCommitted(row, "legacy_review", facts.phase, "unchanged");
    }

    const directive = req.budget ?? { action: "keep" as const };
    const targetState = req.preserveState ? row.state : req.toState;
    const terminalTarget = targetState === "completed" || targetState === "failed_known" || targetState === "reconciled";
    let downgradedToStateOnly = false;
    let plan: BudgetPlan;
    if (adjudication) {
      // A closed phase has no money left to move; the adjudication still
      // records the state transition and the audited decision.
      plan = facts.closed ? { ok: true, ops: [], targetPhase: null } : this.planAdjudication(facts.phase, row, adjudication);
    } else if (facts.closed) {
      // P1-1: already_closed blocks money moves, not the terminal settlement
      // of the invocation row. A charging directive on a closed ledger is
      // downgraded to a state-only transition (audited below); beginSend is
      // still stopped earlier by requirePhases.
      if (directive.action !== "keep" && !terminalTarget) {
        return this.notCommitted(row, "already_closed", facts.phase, "unchanged");
      }
      downgradedToStateOnly = directive.action !== "keep";
      plan = { ok: true, ops: [], targetPhase: null };
    } else {
      plan = this.planBudget(facts.phase, directive);
    }
    if (!plan.ok) {
      // A charging directive without a provable reservation is an audit
      // conflict, not something to clamp or guess around.
      this.markLegacyReview(row, plan.reason ?? "budget_unresolved");
      return this.notCommitted(row, plan.reason ?? "budget_unresolved", "legacy_review", "unchanged");
    }

    const extra: Record<string, unknown> = {};
    if (req.error !== undefined) extra.error = req.error;
    if (req.status !== undefined) extra.status = req.status;
    // A state-only downgrade must not overwrite measured usage with a late
    // estimate: the closed ledger's spend and actual_tokens already agree.
    if (!downgradedToStateOnly && req.actualTokens !== undefined) extra.actual_tokens = req.actualTokens;
    if (!downgradedToStateOnly && req.actualCost !== undefined) extra.actual_cost = req.actualCost;
    if (plan.targetPhase !== null) extra.budget_phase = plan.targetPhase;

    const won = this.book.markCas(req.invocationId, req.fromStates, targetState, extra, {
      expectedRevision: row.revision,
      fromPhases: [row.budget_phase],
      keepError: req.preserveError === true,
    });
    if (!won) {
      const current = this.row(req.invocationId);
      return this.notCommitted(current, "cas_conflict", current.budget_phase, "unchanged");
    }

    if (plan.ops.length > 0) this.applyLedgerOps(row, plan.ops);

    if (req.executionId !== undefined) {
      // A real row write: keep one revision bump per logical mutation.
      this.storage.store.db
        .prepare("UPDATE invocations SET external_id = ?, revision = revision + 1, updated_at = ? WHERE id = ?")
        .run(req.executionId, nowIso(), req.invocationId);
    }
    if (req.operation) {
      this.storage.registerOperation(row.campaign_id, req.invocationId, req.operation.executionId, req.operation.state);
      this.storage.updateOperationState(req.operation.executionId, req.operation.state, req.operation.nextPollAt ?? null);
    }
    if (req.releaseLocks) {
      this.storage.releaseResourceLocksForInvocation(row.campaign_id, req.invocationId);
    }
    if (plan.ops.some((op) => op.kind === "final")) {
      const final = plan.ops.filter((op) => op.kind === "final").at(-1)!;
      this.appendEvent(row, {
        type: "invocation.budget_settled",
        payload: {
          invocation_id: row.id,
          route: `${final.fromPhase}->${final.toPhase}`,
          reserved: final.reserved,
          actual: final.actual,
          source: final.source,
          ...(final.basis ? { basis: truncate(final.basis) } : {}),
          ...(final.actor ? { actor: final.actor } : {}),
        },
        actor: { kind: "adapter", id: "invocation-resolution" },
      });
    }
    if (plan.ops.some((op) => op.kind === "liability")) {
      const liability = plan.ops.find((op) => op.kind === "liability")!;
      this.appendEvent(row, {
        type: "invocation.budget_liability",
        payload: {
          invocation_id: row.id,
          route: `${liability.fromPhase}->${liability.toPhase}`,
          reserved: liability.reserved,
          source: liability.source,
        },
        actor: { kind: "adapter", id: "invocation-resolution" },
      });
    }
    if (downgradedToStateOnly) {
      this.appendEvent(row, {
        type: "invocation.budget_already_closed",
        payload: {
          invocation_id: row.id,
          requested_action: directive.action,
          requested_reserved: directiveReserved(directive) ?? null,
          requested_actual: directiveActual(directive) ?? null,
          target_state: targetState,
          phase: facts.phase,
          note: "terminal state written without a second budget settlement",
        },
        actor: { kind: "adapter", id: "invocation-resolution" },
      });
    }
    if (adjudication) {
      const actual = amountsFrom(adjudication.actual, "actual");
      this.appendEvent(row, {
        type: "invocation.budget_adjudicated",
        payload: {
          invocation_id: row.id,
          verdict: adjudication.verdict,
          actual,
          reserved_intended: {
            calls: row.reserved_calls,
            tokens: row.reserved_tokens,
            cost: row.reserved_cost,
          },
          basis: truncate(adjudication.basis),
          actor: adjudication.actor,
          previous_phase: facts.phase,
          phase: plan.targetPhase ?? facts.phase,
          account_effect: facts.closed ? "none_closed" : plan.ops.length > 0 ? "settled" : "none",
        },
        actor: adjudication.actor,
      });
    }
    for (const event of req.events ?? []) this.appendEvent(row, event);

    const after = this.row(req.invocationId);
    return {
      committed: true,
      state: after.state,
      budget_phase: after.budget_phase,
      revision: after.revision,
      ledger: plan.ops.some((op) => op.kind === "final")
        ? (plan.ops.at(-1)!.finalKind === "reconcile" ? "reconciled" : "settled")
        : plan.ops.some((op) => op.kind === "liability")
          ? "liability"
          : "unchanged",
    };
  }

  private validateAdjudication(adj: BudgetAdjudication): void {
    if (!adj.actor || !adj.actor.id) {
      throw new DomainError("adjudication_actor_required", "budget adjudication requires a trusted actor", "invalid_input");
    }
    if (!String(adj.basis ?? "").trim()) {
      throw new DomainError("adjudication_basis_required", "budget adjudication requires an evidence basis", "invalid_input");
    }
    // An adjudication actual is a complete measurement: all three resources
    // must be explicit non-negative integers. A missing field is an error, not
    // an implicit zero (that shape caused irreversible zero settlements).
    const raw = adj.actual as Record<string, unknown> | undefined;
    for (const key of ["calls", "tokens", "cost"] as const) {
      const value = raw?.[key];
      if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
        throw new DomainError(
          "adjudication_actual_invalid",
          `actual.${key} must be an explicit non-negative integer`,
          "invalid_input",
          { field: key, value: value ?? null },
        );
      }
    }
    amountsFrom(adj.actual, "actual");
  }

  private planAdjudication(phase: BudgetPhase, row: InvocationRow, adj: BudgetAdjudication): BudgetPlan {
    const actual = amountsFrom(adj.actual, "actual");
    const intended: BudgetAmounts = {
      calls: row.reserved_calls,
      tokens: row.reserved_tokens,
      cost: row.reserved_cost,
    };
    const source = `adjudicate.${adj.verdict}`;
    const meta = { basis: adj.basis, actor: adj.actor };
    if (phase === "none") {
      // No reserve entry (the crash window between old prepare and reserve):
      // charge the explicitly adjudicated actual against free/overrun with a
      // zero moved reservation. No money is invented or released.
      return {
        ok: true,
        targetPhase: "settled",
        ops: [
          {
            kind: "final",
            finalKind: "settle",
            reserved: { calls: 0, tokens: 0, cost: 0 },
            actual,
            source,
            fromPhase: "none",
            toPhase: "settled",
            ...meta,
          },
        ],
      };
    }
    if (phase === "reserved") {
      return {
        ok: true,
        targetPhase: "settled",
        ops: [
          {
            kind: "final",
            finalKind: "settle",
            reserved: intended,
            actual,
            source,
            fromPhase: "reserved",
            toPhase: "settled",
            ...meta,
          },
        ],
      };
    }
    return {
      ok: true,
      targetPhase: "reconciled",
      ops: [
        {
          kind: "final",
          finalKind: "reconcile",
          reserved: intended,
          actual,
          source,
          fromPhase: "liability",
          toPhase: "reconciled",
          ...meta,
        },
      ],
    };
  }

  /**
   * Audited exit from legacy_review.
   *
   * - No ledger entry at all: charge the adjudicated actual with a zero moved
   *   reservation (the production crash window after prepare, before reserve).
   * - An attributable reserve/liability bucket still holds money: settle that
   *   bucket at the audited actual. A single clear bucket is required; two
   *   live buckets or a bucket that cannot cover the intended amount keep the
   *   row in legacy_review with an explicit reason.
   * - No attributable bucket is left: recorded_only. The account is not moved
   *   because historic terminal entries may already have consumed it.
   *
   * A review marker records actor/basis/actual and supersedes the conflict for
   * classification; old entries remain as the audit trail.
   */
  private resolveLegacyReviewTx(
    row: InvocationRow,
    facts: LedgerFacts,
    req: ResolutionCommit,
    adj: BudgetAdjudication,
  ): ResolutionResult {
    const actual = amountsFrom(adj.actual, "actual");
    const intended: BudgetAmounts = {
      calls: row.reserved_calls,
      tokens: row.reserved_tokens,
      cost: row.reserved_cost,
    };
    const accountBefore = this.account(row.campaign_id);
    const bucketState = (bucket: "reserved" | "liability"): "none" | "enough" | "shortfall" => {
      if (isZero(intended)) return "none";
      let positive = false;
      let enough = true;
      for (const r of RESOURCES) {
        const need = intended[r];
        const have = accountBefore[r][bucket];
        if (need > 0 && have > 0) positive = true;
        if (have < need) enough = false;
      }
      if (!positive) return "none";
      return enough ? "enough" : "shortfall";
    };
    let openPlan: BudgetPlan | null = null;
    if (facts.reserve || facts.liability) {
      const states: { bucket: "reserved" | "liability"; state: "none" | "enough" | "shortfall" }[] = [];
      if (facts.reserve) states.push({ bucket: "reserved", state: bucketState("reserved") });
      if (facts.liability) states.push({ bucket: "liability", state: bucketState("liability") });
      const active = states.filter((s) => s.state !== "none");
      if (active.length > 1) {
        // Both buckets still hold attributable money (or neither is
        // provably exhausted): recorded_only would allow close while leaving
        // an unconsumed bucket behind. Keep the row in legacy_review.
        return this.notCommitted(row, "legacy_review_ambiguous_buckets", "legacy_review", "unchanged");
      }
      if (active.length === 1) {
        const only = active[0]!;
        if (only.state === "shortfall") {
          return this.notCommitted(row, `legacy_review_bucket_shortfall:${only.bucket}`, "legacy_review", "unchanged");
        }
        openPlan = this.planAdjudication(only.bucket, row, adj);
      }
      // active.length === 0: no attributable bucket left; recorded_only is safe.
    } else if (facts.finals.length === 0) {
      // The production crash window: prepare happened, no ledger entry was
      // ever written, but the recovery path parked the row in legacy_review.
      // Charge the audited actual with a zero moved reservation (free/overrun).
      openPlan = this.planAdjudication("none", row, adj);
    }
    const resolvedPhase: BudgetPhase = openPlan?.targetPhase ?? "reconciled";
    const effectiveToState = req.preserveState ? row.state : req.toState;
    const extra: Record<string, unknown> = { budget_phase: resolvedPhase };
    if (req.error !== undefined) extra.error = req.error;
    if (req.status !== undefined) extra.status = req.status;
    if (req.actualTokens !== undefined) extra.actual_tokens = req.actualTokens;
    if (req.actualCost !== undefined) extra.actual_cost = req.actualCost;
    const won = this.book.markCas(req.invocationId, req.fromStates, effectiveToState, extra, {
      expectedRevision: row.revision,
      fromPhases: [row.budget_phase],
      keepError: req.preserveError === true,
    });
    if (!won) {
      const current = this.row(req.invocationId);
      return this.notCommitted(current, "cas_conflict", current.budget_phase, "unchanged");
    }
    if (openPlan && openPlan.ops.length > 0) this.applyLedgerOps(row, openPlan.ops);
    const accountAfter = this.account(row.campaign_id);
    const accountEffect = openPlan && openPlan.ops.length > 0 ? "settled" : "recorded_only";
    this.insertEntry(row.campaign_id, row.id, `inv:${row.id}:review`, "review_resolution", 0, {
      source: `adjudicate.${adj.verdict}`,
      from_phase: facts.storedPhase,
      to_phase: resolvedPhase,
      resolved_phase: resolvedPhase,
      previous_phase: facts.storedPhase,
      conflict: facts.conflict,
      actor: adj.actor,
      basis: truncate(adj.basis),
      actual,
      reserved_intended: intended,
      account_effect: accountEffect,
      resources: this.detailResources(accountBefore, accountAfter),
    });
    const final = openPlan?.ops.filter((op) => op.kind === "final").at(-1);
    if (final) {
      this.appendEvent(row, {
        type: "invocation.budget_settled",
        payload: {
          invocation_id: row.id,
          route: `${final.fromPhase}->${final.toPhase}`,
          reserved: final.reserved,
          actual: final.actual,
          source: final.source,
          basis: truncate(adj.basis),
          actor: adj.actor,
        },
        actor: { kind: "adapter", id: "invocation-resolution" },
      });
    }
    if (req.executionId !== undefined) {
      this.storage.store.db
        .prepare("UPDATE invocations SET external_id = ?, revision = revision + 1, updated_at = ? WHERE id = ?")
        .run(req.executionId, nowIso(), req.invocationId);
    }
    if (req.operation) {
      this.storage.registerOperation(row.campaign_id, req.invocationId, req.operation.executionId, req.operation.state);
      this.storage.updateOperationState(req.operation.executionId, req.operation.state, req.operation.nextPollAt ?? null);
    }
    if (req.releaseLocks) this.storage.releaseResourceLocksForInvocation(row.campaign_id, req.invocationId);
    this.appendEvent(row, {
      type: "invocation.budget_review_resolved",
      payload: {
        invocation_id: row.id,
        verdict: adj.verdict,
        actual,
        reserved_intended: intended,
        basis: truncate(adj.basis),
        actor: adj.actor,
        previous_phase: facts.storedPhase,
        conflict: facts.conflict,
        account_effect: accountEffect,
        resolved_phase: resolvedPhase,
      },
      actor: adj.actor,
    });
    for (const event of req.events ?? []) this.appendEvent(row, event);
    const after = this.row(req.invocationId);
    return {
      committed: true,
      state: after.state,
      budget_phase: after.budget_phase,
      revision: after.revision,
      ledger: final ? (final.finalKind === "reconcile" ? "reconciled" : "settled") : "unchanged",
    };
  }

  private planBudget(phase: BudgetPhase, directive: BudgetDirective): BudgetPlan {
    if (directive.action === "keep") return { ok: true, ops: [], targetPhase: null };
    if (directive.action === "liability") {
      const reserved = amountsFrom(directive.reserved, "reserved");
      if (phase === "none") return { ok: true, ops: [], targetPhase: null };
      if (phase === "liability") return { ok: true, ops: [], targetPhase: null };
      return {
        ok: true,
        ops: [
          {
            kind: "liability",
            reserved,
            actual: { calls: 0, tokens: 0, cost: 0 },
            source: directive.source,
            fromPhase: "reserved",
            toPhase: "liability",
          },
        ],
        targetPhase: "liability",
      };
    }
    const reserved = amountsFrom(directive.reserved, "reserved");
    const actual = amountsFrom(directive.actual, "actual");
    if (phase === "none") {
      if (isZero(reserved) && isZero(actual)) return { ok: true, ops: [], targetPhase: null };
      return { ok: false, reason: "budget_unreserved", ops: [], targetPhase: null };
    }
    if (phase === "reserved") {
      if (directive.action === "reconcile") {
        return {
          ok: true,
          ops: [
            {
              kind: "liability",
              reserved,
              actual: { calls: 0, tokens: 0, cost: 0 },
              source: directive.source,
              fromPhase: "reserved",
              toPhase: "liability",
            },
            {
              kind: "final",
              finalKind: "reconcile",
              reserved,
              actual,
              source: directive.source,
              fromPhase: "liability",
              toPhase: "reconciled",
            },
          ],
          targetPhase: "reconciled",
        };
      }
      return {
        ok: true,
        ops: [
          {
            kind: "final",
            finalKind: "settle",
            reserved,
            actual,
            source: directive.source,
            fromPhase: "reserved",
            toPhase: "settled",
          },
        ],
        targetPhase: "settled",
      };
    }
    // liability -> one final reconcile, at actual usage or the reserve estimate.
    return {
      ok: true,
      ops: [
        {
          kind: "final",
          finalKind: "reconcile",
          reserved,
          actual,
          source: directive.source,
          fromPhase: "liability",
          toPhase: "reconciled",
        },
      ],
      targetPhase: "reconciled",
    };
  }

  private applyLedgerOps(row: InvocationRow, ops: readonly PlannedOp[]): void {
    for (const op of ops) {
      const before = this.account(row.campaign_id);
      const after = cloneAccount(before);
      for (const r of RESOURCES) {
        const moved = op.reserved[r];
        const actual = op.actual[r];
        const cur = after[r];
        if (op.kind === "liability") {
          if (cur.reserved < moved) {
            throw new BudgetLedgerConflict(`reserved_insufficient:${r}:${cur.reserved}<${moved}`);
          }
          cur.reserved -= moved;
          cur.liability += moved;
          continue;
        }
        const bucket = op.finalKind === "settle" ? "reserved" : "liability";
        const have = bucket === "reserved" ? cur.reserved : cur.liability;
        if (have < moved) {
          throw new BudgetLedgerConflict(`${bucket}_insufficient:${r}:${have}<${moved}`);
        }
        if (bucket === "reserved") cur.reserved -= moved;
        else cur.liability -= moved;
        cur.spent += actual;
        if (before[r].total === 0) {
          // Unmetered: spent/reserved stay visible, free never goes negative
          // and no overrun is invented for a resource without a cap.
          continue;
        }
        if (actual <= moved) {
          cur.free += moved - actual;
        } else {
          // Existing overrun semantics: free budget absorbs the excess first,
          // anything left is recorded as overrun. No Math.max clamping.
          let extra = actual - moved;
          if (cur.free >= extra) {
            cur.free -= extra;
            extra = 0;
          } else {
            extra -= cur.free;
            cur.free = 0;
          }
          if (extra > 0) cur.overrun += extra;
        }
      }
      this.writeAccount(row.campaign_id, after);
      const key = op.kind === "liability" ? `inv:${row.id}:liability` : `inv:${row.id}:final`;
      const kind = op.kind === "liability" ? "liability" : op.finalKind!;
      this.insertEntry(row.campaign_id, row.id, key, kind, op.reserved.calls, {
        source: op.source,
        route: `${op.fromPhase}->${op.toPhase}`,
        from_phase: op.fromPhase,
        to_phase: op.toPhase,
        reserved: op.reserved,
        actual: op.kind === "liability" ? null : op.actual,
        ...(op.basis ? { basis: truncate(op.basis) } : {}),
        ...(op.actor ? { actor: op.actor } : {}),
        resources: this.detailResources(before, after),
      });
    }
  }

  private detailResources(before: AccountView, after: AccountView): Record<string, unknown> {
    const detail: Record<string, unknown> = {};
    for (const r of RESOURCES) {
      detail[r] = {
        before: {
          free: before[r].free,
          reserved: before[r].reserved,
          liability: before[r].liability,
          spent: before[r].spent,
          overrun: before[r].overrun,
        },
        after: {
          free: after[r].free,
          reserved: after[r].reserved,
          liability: after[r].liability,
          spent: after[r].spent,
          overrun: after[r].overrun,
        },
      };
    }
    return detail;
  }

  private account(campaignId: string): AccountView {
    const raw = this.storage.store.db.prepare("SELECT * FROM budget_accounts WHERE campaign_id = ?").get(campaignId) as
      | Record<string, unknown>
      | undefined;
    if (!raw) throw new DomainError("budget_missing", "no budget account", "protocol_error");
    const view = {} as AccountView;
    for (const r of RESOURCES) {
      const cols = ACCOUNT_COLUMNS[r];
      view[r] = {
        total: Number(raw[cols.total] ?? 0),
        free: Number(raw[cols.free] ?? 0),
        reserved: Number(raw[cols.reserved] ?? 0),
        liability: Number(raw[cols.liability] ?? 0),
        spent: Number(raw[cols.spent] ?? 0),
        overrun: Number(raw[cols.overrun] ?? 0),
      };
    }
    return view;
  }

  private writeAccount(campaignId: string, view: AccountView): void {
    const sets: string[] = [];
    const params: number[] = [];
    for (const r of RESOURCES) {
      const cols = ACCOUNT_COLUMNS[r];
      sets.push(`${cols.free} = ?`, `${cols.reserved} = ?`, `${cols.liability} = ?`, `${cols.spent} = ?`, `${cols.overrun} = ?`);
      params.push(view[r].free, view[r].reserved, view[r].liability, view[r].spent, view[r].overrun);
    }
    this.storage.store.db
      .prepare(`UPDATE budget_accounts SET ${sets.join(", ")} WHERE campaign_id = ?`)
      .run(...params, campaignId);
  }

  private insertEntry(
    campaignId: string,
    invocationId: string,
    key: string,
    kind: string,
    calls: number,
    details: Record<string, unknown>,
  ): void {
    this.storage.store.db
      .prepare(
        `INSERT INTO budget_entries(id, campaign_id, idempotency_key, kind, amount, resource, invocation_id, created_at, details_json)
         VALUES (?, ?, ?, ?, ?, 'mixed', ?, ?, ?)`,
      )
      .run(
        `bgt_${key}`,
        campaignId,
        key,
        kind,
        calls,
        invocationId,
        nowIso(),
        JSON.stringify({ invocation_id: invocationId, recorded_at: nowIso(), ...details }),
      );
  }

  private row(id: string): InvocationRow {
    const raw = this.storage.store.db.prepare("SELECT * FROM invocations WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    if (!raw) throw new Error(`invocation ${id} missing`);
    return {
      id: String(raw.id),
      campaign_id: String(raw.campaign_id),
      run_id: String(raw.run_id ?? ""),
      state: String(raw.state) as InvocationState,
      budget_phase: isBudgetPhase(raw.budget_phase) ? raw.budget_phase : "none",
      revision: Number(raw.revision ?? 0),
      reserved_calls: Number(raw.reserved_calls ?? 0),
      reserved_tokens: Number(raw.reserved_tokens ?? 0),
      reserved_cost: Number(raw.reserved_cost ?? 0),
      error_json: raw.error_json == null ? null : String(raw.error_json),
    };
  }

  private classify(row: InvocationRow): LedgerFacts {
    const id = row.id;
    const reserveKeys = [`inv:${id}:reserve`, id];
    const liabilityKeys = [`inv:${id}:liability`, `liability:${id}`];
    const finalKeys = [`inv:${id}:final`, `settle:${id}`, `reconcile:${id}`, `reconcile:rec:${id}`];
    const reviewKeys = [`inv:${id}:review`];
    const keys = [...reserveKeys, ...liabilityKeys, ...finalKeys, ...reviewKeys];
    const entries = this.storage.store.db
      .prepare(
        `SELECT id, idempotency_key, kind, amount, resource, details_json
         FROM budget_entries WHERE campaign_id = ? AND idempotency_key IN (${keys.map(() => "?").join(",")})`,
      )
      .all(row.campaign_id, ...keys) as unknown as LedgerRow[];
    const reserves = entries.filter((e) => reserveKeys.includes(e.idempotency_key));
    const liabilities = entries.filter((e) => liabilityKeys.includes(e.idempotency_key));
    const finals = entries.filter((e) => finalKeys.includes(e.idempotency_key));
    const reviewEntries = entries.filter((e) => reviewKeys.includes(e.idempotency_key));
    const reserve = reserves[0] ?? null;
    const liability = liabilities[0] ?? null;
    const review = reviewEntries[0] ?? null;
    const finalKinds = finals.map((e) => finalKindOf(e, id));
    let conflict: string | null = null;
    if (reserves.length > 1) conflict = "multiple_reserve_entries";
    else if (liabilities.length > 1) conflict = "multiple_liability_entries";
    else if (finals.length > 1) conflict = "multiple_final_entries";
    else if (liability && finalKinds[0] === "settle") conflict = "liability_and_settle";
    else if (row.budget_phase === "settled" && (liability || (reserve && finals.length === 0))) {
      conflict = reserve && finals.length === 0 ? "settled_row_with_open_reserve" : "settled_row_with_liability";
    } else if (row.budget_phase === "reconciled" && ((liability && finals.length === 0) || (reserve && finals.length === 0))) {
      conflict = "reconciled_row_with_open_entry";
    } else if ((row.budget_phase === "reserved" || row.budget_phase === "liability") && finals.length === 1) {
      conflict = "open_phase_with_final_entry";
    }

    let phase: BudgetPhase;
    if (review) {
      // An explicit, audited review resolution supersedes historical conflict.
      // The conflicting entries stay in the ledger as the audit trail.
      phase = reviewResolvedPhase(review);
    } else if (row.budget_phase === "legacy_review") phase = "legacy_review";
    else if (conflict) phase = "legacy_review";
    else if (finals.length === 1) phase = finalKinds[0] === "settle" ? "settled" : "reconciled";
    else if (liability) phase = "liability";
    else if (reserve) phase = "reserved";
    else phase = row.budget_phase;

    return {
      storedPhase: row.budget_phase,
      phase,
      closed: phase === "settled" || phase === "reconciled",
      conflict: review ? null : conflict,
      reserve,
      liability,
      finals,
      review,
    };
  }

  private notCommitted(
    row: InvocationRow,
    reason: string,
    phase: BudgetPhase,
    ledger: ResolutionResult["ledger"],
  ): ResolutionResult {
    return {
      committed: false,
      reason,
      state: row.state,
      budget_phase: phase,
      revision: row.revision,
      ledger,
    };
  }

  /** A conflict is one-way into legacy_review; it never rewrites state or money. */
  private markLegacyReview(row: InvocationRow, reason: string): void {
    this.storage.store.transaction(() => {
      const current = this.row(row.id);
      // Never downgrade a row another process just settled/reconciled, nor a
      // row that already carries an audited review resolution.
      if (current.budget_phase !== "none" && current.budget_phase !== "reserved" && current.budget_phase !== "liability") {
        return;
      }
      this.storage.store.db
        .prepare("UPDATE invocations SET budget_phase = 'legacy_review', updated_at = ? WHERE id = ? AND budget_phase = ?")
        .run(nowIso(), row.id, current.budget_phase);
      this.appendEvent(current, {
        type: "invocation.budget_conflict",
        payload: { invocation_id: row.id, previous_phase: current.budget_phase, reason },
        actor: { kind: "adapter", id: "invocation-resolution" },
      });
    });
  }

  private appendEvent(row: InvocationRow, event: ResolutionEvent): void {
    if (event.type === "invocation.uncertain" && event.dedupe) {
      const last = this.storage.store.db
        .prepare(
          "SELECT payload_json FROM events WHERE campaign_id = ? AND entity_id = ? AND type = 'invocation.uncertain' ORDER BY seq DESC LIMIT 1",
        )
        .get(row.campaign_id, event.entityId ?? row.id) as { payload_json: string } | undefined;
      if (last) {
        try {
          const prev = JSON.parse(last.payload_json) as { outcome?: string };
          if (
            prev.outcome === event.dedupe.outcome &&
            (event.dedupe.outcome === "unqueryable" || event.dedupe.evidenceRef === null)
          ) {
            return;
          }
        } catch {
          // unparseable history: record the new evidence
        }
      }
    }
    this.storage.appendEvent(
      row.campaign_id,
      event.type,
      event.payload,
      event.actor ?? { kind: "adapter", id: "gateway" },
      event.entityId ?? row.id,
    );
  }
}
