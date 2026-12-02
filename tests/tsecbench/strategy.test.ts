import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TSecChallenge } from "../../src/tsecbench/api.ts";
import {
  TSecStrategyAgent,
  deterministicStrategy,
  hasStrategistSlot,
  parseStrategyDecision,
  type StrategyChallenge,
} from "../../src/tsecbench/strategy.ts";
import { ProviderCatalog } from "../../src/provider/catalog.ts";

function makeChallenge(
  code: string,
  challenge: Partial<TSecChallenge> = {},
  state: Partial<Omit<StrategyChallenge, "challenge">> = {},
): StrategyChallenge {
  return {
    challenge: {
      unique_code: code,
      description: `description for ${code}`,
      difficulty: "easy",
      level: 1,
      total_score: 100,
      flag_count: 1,
      correct_flag_count: 0,
      is_completed: false,
      container_status: "stopped",
      container_addr: [],
      ...challenge,
    },
    phase: "idle",
    elapsedMs: 0,
    wrongAttempts: 0,
    hintRequested: false,
    resetCount: 0,
    recentHints: [],
    ...state,
  };
}

test("parseStrategyDecision extracts the first object and normalizes bounded actions", () => {
  const parsed = parseStrategyDecision(
    `prose {"start":[" A ","A","",null,3,"B"],"hint":"invalid","reset":["R"],"close":["C","C"],"rationale":"  ordered  "} trailing {not json}`,
  );
  assert.deepEqual(parsed, {
    start: ["A", "B"],
    hint: [],
    reset: ["R"],
    close: ["C"],
    rationale: "ordered",
  });

  const bounded = parseStrategyDecision(JSON.stringify({ rationale: ` ${"x".repeat(1200)} ` }));
  assert.equal(bounded.rationale.length, 1000);
  assert.deepEqual(bounded.start, []);
  assert.deepEqual(parseStrategyDecision("not json"), {
    start: [],
    hint: [],
    reset: [],
    close: [],
    rationale: "",
  });
  assert.deepEqual(parseStrategyDecision("{broken").hint, []);
});

test("deterministicStrategy prioritizes partial progress, low level, then high score", () => {
  const decision = deterministicStrategy({
    now: 10,
    maxActive: 3,
    hintAfterMs: 1000,
    challenges: [
      makeChallenge("low-score", { total_score: 100 }),
      makeChallenge("partial", { level: 5, total_score: 10, correct_flag_count: 1, flag_count: 2 }),
      makeChallenge("high-score", { total_score: 500 }),
      makeChallenge("higher-level", { level: 2, total_score: 1000 }),
      makeChallenge("completed", { is_completed: true, correct_flag_count: 1 }),
    ],
  });
  assert.deepEqual(decision.start, ["partial", "high-score", "low-score"]);
  assert.ok(!decision.start.includes("completed"));
  assert.deepEqual(decision.reset, []);
  assert.deepEqual(decision.close, []);
});

test("deterministicStrategy counts every non-stopped environment against start capacity", () => {
  const challenges = [
    makeChallenge("pending", { container_status: "pending" }),
    makeChallenge("available", { container_status: "available" }),
    makeChallenge("stopping", { container_status: "stop_pending" }),
    makeChallenge("partial", { correct_flag_count: 1, flag_count: 2, level: 4 }),
    makeChallenge("fresh", { level: 1 }),
  ];
  const oneFree = deterministicStrategy({ now: 0, maxActive: 4, hintAfterMs: 1000, challenges });
  assert.deepEqual(oneFree.start, ["partial"]);
  const noFree = deterministicStrategy({ now: 0, maxActive: 3, hintAfterMs: 1000, challenges });
  assert.deepEqual(noFree.start, []);
});

test("deterministicStrategy hints only overdue active incomplete challenges without a pending hint", () => {
  const decision = deterministicStrategy({
    now: 0,
    maxActive: 6,
    hintAfterMs: 1000,
    challenges: [
      makeChallenge("at-gate", { container_status: "available" }, { elapsedMs: 1000 }),
      makeChallenge("pending", { container_status: "pending" }, { elapsedMs: 2000 }),
      makeChallenge("stopping", { container_status: "stop_pending" }, { elapsedMs: 2000 }),
      makeChallenge("stopped", {}, { elapsedMs: 2000 }),
      makeChallenge("young", { container_status: "available" }, { elapsedMs: 999 }),
      makeChallenge("already-hinted", { container_status: "available" }, { elapsedMs: 2000, hintRequested: true }),
      makeChallenge("completed", { container_status: "available", is_completed: true }, { elapsedMs: 2000 }),
    ],
  });
  assert.deepEqual(decision.hint, ["at-gate", "pending", "stopping"]);
});

test("strategist requires its explicit available slot and makes one metadata-only request", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rn-tsec-strategy-"));
  const catalog = new ProviderCatalog(dir);
  const provider = catalog.addProvider({
    display_name: "test",
    protocol: "OPENAI_CHAT_COMPLETIONS",
    base_url: "https://example.invalid/v1/chat/completions",
    api_key: "sk-test",
  });
  const model = catalog.addModel({ provider_id: provider.id, name: "strategy-model" });
  catalog.assignSlot("solver", model.id);
  assert.equal(hasStrategistSlot(catalog), false);

  let calls = 0;
  let requestBody = "";
  const agent = new TSecStrategyAgent(catalog, {
    fetchFn: async (_url, init) => {
      calls += 1;
      requestBody = String(init?.body ?? "");
      return new Response(JSON.stringify({
        choices: [{ message: { content: '{"start":["A"],"hint":[],"reset":[],"close":[],"rationale":"ok"}' } }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  const input = {
    now: 100,
    maxActive: 1,
    hintAfterMs: 1000,
    challenges: [makeChallenge("A", { description: "flag{secret}" }, {
      recentHints: ["flag{secret}"],
      lastError: "bad flag{secret}",
    })],
  };
  assert.equal(await agent.decide(input), null);
  assert.equal(calls, 0, "solver assignment must not activate the strategist");

  catalog.assignSlot("strategist", model.id);
  assert.equal(hasStrategistSlot(catalog), true);
  assert.deepEqual(await agent.decide(input), {
    start: ["A"],
    hint: [],
    reset: [],
    close: [],
    rationale: "ok",
  });
  assert.equal(calls, 1);
  assert.ok(!requestBody.includes("flag{secret}"));
  assert.ok(requestBody.includes("correctFlags"));
  assert.ok(requestBody.includes("recentHintCount"));

  const malformed = new TSecStrategyAgent(catalog, {
    fetchFn: async () => new Response(JSON.stringify({
      choices: [{ message: { content: "not json" } }],
    }), { status: 200 }),
  });
  assert.equal(await malformed.decide(input), null);

  catalog.setModelAvailable(model.id, false);
  assert.equal(await agent.decide(input), null);
  assert.equal(calls, 1, "an unavailable strategist must not fall back to solver");
});
