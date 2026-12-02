import { dirname, join } from "node:path";
import { Agent, type AgentEvent, type AgentTool } from "@earendil-works/pi-agent-core";
import { Type, type TProperties } from "typebox";
import { loadPrompt } from "../../context/builder.ts";
import { projectGraphItems } from "../../context/model-view.ts";
import type { WriteAuthority } from "../../contracts/authority.ts";
import type { FinalizationConfig } from "../../contracts/finalization.ts";
import {
  frameworkReason,
  isSemanticDisposition,
  needsFinalizer,
  parseFinishInput,
  type FinalizeContext,
  type PrimaryStopTrigger,
  type WorkerPhase,
} from "../../contracts/finalization.ts";
import type { ContextPack, WorkerFactory, WorkerRuntime } from "../../contracts/worker-runtime.ts";
import { goalClaimReviewable } from "../../domain/completion.ts";
import { DomainError } from "../../domain/errors.ts";
import { newId } from "../../domain/ids.ts";
import { ALLOWED_PROPOSAL_OPS, type ReadSetEntry, type RunLease, type TaskOutcome, type WorkerMode } from "../../domain/types.ts";
import type { BudgetLedger } from "../../gateway/budget-ledger.ts";
import { ingestToolOutputAsData, type ModelGateway, type ToolGateway } from "../../gateway/gateways.ts";
import type { StorageService } from "../../storage/service.ts";
import { isKaliProfile } from "../../tools/kali-profile.ts";
import {
  KALI_RUN_DESCRIPTION,
  KALI_RUN_PARAMETERS,
  KALI_WRITE_DESCRIPTION,
  KALI_WRITE_PARAMETERS,
  PLAYWRIGHT_DESCRIPTION,
  PLAYWRIGHT_PARAMETERS,
} from "../../tools/kali-schemas.ts";
import type { KaliRuntime } from "../../tools/kali-runtime.ts";
import { actWorld, inspectWorld, type LabWorld } from "../../tools/synthetic.ts";
import type { StreamFn as PiStreamFn } from "@earendil-works/pi-agent-core";
import { SCRIPTED_MODEL, type TurnChooser, createScriptedStreamFn } from "./scripted-stream.ts";

function isAuthorityLoss(err: unknown): boolean {
  return err instanceof DomainError && (err.code === "lease_lost" || err.code === "stale_fence");
}

export const TOOL_STDOUT_PREVIEW = 50_000;
export const TOOL_STDERR_PREVIEW = 2000;
export const ARTIFACT_SLICE_MAX = 50_000;

export interface FactoryDeps {
  storage: StorageService;
  /** `signals` carry the worker abort switch and the Engine/RunScope signal. */
  modelGatewayFor: (lease: RunLease, inner: PiStreamFn, signals: readonly AbortSignal[]) => ModelGateway;
  toolGatewayFor: (lease: RunLease) => ToolGateway;
  chooseDecide: TurnChooser;
  chooseExecute: TurnChooser;
  getMaxTurns: () => { decide: number; execute: number; tools?: number };
  getFinalization: () => FinalizationConfig;
  budget: BudgetLedger;
  kali?: KaliRuntime;
  liveStream?: PiStreamFn;
}

export class PiWorkerFactory implements WorkerFactory {
  constructor(private readonly deps: FactoryDeps) {}

  create(mode: WorkerMode, run_id: string): WorkerRuntime {
    return new PiWorker(mode, run_id, this.deps);
  }
}

/** submit_fact description follows the task's actual acceptance policy. */
function submitFactDescription(storage: FactoryDeps["storage"], lease: RunLease): string {
  let spec: { mode: string; root_goal: { success_predicate_ref: string }; verification_policy: { require_independent_verify: boolean } };
  try {
    spec = storage.getCampaign(lease.campaign_id).spec;
  } catch {
    return "Submit a fact.";
  }
  if (goalClaimReviewable(spec as never)) {
    return `Submit a fact. A fact keyed ${spec.root_goal.success_predicate_ref} is only a candidate until external acceptance (human or platform judgement).`;
  }
  if (spec.mode === "goal_seeking") {
    return "Submit a fact. This task completes on observed evidence: an accepted current observation fact matching the goal predicate satisfies it. derived inferences never satisfy it directly.";
  }
  return "Submit a fact. Assessment facts are delivery input; they never park the campaign for goal review.";
}

export class PiWorker implements WorkerRuntime {
  readonly mode: WorkerMode;
  readonly run_id: string;
  private abortCtrl: AbortController | null = null;
  private outcome: TaskOutcome | null = null;
  private settled: Promise<TaskOutcome> | null = null;
  agent: Agent | null = null;
  readonly submittedObservations: string[] = [];
  readonly submittedFacts: string[] = [];
  readonly submittedFindings: string[] = [];
  events: AgentEvent[] = [];
  toolExecution: "sequential" | "parallel" = "sequential";
  finishThenBlocked = 0;
  modelGateway: ModelGateway | null = null;
  toolGateway: ToolGateway | null = null;
  phase: WorkerPhase = "primary";
  primaryStop: PrimaryStopTrigger | null = null;
  finalizerModelSends = 0;
  private stopAfterTurnReason: "turn_cap" | "tool_cap" | "finish" | null = null;
  private activeLease: RunLease | null = null;
  private activeContext: ContextPack | null = null;
  /** Removes the Engine/RunScope abort listener when the run settles. */
  private abortCleanup: (() => void) | null = null;
  /** Internal read set: starts as the context manifest's entity revisions and
   *  grows with graph_query reads. Drives read-set CAS and expected_revision
   *  defaults; the model never sends revision bookkeeping itself. */
  private readSetByKey = new Map<string, ReadSetEntry>();

  constructor(
    mode: WorkerMode,
    run_id: string,
    private readonly deps: FactoryDeps,
  ) {
    this.mode = mode;
    this.run_id = run_id;
  }

  abort(): void {
    this.abortCtrl?.abort();
    this.agent?.abort();
    this.agent?.clearAllQueues();
  }

  /** Explicit provenance for every business-state write this worker makes. */
  private authority(lease: RunLease): WriteAuthority {
    return { source: "worker", producer: lease.run_id, run: lease };
  }

  async start(lease: RunLease, context: ContextPack, signal: AbortSignal): Promise<void> {
    this.abortCtrl = new AbortController();
    // An already-aborted Engine/RunScope signal must be handled NOW, not by
    // waiting for a future abort event: addEventListener on an aborted signal
    // never fires.
    if (signal.aborted) {
      this.abortCtrl.abort(signal.reason);
    } else {
      const onAbort = (): void => this.abort();
      signal.addEventListener("abort", onAbort, { once: true });
      this.abortCleanup = () => signal.removeEventListener("abort", onAbort);
    }
    this.activeLease = lease;
    this.activeContext = context;
    const chooser = this.mode === "decide" ? this.deps.chooseDecide : this.deps.chooseExecute;
    const inner = this.deps.liveStream ?? createScriptedStreamFn(chooser);
    this.modelGateway = this.deps.modelGatewayFor(lease, inner, [signal, this.abortCtrl.signal]);
    this.toolGateway = this.deps.toolGatewayFor(lease);
    if (this.abortCtrl.signal.aborted) {
      // Cancelled before the first turn: settle a cancelled outcome without
      // constructing an agent or sending anything to the provider.
      this.outcome = this.makeOutcome(lease, "cancelled", "cancelled before start", false);
      this.phase = "settled";
      this.settled = Promise.resolve(this.outcome);
      return;
    }
    this.settled = this.mode === "decide" ? this.runDecide(lease, context) : this.runExecute(lease, context);
    void this.settled;
  }

  private cancelled(lease: RunLease): TaskOutcome {
    return this.makeOutcome(lease, "cancelled", "cancelled", false);
  }

  private async runDecide(lease: RunLease, context: ContextPack): Promise<TaskOutcome> {
    if (this.abortCtrl?.signal.aborted) {
      this.outcome = this.cancelled(lease);
      this.phase = "settled";
      return this.outcome;
    }
    const tools = this.buildTools(lease, context);
    await this.runAgentLoop(lease, context, tools, this.deps.getMaxTurns().decide, "primary");
    if (!this.outcome) {
      this.outcome = this.abortCtrl?.signal.aborted
        ? this.cancelled(lease)
        : this.makeOutcome(lease, "incomplete_protocol", "missing finish tool", false);
    }
    this.phase = "settled";
    return this.outcome;
  }

  private async runExecute(lease: RunLease, context: ContextPack): Promise<TaskOutcome> {
    this.phase = "primary";
    if (this.abortCtrl?.signal.aborted) {
      this.outcome = this.cancelled(lease);
      this.phase = "settled";
      return this.outcome;
    }
    const tools = this.buildTools(lease, context);
    const maxTurns = this.deps.getMaxTurns().execute;
    await this.runAgentLoop(lease, context, tools, maxTurns, "primary");
    const trigger = this.classifyPrimaryExit(lease);
    this.primaryStop = trigger;
    // Keep the provider's own words: a dead run without the reason ("http_500",
    // a timeout, a connection reset) can only be diagnosed by guessing.
    const failureDetail = lastAssistant(this.agent?.state.messages ?? [])?.errorMessage ?? null;
    // Diagnostic only: a fenced run must not crash the harness while the
    // storage layer (correctly) refuses its finalization bookkeeping.
    this.recordIfAuthorized(() =>
      this.deps.storage.recordPrimaryStop(lease.campaign_id, lease.run_id, trigger, lease.step_id, failureDetail, this.authority(lease)),
    );
    if (this.outcome && isSemanticDisposition(this.outcome.reason) && this.outcome.finish_requested) {
      this.phase = "settled";
      return this.outcome;
    }
    if (
      needsFinalizer(trigger) &&
      this.canAffordFinalizer(lease, trigger) &&
      (trigger === "natural_stop" || trigger === "turn_cap" || trigger === "tool_cap")
    ) {
      const repaired = await this.runFinalizer(lease, context, trigger);
      if (repaired) {
        this.phase = "settled";
        return repaired;
      }
    }
    if (!this.outcome || !isSemanticDisposition(this.outcome.reason) || !this.outcome.finish_requested) {
      const reason = this.frameworkOutcomeReason(lease, trigger);
      this.outcome = this.makeOutcome(
        lease,
        reason,
        this.outcome?.summary ?? `primary_stop:${trigger}`,
        Boolean(this.outcome?.finish_requested),
        this.outcome?.blocked_on ?? undefined,
      );
    }
    this.phase = "settled";
    return this.outcome;
  }

  private async runFinalizer(
    lease: RunLease,
    context: ContextPack,
    trigger: "natural_stop" | "turn_cap" | "tool_cap",
  ): Promise<TaskOutcome | null> {
    this.phase = "finalizing";
    try {
      this.deps.storage.beginFinalization(lease.campaign_id, lease.run_id, trigger, lease.step_id, this.authority(lease));
    } catch (err) {
      // Losing authority cancels the finalizer attempt: it cannot legally
      // produce a first-time verdict anyway.
      if (isAuthorityLoss(err)) return null;
      throw err;
    }
    const before = this.modelGateway?.modelSends ?? 0;
    const tools = [this.finishStepTool(lease, "finalizer")];
    const pack: ContextPack = {
      ...context,
      system_prompt: loadPrompt("finalize"),
      user_payload: this.buildFinalizeContext(lease, context, trigger),
      tool_names: ["finish_step"],
    };
    this.stopAfterTurnReason = null;
    try {
      await this.runAgentLoop(lease, pack, tools, 1, "finalizing");
    } catch (err) {
      this.finalizerModelSends = (this.modelGateway?.modelSends ?? 0) - before;
      this.recordIfAuthorized(() =>
        this.deps.storage.markFinalizationFailed(lease.campaign_id, lease.run_id, String(err), lease.step_id, this.authority(lease)),
      );
      return null;
    }
    this.finalizerModelSends = (this.modelGateway?.modelSends ?? 0) - before;
    if (this.outcome && isSemanticDisposition(this.outcome.reason) && this.outcome.finish_requested) {
      return this.outcome;
    }
    this.recordIfAuthorized(() =>
      this.deps.storage.markFinalizationFailed(lease.campaign_id, lease.run_id, "no_legal_finish", lease.step_id, this.authority(lease)),
    );
    return null;
  }

  /** Finalization bookkeeping is diagnostic: a fenced run skips it instead of
   *  turning a lease loss into an unhandled harness failure. */
  private recordIfAuthorized(write: () => void): void {
    try {
      write();
    } catch (err) {
      if (isAuthorityLoss(err)) return;
      throw err;
    }
  }

  private async runAgentLoop(
    lease: RunLease,
    context: ContextPack,
    tools: AgentTool[],
    maxTurns: number,
    phase: WorkerPhase,
  ): Promise<void> {
    // Cancellation can land between start()'s check and this first turn.
    if (this.abortCtrl?.signal.aborted) return;
    const cfg = this.deps.getFinalization();
    const thinkingLevel =
      phase === "finalizing" ? "low" : this.deps.storage.getCampaign(lease.campaign_id).spec.model_policy.thinking_level;
    this.modelGateway?.setPhase(phase === "finalizing" ? "finalizing" : "primary");
    let turns = 0;
    const forceStop = phase === "finalizing";
    const agentModel =
      phase === "finalizing" ? { ...SCRIPTED_MODEL, maxTokens: cfg.max_output_tokens } : SCRIPTED_MODEL;
    const agent = new Agent({
      initialState: {
        systemPrompt: context.system_prompt,
        model: agentModel,
        thinkingLevel,
        tools,
      },
      streamFn: this.modelGateway!.stream,
      toolExecution: "sequential",
      beforeToolCall: async ({ toolCall }) => {
        const env = isEnvTool(toolCall.name);
        if (this.mode === "decide" && env) {
          return { block: true, reason: "decide_has_no_env_tools" };
        }
        if (phase === "finalizing" && env) {
          return { block: true, reason: "finalizer_no_env_tools" };
        }
        let admitArgs: unknown = toolCall.arguments;
        if (toolCall.name === "traffic_replay") {
          const p = (toolCall.arguments ?? {}) as {
            traffic_id?: string;
            method?: string;
            url?: string;
            headers?: Record<string, string>;
            body?: string;
            follow_redirects?: boolean;
            timeout_ms?: number;
          };
          const wsHost = workspaceHostFor(this.deps.storage, lease.campaign_id);
          let baseline: ReturnType<StorageService["getHttpTraffic"]> = null;
          const tid = typeof p.traffic_id === "string" ? p.traffic_id.trim() : "";
          if (tid.length > 0) {
            baseline = this.deps.storage.getHttpTraffic(lease.campaign_id, tid, wsHost);
            if (!baseline) {
              return { block: true, reason: "traffic_not_found" };
            }
          }
          const mergedMethod = (
            typeof p.method === "string" && p.method.trim().length > 0
              ? p.method.trim()
              : (baseline?.method ?? "GET")
          ).toUpperCase();
          const mergedUrl =
            typeof p.url === "string" && p.url.trim().length > 0 ? p.url.trim() : (baseline?.url ?? "");
          if (!mergedUrl) {
            return { block: true, reason: "url_required" };
          }
          const mergedHeaders = mergeReplayHeaders(baseline?.req_headers, p.headers);
          const mergedBody =
            p.body !== undefined
              ? p.body
              : baseline && baseline.req_body.length > 0
                ? baseline.req_body
                : undefined;
          admitArgs = {
            kind: "traffic_replay",
            ...(tid ? { traffic_id: tid } : {}),
            method: mergedMethod,
            url: mergedUrl,
            headers: mergedHeaders,
            ...(mergedBody !== undefined ? { body: mergedBody } : {}),
            ...(p.follow_redirects !== undefined ? { follow_redirects: p.follow_redirects } : {}),
            ...(p.timeout_ms !== undefined ? { timeout_ms: p.timeout_ms } : {}),
          };
        }
        const terminal = toolCall.name === "finish_step" || toolCall.name === "finish_decision";
        const admitted = await this.toolGateway!.admit({
          name: toolCall.name,
          args: admitArgs,
          lease,
          effect: env ? "unknown" : "pure",
          envTool: env,
          controlPlane: terminal ? "terminal" : undefined,
          signal: this.abortCtrl?.signal,
        });
        if (!admitted.allowed) {
          if (admitted.reason === "finish_closed_env") this.finishThenBlocked += 1;
          return { block: true, reason: admitted.reason, terminate: admitted.reason === "finish_closed_env" };
        }
        return undefined;
      },
      afterToolCall: async ({ toolCall, result }) => {
        const text = (result.content ?? [])
          .map((c) => ("text" in c && typeof c.text === "string" ? c.text : ""))
          .join("");
        const raw = text + JSON.stringify(result.details ?? {});
        ingestToolOutputAsData(this.deps.storage, lease.campaign_id, lease.run_id, raw, this.authority(lease));
        const candidateArtifactId =
          result.details &&
          typeof result.details === "object" &&
          typeof (result.details as { artifact_id?: unknown }).artifact_id === "string"
            ? (result.details as { artifact_id: string }).artifact_id
            : null;
        const existingArtifactId =
          candidateArtifactId &&
          candidateArtifactId.length > 0 &&
          Boolean(
            this.deps.storage.store.db
              .prepare("SELECT 1 FROM artifacts WHERE id = ? AND campaign_id = ?")
              .get(candidateArtifactId, lease.campaign_id),
          )
            ? candidateArtifactId
            : null;
        const artifactId =
          existingArtifactId ??
          (await this.deps.storage.putArtifact(lease.campaign_id, raw.slice(0, 200_000), "application/json", lease.run_id)).id;
        if (isEnvTool(toolCall.name)) {
          this.deps.storage.recordObservation({
            campaign_id: lease.campaign_id,
            producer_id: lease.run_id,
            submission_id: newId("sub"),
            run_id: lease.run_id,
            attempt_id: lease.run_id,
            subject: `tool_raw:${toolCall.name}`,
            body: { name: toolCall.name, arguments: toolCall.arguments, preview: text.slice(0, TOOL_STDOUT_PREVIEW) },
            artifact_refs: [artifactId],
            conditions: {},
            env_rev: String(
              (this.deps.storage.getWorld<LabWorld>(lease.campaign_id, { env_rev: "env-1" } as LabWorld) as LabWorld).env_rev ?? "env-1",
            ),
            skip_progress: true,
            request_review: false,
            authority: this.authority(lease),
          });
        }
        if (
          (toolCall.name === "finish_step" || toolCall.name === "finish_decision") &&
          this.outcome &&
          isSemanticDisposition(this.outcome.reason)
        ) {
          return { terminate: true, details: result.details };
        }
        return undefined;
      },
      shouldStopAfterTurn: async () => {
        turns += 1;
        if (forceStop) return true;
        if (this.outcome && isSemanticDisposition(this.outcome.reason) && this.outcome.finish_requested) {
          this.stopAfterTurnReason = "finish";
          return true;
        }
        if (turns >= maxTurns) {
          this.stopAfterTurnReason = "turn_cap";
          return true;
        }
        const toolCap = this.deps.getMaxTurns().tools ?? 24;
        if ((this.toolGateway?.toolSends ?? 0) >= toolCap) {
          this.stopAfterTurnReason = "tool_cap";
          return true;
        }
        return false;
      },
    });
    this.toolExecution = agent.toolExecution;
    this.agent = agent;
    agent.subscribe((event) => {
      this.events.push(event);
    });
    try {
      await agent.prompt(JSON.stringify(context.user_payload));
      await agent.waitForIdle();
    } catch (err) {
      this.outcome = this.makeOutcome(lease, "protocol_error", String(err), Boolean(this.outcome?.finish_requested));
      this.primaryStop = this.primaryStop ?? "runtime_error";
    }
  }

  /** Read the authoritative live lease deadline from SQLite (not the stale claim-time snapshot). */
  private liveRunDeadlineMs(lease: RunLease): number {
    try {
      const row = this.deps.storage.getRun(lease.run_id);
      const dbDeadline = Number(row.deadline_ms);
      if (Number.isFinite(dbDeadline)) return dbDeadline;
    } catch {
      // Synthetic/unit-test leases without a DB row fall back to lease.deadline_ms.
    }
    return lease.deadline_ms;
  }

  private classifyPrimaryExit(lease: RunLease): PrimaryStopTrigger {
    if (this.outcome && isSemanticDisposition(this.outcome.reason) && this.outcome.finish_requested) {
      return "finish_committed";
    }
    if (this.abortCtrl?.signal.aborted) return "cancelled";
    const last = lastAssistant(this.agent?.state.messages ?? []);
    if (last?.stopReason === "error") return "model_error";
    if (last?.stopReason === "aborted") return this.abortCtrl?.signal.aborted ? "cancelled" : "aborted";
    if (this.outcome?.reason === "protocol_error") return "model_error";
    const camp = this.deps.storage.getCampaign(lease.campaign_id);
    if (Date.now() > this.liveRunDeadlineMs(lease)) return "deadline";
    if (camp.spec.budget.deadline_ms != null && Date.now() > camp.spec.budget.deadline_ms) return "deadline";
    if (this.stopAfterTurnReason === "turn_cap") return "turn_cap";
    if (this.stopAfterTurnReason === "tool_cap") return "tool_cap";
    if (last && last.stopReason !== "toolUse") return "natural_stop";
    if (!last) return "natural_stop";
    return "runtime_error";
  }

  private canAffordFinalizer(lease: RunLease, trigger: PrimaryStopTrigger): boolean {
    const cfg = this.deps.getFinalization();
    if (!cfg.enabled) return false;
    if (cfg.max_attempts !== 1) return false;
    if (!needsFinalizer(trigger)) return false;
    const camp = this.deps.storage.getCampaign(lease.campaign_id);
    if (camp.state === "cancelled" || camp.cancel_epoch > lease.cancel_epoch) return false;
    if (Date.now() > this.liveRunDeadlineMs(lease)) return false;
    if (camp.spec.budget.deadline_ms != null && Date.now() > camp.spec.budget.deadline_ms) return false;
    const tokens = this.modelGateway?.finalizeReserveTokens() ?? cfg.max_output_tokens;
    if (!this.deps.budget.canAdmit(lease.campaign_id, 1, tokens, 0)) return false;
    const uncertain = Number(
      (
        this.deps.storage.store.db
          .prepare("SELECT COUNT(*) AS c FROM invocations WHERE run_id = ? AND state = 'uncertain'")
          .get(lease.run_id) as { c: number }
      ).c,
    );
    if (uncertain > 0) return false;
    const run = this.deps.storage.getRun(lease.run_id);
    if (Number(run.finalize_attempted) >= 1 && !run.finish_payload_json) return false;
    return true;
  }

  private frameworkOutcomeReason(lease: RunLease, trigger: PrimaryStopTrigger): TaskOutcome["reason"] {
    if (needsFinalizer(trigger)) {
      if (!this.deps.getFinalization().enabled) return "incomplete_protocol";
      const camp = this.deps.storage.getCampaign(lease.campaign_id);
      if (Date.now() > this.liveRunDeadlineMs(lease)) return "budget";
      if (camp.spec.budget.deadline_ms != null && Date.now() > camp.spec.budget.deadline_ms) return "budget";
      const tokens = this.modelGateway?.finalizeReserveTokens() ?? this.deps.getFinalization().max_output_tokens;
      if (!this.deps.budget.canAdmit(lease.campaign_id, 1, tokens, 0)) return "budget";
      const uncertain = Number(
        (
          this.deps.storage.store.db
            .prepare("SELECT COUNT(*) AS c FROM invocations WHERE run_id = ? AND state = 'uncertain'")
            .get(lease.run_id) as { c: number }
        ).c,
      );
      if (uncertain > 0) return "protocol_error";
      return "incomplete_protocol";
    }
    return frameworkReason(trigger);
  }

  private buildFinalizeContext(lease: RunLease, context: ContextPack, trigger: "natural_stop" | "turn_cap" | "tool_cap"): FinalizeContext {
    const cfg = this.deps.getFinalization();
    const stepRow = lease.step_id
      ? (this.deps.storage.store.db
          .prepare("SELECT question, completion_criteria, expected_observations_json FROM steps WHERE id = ?")
          .get(lease.step_id) as
          | { question: string; completion_criteria: string; expected_observations_json: string }
          | undefined)
      : undefined;
    const ckpt = this.deps.storage.latestCheckpoint(lease.campaign_id, { runId: lease.run_id, stepId: lease.step_id });
    const arts = this.deps.storage.store.db
      .prepare("SELECT id FROM artifacts WHERE campaign_id = ? AND producer_attempt = ?")
      .all(lease.campaign_id, lease.run_id) as { id: string }[];
    const messages = this.agent?.state.messages ?? [];
    return {
      run_id: lease.run_id,
      step_id: lease.step_id ?? "",
      stop_trigger: trigger,
      step: {
        question: stepRow?.question ?? "",
        completion_criteria: stepRow?.completion_criteria ?? "",
        expected_observations: stepRow ? (JSON.parse(stepRow.expected_observations_json) as string[]) : [],
      },
      submitted: {
        observation_ids: [...this.submittedObservations],
        fact_ids: [...this.submittedFacts],
        finding_ids: [...this.submittedFindings],
        artifact_ids: arts.map((a) => a.id),
      },
      last_checkpoint: ckpt ? { note: String(ckpt.note ?? ""), next: ckpt.next ? String(ckpt.next) : null } : null,
      last_assistant_text: lastAssistantText(messages).slice(0, cfg.transcript_tail_chars),
      last_tool_results: lastToolPreviews(messages, cfg.tool_result_tail_count),
    };
  }

  private finishStepTool(lease: RunLease, source: "primary" | "finalizer"): AgentTool {
    // Only a primary verify run may attach a verdict, and only on its declared
    // target. Finalize never sees this field (a dropped one is stripped anyway).
    const verificationField: TProperties =
      source === "primary" && lease.kind === "verify"
        ? {
            verification_result: Type.Optional(
              Type.Object({
                target_id: Type.String({ description: "the finding/fact this verify step was created for" }),
                verdict: Type.Union([Type.Literal("confirmed"), Type.Literal("refuted"), Type.Literal("inconclusive")]),
                evidence_refs: Type.Array(Type.String(), { description: "evidence gathered in THIS run" }),
                rationale: Type.String(),
              }),
            ),
          }
        : {};
    // Assessment primaries may attach explicit per-obligation test results.
    let isAssessment = false;
    try {
      isAssessment = this.deps.storage.getCampaign(lease.campaign_id).spec.mode === "assessment";
    } catch {
      isAssessment = false;
    }
    const coverageField: TProperties =
      source === "primary" && isAssessment
        ? {
            coverage_result: Type.Optional(
              Type.Array(
                Type.Object({
                  coverage_id: Type.String(),
                  outcome: Type.Union([
                    Type.Literal("no_issue_observed"),
                    Type.Literal("suspected"),
                    Type.Literal("confirmed"),
                    Type.Literal("inconclusive"),
                  ]),
                  evidence_refs: Type.Array(Type.String()),
                  note: Type.String(),
                  finding_id: Type.Optional(Type.String({ description: "required iff outcome=confirmed: an already-confirmed finding" })),
                }),
                { maxItems: 8 },
              ),
            ),
          }
        : {};
    return tool(
      "finish_step",
      "Required: end this execute fragment and free the slot. Call after progress, failure, truncated output, or cap. Checkpoint alone does not finish.",
      Type.Object(
        {
          disposition: Type.Optional(
            Type.Union([Type.Literal("resolved"), Type.Literal("deferred"), Type.Literal("blocked")]),
          ),
          reason: Type.Optional(Type.String()),
          summary: Type.String({ minLength: 1, maxLength: 8000 }),
          evidence_refs: Type.Optional(Type.Array(Type.String(), { maxItems: 128 })),
          blocked_on: Type.Optional(Type.String()),
          reopen_condition: Type.Optional(Type.String()),
          reopen_rule: Type.Optional(
            Type.Object({
              kind: Type.Union(
                [
                  Type.Literal("always"),
                  Type.Literal("never"),
                  Type.Literal("fact_key"),
                  Type.Literal("env_revision"),
                  Type.Literal("observation_subject"),
                ],
                {
                  description:
                    "always: a concrete next attempt is ready now; never: no executable follow-up; fact_key: wait for a fact; env_revision: wait for an environment revision; observation_subject: wait for an observation of that subject",
                },
              ),
              key: Type.Optional(Type.String()),
              env_revision: Type.Optional(Type.String()),
              subject: Type.Optional(Type.String()),
            }),
          ),
          next_action: Type.Optional(Type.String()),
          ...verificationField,
          ...coverageField,
        },
        { additionalProperties: false },
      ),
      async (callId, params) => {
        const parsed = parseFinishInput(params);
        if (!parsed.ok) {
          this.deps.storage.appendEvent(
            lease.campaign_id,
            "run.finish_validation_error",
            { run_id: lease.run_id, error: parsed.error, submission_id: callId },
            { kind: "worker", id: lease.run_id },
            lease.run_id,
            callId,
          );
          return {
            content: [{ type: "text" as const, text: JSON.stringify({ error: parsed.error, finish: false }) }],
            details: { error: parsed.error },
            isError: true,
          };
        }
        try {
          const result = this.deps.storage.submitRunOutcome({
            campaign_id: lease.campaign_id,
            run_id: lease.run_id,
            fence: lease.fence,
            controller_generation: lease.controller_generation,
            submission_id: callId,
            payload: parsed.value,
            observation_ids: [...this.submittedObservations],
            fact_ids: [...this.submittedFacts],
            finding_ids: [...this.submittedFindings],
            source,
            authority: this.authority(lease),
          });
          if (result.conflict) {
            return {
              content: [{ type: "text" as const, text: JSON.stringify({ error: "finish_conflict", finish: false }) }],
              details: { error: "finish_conflict", duplicate: false },
              isError: true,
            };
          }
          if (!result.accepted || !result.outcome) {
            return {
              content: [{ type: "text" as const, text: JSON.stringify({ error: result.error ?? "finish_rejected", finish: false }) }],
              details: { error: result.error ?? "finish_rejected" },
              isError: true,
            };
          }
          this.outcome = result.outcome;
          return { ...ok({ finish: true, duplicate: result.duplicate, disposition: result.outcome.reason }), terminate: true };
        } catch (err) {
          const code = err instanceof DomainError ? err.code : "finish_error";
          return {
            content: [{ type: "text" as const, text: JSON.stringify({ error: code, finish: false }) }],
            details: { error: code },
            isError: true,
          };
        }
      },
    );
  }

  async settle(): Promise<TaskOutcome> {
    if (!this.settled) throw new Error("worker not started");
    try {
      return await this.settled;
    } finally {
      const cleanup = this.abortCleanup;
      this.abortCleanup = null;
      cleanup?.();
    }
  }

  private makeOutcome(
    lease: RunLease,
    reason: TaskOutcome["reason"],
    summary: string,
    finish_requested: boolean,
    blocked_on?: string,
  ): TaskOutcome {
    return baseOutcome(
      lease,
      reason,
      summary,
      [...this.submittedObservations],
      [...this.submittedFacts],
      [...this.submittedFindings],
      finish_requested,
      blocked_on,
    );
  }

  private recordSubmit(kind: "obs" | "fact" | "find", id: string | undefined): void {
    if (!id) return;
    if (kind === "obs" && !this.submittedObservations.includes(id)) this.submittedObservations.push(id);
    if (kind === "fact" && !this.submittedFacts.includes(id)) this.submittedFacts.push(id);
    if (kind === "find" && !this.submittedFindings.includes(id)) this.submittedFindings.push(id);
  }

  private buildTools(lease: RunLease, context: ContextPack): AgentTool[] {
    const s = this.deps.storage;
    this.readSetByKey = new Map(
      context.manifest.selected_entity_revisions.map((r) => [`${r.table}:${r.id}`, r] as const),
    );
    const noteGraphReads = (entity: string, items: unknown[]): void => {
      const table = entity === "coverage" ? "coverage_items" : entity;
      for (const item of items) {
        const r = item as { id?: unknown; revision?: unknown } | null;
        if (r && typeof r.id === "string" && typeof r.revision === "number") {
          this.readSetByKey.set(`${table}:${r.id}`, { table, id: r.id, revision: r.revision });
        }
      }
    };
    const resolveInputRefEntries = (rawRefs: unknown): unknown => {
      if (!Array.isArray(rawRefs)) return rawRefs;
      const seen = new Set<string>();
      const out: unknown[] = [];
      for (const item of rawRefs) {
        if (typeof item === "string") {
          const id = item.trim();
          if (!id || seen.has(id)) continue;
          seen.add(id);
          out.push({ id, revision: s.entityRevisionFor(lease.campaign_id, id) ?? 0 });
        } else if (item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string") {
          const entry = item as { id: string; revision?: unknown };
          const id = entry.id.trim();
          if (!id || seen.has(id)) continue;
          seen.add(id);
          out.push({
            id,
            revision: typeof entry.revision === "number" ? entry.revision : (s.entityRevisionFor(lease.campaign_id, id) ?? 0),
          });
        } else {
          out.push(item);
        }
      }
      return out;
    };
    /** Ops that adjust an existing entity need its revision. Fill from what the
     *  run actually read; never silently use the latest database revision. Also
     *  resolves bare string input_refs and target_id aliases for Decide ops. */
    const fillExpectedRevision = (op: unknown): unknown => {
      if (!op || typeof op !== "object") return op;
      const o: Record<string, unknown> = { ...(op as Record<string, unknown>) };
      if (Array.isArray(o.input_refs)) o.input_refs = resolveInputRefEntries(o.input_refs);
      if (Array.isArray(o.inputRefs)) o.inputRefs = resolveInputRefEntries(o.inputRefs);
      if (o.step && typeof o.step === "object") {
        const st: Record<string, unknown> = { ...(o.step as Record<string, unknown>) };
        if (Array.isArray(st.input_refs)) st.input_refs = resolveInputRefEntries(st.input_refs);
        if (Array.isArray(st.inputRefs)) st.inputRefs = resolveInputRefEntries(st.inputRefs);
        o.step = st;
      }
      if (o.op === "request_verification" && !o.finding_or_fact_id && typeof o.target_id === "string") {
        o.finding_or_fact_id = o.target_id;
      }
      const targetTable =
        o.op === "revise_step_priority" || o.op === "retire_step" ? "steps" : o.op === "retire_subgoal" ? "goals" : null;
      if (!targetTable || typeof o.expected_revision === "number") return o;
      const idKey = targetTable === "steps" ? "step_id" : "goal_id";
      const id = typeof o[idKey] === "string" ? (o[idKey] as string) : "";
      const entry = this.readSetByKey.get(`${targetTable}:${id}`);
      if (!entry) {
        throw new Error(`read_required: read ${idKey} ${id} first (context pack or graph_query with ids) before adjusting it`);
      }
      return { ...o, expected_revision: entry.revision };
    };
    const tools: AgentTool[] = [
      tool("graph_query", "Query graph. The context pack is a compact overview; pass ids (max 50) to read full detail of specific entities. Default order is oldest first; raise offset to page. Pass order=desc for newest first.", Type.Object({
        entity: Type.String({ description: "facts|steps|goals|findings|coverage|observations" }),
        ids: Type.Optional(Type.Array(Type.String(), { description: "read these entity ids directly (max 50)" })),
        limit: Type.Optional(Type.Number()),
        offset: Type.Optional(Type.Number()),
        order: Type.Optional(Type.String({ description: "asc (oldest first, default) or desc (newest first)" })),
      }), async (_id, params) => {
        const p = params as { entity: string; ids?: string[]; limit?: number; offset?: number; order?: string };
        const order = p.order === "desc" ? "desc" : "asc";
        const result = s.graphQuery(lease.campaign_id, { entity: p.entity, ids: p.ids, limit: p.limit, offset: p.offset, order });
        // internal read set sees the real revisions; the model sees the projection
        noteGraphReads(p.entity, result.items);
        return ok({ ...result, items: projectGraphItems(p.entity, result.items) });
      }),
      tool(
        "search_memory",
        "Full-text search across campaign memory (observations, peer workers' raw tool traces, facts, and findings). Set exclude_current_run=true to search peer workers' traces and discoveries.",
        Type.Object({
          query: Type.String({ description: "search terms, URL path, header, error string, or identifier" }),
          scope: Type.Optional(
            Type.String({ description: "all (default) | observations | tool_traces | facts | findings" }),
          ),
          exclude_current_run: Type.Optional(
            Type.Boolean({ description: "if true, exclude records from the current run so you only see peer workers' traces/discoveries" }),
          ),
          limit: Type.Optional(Type.Number({ description: "max items to return (1-50, default 15)" })),
        }),
        async (_id, params) => {
          const p = params as {
            query: string;
            scope?: "all" | "observations" | "tool_traces" | "facts" | "findings";
            exclude_current_run?: boolean;
            limit?: number;
          };
          const result = s.searchMemory(lease.campaign_id, {
            query: p.query,
            scope: p.scope,
            exclude_run_id: p.exclude_current_run ? lease.run_id : undefined,
            limit: p.limit,
          });
          return ok(result);
        },
      ),
      tool(
        "traffic_search",
        "Search recorded HTTP proxy and replayed traffic in this campaign (supports full-text search across URLs, paths, headers, and bodies, plus method/status/host/path_prefix/source filters).",
        Type.Object({
          query: Type.Optional(Type.String({ description: "search terms, URL path, header name/value, token, or response snippet" })),
          method: Type.Optional(Type.String({ description: "filter by HTTP method (e.g. GET, POST)" })),
          status: Type.Optional(Type.Number({ description: "filter by HTTP status code (e.g. 200, 403, 500)" })),
          host: Type.Optional(Type.String({ description: "filter by host substring" })),
          path_prefix: Type.Optional(Type.String({ description: "filter by URL path prefix (e.g. /api/)" })),
          source: Type.Optional(Type.String({ description: "filter by source: proxy | replay" })),
          limit: Type.Optional(Type.Number({ description: "max items to return (1-50, default 20)" })),
        }),
        async (_id, params) => {
          const p = params as {
            query?: string;
            method?: string;
            status?: number;
            host?: string;
            path_prefix?: string;
            source?: string;
            limit?: number;
          };
          const result = s.searchHttpTraffic(lease.campaign_id, p, workspaceHostFor(s, lease.campaign_id));
          return ok(result);
        },
      ),
      tool(
        "traffic_get",
        "Get the full HTTP request and response (headers and body) for a single recorded traffic_id in this campaign.",
        Type.Object({
          traffic_id: Type.String({ description: "traffic entry ID returned by traffic_search or traffic_replay" }),
        }),
        async (_id, params) => {
          const p = params as { traffic_id: string };
          const rec = s.getHttpTraffic(lease.campaign_id, p.traffic_id, workspaceHostFor(s, lease.campaign_id));
          if (!rec) {
            return {
              content: [{ type: "text" as const, text: JSON.stringify({ error: "traffic_not_found", traffic_id: p.traffic_id }) }],
              details: { error: "traffic_not_found", traffic_id: p.traffic_id },
              isError: true,
            };
          }
          return ok({
            traffic_id: rec.id,
            parent_id: rec.parent_id,
            run_id: rec.run_id,
            source: rec.source,
            ts: rec.ts,
            method: rec.method,
            url: rec.url,
            host: rec.host,
            path: rec.path,
            status: rec.status,
            req_headers: rec.req_headers,
            req_body: rec.req_body,
            res_headers: rec.res_headers,
            res_body: rec.res_body,
            duration_ms: rec.duration_ms,
          });
        },
      ),
      tool("artifact_read", "Read a byte slice of a saved original. If kali_run set truncated, pass artifact_id and next_offset to get the next chunk.", Type.Object({
        artifact_id: Type.String(),
        offset: Type.Optional(Type.Number()),
        length: Type.Optional(Type.Number()),
      }), async (_id, params) => {
        const p = params as { artifact_id: string; offset?: number; length?: number };
        const row = s.store.db.prepare("SELECT * FROM artifacts WHERE id = ? AND campaign_id = ?").get(p.artifact_id, lease.campaign_id) as
          | { path: string; hash: string; size: number }
          | undefined;
        if (!row) throw new Error("artifact not in campaign");
        const offset = Math.max(0, p.offset ?? 0);
        const want = Math.min(ARTIFACT_SLICE_MAX, Math.max(1, p.length ?? ARTIFACT_SLICE_MAX));
        const buf = await s.artifacts.read(row.path, offset, want);
        return ok(artifactSlicePayload({
          text: buf.toString("utf8"),
          byte_length: buf.length,
          offset,
          total: Number(row.size),
          artifact_id: p.artifact_id,
          hash: row.hash,
        }));
      }),
      tool("checkpoint", "Save checkpoint", Type.Object({
        note: Type.String(),
        next: Type.Optional(Type.String()),
      }), async (_id, params) => {
        const p = params as { note: string; next?: string };
        const saved = s.saveCheckpoint({
          campaign_id: lease.campaign_id,
          run_id: lease.run_id,
          note: p.note,
          next: p.next,
          payload: { mode: this.mode, step_id: lease.step_id },
          authority: this.authority(lease),
        });
        return ok({ saved: true, checkpoint_id: saved.id, note: p.note, next: p.next ?? null });
      }),
    ];
    if (this.mode === "decide") {
      tools.push(
        tool(
          "propose_plan",
          "Submit typed plan operations (Decide cannot execute HTTP/env tools directly; schedule steps for Execute). Supported ops: " +
            "propose_step ({question, kind?, methodFamily?, goal_refs?, input_refs?, preconditions?, expectedObservations?, completionCriteria?, reopenRule?}), " +
            "revise_step_priority ({step_id, priority}), " +
            "retire_step ({step_id, reason}), " +
            "propose_subgoal ({statement, parent_id, success_predicate_ref?}), " +
            "retire_subgoal ({goal_id, reason}), " +
            "propose_hypothesis ({proposition, support_refs, target_surface?, confirm_if?, falsify_if?, verify_method?, fact_key?, conditions?}), " +
            "request_verification ({finding_or_fact_id (or target_id), method, question?, expected_observations?}), " +
            "propose_coverage_item ({obligation, dimensions?, mandatory?}), " +
            "recommend_state ({state, reason}). " +
            "Example: {\"operations\":[{\"op\":\"propose_step\",\"question\":\"GET the challenge homepage and record the HTML\",\"kind\":\"explore\",\"methodFamily\":\"http-probe\"}]}",
          Type.Object({
            operations: Type.Array(
              Type.Object(
                {
                  op: Type.String({
                    description:
                      "propose_step | revise_step_priority | retire_step | propose_subgoal | retire_subgoal | propose_hypothesis | request_verification | propose_coverage_item | recommend_state",
                  }),
                  question: Type.Optional(Type.String({ description: "propose_step: concrete investigative question for Execute | request_verification: explicit verify question (defaults to the hypothesis test criteria when targeting a fact)" })),
                  kind: Type.Optional(Type.String({ description: "propose_step: explore | verify | acquire_prerequisite | reconcile" })),
                  methodFamily: Type.Optional(Type.String({ description: "propose_step: method family slug (e.g. http-probe, sqli, idor, authz)" })),
                  method_family: Type.Optional(Type.String({ description: "propose_step: alias for methodFamily" })),
                  goal_refs: Type.Optional(Type.Array(Type.String(), { description: "propose_step: goal or subgoal ids this step advances" })),
                  input_refs: Type.Optional(
                    Type.Array(
                      Type.Union([Type.String(), Type.Object({ id: Type.String(), revision: Type.Optional(Type.Number()) })]),
                      { description: "propose_step: fact/observation/finding/coverage ids informing or tested by this step" },
                    ),
                  ),
                  preconditions: Type.Optional(Type.Unknown({ description: "propose_step: predicate expression ({ op: 'all'|'any'|'atom', ... })" })),
                  expectedObservations: Type.Optional(Type.Array(Type.String(), { description: "propose_step: expected observation subjects" })),
                  completionCriteria: Type.Optional(Type.String({ description: "propose_step: condition that resolves the step" })),
                  reopenRule: Type.Optional(Type.Unknown({ description: "propose_step: wake condition ({ kind: 'always'|'never'|'fact_key'|'env_revision'|'observation_subject', ... })" })),
                  fingerprint: Type.Optional(Type.String({ description: "propose_step: optional explicit dedup fingerprint" })),
                  step_id: Type.Optional(Type.String({ description: "revise_step_priority | retire_step: target step id (must have been read)" })),
                  priority: Type.Optional(Type.Number({ description: "revise_step_priority: integer priority (lower runs earlier)" })),
                  reason: Type.Optional(Type.String({ description: "retire_step | retire_subgoal | recommend_state: rationale" })),
                  statement: Type.Optional(Type.String({ description: "propose_subgoal: subgoal objective statement" })),
                  parent_id: Type.Optional(Type.String({ description: "propose_subgoal: parent goal id (e.g. root goal id)" })),
                  success_predicate_ref: Type.Optional(Type.String({ description: "propose_subgoal: optional fact_key satisfying this subgoal" })),
                  goal_id: Type.Optional(Type.String({ description: "retire_subgoal: subgoal id to retire (must have been read)" })),
                  proposition: Type.Optional(Type.String({ description: "propose_hypothesis: derived hypothesis claim" })),
                  support_refs: Type.Optional(Type.Array(Type.String(), { description: "propose_hypothesis: supporting observation/fact/artifact ids" })),
                  fact_key: Type.Optional(Type.String({ description: "propose_hypothesis: optional semantic key (stays proposed until verified)" })),
                  target_surface: Type.Optional(Type.String({ description: "propose_hypothesis: exact endpoint, path, parameter, file, or timing window to test" })),
                  confirm_if: Type.Optional(Type.String({ description: "propose_hypothesis: concrete observable outcome that confirms the hypothesis" })),
                  falsify_if: Type.Optional(Type.String({ description: "propose_hypothesis: concrete observable outcome that refutes the hypothesis" })),
                  verify_method: Type.Optional(Type.String({ description: "propose_hypothesis: optional method family to atomically schedule a priority verify step testing this hypothesis" })),
                  conditions: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "propose_hypothesis: additional scope/auth conditions" })),
                  finding_or_fact_id: Type.Optional(Type.String({ description: "request_verification: finding or fact/hypothesis id requiring independent verification" })),
                  target_id: Type.Optional(Type.String({ description: "request_verification: alias for finding_or_fact_id" })),
                  method: Type.Optional(Type.String({ description: "request_verification: verification method family (e.g. independent-reproduce, race-condition)" })),
                  expected_observations: Type.Optional(Type.Array(Type.String(), { description: "request_verification | propose_step: expected observation list" })),
                  obligation: Type.Optional(Type.String({ description: "propose_coverage_item: assessment coverage obligation name" })),
                  dimensions: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "propose_coverage_item: coverage dimension tags" })),
                  mandatory: Type.Optional(Type.Boolean({ description: "propose_coverage_item: whether testing this obligation is mandatory before close" })),
                  state: Type.Optional(Type.String({ description: "recommend_state: suggested non-completed campaign state (e.g. blocked, plateau, awaiting_verify)" })),
                },
                { additionalProperties: true },
              ),
            ),
            no_change_reason: Type.Optional(Type.String()),
            planner_notes: Type.Optional(
              Type.String({ description: "persistent multi-step attack chain todolist & ruled-out surfaces carried across Decide turns" }),
            ),
          }),
          async (_id, params) => {
            const p = params as { operations: unknown[]; no_change_reason?: string; planner_notes?: string };
            try {
              const result = s.applyProposalBatch({
                campaign_id: lease.campaign_id,
                producer_id: lease.run_id,
                submission_id: newId("sub"),
                run_id: lease.run_id,
                operations: Array.isArray(p.operations) ? p.operations.map(fillExpectedRevision) : p.operations,
                no_change_reason: p.no_change_reason,
                read_set: [...this.readSetByKey.values()],
                reviewed_through_seq: context.manifest.graph_snapshot_seq,
                authority: this.authority(lease),
              });
              if (typeof p.planner_notes === "string" && p.planner_notes.trim().length > 0) {
                s.savePlannerNotes(lease.campaign_id, lease.run_id, p.planner_notes, this.authority(lease));
              }
              return ok(result);
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              return {
                content: [
                  {
                    type: "text" as const,
                    text: JSON.stringify({
                      error: message,
                      allowed_ops: [...ALLOWED_PROPOSAL_OPS],
                      hint: "Do not invent HTTP ops. Use one of allowed_ops then finish_decision.",
                    }),
                  },
                ],
                details: { error: message, allowed_ops: [...ALLOWED_PROPOSAL_OPS] },
                isError: true,
              };
            }
          },
        ),
        tool("finish_decision", "Finish decide run", Type.Object({
          summary: Type.String(),
          reviewed_note: Type.Optional(Type.String()),
          planner_notes: Type.Optional(
            Type.String({ description: "persistent multi-step attack chain todolist & ruled-out surfaces carried across Decide turns" }),
          ),
        }), async (_id, params) => {
          s.markFinishRequested(lease.campaign_id, lease.run_id, lease.fence, this.authority(lease));
          const p = params as { summary: string; planner_notes?: string };
          if (typeof p.planner_notes === "string" && p.planner_notes.trim().length > 0) {
            s.savePlannerNotes(lease.campaign_id, lease.run_id, p.planner_notes, this.authority(lease));
          }
          this.outcome = this.makeOutcome(lease, "resolved", p.summary, true);
          return { ...ok({ finish: true }), terminate: true };
        }),
      );
    } else {
      tools.push(
        tool("submit_observation", "Submit observation", Type.Object({
          subject: Type.String(),
          body: Type.Optional(Type.Unknown()),
          artifact_text: Type.Optional(Type.String()),
          conditions: Type.Optional(Type.Unknown()),
          identity_ref: Type.Optional(Type.String({ description: "optional credential/role identity (e.g. anon, user_a, admin)" })),
        }), async (_id, params) => {
          const p = params as {
            subject: string;
            body?: unknown;
            artifact_text?: string;
            conditions?: Record<string, unknown>;
            identity_ref?: string;
          };
          const artifactRefs: string[] = [];
          if (p.body !== undefined) {
            const art = await s.putArtifact(lease.campaign_id, JSON.stringify(p.body) ?? "null", "application/json", lease.run_id);
            artifactRefs.push(art.id);
          }
          if (typeof p.artifact_text === "string" && p.artifact_text.length > 0) {
            const textArt = await s.putArtifact(lease.campaign_id, p.artifact_text, "text/plain", lease.run_id);
            if (!artifactRefs.includes(textArt.id)) artifactRefs.push(textArt.id);
          }
          if (artifactRefs.length === 0) {
            const fallback = await s.putArtifact(lease.campaign_id, "null", "application/json", lease.run_id);
            artifactRefs.push(fallback.id);
          }
          const bodyValue =
            p.body !== undefined
              ? p.body
              : typeof p.artifact_text === "string" && p.artifact_text.length > 0
                ? { artifact_text_bytes: Buffer.byteLength(p.artifact_text, "utf8") }
                : null;
          const result = s.recordObservation({
            campaign_id: lease.campaign_id,
            producer_id: lease.run_id,
            submission_id: newId("sub"),
            run_id: lease.run_id,
            attempt_id: lease.run_id,
            subject: p.subject,
            body: bodyValue,
            artifact_refs: artifactRefs,
            conditions: p.conditions ?? {},
            env_rev: String((s.getWorld<LabWorld>(lease.campaign_id, { env_rev: "env-1" } as LabWorld) as LabWorld).env_rev ?? "env-1"),
            identity_ref: p.identity_ref,
            authority: this.authority(lease),
          });
          this.recordSubmit("obs", result.canonical_ids.observation_id);
          return ok({ ...result, artifact_refs: artifactRefs }, { artifact_id: artifactRefs[0] });
        }),
        tool("submit_fact", submitFactDescription(this.deps.storage, lease), Type.Object({
          proposition: Type.String(),
          fact_key: Type.Optional(Type.String()),
          support_refs: Type.Array(Type.String()),
          conditions: Type.Optional(Type.Unknown()),
          source_grade: Type.Optional(Type.String()),
          identity_ref: Type.Optional(Type.String({ description: "optional credential/role identity under which this fact holds" })),
        }), async (_id, params) => {
          const p = params as {
            proposition: string;
            fact_key?: string;
            support_refs: string[];
            conditions?: Record<string, unknown>;
            source_grade?: "observed" | "derived";
            identity_ref?: string;
          };
          const result = s.submitFact({
            campaign_id: lease.campaign_id,
            producer_id: lease.run_id,
            submission_id: newId("sub"),
            run_id: lease.run_id,
            proposition: p.proposition,
            fact_key: p.fact_key,
            support_refs: p.support_refs,
            conditions: p.conditions ?? {},
            source_grade: p.source_grade,
            identity_ref: p.identity_ref,
            authority: this.authority(lease),
          });
          this.recordSubmit("fact", result.canonical_ids.fact_id);
          return ok(result);
        }),
        tool("submit_finding", "Submit finding candidate", Type.Object({
          claim: Type.String(),
          evidence_refs: Type.Array(Type.String()),
          dedup_key: Type.String(),
          impact: Type.Optional(Type.String()),
          severity: Type.Optional(Type.String({ description: "critical | high | medium | low | info" })),
          cwe: Type.Optional(Type.String({ description: "e.g. CWE-89, CWE-79, CWE-639" })),
          cvss: Type.Optional(Type.Number({ description: "CVSS base score 0.0-10.0" })),
          scope: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "affected asset, endpoint, parameter, method, or role" })),
          conditions: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "preconditions, auth context, or reproduction steps" })),
          poc_ref: Type.Optional(Type.String({ description: "artifact_id or workspace script path for reproducible PoC" })),
          reproduction: Type.Optional(Type.String({ description: "concise step-by-step reproduction command or request" })),
          model_confidence: Type.Optional(Type.Number()),
        }), async (_id, params) => {
          const p = params as {
            claim: string;
            evidence_refs: string[];
            dedup_key: string;
            impact?: string;
            severity?: string;
            cwe?: string;
            cvss?: number;
            scope?: Record<string, unknown>;
            conditions?: Record<string, unknown>;
            poc_ref?: string;
            reproduction?: string;
            model_confidence?: number;
          };
          const result = s.submitFinding({
            campaign_id: lease.campaign_id,
            producer_id: lease.run_id,
            submission_id: newId("sub"),
            run_id: lease.run_id,
            claim: p.claim,
            evidence_refs: p.evidence_refs,
            dedup_key: p.dedup_key,
            impact: p.impact,
            severity: p.severity,
            cwe: p.cwe,
            cvss: p.cvss,
            scope: p.scope,
            conditions: p.conditions,
            poc_ref: p.poc_ref,
            reproduction: p.reproduction,
            model_confidence: p.model_confidence,
            authority: this.authority(lease),
          });
          this.recordSubmit("find", result.canonical_ids.finding_id);
          return ok(result);
        }),
        tool("propose_step", "Suggest a step. Only question is required: kind defaults to explore, method_family to the current step's family, goal_refs to the root goal, and the fingerprint is generated from the canonical fields.", Type.Object({
          question: Type.String(),
          kind: Type.Optional(Type.String({ description: "explore (default) | verify | acquire_prerequisite | reconcile" })),
          method_family: Type.Optional(Type.String()),
          fingerprint: Type.Optional(Type.String()),
          preconditions: Type.Optional(Type.Unknown()),
          goal_refs: Type.Optional(
            Type.Array(Type.String(), {
              description: "goal or subgoal ids this step advances (defaults to root goal)",
            }),
          ),
          input_refs: Type.Optional(
            Type.Array(Type.String(), {
              description: "entity ids this step tests, verifies, or builds upon (supports multiple fact/observation/coverage ids); revisions are filled by the program",
            }),
          ),
          retry_reason: Type.Optional(Type.String()),
        }), async (_id, params) => {
          const p = params as {
            question: string;
            kind?: string;
            method_family?: string;
            fingerprint?: string;
            preconditions?: unknown;
            goal_refs?: string[];
            input_refs?: string[];
            retry_reason?: string;
          };
          const kind =
            p.kind === "verify" || p.kind === "acquire_prerequisite" || p.kind === "reconcile" ? p.kind : ("explore" as const);
          // The current step's family is the suggestion default; the model may
          // always name another family — families recommend, they don't gate.
          let family = p.method_family;
          if (!family && lease.step_id) {
            const cur = s.store.db.prepare("SELECT method_family FROM steps WHERE id = ?").get(lease.step_id) as
              | { method_family: string }
              | undefined;
            family = cur?.method_family;
          }
          family = family || "generic";
          const root = s.store.db.prepare("SELECT id FROM goals WHERE campaign_id = ? AND is_root = 1").get(lease.campaign_id) as { id: string };
          const validGoalRefs =
            Array.isArray(p.goal_refs) && p.goal_refs.length > 0
              ? [...new Set(p.goal_refs.map((gid) => (typeof gid === "string" ? gid.trim() : "")))].filter(
                  (gid) =>
                    gid.length > 0 &&
                    Boolean(
                      s.store.db
                        .prepare("SELECT 1 FROM goals WHERE id = ? AND campaign_id = ?")
                        .get(gid, lease.campaign_id),
                    ),
                )
              : [];
          const goalRefs = validGoalRefs.length > 0 ? validGoalRefs : [root.id];
          const preconditions = (p.preconditions as never) ?? { op: "all", of: [] };
          const uniqueInputIds = [
            ...new Set((p.input_refs ?? []).map((id) => (typeof id === "string" ? id.trim() : "")).filter((id) => id.length > 0)),
          ];
          const inputRefs = uniqueInputIds.map((id) => ({ id, revision: s.entityRevisionFor(lease.campaign_id, id) ?? 0 }));
          const fingerprint = s.stepFingerprintResolve(lease.campaign_id, {
            kind,
            methodFamily: family,
            question: p.question,
            goalRefs,
            inputRefs,
            preconditions,
            explicit: p.fingerprint,
          });
          const result = s.proposeStepDirect({
            campaign_id: lease.campaign_id,
            producer_id: lease.run_id,
            submission_id: newId("sub"),
            run_id: lease.run_id,
            question: p.question,
            kind,
            goal_refs: goalRefs,
            preconditions,
            method_family: family,
            expected_observations: [],
            completion_criteria: "获得可解释的新结果",
            fingerprint,
            reopen_rule: { kind: "never" },
            retry_reason: p.retry_reason,
            authority: this.authority(lease),
            input_refs: inputRefs,
          });
          return ok(result);
        }),
        tool("world_inspect", "Inspect synthetic world", Type.Object({
          target: Type.String(),
        }), async (_id, params) => {
          const world = s.getWorld<LabWorld>(lease.campaign_id, { env_rev: "env-1" } as LabWorld);
          const result = inspectWorld(world, (params as { target: string }).target);
          s.saveWorld(lease.campaign_id, result.world, this.authority(lease));
          return ok({ observation: result.observation, subject: result.subject });
        }),
        tool("world_act", "Act in synthetic world", Type.Object({
          action: Type.String(),
          arg: Type.Optional(Type.String()),
        }), async (_id, params) => {
          const world = s.getWorld<LabWorld>(lease.campaign_id, { env_rev: "env-1" } as LabWorld);
          const p = params as { action: string; arg?: string };
          const result = actWorld(world, p.action, p.arg);
          s.saveWorld(lease.campaign_id, result.world, this.authority(lease));
          return ok({ observation: result.observation, subject: result.subject, transient: result.transient ?? false });
        }),
        tool("kali_run", KALI_RUN_DESCRIPTION, KALI_RUN_PARAMETERS, async (_id, _params) => {
          return ok(await packKaliExec(s, lease, this.deps.kali?.takeLast(lease.run_id), "no_kali_result"));
        }),
        tool("kali_write", KALI_WRITE_DESCRIPTION, KALI_WRITE_PARAMETERS, async (_id, _params) => {
          return ok(await packKaliExec(s, lease, this.deps.kali?.takeLast(lease.run_id), "no_kali_write_result"));
        }),
        tool("playwright", PLAYWRIGHT_DESCRIPTION, PLAYWRIGHT_PARAMETERS, async (_id, _params) => {
          return ok(await packKaliExec(s, lease, this.deps.kali?.takeLast(lease.run_id), "no_playwright_result"));
        }),
        tool(
          "traffic_replay",
          "Replay an HTTP request (either from a recorded traffic_id with optional method/url/headers/body overrides, or a fresh request) through the in-scope Kali container curl client. Enforces egress allowlist on initial URL and every redirect hop.",
          Type.Object({
            traffic_id: Type.Optional(Type.String({ description: "optional baseline traffic_id to replay with overrides" })),
            method: Type.Optional(Type.String({ description: "HTTP method override (default baseline method or GET)" })),
            url: Type.Optional(Type.String({ description: "target URL override (required if traffic_id is omitted)" })),
            headers: Type.Optional(
              Type.Record(Type.String(), Type.String(), {
                description: "HTTP headers to set/override (merged case-insensitively with baseline)",
              }),
            ),
            body: Type.Optional(Type.String({ description: "request body override" })),
            follow_redirects: Type.Optional(
              Type.Boolean({ description: "follow up to 5 HTTP redirects with egress check on every hop (default false)" }),
            ),
            timeout_ms: Type.Optional(Type.Number({ description: "per-request timeout in milliseconds (default 15000)" })),
          }),
          async (_id, params) => {
            const p = (params ?? {}) as { traffic_id?: string };
            const last = this.deps.kali?.takeLast(lease.run_id);
            if (!last) {
              return {
                content: [{ type: "text" as const, text: JSON.stringify({ error: "no_traffic_replay_result" }) }],
                details: { error: "no_traffic_replay_result" },
                isError: true,
              };
            }
            interface ReplayReceipt {
              ok?: boolean;
              method?: string;
              url?: string;
              status?: number | null;
              req_headers?: Record<string, string>;
              req_body?: string;
              res_headers?: Record<string, string>;
              res_body?: string;
              duration_ms?: number;
              hops?: number;
            }
            let parsed: ReplayReceipt | null = null;
            try {
              parsed = JSON.parse(last.stdout) as ReplayReceipt;
            } catch {
              parsed = null;
            }
            if (!parsed || parsed.ok !== true) {
              return ok(await packKaliExec(s, lease, last, "no_traffic_replay_result"));
            }
            const reqHeaders = parsed.req_headers ?? {};
            const reqBody = parsed.req_body ?? "";
            const resHeaders = parsed.res_headers ?? {};
            const resBody = parsed.res_body ?? "";
            const recorded = s.recordHttpTraffic(lease.campaign_id, {
              run_id: lease.run_id,
              parent_id: typeof p.traffic_id === "string" && p.traffic_id.trim() ? p.traffic_id.trim() : null,
              source: "replay",
              method: String(parsed.method ?? "GET"),
              url: String(parsed.url ?? ""),
              status: typeof parsed.status === "number" ? parsed.status : null,
              req_headers: reqHeaders,
              req_body: reqBody,
              res_headers: resHeaders,
              res_body: resBody,
              duration_ms: typeof parsed.duration_ms === "number" ? parsed.duration_ms : 0,
            });
            const rawExchange = JSON.stringify(
              {
                traffic_id: recorded.id,
                parent_id: recorded.parent_id,
                method: recorded.method,
                url: recorded.url,
                status: recorded.status,
                req_headers: reqHeaders,
                req_body: reqBody,
                res_headers: resHeaders,
                res_body: resBody,
                duration_ms: recorded.duration_ms,
              },
              null,
              2,
            );
            const stored = await s.putArtifact(lease.campaign_id, rawExchange, "application/json", lease.run_id);
            return ok({
              traffic_id: recorded.id,
              parent_id: recorded.parent_id,
              method: recorded.method,
              url: recorded.url,
              status: recorded.status,
              res_headers: resHeaders,
              res_body_preview: resBody.slice(0, 8000),
              duration_ms: recorded.duration_ms,
              artifact_id: stored.id,
            });
          },
        ),
        this.finishStepTool(lease, "primary"),
      );
    }
    const camp = s.getCampaign(lease.campaign_id);
    if (this.mode === "execute") {
      const drop = isKaliProfile(camp.spec.execution_profile)
        ? new Set(["world_inspect", "world_act"])
        : new Set(["kali_run", "kali_write", "playwright", "browser_fetch", "traffic_replay"]);
      for (let i = tools.length - 1; i >= 0; i--) {
        if (drop.has(tools[i]!.name)) tools.splice(i, 1);
      }
    }
    const allowed = new Set(context.tool_names);
    return tools.filter((t) => allowed.has(t.name));
  }
}

function tool(
  name: string,
  description: string,
  parameters: AgentTool["parameters"],
  execute: AgentTool["execute"],
): AgentTool {
  return { name, label: name, description, parameters, execute };
}

function ok(
  payload: unknown,
  extraDetails?: Record<string, unknown>,
): { content: { type: "text"; text: string }[]; details: unknown } {
  const details =
    extraDetails && payload && typeof payload === "object"
      ? { ...(payload as Record<string, unknown>), ...extraDetails }
      : extraDetails ?? payload;
  return { content: [{ type: "text", text: JSON.stringify(payload) }], details };
}

async function packKaliExec(
  storage: StorageService,
  lease: RunLease,
  last: { stdout: string; stderr: string; code: number; timedOut: boolean; truncated: boolean; container: string } | undefined,
  empty: string,
): Promise<unknown> {
  if (!last) return { error: empty };
  const stored = await storage.putArtifact(lease.campaign_id, last.stdout ?? "", "text/plain", lease.run_id);
  return decodeExec(last, empty, { id: stored.id, size: stored.size });
}

export function decodeExec(
  result: { stdout: string; stderr: string; code: number; timedOut: boolean; truncated: boolean; container: string } | undefined,
  empty: string,
  art?: { id: string; size: number },
): unknown {
  if (!result) return { error: empty };
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  const stdoutBuf = Buffer.from(stdout, "utf8");
  const stderrBuf = Buffer.from(stderr, "utf8");
  const previewCut = stdoutBuf.length > TOOL_STDOUT_PREVIEW;
  const stderrCut = stderrBuf.length > TOOL_STDERR_PREVIEW;
  const truncated = Boolean(result.truncated || previewCut || stderrCut);
  const shownBuf = stdoutBuf.subarray(0, TOOL_STDOUT_PREVIEW);
  const shown = shownBuf.toString("utf8");
  const out: Record<string, unknown> = {
    code: result.code,
    truncated,
    preview_truncated: previewCut,
    output_capped: Boolean(result.truncated),
    container: result.container,
    timedOut: result.timedOut,
    stdout_bytes: stdoutBuf.length,
    shown_bytes: shownBuf.length,
    stderr: stderrBuf.subarray(0, TOOL_STDERR_PREVIEW).toString("utf8"),
    result: shown,
  };
  if (art) {
    out.artifact_id = art.id;
    out.artifact_bytes = art.size;
  }
  if (truncated) {
    const next = previewCut ? shownBuf.length : null;
    out.next_offset = next;
    out.remaining_bytes = Math.max(0, (art?.size ?? stdoutBuf.length) - shownBuf.length);
    if (art && next != null) {
      out.read_next = `artifact_read artifact_id=${art.id} offset=${next} length=${TOOL_STDOUT_PREVIEW}`;
    }
  }
  return out;
}

export function artifactSlicePayload(args: {
  text: string;
  byte_length: number;
  offset: number;
  total: number;
  artifact_id: string;
  hash: string;
}): Record<string, unknown> {
  const more = args.offset + args.byte_length < args.total;
  return {
    text: args.text,
    artifact_id: args.artifact_id,
    hash: args.hash,
    derived: false,
    offset: args.offset,
    length: args.byte_length,
    total: args.total,
    truncated: more,
    next_offset: more ? args.offset + args.byte_length : null,
  };
}

function lastAssistant(messages: unknown[]): { role?: string; stopReason?: string; errorMessage?: string; content?: unknown } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: string; stopReason?: string; errorMessage?: string; content?: unknown };
    if (m.role === "assistant") return m;
  }
  return null;
}

function lastAssistantText(messages: unknown[]): string {
  const m = lastAssistant(messages);
  if (!m) return "";
  const c = m.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return (c as { type?: string; text?: string }[])
      .filter((b) => b.type === "text")
      .map((b) => b.text ?? "")
      .join("");
  }
  return "";
}

function lastToolPreviews(
  messages: unknown[],
  limit: number,
): Array<{ name: string; is_error: boolean; preview: string; artifact_id?: string }> {
  const out: Array<{ name: string; is_error: boolean; preview: string; artifact_id?: string }> = [];
  for (const raw of messages) {
    const m = raw as { role?: string; toolName?: string; isError?: boolean; content?: { type: string; text?: string }[] };
    if (m.role !== "toolResult") continue;
    const text = (m.content ?? []).map((c) => c.text ?? "").join("");
    out.push({
      name: String(m.toolName ?? ""),
      is_error: Boolean(m.isError),
      preview: text.slice(0, 2000),
    });
  }
  return out.slice(-Math.max(1, limit));
}

function isEnvTool(name: string): boolean {
  return (
    name === "world_inspect" ||
    name === "world_act" ||
    name === "bash" ||
    name === "write" ||
    name === "edit" ||
    name === "kali_run" ||
    name === "kali_write" ||
    name === "playwright" ||
    name === "browser_fetch" ||
    name === "traffic_replay"
  );
}

function workspaceHostFor(storage: StorageService, campaignId: string): string | undefined {
  return storage.store.path === ":memory:"
    ? undefined
    : join(dirname(storage.store.path), "workspace", campaignId);
}

const SKIP_REPLAY_BASELINE_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
  "proxy-connection",
  "transfer-encoding",
  "keep-alive",
  "accept-encoding",
]);

function mergeReplayHeaders(
  baseline: Record<string, unknown> | undefined,
  overrides: Record<string, string> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (baseline && typeof baseline === "object") {
    for (const [k, v] of Object.entries(baseline)) {
      if (v === undefined || v === null) continue;
      if (SKIP_REPLAY_BASELINE_HEADERS.has(k.toLowerCase())) continue;
      out[k] = String(v);
    }
  }
  if (overrides && typeof overrides === "object") {
    for (const [k, v] of Object.entries(overrides)) {
      const low = k.toLowerCase();
      for (const existingKey of Object.keys(out)) {
        if (existingKey.toLowerCase() === low) {
          delete out[existingKey];
        }
      }
      out[k] = String(v);
    }
  }
  return out;
}

function baseOutcome(
  lease: RunLease,
  reason: TaskOutcome["reason"],
  summary: string,
  observation_ids: string[],
  fact_ids: string[],
  finding_ids: string[],
  finish_requested: boolean,
  blocked_on?: string,
): TaskOutcome {
  return {
    run_id: lease.run_id,
    step_id: lease.step_id,
    mode: lease.mode,
    reason,
    summary,
    observation_ids,
    fact_ids,
    finding_ids,
    blocked_on: blocked_on ?? null,
    reopen_rule: null,
    finish_requested,
    protocol_error: reason === "protocol_error" || reason === "incomplete_protocol" ? summary : null,
  };
}

