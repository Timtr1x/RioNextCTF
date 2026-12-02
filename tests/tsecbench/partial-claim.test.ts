import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { makeRuntimeConfig } from "../../src/contracts/config.ts";
import { Engine } from "../../src/controller/engine.ts";
import type { TaskOutcome } from "../../src/domain/types.ts";
import { loadDemoSpec } from "../../src/eval/helpers.ts";

function decideOutcome(runId: string, factId: string): TaskOutcome {
  return {
    run_id: runId,
    step_id: null,
    mode: "decide",
    reason: "resolved",
    summary: "submitted a flag candidate",
    observation_ids: [],
    fact_ids: [factId],
    finding_ids: [],
    blocked_on: null,
    reopen_rule: null,
    finish_requested: true,
    protocol_error: null,
  };
}

test("partial goal acceptance resumes the campaign without satisfying the root goal", () => {
  const dir = mkdtempSync(join(tmpdir(), "rn-tsec-partial-"));
  const campaignId = "tsec-partial-claim";
  const engine = new Engine(makeRuntimeConfig(dir), { silent: true, maxCycles: 1 });
  try {
    const spec = loadDemoSpec(campaignId);
    spec.root_goal = { ...spec.root_goal, success_predicate_ref: "flag_recovered" };
    engine.createCampaign(spec);
    engine.storage.setCampaignState(campaignId, "active", { kind: "user", id: "test" });

    const run = engine.storage.claimDecideAsOwner(campaignId, "test")!;
    const observation = engine.storage.recordObservation({
      campaign_id: campaignId,
      producer_id: "test",
      submission_id: "observation-first",
      run_id: run.run_id,
      attempt_id: run.run_id,
      subject: "flag evidence",
      body: { flag: "flag{first}" },
      artifact_refs: [],
      conditions: {},
      env_rev: "env-1",
    });
    const submitted = engine.storage.submitFact({
      campaign_id: campaignId,
      producer_id: "test",
      submission_id: "fact-first",
      run_id: run.run_id,
      proposition: "flag{first}",
      fact_key: "flag_recovered",
      support_refs: [observation.canonical_ids.observation_id!],
      conditions: {},
    });
    const firstFactId = submitted.canonical_ids.fact_id!;
    assert.equal(submitted.extra?.submit_status, "pending_verification");
    assert.equal(engine.storage.pendingGoalClaim(campaignId)?.id, firstFactId);
    engine.storage.finishRun(campaignId, run.run_id, decideOutcome(run.run_id, firstFactId));
    engine.storage.releaseControllerLock(campaignId, "test", run.controller_generation);
    engine.storage.persistPause(campaignId, { kind: "controller", id: "test" }, "awaiting_verify");

    const partial = engine.storage.acceptPartialGoalClaim(
      campaignId,
      "TSecBench progress 1/2; continue with a different flag.",
      { kind: "controller", id: "tsecbench-test" },
      firstFactId,
    );

    assert.equal(partial.proposition, "flag{first}");
    assert.equal(engine.storage.getCampaign(campaignId).state, "active");
    assert.equal(engine.storage.pendingGoalClaim(campaignId), null);
    const firstFact = engine.storage.list("facts", campaignId).find((fact) => fact.id === firstFactId)!;
    assert.equal(firstFact.proposition, "flag{first}");
    assert.equal(firstFact.fact_key, "flag_recovered_partial");
    assert.equal(firstFact.epistemic_status, "accepted");
    assert.equal(firstFact.source_grade, "verified");
    assert.equal(firstFact.validity, "current");
    assert.equal(engine.snapshot(campaignId).root_goal_satisfied, false);
    assert.notEqual(engine.storage.getCampaign(campaignId).state, "completed");

    const finalFact = engine.storage.submitFact({
      campaign_id: campaignId,
      producer_id: "test",
      submission_id: "fact-final",
      run_id: run.run_id,
      proposition: "flag{final}",
      fact_key: "flag_recovered",
      support_refs: [observation.canonical_ids.observation_id!],
      conditions: {},
    });
    const finalFactId = finalFact.canonical_ids.fact_id!;
    assert.equal(engine.storage.pendingGoalClaim(campaignId)?.id, finalFactId);
    const verdict = engine.verifyGoal(campaignId, { accept: true, factId: finalFactId });
    assert.equal(verdict.state, "completed");
    const preservedPartial = engine.storage.list("facts", campaignId).find((fact) => fact.id === firstFactId)!;
    assert.equal(preservedPartial.fact_key, "flag_recovered_partial");
    assert.equal(preservedPartial.epistemic_status, "accepted");
    assert.equal(preservedPartial.source_grade, "verified");
  } finally {
    engine.close();
  }
});
