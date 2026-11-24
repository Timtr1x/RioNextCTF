/**
 * EN01–EN06: the model call has one cancellation chain from the Engine/Worker
 * signal and caller signal through the campaign/call deadline into the
 * semaphore queue and the provider request. Cancellation before a grant or
 * before the send is provably never-sent; a sent transport still settles on
 * its real termination, with unknown usage charged at the reserve.
 */
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEventStream } from "@earendil-works/pi-ai";
import { makeRuntimeConfig } from "../../src/contracts/config.ts";
import { Engine } from "../../src/controller/engine.ts";
import { RunScope } from "../../src/controller/run-scope.ts";
import type { RunLease } from "../../src/domain/types.ts";
import { loadDemoSpec } from "../../src/eval/helpers.ts";
import { DispatchGate } from "../../src/gateway/dispatch.ts";
import { cancellationSignal } from "../../src/gateway/deadline.ts";
import { ModelGateway } from "../../src/gateway/gateways.ts";
import { InvocationBook } from "../../src/gateway/invocation.ts";
import { InvocationResolution } from "../../src/gateway/invocation-resolution.ts";
import { Semaphore } from "../../src/gateway/semaphore.ts";
import { ProviderCatalog } from "../../src/provider/catalog.ts";
import type { FetchFn } from "../../src/provider/client.ts";
import { createCataloguedProviderStream } from "../../src/provider/stream.ts";
import {
  EMPTY_USAGE,
  SCRIPTED_MODEL,
  createScriptedErrorStream,
  createTextStream,
} from "../../src/runtime/pi/scripted-stream.ts";
import { FileEffectAdapter } from "../../src/tools/effect-adapter.ts";

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

function boot(id: string): Engine {
  const e = new Engine(makeRuntimeConfig(mkdtempSync(join(tmpdir(), "rn-cancel-"))), { silent: true, maxCycles: 1 });
  e.createCampaign(loadDemoSpec(id));
  e.storage.setCampaignState(id, "active", { kind: "user", id: "t" });
  return e;
}

function leaseFor(run: { run_id: string; fence: number }, campaignId: string): RunLease {
  return {
    run_id: run.run_id,
    campaign_id: campaignId,
    step_id: null,
    mode: "decide",
    kind: "decide",
    attempt_no: 1,
    fence: run.fence,
    cancel_epoch: 0,
    deadline_ms: Date.now() + 60_000,
    lease_owner: "t",
    controller_generation: null,
    continuation_of: null,
  };
}

function okMessage(totalTokens: number, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    api: "openai-completions",
    provider: "scripted",
    model: "scripted",
    usage: { ...EMPTY_USAGE, totalTokens },
    stopReason,
    errorMessage: undefined,
    timestamp: Date.now(),
  } as unknown as AssistantMessage;
}

function controllableStream(): { stream: AssistantMessageEventStream; finish: (tokens?: number, stopReason?: AssistantMessage["stopReason"]) => void } {
  const stream = createAssistantMessageEventStream();
  return {
    stream,
    finish: (tokens = 5, stopReason: AssistantMessage["stopReason"] = "stop") =>
      stream.push({ type: "done", reason: stopReason === "aborted" ? "stop" : "stop", message: okMessage(tokens, stopReason) }),
  };
}

function ctx(): { systemPrompt: string; messages: { role: "user"; content: string; timestamp: number }[] } {
  return { systemPrompt: "sys", messages: [{ role: "user", content: "hi", timestamp: Date.now() }] };
}

function resultOf(stream: AssistantMessageEventStream): Promise<{ stopReason?: string; errorMessage?: string | null; usage?: { totalTokens?: number } }> {
  return stream.result() as Promise<{ stopReason?: string; errorMessage?: string | null; usage?: { totalTokens?: number } }>;
}

/** The real catalogued provider path: fetch hangs until the combined signal aborts. */
function hangingProvider(e: Engine): { stream: ReturnType<typeof createCataloguedProviderStream>["stream"]; started: Promise<void> } {
  const catalog = new ProviderCatalog(e.config.data_dir);
  const provider = catalog.addProvider({
    display_name: "hanging",
    protocol: "OPENAI_CHAT_COMPLETIONS",
    base_url: "https://example.invalid/v1/chat/completions",
    api_key: "sk-test",
  });
  const model = catalog.addModel({ provider_id: provider.id, name: "hanging-model" });
  let markStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const fetchFn: FetchFn = async (_url, init) => {
    markStarted();
    await new Promise<never>((_, reject) => {
      const fail = (): void => {
        const err = new Error("aborted by test");
        err.name = "AbortError";
        reject(err);
      };
      if (init?.signal?.aborted) fail();
      else init?.signal?.addEventListener("abort", fail, { once: true });
    });
    return new Response("unreachable", { status: 500 });
  };
  const { stream } = createCataloguedProviderStream({
    catalog,
    providerId: provider.id,
    modelName: model.name,
    fetchFn,
    maxRetries: 0,
    timeoutMs: 30_000,
  });
  return { stream, started };
}

test("EN01: a worker-signal abort while queued leaves the queue and releases the reserve as never-sent", async () => {
  const e = boot("en01");
  const run = e.storage.claimDecideAsOwner("en01", "t")!;
  const sem = new Semaphore(1);
  const blocker = await sem.acquire();
  const workerCtl = new AbortController();
  let innerCalls = 0;
  const gw = new ModelGateway(
    e.storage,
    e.budget,
    new InvocationBook(e.storage),
    (() => {
      innerCalls += 1;
      return controllableStream().stream;
    }) as never,
    leaseFor(run, "en01"),
    "m",
    "p",
    16,
    { semaphore: sem, signals: [workerCtl.signal] },
  );
  const pending = Promise.resolve(gw.stream(SCRIPTED_MODEL, ctx()));
  for (let i = 0; i < 20 && sem.queued !== 1; i += 1) await tick();
  assert.equal(sem.queued, 1, "the call is queued");
  workerCtl.abort();
  const s = await pending;
  const r = await resultOf(s);
  assert.equal(r.stopReason, "error");
  assert.match(String(r.errorMessage), /cancelled/);
  assert.equal(innerCalls, 0, "provider was never called");
  assert.equal(sem.queued, 0);
  blocker.release();
  for (let i = 0; i < 20 && (sem.active as number) !== 0; i += 1) await tick();
  assert.equal(sem.active, 0, "no slot leaked");
  const snap = e.budget.snapshot("en01");
  assert.equal(Number(snap.reserved_tokens), 0, "reserve released");
  assert.equal(Number(snap.spent_tokens), 0, "never sent is never charged");
  const inv = e.storage.list("invocations", "en01")[0]!;
  assert.equal(inv.state, "failed_known");
  e.close();
});

test("EN02: an already-aborted Engine signal is handled in Worker.start, with no agent, send or listener", async () => {
  const e = boot("en02");
  const run = e.storage.claimDecideAsOwner("en02", "t")!;
  const lease = leaseFor(run, "en02");
  const ctl = new AbortController();
  ctl.abort();
  const worker = e.factory.create("decide", run.run_id) as unknown as {
    start(l: RunLease, c: never, s: AbortSignal): Promise<void>;
    settle(): Promise<{ reason: string }>;
    modelGateway: ModelGateway | null;
  };
  await worker.start(lease, {} as never, ctl.signal);
  const outcome = await worker.settle();
  assert.equal(outcome.reason, "cancelled", "cancelled before the first turn");
  assert.equal(worker.modelGateway?.modelSends ?? 0, 0, "nothing reached the provider");
  assert.equal(getEventListeners(ctl.signal, "abort").length, 0, "an already-aborted signal gained no listener");
  assert.equal(Number(e.budget.snapshot("en02").reserved_tokens), 0);
  e.close();
});

test("EN03: grant vs await-resume cancellation releases the granted permit and the reserve", async () => {
  const e = boot("en03");
  const run = e.storage.claimDecideAsOwner("en03", "t")!;
  const sem = new Semaphore(1);
  const blocker = await sem.acquire();
  const ctl = new AbortController();
  let innerCalls = 0;
  const gw = new ModelGateway(
    e.storage,
    e.budget,
    new InvocationBook(e.storage),
    (() => {
      innerCalls += 1;
      return controllableStream().stream;
    }) as never,
    leaseFor(run, "en03"),
    "m",
    "p",
    16,
    { semaphore: sem },
  );
  const pending = Promise.resolve(gw.stream(SCRIPTED_MODEL, ctx(), { signal: ctl.signal } as never));
  for (let i = 0; i < 20 && sem.queued !== 1; i += 1) await tick();
  assert.equal(sem.queued, 1);
  // release() grants synchronously; abort fires before the awaiter resumes.
  blocker.release();
  ctl.abort();
  const s = await pending;
  const r = await resultOf(s);
  assert.equal(r.stopReason, "error");
  assert.match(String(r.errorMessage), /queue_aborted/);
  assert.equal(innerCalls, 0, "the provider was never called");
  assert.equal(sem.active, 0, "the granted permit was released");
  const snap = e.budget.snapshot("en03");
  assert.equal(Number(snap.reserved_tokens), 0);
  assert.equal(Number(snap.spent_tokens), 0, "never sent releases the reserve, not zero usage");
  e.close();
});

test("EN04: a sent stream keeps its slot to real termination; the provider sees the cancellation signal", async () => {
  const e = boot("en04");
  const run = e.storage.claimDecideAsOwner("en04", "t")!;
  const sem = new Semaphore(1);
  const workerCtl = new AbortController();
  let seenSignal: AbortSignal | undefined;
  const ctl = controllableStream();
  const gw = new ModelGateway(
    e.storage,
    e.budget,
    new InvocationBook(e.storage),
    ((_m: unknown, _c: unknown, opts: { signal?: AbortSignal }) => {
      seenSignal = opts.signal;
      return ctl.stream;
    }) as never,
    leaseFor(run, "en04"),
    "m",
    "p",
    16,
    { semaphore: sem, signals: [workerCtl.signal] },
  );
  const s = await Promise.resolve(gw.stream(SCRIPTED_MODEL, ctx()));
  assert.equal(sem.active, 1);
  workerCtl.abort();
  await tick();
  assert.equal(seenSignal?.aborted, true, "provider options.signal carries the worker abort");
  assert.equal(sem.active, 1, "an abort is not proof the transport ended");
  assert.equal(Number(e.budget.snapshot("en04").reserved_tokens), 16, "the reservation stays open");
  ctl.finish(9);
  const r = await resultOf(s);
  assert.equal(r.usage?.totalTokens, 9);
  for (let i = 0; i < 20 && (sem.active as number) !== 0; i += 1) await tick();
  assert.equal(sem.active, 0, "freed only at real termination");
  assert.equal(Number(e.budget.snapshot("en04").spent_tokens), 9, "real usage settles at termination");
  assert.equal(Number(e.budget.snapshot("en04").reserved_tokens), 0);
  e.close();
});

test("EN04b: an aborted transport with unknown usage charges the reserve, never zero", async () => {
  const e = boot("en04b");
  const run = e.storage.claimDecideAsOwner("en04b", "t")!;
  const sem = new Semaphore(1);
  const workerCtl = new AbortController();
  const ctl = controllableStream();
  const gw = new ModelGateway(
    e.storage,
    e.budget,
    new InvocationBook(e.storage),
    (() => ctl.stream) as never,
    leaseFor(run, "en04b"),
    "m",
    "p",
    16,
    { semaphore: sem, signals: [workerCtl.signal] },
  );
  const s = await Promise.resolve(gw.stream(SCRIPTED_MODEL, ctx()));
  workerCtl.abort();
  await tick();
  // The provider reports an aborted turn with no trustworthy usage.
  const msg = okMessage(0, "aborted");
  (msg as { usage?: unknown }).usage = undefined;
  ctl.stream.push({ type: "done", reason: "stop", message: msg });
  await resultOf(s);
  for (let i = 0; i < 20 && (sem.active as number) !== 0; i += 1) await tick();
  assert.equal(sem.active, 0);
  const snap = e.budget.snapshot("en04b");
  assert.equal(Number(snap.spent_tokens), 16, "unknown usage falls back to the reserved estimate");
  assert.equal(Number(snap.reserved_tokens), 0);
  e.close();
});

test("EN04c: campaign and per-call fixed deadlines reach the queue with distinct reasons", async () => {
  const e = boot("en04c");
  const run = e.storage.claimDecideAsOwner("en04c", "t")!;
  const sem = new Semaphore(1);
  const blocker = await sem.acquire();
  let innerCalls = 0;
  const make = () =>
    new ModelGateway(
      e.storage,
      e.budget,
      new InvocationBook(e.storage),
      (() => {
        innerCalls += 1;
        return controllableStream().stream;
      }) as never,
      leaseFor(run, "en04c"),
      "m",
      "p",
      16,
      { semaphore: sem },
    );
  // Call-level fixed timeout while queued.
  const callGw = make();
  const pendingCall = Promise.resolve(callGw.stream(SCRIPTED_MODEL, ctx(), { timeoutMs: 25 } as never));
  for (let i = 0; i < 20 && sem.queued !== 1; i += 1) await tick();
  const callStream = await pendingCall;
  const callResult = await resultOf(callStream);
  assert.equal(callResult.stopReason, "error");
  assert.match(String(callResult.errorMessage), /call_timeout/);
  // Campaign hard deadline while queued, independent of the lease snapshot.
  const camp = e.storage.getCampaign("en04c");
  const spec = camp.spec;
  spec.budget.deadline_ms = Date.now() + 25;
  e.storage.store.db
    .prepare("UPDATE campaigns SET spec_json = ?, updated_at = ? WHERE id = ?")
    .run(JSON.stringify(spec), new Date().toISOString(), "en04c");
  const campGw = make();
  const pendingCamp = Promise.resolve(campGw.stream(SCRIPTED_MODEL, ctx()));
  for (let i = 0; i < 20 && sem.queued !== 1; i += 1) await tick();
  const campStream = await pendingCamp;
  const campResult = await resultOf(campStream);
  assert.equal(campResult.stopReason, "error");
  assert.match(String(campResult.errorMessage), /campaign_deadline/);
  assert.equal(innerCalls, 0, "neither queued call reached the provider");
  blocker.release();
  for (let i = 0; i < 20 && (sem.active as number) !== 0; i += 1) await tick();
  assert.equal(sem.active, 0);
  assert.equal(Number(e.budget.snapshot("en04c").reserved_tokens), 0);
  e.close();
});

test("P1: a real catalogued provider abort keeps unknown usage at the reserve, never the synthetic 12", async () => {
  const e = boot("p1-real-abort");
  const run = e.storage.claimDecideAsOwner("p1-real-abort", "t")!;
  const sem = new Semaphore(1);
  const provider = hangingProvider(e);
  const gw = new ModelGateway(
    e.storage,
    e.budget,
    new InvocationBook(e.storage),
    provider.stream,
    leaseFor(run, "p1-real-abort"),
    "hanging-model",
    "hanging",
    16,
    { semaphore: sem },
  );
  const ctl = new AbortController();
  const pending = Promise.resolve(gw.stream(SCRIPTED_MODEL, ctx(), { signal: ctl.signal } as never));
  await provider.started;
  ctl.abort();
  const s = await pending;
  const r = await resultOf(s);
  assert.equal(r.stopReason, "aborted");
  for (let i = 0; i < 20 && (sem.active as number) !== 0; i += 1) await tick();
  assert.equal(sem.active, 0);
  const snap = e.budget.snapshot("p1-real-abort");
  assert.equal(Number(snap.spent_tokens), 16, "the reserve is charged, not the synthetic 12-token usage");
  assert.equal(Number(snap.reserved_tokens), 0);
  assert.equal(Number(snap.liability_tokens), 0);
  const inv = e.storage.list("invocations", "p1-real-abort")[0]!;
  assert.equal(inv.state, "failed_known");
  assert.equal(Number(inv.actual_tokens), 0, "the schema default remains; the synthetic 12 is never written");
  assert.notEqual(Number(inv.actual_tokens), 12);
  e.close();
});

test("P1: a successful provider response without usage charges the reserve, not zero", async () => {
  const e = boot("p1-missing-usage");
  const run = e.storage.claimDecideAsOwner("p1-missing-usage", "t")!;
  const catalog = new ProviderCatalog(e.config.data_dir);
  const provider = catalog.addProvider({
    display_name: "no-usage",
    protocol: "OPENAI_CHAT_COMPLETIONS",
    base_url: "https://example.invalid/v1/chat/completions",
    api_key: "sk-test",
  });
  const model = catalog.addModel({ provider_id: provider.id, name: "no-usage-model" });
  const { stream } = createCataloguedProviderStream({
    catalog,
    providerId: provider.id,
    modelName: model.name,
    fetchFn: async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    maxRetries: 0,
    timeoutMs: 30_000,
  });
  const sem = new Semaphore(1);
  const gw = new ModelGateway(
    e.storage,
    e.budget,
    new InvocationBook(e.storage),
    stream,
    leaseFor(run, "p1-missing-usage"),
    "no-usage-model",
    "no-usage",
    16,
    { semaphore: sem },
  );
  const s = await Promise.resolve(gw.stream(SCRIPTED_MODEL, ctx()));
  const r = await resultOf(s);
  assert.equal(r.stopReason, "stop");
  for (let i = 0; i < 20 && (sem.active as number) !== 0; i += 1) await tick();
  assert.equal(sem.active, 0);
  const snap = e.budget.snapshot("p1-missing-usage");
  assert.equal(Number(snap.spent_tokens), 16, "missing usage is unknown, so the reserve is charged");
  assert.equal(Number(snap.reserved_tokens), 0);
  const inv = e.storage.list("invocations", "p1-missing-usage")[0]!;
  assert.equal(inv.state, "completed");
  assert.equal(Number(inv.actual_tokens), 16, "the reserved estimate is the documented fallback, never the synthetic 12");
  e.close();
});

test("P1: a trustworthy usage on an error stream still settles as actual tokens", async () => {
  const e = boot("p1-trusted-error");
  const run = e.storage.claimDecideAsOwner("p1-trusted-error", "t")!;
  const gw = new ModelGateway(
    e.storage,
    e.budget,
    new InvocationBook(e.storage),
    (() => createScriptedErrorStream(SCRIPTED_MODEL, "provider said no", { totalTokens: 37 })) as never,
    leaseFor(run, "p1-trusted-error"),
    "m",
    "p",
    16,
  );
  const s = await Promise.resolve(gw.stream(SCRIPTED_MODEL, ctx()));
  const r = await resultOf(s);
  assert.equal(r.stopReason, "error");
  await tick();
  assert.equal(Number(e.budget.snapshot("p1-trusted-error").spent_tokens), 37);
  const inv = e.storage.list("invocations", "p1-trusted-error")[0]!;
  assert.equal(Number(inv.actual_tokens), 37);
  assert.equal(inv.state, "failed_known");
  e.close();
});

test("P1: a foreign error message with a finite usage total is still settled by usage", async () => {
  const e = boot("p1-foreign-usage");
  const run = e.storage.claimDecideAsOwner("p1-foreign-usage", "t")!;
  const gw = new ModelGateway(
    e.storage,
    e.budget,
    new InvocationBook(e.storage),
    (() => {
      const stream = createAssistantMessageEventStream();
      const msg = okMessage(37, "error");
      queueMicrotask(() => {
        stream.push({ type: "start", partial: msg });
        stream.push({ type: "error", reason: "error", error: msg });
      });
      return stream;
    }) as never,
    leaseFor(run, "p1-foreign-usage"),
    "m",
    "p",
    16,
  );
  const s = await Promise.resolve(gw.stream(SCRIPTED_MODEL, ctx()));
  await resultOf(s);
  await tick();
  assert.equal(Number(e.budget.snapshot("p1-foreign-usage").spent_tokens), 37);
  assert.equal(Number(e.storage.list("invocations", "p1-foreign-usage")[0]!.actual_tokens), 37);
  e.close();
});

test("P1: a 30-day fixed deadline is clamped rather than fired immediately", async () => {
  const direct = cancellationSignal([], { at: Date.now() + 30 * 24 * 60 * 60_000, reason: "campaign_deadline" });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(direct.aborted, false, "a >2^31-1ms delay must not overflow into an immediate abort");
  direct.dispose();

  const e = boot("p1-deadline30");
  const run = e.storage.claimDecideAsOwner("p1-deadline30", "t")!;
  const camp = e.storage.getCampaign("p1-deadline30");
  const spec = camp.spec;
  spec.budget.deadline_ms = Date.now() + 30 * 24 * 60 * 60_000;
  e.storage.store.db
    .prepare("UPDATE campaigns SET spec_json = ?, updated_at = ? WHERE id = ?")
    .run(JSON.stringify(spec), new Date().toISOString(), "p1-deadline30");
  const sem = new Semaphore(1);
  const ctl = controllableStream();
  const gw = new ModelGateway(
    e.storage,
    e.budget,
    new InvocationBook(e.storage),
    (() => ctl.stream) as never,
    leaseFor(run, "p1-deadline30"),
    "m",
    "p",
    16,
    { semaphore: sem },
  );
  const s = await Promise.resolve(gw.stream(SCRIPTED_MODEL, ctx()));
  assert.equal(sem.active, 1, "the live call was not cut by the overflowed campaign deadline");
  ctl.finish(9);
  const r = await resultOf(s);
  assert.equal(r.usage?.totalTokens, 9);
  assert.equal(Number(e.budget.snapshot("p1-deadline30").spent_tokens), 9);
  e.close();
});

test("P1: beginSend and lock-query exceptions release the permit and cancellation listeners", async () => {
  // beginSend throws: no provider call, permit and watchers released.
  {
    const e = boot("p1-beginsend");
    const run = e.storage.claimDecideAsOwner("p1-beginsend", "t")!;
    const sem = new Semaphore(1);
    const workerCtl = new AbortController();
    const original = InvocationResolution.prototype.beginSend;
    InvocationResolution.prototype.beginSend = () => {
      throw new Error("beginSend db down");
    };
    try {
      const gw = new ModelGateway(
        e.storage,
        e.budget,
        new InvocationBook(e.storage),
        (() => controllableStream().stream) as never,
        leaseFor(run, "p1-beginsend"),
        "m",
        "p",
        16,
        { semaphore: sem, signals: [workerCtl.signal] },
      );
      const s = await Promise.resolve(gw.stream(SCRIPTED_MODEL, ctx()));
      const r = await resultOf(s);
      assert.equal(r.stopReason, "error");
      assert.match(String(r.errorMessage), /send_admission_failed/);
      assert.equal(sem.active, 0, "the granted permit was released");
      assert.equal(getEventListeners(workerCtl.signal, "abort").length, 0, "cancellation listeners were disposed");
    } finally {
      InvocationResolution.prototype.beginSend = original;
      e.close();
    }
  }
  // The controller-lock query throws inside revalidate: same cleanup, and the
  // pre-send reservation is released as never-sent.
  {
    const e = boot("p1-lockfail");
    const run = e.storage.claimDecideAsOwner("p1-lockfail", "t")!;
    const sem = new Semaphore(1);
    const blocker = await sem.acquire();
    const workerCtl = new AbortController();
    let innerCalls = 0;
    const gw = new ModelGateway(
      e.storage,
      e.budget,
      new InvocationBook(e.storage),
      (() => {
        innerCalls += 1;
        return controllableStream().stream;
      }) as never,
      leaseFor(run, "p1-lockfail"),
      "m",
      "p",
      16,
      { semaphore: sem, signals: [workerCtl.signal] },
    );
    const pending = Promise.resolve(gw.stream(SCRIPTED_MODEL, ctx()));
    for (let i = 0; i < 20 && sem.queued !== 1; i += 1) await tick();
    assert.equal(sem.queued, 1);
    const db = e.storage.store.db as unknown as { prepare(sql: string): unknown };
    const originalPrepare = db.prepare.bind(db);
    db.prepare = (sql: string) => {
      if (sql.includes("FROM controller_locks") && sql.includes("SELECT 1")) {
        throw new Error("lock query down");
      }
      return originalPrepare(sql);
    };
    try {
      blocker.release();
      const s = await pending;
      const r = await resultOf(s);
      assert.equal(r.stopReason, "error");
      assert.match(String(r.errorMessage), /admission_check_failed/);
      assert.equal(innerCalls, 0, "the provider was never called");
      assert.equal(sem.active, 0, "the granted permit was released");
      assert.equal(getEventListeners(workerCtl.signal, "abort").length, 0);
      const snap = e.budget.snapshot("p1-lockfail");
      assert.equal(Number(snap.reserved_tokens), 0, "never-sent releases the reservation");
      assert.equal(Number(snap.spent_tokens), 0);
    } finally {
      db.prepare = originalPrepare;
      e.close();
    }
  }
});

test("EN05: repeated abort/close is idempotent and completed calls leave no signal listeners", async () => {
  const e = boot("en05");
  const run = e.storage.claimDecideAsOwner("en05", "t")!;
  const workerCtl = new AbortController();
  const gw = new ModelGateway(
    e.storage,
    e.budget,
    new InvocationBook(e.storage),
    (() => createTextStream(SCRIPTED_MODEL, "ok")) as never,
    leaseFor(run, "en05"),
    "m",
    "p",
    16,
    { signals: [workerCtl.signal] },
  );
  for (let i = 0; i < 8; i += 1) {
    const s = await Promise.resolve(gw.stream(SCRIPTED_MODEL, ctx()));
    await resultOf(s);
    await tick();
    await tick();
  }
  assert.equal(getEventListeners(workerCtl.signal, "abort").length, 0, "no listener accumulation across calls");
  gw.closeAdmission();
  gw.closeAdmission();
  workerCtl.abort();
  workerCtl.abort();
  assert.equal(getEventListeners(workerCtl.signal, "abort").length, 0);

  let callbacks = 0;
  const scope = new RunScope();
  scope.onAbort(() => {
    callbacks += 1;
  });
  scope.onAbort(() => {
    callbacks += 1;
  });
  scope.abort("first");
  scope.abort("second");
  scope.dispose();
  scope.dispose();
  assert.equal(callbacks, 2, "each handler runs once despite repeated abort/dispose");
  assert.equal(scope.aborted, true);
  assert.equal(getEventListeners(scope.signal, "abort").length, 0);
  e.close();
});

test("EN06: a terminal observer DB failure is contained, frees the slot, and stays recoverable", async () => {
  const e = boot("en06");
  const run = e.storage.claimDecideAsOwner("en06", "t")!;
  const sem = new Semaphore(1);
  const ctl = controllableStream();
  const gw = new ModelGateway(
    e.storage,
    e.budget,
    new InvocationBook(e.storage),
    (() => ctl.stream) as never,
    leaseFor(run, "en06"),
    "m",
    "p",
    16,
    { semaphore: sem },
  );
  const s = await Promise.resolve(gw.stream(SCRIPTED_MODEL, ctx()));
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown): void => {
    unhandled.push(err);
  };
  process.on("unhandledRejection", onUnhandled);
  const original = e.storage.store.transaction.bind(e.storage.store);
  let failNext = true;
  e.storage.store.transaction = ((fn: () => unknown) => {
    if (failNext) {
      failNext = false;
      throw new Error("db temporarily unavailable");
    }
    return original(fn as () => never);
  }) as typeof e.storage.store.transaction;
  try {
    ctl.finish(9);
    await resultOf(s);
    for (let i = 0; i < 20 && (sem.active as number) !== 0; i += 1) await tick();
    await tick();
    await tick();
    assert.equal(sem.active, 0, "the slot is released even when settle bookkeeping failed");
    assert.match(String(gw.lastError), /settle_ok_failed:db temporarily unavailable/);
    const inv = e.storage.list("invocations", "en06")[0]!;
    assert.equal(inv.state, "running", "the invocation stays open for recovery");
    assert.equal(Number(e.budget.snapshot("en06").reserved_tokens), 16);

    // Recovery path: the run settled without a terminal invocation, so the
    // reserve is charged (unknown usage is never released as zero).
    e.storage.store.db.prepare("UPDATE task_runs SET state = 'failed' WHERE id = ?").run(run.run_id);
    const gate = new DispatchGate(e.storage, e.budget, new InvocationBook(e.storage), new FileEffectAdapter(join(e.config.data_dir, "fx")));
    await gate.recover("en06");
    assert.equal(Number(e.budget.snapshot("en06").spent_tokens), 16);
    assert.equal(Number(e.budget.snapshot("en06").reserved_tokens), 0);
    assert.equal(e.storage.list("invocations", "en06")[0]!.state, "failed_known");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    e.close();
  }
  assert.deepEqual(unhandled, [], "the observer never leaks an unhandled rejection");
});
