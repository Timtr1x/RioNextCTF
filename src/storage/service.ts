import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { isWorkerAuthority, type WriteAuthority } from "../contracts/authority.ts";
import { DomainError, conflict, denied, invalidInput } from "../domain/errors.ts";
import { newId, newCorrelationId } from "../domain/ids.ts";
import { collectFactRefs, evalPredicate, type FactLookup } from "../domain/predicates.ts";
import { defaultStepFingerprint, extractHypothesisTestSpec, legacyStepFingerprint, parseProposalOps } from "../domain/proposals.ts";
import { goalClaimReviewable, requiresIndependentGoalVerification } from "../domain/completion.ts";
import { hashJson } from "../domain/fingerprint.ts";
import { transitionCampaign, transitionFinding, transitionStep } from "../domain/states.ts";
import type {
  Actor,
  CampaignRecord,
  CampaignSpec,
  CampaignState,
  ControllerLease,
  CoverageApplicability,
  CoverageEvidenceState,
  CoverageExecutionState,
  CoverageOutcome,
  DomainEvent,
  EpistemicStatus,
  FactSourceGrade,
  FactValidity,
  FindingStatus,
  PredicateExpr,
  ProposalOp,
  ReadSetEntry,
  RenewResult,
  RunLease,
  StepKind,
  StepStatus,
  SubmitFactResultStatus,
  TaskOutcome,
  WakeCondition,
  WorkerMode,
} from "../domain/types.ts";
import {
  canonicalizeFinishPayload,
  incompleteReopenRule,
  isSemanticDisposition,
  parseFinishInput,
  stepRequiresEvidence,
  type FinishAcceptance,
  type FinishPayload,
  type FinalizationStats,
  type PrimaryStopTrigger,
  type SubmitRunOutcomeArgs,
  type SubmitRunOutcomeResult,
} from "../contracts/finalization.ts";
import { SCHEMA_VERSION } from "../version.ts";
import { applyFactVerdict, applyVerification } from "../verification/verdict.ts";
import { pickFairReadyStep } from "../scheduler/fair.ts";
import { ArtifactStore, type StoredArtifact } from "./artifacts.ts";
import { Store, asJson, fromJson, nowIso } from "./db.ts";
import {
  TrafficStore,
  type HttpTrafficInput,
  type HttpTrafficRecord,
  type TrafficSearchOpts,
  type TrafficSearchResult,
} from "./traffic.ts";

export interface IdempotentResult {
  status: "ok" | "replayed" | "conflict";
  canonical_ids: Record<string, string>;
  seq: number;
  reason?: string;
  extra?: Record<string, unknown>;
}

export const MAX_STEP_ATTEMPTS = 5;

/**
 * Parsed finish receipt state. "none" is a pre-C11 legacy payload and may only
 * be consumed by the explicit legacy recovery path; "corrupt" means the run
 * carries a receipt that cannot be parsed and must fail closed — it can never
 * fall back to legacy application.
 */
type FinishAcceptanceState =
  | { kind: "none" }
  | { kind: "corrupt"; error: string }
  | { kind: "ok"; receipt: FinishAcceptance };

/**
 * A framework stop is not a conclusion about the step: the worker died on a
 * provider/network failure or ran out of budget/context before it could judge
 * its own work. Parking such a step with `never` (what incompleteReopenRule
 * returns) silently destroys the retry door — a seed step's `always` was
 * overwritten that way in production. Keep those retryable; the attempt cap in
 * reopenSatisfied still bounds the loop. Anything else, including the model's
 * explicit `never`, keeps the old semantics.
 */
function parkRuleForReason(reason: TaskOutcome["reason"]): WakeCondition {
  if (reason === "protocol_error" || reason === "budget" || reason === "context_limit") {
    return { kind: "always" };
  }
  return incompleteReopenRule();
}

/** Entity name → table for graph_query; anything else is rejected. */
function graphEntityTable(entity: string): string {
  const table = {
    facts: "facts",
    steps: "steps",
    goals: "goals",
    findings: "findings",
    coverage: "coverage_items",
    observations: "observations",
  }[entity];
  if (!table) throw invalidInput("unknown_entity", `graph_query entity ${entity} not allowed`);
  return table;
}

export class StorageService {
  private readonly traffic: TrafficStore;

  constructor(
    readonly store: Store,
    readonly artifacts: ArtifactStore,
  ) {
    this.traffic = new TrafficStore(store);
  }

  private defaultWorkspaceHost(campaignId: string): string | undefined {
    return this.store.path === ":memory:" ? undefined : join(dirname(this.store.path), "workspace", campaignId);
  }

  syncTrafficFromWorkspace(campaignId: string, workspaceHost?: string): number {
    return this.traffic.syncFromWorkspace(campaignId, workspaceHost ?? this.defaultWorkspaceHost(campaignId));
  }

  recordHttpTraffic(campaignId: string, entry: HttpTrafficInput): HttpTrafficRecord {
    return this.traffic.record(campaignId, entry);
  }

  searchHttpTraffic(campaignId: string, opts: TrafficSearchOpts = {}, workspaceHost?: string): TrafficSearchResult {
    return this.traffic.search(campaignId, opts, workspaceHost ?? this.defaultWorkspaceHost(campaignId));
  }

  getHttpTraffic(campaignId: string, trafficId: string, workspaceHost?: string): HttpTrafficRecord | null {
    return this.traffic.get(campaignId, trafficId, workspaceHost ?? this.defaultWorkspaceHost(campaignId));
  }

  close(): void {
    this.store.close();
  }

  /**
   * Controller ownership. One owner/generation at a time. A same-owner
   * re-acquire while the lease is still valid keeps the generation; any
   * acquire after expiry starts a new generation, even for the same owner
   * string. The lock row is never deleted — release only expires it — so
   * generations can never reset by delete+insert.
   */
  acquireControllerLock(campaignId: string, owner: string, leaseMs = 60_000): { generation: number; takeover: boolean } {
    return this.store.transaction(() => {
      const now = Date.now();
      const existing = this.store.db
        .prepare("SELECT owner, lease_until, heartbeat_at, generation FROM controller_locks WHERE campaign_id = ?")
        .get(campaignId) as
        | { owner: string; lease_until: number | null; heartbeat_at: string | null; generation: number }
        | undefined;
      const iso = nowIso();
      const until = now + leaseMs;
      if (!existing) {
        this.store.db
          .prepare(
            "INSERT INTO controller_locks(campaign_id, owner, acquired_at, heartbeat_at, lease_until, generation) VALUES (?, ?, ?, ?, ?, 1)",
          )
          .run(campaignId, owner, iso, iso, until);
        return { generation: 1, takeover: false };
      }
      // Unified expiry: lease_until <= now means invalid (H03 §5.3). Pre-v2
      // rows have no lease_until: fall back to heartbeat staleness there only.
      const expired =
        existing.lease_until != null
          ? Number(existing.lease_until) <= now
          : existing.heartbeat_at
            ? now - Date.parse(existing.heartbeat_at) > leaseMs
            : true;
      if (existing.owner === owner && !expired) {
        this.store.db
          .prepare("UPDATE controller_locks SET heartbeat_at = ?, lease_until = ? WHERE campaign_id = ? AND owner = ? AND generation = ?")
          .run(iso, until, campaignId, owner, Number(existing.generation ?? 1));
        return { generation: Number(existing.generation ?? 1), takeover: false };
      }
      if (!expired) {
        // lease_until is the single authority; heartbeat_at is diagnostic only.
        throw denied("controller_lock_held", "another controller owns this campaign", { owner: existing.owner });
      }
      const generation = Number(existing.generation ?? 1) + 1;
      this.store.db
        .prepare(
          "UPDATE controller_locks SET owner = ?, acquired_at = ?, heartbeat_at = ?, lease_until = ?, generation = ? WHERE campaign_id = ?",
        )
        .run(owner, iso, iso, until, generation, campaignId);
      return { generation, takeover: true };
    });
  }

  /** Renew the controller lease. False means ownership was lost — the caller
   *  must stop admitting new work. A heartbeat never revives an expired lock. */
  heartbeatControllerLock(campaignId: string, owner: string, generation: number, leaseMs = 60_000): boolean {
    const iso = nowIso();
    const now = Date.now();
    const until = now + leaseMs;
    const row = this.store.db
      .prepare(
        "UPDATE controller_locks SET heartbeat_at = ?, lease_until = ? WHERE campaign_id = ? AND owner = ? AND generation = ? AND lease_until > ?",
      )
      .run(iso, until, campaignId, owner, generation, now);
    return Number(row.changes) > 0;
  }

  /** Expire the lock only if this generation still owns it — an old owner's
   *  finally can never release a successor's lock. The row stays. */
  releaseControllerLock(campaignId: string, owner: string, generation?: number): void {
    if (generation == null) {
      this.store.db
        .prepare("UPDATE controller_locks SET lease_until = 0 WHERE campaign_id = ? AND owner = ?")
        .run(campaignId, owner);
      return;
    }
    this.store.db
      .prepare("UPDATE controller_locks SET lease_until = 0 WHERE campaign_id = ? AND owner = ? AND generation = ?")
      .run(campaignId, owner, generation);
  }

  releaseAllControllerLocks(owner: string): void {
    this.store.db.prepare("UPDATE controller_locks SET lease_until = 0 WHERE owner = ?").run(owner);
  }

  recoverStaleRuns(campaignId: string): number {
    return this.store.transaction(() => {
      const recoveredFinishes = this.recoverPendingFinishesTx(campaignId);
      return recoveredFinishes + this.revokeExpiredRunsTx(campaignId);
    });
  }

  recoverPendingFinishes(campaignId: string): number {
    return this.store.transaction(() => this.recoverPendingFinishesTx(campaignId));
  }

  /**
   * Renew a live run's lease (H03 §5.5). Every authority condition is in the
   * WHERE: the caller's owner, controller generation and fence must match, the
   * run must be live and not yet expired (an expired run can never be
   * revived), the controller lock must still be held by the same
   * owner/generation, and the campaign must not have crossed the cancel epoch
   * or reached a terminal state. The new deadline only ever extends, and never
   * past the campaign's hard deadline.
   */
  heartbeatRun(ctrl: ControllerLease, run: { run_id: string; fence: number }, deadlineMs: number): RenewResult {
    return this.store.transaction(() => {
      const now = Date.now();
      const camp = this.getCampaign(ctrl.campaign_id);
      if (camp.state === "cancelled" || camp.state === "completed" || camp.state === "paused" || camp.state === "budget_paused") {
        return { renewed: false, reason: `campaign_${camp.state}` };
      }
      const capAt = camp.spec.budget.deadline_ms != null ? Math.min(deadlineMs, Number(camp.spec.budget.deadline_ms)) : deadlineMs;
      const row = this.store.db
        .prepare(
          `UPDATE task_runs SET deadline_ms = MAX(deadline_ms, ?), updated_at = ?
           WHERE id = ? AND campaign_id = ?
             AND lease_owner = ?
             AND fence = ?
             AND state IN ('claimed','running')
             AND deadline_ms > ?
             AND controller_generation = ?
             AND EXISTS (
               SELECT 1 FROM controller_locks cl
               WHERE cl.campaign_id = ? AND cl.owner = ? AND cl.generation = ? AND cl.lease_until > ?
             )`,
        )
        .run(
          capAt,
          nowIso(),
          run.run_id,
          ctrl.campaign_id,
          ctrl.owner,
          run.fence,
          now,
          ctrl.generation,
          ctrl.campaign_id,
          ctrl.owner,
          ctrl.generation,
          now,
        );
      if (Number(row.changes) === 0) return { renewed: false, reason: "lease_lost" };
      return { renewed: true, deadline_ms: capAt };
    });
  }

  /**
   * Settle runs whose finish was received before the process died.
   *
   * The selection deliberately includes `lease_expired`: a receipt accepted
   * inside a valid lease must not become unreachable forever just because a
   * later recovery tick revoked the run first. Repeated recovery is
   * idempotent — the run state CAS in applyFinishTx only moves a live or
   * lease-expired row once.
   */
  private recoverPendingFinishesTx(campaignId: string): number {
    const candidates = this.store.db
      .prepare(
        `SELECT * FROM task_runs
         WHERE campaign_id = ? AND mode = 'execute'
           AND (
             (state IN ('claimed','running') AND (finish_payload_json IS NOT NULL OR finish_requested = 1 OR finalize_attempted = 1))
             OR (state = 'lease_expired' AND finish_payload_json IS NOT NULL)
           )`,
      )
      .all(campaignId) as Record<string, unknown>[];
    let n = 0;
    for (const run of candidates) {
      const runId = String(run.id);
      const payloadJson = run.finish_payload_json ? String(run.finish_payload_json) : "";
      const recovery: WriteAuthority = {
        source: "recovery",
        producer: `recover:${runId}`,
        reason: "accepted_finish_recovered",
      };
      if (payloadJson) {
        // A formal receipt is applied through its own recorded identity; a
        // legacy payload (pre-C11) is consumed only by this explicit recovery.
        const acceptance = this.finishAcceptanceOf(run);
        if (acceptance.kind === "corrupt") {
          this.recordFinishAcceptanceRejection(campaignId, runId, `receipt_corrupt:${acceptance.error}`);
          continue;
        }
        const applied = this.applyAcceptedFinishTx(campaignId, runId, acceptance.kind === "none");
        if (applied.applied) n += 1;
        continue;
      }
      if (Number(run.finish_requested) === 1 || Number(run.finalize_attempted) === 1) {
        const outcome = this.frameworkRunOutcome(run, "incomplete_protocol", "missing finish payload");
        const applied = this.applyFinishTx(campaignId, run, outcome, {
          fence: Number(run.fence),
          allowedStates: ["claimed", "running"],
          authority: { ...recovery, reason: "finalization_without_payload" },
        });
        if (applied.applied) n += 1;
      }
    }
    return n;
  }

  createCampaign(spec: CampaignSpec): CampaignRecord {
    const now = nowIso();
    this.store.transaction(() => {
      this.store.db
        .prepare(
          `INSERT INTO campaigns(id, spec_json, state, epoch, cancel_epoch, event_head, progress_epoch, reviewed_seq, requested_seq, empty_reviews, admission_open, created_at, updated_at)
           VALUES (?, ?, 'created', 0, 0, 0, 0, 0, 0, 0, 1, ?, ?)`,
        )
        .run(spec.campaign_id, asJson(spec), now, now);
      const seq = this.appendEvent(spec.campaign_id, "campaign.created", { spec }, { kind: "user", id: "cli" }, spec.campaign_id);
      const goalId = newId("goal");
      this.store.db
        .prepare(
          `INSERT INTO goals(id, campaign_id, schema_version, revision, created_at, created_seq, updated_seq, statement, parent_id, is_root, success_predicate_ref, mandatory, status, evidence_refs_json)
           VALUES (?, ?, ?, 1, ?, ?, ?, ?, NULL, 1, ?, 1, 'active', '[]')`,
        )
        .run(goalId, spec.campaign_id, SCHEMA_VERSION, now, seq, seq, spec.root_goal.statement, spec.root_goal.success_predicate_ref);
      this.store.db
        .prepare(
          `INSERT INTO budget_accounts(
            campaign_id, currency, price_version,
            total_cost_micro, free_cost, reserved_cost, liability_cost, spent_cost, overrun_cost,
            total_tokens, free_tokens, reserved_tokens, liability_tokens, spent_tokens, overrun_tokens,
            total_calls, free_calls, reserved_calls, liability_calls, spent_calls, overrun_calls
          ) VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, ?, ?, 0, 0, 0, 0, ?, ?, 0, 0, 0, 0)`,
        )
        .run(
          spec.campaign_id,
          spec.budget.currency,
          spec.budget.price_version,
          spec.budget.max_cost_micro ?? 0,
          spec.budget.max_cost_micro ?? 0,
          spec.budget.max_tokens ?? 0,
          spec.budget.max_tokens ?? 0,
          spec.budget.max_calls ?? 0,
          spec.budget.max_calls ?? 0,
        );
      for (const obligation of spec.coverage_policy.mandatory_ids) {
        const covId = newId("cov");
        this.store.db
          .prepare(
            `INSERT INTO coverage_items(id, campaign_id, schema_version, revision, created_at, created_seq, updated_seq, obligation, dimensions_json, applicability, execution_state, outcome, evidence_state, mandatory)
             VALUES (?, ?, ?, 1, ?, ?, ?, ?, '{}', 'applicable', 'untested', 'none', 'missing', 1)`,
          )
          .run(covId, spec.campaign_id, SCHEMA_VERSION, now, seq, seq, obligation);
      }
    });
    return this.getCampaign(spec.campaign_id);
  }

  listCampaigns(): { id: string; state: CampaignState; updated_at: string }[] {
    return this.store.db
      .prepare("SELECT id, state, updated_at FROM campaigns ORDER BY updated_at DESC")
      .all() as { id: string; state: CampaignState; updated_at: string }[];
  }

  getCampaign(id: string): CampaignRecord {
    const row = this.store.db.prepare("SELECT * FROM campaigns WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) throw invalidInput("campaign_not_found", `campaign ${id} not found`);
    return {
      id: String(row.id),
      spec: fromJson<CampaignSpec>(String(row.spec_json), null as unknown as CampaignSpec),
      state: row.state as CampaignState,
      epoch: Number(row.epoch),
      cancel_epoch: Number(row.cancel_epoch),
      event_head: Number(row.event_head),
      progress_epoch: Number(row.progress_epoch),
      reviewed_seq: Number(row.reviewed_seq),
      requested_seq: Number(row.requested_seq),
      empty_reviews: Number(row.empty_reviews),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  setCampaignState(id: string, to: CampaignState, actor: Actor): void {
    this.store.transaction(() => {
      const camp = this.getCampaign(id);
      transitionCampaign(camp.state, to);
      this.store.db.prepare("UPDATE campaigns SET state = ?, updated_at = ? WHERE id = ?").run(to, nowIso(), id);
      this.appendEvent(id, "campaign.state_changed", { from: camp.state, to }, actor);
    });
  }

  persistCancel(id: string, actor: Actor): number {
    return this.store.transaction(() => {
      const camp = this.getCampaign(id);
      const cancelEpoch = camp.cancel_epoch + 1;
      const nextState = camp.state === "cancelled" ? "cancelled" : "cancelled";
      if (camp.state !== "cancelled") {
        transitionCampaign(camp.state, "cancelled");
      }
      this.store.db
        .prepare("UPDATE campaigns SET state = ?, cancel_epoch = ?, admission_open = 0, epoch = epoch + 1, updated_at = ? WHERE id = ?")
        .run(nextState, cancelEpoch, nowIso(), id);
      this.appendEvent(id, "control.changed", { command: "cancel", cancel_epoch: cancelEpoch }, actor);
      if (camp.state !== "cancelled") {
        this.appendEvent(id, "campaign.state_changed", { from: camp.state, to: "cancelled" }, actor);
      }
      return cancelEpoch;
    });
  }

  persistPause(id: string, actor: Actor, kind: "paused" | "budget_paused" | "awaiting_verify"): void {
    this.store.transaction(() => {
      const camp = this.getCampaign(id);
      transitionCampaign(camp.state, kind);
      this.store.db
        .prepare("UPDATE campaigns SET state = ?, admission_open = 0, epoch = epoch + 1, updated_at = ? WHERE id = ?")
        .run(kind, nowIso(), id);
      this.appendEvent(id, "control.changed", { command: kind }, actor);
      this.appendEvent(id, "campaign.state_changed", { from: camp.state, to: kind }, actor);
    });
  }

  /**
   * Controlled repair for assessments mis-parked at awaiting_verify by the old
   * mode-crosstalk bug (a matching observation created a pending goal claim and
   * the loop paused for a human). Refuses anything with open external effects
   * or a non-assessment task; never accepts the claim, never completes.
   */
  repairMisParkedAssessment(id: string, actor: Actor): { repaired: boolean; reason: string } {
    return this.store.transaction(() => {
      const camp = this.getCampaign(id);
      if (camp.spec.mode !== "assessment") return { repaired: false, reason: "not_assessment" };
      if (camp.state !== "awaiting_verify") return { repaired: false, reason: "not_awaiting_verify" };
      const inFlight = Number(
        (this.store.db
          .prepare("SELECT COUNT(*) AS c FROM task_runs WHERE campaign_id = ? AND state IN ('claimed','running')")
          .get(id) as { c: number }).c,
      );
      const uncertain = Number(
        (this.store.db.prepare("SELECT COUNT(*) AS c FROM invocations WHERE campaign_id = ? AND state = 'uncertain'").get(id) as { c: number }).c,
      );
      if (inFlight > 0 || uncertain > 0) return { repaired: false, reason: "external_effects_open" };
      this.store.db
        .prepare("UPDATE campaigns SET state = 'active', admission_open = 1, epoch = epoch + 1, updated_at = ? WHERE id = ?")
        .run(nowIso(), id);
      this.appendEvent(
        id,
        "campaign.repaired",
        { from: "awaiting_verify", to: "active", reason: "mis_parked_assessment_r02" },
        actor,
      );
      return { repaired: true, reason: "mis_parked_assessment" };
    });
  }

  persistResume(id: string, actor: Actor): void {
    this.store.transaction(() => {
      const camp = this.getCampaign(id);
      if (camp.state === "cancelled") {
        throw denied("cancelled_no_autoresume", "cancelled campaigns do not auto-resume");
      }
      if (camp.state === "awaiting_verify") {
        throw denied("awaiting_human_verify", "use verify-goal --accept or --reject, not resume");
      }
      transitionCampaign(camp.state, "active");
      this.store.db
        .prepare("UPDATE campaigns SET state = ?, admission_open = 1, epoch = epoch + 1, updated_at = ? WHERE id = ?")
        .run("active", nowIso(), id);
      this.appendEvent(id, "control.changed", { command: "resume" }, actor);
      this.appendEvent(id, "campaign.state_changed", { from: camp.state, to: "active" }, actor);
    });
  }

  persistHint(id: string, text: string, actor: Actor): number {
    return this.store.transaction(() => {
      const seq = this.appendEvent(id, "control.changed", { command: "hint", text }, actor);
      this.markRequested(id, seq);
      this.store.db.prepare("UPDATE campaigns SET epoch = epoch + 1, updated_at = ? WHERE id = ?").run(nowIso(), id);
      return this.getCampaign(id).epoch;
    });
  }

  pendingGoalClaim(campaignId: string): { id: string; proposition: string; fact_key: string } | null {
    const camp = this.getCampaign(campaignId);
    const key = camp.spec.root_goal.success_predicate_ref;
    // only goal_seeking under the strict policy parks claims; observed-only
    // policies, assessments and synthetic oracles never do. derived claims are
    // inferences, not reviewable observations, on any policy.
    if (!goalClaimReviewable(camp.spec)) return null;
    const row = this.store.db
      .prepare(
        "SELECT id, proposition, fact_key FROM facts WHERE campaign_id = ? AND fact_key = ? AND epistemic_status = 'proposed' AND validity = 'current' AND source_grade != 'derived' ORDER BY created_seq DESC LIMIT 1",
      )
      .get(campaignId, key) as { id: string; proposition: string; fact_key: string } | undefined;
    return row ?? null;
  }

  acceptGoalClaim(campaignId: string, factId: string, actor: Actor): void {
    this.store.transaction(() => {
      const camp = this.getCampaign(campaignId);
      const key = camp.spec.root_goal.success_predicate_ref;
      const row = this.store.db
        .prepare("SELECT id, fact_key, epistemic_status FROM facts WHERE id = ? AND campaign_id = ?")
        .get(factId, campaignId) as { id: string; fact_key: string | null; epistemic_status: string } | undefined;
      if (!row || row.fact_key !== key) {
        throw invalidInput("not_goal_claim", "fact is not the campaign success predicate");
      }
      const seq = this.appendEvent(campaignId, "control.changed", { command: "goal_verdict", verdict: "accepted", fact_id: factId }, actor);
      this.store.db
        .prepare(
          "UPDATE facts SET epistemic_status = 'accepted', source_grade = 'verified', validity = 'current', revision = revision + 1, updated_seq = ? WHERE id = ?",
        )
        .run(seq, factId);
      this.store.db
        .prepare(
          "UPDATE facts SET epistemic_status = 'disputed', validity = 'stale', revision = revision + 1 WHERE campaign_id = ? AND fact_key = ? AND id != ? AND epistemic_status = 'proposed'",
        )
        .run(campaignId, key, factId);
      this.bumpProgress(campaignId);
    });
  }
  /** Record an externally accepted flag without satisfying the root goal yet.
   *  Multi-flag platforms use this between partial progress and final accept. */
  acceptPartialGoalClaim(campaignId: string, text: string, actor: Actor, factId?: string): { proposition: string } {
    return this.store.transaction(() => {
      const camp = this.getCampaign(campaignId);
      const key = camp.spec.root_goal.success_predicate_ref;
      const target =
        factId ??
        (this.store.db
          .prepare(
            "SELECT id FROM facts WHERE campaign_id = ? AND fact_key = ? AND epistemic_status = 'proposed' ORDER BY created_seq DESC LIMIT 1",
          )
          .get(campaignId, key) as { id: string } | undefined)?.id;
      if (!target) throw invalidInput("no_goal_claim", "no pending success-predicate fact to accept partially");
      const row = this.store.db
        .prepare("SELECT proposition, fact_key FROM facts WHERE id = ? AND campaign_id = ?")
        .get(target, campaignId) as { proposition: string; fact_key: string | null } | undefined;
      if (!row || row.fact_key !== key) throw invalidInput("not_goal_claim", "fact is not the campaign success predicate");
      const seq = this.appendEvent(
        campaignId,
        "control.changed",
        { command: "goal_verdict", verdict: "accepted_partial", fact_id: target },
        actor,
      );
      this.store.db
        .prepare(
          "UPDATE facts SET fact_key = ?, epistemic_status = 'accepted', source_grade = 'verified', validity = 'current', revision = revision + 1, updated_seq = ? WHERE id = ?",
        )
        .run(`${key}_partial`, seq, target);
      this.store.db
        .prepare(
          "UPDATE facts SET epistemic_status = 'disputed', validity = 'stale', revision = revision + 1 WHERE campaign_id = ? AND fact_key = ? AND id != ? AND epistemic_status = 'proposed'",
        )
        .run(campaignId, key, target);
      const hint =
        `Platform accepted this flag as partial progress. It is correct, already scored, and must not be resubmitted. ` +
        `More flags remain. Submitted claim: ${row.proposition}. ${text.trim()} Continue searching for a different flag.`;
      const hintSeq = this.appendEvent(
        campaignId,
        "control.changed",
        { command: "hint", text: hint, verdict: "accepted_partial", fact_id: target },
        actor,
      );
      this.markRequested(campaignId, hintSeq);
      this.bumpProgress(campaignId);
      if (camp.state === "awaiting_verify") {
        transitionCampaign(camp.state, "active");
        this.store.db
          .prepare("UPDATE campaigns SET state = ?, admission_open = 1, epoch = epoch + 1, updated_at = ? WHERE id = ?")
          .run("active", nowIso(), campaignId);
        this.appendEvent(campaignId, "campaign.state_changed", { from: camp.state, to: "active" }, actor);
      } else {
        this.store.db.prepare("UPDATE campaigns SET epoch = epoch + 1, updated_at = ? WHERE id = ?").run(nowIso(), campaignId);
      }
      return { proposition: row.proposition };
    });
  }


  rejectGoalClaim(campaignId: string, text: string, actor: Actor, factId?: string): { proposition: string } {
    return this.store.transaction(() => {
      const camp = this.getCampaign(campaignId);
      const key = camp.spec.root_goal.success_predicate_ref;
      const target =
        factId ??
        (this.store.db
          .prepare(
            "SELECT id FROM facts WHERE campaign_id = ? AND fact_key = ? AND epistemic_status = 'proposed' ORDER BY created_seq DESC LIMIT 1",
          )
          .get(campaignId, key) as { id: string } | undefined)?.id;
      if (!target) throw invalidInput("no_goal_claim", "no pending success-predicate fact to reject");
      const row = this.store.db
        .prepare("SELECT proposition FROM facts WHERE id = ? AND campaign_id = ?")
        .get(target, campaignId) as { proposition: string } | undefined;
      if (!row) throw invalidInput("no_goal_claim", "pending fact missing");
      this.store.db
        .prepare(
          "UPDATE facts SET epistemic_status = 'disputed', validity = 'stale', revision = revision + 1 WHERE campaign_id = ? AND fact_key = ? AND epistemic_status = 'proposed'",
        )
        .run(campaignId, key);
      const hint = text.trim()
        ? `Human rejected the submitted flag. It is incorrect. Submitted claim: ${row.proposition}. ${text.trim()} Do not resubmit this value. Continue searching.`
        : `Human rejected the submitted flag. It is incorrect. Submitted claim: ${row.proposition}. Do not resubmit this value. Continue searching.`;
      const seq = this.appendEvent(
        campaignId,
        "control.changed",
        { command: "hint", text: hint, verdict: "rejected", fact_id: target },
        actor,
      );
      this.markRequested(campaignId, seq);
      this.bumpProgress(campaignId);
      if (camp.state === "awaiting_verify") {
        transitionCampaign(camp.state, "active");
        this.store.db
          .prepare("UPDATE campaigns SET state = ?, admission_open = 1, epoch = epoch + 1, updated_at = ? WHERE id = ?")
          .run("active", nowIso(), campaignId);
        this.appendEvent(campaignId, "campaign.state_changed", { from: camp.state, to: "active" }, actor);
      } else {
        this.store.db.prepare("UPDATE campaigns SET epoch = epoch + 1, updated_at = ? WHERE id = ?").run(nowIso(), campaignId);
      }
      return { proposition: row.proposition };
    });
  }

  persistReviseBudget(id: string, patch: { max_calls?: number; max_tokens?: number; max_cost_micro?: number }, actor: Actor): number {
    return this.store.transaction(() => {
      const camp = this.getCampaign(id);
      if (patch.max_calls !== undefined && patch.max_calls < 0) throw invalidInput("negative_budget", "max_calls < 0");
      if (patch.max_tokens !== undefined && patch.max_tokens < 0) throw invalidInput("negative_budget", "max_tokens < 0");
      if (patch.max_cost_micro !== undefined && patch.max_cost_micro < 0) throw invalidInput("negative_budget", "max_cost_micro < 0");
      const spec = camp.spec;
      if (patch.max_calls !== undefined) spec.budget.max_calls = patch.max_calls;
      if (patch.max_tokens !== undefined) spec.budget.max_tokens = patch.max_tokens;
      if (patch.max_cost_micro !== undefined) spec.budget.max_cost_micro = patch.max_cost_micro;
      this.store.db.prepare("UPDATE campaigns SET spec_json = ?, epoch = epoch + 1, updated_at = ? WHERE id = ?").run(asJson(spec), nowIso(), id);
      if (patch.max_calls !== undefined) {
        this.store.db
          .prepare("UPDATE budget_accounts SET total_calls = ?, free_calls = MAX(0, ? - spent_calls - reserved_calls - liability_calls) WHERE campaign_id = ?")
          .run(patch.max_calls, patch.max_calls, id);
      }
      if (patch.max_tokens !== undefined) {
        this.store.db
          .prepare("UPDATE budget_accounts SET total_tokens = ?, free_tokens = MAX(0, ? - spent_tokens - reserved_tokens - liability_tokens) WHERE campaign_id = ?")
          .run(patch.max_tokens, patch.max_tokens, id);
      }
      const seq = this.appendEvent(id, "control.changed", { command: "revise_budget", patch }, actor);
      this.markRequested(id, seq);
      return this.getCampaign(id).epoch;
    });
  }

  persistReviseScope(id: string, scope_version: string, actor: Actor): number {
    return this.store.transaction(() => {
      const camp = this.getCampaign(id);
      camp.spec.scope_version = scope_version;
      this.store.db.prepare("UPDATE campaigns SET spec_json = ?, epoch = epoch + 1, updated_at = ? WHERE id = ?").run(asJson(camp.spec), nowIso(), id);
      const seq = this.appendEvent(id, "control.changed", { command: "revise_scope", scope_version }, actor);
      this.markRequested(id, seq);
      return this.getCampaign(id).epoch;
    });
  }

  haltAdmission(campaignId: string, reason: string): void {
    this.store.db
      .prepare("UPDATE campaigns SET admission_open = 0, updated_at = ? WHERE id = ?")
      .run(nowIso(), campaignId);
    this.appendEvent(campaignId, "control.changed", { command: "halt_admission", reason }, { kind: "controller", id: "fault" });
  }

  registerOperation(campaignId: string, invocationId: string, executionId: string, state = "running"): void {
    this.store.db
      .prepare(
        `INSERT INTO operations(execution_id, campaign_id, invocation_id, state, next_poll_at, created_at)
         VALUES (?, ?, ?, ?, NULL, ?)
         ON CONFLICT(execution_id) DO UPDATE SET
           campaign_id = excluded.campaign_id,
           invocation_id = excluded.invocation_id,
           state = excluded.state`,
      )
      .run(executionId, campaignId, invocationId, state, nowIso());
  }

  getOperation(executionId: string): Record<string, unknown> | undefined {
    return this.store.db.prepare("SELECT * FROM operations WHERE execution_id = ?").get(executionId) as Record<string, unknown> | undefined;
  }

  listOperations(campaignId: string): Record<string, unknown>[] {
    return this.store.db
      .prepare(
        `SELECT o.execution_id, o.campaign_id, o.invocation_id, o.state, o.next_poll_at, o.created_at,
                i.purpose, i.effect_class, i.state AS invocation_state, i.external_id
         FROM operations o
         LEFT JOIN invocations i ON i.id = o.invocation_id
         WHERE o.campaign_id = ?
         ORDER BY o.created_at ASC`,
      )
      .all(campaignId) as Record<string, unknown>[];
  }

  updateOperationState(executionId: string, state: string, nextPollAt: string | null = null): void {
    this.store.db
      .prepare("UPDATE operations SET state = ?, next_poll_at = ? WHERE execution_id = ?")
      .run(state, nextPollAt, executionId);
  }

  acquireResourceLock(campaignId: string, lockKey: string, invocationId: string, effectKnown: boolean): boolean {
    try {
      this.store.db
        .prepare("INSERT INTO resource_locks(lock_key, campaign_id, invocation_id, effect_known, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(lockKey, campaignId, invocationId, effectKnown ? 1 : 0, nowIso());
      return true;
    } catch {
      return false;
    }
  }

  listResourceLocks(campaignId?: string): { lock_key: string; campaign_id: string; invocation_id: string | null; effect_known: number }[] {
    if (campaignId) {
      return this.store.db
        .prepare("SELECT lock_key, campaign_id, invocation_id, effect_known FROM resource_locks WHERE campaign_id = ?")
        .all(campaignId) as { lock_key: string; campaign_id: string; invocation_id: string | null; effect_known: number }[];
    }
    return this.store.db
      .prepare("SELECT lock_key, campaign_id, invocation_id, effect_known FROM resource_locks")
      .all() as { lock_key: string; campaign_id: string; invocation_id: string | null; effect_known: number }[];
  }

  releaseResourceLocksForInvocation(campaignId: string, invocationId: string): void {
    this.store.db
      .prepare("DELETE FROM resource_locks WHERE campaign_id = ? AND invocation_id = ?")
      .run(campaignId, invocationId);
  }

  /** Known-effect locks only. Lease expiry / run finish must not call the unknown variant. */
  releaseKnownResourceLocks(campaignId: string, invocationId: string): void {
    this.store.db
      .prepare("DELETE FROM resource_locks WHERE campaign_id = ? AND invocation_id = ? AND effect_known = 1")
      .run(campaignId, invocationId);
  }

  releaseCampaignResourceLocks(campaignId: string): void {
    this.store.db.prepare("DELETE FROM resource_locks WHERE campaign_id = ?").run(campaignId);
  }

  explainStep(campaignId: string, stepId: string): Record<string, unknown> {
    const step = this.store.db.prepare("SELECT * FROM steps WHERE id = ? AND campaign_id = ?").get(stepId, campaignId) as
      | Record<string, unknown>
      | undefined;
    if (!step) throw invalidInput("step_not_found", "step not found");
    const runs = this.store.db
      .prepare("SELECT id, state, end_reason, outcome_json, attempt_no FROM task_runs WHERE step_id = ? ORDER BY attempt_no")
      .all(stepId) as Record<string, unknown>[];
    return {
      step_id: stepId,
      status: step.status,
      blocked_reason: step.blocked_reason,
      last_failure: step.last_failure,
      reopen_rule: step.reopen_rule_json,
      attempt_count: step.attempt_count,
      ready_since: step.ready_since,
      preconditions: step.preconditions_json,
      eligible: step.status === "ready",
      runs,
    };
  }

  admissionOpen(campaignId: string): boolean {
    const row = this.store.db.prepare("SELECT admission_open, state, cancel_epoch FROM campaigns WHERE id = ?").get(campaignId) as
      | { admission_open: number; state: string; cancel_epoch: number }
      | undefined;
    if (!row) return false;
    return (
      row.admission_open === 1 &&
      row.state !== "cancelled" &&
      row.state !== "paused" &&
      row.state !== "completed" &&
      row.state !== "blocked"
    );
  }

  submit(
    campaignId: string,
    producerId: string,
    submissionId: string,
    payload: unknown,
    apply: () => IdempotentResult,
  ): IdempotentResult {
    return this.store.transaction(() => {
      const payloadHash = hashJson(payload);
      const existing = this.store.db
        .prepare("SELECT payload_hash, result_json FROM submissions WHERE campaign_id = ? AND producer_id = ? AND submission_id = ?")
        .get(campaignId, producerId, submissionId) as { payload_hash: string; result_json: string } | undefined;
      if (existing) {
        if (existing.payload_hash !== payloadHash) {
          throw conflict("submission_conflict", "same submission_id with different payload", {
            campaignId,
            producerId,
            submissionId,
          });
        }
        const replayed = fromJson<IdempotentResult>(existing.result_json, { status: "ok", canonical_ids: {}, seq: 0 });
        return { ...replayed, status: "replayed" };
      }
      const result = apply();
      this.store.db
        .prepare(
          "INSERT INTO submissions(campaign_id, producer_id, submission_id, payload_hash, result_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(campaignId, producerId, submissionId, payloadHash, asJson(result), nowIso());
      return result;
    });
  }

  async putArtifact(campaignId: string, body: string | Buffer, mime: string, producerAttempt?: string): Promise<StoredArtifact> {
    const stored = await this.artifacts.put(campaignId, body, mime);
    this.commitArtifact(stored, producerAttempt);
    return stored;
  }

  commitArtifact(stored: StoredArtifact, producerAttempt?: string): void {
    this.store.transaction(() => {
      this.store.db
        .prepare(
          `INSERT OR IGNORE INTO artifacts(id, campaign_id, hash, size, mime, path, producer_attempt, integrity_state, truncated, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'complete', 0, ?)`,
        )
        .run(stored.id, stored.campaign_id, stored.hash, stored.size, stored.mime, stored.path, producerAttempt ?? null, nowIso());
    });
  }

  listArtifacts(campaignId: string): Record<string, unknown>[] {
    return this.store.db.prepare("SELECT * FROM artifacts WHERE campaign_id = ?").all(campaignId) as Record<string, unknown>[];
  }

  scanOrphanArtifacts(campaignId: string): {
    path: string;
    hash: string | null;
    incomplete: boolean;
    registered: boolean;
  }[] {
    const registered = new Set(
      this.listArtifacts(campaignId)
        .map((r) => String(r.path))
        .concat(this.listArtifacts(campaignId).map((r) => String(r.hash))),
    );
    return this.artifacts.listOnDisk(campaignId).map((d) => ({
      path: d.path,
      hash: d.hash,
      incomplete: d.incomplete,
      registered: registered.has(d.path) || (d.hash !== null && registered.has(d.hash)),
    }));
  }

  reclaimOrphans(campaignId: string): { reclaimed: number; incomplete: number } {
    let reclaimed = 0;
    let incomplete = 0;
    for (const row of this.scanOrphanArtifacts(campaignId)) {
      if (row.incomplete) {
        incomplete += 1;
        continue;
      }
      if (row.registered || !row.hash) continue;
      if (!this.artifacts.verify(row.path, row.hash)) {
        incomplete += 1;
        continue;
      }
      const disk = this.artifacts.listOnDisk(campaignId).find((d) => d.path === row.path);
      this.store.db
        .prepare(
          `INSERT OR IGNORE INTO artifacts(id, campaign_id, hash, size, mime, path, producer_attempt, integrity_state, truncated, created_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL, 'orphan', 0, ?)`,
        )
        .run(`art_${row.hash}`, campaignId, row.hash, disk?.size ?? 0, "application/octet-stream", row.path, nowIso());
      this.store.db.prepare("UPDATE artifacts SET integrity_state = 'orphan' WHERE id = ? AND integrity_state != 'complete'").run(`art_${row.hash}`);
      reclaimed += 1;
    }
    return { reclaimed, incomplete };
  }

  snapshotReadSet(campaignId: string, refs: { table: string; id: string }[]): ReadSetEntry[] {
    const allowed = new Set(["goals", "steps", "facts", "findings", "coverage_items", "observations"]);
    return refs.map((r) => {
      if (!allowed.has(r.table)) throw invalidInput("read_set_table", `table ${r.table} is not in a decide read-set`);
      const row = this.store.db
        .prepare(`SELECT revision FROM ${r.table} WHERE id = ? AND campaign_id = ?`)
        .get(r.id, campaignId) as { revision: number } | undefined;
      if (!row) throw invalidInput("read_set_missing", `${r.table} ${r.id} not in campaign`);
      return { table: r.table, id: r.id, revision: row.revision };
    });
  }

  readSetConflicts(campaignId: string, readSet: ReadSetEntry[]): ReadSetEntry | null {
    const allowed = new Set(["goals", "steps", "facts", "findings", "coverage_items", "observations"]);
    for (const entry of readSet) {
      if (!allowed.has(entry.table)) return entry;
      const row = this.store.db
        .prepare(`SELECT revision FROM ${entry.table} WHERE id = ? AND campaign_id = ?`)
        .get(entry.id, campaignId) as { revision: number } | undefined;
      if (!row || row.revision !== entry.revision) return entry;
    }
    return null;
  }

  recordObservation(args: {
    campaign_id: string;
    producer_id: string;
    submission_id: string;
    run_id: string;
    attempt_id: string;
    subject: string;
    body: unknown;
    artifact_refs: string[];
    conditions: Record<string, unknown>;
    env_rev: string;
    identity_ref?: string;
    skip_progress?: boolean;
    /** Internal: raw tool dumps pass false; the fragment end requests review once. */
    request_review?: boolean;
    /** Worker writes carry their lease; the write transaction re-verifies it. */
    lease?: RunLease;
    /** Explicit provenance for this write (C11). Production worker paths use
     *  `{ source: "worker", run: lease }`; seeding may use `system`. */
    authority?: WriteAuthority;
  }): IdempotentResult {
    return this.submit(args.campaign_id, args.producer_id, args.submission_id, args, () => {
      this.assertRun(args.campaign_id, args.run_id);
      this.assertWriteAuthority(args.campaign_id, args.authority, args.lease, args.run_id);
      const now = nowIso();
      const id = newId("obs");
      const seq = this.appendEvent(
        args.campaign_id,
        "observation.recorded",
        { observation_id: id, subject: args.subject },
        { kind: "worker", id: args.run_id },
        id,
        args.submission_id,
      );
      this.store.db
        .prepare(
          `INSERT INTO observations(id, campaign_id, schema_version, revision, created_at, created_seq, updated_seq, source_run_id, source_submission_id, attempt_id, artifact_refs_json, observed_at, subject, identity_ref, conditions_json, env_rev, collector_version, body_json)
           VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'p0', ?)`,
        )
        .run(
          id,
          args.campaign_id,
          SCHEMA_VERSION,
          now,
          seq,
          seq,
          args.run_id,
          args.submission_id,
          args.attempt_id,
          asJson(args.artifact_refs),
          now,
          args.subject,
          typeof args.identity_ref === "string" && args.identity_ref.trim().length > 0 ? args.identity_ref.trim() : null,
          asJson(args.conditions),
          args.env_rev,
          asJson(args.body),
        );
      this.indexMemoryTx(
        args.campaign_id,
        args.subject.startsWith("tool_raw:") ? "tool_trace" : "observation",
        id,
        args.run_id,
        args.subject,
        typeof args.body === "string" ? args.body : asJson(args.body).replace(/\\[nrt]/g, " "),
      );
      if (!args.skip_progress) this.bumpProgress(args.campaign_id);
      if (args.request_review !== false) this.markRequested(args.campaign_id, seq);
      return { status: "ok", canonical_ids: { observation_id: id }, seq };
    });
  }

  submitFact(args: {
    campaign_id: string;
    producer_id: string;
    submission_id: string;
    run_id: string;
    proposition: string;
    fact_key?: string;
    support_refs: string[];
    conditions: Record<string, unknown>;
    env_rev?: string;
    identity_ref?: string;
    source_grade?: FactSourceGrade;
    /** Internal: Decide-applied hypotheses pass false; their batch is the review. */
    request_review?: boolean;
    /** Worker writes carry their lease; the write transaction re-verifies it. */
    lease?: RunLease;
    /** Explicit provenance for this write (C11). */
    authority?: WriteAuthority;
  }): IdempotentResult {
    return this.submit(args.campaign_id, args.producer_id, args.submission_id, args, (): IdempotentResult => {
      this.assertRun(args.campaign_id, args.run_id);
      this.assertWriteAuthority(args.campaign_id, args.authority, args.lease, args.run_id);
      const supportOk = args.support_refs.length > 0 && this.refsExist(args.campaign_id, args.support_refs);
      if (!supportOk) {
        return {
          status: "ok" as const,
          canonical_ids: {} as Record<string, string>,
          seq: this.getCampaign(args.campaign_id).event_head,
          reason: "rejected",
          extra: { submit_status: "rejected" satisfies SubmitFactResultStatus, detail: "missing_evidence" },
        };
      }
      const grade: FactSourceGrade = args.source_grade ?? "observed";
      if (grade === "verified") {
        throw denied("fact_verified_forbidden", "submit_fact cannot mark verified");
      }
      const now = nowIso();
      const id = newId("fact");
      let epistemic: EpistemicStatus = "accepted";
      let submitStatus: SubmitFactResultStatus = "accepted_as_observation";
      const campSpec = this.getCampaign(args.campaign_id).spec;
      const successKey = campSpec.root_goal.success_predicate_ref;
      const isGoalClaim = Boolean(args.fact_key && args.fact_key === successKey);
      // derived stays proposed everywhere. A root-goal observation parks for
      // external acceptance only on goal_seeking tasks under the strict policy;
      // assessment matches are ordinary facts (still never verified).
      if (grade === "derived" || (isGoalClaim && goalClaimReviewable(campSpec))) {
        epistemic = "proposed";
        submitStatus = "pending_verification";
      }
      const opposite = grade === "derived" ? undefined : this.findOpposite(args.campaign_id, args.proposition, args.fact_key);
      if (opposite) {
        epistemic = "disputed";
        this.store.db.prepare("UPDATE facts SET epistemic_status = 'disputed', revision = revision + 1 WHERE id = ?").run(opposite);
      }
      const seq = this.appendEvent(
        args.campaign_id,
        "fact.accepted",
        { fact_id: id, epistemic, grade, submit_status: submitStatus },
        { kind: "worker", id: args.run_id },
        id,
        args.submission_id,
      );
      this.store.db
        .prepare(
          `INSERT INTO facts(id, campaign_id, schema_version, revision, created_at, created_seq, updated_seq, source_run_id, source_submission_id, proposition, fact_key, epistemic_status, source_grade, validity, support_refs_json, counter_refs_json, conditions_json, env_rev, observed_at, identity_ref)
           VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'current', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          args.campaign_id,
          SCHEMA_VERSION,
          now,
          seq,
          seq,
          args.run_id,
          args.submission_id,
          args.proposition,
          args.fact_key ?? null,
          epistemic,
          grade,
          asJson(args.support_refs),
          asJson(opposite ? [opposite] : []),
          asJson(args.conditions),
          args.env_rev ?? null,
          now,
          typeof args.identity_ref === "string" && args.identity_ref.trim().length > 0 ? args.identity_ref.trim() : null,
        );
      this.indexMemoryTx(args.campaign_id, "fact", id, args.run_id, args.fact_key ?? "", args.proposition);
      if (grade !== "derived") this.bumpProgress(args.campaign_id);
      if (args.request_review !== false) this.markRequested(args.campaign_id, seq);
      this.recomputeStepReadiness(args.campaign_id);
      return {
        status: "ok",
        canonical_ids: { fact_id: id },
        seq,
        extra: { submit_status: submitStatus, epistemic },
      };
    });
  }

  submitFinding(args: {
    campaign_id: string;
    producer_id: string;
    submission_id: string;
    run_id: string;
    claim: string;
    evidence_refs: string[];
    dedup_key: string;
    /** Internal: Decide-applied writes pass false. */
    request_review?: boolean;
    impact?: string;
    scope?: Record<string, unknown>;
    conditions?: Record<string, unknown>;
    severity?: string;
    cwe?: string;
    cvss?: number;
    poc_ref?: string;
    reproduction?: string;
    model_confidence?: number;
    /** Worker writes carry their lease; the write transaction re-verifies it. */
    lease?: RunLease;
    /** Explicit provenance for this write (C11). */
    authority?: WriteAuthority;
  }): IdempotentResult {
    return this.submit(args.campaign_id, args.producer_id, args.submission_id, args, (): IdempotentResult => {
      this.assertRun(args.campaign_id, args.run_id);
      this.assertWriteAuthority(args.campaign_id, args.authority, args.lease, args.run_id);
      if (args.evidence_refs.length === 0 || !this.refsExist(args.campaign_id, args.evidence_refs)) {
        return {
          status: "ok" as const,
          canonical_ids: {} as Record<string, string>,
          seq: this.getCampaign(args.campaign_id).event_head,
          reason: "rejected",
          extra: { status: "rejected", detail: "missing_evidence" },
        };
      }
      const existing = this.store.db
        .prepare("SELECT id, status FROM findings WHERE campaign_id = ? AND dedup_key = ?")
        .get(args.campaign_id, args.dedup_key) as { id: string; status: string } | undefined;
      if (existing) {
        return {
          status: "ok",
          canonical_ids: { finding_id: existing.id },
          seq: this.getCampaign(args.campaign_id).event_head,
          extra: { status: existing.status, deduped: true },
        };
      }
      const id = newId("find");
      const now = nowIso();
      const seq = this.appendEvent(
        args.campaign_id,
        "finding.proposed",
        { finding_id: id, claim: args.claim },
        { kind: "worker", id: args.run_id },
        id,
        args.submission_id,
      );
      const scopeObj =
        args.scope && typeof args.scope === "object" && !Array.isArray(args.scope) ? args.scope : {};
      const baseConditions =
        args.conditions && typeof args.conditions === "object" && !Array.isArray(args.conditions) ? args.conditions : {};
      const mergedConditions: Record<string, unknown> = { ...baseConditions };
      if (typeof args.severity === "string" && args.severity.trim().length > 0) mergedConditions.severity = args.severity.trim();
      if (typeof args.cwe === "string" && args.cwe.trim().length > 0) mergedConditions.cwe = args.cwe.trim();
      if (typeof args.cvss === "number" && Number.isFinite(args.cvss)) mergedConditions.cvss = args.cvss;
      if (typeof args.poc_ref === "string" && args.poc_ref.trim().length > 0) mergedConditions.poc_ref = args.poc_ref.trim();
      if (typeof args.reproduction === "string" && args.reproduction.trim().length > 0) mergedConditions.reproduction = args.reproduction;
      this.store.db
        .prepare(
          `INSERT INTO findings(id, campaign_id, schema_version, revision, created_at, created_seq, updated_seq, source_run_id, source_submission_id, claim, scope_json, conditions_json, evidence_refs_json, verification_refs_json, status, dedup_key, impact, confidence_model)
           VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 'suspected', ?, ?, ?)`,
        )
        .run(
          id,
          args.campaign_id,
          SCHEMA_VERSION,
          now,
          seq,
          seq,
          args.run_id,
          args.submission_id,
          args.claim,
          asJson(scopeObj),
          asJson(mergedConditions),
          asJson(args.evidence_refs),
          args.dedup_key,
          args.impact ?? null,
          args.model_confidence != null ? String(args.model_confidence) : null,
        );
      this.indexMemoryTx(
        args.campaign_id,
        "finding",
        id,
        args.run_id,
        args.dedup_key,
        `${args.claim} ${args.impact ?? ""} ${asJson(scopeObj)} ${asJson(mergedConditions)}`,
      );
      if (args.request_review !== false) this.markRequested(args.campaign_id, seq);
      return { status: "ok", canonical_ids: { finding_id: id }, seq, extra: { status: "suspected" } };
    });
  }

  setFindingStatus(campaignId: string, findingId: string, to: FindingStatus, actor: Actor): void {
    this.store.transaction(() => {
      const row = this.store.db.prepare("SELECT status FROM findings WHERE id = ? AND campaign_id = ?").get(findingId, campaignId) as
        | { status: FindingStatus }
        | undefined;
      if (!row) throw invalidInput("finding_not_found", "finding not found");
      transitionFinding(row.status, to);
      this.store.db.prepare("UPDATE findings SET status = ?, revision = revision + 1 WHERE id = ?").run(to, findingId);
      this.appendEvent(campaignId, "finding.status_changed", { finding_id: findingId, from: row.status, to }, actor, findingId);
    });
  }

  /** Current revision of any entity in the campaign, or null when absent. */
  entityRevisionFor(campaignId: string, id: string): number | null {
    for (const table of ["goals", "steps", "facts", "findings", "coverage_items", "observations"]) {
      const row = this.store.db.prepare(`SELECT revision FROM ${table} WHERE id = ? AND campaign_id = ?`).get(id, campaignId) as
        | { revision: number }
        | undefined;
      if (row) return row.revision;
    }
    return null;
  }

  /**
   * Fingerprint resolution for propose_step. Explicit fingerprints pass through
   * unchanged. Otherwise: if a live step still carries the legacy default
   * (kind|method|question), merge into it; only then mint the richer default
   * that also binds goal refs, evidence refs and preconditions — so the same
   * question at a different goal or with different evidence never merges.
   */
  stepFingerprintResolve(
    campaignId: string,
    step: {
      kind: string;
      methodFamily: string;
      question: string;
      goalRefs: string[];
      inputRefs: { id: string }[];
      preconditions: unknown;
      explicit?: string;
    },
  ): string {
    if (step.explicit) return step.explicit;
    const legacy = legacyStepFingerprint(step.kind, step.methodFamily, step.question);
    const legacyHit = this.store.db
      .prepare("SELECT id FROM steps WHERE campaign_id = ? AND fingerprint = ? AND status != 'retired'")
      .get(campaignId, legacy);
    if (legacyHit) return legacy;
    return defaultStepFingerprint(step);
  }

  proposeStepDirect(args: {
    campaign_id: string;
    producer_id: string;
    submission_id: string;
    run_id?: string;
    question: string;
    kind: StepKind;
    goal_refs: string[];
    preconditions: PredicateExpr;
    method_family: string;
    expected_observations: string[];
    completion_criteria: string;
    fingerprint: string;
    reopen_rule: WakeCondition;
    branch_id?: string;
    input_refs?: { id: string; revision: number }[];
    priority?: number;
    /** Resource declarations used by the claim-time conflict check. */
    resource_claims?: { key: string; mode: "shared" | "exclusive" }[];
    /** Internal: Decide-applied plan steps pass false; the batch is the review. */
    request_review?: boolean;
    retry_reason?: string;
    /** Worker writes carry their lease; the write transaction re-verifies it. */
    lease?: RunLease;
    /** Explicit provenance for this write (C11). */
    authority?: WriteAuthority;
  }): IdempotentResult {
    return this.submit(args.campaign_id, args.producer_id, args.submission_id, args, (): IdempotentResult => {
      this.assertWriteAuthority(args.campaign_id, args.authority, args.lease, args.run_id);
      this.assertRefsSameCampaign(args.campaign_id, args.goal_refs);
      if (args.input_refs) {
        for (const ref of args.input_refs) {
          this.assertEntityCampaign(args.campaign_id, ref.id);
        }
      }
      const dup = this.store.db
        .prepare("SELECT id, status, attempt_count FROM steps WHERE campaign_id = ? AND fingerprint = ? AND status != 'retired'")
        .get(args.campaign_id, args.fingerprint) as { id: string; status: string; attempt_count: number } | undefined;
      if (dup) {
        if (args.retry_reason) {
          this.store.db
            .prepare("UPDATE steps SET retry_reason = ?, revision = revision + 1 WHERE id = ?")
            .run(args.retry_reason, dup.id);
        }
        return {
          status: "ok" as const,
          canonical_ids: { step_id: dup.id } as Record<string, string>,
          seq: this.getCampaign(args.campaign_id).event_head,
          extra: { merged: true, attempt_count: dup.attempt_count },
        };
      }
      const id = newId("step");
      const branch = args.branch_id ?? newId("br");
      const now = nowIso();
      const seq = this.appendEvent(
        args.campaign_id,
        "step.proposed",
        { step_id: id, question: args.question, kind: args.kind },
        { kind: "worker", id: args.run_id ?? args.producer_id },
        id,
        args.submission_id,
      );
      const ready = this.preconditionValue(args.campaign_id, args.preconditions);
      let status: StepStatus = "proposed";
      let blocked: string | null = null;
      if (ready === "true") status = "ready";
      else if (ready === "unknown" || ready === "false") {
        status = "blocked";
        blocked = ready === "unknown" ? "unknown_precondition" : "precondition_false";
      }
      this.store.db
        .prepare(
          `INSERT INTO steps(id, campaign_id, schema_version, revision, created_at, created_seq, updated_seq, source_run_id, source_submission_id, branch_id, kind, question, goal_refs_json, input_refs_json, preconditions_json, method_family, expected_observations_json, completion_criteria, resource_claims_json, budget_hint_json, fingerprint, reopen_rule_json, status, priority, ready_since, attempt_count, retry_reason, blocked_reason)
           VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(
          id,
          args.campaign_id,
          SCHEMA_VERSION,
          now,
          seq,
          seq,
          args.run_id ?? null,
          args.submission_id,
          branch,
          args.kind,
          args.question,
          asJson(args.goal_refs),
          asJson(args.input_refs ?? []),
          asJson(args.preconditions),
          args.method_family,
          asJson(args.expected_observations),
          args.completion_criteria,
          asJson(args.resource_claims ?? []),
          args.fingerprint,
          asJson(args.reopen_rule),
          status,
          args.priority ?? 100,
          status === "ready" ? now : null,
          args.retry_reason ?? null,
          blocked,
        );
      if (status === "ready") {
        this.appendEvent(args.campaign_id, "step.ready", { step_id: id }, { kind: "controller", id: "scheduler" }, id);
      } else if (status === "blocked") {
        this.appendEvent(args.campaign_id, "step.blocked", { step_id: id, reason: blocked }, { kind: "controller", id: "scheduler" }, id);
      }
      if (args.request_review !== false) this.markRequested(args.campaign_id, seq);
      return { status: "ok", canonical_ids: { step_id: id, branch_id: branch }, seq, extra: { step_status: status } };
    });
  }

  applyProposalBatch(args: {
    campaign_id: string;
    producer_id: string;
    submission_id: string;
    run_id: string;
    operations: unknown;
    no_change_reason?: string;
    read_set?: ReadSetEntry[];
    /** Internal: the graph snapshot the Decide run actually saw (H). The model
     *  never sends this; the worker fills it from the context manifest. */
    reviewed_through_seq?: number;
    /** Worker writes carry their lease; the write transaction re-verifies it. */
    lease?: RunLease;
    /** Explicit provenance for this write (C11). */
    authority?: WriteAuthority;
  }): IdempotentResult {
    return this.submit(args.campaign_id, args.producer_id, args.submission_id, args, () => {
      this.assertWriteAuthority(args.campaign_id, args.authority, args.lease, args.run_id);
      const camp = this.getCampaign(args.campaign_id);
      if (!camp.spec.execution_policy?.concurrent_decide && args.read_set && args.read_set.length > 0) {
        const conflictEntry = this.readSetConflicts(args.campaign_id, args.read_set);
        if (conflictEntry) {
          throw conflict("read_set_conflict", "relevant entity revision changed", {
            table: conflictEntry.table,
            id: conflictEntry.id,
            expected_revision: conflictEntry.revision,
          });
        }
      }
      // Only confirm what the model could actually have read. Inputs that
      // arrived during the run (seq > H) stay unreviewed and retrigger Decide.
      const H = Math.max(camp.reviewed_seq, args.reviewed_through_seq ?? camp.event_head);
      const readSetJson = asJson(args.read_set ?? []);
      const ops = parseProposalOps(args.operations);
      if (ops.length === 0) {
        const seq = this.appendEvent(args.campaign_id, "decision.committed", { no_change: true }, { kind: "worker", id: args.run_id });
        this.store.db
          .prepare(
            "INSERT INTO decision_runs(id, campaign_id, run_id, read_set_json, operations_json, committed, reviewed_seq, reason, created_at) VALUES (?, ?, ?, ?, '[]', 1, ?, ?, ?)",
          )
          .run(newId("dec"), args.campaign_id, args.run_id, readSetJson, H, args.no_change_reason ?? "no_change", nowIso());
        // A no_change with a live frontier means "the plan still fits", not
        // "the search is idle" — only an empty frontier spends review budget.
        const frontierEmpty = this.counts(args.campaign_id).frontier === 0;
        this.store.db
          .prepare("UPDATE campaigns SET reviewed_seq = MAX(reviewed_seq, ?), empty_reviews = empty_reviews + ?, updated_at = ? WHERE id = ?")
          .run(H, frontierEmpty ? 1 : 0, nowIso(), args.campaign_id);
        return { status: "ok", canonical_ids: {}, seq, extra: { no_change: true } };
      }
      const ids: Record<string, string> = {};
      const warnings: Record<string, unknown>[] = [];
      let seq = camp.event_head;
      let material = false;
      // Inner writes inherit the batch's proven authority; a bare system batch
      // says so explicitly instead of silently taking the trusted path.
      const inheritedAuthority: WriteAuthority =
        args.authority ??
        (args.lease
          ? { source: "worker", producer: args.run_id, run: args.lease }
          : { source: "system", producer: "applyProposalBatch", reason: "decision_batch_inner_write" });
      for (const op of ops) {
        const applied = this.applyOneOp(args.campaign_id, args.run_id, args.submission_id, op, ids, warnings, inheritedAuthority);
        seq = applied.seq;
        if (applied.material) {
          material = true;
        }
      }
      this.store.db
        .prepare(
          "INSERT INTO decision_runs(id, campaign_id, run_id, read_set_json, operations_json, committed, reviewed_seq, reason, created_at) VALUES (?, ?, ?, ?, ?, 1, ?, NULL, ?)",
        )
        .run(newId("dec"), args.campaign_id, args.run_id, readSetJson, asJson(ops), H, nowIso());
      if (material) {
        this.store.db
          .prepare("UPDATE campaigns SET reviewed_seq = MAX(reviewed_seq, ?), empty_reviews = 0, updated_at = ? WHERE id = ?")
          .run(H, nowIso(), args.campaign_id);
      } else {
        this.store.db
          .prepare("UPDATE campaigns SET reviewed_seq = MAX(reviewed_seq, ?), updated_at = ? WHERE id = ?")
          .run(H, nowIso(), args.campaign_id);
      }
      this.appendEvent(
        args.campaign_id,
        "decision.committed",
        { ops: ops.map((o) => o.op), ...(warnings.length > 0 ? { warnings_count: warnings.length } : {}) },
        { kind: "worker", id: args.run_id },
      );
      return {
        status: "ok",
        canonical_ids: ids,
        seq,
        ...(warnings.length > 0 ? { extra: { warnings } } : {}),
      };
    });
  }

  failDecision(campaignId: string, runId: string, reason: string): void {
    this.store.db
      .prepare(
        "INSERT INTO decision_runs(id, campaign_id, run_id, read_set_json, operations_json, committed, reviewed_seq, reason, created_at) VALUES (?, ?, ?, '[]', '[]', 0, NULL, ?, ?)",
      )
      .run(newId("dec"), campaignId, runId, reason, nowIso());
  }

  /** True when the candidate's resource claims conflict with a running step's. */
  private resourceConflicts(campaignId: string, candidateStepId: string, candidateClaimsJson: string): boolean {
    let cand: { key?: unknown; mode?: unknown }[] = [];
    try {
      const v = JSON.parse(candidateClaimsJson) as unknown;
      if (Array.isArray(v)) cand = v;
    } catch {
      cand = [];
    }
    if (cand.length === 0) return false;
    const running = this.store.db
      .prepare(
        `SELECT s.id, s.resource_claims_json FROM steps s
         JOIN task_runs tr ON tr.id = s.active_run_id
         WHERE s.campaign_id = ? AND tr.state IN ('claimed','running')`,
      )
      .all(campaignId) as { id: string; resource_claims_json: string }[];
    for (const row of running) {
      if (row.id === candidateStepId) continue;
      let other: { key?: unknown; mode?: unknown }[] = [];
      try {
        const v = JSON.parse(row.resource_claims_json || "[]") as unknown;
        if (Array.isArray(v)) other = v;
      } catch {
        other = [];
      }
      for (const c of cand) {
        for (const o of other) {
          if (typeof c.key === "string" && c.key === o.key && (c.mode === "exclusive" || o.mode === "exclusive")) return true;
        }
      }
    }
    return false;
  }

  /**
   * Claim one ready step with a fresh run. Admission authority is the live run
   * set plus recovery slots (expired runs with unaccounted external calls still
   * hold their slot, I07), capped by the campaign's execution_policy, plus a
   * per-step CAS: a step runs at most one active run. The caller must prove
   * current controller ownership: claim is refused inside the same transaction
   * when the controller lock has moved on (L01). Decide/Execute mutual
   * exclusion is enforced here, not just by engine call order (L14).
   * The legacy campaigns.execute_* fields are still written for old readers
   * but no longer gate admission.
   */
  claimNextStep(
    campaignId: string,
    ctrl: ControllerLease,
    fenceSeed: number,
    leaseMs = 60 * 60_000,
  ): { step_id: string; run_id: string; fence: number; controller_generation: number; kind: StepKind; question: string; attempt_no: number } | null {
    return this.store.transaction(() => {
      if (!this.controllerLeaseValidTx(ctrl)) {
        this.appendEvent(campaignId, "run.lease_rejected", { op: "claim_execute", generation: ctrl.generation }, { kind: "controller", id: ctrl.owner });
        return null;
      }
      if (!this.admissionOpen(campaignId)) return null;
      const camp = this.getCampaign(campaignId);
      if (camp.state === "cancelled" || camp.state === "paused" || camp.state === "budget_paused" || camp.state === "completed") {
        return null;
      }
      // Revoke expired runs before counting: a slot is reused only after the
      // old run is fenced off, and only when no unknown external calls remain.
      this.revokeExpiredRunsTx(campaignId);
      const maxWorkers = Math.max(1, Math.min(8, camp.spec.execution_policy?.max_execute_workers ?? 1));
      const occupied = this.occupiedExecuteSlotsTx(campaignId);
      if (occupied >= maxWorkers) return null;
      if (!camp.spec.execution_policy?.concurrent_decide && this.liveDecideExistsTx(campaignId)) return null;
      this.recomputeStepReadiness(campaignId);
      // Skip steps whose declared resources conflict with a running step's.
      // First version: exclusive beats anything on the same key; shared+shared
      // is fine. The claim CAS below stays the concurrency authority.
      const skip = new Set<string>();
      let step: { id: string; kind: StepKind; question: string; attempt_count: number; revision: number } | undefined;
      for (let tries = 0; tries < 16; tries++) {
        const fairId = pickFairReadyStep(this, campaignId, skip);
        if (!fairId) break;
        const candidate = this.store.db
          .prepare("SELECT id, kind, question, attempt_count, revision, resource_claims_json FROM steps WHERE id = ?")
          .get(fairId) as
          | { id: string; kind: StepKind; question: string; attempt_count: number; revision: number; resource_claims_json: string }
          | undefined;
        if (!candidate) break;
        if (this.resourceConflicts(campaignId, candidate.id, candidate.resource_claims_json)) {
          skip.add(candidate.id);
          continue;
        }
        step = candidate;
        break;
      }
      if (!step) return null;
      transitionStep("ready", "leased");
      const now = nowIso();
      const attempt = step.attempt_count + 1;
      // Per-step CAS: same step, same revision, no active run — otherwise the
      // claim loses to a concurrent claimer and no worker starts.
      const cas = this.store.db
        .prepare(
          "UPDATE steps SET status = 'leased', attempt_count = ?, last_served_at = ?, revision = revision + 1, updated_seq = updated_seq WHERE id = ? AND status = 'ready' AND revision = ? AND (active_run_id IS NULL OR active_run_id = '')",
        )
        .run(attempt, now, step.id, step.revision);
      if (Number(cas.changes) === 0) return null;
      const runId = newId("run");
      const fence = fenceSeed + attempt;
      this.store.db
        .prepare(
          `INSERT INTO task_runs(id, campaign_id, step_id, mode, kind, attempt_no, lease_owner, fence, deadline_ms, controller_generation, state, continuation_of, finish_requested, env_admission, created_at, updated_at)
           VALUES (?, ?, ?, 'execute', ?, ?, ?, ?, ?, ?, 'claimed', NULL, 0, 1, ?, ?)`,
        )
        .run(runId, campaignId, step.id, step.kind, attempt, ctrl.owner, fence, Date.now() + leaseMs, ctrl.generation, now, now);
      this.store.db
        .prepare("UPDATE campaigns SET execute_lock_owner = ?, execute_run_id = ?, updated_at = ? WHERE id = ?")
        .run(ctrl.owner, runId, now, campaignId);
      this.appendEvent(campaignId, "run.claimed", { run_id: runId, step_id: step.id }, { kind: "controller", id: ctrl.owner }, runId);
      this.store.db.prepare("UPDATE steps SET status = 'running', active_run_id = ?, revision = revision + 1 WHERE id = ?").run(runId, step.id);
      this.store.db.prepare("UPDATE task_runs SET state = 'running', updated_at = ? WHERE id = ?").run(now, runId);
      return { step_id: step.id, run_id: runId, fence, controller_generation: ctrl.generation, kind: step.kind, question: step.question, attempt_no: attempt };
    });
  }

  /**
   * Convenience for callers that do not already hold the controller lock:
   * acquire (or renew) it, then claim. The lock STAYS HELD afterwards — the
   * caller is now the controller and must releaseControllerLock when done.
   * Not a bypass: the lock acquisition is the proof and the claim is fenced
   * by it. Engines holding a lease call claimNextStep directly.
   */
  claimNextStepAsOwner(campaignId: string, owner: string, fenceSeed: number, leaseMs = 60 * 60_000) {
    const { generation } = this.acquireControllerLock(campaignId, owner, leaseMs);
    return this.claimNextStep(campaignId, { campaign_id: campaignId, owner, generation }, fenceSeed, leaseMs);
  }

  /** The controller lock row currently matches owner+generation and is unexpired. */
  private controllerLeaseValidTx(ctrl: ControllerLease): boolean {
    const row = this.store.db
      .prepare("SELECT 1 FROM controller_locks WHERE campaign_id = ? AND owner = ? AND generation = ? AND lease_until > ?")
      .get(ctrl.campaign_id, ctrl.owner, ctrl.generation, Date.now());
    return Boolean(row);
  }

  /** Expired runs whose external calls are still unresolved still hold a slot. */
  recoveringExecuteSlots(campaignId: string): number {
    return this.store.transaction(() => {
      this.revokeExpiredRunsTx(campaignId);
      const now = Date.now();
      return Number(
        (this.store.db
          .prepare(
            `SELECT COUNT(*) AS c FROM task_runs tr
             WHERE tr.campaign_id = ? AND tr.mode = 'execute' AND tr.state = 'lease_expired'
               AND EXISTS (SELECT 1 FROM invocations i WHERE i.run_id = tr.id AND i.state IN ('prepared','dispatching','running','uncertain'))`,
          )
          .get(campaignId) as { c: number }).c,
      );
    });
  }

  /** Live plus recovering execute runs — the real slot occupation (I07). */
  private occupiedExecuteSlotsTx(campaignId: string): number {
    const now = Date.now();
    const live = Number(
      (this.store.db
        .prepare("SELECT COUNT(*) AS c FROM task_runs WHERE campaign_id = ? AND mode = 'execute' AND state IN ('claimed','running') AND deadline_ms > ?")
        .get(campaignId, now) as { c: number }).c,
    );
    const recovering = Number(
      (this.store.db
        .prepare(
          `SELECT COUNT(*) AS c FROM task_runs tr
           WHERE tr.campaign_id = ? AND tr.mode = 'execute' AND tr.state = 'lease_expired'
             AND EXISTS (SELECT 1 FROM invocations i WHERE i.run_id = tr.id AND i.state IN ('prepared','dispatching','running','uncertain'))`,
        )
        .get(campaignId) as { c: number }).c,
    );
    return live + recovering;
  }

  private liveDecideExistsTx(campaignId: string): boolean {
    const now = Date.now();
    const row = this.store.db
      .prepare("SELECT 1 FROM task_runs WHERE campaign_id = ? AND mode = 'decide' AND state IN ('claimed','running') AND deadline_ms > ? LIMIT 1")
      .get(campaignId, now);
    return Boolean(row);
  }

  /** Expire-and-revoke every run whose deadline has passed (deadline <= now). */
  private revokeExpiredRunsTx(campaignId: string): number {
    const now = Date.now();
    const stale = this.store.db
      .prepare("SELECT id, step_id, mode FROM task_runs WHERE campaign_id = ? AND state IN ('claimed','running') AND deadline_ms <= ?")
      .all(campaignId, now) as { id: string; step_id: string | null; mode: string }[];
    const iso = nowIso();
    for (const run of stale) {
      this.store.db
        .prepare("UPDATE task_runs SET state = 'lease_expired', end_reason = 'controller_takeover', updated_at = ? WHERE id = ?")
        .run(iso, run.id);
      if (run.mode === "decide") {
        this.store.db.prepare("UPDATE campaigns SET decide_lock_owner = NULL, updated_at = ? WHERE id = ?").run(iso, campaignId);
      } else {
        this.store.db
          .prepare(
            "UPDATE campaigns SET execute_lock_owner = NULL, execute_run_id = NULL, updated_at = ? WHERE id = ? AND (execute_run_id = ? OR execute_run_id IS NULL)",
          )
          .run(iso, campaignId, run.id);
        if (run.step_id) {
          const unknown = Number(
            (this.store.db
              .prepare("SELECT COUNT(*) AS c FROM invocations WHERE run_id = ? AND state IN ('dispatching','running','uncertain')")
              .get(run.id) as { c: number }).c,
          );
          if (unknown > 0) {
            // Unknown side effects may exist: park the step, do not reopen it.
            this.store.db
              .prepare(
                "UPDATE steps SET status = 'deferred', last_failure = 'recovery_pending', active_run_id = NULL, revision = revision + 1 WHERE id = ? AND status IN ('leased','running') AND (active_run_id = ? OR active_run_id IS NULL)",
              )
              .run(run.step_id, run.id);
          } else {
            this.store.db
              .prepare(
                "UPDATE steps SET status = 'deferred', last_failure = 'controller_takeover', active_run_id = NULL, revision = revision + 1 WHERE id = ? AND status IN ('leased','running') AND (active_run_id = ? OR active_run_id IS NULL)",
              )
              .run(run.step_id, run.id);
          }
        }
      }
    }
    return stale.length;
  }

  claimDecide(campaignId: string, ctrl: ControllerLease, leaseMs = 60 * 60_000): { run_id: string; fence: number; controller_generation: number } | null {
    return this.store.transaction(() => {
      if (!this.controllerLeaseValidTx(ctrl)) {
        this.appendEvent(campaignId, "run.lease_rejected", { op: "claim_decide", generation: ctrl.generation }, { kind: "controller", id: ctrl.owner });
        return null;
      }
      const camp = this.getCampaign(campaignId);
      if (camp.state === "cancelled" || camp.state === "paused" || camp.state === "completed") return null;
      // No Decide while any Execute fragment is live or still owes recovery
      // unless concurrent_decide is explicitly enabled on the campaign policy.
      this.revokeExpiredRunsTx(campaignId);
      const concurrentDecide = camp.spec.execution_policy?.concurrent_decide === true;
      if (!concurrentDecide && this.occupiedExecuteSlotsTx(campaignId) > 0) return null;
      const row = this.store.db.prepare("SELECT decide_lock_owner, requested_seq, reviewed_seq FROM campaigns WHERE id = ?").get(campaignId) as
        | { decide_lock_owner: string | null; requested_seq: number; reviewed_seq: number }
        | undefined;
      if (!row) return null;
      if (row.decide_lock_owner) return null;
      if (row.requested_seq <= row.reviewed_seq && camp.state !== "created" && camp.state !== "active") {
        // still allow first decide
      }
      const runId = newId("run");
      const now = nowIso();
      this.store.db.prepare("UPDATE campaigns SET decide_lock_owner = ?, updated_at = ? WHERE id = ?").run(ctrl.owner, now, campaignId);
      this.store.db
        .prepare(
          `INSERT INTO task_runs(id, campaign_id, step_id, mode, kind, attempt_no, lease_owner, fence, deadline_ms, controller_generation, state, continuation_of, finish_requested, env_admission, created_at, updated_at)
           VALUES (?, ?, NULL, 'decide', 'decide', 1, ?, 1, ?, ?, 'running', NULL, 0, 0, ?, ?)`,
        )
        .run(runId, campaignId, ctrl.owner, Date.now() + leaseMs, ctrl.generation, now, now);
      this.appendEvent(campaignId, "run.claimed", { run_id: runId, mode: "decide" }, { kind: "controller", id: ctrl.owner }, runId);
      return { run_id: runId, fence: 1, controller_generation: ctrl.generation };
    });
  }

  /** See claimNextStepAsOwner: acquire, claim, keep the lock (release it when done). */
  claimDecideAsOwner(campaignId: string, owner: string, leaseMs = 60 * 60_000) {
    const { generation } = this.acquireControllerLock(campaignId, owner, leaseMs);
    return this.claimDecide(campaignId, { campaign_id: campaignId, owner, generation }, leaseMs);
  }

  /**
   * Settle a run. `expected` is the caller's proof of ownership: the fence (and
   * controller generation, when set) the caller was issued at claim time — the
   * CAS never trusts the DB copy it just read. Recovery paths (pending-finish
   * replay) call without `expected`: they act as the trusted recovery actor and
   * re-validate the payload, revision and conflict rules that already exist.
   *
   * A run that carries a formal finish receipt is never applied through this
   * legacy path: applyAcceptedFinish uses the receipt's recorded identity. This
   * keeps a takeover from backfilling its own fence into an old payload.
   */
  finishRun(
    campaignId: string,
    runId: string,
    outcome: TaskOutcome,
    expected?: { fence: number; controller_generation?: number | null },
  ): { applied: boolean } {
    return this.store.transaction(() => {
      const run = this.store.db.prepare("SELECT * FROM task_runs WHERE id = ? AND campaign_id = ?").get(runId, campaignId) as
        | Record<string, unknown>
        | undefined;
      if (!run) throw invalidInput("run_not_found", "run not found");
      if (String(run.state) === "finished") return { applied: false };
      if (!expected && run.finish_acceptance_json) {
        // Trusted system/recovery caller settling a run that already carries a
        // formal receipt: apply the receipt through its recorded identity, not
        // through the current row or the caller's own fence.
        return this.applyAcceptedFinish(campaignId, runId, {
          source: "recovery",
          producer: "finish_run",
          reason: "receipt_application_from_finish_run",
        });
      }
      if (run.finish_acceptance_json) return { applied: false };
      if (expected) {
        if (Number(run.fence) !== expected.fence) return { applied: false };
        if (
          expected.controller_generation != null &&
          (run.controller_generation == null || Number(run.controller_generation) !== expected.controller_generation)
        ) {
          return { applied: false };
        }
        if (expected.controller_generation != null) {
          // The generation that owned this run must still hold the lock: a
          // superseded controller's finish is archival, never a conclusion.
          const lock = this.store.db
            .prepare("SELECT 1 FROM controller_locks WHERE campaign_id = ? AND owner = ? AND generation = ? AND lease_until > ?")
            .get(campaignId, String(run.lease_owner ?? ""), expected.controller_generation, Date.now());
          if (!lock) return { applied: false };
        }
        // The run must still be within its real lease to conclude by itself.
        if (Date.now() >= Number(run.deadline_ms)) return { applied: false };
      } else if (String(run.state) !== "claimed" && String(run.state) !== "running") {
        // Legacy no-receipt path: an expired run is never concluded here.
        return { applied: false };
      }
      let appliedOutcome = outcome;
      if (run.finish_payload_json && run.mode === "execute") {
        appliedOutcome = this.outcomeFromFinishPayload(run, String(run.finish_payload_json));
      }
      return this.applyFinishTx(campaignId, run, appliedOutcome, {
        fence: Number(run.fence),
        allowedStates: ["claimed", "running"],
        authority: { source: "system", producer: "finish_run", reason: "legacy_finish_apply" },
      });
    });
  }

  /**
   * Apply an already-accepted finish through the trusted recovery path.
   *
   * `authority` must be an explicit recovery or controller identity: there is
   * no anonymous/system shortcut. The receipt is the authority for the write:
   * fence, owner and controller generation come from the acceptance snapshot,
   * never from whatever the current caller holds. Re-running this after a
   * crash is idempotent (the run state CAS applies once). If a successor run
   * exists for the step, the old finish is archived only — it must not
   * overwrite the successor's step/campaign state or project
   * verification/coverage from a superseded run.
   *
   * A pre-C11 payload without a receipt is NOT applied here; only the
   * explicit legacy recovery used by recoverPendingFinishesTx may consume it.
   */
  applyAcceptedFinish(
    campaignId: string,
    runId: string,
    authority: WriteAuthority,
  ): { applied: boolean; archived?: boolean; reason?: string } {
    this.assertFinishApplicationAuthority(campaignId, authority);
    return this.store.transaction(() => this.applyAcceptedFinishTx(campaignId, runId, false));
  }

  /** Only trusted recovery or a live controller may drive finish application. */
  private assertFinishApplicationAuthority(campaignId: string, authority: WriteAuthority): void {
    if (!authority || (authority.source !== "recovery" && authority.source !== "controller")) {
      throw denied("finish_apply_authority", "applying a finish requires a recovery or controller authority");
    }
    if (authority.source === "recovery") {
      if (typeof authority.reason !== "string" || authority.reason.trim().length === 0) {
        throw invalidInput("authority_reason_required", "recovery finish application requires a reason");
      }
    } else {
      const ctrl = authority.controller;
      if (!ctrl || !this.controllerLeaseValidTx(ctrl) || ctrl.campaign_id !== campaignId) {
        throw denied("lease_lost", "controller authority for finish application is not held");
      }
    }
    if (authority.run && authority.run.campaign_id !== campaignId) {
      throw denied("cross_campaign_ref", "finish application authority belongs to another campaign");
    }
  }

  /**
   * `allowLegacyPayload` is reserved for recoverPendingFinishesTx: a payload
   * accepted before receipts existed has no fence/generation snapshot, so it
   * may only be consumed by that one explicit legacy recovery path.
   */
  private applyAcceptedFinishTx(
    campaignId: string,
    runId: string,
    allowLegacyPayload: boolean,
  ): { applied: boolean; archived?: boolean; reason?: string } {
    const run = this.store.db.prepare("SELECT * FROM task_runs WHERE id = ? AND campaign_id = ?").get(runId, campaignId) as
      | Record<string, unknown>
      | undefined;
    if (!run) return { applied: false, reason: "run_not_found" };
    if (String(run.state) === "finished") return { applied: false, reason: "already_finished" };
    const acceptance = this.finishAcceptanceOf(run);
    if (acceptance.kind === "corrupt") {
      // Fail closed: a corrupt receipt never degrades into a legacy payload.
      this.recordFinishAcceptanceRejection(campaignId, runId, `receipt_corrupt:${acceptance.error}`);
      return { applied: false, reason: "finish_receipt_corrupt" };
    }
    if (!run.finish_payload_json) return { applied: false, reason: "no_finish_payload" };
    if (acceptance.kind === "none") {
      if (!allowLegacyPayload) return { applied: false, reason: "legacy_payload_requires_legacy_recovery" };
      return this.applyFinishTx(campaignId, run, this.outcomeFromFinishPayload(run, String(run.finish_payload_json)), {
        fence: Number(run.fence),
        allowedStates: ["claimed", "running", "lease_expired"],
        authority: { source: "recovery", producer: `legacy:${runId}`, reason: "legacy_finish_payload_recovered" },
      });
    }
    const receipt = acceptance.receipt;
    // Never re-derive identity: the receipt's fence/generation/owner are what
    // was proven when the finish was received.
    if (Number(receipt.fence) !== Number(run.fence)) {
      this.recordFinishAcceptanceRejection(campaignId, runId, "receipt_fence_mismatch");
      return { applied: false, reason: "receipt_fence_mismatch" };
    }
    // A missing/null generation or an empty owner is not "consistent by
    // default": the receipt is supposed to be the immutable identity snapshot,
    // so both sides must be present and equal before it can be applied.
    const receiptGeneration = receipt.controller_generation;
    const runGeneration = run.controller_generation == null ? null : Number(run.controller_generation);
    if (
      receiptGeneration == null ||
      !Number.isSafeInteger(receiptGeneration) ||
      runGeneration == null ||
      !Number.isSafeInteger(runGeneration)
    ) {
      this.recordFinishAcceptanceRejection(campaignId, runId, "receipt_generation_missing");
      return { applied: false, reason: "receipt_generation_missing" };
    }
    if (receiptGeneration !== runGeneration) {
      this.recordFinishAcceptanceRejection(campaignId, runId, "receipt_generation_mismatch");
      return { applied: false, reason: "receipt_generation_mismatch" };
    }
    const receiptOwner = typeof receipt.owner === "string" ? receipt.owner.trim() : "";
    const runOwner = typeof run.lease_owner === "string" ? String(run.lease_owner).trim() : "";
    if (!receiptOwner || !runOwner) {
      this.recordFinishAcceptanceRejection(campaignId, runId, "receipt_owner_missing");
      return { applied: false, reason: "receipt_owner_missing" };
    }
    if (receiptOwner !== runOwner) {
      this.recordFinishAcceptanceRejection(campaignId, runId, "receipt_owner_mismatch");
      return { applied: false, reason: "receipt_owner_mismatch" };
    }
    // The submission id is part of the receipt/row identity; a row whose
    // finish_submission_id was changed (or a receipt carrying another
    // submission) must not be applied.
    const rowSubmission = run.finish_submission_id == null ? "" : String(run.finish_submission_id);
    if (!receipt.submission_id || !rowSubmission || receipt.submission_id !== rowSubmission) {
      this.recordFinishAcceptanceRejection(campaignId, runId, "receipt_submission_mismatch");
      return { applied: false, reason: "receipt_submission_mismatch" };
    }
    const storedPayload = fromJson<FinishPayload>(
      String(run.finish_payload_json),
      null as unknown as FinishPayload,
    ) as FinishPayload | null;
    const storedHash = storedPayload ? hashJson(canonicalizeFinishPayload(storedPayload)) : "";
    if (!storedPayload || storedHash !== receipt.payload_hash) {
      this.recordFinishAcceptanceRejection(campaignId, runId, "receipt_payload_hash_mismatch");
      return { applied: false, reason: "receipt_payload_hash_mismatch" };
    }
    return this.applyFinishTx(campaignId, run, this.outcomeFromFinishPayload(run, String(run.finish_payload_json)), {
      fence: Number(receipt.fence),
      allowedStates: ["claimed", "running", "lease_expired"],
      authority: { source: "recovery", producer: `finish:${runId}`, reason: "finish_receipt_apply" },
    });
  }

  /**
   * A receipt whose recorded identity no longer matches the run row is a data
   * integrity fault, not a retryable race: record it once and leave the row
   * alone (the immutable fence/generation are never rewritten to fit).
   */
  private recordFinishAcceptanceRejection(campaignId: string, runId: string, reason: string): void {
    const seen = this.store.db
      .prepare("SELECT 1 FROM events WHERE campaign_id = ? AND type = 'run.finish_acceptance_rejected' AND entity_id = ?")
      .get(campaignId, runId);
    if (seen) return;
    this.appendEvent(
      campaignId,
      "run.finish_acceptance_rejected",
      { run_id: runId, reason },
      { kind: "controller", id: "recovery" },
      runId,
    );
  }

  /** Parsed formal receipt state; corrupt receipts fail closed, never legacy. */
  private finishAcceptanceOf(run: Record<string, unknown>): FinishAcceptanceState {
    if (!run.finish_acceptance_json) return { kind: "none" };
    try {
      const parsed = JSON.parse(String(run.finish_acceptance_json)) as Partial<FinishAcceptance> | null;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { kind: "corrupt", error: "receipt_not_object" };
      }
      if (typeof parsed.fence !== "number" || !Number.isSafeInteger(parsed.fence)) {
        return { kind: "corrupt", error: "receipt_fence_invalid" };
      }
      if (typeof parsed.payload_hash !== "string" || parsed.payload_hash.length === 0) {
        return { kind: "corrupt", error: "receipt_payload_hash_missing" };
      }
      if (typeof parsed.submission_id !== "string") {
        return { kind: "corrupt", error: "receipt_submission_missing" };
      }
      return {
        kind: "ok",
        receipt: {
          submission_id: parsed.submission_id,
          owner: String(parsed.owner ?? ""),
          controller_generation: parsed.controller_generation == null ? null : Number(parsed.controller_generation),
          fence: Number(parsed.fence),
          payload_hash: parsed.payload_hash,
          accepted_seq: Number(parsed.accepted_seq ?? 0),
          accepted_at: String(parsed.accepted_at ?? ""),
          source: parsed.source === "finalizer" ? "finalizer" : "primary",
        },
      };
    } catch (err) {
      return { kind: "corrupt", error: err instanceof Error ? err.message : "receipt_unparseable" };
    }
  }

  /**
   * Is there a later run for the same unit of work? A later step run (any
   * state, checked by insertion order) or a live run means the old finish may
   * only be archived. A later decide run fences an old decide conclusion the
   * same way.
   */
  private hasSuccessorRunTx(campaignId: string, run: Record<string, unknown>): boolean {
    const runId = String(run.id);
    if (run.mode === "decide") {
      const row = this.store.db
        .prepare(
          `SELECT 1 FROM task_runs
           WHERE campaign_id = ? AND mode = 'decide' AND id <> ?
             AND rowid > (SELECT rowid FROM task_runs WHERE id = ?)
           LIMIT 1`,
        )
        .get(campaignId, runId, runId);
      return Boolean(row);
    }
    const stepId = run.step_id ? String(run.step_id) : null;
    if (!stepId) return false;
    const row = this.store.db
      .prepare(
        `SELECT 1 FROM task_runs
         WHERE campaign_id = ? AND step_id = ? AND id <> ?
           AND (state IN ('claimed','running') OR rowid > (SELECT rowid FROM task_runs WHERE id = ?))
         LIMIT 1`,
      )
      .get(campaignId, stepId, runId, runId);
    return Boolean(row);
  }

  /**
   * The one place a run becomes `finished` and the outcome is projected. The
   * CAS is fenced by the immutable run fence; allowed states differ by caller
   * (worker/system: live only; accepted receipt: also lease_expired).
   */
  private applyFinishTx(
    campaignId: string,
    run: Record<string, unknown>,
    outcome: TaskOutcome,
    opts: { fence: number; allowedStates: string[]; authority: WriteAuthority },
  ): { applied: boolean; archived?: boolean } {
    const runId = String(run.id);
    const now = nowIso();
    const states = opts.allowedStates.map(() => "?").join(", ");
    const cas = this.store.db
      .prepare(
        `UPDATE task_runs SET state = 'finished', end_reason = ?, outcome_json = ?, updated_at = ?
         WHERE id = ? AND campaign_id = ? AND fence = ? AND state IN (${states})`,
      )
      .run(outcome.reason, asJson(outcome), now, runId, campaignId, opts.fence, ...opts.allowedStates);
    if (Number(cas.changes) === 0) return { applied: false };
    const successor = this.hasSuccessorRunTx(campaignId, run);
    const stepId = run.mode === "execute" && run.step_id ? String(run.step_id) : null;
    const step = stepId
      ? (this.store.db.prepare("SELECT status, active_run_id, last_failure FROM steps WHERE id = ?").get(stepId) as {
          status: StepStatus;
          active_run_id: string | null;
          last_failure: string | null;
        })
      : null;
    // A step parked because unknown external effects may exist stays parked:
    // the accepted finish is archived, never used to conclude an unknown
    // effect. Only the takeover park (no unknown effect) may be repaired.
    const conservativePark =
      run.mode === "execute" && step != null && step.status === "deferred" && step.last_failure !== "controller_takeover";
    const archivedOnly = successor || conservativePark;
    if (archivedOnly) {
      if (run.mode === "execute" && !successor) {
        // Free the slot this run owns. Successor cases touch no campaign
        // state at all, so the successor's slot/step stay exactly as they are.
        this.store.db
          .prepare(
            "UPDATE campaigns SET execute_lock_owner = NULL, execute_run_id = NULL, updated_at = ? WHERE id = ? AND (execute_run_id = ? OR execute_run_id IS NULL)",
          )
          .run(now, campaignId, runId);
      }
      this.appendEvent(
        campaignId,
        "run.finish_archived",
        {
          run_id: runId,
          step_id: run.step_id ?? null,
          outcome: outcome.reason,
          reason: successor ? "successor_run" : "conservative_park",
        },
        { kind: "controller", id: "recovery" },
        runId,
      );
      return { applied: true, archived: true };
    }
    if (run.mode === "decide") {
      this.store.db.prepare("UPDATE campaigns SET decide_lock_owner = NULL, updated_at = ? WHERE id = ?").run(now, campaignId);
    } else {
      this.store.db
        .prepare(
          "UPDATE campaigns SET execute_lock_owner = NULL, execute_run_id = NULL, updated_at = ? WHERE id = ? AND (execute_run_id = ? OR execute_run_id IS NULL)",
        )
        .run(now, campaignId, runId);
      if (stepId && step) {
        const next = outcomeToStepStatus(outcome.reason);
        const owns = !step.active_run_id || String(step.active_run_id) === runId;
        let mayApply = false;
        if (owns && (step.status === "running" || step.status === "leased")) {
          // A claim race can leave a leased step; walk the legal edge first so
          // the terminal transition is validated from running.
          if (step.status === "leased") transitionStep("leased", "running");
          transitionStep("running", next);
          mayApply = true;
        } else if (owns && step.status === "deferred" && step.last_failure === "controller_takeover") {
          // Symmetric repair of the takeover sweep: revoke moved the step
          // running -> deferred with a direct write, so recovery may move it
          // back to running before the normal terminal transition applies.
          const repaired = this.store.db
            .prepare(
              "UPDATE steps SET status = 'running' WHERE id = ? AND status = 'deferred' AND last_failure = 'controller_takeover' AND (active_run_id = ? OR active_run_id IS NULL)",
            )
            .run(stepId, runId);
          if (Number(repaired.changes) > 0) {
            transitionStep("running", next);
            mayApply = true;
          }
        }
        if (mayApply) {
          const park =
            next === "deferred" || next === "blocked"
              ? asJson(outcome.reopen_rule ?? parkRuleForReason(outcome.reason))
              : null;
          const nextAction = outcome.reason === "deferred" || outcome.reason === "blocked"
            ? this.nextActionFromOutcome(outcome)
            : null;
          this.store.db
            .prepare(
              `UPDATE steps SET status = ?, blocked_reason = ?, last_failure = ?,
                reopen_rule_json = COALESCE(?, reopen_rule_json),
                next_action = COALESCE(?, next_action),
                active_run_id = NULL,
                ready_since = CASE WHEN ? = 'ready' THEN ? ELSE ready_since END,
                revision = revision + 1 WHERE id = ? AND status IN ('leased','running') AND (active_run_id = ? OR active_run_id IS NULL)`,
            )
            .run(
              next,
              outcome.blocked_on,
              outcome.summary,
              park,
              nextAction,
              next,
              now,
              stepId,
              runId,
            );
          if (nextAction) {
            this.saveCheckpoint({
              campaign_id: campaignId,
              run_id: runId,
              note: nextAction,
              next: nextAction,
              payload: { step_id: stepId, source: "finish_next_action" },
              authority: opts.authority,
            });
          }
          if (next === "ready") {
            this.appendEvent(campaignId, "step.ready", { step_id: stepId }, { kind: "controller", id: "scheduler" }, stepId);
          }
        }
      }
    }
    this.appendEvent(campaignId, "run.finished", { run_id: runId, outcome }, { kind: "controller", id: "engine" }, runId);
    if (run.mode !== "decide") {
      this.markRequested(campaignId, this.getCampaign(campaignId).event_head);
    }
    this.projectExecuteOutcome(campaignId, run, outcome);
    return { applied: true, archived: false };
  }

  private nextActionFromOutcome(outcome: TaskOutcome): string | null {
    const extra = outcome as TaskOutcome & { next_action?: string };
    if (typeof extra.next_action === "string" && extra.next_action.length > 0) return extra.next_action;
    return null;
  }

  projectExecuteOutcome(campaignId: string, run: Record<string, unknown>, outcome: TaskOutcome): void {
    if (run.mode !== "execute") return;
    if (String(run.kind) === "verify" && outcome.reason === "resolved") {
      // A verify run only affects the finding/finding-candidate it explicitly
      // names, and only through an explicit model verdict. "Run resolved" plus
      // "some artifact exists" no longer confirms anything.
      const vr = outcome.verification_result;
      if (vr) this.applyTargetedVerification(campaignId, run, vr);
    }
    // Coverage moves only through explicit per-obligation results on a resolved
    // run, never by "this step resolved and the campaign has artifacts", and a
    // timed-out/blocked test writes no no_issue_observed.
    if (outcome.reason === "resolved" && outcome.coverage_result && outcome.coverage_result.length > 0) {
      this.applyCoverageResults(campaignId, run, outcome.coverage_result);
    }
  }

  /** Explicit per-obligation test results from an assessment run's finish. */
  private applyCoverageResults(
    campaignId: string,
    run: Record<string, unknown>,
    results: { coverage_id: string; outcome: string; evidence_refs: string[]; note: string; finding_id?: string }[],
  ): void {
    const reject = (coverageId: string, reason: string): void => {
      this.appendEvent(
        campaignId,
        "coverage.result_rejected",
        { run_id: String(run.id), coverage_id: coverageId, reason },
        { kind: "controller", id: "coverage" },
        coverageId,
      );
    };
    const spec = this.getCampaign(campaignId).spec;
    if (spec.mode !== "assessment") {
      for (const r of results) reject(r.coverage_id, "not_assessment");
      return;
    }
    const env = String(
      (this.getWorld<{ env_rev?: string }>(campaignId, { env_rev: spec.environment_revision }) as { env_rev?: string }).env_rev ??
        spec.environment_revision,
    );
    for (const r of results.slice(0, 8)) {
      const item = this.store.db
        .prepare("SELECT id, obligation FROM coverage_items WHERE id = ? AND campaign_id = ?")
        .get(r.coverage_id, campaignId) as { id: string; obligation: string } | undefined;
      if (!item) {
        reject(r.coverage_id, "unknown_coverage_id");
        continue;
      }
      let refsOk = false;
      try {
        refsOk = r.evidence_refs.length > 0 && this.refsExist(campaignId, r.evidence_refs);
      } catch {
        refsOk = false;
      }
      if (!refsOk) {
        reject(r.coverage_id, "missing_evidence");
        continue;
      }
      // The step must declare this obligation up front (input_refs); a fresh
      // observation alone must not endorse an arbitrary obligation.
      const stepId = run.step_id ? String(run.step_id) : null;
      const stepRow = stepId
        ? (this.store.db.prepare("SELECT input_refs_json FROM steps WHERE id = ?").get(stepId) as
            | { input_refs_json: string }
            | undefined)
        : undefined;
      let declared: string[] = [];
      try {
        const parsed = JSON.parse(stepRow?.input_refs_json ?? "[]") as unknown;
        if (Array.isArray(parsed)) {
          declared = parsed
            .map((x) => (typeof x === "string" ? x : x && typeof x === "object" ? String((x as { id?: unknown }).id ?? "") : ""))
            .filter((x) => x.length > 0);
        }
      } catch {
        declared = [];
      }
      if (!declared.includes(r.coverage_id)) {
        reject(r.coverage_id, "coverage_not_declared");
        continue;
      }
      // The obligation must be backed by THIS run's test record: at least one
      // observation produced here, in the current env. Old-env observations or
      // other runs' leftovers never mark an item tested/current.
      let hasOwnTest = false;
      for (const ref of r.evidence_refs) {
        const obs = this.store.db.prepare("SELECT source_run_id, env_rev FROM observations WHERE id = ?").get(ref) as
          | { source_run_id: string | null; env_rev: string }
          | undefined;
        if (!obs) continue;
        if (obs.env_rev !== env) {
          reject(r.coverage_id, "stale_evidence");
          hasOwnTest = false;
          break;
        }
        if (obs.source_run_id === String(run.id)) hasOwnTest = true;
      }
      if (!hasOwnTest) {
        reject(r.coverage_id, "not_this_run");
        continue;
      }
      // 'confirmed' borrows a legally verified Finding; it never upgrades one.
      if (r.outcome === "confirmed") {
        if (!r.finding_id) {
          reject(r.coverage_id, "finding_required");
          continue;
        }
        const finding = this.store.db
          .prepare("SELECT status, evidence_refs_json, verification_refs_json FROM findings WHERE id = ? AND campaign_id = ?")
          .get(r.finding_id, campaignId) as { status: string; evidence_refs_json: string; verification_refs_json: string } | undefined;
        if (!finding) {
          reject(r.coverage_id, "finding_not_in_campaign");
          continue;
        }
        if (finding.status !== "confirmed") {
          reject(r.coverage_id, "finding_not_confirmed");
          continue;
        }
        let findingRefs: string[] = [];
        try {
          const parsed = JSON.parse(finding.evidence_refs_json) as unknown;
          const verification = JSON.parse(finding.verification_refs_json ?? "[]") as unknown;
          for (const v of [parsed, verification]) {
            if (Array.isArray(v)) findingRefs.push(...v.filter((x): x is string => typeof x === "string"));
          }
        } catch {
          findingRefs = [];
        }
        if (!r.evidence_refs.some((ref) => findingRefs.includes(ref))) {
          reject(r.coverage_id, "finding_evidence_mismatch");
          continue;
        }
      }
      const outcome = r.outcome as "no_issue_observed" | "suspected" | "confirmed" | "inconclusive";
      this.updateCoverageById(campaignId, item.id, {
        execution_state: "tested",
        outcome,
        evidence_state: "current",
      });
      this.appendEvent(
        campaignId,
        "coverage.result_applied",
        {
          run_id: String(run.id),
          coverage_id: item.id,
          obligation: item.obligation,
          outcome,
          note: r.note.slice(0, 400),
          finding_id: r.finding_id ?? null,
          evidence_refs: r.evidence_refs,
        },
        { kind: "controller", id: "coverage" },
        item.id,
      );
    }
  }

  /**
   * Apply an explicit verdict to its named target. Necessary conditions only:
   * the target is this step's declared target, the evidence exists, belongs to
   * this campaign, is fresh for the current env, and a confirm verdict needs at
   * least one evidence item produced by this very verify run (independent
   * reproduction, not re-citing the original claim's evidence). Rejections are
   * events, never thrown: a bogus verdict must not roll back the run's finish.
   */
  private applyTargetedVerification(
    campaignId: string,
    run: Record<string, unknown>,
    vr: { target_id: string; verdict: "confirmed" | "refuted" | "inconclusive"; evidence_refs: string[]; rationale: string },
  ): void {
    const reject = (reason: string): void => {
      this.appendEvent(
        campaignId,
        "verification.rejected",
        { run_id: String(run.id), target_id: vr.target_id, verdict: vr.verdict, reason },
        { kind: "controller", id: "verify" },
        String(run.step_id ?? ""),
      );
    };
    const stepId = run.step_id ? String(run.step_id) : null;
    const step = stepId
      ? (this.store.db.prepare("SELECT input_refs_json, question FROM steps WHERE id = ? AND campaign_id = ?").get(stepId, campaignId) as
          | { input_refs_json: string; question: string }
          | undefined)
      : undefined;
    let inputRefs: { id: string; revision?: number }[] = [];
    try {
      const parsed = JSON.parse(step?.input_refs_json ?? "[]") as unknown;
      if (Array.isArray(parsed)) {
        inputRefs = parsed.filter((x): x is { id: string; revision?: number } => Boolean(x && typeof (x as { id?: unknown }).id === "string"));
      }
    } catch {
      inputRefs = [];
    }
    // Legacy verify steps predate input_refs; fall back to the framed question
    // "verify <target> via <method>" and still require a same-campaign target.
    const legacyMatch = step?.question.match(/^verify (\S+) via /);
    const legacyCompat = !legacyMatch ? null : { id: legacyMatch[1]!, from: "framed_question" };
    const declared = new Set(inputRefs.map((r) => r.id));
    if (legacyCompat && declared.size === 0) declared.add(legacyCompat.id);
    if (!declared.has(vr.target_id)) {
      reject("target_not_declared");
      return;
    }
    // Dispatch on the actual target table; the model never names one.
    const findingRow = this.store.db
      .prepare("SELECT revision FROM findings WHERE id = ? AND campaign_id = ?")
      .get(vr.target_id, campaignId) as { revision: number } | undefined;
    const factRow = findingRow
      ? undefined
      : (this.store.db.prepare("SELECT revision, fact_key FROM facts WHERE id = ? AND campaign_id = ?").get(vr.target_id, campaignId) as
          | { revision: number; fact_key: string | null }
          | undefined);
    if (!findingRow && !factRow) {
      reject("target_not_found");
      return;
    }
    // Version check: a verdict written against revision N must not land on N+k.
    // Legacy steps recorded no revision; say so honestly instead of pretending.
    const declaredRef = inputRefs.find((r) => r.id === vr.target_id);
    const currentRevision = (findingRow ?? factRow)!.revision;
    if (declaredRef?.revision !== undefined && declaredRef.revision !== currentRevision) {
      reject("target_revision_changed");
      return;
    }
    // A model verdict never substitutes for external flag acceptance.
    const spec = this.getCampaign(campaignId).spec;
    if (
      factRow?.fact_key &&
      factRow.fact_key === spec.root_goal.success_predicate_ref &&
      requiresIndependentGoalVerification(spec)
    ) {
      reject("goal_external_acceptance");
      return;
    }
    if (vr.evidence_refs.length === 0) {
      reject("missing_evidence");
      return;
    }
    let refsOk: boolean;
    try {
      refsOk = this.refsExist(campaignId, vr.evidence_refs);
    } catch {
      reject("cross_campaign_evidence");
      return;
    }
    if (!refsOk) {
      reject("missing_evidence");
      return;
    }
    // Fact evidence must itself be usable: not retracted, stale or disputed.
    for (const ref of vr.evidence_refs) {
      const ef = this.store.db.prepare("SELECT epistemic_status, validity FROM facts WHERE id = ?").get(ref) as
        | { epistemic_status: string; validity: string }
        | undefined;
      if (ef && (ef.validity !== "current" || ef.epistemic_status === "disputed" || ef.epistemic_status === "retracted")) {
        reject("unusable_fact_evidence");
        return;
      }
    }
    if (vr.verdict === "confirmed") {
      const env = String(
        (this.getWorld<{ env_rev?: string }>(campaignId, { env_rev: this.getCampaign(campaignId).spec.environment_revision }) as {
          env_rev?: string;
        }).env_rev ?? this.getCampaign(campaignId).spec.environment_revision,
      );
      for (const ref of vr.evidence_refs) {
        const obs = this.store.db.prepare("SELECT env_rev FROM observations WHERE id = ?").get(ref) as { env_rev: string } | undefined;
        if (obs && obs.env_rev !== env) {
          reject("stale_evidence");
          return;
        }
      }
      const fromThisRun = vr.evidence_refs.some((ref) => {
        const obs = this.store.db.prepare("SELECT source_run_id FROM observations WHERE id = ?").get(ref) as
          | { source_run_id: string | null }
          | undefined;
        if (obs?.source_run_id === String(run.id)) return true;
        const art = this.store.db.prepare("SELECT producer_attempt FROM artifacts WHERE id = ?").get(ref) as
          | { producer_attempt: string | null }
          | undefined;
        return art?.producer_attempt === String(run.id);
      });
      if (!fromThisRun) {
        reject("not_independent");
        return;
      }
    }
    let applied: string;
    try {
      applied = findingRow
        ? String(applyVerification(this, campaignId, vr.target_id, vr.verdict, vr.evidence_refs))
        : JSON.stringify(
            applyFactVerdict(this, campaignId, vr.target_id, vr.verdict as "confirmed" | "refuted" | "inconclusive", vr.evidence_refs),
          );
      if (!findingRow) {
        this.recomputeStepReadiness(campaignId);
      }
    } catch (err) {
      // an illegal status transition rejects the verdict but never the finish;
      // genuine storage faults still propagate
      if (err instanceof DomainError && err.code === "illegal_transition") {
        reject("illegal_transition");
        return;
      }
      throw err;
    }
    this.appendEvent(
      campaignId,
      "verification.applied",
      {
        run_id: String(run.id),
        target_id: vr.target_id,
        target_kind: findingRow ? "finding" : "fact",
        verdict: vr.verdict,
        resulting_status: applied,
        rationale: vr.rationale.slice(0, 400),
        evidence_refs: vr.evidence_refs,
        revision_checked: declaredRef?.revision !== undefined,
      },
      { kind: "controller", id: "verify" },
      vr.target_id,
    );
  }

  markFinishRequested(campaignId: string, runId: string, fence: number, authority?: WriteAuthority): void {
    this.store.transaction(() => {
      this.assertWriteAuthority(campaignId, authority, undefined, runId);
      this.assertRun(campaignId, runId);
      const run = this.store.db.prepare("SELECT fence, state, deadline_ms FROM task_runs WHERE id = ? AND campaign_id = ?").get(runId, campaignId) as
        | { fence: number; state: string; deadline_ms: number }
        | undefined;
      if (!run || run.fence !== fence) {
        throw denied("stale_fence", "finish rejected due to stale fence");
      }
      if (authority) {
        // The authority was proven above; this repeats the run liveness gate so
        // a finish request can never outlive the lease that justifies it.
        if (run.state !== "claimed" && run.state !== "running") throw denied("lease_lost", `run is ${run.state}`);
        if (Date.now() >= Number(run.deadline_ms)) throw denied("lease_lost", "run lease expired");
      }
      this.store.db
        .prepare("UPDATE task_runs SET finish_requested = 1, env_admission = 0, updated_at = ? WHERE id = ?")
        .run(nowIso(), runId);
    });
  }

  /**
   * Phase 1 of finish handling: receive and durably record an accepted finish.
   *
   * Reception proves worker authority (run state, deadline, fence, controller
   * generation and its live lock) and writes the acceptance receipt with the
   * event sequence, owner/generation/fence and a canonical payload hash.
   * Application is a separate phase (applyAcceptedFinish / finishRun), so a
   * crash between the two never loses an accepted conclusion.
   *
   * Re-delivering the same canonical payload is a duplicate no matter how often
   * the lease was renewed (the hash never covers lease metadata); different
   * content for the same run is a submission_conflict.
   */
  submitRunOutcome(args: SubmitRunOutcomeArgs): SubmitRunOutcomeResult {
    return this.store.transaction(() => {
      const run = this.store.db.prepare("SELECT * FROM task_runs WHERE id = ? AND campaign_id = ?").get(args.run_id, args.campaign_id) as
        | Record<string, unknown>
        | undefined;
      if (!run) throw invalidInput("run_not_found", "run not found");
      // Identity and authority are proven for EVERY submission, replays
      // included: a fenced-off or forged-fence worker must never get
      // accepted:true just by resending a payload it once submitted.
      if (args.authority) {
        if (!isWorkerAuthority(args.authority)) {
          throw denied("finish_authority", "finish submissions must come from the owning worker");
        }
        if (args.authority.run.run_id !== args.run_id || args.authority.run.campaign_id !== args.campaign_id) {
          throw denied("authority_mismatch", "finish authority does not match the submitted run");
        }
        this.assertWorkerWrite(args.authority.run);
        if (Number(args.authority.run.fence) !== args.fence) throw denied("stale_fence", "finish rejected due to stale fence");
      } else {
        // Legacy/system reception path (old callers, fault-injection children).
        if (Number(run.fence) !== args.fence) {
          throw denied("stale_fence", "finish rejected due to stale fence");
        }
        if (
          args.controller_generation != null &&
          (run.controller_generation == null || Number(run.controller_generation) !== args.controller_generation)
        ) {
          throw denied("lease_lost", "finish rejected: controller generation mismatch");
        }
        if (args.controller_generation != null) {
          // The generation that owned this run must still hold the lock: a finish
          // from a superseded controller is archival material, not a conclusion.
          const lock = this.store.db
            .prepare("SELECT 1 FROM controller_locks WHERE campaign_id = ? AND generation = ? AND lease_until > ?")
            .get(args.campaign_id, args.controller_generation, Date.now());
          if (!lock) throw denied("lease_lost", "finish rejected: controller generation superseded");
        }
      }
      if (String(run.state) !== "running" && String(run.state) !== "claimed") {
        return { accepted: false, duplicate: false, conflict: false, outcome: null, error: "run_not_running" };
      }
      if (Date.now() >= Number(run.deadline_ms)) {
        // Reception needs a live lease. The finish is not recorded; the worker
        // settles as a framework stop and recovery reclaims the run.
        throw denied("lease_lost", "finish rejected: run lease expired");
      }
      const parsed = parseFinishInput(args.payload);
      if (!parsed.ok) {
        this.appendEvent(
          args.campaign_id,
          "run.finish_validation_error",
          { run_id: args.run_id, error: parsed.error, submission_id: args.submission_id },
          { kind: "worker", id: args.run_id },
          args.run_id,
          args.submission_id,
        );
        return { accepted: false, duplicate: false, conflict: false, outcome: null, error: parsed.error };
      }
      if (args.source === "finalizer" && (parsed.value.verification_result || (parsed.value.coverage_result?.length ?? 0) > 0)) {
        // Finalize ends a fragment; it never mints first-time verdicts or coverage conclusions.
        this.appendEvent(
          args.campaign_id,
          "verification.dropped_finalizer",
          {
            run_id: args.run_id,
            target_id: parsed.value.verification_result?.target_id ?? null,
            coverage_items: parsed.value.coverage_result?.length ?? 0,
          },
          { kind: "controller", id: "verify" },
          args.run_id,
          args.submission_id,
        );
        parsed.value.verification_result = undefined;
        parsed.value.coverage_result = undefined;
      }
      const payloadHash = hashJson(canonicalizeFinishPayload(parsed.value));
      const acceptance = this.finishAcceptanceOf(run);
      if (acceptance.kind === "corrupt") {
        // Fail closed: never replay or degrade a corrupt receipt to legacy.
        this.recordFinishAcceptanceRejection(args.campaign_id, args.run_id, `receipt_corrupt:${acceptance.error}`);
        return { accepted: false, duplicate: false, conflict: false, outcome: null, error: "finish_receipt_corrupt" };
      }
      const storedPayloadJson = run.finish_payload_json ? String(run.finish_payload_json) : "";
      if (acceptance.kind === "ok" || storedPayloadJson) {
        // An already-received finish is replayed from the store, never
        // re-validated against the caller's current lease (a renewal between
        // deliveries must stay a duplicate, not a conflict).
        const storedPayload = storedPayloadJson
          ? (fromJson<FinishPayload>(storedPayloadJson, null as unknown as FinishPayload) as FinishPayload | null)
          : null;
        const same =
          acceptance.kind === "ok"
            ? acceptance.receipt.payload_hash === payloadHash
            : storedPayload != null && canonicalizeFinishPayload(storedPayload) === canonicalizeFinishPayload(parsed.value);
        if (same) {
          return {
            accepted: true,
            duplicate: true,
            conflict: false,
            outcome: this.outcomeFromFinishPayload(run, storedPayloadJson),
          };
        }
        this.appendEvent(
          args.campaign_id,
          "run.finish_conflict",
          { run_id: args.run_id, submission_id: args.submission_id },
          { kind: "worker", id: args.run_id },
          args.run_id,
          args.submission_id,
        );
        return {
          accepted: false,
          duplicate: false,
          conflict: true,
          outcome: storedPayloadJson ? this.outcomeFromFinishPayload(run, storedPayloadJson) : null,
          error: "finish_conflict",
        };
      }
      const evidenceErr = this.validateFinishEvidence(args.campaign_id, args.run_id, parsed.value);
      if (evidenceErr) {
        this.appendEvent(
          args.campaign_id,
          "run.finish_validation_error",
          { run_id: args.run_id, error: evidenceErr, submission_id: args.submission_id },
          { kind: "worker", id: args.run_id },
          args.run_id,
          args.submission_id,
        );
        return { accepted: false, duplicate: false, conflict: false, outcome: null, error: evidenceErr };
      }
      const payload: FinishPayload = {
        ...parsed.value,
        submission_id: args.submission_id,
        observation_ids: args.observation_ids,
        fact_ids: args.fact_ids,
        finding_ids: args.finding_ids,
        source: args.source,
      };
      const now = nowIso();
      const seq = this.appendEvent(
        args.campaign_id,
        "run.finish_submitted",
        {
          run_id: args.run_id,
          step_id: run.step_id,
          trigger: args.source,
          submission_id: args.submission_id,
          disposition: parsed.value.disposition,
        },
        { kind: "worker", id: args.run_id },
        args.run_id,
        args.submission_id,
      );
      const receipt: FinishAcceptance = {
        submission_id: args.submission_id,
        owner: String(run.lease_owner ?? args.authority?.producer ?? ""),
        controller_generation: run.controller_generation == null ? null : Number(run.controller_generation),
        fence: Number(run.fence),
        payload_hash: payloadHash,
        accepted_seq: seq,
        accepted_at: now,
        source: args.source,
      };
      this.store.db
        .prepare(
          "UPDATE task_runs SET finish_requested = 1, env_admission = 0, finish_submission_id = ?, finish_payload_json = ?, finish_submitted_at = ?, finish_acceptance_json = ?, updated_at = ? WHERE id = ?",
        )
        .run(args.submission_id, asJson(payload), now, asJson(receipt), now, args.run_id);
      if (parsed.usedLegacyReason) {
        this.appendEvent(
          args.campaign_id,
          "run.finish_reason_alias",
          { run_id: args.run_id, submission_id: args.submission_id },
          { kind: "worker", id: args.run_id },
          args.run_id,
        );
      }
      const outcome = this.outcomeFromFinishPayload(this.getRun(args.run_id), asJson(payload));
      return { accepted: true, duplicate: false, conflict: false, outcome };
    });
  }

  recordPrimaryStop(
    campaignId: string,
    runId: string,
    trigger: PrimaryStopTrigger,
    stepId: string | null,
    lastError: string | null = null,
    authority?: WriteAuthority,
  ): void {
    this.store.transaction(() => {
      this.assertWriteAuthority(campaignId, authority, undefined, runId);
      this.assertRun(campaignId, runId);
      this.store.db
        .prepare("UPDATE task_runs SET primary_stop_trigger = ?, last_error = COALESCE(?, last_error), updated_at = ? WHERE id = ?")
        .run(trigger, lastError, nowIso(), runId);
      this.appendEvent(
        campaignId,
        "run.primary_stopped",
        { run_id: runId, step_id: stepId, trigger, last_error: lastError },
        { kind: "worker", id: runId },
        runId,
      );
    });
  }

  beginFinalization(
    campaignId: string,
    runId: string,
    trigger: PrimaryStopTrigger,
    stepId: string | null,
    authority?: WriteAuthority,
  ): void {
    this.store.transaction(() => {
      this.assertWriteAuthority(campaignId, authority, undefined, runId);
      this.assertRun(campaignId, runId);
      this.store.db
        .prepare("UPDATE task_runs SET finalize_attempted = 1, primary_stop_trigger = ?, updated_at = ? WHERE id = ?")
        .run(trigger, nowIso(), runId);
      this.appendEvent(
        campaignId,
        "run.finalization_started",
        { run_id: runId, step_id: stepId, trigger },
        { kind: "controller", id: "engine" },
        runId,
      );
    });
  }

  markFinalizationFailed(
    campaignId: string,
    runId: string,
    error: string,
    stepId: string | null,
    authority?: WriteAuthority,
  ): void {
    this.store.transaction(() => {
      this.assertWriteAuthority(campaignId, authority, undefined, runId);
      this.assertRun(campaignId, runId);
      this.appendEvent(
        campaignId,
        "run.finalization_failed",
        { run_id: runId, step_id: stepId, error },
        { kind: "controller", id: "engine" },
        runId,
      );
    });
  }

  evidenceExists(campaignId: string, id: string): { ok: boolean; error?: string } {
    const tables = ["observations", "facts", "findings", "artifacts"] as const;
    for (const t of tables) {
      const row = this.store.db.prepare(`SELECT campaign_id FROM ${t} WHERE id = ?`).get(id) as { campaign_id: string } | undefined;
      if (row) {
        if (row.campaign_id !== campaignId) return { ok: false, error: "cross_campaign_evidence" };
        return { ok: true };
      }
    }
    return { ok: false, error: "unknown_evidence" };
  }

  finalizationStats(campaignId: string): FinalizationStats {
    const execute_runs_total = Number(
      (this.store.db.prepare("SELECT COUNT(*) AS c FROM task_runs WHERE campaign_id = ? AND mode = 'execute'").get(campaignId) as { c: number }).c,
    );
    const finish_primary_total = this.countEvents(campaignId, "run.finish_submitted", (p) => p.trigger === "primary");
    const finalizer_started_total = this.countEvents(campaignId, "run.finalization_started");
    const finalizer_committed_total = this.countEvents(campaignId, "run.finish_submitted", (p) => p.trigger === "finalizer");
    const finalizer_failed_total = this.countEvents(campaignId, "run.finalization_failed");
    const incomplete_protocol_total = Number(
      (this.store.db
        .prepare("SELECT COUNT(*) AS c FROM task_runs WHERE campaign_id = ? AND mode = 'execute' AND end_reason = 'incomplete_protocol'")
        .get(campaignId) as { c: number }).c,
    );
    const finish_conflict_total = this.countEvents(campaignId, "run.finish_conflict");
    const finish_validation_error_total = this.countEvents(campaignId, "run.finish_validation_error");
    const div = (a: number, b: number): number | null => (b === 0 ? null : a / b);
    return {
      execute_runs_total,
      finish_primary_total,
      finalizer_started_total,
      finalizer_committed_total,
      finalizer_failed_total,
      incomplete_protocol_total,
      finish_conflict_total,
      finish_validation_error_total,
      primary_finish_rate: div(finish_primary_total, execute_runs_total),
      finalizer_success_rate: div(finalizer_committed_total, finalizer_started_total),
      protocol_complete_rate: div(finish_primary_total + finalizer_committed_total, execute_runs_total),
    };
  }

  private countEvents(campaignId: string, type: string, pred?: (p: Record<string, unknown>) => boolean): number {
    const rows = this.store.db
      .prepare("SELECT payload_json FROM events WHERE campaign_id = ? AND type = ?")
      .all(campaignId, type) as { payload_json: string }[];
    if (!pred) return rows.length;
    return rows.filter((r) => pred(fromJson(r.payload_json, {}))).length;
  }

  private validateFinishEvidence(campaignId: string, runId: string, input: { disposition: string; evidence_refs: string[] }): string | null {
    const run = this.getRun(runId);
    const stepId = run.step_id ? String(run.step_id) : null;
    let requires = true;
    if (stepId) {
      const step = this.store.db
        .prepare("SELECT completion_criteria, expected_observations_json FROM steps WHERE id = ?")
        .get(stepId) as { completion_criteria: string; expected_observations_json: string } | undefined;
      if (step) {
        requires = stepRequiresEvidence(step.completion_criteria, fromJson(step.expected_observations_json, []));
      }
    }
    if (input.disposition === "resolved" && requires && input.evidence_refs.length === 0) {
      return "resolved_requires_evidence";
    }
    for (const id of input.evidence_refs) {
      const hit = this.evidenceExists(campaignId, id);
      if (!hit.ok) return hit.error ?? "unknown_evidence";
    }
    return null;
  }

  private outcomeFromFinishPayload(run: Record<string, unknown>, payloadJson: string): TaskOutcome {
    const payload = fromJson<FinishPayload>(payloadJson, {
      disposition: "deferred",
      summary: "invalid payload",
      evidence_refs: [],
      submission_id: "",
      observation_ids: [],
      fact_ids: [],
      finding_ids: [],
      source: "primary",
    });
    const reason = isSemanticDisposition(payload.disposition) ? payload.disposition : "incomplete_protocol";
    return {
      run_id: String(run.id),
      step_id: run.step_id ? String(run.step_id) : null,
      mode: run.mode === "decide" ? "decide" : "execute",
      reason,
      summary: payload.summary,
      observation_ids: payload.observation_ids ?? [],
      fact_ids: payload.fact_ids ?? [],
      finding_ids: payload.finding_ids ?? [],
      blocked_on: payload.blocked_on ?? null,
      reopen_rule: payload.reopen_rule ?? (reason === "incomplete_protocol" ? incompleteReopenRule() : null),
      next_action: payload.next_action ?? null,
      finish_requested: true,
      protocol_error: null,
      verification_result: payload.verification_result ?? null,
      coverage_result: payload.coverage_result ?? null,
    };
  }

  private frameworkRunOutcome(run: Record<string, unknown>, reason: TaskOutcome["reason"], summary: string): TaskOutcome {
    return {
      run_id: String(run.id),
      step_id: run.step_id ? String(run.step_id) : null,
      mode: run.mode === "decide" ? "decide" : "execute",
      reason,
      summary,
      observation_ids: [],
      fact_ids: [],
      finding_ids: [],
      blocked_on: null,
      reopen_rule: reason === "incomplete_protocol" ? incompleteReopenRule() : null,
      finish_requested: Number(run.finish_requested) === 1,
      protocol_error: reason === "protocol_error" || reason === "incomplete_protocol" ? summary : null,
    };
  }

  envAdmissionOpen(runId: string): boolean {
    const row = this.store.db.prepare("SELECT env_admission, finish_requested FROM task_runs WHERE id = ?").get(runId) as
      | { env_admission: number; finish_requested: number }
      | undefined;
    return !!row && row.env_admission === 1 && row.finish_requested === 0;
  }

  getRun(runId: string): Record<string, unknown> {
    const row = this.store.db.prepare("SELECT * FROM task_runs WHERE id = ?").get(runId) as Record<string, unknown> | undefined;
    if (!row) throw invalidInput("run_not_found", "run not found");
    return row;
  }

  saveManifest(runId: string, manifest: unknown): void {
    this.store.db.prepare("UPDATE task_runs SET context_manifest_json = ?, updated_at = ? WHERE id = ?").run(asJson(manifest), nowIso(), runId);
  }

  saveCheckpoint(args: {
    campaign_id: string;
    run_id: string;
    note: string;
    next?: string;
    payload?: unknown;
    lease?: RunLease;
    authority?: WriteAuthority;
  }): { id: string } {
    const id = newId("ckpt");
    this.store.transaction(() => {
      this.assertWriteAuthority(args.campaign_id, args.authority, args.lease, args.run_id);
      this.assertRun(args.campaign_id, args.run_id);
      this.store.db
        .prepare(
          "INSERT INTO checkpoints(id, campaign_id, run_id, note, next, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(id, args.campaign_id, args.run_id, args.note, args.next ?? null, asJson(args.payload ?? {}), nowIso());
    });
    return { id };
  }

  latestCheckpoint(
    campaignId: string,
    filter: { runId?: string | null; stepId?: string | null } = {},
  ): Record<string, unknown> | null {
    if (filter.runId) {
      const row = this.store.db
        .prepare(
          `SELECT * FROM checkpoints
           WHERE campaign_id = ? AND run_id = ?
             AND NOT (json_valid(payload_json) AND json_extract(payload_json, '$.mode') IS 'planner_notes')
           ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        )
        .get(campaignId, filter.runId) as Record<string, unknown> | undefined;
      if (row) return row;
    }
    if (filter.stepId) {
      const row = this.store.db
        .prepare(
          `SELECT c.* FROM checkpoints c
           JOIN task_runs r ON r.id = c.run_id
           WHERE c.campaign_id = ? AND r.step_id = ?
             AND NOT (json_valid(c.payload_json) AND json_extract(c.payload_json, '$.mode') IS 'planner_notes')
           ORDER BY c.created_at DESC, c.rowid DESC LIMIT 1`,
        )
        .get(campaignId, filter.stepId) as Record<string, unknown> | undefined;
      if (row) return row;
    }
    return null;
  }

  savePlannerNotes(
    campaignId: string,
    runId: string,
    notes: string,
    authority?: WriteAuthority,
  ): { id: string } {
    return this.saveCheckpoint({
      campaign_id: campaignId,
      run_id: runId,
      note: notes,
      payload: { mode: "planner_notes" },
      authority,
    });
  }

  latestPlannerNotes(campaignId: string): string | null {
    const row = this.store.db
      .prepare(
        `SELECT note FROM checkpoints
         WHERE campaign_id = ?
           AND json_valid(payload_json)
           AND json_extract(payload_json, '$.mode') = 'planner_notes'
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(campaignId) as { note: string } | undefined;
    return row ? String(row.note) : null;
  }

  private indexMemoryTx(
    campaignId: string,
    entityKind: "observation" | "tool_trace" | "fact" | "finding",
    entityId: string,
    runId: string | null | undefined,
    title: string,
    content: string,
  ): void {
    this.store.db
      .prepare(
        "INSERT INTO memory_fts(campaign_id, entity_kind, entity_id, run_id, title, content) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(campaignId, entityKind, entityId, runId ?? "", title, content);
  }

  searchMemory(
    campaignId: string,
    opts: {
      query: string;
      scope?: "all" | "observations" | "tool_traces" | "facts" | "findings";
      exclude_run_id?: string;
      limit?: number;
    },
  ): {
    query: string;
    total_returned: number;
    items: {
      entity_kind: string;
      entity_id: string;
      run_id: string;
      title: string;
      preview: string;
    }[];
  } {
    const rawQuery = typeof opts.query === "string" ? opts.query.trim() : "";
    const limit = Math.max(1, Math.min(50, typeof opts.limit === "number" && Number.isFinite(opts.limit) ? Math.floor(opts.limit) : 15));
    if (!rawQuery) {
      return { query: rawQuery, total_returned: 0, items: [] };
    }
    const scopeKind = (() => {
      switch (opts.scope) {
        case "observations":
          return "observation";
        case "tool_traces":
          return "tool_trace";
        case "facts":
          return "fact";
        case "findings":
          return "finding";
        default:
          return null;
      }
    })();
    const excludeRunId =
      typeof opts.exclude_run_id === "string" && opts.exclude_run_id.trim().length > 0
        ? opts.exclude_run_id.trim()
        : null;
    const tokens = rawQuery.split(/\s+/).filter(Boolean);
    const ftsQuery = tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(" ");

    type RawRow = {
      entity_kind: string;
      entity_id: string;
      run_id: string | null;
      title: string;
      content: string;
      snip?: string | null;
    };

    let rows: RawRow[] = [];
    try {
      const where: string[] = ["memory_fts MATCH ?", "campaign_id = ?"];
      const params: (string | number)[] = [ftsQuery, campaignId];
      if (scopeKind) {
        where.push("entity_kind = ?");
        params.push(scopeKind);
      }
      if (excludeRunId) {
        where.push("COALESCE(run_id, '') != ?");
        params.push(excludeRunId);
      }
      params.push(limit);
      rows = this.store.db
        .prepare(
          `SELECT entity_kind, entity_id, run_id, title, content, snippet(memory_fts, 5, '', '', '...', 64) AS snip
           FROM memory_fts
           WHERE ${where.join(" AND ")}
           ORDER BY bm25(memory_fts)
           LIMIT ?`,
        )
        .all(...params) as RawRow[];
    } catch {
      rows = [];
    }

    if (rows.length === 0) {
      try {
        const escapeLike = (s: string): string => s.replace(/[\\%_]/g, (m) => `\\${m}`);
        const where: string[] = ["campaign_id = ?"];
        const params: (string | number)[] = [campaignId];
        if (scopeKind) {
          where.push("entity_kind = ?");
          params.push(scopeKind);
        }
        if (excludeRunId) {
          where.push("COALESCE(run_id, '') != ?");
          params.push(excludeRunId);
        }
        for (const tok of tokens) {
          const pat = `%${escapeLike(tok)}%`;
          where.push("(title LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\')");
          params.push(pat, pat);
        }
        params.push(limit);
        rows = this.store.db
          .prepare(
            `SELECT entity_kind, entity_id, run_id, title, content
             FROM memory_fts
             WHERE ${where.join(" AND ")}
             LIMIT ?`,
          )
          .all(...params) as RawRow[];
      } catch {
        rows = [];
      }
    }

    const items = rows.map((r) => ({
      entity_kind: String(r.entity_kind ?? ""),
      entity_id: String(r.entity_id ?? ""),
      run_id: String(r.run_id ?? ""),
      title: String(r.title ?? ""),
      preview: buildMemoryPreview(String(r.content ?? ""), r.snip, tokens),
    }));
    return {
      query: rawQuery,
      total_returned: items.length,
      items,
    };
  }

  listHints(campaignId: string, limit = 8): { seq: number; text: string }[] {
    const rows = this.store.db
      .prepare("SELECT seq, payload_json FROM events WHERE campaign_id = ? AND type = 'control.changed' ORDER BY seq DESC LIMIT 40")
      .all(campaignId) as { seq: number; payload_json: string }[];
    const hints: { seq: number; text: string }[] = [];
    for (const row of rows) {
      const payload = fromJson<Record<string, unknown>>(row.payload_json, {});
      if (payload.command === "hint" && typeof payload.text === "string") {
        hints.push({ seq: row.seq, text: payload.text });
      }
      if (hints.length >= limit) break;
    }
    return hints.reverse();
  }

  consumeReviewedEvents(campaignId: string): number {
    const camp = this.getCampaign(campaignId);
    const result = this.store.db
      .prepare("UPDATE events SET consumed = 1 WHERE campaign_id = ? AND consumed = 0 AND seq <= ?")
      .run(campaignId, camp.reviewed_seq);
    return Number(result.changes ?? 0);
  }

  recomputeStepReadiness(campaignId: string): void {
    const steps = this.store.db
      .prepare("SELECT id, status, preconditions_json, reopen_rule_json, attempt_count FROM steps WHERE campaign_id = ? AND status IN ('proposed','blocked','deferred','ready')")
      .all(campaignId) as {
      id: string;
      status: StepStatus;
      preconditions_json: string;
      reopen_rule_json: string;
      attempt_count: number;
    }[];
    const now = nowIso();
    for (const s of steps) {
      const pred = fromJson<PredicateExpr>(s.preconditions_json, { op: "all", of: [] });
      const value = this.preconditionValue(campaignId, pred);
      const rule = fromJson<WakeCondition>(s.reopen_rule_json, { kind: "never" });
      if (s.status === "ready" && value !== "true") {
        this.store.db
          .prepare("UPDATE steps SET status = 'blocked', blocked_reason = ?, revision = revision + 1 WHERE id = ?")
          .run(value === "unknown" ? "unknown_precondition" : "precondition_false", s.id);
        this.appendEvent(campaignId, "step.blocked", { step_id: s.id, reason: value }, { kind: "controller", id: "scheduler" }, s.id);
        continue;
      }
      if (value !== "true") continue;
      if (s.status === "proposed") {
        this.store.db
          .prepare("UPDATE steps SET status = 'ready', blocked_reason = NULL, ready_since = ?, revision = revision + 1 WHERE id = ?")
          .run(now, s.id);
        this.appendEvent(campaignId, "step.ready", { step_id: s.id, from: s.status }, { kind: "controller", id: "scheduler" }, s.id);
        continue;
      }
      if (
        (s.status === "blocked" || s.status === "deferred") &&
        this.reopenSatisfied(campaignId, rule, s.attempt_count)
      ) {
        this.store.db
          .prepare("UPDATE steps SET status = 'ready', blocked_reason = NULL, ready_since = ?, revision = revision + 1 WHERE id = ?")
          .run(now, s.id);
        this.appendEvent(campaignId, "step.ready", { step_id: s.id, from: s.status }, { kind: "controller", id: "scheduler" }, s.id);
      }
    }
  }

  /**
   * Re-ready steps that a framework stop parked (provider/network failure or a
   * deadline), so one bad minute at the provider cannot permanently empty the
   * frontier. Complements the park-time rule: this also rescues rows parked
   * before that rule existed. Bounded by MAX_STEP_ATTEMPTS; returns how many
   * steps were requeued.
   */
  requeueTransientSteps(campaignId: string): number {
    const rows = this.store.db
      .prepare(
        `SELECT id, attempt_count FROM steps
         WHERE campaign_id = ? AND status = 'deferred' AND attempt_count < ?
           AND (last_failure LIKE 'primary_stop:model_error%'
             OR last_failure LIKE 'primary_stop:runtime_error%'
             OR last_failure LIKE 'primary_stop:deadline%')`,
      )
      .all(campaignId, MAX_STEP_ATTEMPTS) as { id: string; attempt_count: number }[];
    if (rows.length === 0) return 0;
    const now = nowIso();
    for (const row of rows) {
      this.store.db
        .prepare("UPDATE steps SET status = 'ready', blocked_reason = NULL, ready_since = ?, revision = revision + 1 WHERE id = ?")
        .run(now, row.id);
      this.appendEvent(
        campaignId,
        "step.ready",
        { step_id: row.id, from: "deferred", reason: "transient_requeue" },
        { kind: "controller", id: "scheduler" },
        row.id,
      );
    }
    return rows.length;
  }

  private reopenSatisfied(campaignId: string, rule: WakeCondition, attemptCount: number): boolean {
    if (attemptCount >= MAX_STEP_ATTEMPTS) return false;
    if (rule.kind === "never") return false;
    if (rule.kind === "always") return true;
    if (rule.kind === "env_revision") {
      const camp = this.getCampaign(campaignId);
      const world = this.getWorld<{ env_rev?: string }>(campaignId, { env_rev: camp.spec.environment_revision });
      const latest = this.store.db
        .prepare("SELECT env_rev FROM observations WHERE campaign_id = ? ORDER BY created_seq DESC LIMIT 1")
        .get(campaignId) as { env_rev: string } | undefined;
      const current = String(latest?.env_rev ?? world.env_rev ?? camp.spec.environment_revision);
      return Boolean(rule.env_revision) && current === rule.env_revision;
    }
    if (rule.kind === "fact_key" && rule.key) {
      return this.preconditionValue(campaignId, { op: "atom", key: rule.key }) === "true";
    }
    if (rule.kind === "observation_subject" && rule.subject) {
      const row = this.store.db
        .prepare("SELECT id FROM observations WHERE campaign_id = ? AND subject = ? LIMIT 1")
        .get(campaignId, rule.subject);
      return Boolean(row);
    }
    return false;
  }

  graphQuery(campaignId: string, args: { entity: string; limit?: number; offset?: number; q?: string; depth?: number; order?: "asc" | "desc"; ids?: string[] }): {
    items: unknown[];
    truncated: boolean;
    omitted: number;
    snapshot_seq: number;
  } {
    const limit = Math.min(args.limit ?? 20, 50);
    const offset = args.offset ?? 0;
    const dir = args.order === "desc" ? "DESC" : "ASC";
    const camp = this.getCampaign(campaignId);
    // Detail reads by id, for entities the overview omitted. Always scoped to
    // this campaign; ids from another campaign simply match nothing.
    if (args.ids && args.ids.length > 0) {
      const table = graphEntityTable(args.entity);
      const ids = [...new Set(args.ids)].slice(0, 50);
      const marks = ids.map(() => "?").join(",");
      const rows = this.store.db
        .prepare(`SELECT * FROM ${table} WHERE campaign_id = ? AND id IN (${marks})`)
        .all(campaignId, ...ids);
      return { items: rows, truncated: false, omitted: 0, snapshot_seq: camp.event_head };
    }
    let rows: unknown[] = [];
    switch (args.entity) {
      case "facts":
        rows = this.store.db
          .prepare(
            `SELECT id, revision, proposition, fact_key, epistemic_status, source_grade, validity, support_refs_json, counter_refs_json, conditions_json, identity_ref FROM facts WHERE campaign_id = ? ORDER BY created_seq ${dir} LIMIT ? OFFSET ?`,
          )
          .all(campaignId, limit + 1, offset);
        break;
      case "steps":
        rows = this.store.db
          .prepare(
            `SELECT id, revision, kind, question, status, priority, blocked_reason, last_failure, next_action, method_family, fingerprint, attempt_count, branch_id, preconditions_json FROM steps WHERE campaign_id = ? ORDER BY created_seq ${dir} LIMIT ? OFFSET ?`,
          )
          .all(campaignId, limit + 1, offset);
        break;
      case "goals":
        rows = this.store.db
          .prepare(`SELECT id, revision, statement, is_root, status, parent_id FROM goals WHERE campaign_id = ? ORDER BY created_seq ${dir} LIMIT ? OFFSET ?`)
          .all(campaignId, limit + 1, offset);
        break;
      case "findings":
        rows = this.store.db
          .prepare(
            `SELECT id, revision, claim, status, evidence_refs_json, scope_json, conditions_json, impact, dedup_key FROM findings WHERE campaign_id = ? ORDER BY created_seq ${dir} LIMIT ? OFFSET ?`,
          )
          .all(campaignId, limit + 1, offset);
        break;
      case "coverage":
        rows = this.store.db
          .prepare("SELECT id, revision, obligation, applicability, execution_state, outcome, evidence_state, mandatory FROM coverage_items WHERE campaign_id = ? LIMIT ? OFFSET ?")
          .all(campaignId, limit + 1, offset);
        break;
      case "observations":
        rows = this.store.db
          .prepare(`SELECT id, revision, subject, body_json, env_rev, observed_at FROM observations WHERE campaign_id = ? ORDER BY created_seq ${dir} LIMIT ? OFFSET ?`)
          .all(campaignId, limit + 1, offset);
        break;
      default:
        throw invalidInput("unknown_entity", `graph_query entity ${args.entity} not allowed`);
    }
    const truncated = rows.length > limit;
    const items = truncated ? rows.slice(0, limit) : rows;
    return { items, truncated, omitted: truncated ? 1 : 0, snapshot_seq: camp.event_head };
  }

  recentInvocations(
    campaignId: string,
    limit = 6,
  ): {
    created_at: string;
    updated_at: string;
    kind: string;
    purpose: string | null;
    state: string;
    actual_tokens: number;
    status: string | null;
    error_json: string | null;
  }[] {
    return this.store.db
      .prepare(
        "SELECT created_at, updated_at, kind, purpose, state, actual_tokens, status, error_json FROM invocations WHERE campaign_id = ? ORDER BY created_at DESC LIMIT ?",
      )
      .all(campaignId, limit) as {
      created_at: string;
      updated_at: string;
      kind: string;
      purpose: string | null;
      state: string;
      actual_tokens: number;
      status: string | null;
      error_json: string | null;
    }[];
  }

  list(table: string, campaignId: string): Record<string, unknown>[] {
    const allowed = new Set(["steps", "facts", "findings", "events", "observations", "coverage_items", "task_runs", "invocations", "goals", "artifacts"]);
    if (!allowed.has(table)) throw denied("table_not_allowed", table);
    return this.store.db.prepare(`SELECT * FROM ${table} WHERE campaign_id = ? ORDER BY rowid`).all(campaignId) as Record<
      string,
      unknown
    >[];
  }

  consumeEvents(campaignId: string): DomainEvent[] {
    const rows = this.store.db
      .prepare("SELECT * FROM events WHERE campaign_id = ? AND consumed = 0 ORDER BY seq")
      .all(campaignId) as Record<string, unknown>[];
    this.store.db.prepare("UPDATE events SET consumed = 1 WHERE campaign_id = ? AND consumed = 0").run(campaignId);
    return rows.map(rowToEvent);
  }

  unconsumedCount(campaignId: string): number {
    const row = this.store.db
      .prepare(
        `SELECT COUNT(*) AS c FROM events WHERE campaign_id = ? AND consumed = 0
         AND type IN ('observation.recorded','fact.accepted','finding.proposed','control.changed','step.ready','coverage.updated')`,
      )
      .get(campaignId) as {
      c: number;
    };
    return Number(row.c);
  }

  counts(campaignId: string): {
    ready: number;
    blocked: number;
    deferred: number;
    running: number;
    frontier: number;
  } {
    const ready = (this.store.db.prepare("SELECT COUNT(*) AS c FROM steps WHERE campaign_id = ? AND status = 'ready'").get(campaignId) as { c: number }).c;
    const blocked = (this.store.db.prepare("SELECT COUNT(*) AS c FROM steps WHERE campaign_id = ? AND status = 'blocked'").get(campaignId) as { c: number }).c;
    const deferred = (this.store.db.prepare("SELECT COUNT(*) AS c FROM steps WHERE campaign_id = ? AND status = 'deferred'").get(campaignId) as { c: number }).c;
    const running = (this.store.db.prepare("SELECT COUNT(*) AS c FROM steps WHERE campaign_id = ? AND status IN ('leased','running')").get(campaignId) as { c: number }).c;
    return { ready: Number(ready), blocked: Number(blocked), deferred: Number(deferred), running: Number(running), frontier: Number(ready) + Number(blocked) + Number(deferred) + Number(running) };
  }

  /** Same patch semantics as updateCoverage but keyed by coverage item id. */
  updateCoverageById(
    campaignId: string,
    coverageId: string,
    patch: Partial<{
      execution_state: CoverageExecutionState;
      outcome: CoverageOutcome;
      evidence_state: CoverageEvidenceState;
      applicability: CoverageApplicability;
    }>,
  ): void {
    const row = this.store.db
      .prepare("SELECT id, obligation FROM coverage_items WHERE id = ? AND campaign_id = ?")
      .get(coverageId, campaignId) as { id: string; obligation: string } | undefined;
    if (!row) return;
    this.updateCoverage(campaignId, row.obligation, patch);
  }

  updateCoverage(
    campaignId: string,
    obligation: string,
    patch: Partial<{
      execution_state: CoverageExecutionState;
      outcome: CoverageOutcome;
      evidence_state: CoverageEvidenceState;
      applicability: CoverageApplicability;
    }>,
  ): void {
    const row = this.store.db
      .prepare("SELECT id, execution_state FROM coverage_items WHERE campaign_id = ? AND obligation = ?")
      .get(campaignId, obligation) as { id: string; execution_state: string } | undefined;
    if (!row) return;
    this.store.db
      .prepare(
        `UPDATE coverage_items SET
          execution_state = COALESCE(?, execution_state),
          outcome = COALESCE(?, outcome),
          evidence_state = COALESCE(?, evidence_state),
          applicability = COALESCE(?, applicability),
          revision = revision + 1
         WHERE id = ?`,
      )
      .run(patch.execution_state ?? null, patch.outcome ?? null, patch.evidence_state ?? null, patch.applicability ?? null, row.id);
    this.appendEvent(campaignId, "coverage.updated", { obligation, patch }, { kind: "controller", id: "engine" }, row.id);
  }

  saveWorld(campaignId: string, world: unknown, authority?: WriteAuthority, lease?: RunLease): void {
    this.store.transaction(() => {
      this.assertWriteAuthority(campaignId, authority, lease);
      this.store.db
        .prepare("INSERT INTO world_state(campaign_id, json) VALUES (?, ?) ON CONFLICT(campaign_id) DO UPDATE SET json = excluded.json")
        .run(campaignId, asJson(world));
    });
  }

  getWorld<T>(campaignId: string, fallback: T): T {
    const row = this.store.db.prepare("SELECT json FROM world_state WHERE campaign_id = ?").get(campaignId) as { json: string } | undefined;
    return row ? fromJson<T>(row.json, fallback) : fallback;
  }

  saveReport(campaignId: string, report: unknown): string {
    const id = newId("snap");
    const seq = this.getCampaign(campaignId).event_head;
    this.store.db
      .prepare("INSERT INTO report_snapshots(id, campaign_id, seq, json, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, campaignId, seq, asJson(report), nowIso());
    return id;
  }

  latestReport(campaignId: string): unknown | null {
    const row = this.store.db
      .prepare("SELECT json FROM report_snapshots WHERE campaign_id = ? ORDER BY seq DESC LIMIT 1")
      .get(campaignId) as { json: string } | undefined;
    return row ? fromJson(row.json, null) : null;
  }

  incrementEmptyReviews(campaignId: string): number {
    this.store.db.prepare("UPDATE campaigns SET empty_reviews = empty_reviews + 1, updated_at = ? WHERE id = ?").run(nowIso(), campaignId);
    return this.getCampaign(campaignId).empty_reviews;
  }

  resetEmptyReviews(campaignId: string): void {
    this.store.db.prepare("UPDATE campaigns SET empty_reviews = 0, updated_at = ? WHERE id = ?").run(nowIso(), campaignId);
  }

  bumpProgress(campaignId: string): void {
    this.store.db
      .prepare("UPDATE campaigns SET progress_epoch = progress_epoch + 1, empty_reviews = 0, updated_at = ? WHERE id = ?")
      .run(nowIso(), campaignId);
  }

  markRequested(campaignId: string, seq: number): void {
    this.store.db.prepare("UPDATE campaigns SET requested_seq = MAX(requested_seq, ?), updated_at = ? WHERE id = ?").run(seq, nowIso(), campaignId);
  }

  appendEvent(campaignId: string, type: string, payload: unknown, actor: Actor, entityId?: string, submissionId?: string): number {
    const camp = this.store.db.prepare("SELECT event_head FROM campaigns WHERE id = ?").get(campaignId) as { event_head: number };
    const seq = camp.event_head + 1;
    const eventId = newId("evt");
    const now = nowIso();
    this.store.db.prepare("UPDATE campaigns SET event_head = ?, updated_at = ? WHERE id = ?").run(seq, now, campaignId);
    this.store.db
      .prepare(
        `INSERT INTO events(event_id, campaign_id, seq, schema_version, type, actor_json, entity_id, correlation_id, submission_id, recorded_at, payload_json, consumed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      )
      .run(
        eventId,
        campaignId,
        seq,
        SCHEMA_VERSION,
        type,
        asJson(actor),
        entityId ?? null,
        newCorrelationId(),
        submissionId ?? null,
        now,
        asJson(payload),
      );
    this.store.db.prepare("INSERT INTO outbox(campaign_id, event_seq, created_at, processed) VALUES (?, ?, ?, 0)").run(campaignId, seq, now);
    return seq;
  }

  private applyOneOp(
    campaignId: string,
    runId: string,
    submissionId: string,
    op: ProposalOp,
    ids: Record<string, string>,
    warnings: Record<string, unknown>[],
    authority: WriteAuthority,
  ): { seq: number; material: boolean } {
    const camp = this.getCampaign(campaignId);
    const root = this.store.db.prepare("SELECT id FROM goals WHERE campaign_id = ? AND is_root = 1").get(campaignId) as { id: string };
    switch (op.op) {
      case "propose_step": {
        const step = op.step;
        if (!step.question || !step.kind || !step.methodFamily) {
          throw invalidInput("step_incomplete", "propose_step missing fields");
        }
        const already = Number(
          (this.store.db.prepare("SELECT COUNT(*) AS c FROM steps WHERE campaign_id = ? AND source_run_id = ?").get(campaignId, runId) as { c: number }).c,
        );
        if (already >= 8) {
          warnings.push({
            op: "propose_step",
            status: "dropped",
            detail: "max_steps_per_decision_reached",
            limit: 8,
            question: step.question.slice(0, 140),
          });
          return { seq: camp.event_head, material: false };
        }
        const preconditions = step.preconditions ?? { op: "all", of: [] };
        const fp = this.stepFingerprintResolve(campaignId, {
          kind: step.kind,
          methodFamily: step.methodFamily,
          question: step.question,
          goalRefs: step.goalRefs,
          inputRefs: step.inputRefs,
          preconditions,
          explicit: step.fingerprint,
        });
        const result = this.proposeStepDirect({
          campaign_id: campaignId,
          producer_id: `inner-${runId}`,
          submission_id: `${submissionId}:${fp}`,
          run_id: runId,
          question: step.question,
          kind: step.kind,
          goal_refs: step.goalRefs?.length ? step.goalRefs : [root.id],
          preconditions,
          method_family: step.methodFamily,
          expected_observations: step.expectedObservations ?? [],
          completion_criteria: step.completionCriteria ?? "observe",
          fingerprint: fp,
          reopen_rule: step.reopenRule ?? { kind: "never" },
          branch_id: step.branchId,
          input_refs: step.inputRefs,
          request_review: false,
          authority,
        });
        Object.assign(ids, result.canonical_ids);
        if (result.extra?.merged) {
          warnings.push({
            op: "propose_step",
            status: "merged",
            step_id: result.canonical_ids.step_id,
            question: step.question.slice(0, 140),
          });
        } else if (result.extra?.step_status === "blocked") {
          const missing = this.missingPreconditionRefs(campaignId, preconditions);
          warnings.push({
            op: "propose_step",
            status: "blocked",
            step_id: result.canonical_ids.step_id,
            blocked_reason: "unknown_precondition",
            ...(missing.keys.length > 0 ? { missing_precondition_keys: missing.keys } : {}),
            ...(missing.ids.length > 0 ? { missing_precondition_fact_ids: missing.ids } : {}),
            available_fact_keys: this.availableFactKeys(campaignId),
            hint: "This step was created blocked and will NOT execute until its precondition facts exist and are accepted. Use empty preconditions { op: 'all', of: [] } or reference an existing/planned fact_key.",
          });
        }
        return { seq: result.seq, material: true };
      }
      case "revise_step_priority": {
        if (typeof op.expected_revision !== "number") {
          throw invalidInput("revision_required", "revise_step_priority requires expected_revision (read the step first)");
        }
        const row = this.store.db.prepare("SELECT revision FROM steps WHERE id = ? AND campaign_id = ?").get(op.step_id, campaignId) as
          | { revision: number }
          | undefined;
        if (!row) throw invalidInput("step_not_found", "step not found");
        if (row.revision !== op.expected_revision) throw conflict("revision_conflict", "step revision mismatch");
        this.store.db.prepare("UPDATE steps SET priority = ?, revision = revision + 1 WHERE id = ?").run(op.priority, op.step_id);
        return { seq: camp.event_head, material: false };
      }
      case "retire_step": {
        if (typeof op.expected_revision !== "number") {
          throw invalidInput("revision_required", "retire_step requires expected_revision (read the step first)");
        }
        const row = this.store.db.prepare("SELECT revision, status FROM steps WHERE id = ? AND campaign_id = ?").get(op.step_id, campaignId) as
          | { revision: number; status: StepStatus }
          | undefined;
        if (!row) throw invalidInput("step_not_found", "step not found");
        if (row.revision !== op.expected_revision) throw conflict("revision_conflict", "step revision mismatch");
        this.store.db.prepare("UPDATE steps SET status = 'retired', revision = revision + 1, blocked_reason = ? WHERE id = ?").run(op.reason, op.step_id);
        const seq = this.appendEvent(campaignId, "step.retired", { step_id: op.step_id, reason: op.reason }, { kind: "worker", id: runId }, op.step_id);
        return { seq, material: true };
      }
      case "propose_subgoal": {
        this.assertEntityCampaign(campaignId, op.parent_id);
        const parent = this.store.db.prepare("SELECT is_root, id FROM goals WHERE id = ? AND campaign_id = ?").get(op.parent_id, campaignId) as
          | { is_root: number; id: string }
          | undefined;
        if (!parent) throw invalidInput("parent_missing", "parent goal not in campaign");
        const id = newId("goal");
        const seq = this.appendEvent(campaignId, "goal.created", { goal_id: id, parent: op.parent_id }, { kind: "worker", id: runId }, id);
        this.store.db
          .prepare(
            `INSERT INTO goals(id, campaign_id, schema_version, revision, created_at, created_seq, updated_seq, statement, parent_id, is_root, success_predicate_ref, mandatory, status, evidence_refs_json)
             VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, 0, ?, 0, 'active', '[]')`,
          )
          .run(id, campaignId, SCHEMA_VERSION, nowIso(), seq, seq, op.statement, op.parent_id, op.success_predicate_ref ?? "none");
        ids[id] = id;
        return { seq, material: true };
      }
      case "retire_subgoal": {
        const g = this.store.db.prepare("SELECT is_root, revision FROM goals WHERE id = ? AND campaign_id = ?").get(op.goal_id, campaignId) as
          | { is_root: number; revision: number }
          | undefined;
        if (!g) throw invalidInput("goal_not_found", "goal not found");
        if (g.is_root) throw denied("root_goal_protected", "root goal cannot be retired by worker");
        this.store.db
          .prepare("UPDATE goals SET status = 'retired', retired_reason = ?, revision = revision + 1 WHERE id = ?")
          .run(op.reason, op.goal_id);
        const seq = this.appendEvent(campaignId, "goal.retired", { goal_id: op.goal_id, reason: op.reason }, { kind: "worker", id: runId }, op.goal_id);
        return { seq, material: true };
      }
      case "propose_hypothesis": {
        const res = this.submitFact({
          campaign_id: campaignId,
          producer_id: `hyp-${runId}`,
          submission_id: `${submissionId}:hyp:${hashJson(op.proposition)}`,
          run_id: runId,
          proposition: op.proposition,
          fact_key: op.fact_key,
          support_refs: op.support_refs,
          conditions: op.conditions,
          source_grade: "derived",
          request_review: false,
          authority,
        });
        if (res.reason === "rejected") {
          warnings.push({
            op: "propose_hypothesis",
            status: "rejected",
            detail: String(res.extra?.detail ?? "missing_evidence"),
            missing_refs: this.missingSupportRefs(campaignId, op.support_refs),
            proposition: op.proposition.slice(0, 140),
          });
          return { seq: res.seq, material: false };
        }
        const factId = res.canonical_ids.fact_id;
        if (factId) {
          ids[factId] = factId;
          ids.fact_id = factId;
        }
        const testSpec = extractHypothesisTestSpec(op.conditions);
        if (!testSpec?.confirm_if && !testSpec?.falsify_if) {
          warnings.push({
            op: "propose_hypothesis",
            ...(factId ? { fact_id: factId } : {}),
            warning: "hypothesis_missing_falsification_criteria",
            hint: "Specify target_surface, confirm_if, and falsify_if so a verify step can decisively confirm or refute this hypothesis.",
          });
        }
        if (factId && op.verify_method) {
          const verSeq = this.createTargetedVerifyStep(
            campaignId,
            runId,
            submissionId,
            root.id,
            { targetId: factId, method: op.verify_method },
            ids,
            authority,
          );
          return { seq: verSeq, material: true };
        }
        return { seq: res.seq, material: false };
      }
      case "request_verification": {
        const seq = this.createTargetedVerifyStep(
          campaignId,
          runId,
          submissionId,
          root.id,
          {
            targetId: op.finding_or_fact_id,
            method: op.method,
            question: op.question,
            expectedObservations: op.expected_observations,
          },
          ids,
          authority,
        );
        return { seq, material: true };
      }
      case "propose_coverage_item": {
        const id = newId("cov");
        const seq = this.appendEvent(campaignId, "coverage.updated", { obligation: op.obligation }, { kind: "worker", id: runId }, id);
        this.store.db
          .prepare(
            `INSERT INTO coverage_items(id, campaign_id, schema_version, revision, created_at, created_seq, updated_seq, obligation, dimensions_json, applicability, execution_state, outcome, evidence_state, mandatory)
             VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, 'applicable', 'untested', 'none', 'missing', ?)`,
          )
          .run(id, campaignId, SCHEMA_VERSION, nowIso(), seq, seq, op.obligation, asJson(op.dimensions), op.mandatory ? 1 : 0);
        ids[id] = id;
        return { seq, material: false };
      }
      case "recommend_state":
        this.appendEvent(campaignId, "control.changed", { recommend_state: op.state, reason: op.reason }, { kind: "worker", id: runId });
        return { seq: this.getCampaign(campaignId).event_head, material: false };
    }
  }

  /**
   * Create a priority-10 targeted verify step for a finding or hypothesis fact.
   * When targeting a hypothesis that carries structured test criteria
   * (target_surface / confirm_if / falsify_if), propagate those criteria into
   * the step question and expected_observations so Execute tests the exact
   * surface and returns an explicit verification_result verdict.
   */
  private createTargetedVerifyStep(
    campaignId: string,
    runId: string,
    submissionId: string,
    rootGoalId: string,
    args: { targetId: string; method: string; question?: string; expectedObservations?: string[] },
    ids: Record<string, string>,
    authority: WriteAuthority,
  ): number {
    const targetFinding = this.store.db
      .prepare("SELECT revision FROM findings WHERE id = ? AND campaign_id = ?")
      .get(args.targetId, campaignId) as { revision: number } | undefined;
    const targetFact = targetFinding
      ? undefined
      : (this.store.db
          .prepare("SELECT revision, proposition, conditions_json FROM facts WHERE id = ? AND campaign_id = ?")
          .get(args.targetId, campaignId) as
          | { revision: number; proposition: string; conditions_json: string | null }
          | undefined);
    const revision = (targetFinding ?? targetFact)?.revision;
    if (revision === undefined) {
      throw invalidInput("verification_target_missing", `verification target ${args.targetId} not in campaign`);
    }
    const testSpec = targetFact ? extractHypothesisTestSpec(fromJson(targetFact.conditions_json ?? "{}", {})) : null;
    let question = args.question;
    let expectedObservations = args.expectedObservations;
    let completionCriteria = "verdict";
    if (targetFact && testSpec) {
      if (!question) {
        const parts = [`Verify hypothesis ${args.targetId}: "${targetFact.proposition}" via ${args.method}.`];
        if (testSpec.target_surface) parts.push(`Target surface: ${testSpec.target_surface}.`);
        if (testSpec.confirm_if) parts.push(`Confirm iff: ${testSpec.confirm_if}.`);
        if (testSpec.falsify_if) parts.push(`Falsify iff: ${testSpec.falsify_if}.`);
        parts.push(`Submit verification_result targeting ${args.targetId} with fresh in-run evidence.`);
        question = parts.join(" ");
      }
      if (!expectedObservations) {
        expectedObservations = [
          ...(testSpec.target_surface ? [`surface: ${testSpec.target_surface}`] : []),
          ...(testSpec.confirm_if ? [`confirm_if: ${testSpec.confirm_if}`] : []),
          ...(testSpec.falsify_if ? [`falsify_if: ${testSpec.falsify_if}`] : []),
          "verification",
        ];
      }
      completionCriteria = `Submit verification_result (confirmed|refuted|inconclusive) for ${args.targetId} from direct observation`;
    }
    const result = this.proposeStepDirect({
      campaign_id: campaignId,
      producer_id: `ver-${runId}`,
      submission_id: `${submissionId}:ver:${args.targetId}`,
      run_id: runId,
      question: question ?? `verify ${args.targetId} via ${args.method}`,
      kind: "verify",
      goal_refs: [rootGoalId],
      preconditions: { op: "all", of: [] },
      method_family: args.method,
      expected_observations: expectedObservations ?? ["verification"],
      completion_criteria: completionCriteria,
      fingerprint: createHash("sha256").update(`verify|${args.targetId}|${args.method}`).digest("hex").slice(0, 32),
      reopen_rule: { kind: "never" },
      priority: 10,
      request_review: false,
      input_refs: [{ id: args.targetId, revision }],
      authority,
    });
    Object.assign(ids, result.canonical_ids);
    return result.seq;
  }

  private availableFactKeys(campaignId: string): string[] {
    const rows = this.store.db
      .prepare(
        `SELECT DISTINCT fact_key FROM facts
         WHERE campaign_id = ? AND validity = 'current' AND epistemic_status = 'accepted' AND fact_key IS NOT NULL AND fact_key != ''
         ORDER BY fact_key ASC`,
      )
      .all(campaignId) as { fact_key: string }[];
    return rows.map((r) => r.fact_key);
  }

  private missingPreconditionRefs(campaignId: string, expr: PredicateExpr): { keys: string[]; ids: string[] } {
    const refs = collectFactRefs(expr);
    const keys = refs.keys.filter((key) => this.preconditionValue(campaignId, { op: "atom", key }) !== "true");
    const ids = refs.ids.filter((fact_id) => this.preconditionValue(campaignId, { op: "atom", fact_id }) !== "true");
    return { keys, ids };
  }

  private missingSupportRefs(campaignId: string, ids: string[]): string[] {
    if (ids.length === 0) return [];
    const missing: string[] = [];
    for (const id of ids) {
      try {
        if (!this.refsExist(campaignId, [id])) missing.push(id);
      } catch {
        missing.push(id);
      }
    }
    return missing;
  }

  private preconditionValue(campaignId: string, expr: PredicateExpr): ReturnType<FactLookup> {
    const lookup: FactLookup = ({ fact_id, key }) => {
      if (fact_id) {
        const row = this.store.db
          .prepare("SELECT epistemic_status, validity, campaign_id FROM facts WHERE id = ?")
          .get(fact_id) as { epistemic_status: string; validity: string; campaign_id: string } | undefined;
        if (!row) return "unknown";
        if (row.campaign_id !== campaignId) throw denied("cross_campaign_ref", "fact belongs to another campaign");
        if (row.validity !== "current") return "unknown";
        if (row.epistemic_status === "accepted") return "true";
        if (row.epistemic_status === "disputed" || row.epistemic_status === "retracted" || row.epistemic_status === "stale") {
          return "unknown";
        }
        return "unknown";
      }
      if (key) {
        const row = this.store.db
          .prepare(
            "SELECT epistemic_status, validity FROM facts WHERE campaign_id = ? AND fact_key = ? AND epistemic_status IN ('accepted','disputed') ORDER BY created_seq DESC LIMIT 1",
          )
          .get(campaignId, key) as { epistemic_status: string; validity: string } | undefined;
        if (!row) return "unknown";
        if (row.validity !== "current") return "unknown";
        if (row.epistemic_status === "accepted") return "true";
        return "unknown";
      }
      return "true";
    };
    return evalPredicate(expr, lookup);
  }

  private assertRun(campaignId: string, runId: string): void {
    const run = this.store.db.prepare("SELECT campaign_id FROM task_runs WHERE id = ?").get(runId) as { campaign_id: string } | undefined;
    if (!run) throw invalidInput("unknown_run", "execution id does not exist");
    if (run.campaign_id !== campaignId) throw denied("cross_campaign_ref", "run belongs to another campaign");
  }

  /**
   * Resolve the provenance of one business-state write.
   *
   * Production worker paths pass an explicit worker authority (or, for legacy
   * call sites, the lease it is derived from); control-plane/recovery paths
   * pass `controller`/`recovery`/`archival`; bare calls are the trusted system
   * seeding path used by tests and CLI-level setup. There is no way to present
   * a *worker* write without proving its run, so an omitted authority cannot
   * smuggle a stale worker into production: the production callers all pass
   * one (see PiWorkerFactory, ToolGateway, Engine).
   */
  private assertWriteAuthority(campaignId: string, authority?: WriteAuthority, lease?: RunLease, runId?: string): void {
    if (authority) {
      if (isWorkerAuthority(authority)) {
        if (authority.run.campaign_id !== campaignId) {
          throw denied("cross_campaign_ref", "worker authority belongs to another campaign");
        }
        if (runId && authority.run.run_id !== runId) {
          throw denied("authority_mismatch", "worker authority does not match the write's run");
        }
        if (authority.controller && authority.controller.campaign_id !== campaignId) {
          throw denied("cross_campaign_ref", "controller authority belongs to another campaign");
        }
        if (
          authority.controller &&
          (authority.controller.owner !== authority.run.lease_owner ||
            authority.controller.generation !== authority.run.controller_generation)
        ) {
          throw denied("authority_mismatch", "controller authority does not match the worker lease");
        }
        this.assertWorkerWrite(authority.run);
        return;
      }
      if (authority.source === "controller") {
        if (authority.controller.campaign_id !== campaignId) {
          throw denied("cross_campaign_ref", "controller authority belongs to another campaign");
        }
        if (!this.controllerLeaseValidTx(authority.controller)) {
          throw denied("lease_lost", "controller lease is not held");
        }
        if (authority.run && authority.run.campaign_id !== campaignId) {
          throw denied("cross_campaign_ref", "run authority belongs to another campaign");
        }
        return;
      }
      // recovery / archival / system: trusted actors, but never anonymous.
      if (typeof authority.reason !== "string" || authority.reason.trim().length === 0) {
        throw invalidInput("authority_reason_required", `${authority.source} writes require a reason`);
      }
      if (authority.run && authority.run.campaign_id !== campaignId) {
        throw denied("cross_campaign_ref", "run authority belongs to another campaign");
      }
      return;
    }
    if (lease) {
      // Legacy call-site compatibility; same strict worker checks.
      this.assertWorkerWrite(lease);
      return;
    }
    // Trusted system path (seeding/control plane). Production worker code never
    // lands here: every factory/tool-gateway write passes an authority.
  }

  /**
   * Worker-write fence (H03 §5.7): inside the write transaction, the run must
   * still be live, the caller's fence must match, and the run must carry the
   * controller generation that claimed it — a NULL generation is never a valid
   * worker (pre-v6 rows cannot write). That generation must still hold the
   * live controller lock, and the real database deadline (not the snapshot)
   * must not have lapsed. A fenced-off worker cannot write new business state;
   * its already-persisted results stay archived.
   */
  private assertWorkerWrite(lease: RunLease): void {
    if (lease.controller_generation == null || !Number.isSafeInteger(lease.controller_generation)) {
      throw denied("lease_lost", "worker lease has no controller generation");
    }
    if (!lease.lease_owner) throw denied("lease_lost", "worker lease has no controller owner");
    const run = this.store.db
      .prepare("SELECT campaign_id, state, fence, controller_generation, lease_owner, deadline_ms FROM task_runs WHERE id = ?")
      .get(lease.run_id) as Record<string, unknown> | undefined;
    if (!run) throw denied("lease_lost", "run not found");
    if (String(run.campaign_id) !== lease.campaign_id) throw denied("cross_campaign_ref", "run belongs to another campaign");
    if (run.state !== "claimed" && run.state !== "running") throw denied("lease_lost", `run is ${String(run.state)}`);
    if (Number(run.fence) !== lease.fence) throw denied("lease_lost", "stale fence");
    // A run whose real lease lapsed cannot write, even before periodic
    // recovery marks it (deadline <= now is expired).
    if (Date.now() >= Number(run.deadline_ms)) throw denied("lease_lost", "run lease expired");
    if (run.controller_generation == null) throw denied("lease_lost", "run has no controller generation");
    if (Number(run.controller_generation) !== lease.controller_generation) {
      throw denied("lease_lost", "run controller generation mismatch");
    }
    if (String(run.lease_owner ?? "") !== lease.lease_owner) {
      throw denied("lease_lost", "run lease owner mismatch");
    }
    const lock = this.store.db
      .prepare("SELECT 1 FROM controller_locks WHERE campaign_id = ? AND owner = ? AND generation = ? AND lease_until > ?")
      .get(lease.campaign_id, lease.lease_owner, lease.controller_generation, Date.now());
    if (!lock) throw denied("lease_lost", "controller generation superseded");
  }

  private refsExist(campaignId: string, ids: string[]): boolean {
    for (const id of ids) {
      const obs = this.store.db.prepare("SELECT campaign_id FROM observations WHERE id = ?").get(id) as { campaign_id: string } | undefined;
      const art = this.store.db
        .prepare("SELECT campaign_id, path, hash, integrity_state, truncated FROM artifacts WHERE id = ?")
        .get(id) as
        | { campaign_id: string; path: string; hash: string; integrity_state: string; truncated: number }
        | undefined;
      const fact = this.store.db.prepare("SELECT campaign_id FROM facts WHERE id = ?").get(id) as { campaign_id: string } | undefined;
      if (art) {
        if (art.campaign_id !== campaignId) throw denied("cross_campaign_ref", "reference belongs to another campaign");
        if (art.integrity_state !== "complete" || art.truncated) return false;
        if (!this.artifacts.verify(art.path, art.hash)) return false;
        continue;
      }
      const hit = obs ?? fact;
      if (!hit) return false;
      if (hit.campaign_id !== campaignId) throw denied("cross_campaign_ref", "reference belongs to another campaign");
    }
    return true;
  }

  private assertRefsSameCampaign(campaignId: string, ids: string[]): void {
    for (const id of ids) this.assertEntityCampaign(campaignId, id);
  }

  private assertEntityCampaign(campaignId: string, id: string): void {
    const tables = ["facts", "goals", "steps", "observations", "findings", "coverage_items", "artifacts"];
    for (const t of tables) {
      const row = this.store.db.prepare(`SELECT campaign_id FROM ${t} WHERE id = ?`).get(id) as { campaign_id: string } | undefined;
      if (row) {
        if (row.campaign_id !== campaignId) throw denied("cross_campaign_ref", `${t} ${id} belongs to another campaign`);
        return;
      }
    }
    throw invalidInput("unknown_ref", `unknown reference ${id}`);
  }

  private findOpposite(campaignId: string, proposition: string, factKey?: string): string | undefined {
    if (factKey) {
      const row = this.store.db
        .prepare("SELECT id, proposition FROM facts WHERE campaign_id = ? AND fact_key = ? AND epistemic_status = 'accepted'")
        .get(campaignId, factKey) as { id: string; proposition: string } | undefined;
      if (row && normalizeProp(row.proposition) !== normalizeProp(proposition)) return row.id;
    }
    const notForm = proposition.startsWith("NOT ") ? proposition.slice(4) : `NOT ${proposition}`;
    const row = this.store.db
      .prepare("SELECT id FROM facts WHERE campaign_id = ? AND proposition = ?")
      .get(campaignId, notForm) as { id: string } | undefined;
    return row?.id;
  }
}

function normalizeProp(s: string): string {
  return s.trim().toLowerCase();
}

function buildMemoryPreview(content: string, snippetText: string | null | undefined, queryTokens: string[]): string {
  if (content.length <= 600) return content;
  if (typeof snippetText === "string" && snippetText.length > 0) {
    return snippetText.slice(0, 600);
  }
  const lower = content.toLowerCase();
  for (const tok of queryTokens) {
    const idx = lower.indexOf(tok.toLowerCase());
    if (idx >= 0) {
      const start = Math.max(0, idx - 120);
      const slice = content.slice(start, start + 600);
      return start > 0 ? `...${slice.slice(3)}` : slice;
    }
  }
  return content.slice(0, 600);
}

function outcomeToStepStatus(reason: TaskOutcome["reason"]): StepStatus {
  switch (reason) {
    case "resolved":
      return "resolved";
    case "deferred":
    case "budget":
    case "context_limit":
    case "protocol_error":
    case "incomplete_protocol":
      return "deferred";
    case "blocked":
      return "blocked";
    case "cancelled":
      return "retired";
    default:
      return "deferred";
  }
}

function rowToEvent(row: Record<string, unknown>): DomainEvent {
  return {
    eventId: String(row.event_id),
    campaignId: String(row.campaign_id),
    seq: Number(row.seq),
    schemaVersion: Number(row.schema_version),
    type: String(row.type),
    actor: fromJson(String(row.actor_json), { kind: "controller", id: "?" }),
    entityId: row.entity_id ? String(row.entity_id) : undefined,
    correlationId: String(row.correlation_id),
    submissionId: row.submission_id ? String(row.submission_id) : undefined,
    recordedAt: String(row.recorded_at),
    payload: fromJson(String(row.payload_json), {}),
  };
}
