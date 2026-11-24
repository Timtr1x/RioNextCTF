/**
 * EN09–EN10: every host entry resolves runtime config once, freezes that
 * snapshot, and injects the same snapshot + the same semaphore into the
 * control engine and each campaign engine (only instance_id varies).
 * provider_capacity.limit is read from the real limiter, not the declaration.
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EngineRunnerFactory } from "../../src/contest/runner.ts";
import { resolveRuntimeConfig } from "../../src/contracts/config.ts";
import { loadDemoSpec } from "../../src/eval/helpers.ts";
import { EngineHost } from "../../src/web/engine-host.ts";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "rn-entrycfg-"));
}

test("EN09: EngineHost freezes one snapshot, shares the limiter, and ignores a later runtime.json", () => {
  const dir = tmp();
  writeFileSync(join(dir, "runtime.json"), JSON.stringify({ max_concurrent_execute: 2, max_inflight_model_calls: 1 }));
  const host = new EngineHost(dir);
  try {
    assert.equal(Object.isFrozen(host.runtime), true, "the host snapshot is immutable");
    assert.equal(Object.isFrozen(host.runtime.finalization), true);
    assert.equal(host.control.config.max_concurrent_execute, 2);
    assert.equal(host.control.config.max_inflight_model_calls, 1);
    assert.equal(host.providerSemaphore.capacity, 1, "the real limiter carries the cap");
    assert.equal(host.control.providerSemaphore, host.providerSemaphore, "control uses the shared limiter");
    host.control.createCampaign(loadDemoSpec("en09-web"));
    const cap = host.control.status("en09-web").provider_capacity as { limit: number };
    assert.equal(cap.limit, 1, "status projects the real shared limiter");

    // A runtime.json edit after startup is a different process's config; this
    // host keeps the snapshot it resolved once.
    writeFileSync(join(dir, "runtime.json"), JSON.stringify({ max_concurrent_execute: 8, max_inflight_model_calls: 8 }));
    assert.equal(host.control.config.max_concurrent_execute, 2);
    assert.equal(host.control.config.max_inflight_model_calls, 1);
    assert.equal(host.providerSemaphore.capacity, 1);
  } finally {
    host.close();
  }
  const restarted = new EngineHost(dir);
  try {
    assert.equal(restarted.runtime.max_concurrent_execute, 8, "a new host re-reads the file");
    assert.equal(restarted.runtime.max_inflight_model_calls, 8);
  } finally {
    restarted.close();
  }
});

test("EN09: EngineRunnerFactory opens control and slot engines from the same frozen snapshot and limiter", () => {
  const dir = tmp();
  writeFileSync(join(dir, "runtime.json"), JSON.stringify({ max_concurrent_execute: 2, max_inflight_model_calls: 5 }));
  const factory = new EngineRunnerFactory(dir, { flags: { "max-inflight-model-calls": "1" }, workers: 2, onLog: () => {} });
  try {
    assert.equal(Object.isFrozen(factory.runtime), true);
    assert.equal(factory.runtime.max_inflight_model_calls, 1, "flags win at the one resolution point");
    assert.equal(factory.runtime.max_concurrent_execute, 2);
    assert.equal(factory.providerSemaphore().capacity, 1);
    const control = factory.controlEngineGet();
    assert.equal(control.config.max_inflight_model_calls, 1);
    assert.equal(control.config.max_concurrent_execute, 2);
    assert.equal(control.providerSemaphore, factory.providerSemaphore());

    // A later file change must not leak into slot engines via a second resolve.
    writeFileSync(join(dir, "runtime.json"), JSON.stringify({ max_concurrent_execute: 9, max_inflight_model_calls: 9 }));
    const handle = factory.open("camp_slot_config") as unknown as {
      engine: { config: Record<string, unknown>; providerSemaphore: unknown };
      close(): void;
    };
    try {
      assert.equal(handle.engine.config.max_inflight_model_calls, 1);
      assert.equal(handle.engine.config.max_concurrent_execute, 2);
      assert.equal(handle.engine.providerSemaphore, factory.providerSemaphore(), "slot shares the factory limiter");
      assert.notEqual(handle.engine.config.instance_id, control.config.instance_id, "only instance_id varies");
      control.createCampaign(loadDemoSpec("en09-contest"));
      const cap = control.status("en09-contest").provider_capacity as { limit: number };
      assert.equal(cap.limit, 1, "contest status reads the shared limiter");
    } finally {
      handle.close();
    }
  } finally {
    factory.dispose();
  }
});

test("P1: the ui entry can hand one resolved snapshot to EngineHost (no second resolve)", () => {
  const dir = tmp();
  writeFileSync(join(dir, "runtime.json"), JSON.stringify({ max_concurrent_execute: 2, max_inflight_model_calls: 4 }));
  const runtime = resolveRuntimeConfig(dir, {});
  const host = new EngineHost(dir, { runtime });
  try {
    assert.equal(host.runtime, runtime, "the exact CLI snapshot is kept");
    assert.equal(host.control.config.max_concurrent_execute, 2);
    writeFileSync(join(dir, "runtime.json"), JSON.stringify({ max_concurrent_execute: 9, max_inflight_model_calls: 9 }));
    assert.equal(host.control.config.max_concurrent_execute, 2, "the host did not re-read the file");
  } finally {
    host.close();
  }
});

test("EN10: with no runtime.json the persisted default is used across a restart", () => {
  const dir = tmp();
  const first = new EngineHost(dir);
  try {
    assert.equal(first.runtime.max_concurrent_execute, 1);
    assert.equal(first.runtime.max_inflight_model_calls, 8);
  } finally {
    first.close();
  }
  const second = new EngineHost(dir);
  try {
    assert.equal(second.runtime.max_concurrent_execute, 1);
    assert.equal(second.runtime.max_inflight_model_calls, 8);
  } finally {
    second.close();
  }
  writeFileSync(join(dir, "runtime.json"), JSON.stringify({ max_concurrent_execute: 2, max_inflight_model_calls: 4 }));
  const third = new EngineHost(dir);
  try {
    assert.equal(third.runtime.max_concurrent_execute, 2);
    assert.equal(third.runtime.max_inflight_model_calls, 4);
  } finally {
    third.close();
  }
});
