/**
 * C16: read-only legacy lifecycle audit.
 *
 * `auditCampaign` only issues SELECTs. It never inserts, updates or deletes a
 * business row, never opens a write transaction and never resolves
 * legacy_review. The report is the input to a human/audited decision; the
 * only write path for an adjudication stays `reconcile --verdict ... --basis ...`
 * (InvocationResolution).
 *
 * "Read-only" is a business-table guarantee, not a claim of zero filesystem
 * side effects: SQLite may create or update the -wal/-shm side files even on a
 * readOnly connection. The data directory must therefore be writable; on
 * read-only media use an offline copy.
 *
 * The audit deliberately duplicates the ledger-key classification instead of
 * calling InvocationResolution.classify: a v6 database has no `budget_phase`
 * column, and the audit must still be able to explain the old keys without
 * running the v7 migration. The classification rules mirror
 * src/storage/db.ts (migrateToV7) and src/gateway/invocation-resolution.ts.
 */
import { DatabaseSync } from "node:sqlite";
import { DomainError } from "../domain/errors.ts";
import type { BudgetPhase } from "../domain/types.ts";
import { isBudgetPhase } from "../domain/types.ts";
import { LATEST_SCHEMA_VERSION, nowIso } from "../storage/db.ts";

export const AUDIT_REPORT_VERSION = 1;

export type AuditSeverity = "error" | "warning" | "info";
export type BudgetResource = "calls" | "tokens" | "cost";

export const AUDIT_RESOURCES: readonly BudgetResource[] = ["calls", "tokens", "cost"];

export interface BudgetAmounts {
  calls: number;
  tokens: number;
  cost: number;
}

export interface AuditIssue {
  code: string;
  severity: AuditSeverity;
  entity_type: "campaign" | "invocation" | "operation" | "budget" | "run" | "resource_lock";
  entity_id: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface ResourceAudit {
  total: number;
  free: number;
  reserved: number;
  liability: number;
  spent: number;
  overrun: number;
  metered: boolean;
  negative: string[];
  /** Unmetered resources only: buckets that still hold a balance. */
  residual_buckets: string[];
  conservation: {
    applicable: boolean;
    expected: number;
    observed: number;
    delta: number;
    ok: boolean;
  };
}

export interface InvocationReviewAudit {
  valid: boolean;
  invalid_reason: string | null;
  resolved_phase: string | null;
  account_effect: string | null;
  actor: string | null;
  basis: string | null;
  recorded_only: boolean;
}

export interface InvocationAudit {
  id: string;
  kind: string;
  state: string;
  stored_phase: string;
  phase: string;
  revision: number;
  conflict: string | null;
  effective_conflict: string | null;
  entries: {
    reserve: number;
    liability: number;
    settle: number;
    reconcile: number;
    final: number;
    review: number;
  };
  reserved: BudgetAmounts;
  actual: { tokens: number; cost: number };
  execution: {
    handle: string | null;
    external_id: string | null;
    effect_class: string | null;
  };
  event_count: number;
  review: InvocationReviewAudit | null;
}

export interface LifecycleAuditReport {
  report_version: number;
  campaign_id: string;
  campaign_state: string;
  generated_at: string;
  read_only: true;
  /**
   * Explicit scope of the read-only claim. This is deliberately not "no file
   * writes": WAL side files can still be touched.
   */
  read_only_scope: string;
  schema_version: number;
  ok: boolean;
  summary: {
    errors: number;
    warnings: number;
    infos: number;
    issue_count: number;
    invocation_count: number;
    operation_count: number;
    resource_lock_count: number;
    budget_entry_count: number;
    legacy_review_count: number;
    recorded_only_count: number;
    review_marker_invalid_count: number;
    unresolved_invocation_count: number;
    missing_source_entry_count: number;
    /** Submitted without an acceptance receipt (requested-only is separate). */
    missing_finish_receipt_count: number;
    finish_submitted_without_receipt_count: number;
    finish_requested_without_receipt_count: number;
    missing_container_identity_count: number;
    missing_execution_identity_count: number;
    unknown_effect_lock_count: number;
  };
  budget: {
    account_found: boolean;
    resources: Record<BudgetResource, ResourceAudit>;
    aggregate: {
      account_reserved: BudgetAmounts;
      invocation_reserved: BudgetAmounts;
      legacy_reserved: BudgetAmounts;
      account_liability: BudgetAmounts;
      invocation_liability: BudgetAmounts;
      legacy_liability: BudgetAmounts;
      /** Certain (non-legacy) delta. Kept as the historical field name. */
      delta_reserved: BudgetAmounts;
      delta_liability: BudgetAmounts;
      certain_delta_reserved: BudgetAmounts;
      certain_delta_liability: BudgetAmounts;
      certain_delta_total: BudgetAmounts;
      /**
       * Portion of the difference that legacy_review exposure can explain.
       * It is not a proven mismatch and must not be reported as one.
       */
      ambiguous_delta_reserved: BudgetAmounts;
      ambiguous_delta_liability: BudgetAmounts;
      ambiguous_delta_total: BudgetAmounts;
      consistent: boolean;
      legacy_review_ambiguous: boolean;
    };
    entries: {
      total: number;
      missing_details: number;
      missing_source: number;
      unattributed: number;
      settle_count: number;
      reconcile_count: number;
    };
    unresolved: { invocation_id: string; state: string; phase: string; reserved: BudgetAmounts }[];
    recorded_only: string[];
  };
  invocations: InvocationAudit[];
  issues: AuditIssue[];
  limitations: string[];
}

interface EntryRow {
  id: string;
  idempotency_key: string;
  kind: string;
  amount: number;
  resource: string;
  invocation_id: string | null;
  details_json: string | null;
}

type FinalKind = "settle" | "reconcile";
type EntrySlot = "reserve" | "liability" | "final" | "review" | "other";

interface ClassifiedEntry extends EntryRow {
  slot: EntrySlot;
  final_kind: FinalKind | null;
}

interface InvocationRow {
  id: string;
  campaign_id: string;
  kind: string;
  state: string;
  stored_phase: BudgetPhase;
  revision: number;
  reserved_calls: number;
  reserved_tokens: number;
  reserved_cost: number;
  actual_tokens: number;
  actual_cost: number;
  execution_handle: string | null;
  external_id: string | null;
  effect_class: string | null;
}

interface BudgetAccountRow {
  total_cost_micro: number;
  free_cost: number;
  reserved_cost: number;
  liability_cost: number;
  spent_cost: number;
  overrun_cost: number;
  total_tokens: number;
  free_tokens: number;
  reserved_tokens: number;
  liability_tokens: number;
  spent_tokens: number;
  overrun_tokens: number;
  total_calls: number;
  free_calls: number;
  reserved_calls: number;
  liability_calls: number;
  spent_calls: number;
  overrun_calls: number;
}

interface OperationRow {
  execution_id: string;
  invocation_id: string | null;
  state: string;
  next_poll_at: string | null;
  created_at: string;
}

interface ResourceLockRow {
  lock_key: string;
  campaign_id: string;
  invocation_id: string | null;
  effect_known: number;
  created_at: string;
}

interface RunRow {
  id: string;
  state: string;
  finish_requested: number;
  finish_submission_id: string | null;
  finish_submitted_at: string | null;
  finish_acceptance_json: string | null;
}

const COLUMNS: Record<BudgetResource, { total: string; free: string; reserved: string; liability: string; spent: string; overrun: string }> = {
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

const TERMINAL_STATES = new Set(["completed", "failed_known", "reconciled"]);
const ACTIVE_STATES = new Set(["dispatching", "running", "uncertain"]);
const EXTERNAL_EFFECTS = new Set(["external_write", "unknown"]);

function number(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function zeroAmounts(): BudgetAmounts {
  return { calls: 0, tokens: 0, cost: 0 };
}

function addAmounts(target: BudgetAmounts, amount: BudgetAmounts): void {
  target.calls += amount.calls;
  target.tokens += amount.tokens;
  target.cost += amount.cost;
}

function amountsEqualZero(a: BudgetAmounts): boolean {
  return a.calls === 0 && a.tokens === 0 && a.cost === 0;
}

/**
 * Split an account-vs-open-invocation difference into
 * - certain: cannot be explained by legacy_review exposure;
 * - ambiguous: within the range a legacy_review bucket could occupy.
 * An ambiguous amount is never reported as a proven mismatch.
 */
function splitAggregateDelta(
  accountReserved: BudgetAmounts,
  accountLiability: BudgetAmounts,
  pendingReserved: BudgetAmounts,
  pendingLiability: BudgetAmounts,
  legacyExposure: BudgetAmounts,
): {
  certainReserved: BudgetAmounts;
  ambiguousReserved: BudgetAmounts;
  certainLiability: BudgetAmounts;
  ambiguousLiability: BudgetAmounts;
} {
  const certainReserved = zeroAmounts();
  const ambiguousReserved = zeroAmounts();
  const certainLiability = zeroAmounts();
  const ambiguousLiability = zeroAmounts();
  for (const resource of AUDIT_RESOURCES) {
    const unexplainedReserved = accountReserved[resource] - pendingReserved[resource];
    const unexplainedLiability = accountLiability[resource] - pendingLiability[resource];
    const positiveReserved = Math.max(0, unexplainedReserved);
    const positiveLiability = Math.max(0, unexplainedLiability);
    // One legacy_review amount can sit in only one bucket. Cap the total
    // ambiguous part at that exposure instead of granting it to both buckets.
    const ambiguousTotal = Math.min(
      positiveReserved + positiveLiability,
      Math.max(0, legacyExposure[resource]),
    );
    const ambiguousPartReserved = Math.min(positiveReserved, ambiguousTotal);
    const ambiguousPartLiability = Math.min(positiveLiability, ambiguousTotal - ambiguousPartReserved);
    ambiguousReserved[resource] = ambiguousPartReserved;
    ambiguousLiability[resource] = ambiguousPartLiability;
    certainReserved[resource] = unexplainedReserved - ambiguousPartReserved;
    certainLiability[resource] = unexplainedLiability - ambiguousPartLiability;
  }
  return { certainReserved, ambiguousReserved, certainLiability, ambiguousLiability };
}

function detailsOf(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function columnsOf(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name?: unknown }[];
  return new Set(rows.map((r) => String(r.name ?? "")));
}

function schemaVersionOf(db: DatabaseSync): number {
  try {
    const row = db.prepare("SELECT MAX(version) AS version FROM schema_migrations").get() as
      | { version?: unknown }
      | undefined;
    return number(row?.version);
  } catch {
    return 0;
  }
}

interface ReviewResolution {
  phase: BudgetPhase;
  account_effect: string;
  actor: string;
  basis: string;
  recorded_only: boolean;
}

interface ReviewInspection {
  resolution: ReviewResolution | null;
  invalid: string | null;
}

/**
 * A review marker only closes a historical conflict when it carries a complete
 * audited decision. A missing/corrupt marker must fall back to the underlying
 * conflict, never to an invented "reconciled" phase.
 */
function inspectReview(entry: EntryRow | null): ReviewInspection {
  if (!entry) return { resolution: null, invalid: null };
  const details = detailsOf(entry.details_json);
  if (!details) return { resolution: null, invalid: "details_missing_or_unparseable" };
  const invalid: string[] = [];
  const rawPhase = details.resolved_phase;
  if (rawPhase !== "settled" && rawPhase !== "reconciled") invalid.push("resolved_phase_missing_or_invalid");
  if (typeof details.source !== "string" || details.source.trim() === "") invalid.push("source_missing");
  const accountEffect = typeof details.account_effect === "string" ? details.account_effect : null;
  if (accountEffect !== "settled" && accountEffect !== "recorded_only") {
    invalid.push("account_effect_missing_or_invalid");
  }
  const basis = typeof details.basis === "string" ? details.basis.trim() : "";
  if (basis === "") invalid.push("basis_missing");
  const rawActor = details.actor && typeof details.actor === "object" ? (details.actor as Record<string, unknown>) : null;
  const actor = rawActor && typeof rawActor.id === "string" && rawActor.id.trim() !== "" ? rawActor.id : null;
  if (!actor) invalid.push("actor_missing");
  if (invalid.length > 0 || accountEffect === null || actor === null) {
    return { resolution: null, invalid: invalid.join(",") || "invalid" };
  }
  const phase: BudgetPhase = rawPhase === "settled" ? "settled" : "reconciled";
  return {
    resolution: {
      phase,
      account_effect: accountEffect,
      actor,
      basis,
      recorded_only: accountEffect === "recorded_only",
    },
    invalid: null,
  };
}

function finalKindOf(entry: ClassifiedEntry): FinalKind | null {
  if (entry.slot !== "final") return null;
  if (entry.idempotency_key.endsWith(":final")) return entry.kind === "reconcile" ? "reconcile" : "settle";
  if (entry.idempotency_key.startsWith("settle:")) return "settle";
  return "reconcile";
}

function invocationIdOf(entry: EntryRow, known: Set<string>): string | null {
  const key = String(entry.idempotency_key);
  const candidates: [string, number][] = [
    ["inv:", 4],
    ["settle:", 7],
    ["reconcile:rec:", 14],
    ["reconcile:", 10],
    ["liability:", 10],
  ];
  for (const [prefix, cut] of candidates) {
    if (!key.startsWith(prefix)) continue;
    const rest = key.slice(cut);
    const id = rest.split(":")[0] ?? "";
    if (known.has(id)) return id;
    if (prefix.startsWith("inv:") && known.has(id)) return id;
  }
  if (known.has(key)) return key;
  if (entry.invocation_id && known.has(String(entry.invocation_id))) return String(entry.invocation_id);
  return null;
}

function slotOf(entry: EntryRow, invocationId: string): EntrySlot {
  const key = String(entry.idempotency_key);
  if (key === `inv:${invocationId}:reserve` || key === invocationId) return "reserve";
  if (key === `inv:${invocationId}:liability` || key === `liability:${invocationId}`) return "liability";
  if (
    key === `inv:${invocationId}:final` ||
    key === `settle:${invocationId}` ||
    key === `reconcile:${invocationId}` ||
    key === `reconcile:rec:${invocationId}`
  ) {
    return "final";
  }
  if (key === `inv:${invocationId}:review`) return "review";
  return "other";
}

interface InvocationLedgerFacts {
  entries: ClassifiedEntry[];
  reserve: ClassifiedEntry[];
  liability: ClassifiedEntry[];
  finals: ClassifiedEntry[];
  reviews: ClassifiedEntry[];
  final_kinds: FinalKind[];
  conflict: string | null;
  phase: BudgetPhase;
  review: ClassifiedEntry | null;
  review_resolution: ReviewResolution | null;
  review_invalid: string | null;
}

function classifyInvocation(row: InvocationRow, entries: ClassifiedEntry[]): InvocationLedgerFacts {
  const reserve = entries.filter((e) => e.slot === "reserve");
  const liability = entries.filter((e) => e.slot === "liability");
  const finals = entries.filter((e) => e.slot === "final");
  const reviews = entries.filter((e) => e.slot === "review");
  const finalKinds = finals.map((e) => finalKindOf(e) ?? "settle");
  const reservePresent = reserve.length > 0;
  const liabilityPresent = liability.length > 0;

  let conflict: string | null = null;
  if (reserve.length > 1) conflict = "multiple_reserve_entries";
  else if (liability.length > 1) conflict = "multiple_liability_entries";
  else if (finals.length > 1) conflict = "multiple_final_entries";
  else if (liabilityPresent && finalKinds[0] === "settle") conflict = "liability_and_settle";
  else if (row.stored_phase === "settled" && (liabilityPresent || (reservePresent && finals.length === 0))) {
    conflict = reservePresent && finals.length === 0 ? "settled_row_with_open_reserve" : "settled_row_with_liability";
  } else if (row.stored_phase === "reconciled" && ((liabilityPresent && finals.length === 0) || (reservePresent && finals.length === 0))) {
    conflict = "reconciled_row_with_open_entry";
  } else if ((row.stored_phase === "reserved" || row.stored_phase === "liability") && finals.length === 1) {
    conflict = "open_phase_with_final_entry";
  } else if (row.stored_phase === "settled" && finals.length === 0) {
    conflict = "settled_row_without_final_entry";
  } else if (row.stored_phase === "reconciled" && finals.length === 0) {
    conflict = "reconciled_row_without_final_entry";
  } else if (row.stored_phase === "reserved" && !reservePresent) {
    conflict = "reserved_row_without_reserve_entry";
  } else if (row.stored_phase === "liability" && !liabilityPresent) {
    conflict = "liability_row_without_liability_entry";
  }

  const review = reviews[0] ?? null;
  const reviewInspection = inspectReview(review);
  const reviewResolution = reviewInspection.resolution;
  let phase: BudgetPhase;
  if (reviewResolution) phase = reviewResolution.phase;
  else if (row.stored_phase === "legacy_review") phase = "legacy_review";
  else if (conflict) phase = "legacy_review";
  else if (finals.length === 1) phase = finalKinds[0] === "reconcile" ? "reconciled" : "settled";
  else if (liabilityPresent) phase = "liability";
  else if (reservePresent) phase = "reserved";
  else phase = row.stored_phase;

  return {
    entries,
    reserve,
    liability,
    finals,
    reviews,
    final_kinds: finalKinds,
    conflict,
    phase,
    review,
    review_resolution: reviewResolution,
    review_invalid: reviewInspection.invalid,
  };
}

function readAccount(db: DatabaseSync, campaignId: string): BudgetAccountRow | null {
  const row = db.prepare("SELECT * FROM budget_accounts WHERE campaign_id = ?").get(campaignId) as
    | Record<string, unknown>
    | undefined;
  return row ? (row as unknown as BudgetAccountRow) : null;
}

function resourceAudit(account: BudgetAccountRow | null, resource: BudgetResource): ResourceAudit {
  const cols = COLUMNS[resource];
  const total = account ? number(account[cols.total as keyof BudgetAccountRow]) : 0;
  const free = account ? number(account[cols.free as keyof BudgetAccountRow]) : 0;
  const reserved = account ? number(account[cols.reserved as keyof BudgetAccountRow]) : 0;
  const liability = account ? number(account[cols.liability as keyof BudgetAccountRow]) : 0;
  const spent = account ? number(account[cols.spent as keyof BudgetAccountRow]) : 0;
  const overrun = account ? number(account[cols.overrun as keyof BudgetAccountRow]) : 0;
  const negative: string[] = [];
  for (const [name, value] of Object.entries({ total, free, reserved, liability, spent, overrun })) {
    if (value < 0) negative.push(name);
  }
  const metered = total > 0;
  const residualBuckets: string[] = [];
  if (!metered) {
    if (reserved !== 0) residualBuckets.push("reserved");
    if (liability !== 0) residualBuckets.push("liability");
  }
  const expected = total + overrun;
  const observed = free + reserved + liability + spent;
  return {
    total,
    free,
    reserved,
    liability,
    spent,
    overrun,
    metered,
    negative,
    residual_buckets: residualBuckets,
    conservation: {
      applicable: metered,
      expected,
      observed,
      delta: observed - expected,
      ok: !metered || observed === expected,
    },
  };
}

function shiftMoney(
  pendingReserved: BudgetAmounts,
  pendingLiability: BudgetAmounts,
  legacyReserved: BudgetAmounts,
  legacyLiability: BudgetAmounts,
  row: InvocationRow,
  phase: BudgetPhase,
): void {
  const intended: BudgetAmounts = {
    calls: row.reserved_calls,
    tokens: row.reserved_tokens,
    cost: row.reserved_cost,
  };
  if (phase === "reserved") addAmounts(pendingReserved, intended);
  else if (phase === "liability") addAmounts(pendingLiability, intended);
  else if (phase === "legacy_review") {
    // The old row does not prove whether the bucket sits in reserved or
    // liability; count it separately and never pretend the split is known.
    addAmounts(legacyReserved, intended);
    addAmounts(legacyLiability, intended);
  }
}

const REQUIRED_AUDIT_TABLES = [
  "campaigns",
  "invocations",
  "budget_accounts",
  "budget_entries",
  "operations",
  "resource_locks",
  "task_runs",
  "events",
] as const;

/**
 * Open a database for audit. readOnly prevents business-table writes; it does
 * not guarantee zero filesystem side effects (WAL may create/update -wal/-shm).
 * Empty, corrupt or non-RioNext files become one actionable error instead of a
 * raw SQLite exception.
 */
export function openAuditDatabase(path: string): DatabaseSync {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path, { readOnly: true, enableForeignKeyConstraints: true });
  } catch (err) {
    throw new DomainError(
      "audit_database_unreadable",
      `cannot open audit database ${path}: ${err instanceof Error ? err.message : String(err)}. ` +
        "Check --data-dir; the data directory must be writable for WAL side files. On read-only media use an offline copy.",
      "invalid_input",
      { db_path: path },
    );
  }
  try {
    for (const table of REQUIRED_AUDIT_TABLES) {
      const found = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
      if (!found) {
        throw new Error(`missing table ${table}`);
      }
    }
    // Force a real page read so a corrupt file fails here with a clear code.
    db.prepare("SELECT COUNT(*) AS c FROM campaigns").get();
  } catch (err) {
    try {
      db.close();
    } catch {
      // keep the original error
    }
    throw new DomainError(
      "audit_database_unreadable",
      `audit database ${path} is empty, corrupt or not a RioNext database: ` +
        `${err instanceof Error ? err.message : String(err)}. ` +
        "Check --data-dir; the data directory must be writable for WAL side files, so use an offline copy on read-only media.",
      "invalid_input",
      { db_path: path },
    );
  }
  return db;
}

/** Read-only campaign list for CLI id resolution. */
export function listAuditCampaigns(db: DatabaseSync): { id: string; state: string }[] {
  const rows = db.prepare("SELECT id, state FROM campaigns ORDER BY updated_at DESC").all() as {
    id: string;
    state: string;
  }[];
  return rows.map((r) => ({ id: String(r.id), state: String(r.state) }));
}

/**
 * The one read-only audit entry point. All queries are SELECTs; there is no
 * transaction and no mutation even on legacy v6 databases (missing v7 columns
 * are treated as defaults, not migrated).
 */
export function auditCampaign(db: DatabaseSync, campaignId: string): LifecycleAuditReport {
  const campaign = db.prepare("SELECT id, state FROM campaigns WHERE id = ?").get(campaignId) as
    | { id?: unknown; state?: unknown }
    | undefined;
  if (!campaign) {
    throw new DomainError("campaign_not_found", `campaign ${campaignId} not found`, "invalid_input", { campaign_id: campaignId });
  }
  const schemaVersion = schemaVersionOf(db);
  const issues: AuditIssue[] = [];
  const addIssue = (
    code: string,
    severity: AuditSeverity,
    entityType: AuditIssue["entity_type"],
    entityId: string,
    message: string,
    details?: Record<string, unknown>,
  ): void => {
    issues.push({
      code,
      severity,
      entity_type: entityType,
      entity_id: entityId,
      message,
      ...(details ? { details } : {}),
    });
  };

  if (schemaVersion > LATEST_SCHEMA_VERSION) {
    addIssue(
      "schema_newer_than_binary",
      "error",
      "campaign",
      campaignId,
      `database is v${schemaVersion}, this binary understands up to v${LATEST_SCHEMA_VERSION}`,
      { database_version: schemaVersion, binary_version: LATEST_SCHEMA_VERSION },
    );
  }
  if (schemaVersion < LATEST_SCHEMA_VERSION) {
    addIssue(
      "schema_legacy_read_only",
      "info",
      "campaign",
      campaignId,
      `database is v${schemaVersion}; the audit derives phases from ledger keys and does not migrate`,
      { database_version: schemaVersion, latest_version: LATEST_SCHEMA_VERSION },
    );
  }

  const invCols = columnsOf(db, "invocations");
  const has = (col: string): boolean => invCols.has(col);
  const phaseExpr = has("budget_phase") ? "budget_phase" : "'none' AS budget_phase";
  const revisionExpr = has("revision") ? "revision" : "0 AS revision";
  const handleExpr = has("execution_handle") ? "execution_handle" : "NULL AS execution_handle";
  const invocationRows = db
    .prepare(
      `SELECT id, campaign_id, kind, state, ${phaseExpr}, ${revisionExpr},
              reserved_calls, reserved_tokens, reserved_cost, actual_tokens, actual_cost,
              ${handleExpr}, external_id, effect_class
       FROM invocations WHERE campaign_id = ? ORDER BY created_at, id`,
    )
    .all(campaignId) as Record<string, unknown>[];
  const invalidPhaseRows: { id: string; value: string }[] = [];
  const invocations: InvocationRow[] = invocationRows.map((raw) => {
    const stored = String(raw.budget_phase ?? "none");
    const valid = isBudgetPhase(stored);
    if (!valid) invalidPhaseRows.push({ id: String(raw.id), value: stored });
    return {
      id: String(raw.id),
      campaign_id: String(raw.campaign_id),
      kind: String(raw.kind),
      state: String(raw.state),
      stored_phase: valid ? stored : "none",
      revision: number(raw.revision),
      reserved_calls: number(raw.reserved_calls),
      reserved_tokens: number(raw.reserved_tokens),
      reserved_cost: number(raw.reserved_cost),
      actual_tokens: number(raw.actual_tokens),
      actual_cost: number(raw.actual_cost),
      execution_handle: raw.execution_handle == null ? null : String(raw.execution_handle),
      external_id: raw.external_id == null ? null : String(raw.external_id),
      effect_class: raw.effect_class == null ? null : String(raw.effect_class),
    };
  });
  for (const row of invalidPhaseRows) {
    addIssue("invalid_budget_phase", "warning", "invocation", row.id, `unknown stored budget_phase ${row.value}`);
  }

  const entryCols = columnsOf(db, "budget_entries");
  const detailsExpr = entryCols.has("details_json") ? "details_json" : "NULL AS details_json";
  const entryRows = db
    .prepare(
      `SELECT id, idempotency_key, kind, amount, resource, invocation_id, ${detailsExpr}
       FROM budget_entries WHERE campaign_id = ? ORDER BY created_at, rowid`,
    )
    .all(campaignId) as Record<string, unknown>[];
  const entries: EntryRow[] = entryRows.map((raw) => ({
    id: String(raw.id),
    idempotency_key: String(raw.idempotency_key),
    kind: String(raw.kind),
    amount: number(raw.amount),
    resource: String(raw.resource),
    invocation_id: raw.invocation_id == null ? null : String(raw.invocation_id),
    details_json: raw.details_json == null ? null : String(raw.details_json),
  }));

  const knownIds = new Set(invocations.map((i) => i.id));
  const classified = new Map<string, ClassifiedEntry[]>();
  const unattributed: EntryRow[] = [];
  for (const entry of entries) {
    const invocationId = invocationIdOf(entry, knownIds);
    if (!invocationId) {
      unattributed.push(entry);
      continue;
    }
    const slot = slotOf(entry, invocationId);
    const item: ClassifiedEntry = { ...entry, slot, final_kind: null };
    item.final_kind = finalKindOf(item);
    const list = classified.get(invocationId) ?? [];
    list.push(item);
    classified.set(invocationId, list);
  }

  const eventCounts = new Map<string, number>();
  const eventRows = db
    .prepare("SELECT entity_id, COUNT(*) AS count FROM events WHERE campaign_id = ? AND entity_id IS NOT NULL GROUP BY entity_id")
    .all(campaignId) as { entity_id?: unknown; count?: unknown }[];
  for (const row of eventRows) eventCounts.set(String(row.entity_id ?? ""), number(row.count));
  const reviewEventIds = new Set(
    (
      db
        .prepare(
          "SELECT DISTINCT entity_id FROM events WHERE campaign_id = ? AND type = 'invocation.budget_review_resolved' AND entity_id IS NOT NULL",
        )
        .all(campaignId) as { entity_id?: unknown }[]
    ).map((row) => String(row.entity_id ?? "")),
  );
  const reviewEntryIds = new Set<string>();
  for (const [invocationId, list] of classified) {
    if (list.some((entry) => entry.slot === "review")) reviewEntryIds.add(invocationId);
  }

  const account = readAccount(db, campaignId);
  if (!account) {
    addIssue("budget_account_missing", "error", "budget", campaignId, "campaign has no budget_accounts row");
  }
  const resources = {} as Record<BudgetResource, ResourceAudit>;
  for (const resource of AUDIT_RESOURCES) resources[resource] = resourceAudit(account, resource);

  const entryDetails = { missing_details: 0, missing_source: 0 };
  for (const entry of entries) {
    const details = detailsOf(entry.details_json);
    if (!details) {
      entryDetails.missing_details += 1;
      entryDetails.missing_source += 1;
      continue;
    }
    if (typeof details.source !== "string" || details.source.trim() === "") entryDetails.missing_source += 1;
  }

  const missingContainerIds: string[] = [];
  const missingExecutionIds: string[] = [];
  const pendingReserved = zeroAmounts();
  const pendingLiability = zeroAmounts();
  const legacyReserved = zeroAmounts();
  const legacyLiability = zeroAmounts();
  const unresolved: LifecycleAuditReport["budget"]["unresolved"] = [];
  const recordedOnly: string[] = [];
  const invocationAudits: InvocationAudit[] = [];
  let legacyReviewCount = 0;
  let missingFinishReceiptCount = 0;
  let finishRequestedWithoutReceiptCount = 0;
  let reviewMarkerInvalidCount = 0;

  for (const row of invocations) {
    const facts = classifyInvocation(row, classified.get(row.id) ?? []);
    const reviewDetails = facts.review ? detailsOf(facts.review.details_json) : null;
    const resolution = facts.review_resolution;
    const reviewAudit: InvocationReviewAudit | null = facts.review
      ? {
          valid: resolution !== null,
          invalid_reason: facts.review_invalid,
          resolved_phase: resolution?.phase ?? null,
          account_effect:
            resolution?.account_effect ??
            (typeof reviewDetails?.account_effect === "string" ? reviewDetails.account_effect : null),
          actor:
            resolution?.actor ??
            (reviewDetails?.actor && typeof reviewDetails.actor === "object"
              ? String((reviewDetails.actor as Record<string, unknown>).id ?? "") || null
              : null),
          basis: resolution?.basis ?? (typeof reviewDetails?.basis === "string" ? reviewDetails.basis : null),
          recorded_only: resolution?.recorded_only ?? false,
        }
      : null;

    const events = eventCounts.get(row.id) ?? 0;
    const terminal = TERMINAL_STATES.has(row.state);
    const active = ACTIVE_STATES.has(row.state);

    if (facts.review_invalid) {
      reviewMarkerInvalidCount += 1;
      addIssue(
        "review_marker_invalid",
        "error",
        "invocation",
        row.id,
        `review marker is missing or corrupt (${facts.review_invalid}); it does not resolve the ledger conflict`,
        {
          invalid_reason: facts.review_invalid,
          marker_id: facts.review?.id ?? null,
          conflict: facts.conflict,
          stored_phase: row.stored_phase,
          phase: facts.phase,
        },
      );
    }
    if (facts.conflict) {
      addIssue(
        "invocation_conflicting_ledger",
        resolution ? "warning" : "error",
        "invocation",
        row.id,
        resolution
          ? `historical ledger conflict ${facts.conflict} is superseded by an audited review marker`
          : facts.review_invalid
            ? `conflicting ledger history: ${facts.conflict}; the invalid review marker cannot close it`
            : `conflicting ledger history: ${facts.conflict}`,
        {
          conflict: facts.conflict,
          stored_phase: row.stored_phase,
          phase: facts.phase,
          reserve_entries: facts.reserve.length,
          liability_entries: facts.liability.length,
          final_entries: facts.finals.length,
          final_kinds: facts.final_kinds,
          review_marker_invalid: facts.review_invalid,
        },
      );
    }
    if (has("budget_phase") && row.stored_phase !== "none" && row.stored_phase !== facts.phase && !resolution) {
      addIssue(
        "invocation_phase_mismatch",
        "warning",
        "invocation",
        row.id,
        `stored budget_phase ${row.stored_phase} disagrees with ledger-derived ${facts.phase}`,
        { stored_phase: row.stored_phase, phase: facts.phase },
      );
    }
    if (facts.phase === "legacy_review") {
      legacyReviewCount += 1;
      addIssue(
        "legacy_review_unresolved",
        "error",
        "invocation",
        row.id,
        "legacy_review is terminal until an audited adjudication; the audit never resolves it",
        {
          state: row.state,
          stored_phase: row.stored_phase,
          conflict: facts.conflict,
          review_marker_invalid: facts.review_invalid,
        },
      );
    }
    if (terminal && (facts.phase === "reserved" || facts.phase === "liability")) {
      addIssue(
        "invocation_terminal_open_budget",
        "error",
        "invocation",
        row.id,
        `terminal invocation still owns ${facts.phase} budget`,
        { state: row.state, phase: facts.phase, reserved: { calls: row.reserved_calls, tokens: row.reserved_tokens, cost: row.reserved_cost } },
      );
    }
    if (active && facts.phase === "none" && facts.reserve.length === 0 && facts.finals.length === 0) {
      addIssue(
        "invocation_missing_ledger",
        "error",
        "invocation",
        row.id,
        `${row.state} invocation has no reserve/settle history; recovery cannot infer whether it was sent`,
        { state: row.state, stored_phase: row.stored_phase },
      );
    }
    if (terminal && facts.entries.length === 0) {
      addIssue(
        "terminal_invocation_without_ledger",
        "info",
        "invocation",
        row.id,
        "terminal legacy invocation has no ledger entry at all; its cost/usage provenance is unavailable",
        { state: row.state, stored_phase: row.stored_phase },
      );
    }
    if (!terminal && (facts.phase === "settled" || facts.phase === "reconciled")) {
      addIssue(
        "budget_closed_state_open",
        "info",
        "invocation",
        row.id,
        `budget ${facts.phase} while invocation state is ${row.state} (trusted usage can close budget before the verdict)`,
        { state: row.state, phase: facts.phase },
      );
    }
    if (events === 0) {
      addIssue("invocation_missing_provenance", "info", "invocation", row.id, "invocation has no lifecycle event provenance");
    }
    if (row.kind === "tool") {
      // A missing handle is only an execution-identity problem for effects
      // that can leave the process. Pure/read/workspace-local tools are
      // answered locally; their absence is visible but not a recovery fault.
      const externalEffect = row.effect_class === null || EXTERNAL_EFFECTS.has(row.effect_class);
      if (active && !row.execution_handle) {
        if (externalEffect) {
          missingExecutionIds.push(row.id);
          addIssue(
            "invocation_missing_execution_handle",
            "error",
            "invocation",
            row.id,
            "active tool invocation with an external/unknown effect has no pre-send execution_handle",
            { state: row.state, external_id: row.external_id, effect_class: row.effect_class },
          );
        } else {
          addIssue(
            "local_tool_without_execution_handle",
            "info",
            "invocation",
            row.id,
            `local ${row.effect_class} tool has no execution_handle; it has no external effect to query`,
            { state: row.state, effect_class: row.effect_class },
          );
        }
      } else if (!row.execution_handle && (row.external_id || externalEffect)) {
        addIssue(
          "invocation_legacy_tool_without_handle",
          "warning",
          "invocation",
          row.id,
          "legacy tool record has an external/unknown effect but no pre-send execution_handle",
          { state: row.state, external_id: row.external_id, effect_class: row.effect_class },
        );
      }
      const kaliIdentity =
        (row.external_id?.startsWith("kali_") ?? false) || (row.execution_handle?.startsWith("kali_") ?? false);
      if (kaliIdentity && !row.execution_handle) {
        missingContainerIds.push(row.id);
        addIssue(
          "invocation_missing_container_identity",
          "warning",
          "invocation",
          row.id,
          "legacy Kali invocation has no persisted execution_handle; container identity must come from .rionext-ops records",
          { external_id: row.external_id },
        );
      } else if (kaliIdentity && row.execution_handle !== `kali_${row.id}`) {
        addIssue(
          "invocation_execution_handle_mismatch",
          "warning",
          "invocation",
          row.id,
          `Kali execution_handle ${row.execution_handle} does not match the invocation id`,
          { execution_handle: row.execution_handle, expected: `kali_${row.id}` },
        );
      }
    }
    if (facts.reserve.length === 1 && row.reserved_calls > 0) {
      const firstReserve = facts.reserve[0]!;
      if (number(firstReserve.amount) !== row.reserved_calls) {
        addIssue(
          "invocation_reservation_amount_mismatch",
          "warning",
          "invocation",
          row.id,
          `reserve entry amount ${number(firstReserve.amount)} does not match reserved_calls ${row.reserved_calls}`,
          { entry_amount: number(firstReserve.amount), reserved_calls: row.reserved_calls },
        );
      }
    }
    if (reviewAudit?.recorded_only) {
      recordedOnly.push(row.id);
      addIssue(
        "review_recorded_only_limitation",
        "info",
        "invocation",
        row.id,
        "audited review recorded actual usage with account_effect=recorded_only; the ledger was not moved",
        { basis: reviewAudit.basis, resolved_phase: reviewAudit.resolved_phase },
      );
    }

    shiftMoney(pendingReserved, pendingLiability, legacyReserved, legacyLiability, row, facts.phase);
    if (facts.phase === "reserved" || facts.phase === "liability" || facts.phase === "legacy_review") {
      unresolved.push({
        invocation_id: row.id,
        state: row.state,
        phase: facts.phase,
        reserved: { calls: row.reserved_calls, tokens: row.reserved_tokens, cost: row.reserved_cost },
      });
    }

    invocationAudits.push({
      id: row.id,
      kind: row.kind,
      state: row.state,
      stored_phase: row.stored_phase,
      phase: facts.phase,
      revision: row.revision,
      conflict: facts.conflict,
      effective_conflict: resolution ? null : facts.conflict,
      entries: {
        reserve: facts.reserve.length,
        liability: facts.liability.length,
        settle: facts.final_kinds.filter((kind) => kind === "settle").length,
        reconcile: facts.final_kinds.filter((kind) => kind === "reconcile").length,
        final: facts.finals.length,
        review: facts.reviews.length,
      },
      reserved: { calls: row.reserved_calls, tokens: row.reserved_tokens, cost: row.reserved_cost },
      actual: { tokens: row.actual_tokens, cost: row.actual_cost },
      execution: {
        handle: row.execution_handle,
        external_id: row.external_id,
        effect_class: row.effect_class,
      },
      event_count: events,
      review: reviewAudit,
    });
  }

  for (const invocationId of reviewEventIds) {
    if (reviewEntryIds.has(invocationId)) continue;
    reviewMarkerInvalidCount += 1;
    addIssue(
      "review_marker_invalid",
      "error",
      "invocation",
      invocationId,
      "review resolution event exists but the inv:<id>:review marker is missing; the resolution is not auditable",
      {
        invalid_reason: "marker_missing",
        event_type: "invocation.budget_review_resolved",
        known_invocation: invocations.some((row) => row.id === invocationId),
      },
    );
  }

  for (const resource of AUDIT_RESOURCES) {
    const audit = resources[resource];
    if (audit.negative.length > 0) {
      addIssue(
        "budget_negative",
        "error",
        "budget",
        campaignId,
        `${resource} has negative bucket(s): ${audit.negative.join(", ")}`,
        {
          resource,
          negative: audit.negative,
          total: audit.total,
          free: audit.free,
          reserved: audit.reserved,
          liability: audit.liability,
          spent: audit.spent,
          overrun: audit.overrun,
        },
      );
    }
    if (audit.metered && !audit.conservation.ok) {
      addIssue(
        "budget_conservation",
        "error",
        "budget",
        campaignId,
        `${resource} conservation failed: free+reserved+liability+spent=${audit.conservation.observed}, total+overrun=${audit.conservation.expected}`,
        { resource, ...audit.conservation },
      );
    }
    if (!audit.metered && (audit.free !== 0 || audit.overrun !== 0)) {
      addIssue(
        "budget_unmetered_imbalance",
        "warning",
        "budget",
        campaignId,
        `${resource} is unmetered (total=0) but free=${audit.free} overrun=${audit.overrun}`,
        { resource, total: audit.total, free: audit.free, overrun: audit.overrun },
      );
    }
    if (!audit.metered && audit.residual_buckets.length > 0) {
      addIssue(
        "budget_unmetered_residual",
        unresolved.length > 0 ? "info" : "warning",
        "budget",
        campaignId,
        `${resource} is unmetered but still holds ${audit.residual_buckets.join("+")}; ` +
          (unresolved.length > 0 ? "open responsibilities may explain it" : "no open responsibility explains it"),
        {
          resource,
          total: audit.total,
          residual_buckets: audit.residual_buckets,
          reserved: audit.reserved,
          liability: audit.liability,
          unresolved_invocations: unresolved.length,
        },
      );
    }
  }

  const accountReserved: BudgetAmounts = account
    ? { calls: number(account.reserved_calls), tokens: number(account.reserved_tokens), cost: number(account.reserved_cost) }
    : zeroAmounts();
  const accountLiability: BudgetAmounts = account
    ? { calls: number(account.liability_calls), tokens: number(account.liability_tokens), cost: number(account.liability_cost) }
    : zeroAmounts();
  const split = splitAggregateDelta(
    accountReserved,
    accountLiability,
    pendingReserved,
    pendingLiability,
    legacyReserved,
  );
  const deltaReserved = split.certainReserved;
  const deltaLiability = split.certainLiability;
  const certainTotal = zeroAmounts();
  addAmounts(certainTotal, split.certainReserved);
  addAmounts(certainTotal, split.certainLiability);
  const ambiguousTotal = zeroAmounts();
  addAmounts(ambiguousTotal, split.ambiguousReserved);
  addAmounts(ambiguousTotal, split.ambiguousLiability);
  const legacyReviewAmbiguous =
    !amountsEqualZero(legacyReserved) ||
    !amountsEqualZero(legacyLiability) ||
    !amountsEqualZero(split.ambiguousReserved) ||
    !amountsEqualZero(split.ambiguousLiability);
  // `consistent` means no CERTAIN mismatch in either bucket. Ambiguous legacy
  // exposure is reported separately and never promoted to a proven mismatch.
  const consistent =
    amountsEqualZero(split.certainReserved) && amountsEqualZero(split.certainLiability);
  if (!consistent) {
    addIssue(
      "budget_aggregate_mismatch",
      "warning",
      "budget",
      campaignId,
      "campaign reserved/liability buckets have a residual that open non-legacy invocations cannot explain",
      {
        account_reserved: accountReserved,
        invocation_reserved: pendingReserved,
        legacy_reserved: legacyReserved,
        account_liability: accountLiability,
        invocation_liability: pendingLiability,
        legacy_liability: legacyLiability,
        certain_delta_reserved: split.certainReserved,
        certain_delta_liability: split.certainLiability,
        certain_delta_total: certainTotal,
        ambiguous_delta_reserved: split.ambiguousReserved,
        ambiguous_delta_liability: split.ambiguousLiability,
        ambiguous_delta_total: ambiguousTotal,
        legacy_review_ambiguous: legacyReviewAmbiguous,
      },
    );
  }
  if (!amountsEqualZero(split.ambiguousReserved) || !amountsEqualZero(split.ambiguousLiability)) {
    addIssue(
      "budget_aggregate_ambiguous",
      "warning",
      "budget",
      campaignId,
      "part of the account/open-invocation difference is explainable by legacy_review bucket placement; it is not a proven mismatch",
      {
        account_reserved: accountReserved,
        invocation_reserved: pendingReserved,
        legacy_reserved: legacyReserved,
        account_liability: accountLiability,
        invocation_liability: pendingLiability,
        legacy_liability: legacyLiability,
        ambiguous_delta_reserved: split.ambiguousReserved,
        ambiguous_delta_liability: split.ambiguousLiability,
        ambiguous_delta_total: ambiguousTotal,
        certain_delta_reserved: split.certainReserved,
        certain_delta_liability: split.certainLiability,
        certain_delta_total: certainTotal,
      },
    );
  }

  if (entryDetails.missing_source > 0) {
    addIssue(
      "ledger_entries_missing_source",
      "info",
      "budget",
      campaignId,
      `${entryDetails.missing_source} ledger entr${entryDetails.missing_source === 1 ? "y" : "ies"} lack source/details (legacy evidence)`,
      {
        missing_details: entryDetails.missing_details,
        missing_source: entryDetails.missing_source,
        sample_entry_ids: entries.filter((e) => !detailsOf(e.details_json) || typeof detailsOf(e.details_json)?.source !== "string").slice(0, 20).map((e) => e.id),
      },
    );
  }
  if (unattributed.length > 0) {
    addIssue(
      "ledger_entries_unattributed",
      "warning",
      "budget",
      campaignId,
      `${unattributed.length} ledger entr${unattributed.length === 1 ? "y is" : "ies are"} not attributable to a known invocation`,
      { count: unattributed.length, sample_keys: unattributed.slice(0, 20).map((e) => e.idempotency_key) },
    );
  }
  const settleCount = entries.filter((e) => e.kind === "settle").length;
  const reconcileCount = entries.filter((e) => e.kind === "reconcile").length;
  if (settleCount > 0 && reconcileCount > 0) {
    addIssue(
      "ledger_terminal_authorities_present",
      "info",
      "budget",
      campaignId,
      `ledger contains both settle (${settleCount}) and reconcile (${reconcileCount}) entries; check per-invocation conflicts`,
      { settle_count: settleCount, reconcile_count: reconcileCount },
    );
  }

  const operationRows = db
    .prepare("SELECT execution_id, invocation_id, state, next_poll_at, created_at FROM operations WHERE campaign_id = ? ORDER BY created_at")
    .all(campaignId) as Record<string, unknown>[];
  const operations: OperationRow[] = operationRows.map((raw) => ({
    execution_id: String(raw.execution_id),
    invocation_id: raw.invocation_id == null ? null : String(raw.invocation_id),
    state: String(raw.state),
    next_poll_at: raw.next_poll_at == null ? null : String(raw.next_poll_at),
    created_at: String(raw.created_at),
  }));
  const invById = new Map(invocations.map((i) => [i.id, i]));
  const operationsPerInvocation = new Map<string, number>();
  for (const op of operations) {
    if (!op.invocation_id) {
      addIssue(
        "operation_without_invocation",
        "error",
        "operation",
        op.execution_id,
        "operation row has no invocation_id",
        { state: op.state },
      );
      continue;
    }
    const inv = invById.get(op.invocation_id);
    if (!inv) {
      addIssue(
        "operation_orphan_invocation",
        "error",
        "operation",
        op.execution_id,
        `operation references missing invocation ${op.invocation_id}`,
        { invocation_id: op.invocation_id, state: op.state },
      );
      continue;
    }
    operationsPerInvocation.set(op.invocation_id, (operationsPerInvocation.get(op.invocation_id) ?? 0) + 1);
    const terminal = TERMINAL_STATES.has(inv.state);
    if ((op.state === "running" || op.state === "unknown") && terminal) {
      addIssue(
        "operation_state_conflict",
        "error",
        "operation",
        op.execution_id,
        `operation is ${op.state} while invocation ${inv.id} is terminal (${inv.state})`,
        { invocation_id: inv.id, operation_state: op.state, invocation_state: inv.state },
      );
    } else if ((op.state === "completed" || op.state === "failed") && !terminal) {
      addIssue(
        "operation_waiting_ingest",
        "warning",
        "operation",
        op.execution_id,
        `operation is ${op.state} but invocation ${inv.id} is still ${inv.state}; evidence was not ingested`,
        { invocation_id: inv.id, operation_state: op.state, invocation_state: inv.state },
      );
    }
    if (inv.external_id && inv.external_id !== op.execution_id) {
      addIssue(
        "operation_execution_id_mismatch",
        "warning",
        "operation",
        op.execution_id,
        `operation execution_id differs from the invocation external_id ${inv.external_id}`,
        { invocation_id: inv.id, external_id: inv.external_id },
      );
    }
    if (op.execution_id.startsWith("kali_") && !inv.execution_handle) {
      addIssue(
        "operation_missing_container_identity",
        "warning",
        "operation",
        op.execution_id,
        "Kali operation predates the persisted execution_handle; container identity is only in .rionext-ops records",
        { invocation_id: inv.id },
      );
    }
  }
  for (const [invocationId, count] of operationsPerInvocation) {
    if (count > 1) {
      addIssue(
        "multiple_operations_for_invocation",
        "warning",
        "invocation",
        invocationId,
        `invocation has ${count} operation rows; only one execution identity should own it`,
        { count },
      );
    }
  }

  const lockRows = db
    .prepare("SELECT lock_key, campaign_id, invocation_id, effect_known, created_at FROM resource_locks WHERE campaign_id = ? ORDER BY created_at")
    .all(campaignId) as Record<string, unknown>[];
  const locks: ResourceLockRow[] = lockRows.map((raw) => ({
    lock_key: String(raw.lock_key),
    campaign_id: String(raw.campaign_id),
    invocation_id: raw.invocation_id == null ? null : String(raw.invocation_id),
    effect_known: number(raw.effect_known),
    created_at: String(raw.created_at),
  }));
  let unknownEffectLocks = 0;
  for (const lock of locks) {
    if (!lock.invocation_id) {
      addIssue("resource_lock_without_invocation", "error", "resource_lock", lock.lock_key, "resource lock has no invocation_id");
      continue;
    }
    const inv = invById.get(lock.invocation_id);
    if (!inv) {
      addIssue(
        "resource_lock_orphan_invocation",
        "error",
        "resource_lock",
        lock.lock_key,
        `resource lock references missing invocation ${lock.invocation_id}`,
      );
      continue;
    }
    if (lock.effect_known === 0) unknownEffectLocks += 1;
    const ledger = classified.get(inv.id) ?? [];
    const facts = classifyInvocation(inv, ledger);
    const closed = facts.phase === "settled" || facts.phase === "reconciled";
    if (TERMINAL_STATES.has(inv.state)) {
      if (lock.effect_known === 1) {
        addIssue(
          "resource_lock_stale_known",
          "error",
          "resource_lock",
          lock.lock_key,
          `known-effect lock held by terminal invocation ${inv.id} (${inv.state})`,
          { invocation_id: inv.id, invocation_state: inv.state, phase: facts.phase },
        );
      } else {
        addIssue(
          "resource_lock_unknown_effect_retained",
          "warning",
          "resource_lock",
          lock.lock_key,
          `unknown-effect lock retained by terminal invocation ${inv.id}; only an audited decision or effect evidence may release it`,
          { invocation_id: inv.id, invocation_state: inv.state, phase: facts.phase },
        );
      }
    } else if (closed) {
      addIssue(
        "resource_lock_after_closed_budget",
        "warning",
        "resource_lock",
        lock.lock_key,
        `lock remains while invocation ${inv.id} budget is ${facts.phase}`,
        { invocation_id: inv.id, phase: facts.phase },
      );
    } else if (inv.state === "prepared") {
      addIssue(
        "resource_lock_before_dispatch",
        "warning",
        "resource_lock",
        lock.lock_key,
        `lock exists while invocation ${inv.id} is still prepared (crash window)`,
        { invocation_id: inv.id },
      );
    }
    const scope = lock.lock_key.split(":")[1] ?? "";
    if ((lock.lock_key.startsWith("workspace:") || lock.lock_key.startsWith("world:")) && scope && scope !== campaignId) {
      addIssue(
        "resource_lock_scope_mismatch",
        "warning",
        "resource_lock",
        lock.lock_key,
        `lock key is scoped to ${scope}, not campaign ${campaignId}`,
        { scope },
      );
    }
  }

  const runCols = columnsOf(db, "task_runs");
  const acceptanceExpr = runCols.has("finish_acceptance_json") ? "finish_acceptance_json" : "NULL AS finish_acceptance_json";
  const finishRows = db
    .prepare(
      `SELECT id, state, finish_requested, finish_submission_id, finish_submitted_at, ${acceptanceExpr}
       FROM task_runs
       WHERE campaign_id = ? AND (finish_requested = 1 OR finish_submission_id IS NOT NULL OR finish_submitted_at IS NOT NULL)
       ORDER BY created_at, id`,
    )
    .all(campaignId) as Record<string, unknown>[];
  const runs: RunRow[] = finishRows.map((raw) => ({
    id: String(raw.id),
    state: String(raw.state),
    finish_requested: number(raw.finish_requested),
    finish_submission_id: raw.finish_submission_id == null ? null : String(raw.finish_submission_id),
    finish_submitted_at: raw.finish_submitted_at == null ? null : String(raw.finish_submitted_at),
    finish_acceptance_json: raw.finish_acceptance_json == null ? null : String(raw.finish_acceptance_json),
  }));
  for (const run of runs) {
    if (!run.finish_acceptance_json) {
      const submitted = Boolean(run.finish_submission_id || run.finish_submitted_at);
      if (submitted) {
        missingFinishReceiptCount += 1;
        addIssue(
          "run_finish_submitted_without_receipt",
          "warning",
          "run",
          run.id,
          "finish was submitted but has no acceptance receipt (legacy evidence only)",
          {
            state: run.state,
            finish_submission_id: run.finish_submission_id,
            finish_submitted_at: run.finish_submitted_at,
          },
        );
      } else {
        finishRequestedWithoutReceiptCount += 1;
        addIssue(
          "run_finish_requested_without_receipt",
          "info",
          "run",
          run.id,
          "finish was requested (markFinishRequested) but not submitted/accepted; a request is not an accepted finish",
          { state: run.state, finish_requested: run.finish_requested },
        );
      }
      continue;
    }
    let parsed: Record<string, unknown> | null = null;
    try {
      const raw = JSON.parse(run.finish_acceptance_json) as unknown;
      parsed = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
    } catch {
      parsed = null;
    }
    if (!parsed) {
      addIssue("run_finish_receipt_invalid", "error", "run", run.id, "finish_acceptance_json is not a parsable object");
      continue;
    }
    const invalid: string[] = [];
    if (!Number.isSafeInteger(parsed.fence)) invalid.push("fence");
    if (typeof parsed.payload_hash !== "string" || parsed.payload_hash.length === 0) invalid.push("payload_hash");
    if (typeof parsed.submission_id !== "string") invalid.push("submission_id");
    if (invalid.length > 0) {
      addIssue(
        "run_finish_receipt_invalid",
        "error",
        "run",
        run.id,
        `finish receipt is missing/invalid fields: ${invalid.join(", ")}`,
        { invalid_fields: invalid },
      );
    }
    if (typeof parsed.owner !== "string" || parsed.owner.trim() === "") {
      addIssue("run_finish_receipt_missing_owner", "warning", "run", run.id, "finish receipt has no accepting run owner");
    }
    if (run.finish_submission_id && parsed.submission_id !== run.finish_submission_id) {
      addIssue(
        "run_finish_receipt_mismatch",
        "warning",
        "run",
        run.id,
        "finish receipt submission_id differs from task_runs.finish_submission_id",
        { receipt_submission_id: parsed.submission_id, row_submission_id: run.finish_submission_id },
      );
    }
  }

  const errors = issues.filter((i) => i.severity === "error").length;
  const warnings = issues.filter((i) => i.severity === "warning").length;
  const infos = issues.filter((i) => i.severity === "info").length;
  const readOnlyScope =
    "no business-table writes and no schema migration; SQLite may still create/update -wal/-shm side files. " +
    "The data directory must be writable; on read-only media use an offline copy.";
  const limitations = [
    `read_only: ${readOnlyScope}`,
    "legacy_review is terminal until an explicit audited adjudication (reconcile --verdict ... --basis ...); the audit reports it and never auto-resolves it.",
    "a review marker that is missing, incomplete or corrupt (resolved_phase/source/account_effect/actor/basis) is reported as review_marker_invalid and does not close a conflict.",
    "recorded_only: a review resolution with account_effect=recorded_only records the audited actual but moves no ledger bucket; the stored spend is not proof of actual usage.",
    "pre-v7 ledger entries have no details_json/source; their route, actual amounts and attribution cannot be reconstructed from the ledger alone.",
    "container identity: the database stores the pre-send execution_handle, not the Docker container_id; container-ID evidence lives in .rionext-ops execution records.",
    "finish requested (markFinishRequested) is not an accepted finish; a submitted finish without finish_acceptance_json is legacy evidence only and is not rebuilt.",
    "legacy_review bucket placement is ambiguous; an ambiguous aggregate delta is reported separately from a certain mismatch.",
    "the audit does not query Docker or provider APIs; an external effect may still be unknowable even when no local contradiction is reported.",
  ];

  return {
    report_version: AUDIT_REPORT_VERSION,
    campaign_id: campaignId,
    campaign_state: String(campaign.state ?? ""),
    generated_at: nowIso(),
    read_only: true,
    read_only_scope: readOnlyScope,
    schema_version: schemaVersion,
    ok: errors === 0,
    summary: {
      errors,
      warnings,
      infos,
      issue_count: issues.length,
      invocation_count: invocations.length,
      operation_count: operations.length,
      resource_lock_count: locks.length,
      budget_entry_count: entries.length,
      legacy_review_count: legacyReviewCount,
      recorded_only_count: recordedOnly.length,
      review_marker_invalid_count: reviewMarkerInvalidCount,
      unresolved_invocation_count: unresolved.length,
      missing_source_entry_count: entryDetails.missing_source,
      missing_finish_receipt_count: missingFinishReceiptCount,
      finish_submitted_without_receipt_count: missingFinishReceiptCount,
      finish_requested_without_receipt_count: finishRequestedWithoutReceiptCount,
      missing_container_identity_count: missingContainerIds.length,
      missing_execution_identity_count: missingExecutionIds.length,
      unknown_effect_lock_count: unknownEffectLocks,
    },
    budget: {
      account_found: account !== null,
      resources,
      aggregate: {
        account_reserved: accountReserved,
        invocation_reserved: pendingReserved,
        legacy_reserved: legacyReserved,
        account_liability: accountLiability,
        invocation_liability: pendingLiability,
        legacy_liability: legacyLiability,
        delta_reserved: deltaReserved,
        delta_liability: deltaLiability,
        certain_delta_reserved: deltaReserved,
        certain_delta_liability: deltaLiability,
        certain_delta_total: certainTotal,
        ambiguous_delta_reserved: split.ambiguousReserved,
        ambiguous_delta_liability: split.ambiguousLiability,
        ambiguous_delta_total: ambiguousTotal,
        consistent,
        legacy_review_ambiguous: legacyReviewAmbiguous,
      },
      entries: {
        total: entries.length,
        missing_details: entryDetails.missing_details,
        missing_source: entryDetails.missing_source,
        unattributed: unattributed.length,
        settle_count: settleCount,
        reconcile_count: reconcileCount,
      },
      unresolved,
      recorded_only: recordedOnly,
    },
    invocations: invocationAudits,
    issues,
    limitations,
  };
}

/** Plain operator text; the JSON form is the contract for scripts. */
export function formatLifecycleAudit(report: LifecycleAuditReport): string {
  const lines: string[] = [];
  lines.push(
    `campaign ${report.campaign_id}  state ${report.campaign_state}  schema v${report.schema_version}  READ-ONLY`,
  );
  lines.push(`read-only scope: ${report.read_only_scope}`);
  lines.push(
    `audit: ${report.summary.errors} error(s), ${report.summary.warnings} warning(s), ${report.summary.infos} info(s)  ok=${report.ok}`,
  );
  const aggregate = report.budget.aggregate;
  lines.push(
    `aggregate: certain_total=${JSON.stringify(aggregate.certain_delta_total)} ` +
      `ambiguous_total=${JSON.stringify(aggregate.ambiguous_delta_total)} ` +
      `certain_reserved=${JSON.stringify(aggregate.certain_delta_reserved)} certain_liability=${JSON.stringify(aggregate.certain_delta_liability)}`,
  );
  for (const resource of AUDIT_RESOURCES) {
    const r = report.budget.resources[resource];
    const conservation = r.metered ? (r.conservation.ok ? "ok" : `FAIL(delta=${r.conservation.delta})`) : "unmetered";
    lines.push(
      `budget ${resource}: total=${r.total} free=${r.free} reserved=${r.reserved} liability=${r.liability} spent=${r.spent} overrun=${r.overrun} conservation=${conservation}`,
    );
  }
  lines.push(
    `invocations ${report.summary.invocation_count}  operations ${report.summary.operation_count}  locks ${report.summary.resource_lock_count}  ledger ${report.summary.budget_entry_count}  legacy_review ${report.summary.legacy_review_count}  recorded_only ${report.summary.recorded_only_count}`,
  );
  if (report.budget.unresolved.length > 0) {
    lines.push(
      `unresolved: ${report.budget.unresolved
        .slice(0, 20)
        .map((u) => `${u.invocation_id}(${u.state}/${u.phase})`)
        .join(",")}${report.budget.unresolved.length > 20 ? `, +${report.budget.unresolved.length - 20} more` : ""}`,
    );
  }
  if (report.issues.length > 0) {
    lines.push("issues:");
    for (const issue of report.issues) {
      lines.push(`  [${issue.severity}] ${issue.code} ${issue.entity_type}:${issue.entity_id} - ${issue.message}`);
    }
  }
  lines.push("limitations:");
  for (const item of report.limitations) lines.push(`  - ${item}`);
  return lines.join("\n");
}
