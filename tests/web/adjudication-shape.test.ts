/**
 * HTTP adjudication shape: basis-only and partial actuals must never become a
 * silent zero settlement, and `adjudicated:true` only follows a real commit.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadDemoSpec } from "../../src/eval/helpers.ts";
import { InvocationResolution } from "../../src/gateway/invocation-resolution.ts";
import { startUiServer } from "../../src/web/server.ts";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "rn-webadj-"));
}

test("web adjudication requires complete explicit actuals and reports real commits only", async (t) => {
  const dir = tmp();
  const ui = await startUiServer({ dataDir: dir, port: 0, serveStatic: false, maxCycles: 1 });
  t.after(async () => {
    await ui.close();
  });
  const engine = ui.host.control;
  engine.createCampaign(loadDemoSpec("web-adj"));
  engine.storage.setCampaignState("web-adj", "active", { kind: "user", id: "t" });
  const resolution = new InvocationResolution(engine.storage);
  const run = engine.storage.claimDecideAsOwner("web-adj", "ctrl")!;
  const inv = resolution.prepareAndReserve({
    id: "inv_web_adj",
    campaign_id: "web-adj",
    run_id: run.run_id,
    kind: "tool",
    purpose: "fx",
    fence: run.fence,
    cancel_epoch: 0,
    reserved_calls: 1,
    reserved_tokens: 100,
  });
  engine.storage.store.db.prepare("UPDATE invocations SET state = 'completed' WHERE id = ?").run(inv.id);

  const post = async (body: Record<string, unknown>) => {
    const res = await fetch(`${ui.url}/api/campaigns/web-adj/reconcile`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: JSON.parse(text) as Record<string, unknown> };
  };
  const errorCode = (body: Record<string, unknown>): string => {
    const error = body.error as { code?: string } | undefined;
    return String(error?.code ?? "");
  };
  const snap = (): { spent: number; reserved: number; phase: string } => {
    const account = engine.storage.store.db
      .prepare("SELECT spent_tokens, reserved_tokens FROM budget_accounts WHERE campaign_id = ?")
      .get("web-adj") as { spent_tokens: number; reserved_tokens: number };
    return {
      spent: Number(account.spent_tokens),
      reserved: Number(account.reserved_tokens),
      phase: String(engine.invocations.get(inv.id).budget_phase),
    };
  };

  const basisOnly = await post({
    invocation_id: inv.id,
    verdict: "confirmed_completed",
    note: "reviewed",
    basis: "provider log says completed",
  });
  assert.equal(basisOnly.status, 400, "basis-only cannot settle a terminal open budget");
  assert.equal(errorCode(basisOnly.body), "adjudication_actual_required");
  assert.deepEqual(snap(), { spent: 0, reserved: 100, phase: "reserved" });

  const partial = await post({
    invocation_id: inv.id,
    verdict: "confirmed_completed",
    note: "reviewed",
    basis: "provider log says completed",
    actual_tokens: 37,
  });
  assert.equal(partial.status, 400, "a partial actual is rejected, not padded with zeros");
  assert.equal(errorCode(partial.body), "adjudication_actual_invalid");
  assert.deepEqual(snap(), { spent: 0, reserved: 100, phase: "reserved" });

  const ok = await post({
    invocation_id: inv.id,
    verdict: "confirmed_completed",
    note: "reviewed",
    basis: "provider log says completed",
    actual_calls: 1,
    actual_tokens: 37,
    actual_cost_micro: 0,
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.adjudicated, true);
  assert.equal(ok.body.budget_action, "adjudicated");
  assert.deepEqual(snap(), { spent: 37, reserved: 0, phase: "settled" });

  // A refused legacy resolution returns 200 but must not claim adjudication.
  const inv2 = resolution.prepareAndReserve({
    id: "inv_web_amb",
    campaign_id: "web-adj",
    run_id: run.run_id,
    kind: "tool",
    purpose: "fx2",
    fence: run.fence,
    cancel_epoch: 0,
    reserved_calls: 1,
    reserved_tokens: 100,
  });
  engine.storage.store.db
    .prepare(
      `INSERT INTO budget_entries(id, campaign_id, idempotency_key, kind, amount, resource, created_at)
       VALUES ('web_amb_liability', 'web-adj', ?, 'liability', 1, 'mixed', ?)`,
    )
    .run(`liability:${inv2.id}`, new Date().toISOString());
  engine.storage.store.db
    .prepare("UPDATE budget_accounts SET liability_calls = 1, liability_tokens = 100 WHERE campaign_id = ?")
    .run("web-adj");
  engine.storage.store.db
    .prepare("UPDATE invocations SET state = 'completed', budget_phase = 'legacy_review' WHERE id = ?")
    .run(inv2.id);
  const refused = await post({
    invocation_id: inv2.id,
    verdict: "confirmed_completed",
    note: "reviewed",
    basis: "ambiguous buckets",
    actual_calls: 1,
    actual_tokens: 37,
    actual_cost_micro: 0,
  });
  assert.equal(refused.status, 200);
  assert.equal(refused.body.adjudicated, false);
  assert.equal(refused.body.budget_action, "legacy_review_ambiguous_buckets");
  assert.equal(String(engine.invocations.get(inv2.id).budget_phase), "legacy_review");
});
