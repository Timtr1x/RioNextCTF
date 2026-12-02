import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { CampaignHandle, PreparedCampaign, RunnerControl } from "../../src/contest/runner.ts";
import type { TSecBenchApi, TSecChallenge, TSecSubmitResult } from "../../src/tsecbench/api.ts";
import { tsecCampaignId, type TSecRunner } from "../../src/tsecbench/runner.ts";
import type { StrategyDecision, StrategyInput } from "../../src/tsecbench/strategy.ts";
import { TSecSupervisor, type TSecSupervisorOptions } from "../../src/tsecbench/supervisor.ts";

interface PromiseResolvers<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

// Node 22 has withResolvers; this project's ES2023 lib does not declare it.
const promiseConstructor = Promise as unknown as {
  withResolvers<T>(): PromiseResolvers<T>;
};

async function tick(): Promise<void> {
  await delay(0);
}

function question(code: string, over: Partial<TSecChallenge> = {}): TSecChallenge {
  return {
    unique_code: code,
    description: "Recover the flag",
    difficulty: "medium",
    level: 1,
    total_score: 100,
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
    container_status: "stopped",
    container_addr: [],
    ...over,
  };
}

function cloneQuestion(value: TSecChallenge): TSecChallenge {
  return { ...value, container_addr: [...value.container_addr] };
}

class FakeApi implements TSecBenchApi {
  readonly startCalls: string[] = [];
  readonly closeCalls: string[] = [];
  readonly submitCalls: { code: string; flag: string }[] = [];
  readonly hintCalls: { code: string; at: number }[] = [];
  readonly operations: string[] = [];
  readonly startAddresses: Record<string, string[]> = {};
  now: () => number = () => 0;
  private readonly questions = new Map<string, TSecChallenge>();
  private activeContainers = 0;
  maxActiveContainers = 0;

  constructor(questions: TSecChallenge[]) {
    for (const value of questions) this.questions.set(value.unique_code, cloneQuestion(value));
    this.updateActiveContainers();
  }

  async preflightVpn(): Promise<void> {}

  async listChallenges(): Promise<TSecChallenge[]> {
    return [...this.questions.values()].map(cloneQuestion);
  }

  async startChallenge(code: string): Promise<{ unique_code: string; container_addr: string[] }> {
    const value = this.questions.get(code)!;
    this.startCalls.push(code);
    this.operations.push(`start:${code}`);
    const replacement = this.startAddresses[code];
    value.container_addr = replacement
      ? [...replacement]
      : value.container_addr.length
        ? [...value.container_addr]
        : [`${code.toLowerCase().replace(/[^a-z0-9.-]+/g, "-")}.test:8000`];
    value.container_status = "available";
    this.updateActiveContainers();
    return { unique_code: code, container_addr: [...value.container_addr] };
  }

  async getHint(code: string): Promise<{ unique_code: string; hint: string | null }> {
    this.hintCalls.push({ code, at: this.now() });
    return { unique_code: code, hint: "compare the checksum with the known value" };
  }

  async submitFlag(code: string, flag: string): Promise<TSecSubmitResult> {
    this.submitCalls.push({ code, flag });
    const value = this.questions.get(code)!;
    value.correct_flag_count = Math.min(value.flag_count, value.correct_flag_count + 1);
    value.is_completed = value.correct_flag_count >= value.flag_count;
    const awarded = 10 * value.correct_flag_count;
    return {
      correct: true,
      awarded: 10,
      cumulative_score: awarded,
      correct_flag_count: value.correct_flag_count,
      total_flag_count: value.flag_count,
      matched_flag_index: value.correct_flag_count - 1,
    };
  }

  async closeChallenge(code: string): Promise<{ unique_code: string; closed: boolean }> {
    this.closeCalls.push(code);
    this.operations.push(`close:${code}`);
    const value = this.questions.get(code);
    if (value) {
      value.container_status = "stopped";
      value.container_addr = [];
    }
    this.updateActiveContainers();
    return { unique_code: code, closed: true };
  }

  status(code: string): TSecChallenge["container_status"] {
    return this.questions.get(code)!.container_status;
  }

  private updateActiveContainers(): void {
    this.activeContainers = [...this.questions.values()].filter((value) => value.container_status !== "stopped").length;
    this.maxActiveContainers = Math.max(this.maxActiveContainers, this.activeContainers);
  }
}

interface ScopeUpdate {
  assets: string[];
  entries: string[];
  note: string;
}

type StartBehavior = (campaign: FakeCampaign, call: number) => void | Promise<void>;

class FakeCampaign {
  state = "active";
  pending: string | null = null;
  starts = 0;
  readonly accepted: (string | null)[] = [];
  readonly partials: string[] = [];
  readonly rejected: string[] = [];
  readonly hints: string[] = [];
  readonly updates: ScopeUpdate[] = [];
  pauses = 0;
  cancels = 0;
  kaliKills = 0;
  activityAt: number | null = null;
  private readonly blockers = new Set<() => void>();

  constructor(readonly campaignId: string, private readonly behavior: StartBehavior) {}

  async start(): Promise<void> {
    const call = ++this.starts;
    await this.behavior(this, call);
  }

  async block(): Promise<void> {
    if (this.state === "cancelled") return;
    const { promise, resolve } = promiseConstructor.withResolvers<void>();
    this.blockers.add(resolve);
    await promise;
  }

  get blocked(): boolean {
    return this.blockers.size > 0;
  }

  release(state: string): void {
    this.state = state;
    const blockers = [...this.blockers];
    this.blockers.clear();
    for (const resolve of blockers) resolve();
  }

  accept(): void {
    this.accepted.push(this.pending);
    this.pending = null;
    this.state = "completed";
  }

  acceptPartial(text: string): void {
    this.partials.push(text);
    this.pending = null;
    this.state = "active";
  }
}

class FakeRunner implements TSecRunner {
  readonly prepareCalls: string[] = [];
  readonly prepareIds: string[] = [];
  private readonly campaigns = new Map<string, FakeCampaign>();
  private readonly behavior: StartBehavior;

  constructor(behavior: StartBehavior = (campaign) => campaign.block(), private readonly activity?: () => number | null) {
    this.behavior = behavior;
  }

  async prepare(value: TSecChallenge, attempt = 0): Promise<PreparedCampaign> {
    this.prepareCalls.push(value.unique_code);
    const campaignId = tsecCampaignId(value.unique_code, attempt);
    this.prepareIds.push(campaignId);
    this.campaign(campaignId);
    return { campaignId, created: true };
  }

  open(campaignId: string): CampaignHandle {
    const campaign = this.campaign(campaignId);
    return {
      campaignId,
      start: () => campaign.start(),
      state: () => campaign.state,
      pendingFlag: () => campaign.pending,
      recentHints: () => [...campaign.hints],
      activityAt: () => this.activity?.() ?? campaign.activityAt,
      accept: () => campaign.accept(),
      acceptPartial: (text) => campaign.acceptPartial(text),
      reject: (text) => {
        campaign.rejected.push(text);
        campaign.pending = null;
        campaign.state = "active";
      },
      hint: (text) => campaign.hints.push(text),
      pause: () => {
        campaign.pauses++;
        campaign.state = "paused";
      },
      cancel: () => {
        campaign.cancels++;
        campaign.release("cancelled");
      },
      killKali: () => campaign.kaliKills++,
      updateConnection: (assets, entries, note) => {
        campaign.updates.push({ assets: [...assets], entries: [...entries], note });
      },
      close: () => {},
    };
  }

  control(): RunnerControl {
    return {
      cancel: (campaignId) => this.campaign(campaignId).release("cancelled"),
      cancelAll: () => {
        const cancelled: string[] = [];
        for (const campaign of this.campaigns.values()) {
          if (!campaign.blocked) continue;
          campaign.release("cancelled");
          cancelled.push(campaign.campaignId);
        }
        return cancelled;
      },
    };
  }

  dispose(): void {}

  forCode(code: string): FakeCampaign {
    return this.campaign(tsecCampaignId(code));
  }

  release(campaignId: string, state: string): void {
    this.campaign(campaignId).release(state);
  }

  private campaign(campaignId: string): FakeCampaign {
    let campaign = this.campaigns.get(campaignId);
    if (!campaign) {
      campaign = new FakeCampaign(campaignId, this.behavior);
      this.campaigns.set(campaignId, campaign);
    }
    return campaign;
  }
}

function options(api: FakeApi, runner: FakeRunner, over: Partial<TSecSupervisorOptions> = {}): TSecSupervisorOptions {
  return {
    dir: "tsecbench-supervisor-test",
    api,
    runner,
    pollMs: 0,
    maxTicks: 3,
    sleep: tick,
    ...over,
  };
}

function emptyDecision(): StrategyDecision {
  return { start: [], hint: [], reset: [], close: [], rationale: "test" };
}

test("two-flag stopped challenge accepts partial progress, resumes, then accepts the final flag", async () => {
  const code = "TWO_FLAGS";
  const api = new FakeApi([question(code, { flag_count: 2 })]);
  const flags = ["flag{first}", "flag{second}"];
  const runner = new FakeRunner((campaign, call) => {
    const flag = flags[call - 1];
    if (!flag) return campaign.block();
    campaign.pending = flag;
    campaign.state = "awaiting_verify";
  });

  await new TSecSupervisor(options(api, runner, { maxTicks: 4 })).run();

  const campaign = runner.forCode(code);
  assert.deepEqual(api.submitCalls, [
    { code, flag: "flag{first}" },
    { code, flag: "flag{second}" },
  ]);
  assert.equal(campaign.starts, 2, "the same campaign resumes after partial acceptance");
  assert.equal(campaign.partials.length, 1);
  assert.match(campaign.partials[0]!, /1\/2/);
  assert.match(campaign.partials[0]!, /flag\{first\}/);
  assert.deepEqual(campaign.accepted, ["flag{second}"]);
  assert.deepEqual(campaign.rejected, []);
  assert.equal(campaign.pauses, 0);
  assert.equal(campaign.cancels, 0);
  assert.ok(api.closeCalls.includes(code), "the remote lease is closed after completion");
});

test("five stopped challenges never exceed three container leases and all acquired leases close", async () => {
  const codes = ["q1", "q2", "q3", "q4", "q5"];
  const api = new FakeApi(codes.map((code) => question(code)));
  const runner = new FakeRunner();

  await new TSecSupervisor(options(api, runner, { maxActive: 5, maxTicks: 4 })).run();

  assert.deepEqual(api.startCalls, ["q1", "q2", "q3"]);
  assert.deepEqual(runner.prepareCalls, ["q1", "q2", "q3"]);
  assert.equal(api.maxActiveContainers, 3);
  for (const code of api.startCalls) assert.ok(api.closeCalls.includes(code), `${code} lease was not closed`);
  for (const code of codes) assert.equal(api.status(code), "stopped");
  assert.equal(api.submitCalls.length, 0);
});

test("time-gated hint is absent before the threshold and injected exactly once across later polls", async () => {
  const code = "HINT_GATE";
  const api = new FakeApi([
    question(code, { container_status: "available", container_addr: ["hint.test:8080"] }),
  ]);
  const runner = new FakeRunner();
  let now = 0;
  api.now = () => now;

  await new TSecSupervisor(options(api, runner, {
    hintAfterMs: 100,
    now: () => now,
    maxTicks: 5,
    sleep: async () => {
      now += 60;
      await tick();
    },
  })).run();

  assert.deepEqual(api.hintCalls, [{ code, at: 120 }]);
  assert.ok(api.hintCalls.every((call) => call.at >= 100));
  const campaign = runner.forCode(code);
  const platformHints = campaign.hints.filter((hint) => hint.includes("TSecBench platform hint"));
  assert.equal(platformHints.length, 1);
  assert.match(platformHints[0]!, /compare the checksum/);
});

test("strategy reset closes then restarts once, refreshes scope, and persists resetCount", async () => {
  const code = "RESET_ONCE";
  const campaignId = tsecCampaignId(code);
  const api = new FakeApi([
    question(code, {
      description: "pwn buffer overflow with pwntools",
      container_status: "available",
      container_addr: ["old.example:1111"],
    }),
  ]);
  api.startAddresses[code] = ["new.example:2222"];
  const runner = new FakeRunner();
  let resetDecisions = 0;
  const inputs: StrategyInput[] = [];
  const strategist = {
    decide: async (input: StrategyInput): Promise<StrategyDecision> => {
      inputs.push(input);
      const current = input.challenges.find((item) => item.challenge.unique_code === code);
      if (current?.phase === "running" && current.resetCount === 0 && current.challenge.container_status === "available") {
        resetDecisions++;
        // Let reviewStrategy install resetRequested before the active campaign
        // returns control to its slot loop.
        void delay(0).then(() => runner.release(campaignId, "active"));
        return { ...emptyDecision(), reset: [code] };
      }
      return emptyDecision();
    },
  };

  const supervisor = new TSecSupervisor(options(api, runner, {
    strategist,
    strategyIntervalMs: 0,
    maxTicks: 4,
  }));
  await supervisor.run();

  assert.equal(resetDecisions, 1);
  assert.deepEqual(api.startCalls, [code]);
  assert.deepEqual(api.operations.slice(0, 2), [`close:${code}`, `start:${code}`]);
  const campaign = runner.forCode(code);
  assert.ok(campaign.updates.length >= 2);
  assert.deepEqual(campaign.updates.at(-1)?.assets, ["new.example:2222"]);
  assert.deepEqual(campaign.updates.at(-1)?.entries, ["tcp://new.example:2222"]);
  assert.equal(campaign.hints.filter((hint) => hint.includes("reset automatically (#1)")).length, 1);
  assert.ok(inputs.some((input) => input.challenges.some((item) => item.resetCount === 1)));
  assert.equal(supervisor.snapshot().finished.find((slot) => slot.uniqueCode === code)?.resetCount, 1);
});

test("restart re-accepts a persisted partial flag locally without another platform submission", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rn-tsec-restart-"));
  const stateFile = join(dir, "state.json");
  const code = "RESTART_PARTIAL";
  writeFileSync(stateFile, JSON.stringify({
    version: 1,
    records: {
      [code]: { acceptedFlags: ["flag{known}"] },
    },
  }), "utf8");
  const api = new FakeApi([
    question(code, {
      flag_count: 2,
      correct_flag_count: 1,
      container_status: "available",
      container_addr: ["restart.test:9000"],
    }),
  ]);
  const runner = new FakeRunner((campaign, call) => {
    if (call > 1) return campaign.block();
    campaign.pending = "flag{known}";
    campaign.state = "awaiting_verify";
  });

  await new TSecSupervisor(options(api, runner, { stateFile, maxTicks: 2 })).run();

  const campaign = runner.forCode(code);
  assert.equal(api.submitCalls.length, 0);
  assert.equal(campaign.partials.length, 1);
  assert.match(campaign.partials[0]!, /1\/2/);
  assert.match(campaign.partials[0]!, /flag\{known\}/);
  assert.deepEqual(campaign.accepted, []);
  const persisted = JSON.parse(readFileSync(stateFile, "utf8")) as {
    records: Record<string, { acceptedFlags: string[] }>;
  };
  assert.deepEqual(persisted.records[code]?.acceptedFlags, ["flag{known}"]);
});

test("dynamic stall policy rotates only after grace when activity is absent", async () => {
  const api = new FakeApi([question("A_STALLED"), question("Z_NEXT")]);
  const runner = new FakeRunner();
  let now = 0;
  const supervisor = new TSecSupervisor(options(api, runner, {
    maxActive: 1,
    stallTimeoutMs: 100,
    activityGraceMs: 40,
    maxStallMs: 1000,
    hintAfterMs: 100000,
    now: () => now,
    sleep: async () => {
      now += 60;
      await tick();
    },
    maxTicks: 8,
  }));
  await supervisor.run();
  assert.ok(api.closeCalls.includes("A_STALLED"));
  assert.ok(api.startCalls.includes("Z_NEXT"));
  assert.ok(supervisor.snapshot().deferred.includes("A_STALLED"));
});

test("dynamic stall policy lets recent activity defer rotation until the hard ceiling", async () => {
  const api = new FakeApi([question("A_ACTIVE"), question("Z_NEXT")]);
  let now = 0;
  const runner = new FakeRunner(undefined, () => now);
  const supervisor = new TSecSupervisor(options(api, runner, {
    maxActive: 1,
    stallTimeoutMs: 100,
    activityGraceMs: 40,
    maxStallMs: 180,
    hintAfterMs: 100000,
    now: () => now,
    sleep: async () => {
      now += 60;
      await tick();
    },
    maxTicks: 8,
  }));
  await supervisor.run();
  assert.ok(api.closeCalls.includes("A_ACTIVE"));
  assert.ok(api.startCalls.includes("Z_NEXT"));
  assert.equal(supervisor.snapshot().quarantined.includes("A_ACTIVE"), false);
});

test("deferred challenges are retried with a fresh campaign when no fresh candidates remain", async () => {
  const api = new FakeApi([question("ONLY")]);
  const runner = new FakeRunner();
  let now = 0;
  const supervisor = new TSecSupervisor(options(api, runner, {
    maxActive: 1,
    stallTimeoutMs: 100,
    activityGraceMs: 40,
    maxStallMs: 1000,
    hintAfterMs: 100000,
    now: () => now,
    sleep: async () => {
      now += 60;
      await tick();
    },
    maxTicks: 8,
  }));
  await supervisor.run();
  assert.ok(api.startCalls.length >= 2);
  assert.equal(runner.prepareIds.length >= 2, true);
  assert.notEqual(runner.prepareIds[0], runner.prepareIds[1]);
  assert.match(runner.prepareIds[1]!, /_r1$/);
  assert.equal(supervisor.snapshot().quarantined.includes("ONLY"), false);
});
