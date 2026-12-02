import type { ChallengeInfo } from "./challenge-kind.ts";
export type { ChallengeInfo } from "./challenge-kind.ts";

export type CampaignMode = "goal_seeking" | "assessment";

export type CampaignState =
  | "created"
  | "active"
  | "waiting"
  | "blocked"
  | "plateau"
  | "budget_paused"
  | "paused"
  | "awaiting_verify"
  | "closing"
  | "completed"
  | "cancelled";

export type GoalStatus = "active" | "retired" | "achieved" | "blocked";

export type EpistemicStatus = "proposed" | "accepted" | "disputed" | "retracted" | "stale";
export type FactSourceGrade = "observed" | "derived" | "verified";
export type FactValidity = "current" | "stale" | "unknown";

export type StepKind = "explore" | "verify" | "acquire_prerequisite" | "reconcile";
export type StepStatus =
  | "proposed"
  | "ready"
  | "leased"
  | "running"
  | "awaiting"
  | "resolved"
  | "deferred"
  | "blocked"
  | "retired";

export type TaskRunState =
  | "claimed"
  | "running"
  | "finished"
  | "aborted"
  | "lease_expired";

export type WorkerMode = "decide" | "execute";

export type InvocationKind = "model" | "tool";
export type InvocationState =
  | "prepared"
  | "dispatching"
  | "running"
  | "completed"
  | "failed_known"
  | "uncertain"
  | "reconciled";

/**
 * Budget lifecycle of one invocation, recorded explicitly since v7.
 *
 * none          — prepared, or a terminal legacy row with no ledger history;
 *                 no reservation has been recorded yet.
 * reserved      — a reserve entry exists; the call may still be in flight.
 * liability     — the reservation became an unknown-outcome liability.
 * settled       — a settle entry proves the reservation was closed.
 * reconciled    — a reconcile entry consumed the liability.
 * legacy_review — pre-v7 data had conflicting terminal evidence, or a
 *                 dispatching/running/uncertain invocation had no ledger
 *                 history at all. Never recomputed automatically; a
 *                 human/audit path must resolve it.
 */
export type BudgetPhase = "none" | "reserved" | "liability" | "settled" | "reconciled" | "legacy_review";

export const BUDGET_PHASES: readonly BudgetPhase[] = [
  "none",
  "reserved",
  "liability",
  "settled",
  "reconciled",
  "legacy_review",
];

export function isBudgetPhase(value: unknown): value is BudgetPhase {
  return typeof value === "string" && (BUDGET_PHASES as readonly string[]).includes(value);
}

export type FindingStatus = "suspected" | "validating" | "confirmed" | "refuted" | "stale" | "inconclusive";

export type CoverageApplicability = "unknown" | "applicable" | "not_applicable";
export type CoverageExecutionState = "untested" | "in_progress" | "tested" | "blocked" | "waived";
export type CoverageOutcome = "none" | "no_issue_observed" | "suspected" | "confirmed" | "inconclusive";
export type CoverageEvidenceState = "missing" | "current" | "stale" | "disputed";

export type TaskOutcomeReason =
  | "resolved"
  | "deferred"
  | "blocked"
  | "cancelled"
  | "budget"
  | "context_limit"
  | "protocol_error"
  | "incomplete_protocol";

export type SubmitFactResultStatus = "accepted_as_observation" | "pending_verification" | "rejected";

export type EffectClass = "pure" | "read" | "workspace_write" | "external_write" | "unknown";

export type ActorKind = "user" | "controller" | "worker" | "adapter";

export interface EntityRef {
  id: string;
  revision: number;
}

export interface ReadSetEntry {
  table: string;
  id: string;
  revision: number;
}

export interface Actor {
  kind: ActorKind;
  id: string;
}

export interface CommonFields {
  id: string;
  campaign_id: string;
  schema_version: number;
  revision: number;
  created_at: string;
  created_seq: number;
  updated_seq: number;
  source_run_id: string | null;
  source_submission_id: string | null;
}

export interface BudgetSpec {
  currency: string;
  price_version: string;
  max_cost_micro: number | null;
  max_tokens: number | null;
  max_calls: number | null;
  deadline_ms: number | null;
}

export interface ScopeSpec {
  assets: string[];
  workspace: string;
  identities: string[];
  entries: string[];
  exclusions: string[];
  profile: string;
}

export interface ModelPolicy {
  provider: string;
  model: string;
  thinking_level: "low" | "high" | "max";
  allow_retry: boolean;
  allow_model_fallback: boolean;
}

export interface VerificationPolicy {
  require_independent_verify: boolean;
  oracle_id: string;
  /** Assessment acceptance: suspected/validating findings must reach a verdict
   *  before delivery. Absent on old specs means strict (true). */
  require_confirmed_findings?: boolean;
}

/** Explicit verdict from a verify run's primary finish. Never from Finalize. */
export interface VerificationResult {
  target_id: string;
  verdict: "confirmed" | "refuted" | "inconclusive";
  evidence_refs: string[];
  rationale: string;
}

/** Assessment-only: an explicit per-obligation test result at finish time. */
export interface CoverageResultItem {
  coverage_id: string;
  outcome: "no_issue_observed" | "suspected" | "confirmed" | "inconclusive";
  evidence_refs: string[];
  note: string;
  /** Required iff outcome is confirmed: the already-confirmed Finding. */
  finding_id?: string;
}

export interface CoveragePolicy {
  dimensions: string[];
  mandatory_ids: string[];
  /** Strict coverage gate for assessments. Absent on old specs means:
   *  assessment → true, goal_seeking → false (normalized at read time). */
  require_complete?: boolean;
}

export interface ArtifactPolicy {
  max_bytes: number;
  retention_days: number;
}

export interface StopPolicy {
  max_empty_reviews_per_progress_epoch: number;
  decide_debounce_ms: number;
}

export interface RootGoalSpec {
  statement: string;
  success_predicate_ref: string;
}

export interface ExecutionPolicySpec {
  max_execute_workers?: number;
  bootstrap_first?: boolean;
  concurrent_decide?: boolean;
}

export interface CampaignSpec {
  campaign_id: string;
  schema_version: number;
  mode: CampaignMode;
  root_goal: RootGoalSpec;
  scope: ScopeSpec;
  policy_version: string;
  scope_version: string;
  goal_version: string;
  tool_allowlist: string[];
  execution_profile: string;
  model_policy: ModelPolicy;
  budget: BudgetSpec;
  verification_policy: VerificationPolicy;
  coverage_policy: CoveragePolicy;
  artifact_policy: ArtifactPolicy;
  stop_policy: StopPolicy;
  environment_revision: string;
  /** Present only for campaigns created from --input (local CTF attachments). */
  challenge?: ChallengeInfo;
  /** Optional parallelism for this campaign's Execute fragments. Absent = 1
   *  (legacy behavior). First version supports at most 2. */
  execution_policy?: ExecutionPolicySpec;
}

export interface CampaignRecord {
  id: string;
  spec: CampaignSpec;
  state: CampaignState;
  epoch: number;
  cancel_epoch: number;
  event_head: number;
  progress_epoch: number;
  reviewed_seq: number;
  requested_seq: number;
  empty_reviews: number;
  created_at: string;
  updated_at: string;
}

export type PredicateExpr =
  | { op: "atom"; fact_id?: string; key?: string; expected?: unknown }
  | { op: "all"; of: PredicateExpr[] }
  | { op: "any"; of: PredicateExpr[] };

export type TriValue = "true" | "false" | "unknown";

export interface WakeCondition {
  kind: "fact_key" | "env_revision" | "always" | "never" | "observation_subject";
  key?: string;
  env_revision?: string;
  subject?: string;
}

export interface BudgetSlice {
  max_calls?: number;
  max_tokens?: number;
  max_cost_micro?: number;
}

export interface ResourceClaim {
  key: string;
  mode: "shared" | "exclusive";
}

export interface StepSpec {
  id: string;
  campaignId: string;
  branchId: string;
  kind: StepKind;
  question: string;
  goalRefs: string[];
  inputRefs: EntityRef[];
  preconditions: PredicateExpr;
  methodFamily: string;
  expectedObservations: string[];
  completionCriteria: string;
  resourceClaims: ResourceClaim[];
  budgetHint: BudgetSlice;
  fingerprint: string;
  reopenRule: WakeCondition;
}

export interface TaskOutcome {
  run_id: string;
  step_id: string | null;
  mode: WorkerMode;
  reason: TaskOutcomeReason;
  summary: string;
  observation_ids: string[];
  fact_ids: string[];
  finding_ids: string[];
  blocked_on: string | null;
  reopen_rule: WakeCondition | null;
  next_action?: string | null;
  finish_requested: boolean;
  protocol_error: string | null;
  /** Present on verify runs whose primary submitted an explicit verdict. */
  verification_result?: VerificationResult | null;
  /** Assessment runs only: explicit per-obligation results. */
  coverage_result?: CoverageResultItem[] | null;
}

export interface DomainEvent {
  eventId: string;
  campaignId: string;
  seq: number;
  schemaVersion: number;
  type: string;
  actor: Actor;
  entityId?: string;
  entityRevision?: number;
  causationId?: string;
  correlationId: string;
  submissionId?: string;
  recordedAt: string;
  payload: unknown;
}

export const EVENT_TYPES = [
  "campaign.created",
  "control.changed",
  "step.proposed",
  "step.ready",
  "step.blocked",
  "step.retired",
  "run.claimed",
  "run.finished",
  // A finish was received/accepted inside the run lease but never applied as
  // a conclusion: a successor run owns the work, or the step is conservatively
  // parked because unknown external effects may exist. Archives the outcome
  // without touching the step/campaign or projecting verification/coverage.
  "run.finish_archived",
  // A formal finish receipt exists but its recorded identity or payload hash
  // no longer matches the run row (or it cannot be parsed). Fail-closed audit
  // marker; the run is left untouched rather than re-derived from the row.
  "run.finish_acceptance_rejected",
  "invocation.prepared",
  "invocation.dispatched",
  // C12–C13: the invocation-resolution authority records every budget phase
  // move and every refused/conflicting late claim explicitly.
  "invocation.budget_liability",
  "invocation.budget_settled",
  "invocation.budget_conflict",
  "invocation.budget_adjudicated",
  "invocation.budget_review_resolved",
  "invocation.budget_already_closed",
  "invocation.usage_settled",
  "invocation.usage_observed",
  "invocation.usage_rejected",
  "observation.recorded",
  "fact.accepted",
  "fact.invalidated",
  "finding.proposed",
  "finding.status_changed",
  "verification.completed",
  "decision.committed",
  "campaign.state_changed",
  "coverage.updated",
  "goal.created",
  "goal.retired",
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

export interface HypothesisTestSpec {
  /** Concrete endpoint, path, parameter, file, or timing window to test. */
  target_surface?: string;
  /** Observable outcome that confirms the hypothesis. */
  confirm_if?: string;
  /** Observable outcome that refutes the hypothesis. */
  falsify_if?: string;
}

export type ProposalOp =
  | {
      op: "propose_step";
      step: Omit<StepSpec, "id" | "campaignId" | "branchId" | "fingerprint"> & {
        id?: string;
        branchId?: string;
        fingerprint?: string;
      };
    }
  | { op: "revise_step_priority"; step_id: string; expected_revision?: number; priority: number }
  | { op: "retire_step"; step_id: string; expected_revision?: number; reason: string }
  | { op: "propose_subgoal"; statement: string; parent_id: string; success_predicate_ref?: string }
  | { op: "retire_subgoal"; goal_id: string; expected_revision?: number; reason: string }
  | {
      op: "propose_hypothesis";
      proposition: string;
      support_refs: string[];
      conditions: Record<string, unknown>;
      fact_key?: string;
      target_surface?: string;
      confirm_if?: string;
      falsify_if?: string;
      /** Optional: atomically schedule a targeted verify step using this method family. */
      verify_method?: string;
    }
  | {
      op: "request_verification";
      finding_or_fact_id: string;
      method: string;
      question?: string;
      expected_observations?: string[];
    }
  | {
      op: "propose_coverage_item";
      obligation: string;
      dimensions: Record<string, string>;
      mandatory: boolean;
    }
  | { op: "recommend_state"; state: CampaignState; reason: string };

export const ALLOWED_PROPOSAL_OPS: ProposalOp["op"][] = [
  "propose_step",
  "revise_step_priority",
  "retire_step",
  "propose_subgoal",
  "retire_subgoal",
  "propose_hypothesis",
  "request_verification",
  "propose_coverage_item",
  "recommend_state",
];

export interface ContextManifest {
  run_id: string;
  mode: WorkerMode;
  prompt_version: string;
  tool_schema_hash: string;
  graph_snapshot_seq: number;
  root_goal_version: string;
  scope_version: string;
  policy_version: string;
  model_id: string;
  selected_entity_revisions: ReadSetEntry[];
  artifact_slices: { artifact_id: string; offset: number; length: number }[];
  omitted_items: { kind: string; count: number }[];
  estimated_tokens: number;
  context_hash: string;
}

/** Controller ownership of a campaign: one owner + one generation at a time. */
export interface ControllerLease {
  campaign_id: string;
  owner: string;
  generation: number;
}

export interface RunLease {
  run_id: string;
  campaign_id: string;
  step_id: string | null;
  mode: WorkerMode;
  kind: StepKind | "decide";
  attempt_no: number;
  fence: number;
  cancel_epoch: number;
  deadline_ms: number;
  lease_owner: string;
  /** Controller generation this run was claimed under; null for pre-v6 rows. */
  controller_generation: number | null;
  continuation_of: string | null;
}

export type RenewResult = { renewed: true; deadline_ms: number } | { renewed: false; reason: string };

/**
 * Server-internal identity of one dispatched invocation. The identity is fixed
 * before a request may leave the process; late callbacks and recovery queries
 * must present the same identity to be accepted. It never appears in model
 * tool parameters or HTTP bodies.
 */
export interface ExecutionIdentity {
  invocation_id: string;
  campaign_id: string;
  run_id: string;
  kind: InvocationKind;
  fence: number;
  cancel_epoch: number;
  /** Adapter-assigned handle persisted before sending (v6+); null when unset. */
  execution_handle: string | null;
  /** Provider/container id, known only after the adapter accepted the call. */
  external_id: string | null;
}

export const CAMPAIGN_TRANSITIONS: Record<CampaignState, CampaignState[]> = {
  created: ["active", "paused", "cancelled"],
  active: ["waiting", "blocked", "plateau", "budget_paused", "paused", "awaiting_verify", "closing", "cancelled"],
  waiting: ["active", "blocked", "plateau", "budget_paused", "paused", "awaiting_verify", "closing", "cancelled"],
  blocked: ["active", "waiting", "plateau", "paused", "closing", "cancelled"],
  plateau: ["active", "paused", "cancelled", "closing"],
  budget_paused: ["active", "paused", "awaiting_verify", "cancelled"],
  paused: ["active", "cancelled"],
  awaiting_verify: ["active", "paused", "closing", "cancelled"],
  // closing -> blocked is a durable park for an ordinary close that can never
  // succeed without an audited intervention (legacy_review / unclosed budget).
  closing: ["completed", "active", "blocked", "cancelled"],
  completed: [],
  cancelled: [],
};

export const STEP_TRANSITIONS: Record<StepStatus, StepStatus[]> = {
  proposed: ["ready", "blocked", "retired"],
  ready: ["leased", "retired", "blocked"],
  leased: ["running", "ready", "blocked"],
  running: ["awaiting", "resolved", "deferred", "blocked", "retired"],
  awaiting: ["running", "blocked"],
  resolved: [],
  deferred: ["ready", "retired"],
  blocked: ["ready", "retired"],
  retired: [],
};

export const FINDING_TRANSITIONS: Record<FindingStatus, FindingStatus[]> = {
  suspected: ["validating", "stale"],
  validating: ["confirmed", "refuted", "inconclusive", "stale"],
  confirmed: ["stale"],
  refuted: ["stale"],
  stale: ["suspected", "validating"],
  inconclusive: ["validating", "stale"],
};
