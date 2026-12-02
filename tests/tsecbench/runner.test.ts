import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openEngine } from "../../src/controller/engine.ts";
import { ProviderCatalog } from "../../src/provider/catalog.ts";
import type { TSecChallenge } from "../../src/tsecbench/api.ts";
import { tsecCampaignId, TSecRunnerFactory } from "../../src/tsecbench/runner.ts";

function question(code: string, description: string, addresses: string[]): TSecChallenge {
  return {
    unique_code: code,
    description,
    difficulty: "medium",
    level: 1,
    total_score: 200,
    flag_count: 2,
    correct_flag_count: 0,
    is_completed: false,
    container_status: "available",
    container_addr: addresses,
  };
}

function withSolver(dir: string): void {
  const catalog = new ProviderCatalog(dir);
  const provider = catalog.addProvider({
    display_name: "test",
    protocol: "OPENAI_CHAT_COMPLETIONS",
    base_url: "https://example.invalid/v1/chat/completions",
    api_key: "sk-test",
  });
  const model = catalog.addModel({ provider_id: provider.id, name: "deepseek-chat" });
  catalog.assignSlot("solver", model.id);
}

test("multi-address web and pwn questions retain every current target with the right capabilities", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rn-tsec-runner-"));
  withSolver(dir);
  const factory = new TSecRunnerFactory(dir, { onLog: () => {} });
  const web = question(
    "WEB Multi.Address",
    "Web HTTP login and session challenge",
    ["https://web.example:8443/login", "10.20.30.40:8080"],
  );
  const pwn = question(
    "PWN Multi.Address",
    "pwn buffer overflow using pwntools",
    ["tcp://pwn.example:31337", "10.20.30.50:4444"],
  );

  try {
    const webPrepared = await factory.prepare(web);
    const pwnPrepared = await factory.prepare(pwn);
    assert.equal(webPrepared.created, true);
    assert.equal(pwnPrepared.created, true);
    assert.equal(webPrepared.campaignId, tsecCampaignId(web.unique_code));
    assert.equal(pwnPrepared.campaignId, tsecCampaignId(pwn.unique_code));
    assert.equal(tsecCampaignId(web.unique_code), webPrepared.campaignId, "campaign IDs are deterministic");
    assert.notEqual(webPrepared.campaignId, pwnPrepared.campaignId, "different questions never share a campaign");

    const engine = openEngine(dir, { silent: true, maxCycles: 1 });
    try {
      const webCampaign = engine.storage.getCampaign(webPrepared.campaignId);
      const webScope = webCampaign.spec.scope;
      for (const asset of ["web.example:8443", "web.example", "10.20.30.40:8080"]) {
        assert.ok(webScope.assets.includes(asset), `web scope omitted ${asset}`);
      }
      for (const entry of ["https://web.example:8443/login", "http://10.20.30.40:8080/"]) {
        assert.ok(webScope.entries.includes(entry), `web scope omitted ${entry}`);
      }
      assert.equal(webCampaign.spec.challenge?.web_url, "https://web.example:8443/login");
      assert.deepEqual(engine.kaliOpts(webPrepared.campaignId).capabilities, ["ctf", "web"]);

      const pwnCampaign = engine.storage.getCampaign(pwnPrepared.campaignId);
      const pwnScope = pwnCampaign.spec.scope;
      for (const asset of ["pwn.example:31337", "10.20.30.50:4444"]) {
        assert.ok(pwnScope.assets.includes(asset), `pwn scope omitted ${asset}`);
      }
      for (const entry of ["tcp://pwn.example:31337", "tcp://10.20.30.50:4444"]) {
        assert.ok(pwnScope.entries.includes(entry), `pwn scope omitted ${entry}`);
      }
      assert.equal(pwnCampaign.spec.challenge?.kind, "pwn");
      assert.equal(pwnCampaign.spec.challenge?.endpoint, "tcp://pwn.example:31337");
      assert.equal(pwnCampaign.spec.challenge?.web_url, undefined);
      assert.deepEqual(engine.kaliOpts(pwnPrepared.campaignId).capabilities, ["ctf"]);
    } finally {
      engine.close();
    }
  } finally {
    factory.dispose();
  }
});
