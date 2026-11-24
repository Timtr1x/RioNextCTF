/**
 * EN08: the real Web entry (POST /api/campaigns + POST /start + EngineHost)
 * runs a task with workers=2 and host limit 2, and two execute fragments
 * genuinely overlap at the provider. This is an entry-level proof, not a bare
 * `new Engine(config=2)`.
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ProviderCatalog } from "../../src/provider/catalog.ts";
import { loadDemoSpec } from "../../src/eval/helpers.ts";
import { startUiServer, type UiServer } from "../../src/web/server.ts";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "rn-web-overlap-"));
}

interface ControlledProvider {
  port: number;
  executeMax: number;
  executeCalls: number;
  close(): Promise<void>;
}

/**
 * Executes answer only after TWO execute requests are in flight. A serialized
 * engine would stall the first request until the 3s fallback, yielding
 * executeMax=1 and a failed assertion.
 */
function startControlledProvider(): Promise<ControlledProvider> {
  let executeInFlight = 0;
  let executeMax = 0;
  let executeCalls = 0;
  let release: (() => void) | null = null;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fallback = setTimeout(() => release?.(), 3_000);
  fallback.unref?.();
  const state = {
    port: 0,
    get executeMax(): number {
      return executeMax;
    },
    get executeCalls(): number {
      return executeCalls;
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
                  id: `call_finish_${executeCalls}`,
                  type: "function",
                  function: { name: "finish_step", arguments: JSON.stringify({ disposition: "resolved", summary: "overlapped" }) },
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
    req.on("end", async () => {
      let body: { tools?: Array<{ function?: { name?: string } }> } = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as typeof body;
      } catch {
        body = {};
      }
      const names = (body.tools ?? []).map((t) => t.function?.name ?? "");
      const execute = names.includes("finish_step");
      if (!execute) {
        respond(res, false);
        return;
      }
      executeCalls += 1;
      executeInFlight += 1;
      executeMax = Math.max(executeMax, executeInFlight);
      if (executeInFlight >= 2) release?.();
      await gate;
      executeInFlight -= 1;
      respond(res, true);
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

test("EN08: Web entry runs workers=2 with host limit 2 and execute fragments overlap", async (t) => {
  const dir = tmp();
  writeFileSync(join(dir, "runtime.json"), JSON.stringify({ max_concurrent_execute: 2, max_inflight_model_calls: 2 }));
  const provider = await startControlledProvider();
  const catalog = new ProviderCatalog(dir);
  const prv = catalog.addProvider({
    display_name: "controlled",
    protocol: "OPENAI_CHAT_COMPLETIONS",
    base_url: `http://127.0.0.1:${provider.port}/v1/chat/completions`,
    api_key: "sk-controlled",
  });
  const model = catalog.addModel({ provider_id: prv.id, name: "controlled-model" });
  catalog.assignSlot("solver", model.id);

  const ui: UiServer = await startUiServer({ dataDir: dir, port: 0, serveStatic: false, maxCycles: 24 });
  t.after(async () => {
    await ui.close();
    await provider.close();
  });

  const api = async (path: string, init?: { method?: string; body?: unknown }) => {
    const res = await fetch(`${ui.url}${path}`, {
      method: init?.method ?? (init?.body !== undefined ? "POST" : "GET"),
      headers: init?.body !== undefined ? { "content-type": "application/json" } : {},
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
    return { status: res.status, body: parsed as Record<string, unknown> };
  };

  const id = "camp_web_overlap";
  const spec = loadDemoSpec(id);
  const created = await api("/api/campaigns", { body: { spec, workers: 2 } });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.id, id);

  const engine = ui.host.control;
  const cap = engine.status(id).execution_capacity as { requested_workers: number; effective_workers: number; runtime_limit_per_campaign: number };
  assert.equal(cap.requested_workers, 2);
  assert.equal(cap.runtime_limit_per_campaign, 2);
  assert.equal(cap.effective_workers, 2);
  engine.storage.setCampaignState(id, "active", { kind: "user", id: "t" });
  const root = String(engine.storage.list("goals", id)[0]!.id);
  for (let i = 0; i < 2; i += 1) {
    engine.storage.proposeStepDirect({
      campaign_id: id,
      producer_id: "t",
      submission_id: `overlap-${i}`,
      question: `independent fragment ${i}`,
      kind: "explore",
      goal_refs: [root],
      preconditions: { op: "all", of: [] },
      method_family: "generic",
      expected_observations: [],
      completion_criteria: "none",
      fingerprint: `web-overlap-fp-${i}`,
      reopen_rule: { kind: "never" },
    });
  }

  const started = await api(`/api/campaigns/${id}/start`, { method: "POST" });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const run = ui.host.running(id);
  assert.ok(run, "the web host owns a live run entry");

  const deadline = Date.now() + 10_000;
  for (;;) {
    if (provider.executeMax >= 2) break;
    if (Date.now() > deadline) {
      throw new Error(`execute fragments did not overlap (max=${provider.executeMax}, calls=${provider.executeCalls})`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(provider.executeMax, 2, "both execute providers were in flight at once");
  assert.ok(provider.executeCalls >= 2);

  await api(`/api/campaigns/${id}/cancel`, { method: "POST" });
  await run.promise;
});
