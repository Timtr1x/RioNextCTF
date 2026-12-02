import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildContextPack } from "../../src/context/builder.ts";
import { openEngine } from "../../src/controller/engine.ts";
import { DomainError } from "../../src/domain/errors.ts";
import { validateCampaignSpec } from "../../src/domain/spec.ts";
import type { CampaignSpec, RunLease } from "../../src/domain/types.ts";
import type { TurnChooser } from "../../src/runtime/pi/scripted-stream.ts";
import { ArtifactStore } from "../../src/storage/artifacts.ts";
import { LATEST_SCHEMA_VERSION, Store } from "../../src/storage/db.ts";
import { StorageService } from "../../src/storage/service.ts";
import { SCHEMA_VERSION } from "../../src/version.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeSpec(
  campaignId: string,
  overrides: Partial<CampaignSpec> = {},
): CampaignSpec {
  return {
    campaign_id: campaignId,
    schema_version: SCHEMA_VERSION,
    mode: "goal_seeking",
    root_goal: {
      statement: "Recover the target flag",
      success_predicate_ref: "flag_recovered",
    },
    scope: {
      assets: ["http://127.0.0.1:8080"],
      workspace: "/tmp/workspace",
      identities: ["anon"],
      entries: ["http://127.0.0.1:8080/"],
      exclusions: [],
      profile: "synthetic",
    },
    policy_version: "p1",
    scope_version: "s1",
    goal_version: "g1",
    tool_allowlist: [],
    execution_profile: "synthetic",
    model_policy: {
      provider: "scripted",
      model: "scripted",
      thinking_level: "low",
      allow_retry: false,
      allow_model_fallback: false,
    },
    budget: {
      currency: "USD",
      price_version: "v1",
      max_cost_micro: 1_000_000,
      max_tokens: 1_000_000,
      max_calls: 200,
      deadline_ms: null,
    },
    verification_policy: {
      require_independent_verify: false,
      oracle_id: "none",
    },
    coverage_policy: {
      dimensions: [],
      mandatory_ids: [],
    },
    artifact_policy: {
      max_bytes: 1_000_000,
      retention_days: 7,
    },
    stop_policy: {
      max_empty_reviews_per_progress_epoch: 2,
      decide_debounce_ms: 0,
    },
    environment_revision: "env-1",
    ...overrides,
  };
}

function parseUserPayload(messages: unknown[]): Record<string, unknown> {
  const first = messages[0] as { role?: string; content?: unknown } | undefined;
  if (!first) return {};
  const text =
    typeof first.content === "string"
      ? first.content
      : Array.isArray(first.content)
        ? (first.content as { text?: string }[]).map((c) => c.text ?? "").join("")
        : "";
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function toolResultsFrom(messages: unknown[]): Array<{ name: string; text: string }> {
  const out: Array<{ name: string; text: string }> = [];
  for (const raw of messages) {
    const m = raw as { role?: string; toolName?: string; content?: { text?: string }[] };
    if (m.role !== "toolResult") continue;
    const text = (m.content ?? []).map((c) => c.text ?? "").join("");
    out.push({ name: String(m.toolName ?? ""), text });
  }
  return out;
}

test("WP5-1: FTS5 search_memory handles punctuation, scopes, exclude_current_run, clipping, backfill, and readOnly invariant", async () => {
  assert.equal(LATEST_SCHEMA_VERSION, 7);
  const dir = makeTempDir("wp5-fts-");
  try {
    const dbPath = join(dir, "state.db");
    const store = new Store(dbPath);
    const artifacts = new ArtifactStore(join(dir, "artifacts"));
    const storage = new StorageService(store, artifacts);
    const campId = "camp_fts_1";
    storage.createCampaign(makeSpec(campId, { execution_policy: { max_execute_workers: 2 } }));
    const root = store.db.prepare("SELECT id FROM goals WHERE campaign_id = ? AND is_root = 1").get(campId) as { id: string };

    // Seed two steps and claim two concurrent execute runs (Worker A & Worker B).
    storage.proposeStepDirect({
      campaign_id: campId,
      producer_id: "seed",
      submission_id: "seed-1",
      question: "Worker A probe",
      kind: "explore",
      goal_refs: [root.id],
      preconditions: { op: "all", of: [] },
      method_family: "http-probe",
      expected_observations: [],
      completion_criteria: "observe",
      fingerprint: "fp-a",
      reopen_rule: { kind: "never" },
      request_review: false,
      authority: { source: "system", producer: "test", reason: "seed" },
    });
    storage.proposeStepDirect({
      campaign_id: campId,
      producer_id: "seed",
      submission_id: "seed-2",
      question: "Worker B probe",
      kind: "explore",
      goal_refs: [root.id],
      preconditions: { op: "all", of: [] },
      method_family: "http-probe",
      expected_observations: [],
      completion_criteria: "observe",
      fingerprint: "fp-b",
      reopen_rule: { kind: "never" },
      request_review: false,
      authority: { source: "system", producer: "test", reason: "seed" },
    });

    const lock = storage.acquireControllerLock(campId, "ctrl-1", 60_000);
    const ctrl = { campaign_id: campId, owner: "ctrl-1", generation: lock.generation };
    const claimA = storage.claimNextStep(campId, ctrl, 1, 60_000);
    const claimB = storage.claimNextStep(campId, ctrl, 1, 60_000);
    assert.ok(claimA && claimB);

    const longTrace =
      `HTTP/1.1 200 OK\nSet-Cookie: session=xyz789; HttpOnly\nPath: /api/v1/admin?id=1\nError: You have an error in your SQL syntax near '1'\n` +
      "A".repeat(1500);
    const obsTraceA = storage.recordObservation({
      campaign_id: campId,
      producer_id: claimA.run_id,
      submission_id: "sub-trace-a",
      run_id: claimA.run_id,
      attempt_id: claimA.run_id,
      subject: "tool_raw:kali_run",
      body: { preview: longTrace },
      artifact_refs: [],
      conditions: {},
      env_rev: "env-1",
      skip_progress: true,
      request_review: false,
      authority: { source: "system", producer: "test", reason: "seed_trace_a" },
    });
    const obsA = storage.recordObservation({
      campaign_id: campId,
      producer_id: claimA.run_id,
      submission_id: "sub-obs-a",
      run_id: claimA.run_id,
      attempt_id: claimA.run_id,
      subject: "endpoint_note",
      body: "Discovered /api/v1/admin?id=1 leaks debug header",
      artifact_refs: [],
      conditions: {},
      env_rev: "env-1",
      authority: { source: "system", producer: "test", reason: "seed_obs_a" },
    });
    const obsTraceB = storage.recordObservation({
      campaign_id: campId,
      producer_id: claimB.run_id,
      submission_id: "sub-trace-b",
      run_id: claimB.run_id,
      attempt_id: claimB.run_id,
      subject: "tool_raw:kali_run",
      body: { preview: "Worker B saw Set-Cookie: worker_b=1 on /api/v1/admin?id=1" },
      artifact_refs: [],
      conditions: {},
      env_rev: "env-1",
      skip_progress: true,
      request_review: false,
      authority: { source: "system", producer: "test", reason: "seed_trace_b" },
    });
    const factA = storage.submitFact({
      campaign_id: campId,
      producer_id: claimA.run_id,
      submission_id: "sub-fact-a",
      run_id: claimA.run_id,
      fact_key: "admin_sqli_surface",
      proposition: "Parameter id on /api/v1/admin?id=1 triggers SQL syntax error",
      support_refs: [obsA.canonical_ids.observation_id!],
      conditions: {},
      authority: { source: "system", producer: "test", reason: "seed_fact_a" },
    });
    const findingA = storage.submitFinding({
      campaign_id: campId,
      producer_id: claimA.run_id,
      submission_id: "sub-find-a",
      run_id: claimA.run_id,
      claim: "SQL injection in /api/v1/admin?id=1",
      evidence_refs: [obsA.canonical_ids.observation_id!],
      dedup_key: "sqli-admin-id",
      impact: "Database read",
      scope: { endpoint: "/api/v1/admin", param: "id" },
      conditions: { header: "Set-Cookie" },
      authority: { source: "system", producer: "test", reason: "seed_find_a" },
    });

    // Punctuation-heavy queries must never throw fts5 syntax errors.
    const urlRes = storage.searchMemory(campId, { query: "/api/v1/admin?id=1" });
    assert.ok(urlRes.total_returned >= 4);
    assert.ok(urlRes.items.every((it) => it.preview.length <= 600));

    const cookieRes = storage.searchMemory(campId, { query: "Set-Cookie", scope: "tool_traces" });
    assert.equal(cookieRes.total_returned, 2);
    assert.ok(cookieRes.items.every((it) => it.entity_kind === "tool_trace"));

    // Worker B searching peer traces with exclude_run_id sees ONLY Worker A's trace.
    const peerRes = storage.searchMemory(campId, {
      query: "Set-Cookie",
      scope: "tool_traces",
      exclude_run_id: claimB.run_id,
    });
    assert.equal(peerRes.total_returned, 1);
    assert.equal(peerRes.items[0]!.entity_id, obsTraceA.canonical_ids.observation_id);
    assert.equal(peerRes.items[0]!.run_id, claimA.run_id);
    assert.notEqual(peerRes.items[0]!.entity_id, obsTraceB.canonical_ids.observation_id);
    assert.ok(peerRes.items[0]!.preview.length <= 600);

    // Scope filtering for facts, findings, observations.
    const factRes = storage.searchMemory(campId, { query: "SQL syntax", scope: "facts" });
    assert.equal(factRes.total_returned, 1);
    assert.equal(factRes.items[0]!.entity_id, factA.canonical_ids.fact_id);

    const findRes = storage.searchMemory(campId, { query: "SQL injection", scope: "findings" });
    assert.equal(findRes.total_returned, 1);
    assert.equal(findRes.items[0]!.entity_id, findingA.canonical_ids.finding_id);

    const obsRes = storage.searchMemory(campId, { query: "leaks debug", scope: "observations" });
    assert.equal(obsRes.total_returned, 1);
    assert.equal(obsRes.items[0]!.entity_id, obsA.canonical_ids.observation_id);

    // Pathological FTS5 syntax characters never throw.
    for (const q of ['"unterminated', "AND OR NOT ()", "???", "a:b*c^d", "foo-bar/baz?x=1&y=2"]) {
      assert.doesNotThrow(() => storage.searchMemory(campId, { query: q }));
    }

    // Backfill test: drop memory_fts, verify readOnly open does NOT recreate or write,
    // then writable reopen backfills exactly once.
    store.db.exec("DROP TABLE memory_fts;");
    storage.close();

    const roStore = new Store(dbPath, { readOnly: true });
    const hasFtsWhileRo = roStore.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_fts'")
      .get();
    assert.equal(hasFtsWhileRo, undefined);
    roStore.close();

    const rwStore = new Store(dbPath);
    const countAfterBackfill = Number(
      (rwStore.db.prepare("SELECT COUNT(*) AS c FROM memory_fts").get() as { c: number }).c,
    );
    assert.equal(countAfterBackfill, 5);
    rwStore.close();

    // Second open does not duplicate backfilled rows.
    const rwStore2 = new Store(dbPath);
    const countAfterReopen = Number(
      (rwStore2.db.prepare("SELECT COUNT(*) AS c FROM memory_fts").get() as { c: number }).c,
    );
    assert.equal(countAfterReopen, 5);
    const storage2 = new StorageService(rwStore2, artifacts);
    const afterBackfillSearch = storage2.searchMemory(campId, {
      query: "/api/v1/admin?id=1",
      scope: "tool_traces",
      exclude_run_id: claimB.run_id,
    });
    assert.equal(afterBackfillSearch.total_returned, 1);
    assert.equal(afterBackfillSearch.items[0]!.run_id, claimA.run_id);
    storage2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WP5-1b: search_memory tool is exposed to decide & execute (respecting legacy tool_allowlist) and works end-to-end", async () => {
  const dir = makeTempDir("wp5-tool-");
  try {
    let seenPeerSearch: Record<string, unknown> | null = null;
    const chooseDecide: TurnChooser = (ctx) => {
      const results = toolResultsFrom(ctx.messages);
      if (results.some((r) => r.name === "propose_plan")) {
        return { type: "tool_calls", calls: [{ name: "finish_decision", arguments: { summary: "planned" } }] };
      }
      const payload = parseUserPayload(ctx.messages);
      const steps = ((payload.graph as { steps?: unknown[] } | undefined)?.steps ?? []) as unknown[];
      if (steps.length === 0) {
        return {
          type: "tool_calls",
          calls: [
            {
              name: "propose_plan",
              arguments: {
                operations: [
                  {
                    op: "propose_step",
                    question: "Search peer traces for /api/v1/admin?id=1",
                    kind: "explore",
                    methodFamily: "http-probe",
                  },
                ],
              },
            },
          ],
        };
      }
      return {
        type: "tool_calls",
        calls: [{ name: "propose_plan", arguments: { operations: [], no_change_reason: "done" } }],
      };
    };

    const chooseExecute: TurnChooser = (ctx) => {
      const results = toolResultsFrom(ctx.messages);
      const searchRes = results.find((r) => r.name === "search_memory");
      if (!searchRes) {
        return {
          type: "tool_calls",
          calls: [
            {
              name: "search_memory",
              arguments: {
                query: "/api/v1/admin?id=1",
                scope: "tool_traces",
                exclude_current_run: true,
              },
            },
          ],
        };
      }
      seenPeerSearch = JSON.parse(searchRes.text) as Record<string, unknown>;
      const obsRes = results.find((r) => r.name === "submit_observation");
      if (!obsRes) {
        return {
          type: "tool_calls",
          calls: [
            {
              name: "submit_observation",
              arguments: { subject: "peer_hit", body: { found: seenPeerSearch.total_returned } },
            },
          ],
        };
      }
      const obsId = (JSON.parse(obsRes.text) as { canonical_ids: { observation_id: string } }).canonical_ids.observation_id;
      return {
        type: "tool_calls",
        calls: [
          {
            name: "finish_step",
            arguments: { disposition: "resolved", summary: "searched peer trace", evidence_refs: [obsId] },
          },
        ],
      };
    };

    const engine = openEngine(dir, { chooseDecide, chooseExecute, silent: true, maxCycles: 12, pollWaitMs: 50 });
    try {
      const campId = "camp_search_tool";
      engine.createCampaign(makeSpec(campId));
      // Seed a peer worker run + raw trace in the campaign.
      const ctrl = engine.storage.acquireControllerLock(campId, "peer-seed", 60_000);
      const peerDecide = engine.storage.claimDecide(campId, { campaign_id: campId, owner: "peer-seed", generation: ctrl.generation }, 60_000);
      assert.ok(peerDecide);
      engine.storage.recordObservation({
        campaign_id: campId,
        producer_id: peerDecide.run_id,
        submission_id: "peer-raw-1",
        run_id: peerDecide.run_id,
        attempt_id: peerDecide.run_id,
        subject: "tool_raw:kali_run",
        body: { preview: "GET /api/v1/admin?id=1 -> Set-Cookie: admin_hint=42" },
        artifact_refs: [],
        conditions: {},
        env_rev: "env-1",
        skip_progress: true,
        request_review: false,
        authority: { source: "system", producer: "test", reason: "peer_trace" },
      });
      engine.storage.finishRun(
        campId,
        peerDecide.run_id,
        {
          run_id: peerDecide.run_id,
          step_id: null,
          mode: "decide",
          reason: "resolved",
          summary: "peer done",
          observation_ids: [],
          fact_ids: [],
          finding_ids: [],
          blocked_on: null,
          reopen_rule: null,
          finish_requested: true,
          protocol_error: null,
        },
        { fence: peerDecide.fence, controller_generation: peerDecide.controller_generation },
      );
      engine.storage.releaseControllerLock(campId, "peer-seed", ctrl.generation);

      // Verify legacy non-empty tool_allowlist does NOT inject search_memory.
      const campLegacy = "camp_legacy_allow";
      engine.createCampaign(makeSpec(campLegacy, { tool_allowlist: ["graph_query", "propose_plan", "finish_decision"] }));
      const legacyLease: RunLease = {
        run_id: "run_legacy_chk",
        campaign_id: campLegacy,
        step_id: null,
        mode: "decide",
        kind: "decide",
        attempt_no: 1,
        fence: 1,
        cancel_epoch: 0,
        deadline_ms: Date.now() + 60_000,
        lease_owner: "test",
        controller_generation: 1,
        continuation_of: null,
      };
      const legacyPack = buildContextPack(engine.storage, legacyLease);
      assert.ok(!legacyPack.tool_names.includes("search_memory"));

      await engine.start(campId);
      assert.ok(seenPeerSearch);
      const peerSearch = seenPeerSearch as {
        total_returned: number;
        items: Array<{ entity_id: string; entity_kind: string; run_id: string; preview: string }>;
      };
      assert.equal(peerSearch.total_returned, 1);
      const items = peerSearch.items;
      assert.equal(items[0]!.entity_kind, "tool_trace");
      assert.equal(items[0]!.run_id, peerDecide.run_id);
      assert.ok(items[0]!.preview.includes("admin_hint=42"));
    } finally {
      engine.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WP5-2: planner_notes persists across Decide runs via propose_plan & finish_decision without shadowing checkpoints", async () => {
  const dir = makeTempDir("wp5-notes-");
  try {
    const seenPlannerNotesInDecide: Array<unknown> = [];
    const seenPlannerNotesKeyInDecide: boolean[] = [];
    let decideTurn = 0;

    const chooseDecide: TurnChooser = (ctx) => {
      const results = toolResultsFrom(ctx.messages);
      const payload = parseUserPayload(ctx.messages);
      if (results.length === 0) {
        decideTurn += 1;
        seenPlannerNotesKeyInDecide.push("planner_notes" in payload);
        seenPlannerNotesInDecide.push(payload.planner_notes);
      }

      if (decideTurn === 1) {
        if (!results.some((r) => r.name === "checkpoint")) {
          return {
            type: "tool_calls",
            calls: [{ name: "checkpoint", arguments: { note: "decide-regular-ckpt", next: "next-step" } }],
          };
        }
        if (!results.some((r) => r.name === "propose_plan")) {
          return {
            type: "tool_calls",
            calls: [
              {
                name: "propose_plan",
                arguments: {
                  operations: [
                    {
                      op: "propose_step",
                      question: "Step 1 probe auth",
                      kind: "explore",
                      methodFamily: "http-probe",
                    },
                  ],
                  planner_notes: "CHAIN v1: 1) probe /login 2) test JWT alg=none; ruled out: /robots.txt",
                },
              },
            ],
          };
        }
        return { type: "tool_calls", calls: [{ name: "finish_decision", arguments: { summary: "d1" } }] };
      }

      if (decideTurn === 2) {
        if (!results.some((r) => r.name === "propose_plan")) {
          return {
            type: "tool_calls",
            calls: [
              {
                name: "propose_plan",
                arguments: {
                  operations: [
                    {
                      op: "propose_step",
                      question: "Step 2 exploit JWT",
                      kind: "explore",
                      methodFamily: "authz",
                    },
                  ],
                },
              },
            ],
          };
        }
        return {
          type: "tool_calls",
          calls: [
            {
              name: "finish_decision",
              arguments: {
                summary: "d2",
                planner_notes: "CHAIN v2: JWT alg=none confirmed; next: hit /admin/flag",
              },
            },
          ],
        };
      }

      if (!results.some((r) => r.name === "propose_plan")) {
        return {
          type: "tool_calls",
          calls: [{ name: "propose_plan", arguments: { operations: [], no_change_reason: "done" } }],
        };
      }
      return { type: "tool_calls", calls: [{ name: "finish_decision", arguments: { summary: "d3" } }] };
    };

    const chooseExecute: TurnChooser = (ctx) => {
      const results = toolResultsFrom(ctx.messages);
      const payload = parseUserPayload(ctx.messages);
      assert.equal("planner_notes" in payload, false, "execute context must not carry planner_notes");
      const obsRes = results.find((r) => r.name === "submit_observation");
      if (!obsRes) {
        return {
          type: "tool_calls",
          calls: [{ name: "submit_observation", arguments: { subject: "probe", body: { ok: true } } }],
        };
      }
      const obsId = (JSON.parse(obsRes.text) as { canonical_ids: { observation_id: string } }).canonical_ids.observation_id;
      return {
        type: "tool_calls",
        calls: [
          {
            name: "finish_step",
            arguments: { disposition: "resolved", summary: "done", evidence_refs: [obsId] },
          },
        ],
      };
    };

    const engine = openEngine(dir, { chooseDecide, chooseExecute, silent: true, maxCycles: 20, pollWaitMs: 50 });
    try {
      const campId = "camp_planner_notes";
      engine.createCampaign(makeSpec(campId));
      await engine.start(campId);

      assert.ok(seenPlannerNotesInDecide.length >= 3);
      // First Decide has NO planner_notes key at all.
      assert.equal(seenPlannerNotesKeyInDecide[0], false);
      assert.equal(seenPlannerNotesInDecide[0], undefined);
      // Second Decide sees notes written via propose_plan in Decide 1.
      assert.equal(seenPlannerNotesKeyInDecide[1], true);
      assert.equal(seenPlannerNotesInDecide[1], "CHAIN v1: 1) probe /login 2) test JWT alg=none; ruled out: /robots.txt");
      // Third Decide sees updated notes written via finish_decision in Decide 2.
      assert.equal(seenPlannerNotesKeyInDecide[2], true);
      assert.equal(seenPlannerNotesInDecide[2], "CHAIN v2: JWT alg=none confirmed; next: hit /admin/flag");

      // Verify regular checkpoint in Decide run 1 was NOT shadowed by planner_notes row.
      const decideRun1 = engine.storage.store.db
        .prepare("SELECT id FROM task_runs WHERE campaign_id = ? AND mode = 'decide' ORDER BY rowid ASC LIMIT 1")
        .get(campId) as { id: string };
      const ckpt = engine.storage.latestCheckpoint(campId, { runId: decideRun1.id });
      assert.ok(ckpt);
      assert.equal(ckpt.note, "decide-regular-ckpt");
    } finally {
      engine.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WP5-3: bootstrap_first seeds an initial ready recon step and skips cycle-0 Decide", async () => {
  const dir = makeTempDir("wp5-bootstrap-");
  try {
    const runOrder: string[] = [];
    let firstDecideSawBootstrapObs = false;

    const chooseDecide: TurnChooser = (ctx) => {
      const results = toolResultsFrom(ctx.messages);
      const payload = parseUserPayload(ctx.messages);
      if (results.length === 0) {
        runOrder.push("decide");
        const obs = ((payload.graph as { observations?: Array<{ subject?: string }> } | undefined)?.observations ?? []);
        if (obs.some((o) => o.subject === "bootstrap_banner")) {
          firstDecideSawBootstrapObs = true;
        }
      }
      if (!results.some((r) => r.name === "propose_plan")) {
        return {
          type: "tool_calls",
          calls: [{ name: "propose_plan", arguments: { operations: [], no_change_reason: "bootstrap solved it" } }],
        };
      }
      return { type: "tool_calls", calls: [{ name: "finish_decision", arguments: { summary: "reviewed bootstrap" } }] };
    };

    const chooseExecute: TurnChooser = (ctx) => {
      const results = toolResultsFrom(ctx.messages);
      if (results.length === 0) {
        runOrder.push("execute");
      }
      const obsRes = results.find((r) => r.name === "submit_observation");
      if (!obsRes) {
        return {
          type: "tool_calls",
          calls: [
            {
              name: "submit_observation",
              arguments: { subject: "bootstrap_banner", body: { server: "nginx/1.25", flag_hint: "ready" } },
            },
          ],
        };
      }
      const obsId = (JSON.parse(obsRes.text) as { canonical_ids: { observation_id: string } }).canonical_ids.observation_id;
      const factRes = results.find((r) => r.name === "submit_fact");
      if (!factRes) {
        return {
          type: "tool_calls",
          calls: [
            {
              name: "submit_fact",
              arguments: {
                fact_key: "flag_recovered",
                proposition: "FLAG{bootstrap_fast_lane}",
                support_refs: [obsId],
              },
            },
          ],
        };
      }
      return {
        type: "tool_calls",
        calls: [
          {
            name: "finish_step",
            arguments: { disposition: "resolved", summary: "bootstrap recon done", evidence_refs: [obsId] },
          },
        ],
      };
    };

    const engine = openEngine(dir, { chooseDecide, chooseExecute, silent: true, maxCycles: 12, pollWaitMs: 50 });
    try {
      const campId = "camp_bootstrap";
      engine.createCampaign(makeSpec(campId, { execution_policy: { bootstrap_first: true } }));

      const seededSteps = engine.storage.list("steps", campId);
      assert.equal(seededSteps.length, 1);
      assert.equal(seededSteps[0]!.status, "ready");
      assert.equal(seededSteps[0]!.kind, "explore");
      assert.equal(seededSteps[0]!.method_family, "http-probe");
      assert.equal(seededSteps[0]!.fingerprint, `bootstrap:${campId}`);

      await engine.start(campId);

      assert.equal(runOrder[0], "execute", "bootstrap_first must execute bootstrap step on cycle 0 before Decide");
      assert.equal(runOrder[1], "decide", "Decide should run after bootstrap step completes");
      assert.equal(firstDecideSawBootstrapObs, true, "First Decide must see bootstrap observations");
      assert.equal(engine.storage.getCampaign(campId).state, "completed");

      // Control: legacy spec without bootstrap_first runs Decide first on cycle 0.
      const legacyOrder: string[] = [];
      const engineLegacy = openEngine(
        join(dir, "legacy"),
        {
          chooseDecide: (ctx) => {
            const results = toolResultsFrom(ctx.messages);
            if (results.length === 0) legacyOrder.push("decide");
            if (!results.some((r) => r.name === "propose_plan")) {
              return { type: "tool_calls", calls: [{ name: "propose_plan", arguments: { operations: [], no_change_reason: "empty" } }] };
            }
            return { type: "tool_calls", calls: [{ name: "finish_decision", arguments: { summary: "done" } }] };
          },
          chooseExecute: () => ({ type: "tool_calls", calls: [] }),
          silent: true,
          maxCycles: 6,
          pollWaitMs: 50,
        },
      );
      try {
        engineLegacy.createCampaign(makeSpec("camp_no_bootstrap"));
        assert.equal(engineLegacy.storage.list("steps", "camp_no_bootstrap").length, 0);
        await engineLegacy.start("camp_no_bootstrap");
        assert.equal(legacyOrder[0], "decide");
      } finally {
        engineLegacy.close();
      }
    } finally {
      engine.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WP5-4: concurrent_decide allows Decide & slot refill while a slow Execute worker is still in flight", async () => {
  const dir = makeTempDir("wp5-concurrent-decide-");
  try {
    // Part A: Storage-level claimDecide & claimNextStep invariants.
    const store = new Store(join(dir, "storage-only.db"));
    const storage = new StorageService(store, new ArtifactStore(join(dir, "storage-arts")));
    const cConcurrent = "camp_cd_storage";
    const cLegacy = "camp_legacy_storage";
    storage.createCampaign(makeSpec(cConcurrent, { execution_policy: { max_execute_workers: 2, concurrent_decide: true } }));
    storage.createCampaign(makeSpec(cLegacy, { execution_policy: { max_execute_workers: 2 } }));
    for (const cid of [cConcurrent, cLegacy]) {
      const root = store.db.prepare("SELECT id FROM goals WHERE campaign_id = ? AND is_root = 1").get(cid) as { id: string };
      for (const n of [1, 2]) {
        storage.proposeStepDirect({
          campaign_id: cid,
          producer_id: "seed",
          submission_id: `seed-${cid}-${n}`,
          question: `step ${n}`,
          kind: "explore",
          goal_refs: [root.id],
          preconditions: { op: "all", of: [] },
          method_family: "http-probe",
          expected_observations: [],
          completion_criteria: "observe",
          fingerprint: `fp-${cid}-${n}`,
          reopen_rule: { kind: "never" },
          request_review: false,
          authority: { source: "system", producer: "test", reason: "seed" },
        });
      }
    }
    const lockC = storage.acquireControllerLock(cConcurrent, "ctrl", 60_000);
    const ctrlC = { campaign_id: cConcurrent, owner: "ctrl", generation: lockC.generation };
    const exec1 = storage.claimNextStep(cConcurrent, ctrlC, 1, 60_000);
    assert.ok(exec1);
    const dec1 = storage.claimDecide(cConcurrent, ctrlC, 60_000);
    assert.ok(dec1, "concurrent_decide must allow claimDecide while Execute slot is occupied");
    const dec2 = storage.claimDecide(cConcurrent, ctrlC, 60_000);
    assert.equal(dec2, null, "concurrent_decide must still enforce at most 1 live Decide");
    const exec2 = storage.claimNextStep(cConcurrent, ctrlC, 1, 60_000);
    assert.ok(exec2, "concurrent_decide must allow refilling free Execute slot while Decide is live");

    const lockL = storage.acquireControllerLock(cLegacy, "ctrl", 60_000);
    const ctrlL = { campaign_id: cLegacy, owner: "ctrl", generation: lockL.generation };
    assert.ok(storage.claimNextStep(cLegacy, ctrlL, 1, 60_000));
    assert.equal(storage.claimDecide(cLegacy, ctrlL, 60_000), null, "legacy spec must block claimDecide while Execute is live");
    storage.close();

    // Part B: Full Engine.runLoop end-to-end overlap proof.
    let slowInFlight = false;
    let decideRanWhileSlowInFlight = false;
    let followupRanWhileSlowInFlight = false;
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });

    const chooseDecide: TurnChooser = (ctx) => {
      const results = toolResultsFrom(ctx.messages);
      const payload = parseUserPayload(ctx.messages);
      if (results.length === 0 && slowInFlight) {
        decideRanWhileSlowInFlight = true;
      }
      if (results.some((r) => r.name === "propose_plan")) {
        return { type: "tool_calls", calls: [{ name: "finish_decision", arguments: { summary: "decided" } }] };
      }
      const steps = ((payload.graph as { steps?: Array<{ question?: string }> } | undefined)?.steps ?? []);
      const obs = ((payload.graph as { observations?: Array<{ subject?: string }> } | undefined)?.observations ?? []);
      if (steps.length === 0) {
        return {
          type: "tool_calls",
          calls: [
            {
              name: "propose_plan",
              arguments: {
                operations: [
                  { op: "propose_step", question: "SLOW_STEP", kind: "explore", methodFamily: "http-probe" },
                  { op: "propose_step", question: "FAST_STEP", kind: "explore", methodFamily: "http-probe" },
                ],
              },
            },
          ],
        };
      }
      const hasFastObs = obs.some((o) => o.subject === "fast_done");
      const hasFollowup = steps.some((s) => s.question === "FOLLOWUP_STEP");
      if (hasFastObs && !hasFollowup) {
        return {
          type: "tool_calls",
          calls: [
            {
              name: "propose_plan",
              arguments: {
                operations: [
                  { op: "propose_step", question: "FOLLOWUP_STEP", kind: "explore", methodFamily: "http-probe" },
                ],
              },
            },
          ],
        };
      }
      return {
        type: "tool_calls",
        calls: [{ name: "propose_plan", arguments: { operations: [], no_change_reason: "no_more_steps" } }],
      };
    };

    const chooseExecute: TurnChooser = (ctx) => {
      const results = toolResultsFrom(ctx.messages);
      const payload = parseUserPayload(ctx.messages);
      const step = (payload.current_step as { question?: string } | undefined)?.question ?? "";

      if (step === "FOLLOWUP_STEP" && results.length === 0 && slowInFlight) {
        followupRanWhileSlowInFlight = true;
      }

      const obsRes = results.find((r) => r.name === "submit_observation");
      if (!obsRes) {
        const subject = step === "FAST_STEP" ? "fast_done" : step === "FOLLOWUP_STEP" ? "followup_done" : "slow_done";
        return {
          type: "tool_calls",
          calls: [{ name: "submit_observation", arguments: { subject, body: { step } } }],
        };
      }
      const obsId = (JSON.parse(obsRes.text) as { canonical_ids: { observation_id: string } }).canonical_ids.observation_id;
      if (step === "FOLLOWUP_STEP" && !results.some((r) => r.name === "submit_fact")) {
        return {
          type: "tool_calls",
          calls: [
            {
              name: "submit_fact",
              arguments: { fact_key: "flag_recovered", proposition: "FLAG{concurrent_decide}", support_refs: [obsId] },
            },
          ],
        };
      }
      return {
        type: "tool_calls",
        calls: [
          {
            name: "finish_step",
            arguments: { disposition: "resolved", summary: `${step} finished`, evidence_refs: [obsId] },
          },
        ],
      };
    };

    const engine = openEngine(
      join(dir, "eng"),
      { chooseDecide, chooseExecute, silent: true, maxCycles: 30, pollWaitMs: 50 },
      { "max-concurrent-execute": "2" },
    );
    try {
      const campId = "camp_cd_e2e";
      engine.createCampaign(
        makeSpec(campId, {
          execution_policy: { max_execute_workers: 2, concurrent_decide: true },
        }),
      );

      // Pause only SLOW_STEP inside runWorker until FOLLOWUP_STEP has executed,
      // deterministically keeping SLOW_STEP's real lease and SQLite run active.
      const origRunWorker = engine.runWorker.bind(engine);
      engine.runWorker = async (lease: RunLease) => {
        const stepRow = lease.step_id
          ? (engine.storage.store.db.prepare("SELECT question FROM steps WHERE id = ?").get(lease.step_id) as
              | { question: string }
              | undefined)
          : undefined;
        if (stepRow?.question === "SLOW_STEP") {
          slowInFlight = true;
          try {
            await slowGate;
            return await origRunWorker(lease);
          } finally {
            slowInFlight = false;
          }
        }
        const out = await origRunWorker(lease);
        if (stepRow?.question === "FOLLOWUP_STEP") {
          releaseSlow();
        }
        return out;
      };

      await engine.start(campId);

      assert.equal(decideRanWhileSlowInFlight, true, "Decide must run while SLOW_STEP is still in flight");
      assert.equal(
        followupRanWhileSlowInFlight,
        true,
        "FOLLOWUP_STEP proposed by concurrent Decide must refill slot 2 while SLOW_STEP is still in flight",
      );
      assert.equal(engine.storage.getCampaign(campId).state, "completed");
    } finally {
      releaseSlow();
      engine.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WP5-5: slow concurrent_decide (120ms Decide, 40ms poll) retries empty reviews to plateau cleanly", async () => {
  const dir = makeTempDir("wp5-slow-decide-plateau-");
  try {
    let decideCount = 0;
    const chooseDecide: TurnChooser = (ctx) => {
      const results = toolResultsFrom(ctx.messages);
      if (results.length === 0) decideCount += 1;
      if (!results.some((r) => r.name === "propose_plan")) {
        return {
          type: "tool_calls",
          calls: [{ name: "propose_plan", arguments: { operations: [], no_change_reason: "still_empty" } }],
        };
      }
      return { type: "tool_calls", calls: [{ name: "finish_decision", arguments: { summary: "empty_review" } }] };
    };

    const engine = openEngine(dir, {
      chooseDecide,
      chooseExecute: () => ({ type: "tool_calls", calls: [] }),
      silent: true,
      maxCycles: 30,
      pollWaitMs: 40,
    });
    try {
      const campId = "camp_slow_cd_plateau";
      engine.createCampaign(
        makeSpec(campId, {
          execution_policy: { max_execute_workers: 2, concurrent_decide: true },
          stop_policy: { max_empty_reviews_per_progress_epoch: 2, decide_debounce_ms: 0 },
        }),
      );

      const origRunWorker = engine.runWorker.bind(engine);
      engine.runWorker = async (lease: RunLease) => {
        if (lease.mode === "decide") {
          await new Promise((r) => setTimeout(r, 120));
        }
        return await origRunWorker(lease);
      };

      await engine.start(campId);

      const camp = engine.storage.getCampaign(campId);
      assert.equal(camp.state, "plateau", "slow concurrent_decide must reach plateau instead of breaking at empty_reviews=1");
      assert.equal(camp.empty_reviews, 2);
      assert.equal(decideCount, 2);
    } finally {
      engine.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WP5-6: validateCampaignSpec preserves bootstrap_first and concurrent_decide and rejects non-booleans", () => {
  const both = validateCampaignSpec(
    makeSpec("camp_spec_both", {
      execution_policy: { max_execute_workers: 2, bootstrap_first: true, concurrent_decide: true },
    }),
  );
  assert.deepEqual(both.execution_policy, {
    max_execute_workers: 2,
    bootstrap_first: true,
    concurrent_decide: true,
  });

  const flagsOnly = validateCampaignSpec(
    makeSpec("camp_spec_flags_only", {
      execution_policy: { bootstrap_first: false, concurrent_decide: true },
    }),
  );
  assert.deepEqual(flagsOnly.execution_policy, {
    bootstrap_first: false,
    concurrent_decide: true,
  });

  const badBootstrap = {
    ...makeSpec("camp_bad_bootstrap"),
    execution_policy: { bootstrap_first: "true" },
  };
  assert.throws(
    () => validateCampaignSpec(badBootstrap),
    (err: unknown) => err instanceof DomainError && err.code === "invalid_execution_policy",
  );

  const badConcurrent = {
    ...makeSpec("camp_bad_concurrent"),
    execution_policy: { concurrent_decide: 1 },
  };
  assert.throws(
    () => validateCampaignSpec(badConcurrent),
    (err: unknown) => err instanceof DomainError && err.code === "invalid_execution_policy",
  );

  const nullFlag = {
    ...makeSpec("camp_null_flag"),
    execution_policy: { concurrent_decide: null },
  };
  assert.throws(
    () => validateCampaignSpec(nullFlag),
    (err: unknown) => err instanceof DomainError && err.code === "invalid_execution_policy",
  );
});

test("WP5-7: evicted controller does not write failDecision and runLoop settles activeDecide before exit", async () => {
  const dir = makeTempDir("wp5-evict-decide-");
  try {
    let decideSettled = false;
    const engine = openEngine(dir, {
      chooseDecide: () => ({ type: "tool_calls", calls: [] }),
      chooseExecute: () => ({ type: "tool_calls", calls: [] }),
      silent: true,
      maxCycles: 20,
      pollWaitMs: 40,
    });
    try {
      const campId = "camp_evict_decide";
      engine.createCampaign(
        makeSpec(campId, {
          execution_policy: { max_execute_workers: 2, concurrent_decide: true },
        }),
      );

      engine.runWorker = async (lease: RunLease) => {
        if (lease.mode === "decide") {
          // Simulate another controller stealing the lock while Decide is in flight.
          engine.storage.store.db
            .prepare("UPDATE controller_locks SET owner = ?, generation = generation + 1, lease_until = ? WHERE campaign_id = ?")
            .run("other-controller", Date.now() + 60_000, campId);
          await new Promise((r) => setTimeout(r, 90));
          decideSettled = true;
          throw new Error("boom_after_eviction");
        }
        throw new Error("unexpected execute");
      };

      await engine.start(campId);
      assert.equal(decideSettled, true, "runLoop must await in-flight activeDecide settlement before returning");

      const failedDecisions = engine.storage.store.db
        .prepare("SELECT reason FROM decision_runs WHERE campaign_id = ? AND committed = 0")
        .all(campId) as Array<{ reason: string }>;
      assert.equal(
        failedDecisions.length,
        0,
        "evicted controller must not insert failDecision rows after losing controller_locks ownership",
      );
    } finally {
      engine.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
