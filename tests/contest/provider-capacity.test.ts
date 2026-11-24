/**
 * EN07: with a non-default provider limit of 1, a contest factory running two
 * slots with two workers each keeps the real provider in-flight count at most
 * 1. The check is against a controlled HTTP provider, not the config object.
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ContestQuestion } from "../../src/contest/api.ts";
import { EngineRunnerFactory } from "../../src/contest/runner.ts";
import { ProviderCatalog } from "../../src/provider/catalog.ts";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "rn-contest-cap-"));
}

function question(question_id: string): ContestQuestion {
  return {
    question_id,
    title: `question ${question_id}`,
    category: "misc",
    description: "analyze the brief",
    score: 100,
    real_score: 100,
    solved_number: 0,
    is_solved: false,
    interactive: false,
    file_url: null,
    attributes: [],
    capabilities: [],
    connection: null,
    raw: {},
  };
}

interface DelayedProvider {
  port: number;
  total: number;
  maxInFlight: number;
  close(): Promise<void>;
}

function startDelayedProvider(delayMs = 60): Promise<DelayedProvider> {
  let inFlight = 0;
  let maxInFlight = 0;
  let total = 0;
  const state = {
    port: 0,
    get total(): number {
      return total;
    },
    get maxInFlight(): number {
      return maxInFlight;
    },
    close: async (): Promise<void> => {},
  };
  const respond = (res: import("node:http").ServerResponse, execute: boolean): void => {
    res.writeHead(200, { "content-type": "application/json" });
    if (!execute) {
      res.end(
        JSON.stringify({
          id: "chatcmpl-decide",
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: "no plan changes" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
        }),
      );
      return;
    }
    res.end(
      JSON.stringify({
        id: "chatcmpl-exec",
        object: "chat.completion",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: `call_finish_${total}`,
                  type: "function",
                  function: { name: "finish_step", arguments: JSON.stringify({ disposition: "resolved", summary: "done" }) },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 },
      }),
    );
  };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      let names: string[] = [];
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { tools?: Array<{ function?: { name?: string } }> };
        names = (body.tools ?? []).map((t) => t.function?.name ?? "");
      } catch {
        names = [];
      }
      total += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      setTimeout(() => {
        inFlight -= 1;
        respond(res, names.includes("finish_step"));
      }, delayMs);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      state.port = port;
      state.close = () => new Promise((done) => server.close(() => done()));
      resolve(state);
    });
  });
}

test("EN07: two contest slots x two workers with limit=1 keep provider in-flight at 1", async () => {
  const dir = tmp();
  writeFileSync(join(dir, "runtime.json"), JSON.stringify({ max_concurrent_execute: 2, max_inflight_model_calls: 1 }));
  const provider = await startDelayedProvider(100);
  const catalog = new ProviderCatalog(dir);
  const prv = catalog.addProvider({
    display_name: "delayed",
    protocol: "OPENAI_CHAT_COMPLETIONS",
    base_url: `http://127.0.0.1:${provider.port}/v1/chat/completions`,
    api_key: "sk-delayed",
  });
  const model = catalog.addModel({ provider_id: prv.id, name: "delayed-model" });
  catalog.assignSlot("solver", model.id);

  const factory = new EngineRunnerFactory(dir, { workers: 2, maxCycles: 30, onLog: () => {} });
  const handles: Array<{ start(): Promise<void>; cancel(): void; close(): void; engine: { providerSemaphore: unknown } }> = [];
  try {
    assert.equal(factory.runtime.max_inflight_model_calls, 1, "non-default limit resolved once");
    assert.equal(factory.providerSemaphore().capacity, 1);
    const prepared = [await factory.prepare(question("qc1")), await factory.prepare(question("qc2"))];
    const control = factory.controlEngineGet();
    for (const prep of prepared) {
      control.storage.setCampaignState(prep.campaignId, "active", { kind: "user", id: "t" });
      const root = String(control.storage.list("goals", prep.campaignId)[0]!.id);
      for (let i = 0; i < 2; i += 1) {
        control.storage.proposeStepDirect({
          campaign_id: prep.campaignId,
          producer_id: "t",
          submission_id: `${prep.campaignId}-${i}`,
          question: `fragment ${i}`,
          kind: "explore",
          goal_refs: [root],
          preconditions: { op: "all", of: [] },
          method_family: "generic",
          expected_observations: [],
          completion_criteria: "none",
          fingerprint: `${prep.campaignId}-fp-${i}`,
          reopen_rule: { kind: "never" },
        });
      }
      const handle = factory.open(prep.campaignId) as unknown as {
        start(): Promise<void>;
        cancel(): void;
        close(): void;
        engine: { providerSemaphore: unknown };
      };
      assert.equal(handle.engine.providerSemaphore, factory.providerSemaphore(), "slot uses the shared limiter");
      handles.push(handle);
    }

    const starts = handles.map((h) => h.start().catch(() => {}));
    const deadline = Date.now() + 20_000;
    let queuedMax = 0;
    while (provider.total < 6) {
      queuedMax = Math.max(queuedMax, factory.providerSemaphore().queued);
      if (Date.now() > deadline) throw new Error(`provider saw only ${provider.total} calls`);
      await new Promise((r) => setTimeout(r, 25));
    }
    queuedMax = Math.max(queuedMax, factory.providerSemaphore().queued);
    assert.equal(provider.maxInFlight, 1, "two slots x two workers never exceed the shared provider cap");
    assert.ok(provider.total >= 6, "two decides and four execute fragments actually called the provider");
    // Both campaigns really used the provider; this is not a single-campaign
    // run observed through the factory's limiter.
    const perCampaign = control.storage.store.db
      .prepare("SELECT campaign_id, COUNT(*) AS c FROM invocations WHERE kind = 'model' GROUP BY campaign_id")
      .all() as { campaign_id: string; c: number }[];
    for (const prep of prepared) {
      const row = perCampaign.find((r) => String(r.campaign_id) === prep.campaignId);
      assert.ok(row && Number(row.c) >= 2, `campaign ${prep.campaignId} made ${row ? row.c : 0} model calls`);
    }
    assert.ok(queuedMax >= 1, `at least one call really waited in the shared queue (max queued=${queuedMax})`);
    for (const h of handles) h.cancel();
    await Promise.all(starts);
  } finally {
    for (const h of handles) {
      try {
        h.close();
      } catch {
        // already closed
      }
    }
    factory.dispose();
    await provider.close();
  }
});
