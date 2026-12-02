import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { extractFlag } from "../contest/plan.ts";
import type { CampaignHandle } from "../contest/runner.ts";
import type { SharedKali } from "../contest/shared-kali.ts";
import { TSecBenchError, type TSecBenchApi, type TSecChallenge, type TSecSubmitResult } from "./api.ts";
import { tsecCampaignId, tsecScope, type TSecRunner } from "./runner.ts";
import { deterministicStrategy, type StrategyDecision, type StrategyInput } from "./strategy.ts";

export type TSecSlotPhase = "starting" | "waiting_container" | "running" | "submitting" | "done" | "paused" | "stalled";

export interface TSecSlotInfo {
  uniqueCode: string;
  campaignId: string;
  attempt: number;
  phase: TSecSlotPhase;
  startedAt: number;
  wrongAttempts: number;
  crashes: number;
  resetCount: number;
  note: string;
}

interface QuestionRecord {
  acceptedFlags: string[];
  rejectedFlags: string[];
  hintRequested: boolean;
  hint: string | null;
  resetCount: number;
  awarded: number;
  /** Last newly accepted platform flag timestamp. */
  progressAt: number | null;
  /** Last meaningful campaign activity timestamp. */
  lastActivityAt: number | null;
  /** New campaign generation used when a deferred challenge is retried. */
  attempt: number;
}

interface PersistedState {
  version: 1;
  pid: number;
  startedAt: string;
  updatedAt: string;
  ticks: number;
  active: TSecSlotInfo[];
  finished: TSecSlotInfo[];
  quarantined: string[];
  deferred: string[];
  records: Record<string, QuestionRecord>;
  awarded: number;
  strategyRationale: string;
}

export interface TSecStrategist {
  decide(input: StrategyInput): Promise<StrategyDecision | null>;
}

export interface TSecSupervisorOptions {
  dir: string;
  api: TSecBenchApi;
  runner: TSecRunner;
  strategist?: TSecStrategist;
  sharedKali?: SharedKali;
  maxActive?: number;
  maxWrong?: number;
  maxCrashes?: number;
  hintAfterMs?: number;
  /** Rotate only after this much no-score time (default 20 min; 0 disables). */
  stallTimeoutMs?: number;
  /** Allow recent meaningful activity to extend the stall window (default 5 min). */
  activityGraceMs?: number;
  /** Hard no-score ceiling even with activity (default 40 min). */
  maxStallMs?: number;
  deadlineMs?: number | null;
  pollMs?: number;
  strategyIntervalMs?: number;
  containerTimeoutMs?: number;
  stateFile?: string;
  stopFile?: string;
  maxTicks?: number;
  onLog?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

function emptyRecord(): QuestionRecord {
  return {
    acceptedFlags: [],
    rejectedFlags: [],
    hintRequested: false,
    hint: null,
    resetCount: 0,
    awarded: 0,
    progressAt: null,
    lastActivityAt: null,
    attempt: 0,
  };
}

function errorCode(err: unknown): string {
  return err instanceof TSecBenchError ? err.code : "";
}

export class TSecSupervisor {
  private readonly seen = new Map<string, TSecChallenge>();
  private readonly slots = new Map<string, { info: TSecSlotInfo; task: Promise<void> }>();
  private readonly finished: TSecSlotInfo[] = [];
  private readonly records = new Map<string, QuestionRecord>();
  private readonly quarantined = new Set<string>();
  private readonly deferred = new Set<string>();
  private readonly leased = new Set<string>();
  private readonly resetRequested = new Set<string>();
  private readonly closeRequested = new Set<string>();
  private readonly hintInFlight = new Set<string>();
  private readonly closing = new Map<string, Promise<void>>();
  private readonly scopeKeys = new Map<string, string>();
  private readonly startFailures = new Map<string, number>();
  private submitChain: Promise<unknown> = Promise.resolve();
  private stopped = false;
  private ticks = 0;
  private errors = 0;
  private nextStrategyAt = 0;
  private preferredStarts: string[] = [];
  private strategyRationale = "not run";
  private readonly startedAt = new Date().toISOString();

  constructor(private readonly opts: TSecSupervisorOptions) {
    this.loadState();
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private sleep(ms: number): Promise<void> {
    return (this.opts.sleep ?? delay<void>)(ms);
  }

  private log(line: string): void {
    (this.opts.onLog ?? (() => {}))(line);
  }

  private maxActive(): number {
    return Math.max(1, Math.min(3, this.opts.maxActive ?? 3));
  }

  private record(code: string): QuestionRecord {
    let record = this.records.get(code);
    if (!record) {
      record = emptyRecord();
      this.records.set(code, record);
    }
    return record;
  }

  private stopRequested(): boolean {
    if (this.stopped) return true;
    if (this.opts.deadlineMs != null && this.now() >= this.opts.deadlineMs) return true;
    return Boolean(this.opts.stopFile && existsSync(this.opts.stopFile));
  }

  requestStop(): void {
    this.stopped = true;
  }

  snapshot(): { active: TSecSlotInfo[]; finished: TSecSlotInfo[]; quarantined: string[]; deferred: string[]; seen: number; awarded: number } {
    return {
      active: [...this.slots.values()].map((entry) => ({ ...entry.info })),
      finished: this.finished.map((entry) => ({ ...entry })),
      quarantined: [...this.quarantined],
      deferred: [...this.deferred],
      seen: this.seen.size,
      awarded: [...this.records.values()].reduce((sum, record) => sum + record.awarded, 0),
    };
  }

  async run(): Promise<void> {
    this.log(`tsecbench supervisor start max_active=${this.maxActive()} strategy=${this.opts.strategist ? "agent" : "deterministic"}`);
    this.opts.sharedKali?.ensure([]);
    this.writeState();
    try {
      while (!this.stopRequested()) {
        this.ticks++;
        try {
          const questions = await this.opts.api.listChallenges();
          this.errors = 0;
          this.mergeBoard(questions);
          await this.reconcileCompleted();
          await this.rotateStalled();
          const preferred = await this.reviewStrategy();
          await this.applyAutomaticHints();
          this.fill(preferred);
          this.refreshSharedAllowlist();
        } catch (err) {
          const code = errorCode(err);
          if (code === "task_not_found" || code === "invalid_state") {
            this.log(`terminal platform state ${code}; stopping all work`);
            break;
          }
          this.errors++;
          if (this.errors <= 3 || this.errors % 10 === 0) {
            this.log(`poll error #${this.errors}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        this.writeState();
        if (this.ticks >= (this.opts.maxTicks ?? Number.POSITIVE_INFINITY)) break;
        await this.sleep(Math.min((this.opts.pollMs ?? 5000) * 2 ** Math.min(this.errors, 5), 30_000));
      }
    } finally {
      this.stopped = true;
      this.log("tsecbench stopping; closing remote containers and cancelling local campaigns");
      const cancelled = this.opts.runner.control().cancelAll();
      if (cancelled.length) this.log(`cancelled local campaigns: ${cancelled.join(", ")}`);
      await Promise.race([this.drain(), this.sleep(10_000)]);
      await this.closeAllRemote();
      try {
        this.opts.sharedKali?.kill();
      } catch (err) {
        this.log(`shared Kali cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      this.writeState();
    }
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.slots.values()].map((entry) => entry.task));
  }

  private mergeBoard(questions: TSecChallenge[]): void {
    this.seen.clear();
    for (const question of questions) this.seen.set(question.unique_code, question);
    for (const [code, scopeKey] of this.scopeKeys) {
      const question = this.seen.get(code);
      if (!question || question.container_status !== "available") continue;
      const nextKey = question.container_addr.join("|");
      if (nextKey === scopeKey || !this.slots.has(code)) continue;
      const scope = tsecScope(question);
      const handle = this.opts.runner.open(tsecCampaignId(code, this.record(code).attempt));
      try {
        handle.updateConnection(scope.assets, scope.entries, "TSecBench container address changed; use only the current addresses.");
        this.scopeKeys.set(code, nextKey);
      } finally {
        handle.close();
      }
    }
  }

  private async reconcileCompleted(): Promise<void> {
    for (const question of this.seen.values()) {
      if (!question.is_completed) continue;
      const slot = this.slots.get(question.unique_code);
      if (slot && slot.info.phase !== "submitting") {
        slot.info.note = "completed on platform";
        this.closeRequested.add(question.unique_code);
        this.opts.runner.control().cancel(slot.info.campaignId);
      } else if (!slot && this.remoteActive(question)) {
        await this.closeRemote(question.unique_code);
      }
    }
  }

  private remoteActive(question: TSecChallenge): boolean {
    return question.container_status !== "stopped" || this.leased.has(question.unique_code);
  }

  /** Dynamic stall policy: wait for a minimum no-score interval, grant recent
   *  meaningful activity a grace window, then rotate even if activity continues. */
  private async rotateStalled(): Promise<void> {
    const baseMs = this.opts.stallTimeoutMs ?? 20 * 60_000;
    const graceMs = this.opts.activityGraceMs ?? 5 * 60_000;
    const maxMs = this.opts.maxStallMs ?? Math.max(baseMs * 2, baseMs + graceMs);
    if (baseMs <= 0 || maxMs <= 0) return;
    const now = this.now();
    for (const [code, slot] of this.slots) {
      if (this.closeRequested.has(code)) continue;
      if (slot.info.phase === "submitting") continue;
      const record = this.record(code);
      const progressAt = record.progressAt ?? slot.info.startedAt;
      if (now - slot.info.startedAt < baseMs || now - progressAt < baseMs) continue;
      const handle = this.opts.runner.open(slot.info.campaignId);
      let activityAt: number | null = null;
      try {
        activityAt = handle.activityAt();
      } catch {
        // Keep the previous activity timestamp when the campaign is unavailable.
      } finally {
        handle.close();
      }
      if (activityAt != null) record.lastActivityAt = Math.max(record.lastActivityAt ?? 0, activityAt);
      const noProgressMs = now - progressAt;
      const noActivityMs = now - (record.lastActivityAt ?? slot.info.startedAt);
      if (noProgressMs < maxMs && noActivityMs < graceMs) continue;
      slot.info.note = `rotating after ${Math.floor(noProgressMs / 1000)}s without score`;
      this.log(
        `rotate ${code}: no_score=${Math.floor(noProgressMs / 1000)}s no_activity=${Math.floor(noActivityMs / 1000)}s`,
      );
      this.deferred.add(code);
      this.closeRequested.add(code);
      this.opts.runner.control().cancel(slot.info.campaignId);
      await this.closeRemote(code);
    }
  }

  private async reviewStrategy(): Promise<string[]> {
    const input: StrategyInput = {
      now: this.now(),
      maxActive: this.maxActive(),
      hintAfterMs: this.opts.hintAfterMs ?? 15 * 60_000,
      challenges: [...this.seen.values()].map((challenge) => {
        const slot = this.slots.get(challenge.unique_code);
        const record = this.record(challenge.unique_code);
        const handle = slot && slot.info.phase !== "starting" ? this.opts.runner.open(slot.info.campaignId) : null;
        let recentHints: string[] = [];
        if (handle) {
          try {
            recentHints = handle.recentHints();
          } catch {
            recentHints = [];
          } finally {
            handle.close();
          }
        }
        return {
          challenge,
          phase: slot?.info.phase ?? "stopped",
          elapsedMs: slot ? this.now() - slot.info.startedAt : 0,
          wrongAttempts: slot?.info.wrongAttempts ?? 0,
          hintRequested: record.hintRequested,
          resetCount: record.resetCount,
          recentHints,
          lastError: slot?.info.note,
        };
      }),
    };
    const schedulingInput: StrategyInput = {
      ...input,
      challenges: input.challenges.filter((item) => {
        const code = item.challenge.unique_code;
        return !this.quarantined.has(code) && !this.closeRequested.has(code) && !this.deferred.has(code);
      }),
    };

    let decision: StrategyDecision | null = null;
    if (this.opts.strategist && this.now() >= this.nextStrategyAt) {
      decision = await this.opts.strategist.decide(schedulingInput);
      this.nextStrategyAt = this.now() + (this.opts.strategyIntervalMs ?? 60_000);
      if (!decision) {
        this.log("strategy agent unavailable; using deterministic fallback for this review");
        decision = deterministicStrategy(schedulingInput);
      }
    } else if (!this.opts.strategist) {
      decision = deterministicStrategy(schedulingInput);
    }
    if (!decision) return this.preferredStarts;
    this.preferredStarts = decision.start.filter((code) => !this.quarantined.has(code) && !this.closeRequested.has(code) && !this.deferred.has(code));
    this.strategyRationale = decision.rationale;

    for (const code of decision.hint) await this.requestHint(code, "strategy_agent");
    for (const code of decision.reset) {
      const slot = this.slots.get(code);
      if (!slot) continue;
      if (this.record(code).resetCount >= 2) {
        slot.info.note = "automatic reset cap (2) reached";
        continue;
      }
      this.resetRequested.add(code);
      slot.info.note = "reset requested by strategy";
    }
    for (const code of decision.close) {
      const question = this.seen.get(code);
      if (!question || question.is_completed) continue;
      this.closeRequested.add(code);
      this.quarantined.add(code);
      const slot = this.slots.get(code);
      if (slot) this.opts.runner.control().cancel(slot.info.campaignId);
      else if (this.remoteActive(question)) await this.closeRemote(code);
    }
    return this.preferredStarts;
  }

  private fill(preferred: string[]): void {
    const reserved = new Set<string>();
    for (const question of this.seen.values()) if (this.remoteActive(question)) reserved.add(question.unique_code);
    for (const code of this.slots.keys()) reserved.add(code);
    let free = this.maxActive() - reserved.size;
    if (free <= 0) return;

    const candidates: TSecChallenge[] = [];
    for (const question of this.seen.values()) {
      if ((question.container_status === "available" || question.container_status === "pending") && !question.is_completed) candidates.push(question);
    }
    for (const code of preferred) {
      const question = this.seen.get(code);
      if (question && question.container_status === "stopped" && !candidates.includes(question)) candidates.push(question);
    }
    const hasFreshCandidate = candidates.some((question) => {
      const code = question.unique_code;
      return !question.is_completed && !this.slots.has(code) && !this.quarantined.has(code) && !this.closeRequested.has(code) && !this.deferred.has(code);
    });
    if (!hasFreshCandidate && this.deferred.size > 0) {
      const retries = [...this.seen.values()]
        .filter((question) => this.deferred.has(question.unique_code) && !question.is_completed && !this.slots.has(question.unique_code) && !this.quarantined.has(question.unique_code))
        .sort((a, b) => a.unique_code.localeCompare(b.unique_code));
      for (const question of retries) {
        const code = question.unique_code;
        this.deferred.delete(code);
        this.closeRequested.delete(code);
        const record = this.record(code);
        record.attempt++;
        record.progressAt = this.now();
        record.lastActivityAt = this.now();
        this.log(`retry deferred ${code} with new campaign attempt ${record.attempt}`);
        candidates.push(question);
      }
    }
    for (const question of candidates) {
      if (free <= 0) break;
      const code = question.unique_code;
      if (question.is_completed || this.slots.has(code) || this.quarantined.has(code) || this.closeRequested.has(code) || this.deferred.has(code)) continue;
      this.startSlot(question);
      reserved.add(code);
      free--;
    }
  }

  private startSlot(question: TSecChallenge): void {
    const record = this.record(question.unique_code);
    if (record.progressAt == null) record.progressAt = this.now();
    if (record.lastActivityAt == null) record.lastActivityAt = this.now();
    const info: TSecSlotInfo = {
      uniqueCode: question.unique_code,
      campaignId: tsecCampaignId(question.unique_code, record.attempt),
      attempt: record.attempt,
      phase: "starting",
      startedAt: this.now(),
      wrongAttempts: 0,
      crashes: 0,
      resetCount: record.resetCount,
      note: "starting",
    };
    const entry = { info, task: Promise.resolve() };
    entry.task = this.slotTask(info);
    this.slots.set(question.unique_code, entry);
    this.log(`slot start ${question.unique_code} score=${question.total_score} flags=${question.correct_flag_count}/${question.flag_count}`);
  }

  private async slotTask(info: TSecSlotInfo): Promise<void> {
    const code = info.uniqueCode;
    let prepared = false;
    try {
      while (!this.stopRequested() && !this.closeRequested.has(code) && !this.quarantined.has(code)) {
        let question = this.seen.get(code);
        if (!question) throw new Error("challenge disappeared from platform board");
        if (question.is_completed) {
          info.phase = "done";
          info.note = "completed";
          return;
        }
        if (this.resetRequested.has(code)) {
          await this.resetRemote(info);
          question = this.seen.get(code)!;
        if (this.stopRequested() || this.closeRequested.has(code)) break;
        }
        question = await this.ensureAvailable(question, info);
        if (this.stopRequested() || this.closeRequested.has(code)) break;
        if (!prepared) {
          await this.opts.runner.prepare(question, info.attempt);
          prepared = true;
          if (info.attempt > 0) {
            const retryHandle = this.opts.runner.open(info.campaignId);
            try {
              retryHandle.hint(
                `Deferred retry attempt ${info.attempt}. Previously accepted flags (do not resubmit): ${this.record(code).acceptedFlags.join(", ") || "none"}. Continue only remaining flag indices.`,
              );
            } finally {
              retryHandle.close();
            }
          }
        }
        this.updateScope(question);
        if (this.stopRequested() || this.closeRequested.has(code)) break;
        info.phase = "running";
        info.note = "solving";
        const handle = this.opts.runner.open(info.campaignId);
        let state: string;
        try {
          await handle.start();
          state = handle.state();
        } catch (err) {
          this.safeClose(handle);
          info.crashes++;
          info.note = `engine crash: ${err instanceof Error ? err.message : String(err)}`;
          this.log(`engine crash ${code} (${info.crashes}/${this.opts.maxCrashes ?? 3}): ${info.note}`);
          if (info.crashes >= (this.opts.maxCrashes ?? 3)) {
            info.phase = "stalled";
            this.quarantined.add(code);
            return;
          }
          await this.sleep(Math.min(2000 * info.crashes, 10_000));
          continue;
        }

        if (state === "awaiting_verify") {
          info.phase = "submitting";
          const action = await this.handleFlag(info, handle);
          this.safeClose(handle);
          if (action === "done") return;
          if (action === "retry") {
            await this.sleep(2000);
            info.phase = "running";
          }
          continue;
        }
        this.safeClose(handle);
        if (state === "active") {
          info.note = "controller cycle budget reached; resuming automatically";
          continue;
        }
        if (state === "cancelled") {
          info.phase = "done";
          info.note = this.closeRequested.has(code) ? "closed by strategy or reconciliation" : "cancelled";
          return;
        }
        if (state === "completed") {
          info.phase = this.seen.get(code)?.is_completed ? "done" : "stalled";
          info.note = info.phase === "done" ? "local campaign completed" : "local campaign completed before platform flags";
          if (info.phase === "stalled") this.quarantined.add(code);
          return;
        }
        info.phase = "stalled";
        info.note = `campaign halted at ${state}`;
        this.quarantined.add(code);
        return;
      }
      if (info.phase !== "done") info.note = this.closeRequested.has(code) ? "closed by strategy" : "stopped";
    } catch (err) {
      const codeValue = errorCode(err);
      if (codeValue === "task_not_found" || codeValue === "invalid_state") {
        this.log(`terminal platform state in ${code}: ${codeValue}`);
        this.requestStop();
      } else if (codeValue === "challenge_not_found") {
        info.note = "challenge not found";
        this.quarantined.add(code);
      } else {
        const failures = (this.startFailures.get(code) ?? 0) + 1;
        this.startFailures.set(code, failures);
        info.note = err instanceof Error ? err.message : String(err);
        this.log(`slot ${code} failed (${failures}): ${info.note}`);
        if (failures >= 3) this.quarantined.add(code);
      }
      info.phase = "stalled";
    } finally {
      this.slots.delete(code);
      this.finished.push({ ...info, phase: info.phase === "done" ? "done" : info.phase });
      if (prepared) this.cleanupLocal(info.campaignId);
      await this.closeRemote(code);
      this.leased.delete(code);
      this.resetRequested.delete(code);
      this.writeState();
    }
  }

  private async ensureAvailable(question: TSecChallenge, info: TSecSlotInfo): Promise<TSecChallenge> {
    if (question.container_status === "available") {
      this.leased.add(question.unique_code);
      this.startFailures.delete(question.unique_code);
      return question;
    }
    info.phase = "starting";
    info.note = "starting remote container";
    const started = await this.opts.api.startChallenge(question.unique_code);
    this.leased.add(question.unique_code);
    this.startFailures.delete(question.unique_code);
    if (started.container_addr.length) {
      const available = { ...question, container_status: "available" as const, container_addr: started.container_addr };
      this.seen.set(question.unique_code, available);
      return available;
    }

    info.phase = "waiting_container";
    const deadline = this.now() + (this.opts.containerTimeoutMs ?? 120_000);
    while (!this.stopRequested() && this.now() < deadline) {
      await this.sleep(2000);
      const board = await this.opts.api.listChallenges();
      this.mergeBoard(board);
      const current = this.seen.get(question.unique_code);
      if (!current) throw new Error("challenge disappeared while starting");
      if (current.container_status === "available") return current;
      if (current.container_status === "stopped") {
        // Static challenges may have no container address. start succeeded, so
        // solve the description while still treating the lease as active.
        const available = { ...current, container_status: "available" as const };
        this.seen.set(question.unique_code, available);
        return available;
      }
    }
    throw new Error(`container did not become available within ${this.opts.containerTimeoutMs ?? 120_000}ms`);
  }

  private updateScope(question: TSecChallenge): void {
    const key = question.container_addr.join("|");
    if (this.scopeKeys.get(question.unique_code) === key) return;
    const scope = tsecScope(question);
    const handle = this.opts.runner.open(tsecCampaignId(question.unique_code, this.record(question.unique_code).attempt));
    try {
      handle.updateConnection(scope.assets, scope.entries, "Current TSecBench addresses installed; old addresses are invalid after close/reset.");
      this.scopeKeys.set(question.unique_code, key);
    } finally {
      handle.close();
    }
  }

  private async resetRemote(info: TSecSlotInfo): Promise<void> {
    const code = info.uniqueCode;
    info.phase = "starting";
    info.note = "resetting remote container";
    await this.closeRemote(code);
    if (this.stopRequested() || this.closeRequested.has(code)) {
      this.resetRequested.delete(code);
      return;
    }
    this.leased.delete(code);
    const question = this.seen.get(code);
    if (!question) throw new Error("challenge disappeared during reset");
    const stopped = { ...question, container_status: "stopped" as const, container_addr: [] };
    this.seen.set(code, stopped);
    const available = await this.ensureAvailable(stopped, info);
    this.seen.set(code, available);
    const record = this.record(code);
    record.resetCount++;
    info.resetCount = record.resetCount;
    info.wrongAttempts = 0;
    this.resetRequested.delete(code);
    this.scopeKeys.delete(code);
    this.updateScope(available);
    const handle = this.opts.runner.open(info.campaignId);
    try {
      handle.hint(`Remote environment was reset automatically (#${record.resetCount}). Previous artifacts may be stale; use only current addresses.`);
    } finally {
      handle.close();
    }
    this.writeState();
  }

  private async handleFlag(info: TSecSlotInfo, handle: CampaignHandle): Promise<"continue" | "retry" | "done"> {
    const code = info.uniqueCode;
    const record = this.record(code);
    const proposition = handle.pendingFlag();
    const flag = proposition ? extractFlag(proposition) : null;
    if (!flag || flag.length > 4096) {
      handle.reject("No valid single flag value found. Submit only the exact flag string, length 1..4096.");
      return "continue";
    }
    if (record.rejectedFlags.includes(flag)) {
      handle.reject("This exact value was already judged incorrect by TSecBench. Find a different flag.");
      return "continue";
    }
    const question = this.seen.get(code);
    if (record.acceptedFlags.includes(flag) && question) {
      return this.acceptKnownFlag(info, handle, flag, question.correct_flag_count, question.flag_count);
    }

    if (this.stopRequested()) return "done";
    let result: TSecSubmitResult;
    try {
      result = await this.submitSerialized(code, flag);
    } catch (err) {
      const codeValue = errorCode(err);
      if (codeValue === "duplicate") {
        record.acceptedFlags.push(flag);
        const current = await this.refreshQuestion(code);
        return this.acceptKnownFlag(info, handle, flag, current.correct_flag_count, current.flag_count);
      }
      if (codeValue === "challenge_not_found" || codeValue === "task_not_found" || codeValue === "invalid_state") throw err;
      info.note = `submit infrastructure failure: ${err instanceof Error ? err.message : String(err)}`;
      this.log(`${code}: ${info.note}; flag claim remains pending`);
      return "retry";
    }

    if (!result.correct) {
      record.rejectedFlags.push(flag);
      info.wrongAttempts++;
      handle.reject(`TSecBench judged this flag incorrect (attempt ${info.wrongAttempts}/${this.opts.maxWrong ?? 3}).`);
      this.writeState();
      if (info.wrongAttempts >= (this.opts.maxWrong ?? 3)) {
        handle.pause();
        info.phase = "paused";
        info.note = `paused after ${info.wrongAttempts} wrong flags`;
        this.quarantined.add(code);
        return "done";
      }
      return "continue";
    }

    if (!record.acceptedFlags.includes(flag)) record.acceptedFlags.push(flag);
    record.awarded += result.awarded;
    record.progressAt = this.now();
    record.lastActivityAt = this.now();
    const current = this.seen.get(code);
    if (current) {
      current.correct_flag_count = result.correct_flag_count;
      current.flag_count = result.total_flag_count;
      current.is_completed = result.correct_flag_count >= result.total_flag_count;
    }
    this.writeState();
    return this.acceptKnownFlag(info, handle, flag, result.correct_flag_count, result.total_flag_count, result.awarded);
  }

  private acceptKnownFlag(
    info: TSecSlotInfo,
    handle: CampaignHandle,
    flag: string,
    correct: number,
    total: number,
    awarded = 0,
  ): "continue" | "done" {
    if (correct >= total) {
      handle.accept();
      info.phase = "done";
      info.note = `all ${total} flags accepted; score +${awarded}`;
      const question = this.seen.get(info.uniqueCode);
      if (question) {
        question.is_completed = true;
        question.correct_flag_count = total;
      }
      return "done";
    }
    handle.acceptPartial(`TSecBench progress ${correct}/${total}; latest flag awarded ${awarded} points. Accepted value: ${flag}`);
    info.phase = "running";
    info.note = `flag accepted (${correct}/${total}); continuing automatically`;
    this.log(`${info.uniqueCode}: flag accepted (${correct}/${total})`);
    return "continue";
  }

  private async refreshQuestion(code: string): Promise<TSecChallenge> {
    const board = await this.opts.api.listChallenges();
    this.mergeBoard(board);
    const question = this.seen.get(code);
    if (!question) throw new Error("challenge disappeared after duplicate submission");
    return question;
  }

  private submitSerialized(code: string, flag: string): Promise<TSecSubmitResult> {
    const run = async (): Promise<TSecSubmitResult> => {
      if (this.stopRequested()) {
        throw new TSecBenchError("invalid_state", "supervisor stopped before queued submit", 409, false);
      }
      return this.opts.api.submitFlag(code, flag);
    };
    const pending = this.submitChain.then(run, run);
    this.submitChain = pending.catch(() => {});
    return pending;
  }

  private async applyAutomaticHints(): Promise<void> {
    if (this.opts.strategist) return;
    for (const [code, slot] of this.slots) {
      if (this.now() - slot.info.startedAt >= (this.opts.hintAfterMs ?? 15 * 60_000)) {
        await this.requestHint(code, "time_gate");
      }
    }
  }

  private async requestHint(code: string, reason: string): Promise<boolean> {
    const slot = this.slots.get(code);
    const question = this.seen.get(code);
    const record = this.record(code);
    if (!slot || !question || question.is_completed || record.hintRequested || this.hintInFlight.has(code)) return false;
    if (this.now() - slot.info.startedAt < (this.opts.hintAfterMs ?? 15 * 60_000)) return false;
    this.hintInFlight.add(code);
    record.hintRequested = true;
    this.writeState();
    try {
      const result = await this.opts.api.getHint(code);
      record.hint = result.hint;
      const handle = this.opts.runner.open(slot.info.campaignId);
      try {
        handle.hint(`[TSecBench platform hint: ${reason}] ${result.hint ?? "Platform returned an empty hint."}`);
      } finally {
        handle.close();
      }
      this.log(`${code}: platform hint fetched (${reason})`);
      this.writeState();
      return true;
    } catch (err) {
      // The request may have reached the platform. Never retry automatically:
      // a second hint request must not risk another score deduction.
      slot.info.note = `hint request uncertain/failed: ${err instanceof Error ? err.message : String(err)}`;
      this.log(`${code}: ${slot.info.note}`);
      this.writeState();
      return false;
    } finally {
      this.hintInFlight.delete(code);
    }
  }

  private async closeRemote(code: string): Promise<void> {
    const existing = this.closing.get(code);
    if (existing) return existing;
    const pending = (async () => {
      try {
        await this.opts.api.closeChallenge(code);
        this.leased.delete(code);
        const question = this.seen.get(code);
        if (question) {
          question.container_status = "stopped";
          question.container_addr = [];
        }
      } catch (err) {
        const codeValue = errorCode(err);
        if (codeValue !== "invalid_state" && codeValue !== "task_not_found" && codeValue !== "challenge_not_found") {
          this.log(`close ${code} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    })();
    this.closing.set(code, pending);
    try {
      await pending;
    } finally {
      this.closing.delete(code);
    }
  }

  private async closeAllRemote(): Promise<void> {
    const codes = new Set<string>(this.leased);
    for (const question of this.seen.values()) if (this.remoteActive(question)) codes.add(question.unique_code);
    for (const slot of this.slots.values()) codes.add(slot.info.uniqueCode);
    for (const code of codes) await this.closeRemote(code);
  }

  private refreshSharedAllowlist(): void {
    if (!this.opts.sharedKali) return;
    const assets = new Set<string>();
    for (const [code] of this.slots) {
      const question = this.seen.get(code);
      if (question) for (const asset of tsecScope(question).assets) assets.add(asset);
    }
    try {
      this.opts.sharedKali.applyAllowlist([...assets]);
    } catch (err) {
      this.log(`shared egress update failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private cleanupLocal(campaignId: string): void {
    const handle = this.opts.runner.open(campaignId);
    try {
      handle.killKali();
    } catch {
      // Best-effort local cleanup; platform close is handled independently.
    } finally {
      this.safeClose(handle);
    }
  }

  private safeClose(handle: CampaignHandle): void {
    try {
      handle.close();
    } catch {
      // Engine close is idempotent-guarded.
    }
  }

  private loadState(): void {
    if (!this.opts.stateFile || !existsSync(this.opts.stateFile)) return;
    try {
      const state = JSON.parse(readFileSync(this.opts.stateFile, "utf8")) as Partial<PersistedState>;
      for (const [code, record] of Object.entries(state.records ?? {})) {
        this.records.set(code, { ...emptyRecord(), ...record });
      }
      for (const code of state.quarantined ?? []) this.quarantined.add(code);
      for (const code of state.deferred ?? []) this.deferred.add(code);
      this.strategyRationale = state.strategyRationale ?? "restored";
    } catch (err) {
      this.log(`state restore failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private writeState(): void {
    if (!this.opts.stateFile) return;
    const snapshot = this.snapshot();
    const state: PersistedState = {
      version: 1,
      pid: process.pid,
      startedAt: this.startedAt,
      updatedAt: new Date().toISOString(),
      ticks: this.ticks,
      active: snapshot.active,
      finished: this.finished.slice(-50),
      quarantined: snapshot.quarantined,
      deferred: snapshot.deferred,
      records: Object.fromEntries(this.records),
      awarded: snapshot.awarded,
      strategyRationale: this.strategyRationale,
    };
    try {
      mkdirSync(dirname(this.opts.stateFile), { recursive: true });
      const tmp = `${this.opts.stateFile}.tmp`;
      writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
      renameSync(tmp, this.opts.stateFile);
    } catch (err) {
      this.log(`state write failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
