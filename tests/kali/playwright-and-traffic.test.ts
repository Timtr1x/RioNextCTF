import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { makeRuntimeConfig } from "../../src/contracts/config.ts";
import { buildContextPack } from "../../src/context/builder.ts";
import { Engine } from "../../src/controller/engine.ts";
import { DomainError } from "../../src/domain/errors.ts";
import { buildKaliFlagSpec, KALI_FLAG_TOOLS } from "../../src/domain/quick-spec.ts";
import type { RunLease } from "../../src/domain/types.ts";
import { loadKaliSpec } from "../../src/eval/helpers.ts";
import type { ScriptedTurn } from "../../src/runtime/pi/scripted-stream.ts";
import { Store } from "../../src/storage/db.ts";
import { ArtifactStore } from "../../src/storage/artifacts.ts";
import { StorageService } from "../../src/storage/service.ts";
import { FakeDockerCli, type DockerExecResult, type DockerRunOpts } from "../../src/tools/docker-cli.ts";
import { KaliRuntime } from "../../src/tools/kali-runtime.ts";

const { createPlaywrightServer } = (await import(
  pathToFileURL(join(process.cwd(), "docker/kali/pw/pw-daemon.mjs")).href
)) as {
  createPlaywrightServer: (opts?: Record<string, unknown>) => {
    server: ReturnType<typeof createServer>;
    controller: { shutdown: () => Promise<void> };
  };
};
const { createTrafficProxy } = (await import(
  pathToFileURL(join(process.cwd(), "docker/kali/pw/traffic-proxy.mjs")).href
)) as {
  createTrafficProxy: (opts?: Record<string, unknown>) => ReturnType<typeof createServer>;
};

function tmp(prefix = "rn-wp4-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function listenEphemeral(server: ReturnType<typeof createServer>): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve(addr.port);
    });
  });
}

function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function postJson(url: string, body: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 200);
  return (await res.json()) as Record<string, unknown>;
}

function proxyHttpRequest(opts: {
  proxyPort: number;
  method: string;
  targetUrl: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: opts.proxyPort,
        method: opts.method,
        path: opts.targetUrl,
        headers: opts.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers as Record<string, unknown>,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

interface MockCookie {
  name: string;
  value: string;
  url?: string;
  domain?: string;
  path?: string;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: string;
}

/** Realistic in-process mock Playwright Browser/Context/Page for testing pw-daemon.mjs. */
function createMockBrowser() {
  const contextCreations: Array<Record<string, unknown>> = [];
  const closedContexts: number[] = [];
  let ctxSeq = 0;

  const browser = {
    async newContext(opts: Record<string, unknown> = {}) {
      const id = ++ctxSeq;
      contextCreations.push({ ...opts });

      let cookies: MockCookie[] = [];
      let origins: Array<{ origin: string; localStorage: Array<{ name: string; value: string }> }> = [];
      let extraHeaders: Record<string, string> = opts.extraHTTPHeaders
        ? { ...(opts.extraHTTPHeaders as Record<string, string>) }
        : {};

      if (typeof opts.storageState === "string" && existsSync(opts.storageState)) {
        const loaded = JSON.parse(readFileSync(opts.storageState, "utf8")) as {
          cookies?: MockCookie[];
          origins?: Array<{ origin: string; localStorage: Array<{ name: string; value: string }> }>;
        };
        cookies = Array.isArray(loaded.cookies) ? [...loaded.cookies] : [];
        origins = Array.isArray(loaded.origins) ? [...loaded.origins] : [];
      }

      const contextListeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
      const emitCtx = (ev: string, ...args: unknown[]) => {
        for (const fn of contextListeners.get(ev) ?? []) void fn(...args);
      };

      const makePage = () => {
        let currentUrl = "about:blank";
        let currentTitle = "Blank";
        let currentHtml = "<html><body>blank</body></html>";
        let closed = false;
        const pageListeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
        const emitPage = (ev: string, ...args: unknown[]) => {
          for (const fn of pageListeners.get(ev) ?? []) void fn(...args);
        };
        const page = {
          on(ev: string, fn: (...args: unknown[]) => unknown) {
            const list = pageListeners.get(ev) ?? [];
            list.push(fn);
            pageListeners.set(ev, list);
          },
          isClosed: () => closed,
          url: () => currentUrl,
          title: async () => currentTitle,
          content: async () => currentHtml,
          async goto(url: string) {
            currentUrl = url;
            currentTitle = `Page ${url}`;
            if (url.includes("/big")) {
              currentHtml = `<html><body>${"X".repeat(55_000)}</body></html>`;
            } else if (url.includes("/xss")) {
              currentHtml = "<html><body><script>alert('xss-1')</script></body></html>";
              let dismissed = false;
              emitPage("dialog", {
                type: () => "alert",
                message: () => "xss-1",
                defaultValue: () => "",
                dismiss: async () => {
                  dismissed = true;
                },
              });
              // allow async listener microtask to run
              await Promise.resolve();
              assert.equal(dismissed, true, "dialog listener auto-dismissed alert");
            } else {
              currentHtml = `<html><body><h1>Hello ${url}</h1></body></html>`;
            }
            emitPage("response", {
              url: () => url,
              status: () => 200,
              headers: () => ({ "content-type": "text/html", "x-test": "1" }),
              request: () => ({
                method: () => "GET",
                resourceType: () => "document",
                headers: () => ({ ...extraHeaders }),
              }),
            });
            return { status: () => 200 };
          },
          async evaluate(fn: (...args: unknown[]) => unknown, arg?: unknown) {
            if (arg !== undefined) {
              // Mock page-side evaluate(script) with access to cookies/extraHeaders
              const src = String(arg);
              if (src === "1 + 2") return 3;
              if (src.includes("return")) {
                return (new Function(src) as () => unknown)();
              }
              return (new Function(`return (${src})`) as () => unknown)();
            }
            // snapshot() evaluate call
            return [
              {
                ref: "e1",
                tag: "button",
                type: "submit",
                name: "go",
                href: null,
                text: "Submit",
                css: "#go",
              },
            ];
          },
          locator: (_sel: string) => ({
            first: () => ({
              click: async () => {},
              fill: async () => {},
            }),
            innerText: async () => currentHtml.replace(/<[^>]+>/g, ""),
          }),
          keyboard: { press: async () => {} },
          waitForTimeout: async () => {},
          goBack: async () => {},
          screenshot: async () => Buffer.from("PNG"),
          close: async () => {
            closed = true;
          },
        };
        return page;
      };

      const context = {
        on(ev: string, fn: (...args: unknown[]) => unknown) {
          const list = contextListeners.get(ev) ?? [];
          list.push(fn);
          contextListeners.set(ev, list);
        },
        async newPage() {
          const p = makePage();
          emitCtx("page", p);
          return p;
        },
        async cookies() {
          return [...cookies];
        },
        async addCookies(list: MockCookie[]) {
          for (const c of list) {
            cookies = cookies.filter((x) => x.name !== c.name);
            cookies.push({ ...c });
          }
        },
        async setExtraHTTPHeaders(headers: Record<string, string>) {
          extraHeaders = { ...headers };
        },
        async storageState({ path }: { path?: string } = {}) {
          const state = { cookies: [...cookies], origins: [...origins] };
          if (path) {
            writeFileSync(path, JSON.stringify(state, null, 2), "utf8");
          }
          return state;
        },
        async close() {
          closedContexts.push(id);
        },
      };
      return context;
    },
    async close() {},
  };

  return { browser, contextCreations, closedContexts };
}

class CustomFakeDockerCli extends FakeDockerCli {
  execResponder?: (argv: string[], opts?: DockerRunOpts) => DockerExecResult | null;

  override run(argv: string[], opts?: DockerRunOpts): DockerExecResult {
    if (argv[0] === "exec" && this.execResponder) {
      this.calls.push([...argv]);
      this.lastInput = opts?.input;
      const custom = this.execResponder(argv, opts);
      if (custom) return custom;
      // fall back without double-pushing
      this.calls.pop();
    }
    return super.run(argv, opts);
  }
}

function makeKaliLease(e: Engine, campaignId: string, owner = "ctrl"): RunLease {
  const ctrl = e.storage.acquireControllerLock(campaignId, owner, 60_000);
  const root = String(e.storage.list("goals", campaignId)[0]!.id);
  e.storage.proposeStepDirect({
    campaign_id: campaignId,
    producer_id: "test",
    submission_id: `sub-${campaignId}-${Date.now()}`,
    question: "Replay and inspect traffic",
    kind: "explore",
    goal_refs: [root],
    preconditions: { op: "all", of: [] },
    method_family: "http-probe",
    expected_observations: [],
    completion_criteria: "done",
    fingerprint: `fp-${campaignId}-${Date.now()}`,
    reopen_rule: { kind: "never" },
  });
  const claimed = e.storage.claimNextStep(campaignId, { campaign_id: campaignId, owner, generation: ctrl.generation }, 1)!;
  assert.ok(claimed, "expected a claimed step");
  return {
    run_id: claimed.run_id,
    campaign_id: campaignId,
    step_id: claimed.step_id,
    mode: "execute",
    kind: "explore",
    attempt_no: 1,
    fence: claimed.fence,
    cancel_epoch: 0,
    deadline_ms: Date.now() + 60_000,
    lease_owner: owner,
    controller_generation: claimed.controller_generation,
    continuation_of: null,
  };
}

test("WP4-1: pw-daemon persists storageState & headers per identity across close/reopen and supports rich ops", async () => {
  const sharedDir = join(tmp("rn-pw-"), "sessions");
  const mock = createMockBrowser();
  const { server, controller } = createPlaywrightServer({
    launchBrowser: async () => mock.browser,
    proxyUrl: "0",
    defaultSharedDir: sharedDir,
  });
  const port = await listenEphemeral(server);
  const baseUrl = `http://127.0.0.1:${port}/`;

  try {
    // Health endpoint
    const health = await fetch(baseUrl);
    assert.equal(health.status, 200);
    const healthJson = (await health.json()) as { ok: boolean; service: string };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.service, "rionext-playwright");

    // Run 1: user_a sets cookies + extra headers + visits page
    const setCookiesA = await postJson(baseUrl, {
      op: "set_cookies",
      session_id: "run_1",
      identity: "user_a",
      shared_dir: sharedDir,
      cookies: [{ name: "sid", value: "tok_user_a", url: "http://target.local" }],
    });
    assert.equal(setCookiesA.ok, true);
    assert.equal(setCookiesA.identity, "user_a");
    assert.equal(existsSync(join(sharedDir, "user_a.json")), true);

    const setHeadersA = await postJson(baseUrl, {
      op: "set_headers",
      session_id: "run_1",
      identity: "user_a",
      shared_dir: sharedDir,
      headers: { Authorization: "Bearer user_a_jwt", "X-Role": "user" },
    });
    assert.equal(setHeadersA.ok, true);
    assert.equal(existsSync(join(sharedDir, "user_a.headers.json")), true);

    // Run 1: admin has isolated context, cookies, and headers
    const setCookiesAdmin = await postJson(baseUrl, {
      op: "set_cookies",
      session_id: "run_1",
      identity: "admin",
      shared_dir: sharedDir,
      cookies: [{ name: "sid", value: "tok_admin", url: "http://target.local" }],
    });
    assert.equal(setCookiesAdmin.ok, true);
    assert.equal(setCookiesAdmin.identity, "admin");

    const cookiesA = (await postJson(baseUrl, {
      op: "cookies",
      session_id: "run_1",
      identity: "user_a",
      shared_dir: sharedDir,
    })) as { ok: boolean; cookies: MockCookie[] };
    assert.equal(cookiesA.cookies.length, 1);
    assert.equal(cookiesA.cookies[0]!.value, "tok_user_a");

    const cookiesAdmin = (await postJson(baseUrl, {
      op: "cookies",
      session_id: "run_1",
      identity: "admin",
      shared_dir: sharedDir,
    })) as { ok: boolean; cookies: MockCookie[] };
    assert.equal(cookiesAdmin.cookies.length, 1);
    assert.equal(cookiesAdmin.cookies[0]!.value, "tok_admin");

    // Rich ops: goto (triggers network), dialogs (auto-dismiss + snapshot summary), html truncation, evaluate
    const xssGoto = (await postJson(baseUrl, {
      op: "goto",
      session_id: "run_1",
      identity: "user_a",
      shared_dir: sharedDir,
      url: "http://target.local/xss",
    })) as {
      ok: boolean;
      identity: string;
      dialogs_triggered?: number;
      recent_dialogs?: Array<{ message: string; type: string }>;
    };
    assert.equal(xssGoto.ok, true);
    assert.equal(xssGoto.identity, "user_a");
    assert.equal(xssGoto.dialogs_triggered, 1);
    assert.equal(xssGoto.recent_dialogs?.[0]?.message, "xss-1");

    const dialogsRes = (await postJson(baseUrl, {
      op: "dialogs",
      session_id: "run_1",
      identity: "user_a",
      shared_dir: sharedDir,
    })) as { ok: boolean; total: number; dialogs: Array<{ message: string }> };
    assert.equal(dialogsRes.ok, true);
    assert.equal(dialogsRes.total, 1);
    assert.equal(dialogsRes.dialogs[0]!.message, "xss-1");

    const netRes = (await postJson(baseUrl, {
      op: "network",
      session_id: "run_1",
      identity: "user_a",
      shared_dir: sharedDir,
    })) as { ok: boolean; entries: Array<{ url: string; status: number; reqHeaders: Record<string, string> }> };
    assert.equal(netRes.ok, true);
    assert.equal(netRes.entries.length, 1);
    assert.equal(netRes.entries[0]!.url, "http://target.local/xss");
    assert.equal(netRes.entries[0]!.reqHeaders.Authorization, "Bearer user_a_jwt");

    // HTML truncation at 50,000 chars
    await postJson(baseUrl, {
      op: "goto",
      session_id: "run_1",
      identity: "user_a",
      shared_dir: sharedDir,
      url: "http://target.local/big",
    });
    const htmlRes = (await postJson(baseUrl, {
      op: "html",
      session_id: "run_1",
      identity: "user_a",
      shared_dir: sharedDir,
    })) as { ok: boolean; html: string; truncated: boolean; total_chars: number };
    assert.equal(htmlRes.ok, true);
    assert.equal(htmlRes.truncated, true);
    assert.equal(htmlRes.html.length, 50_000);
    assert.ok(htmlRes.total_chars > 50_000);

    // Evaluate op (expression + function body)
    const evalExpr = (await postJson(baseUrl, {
      op: "evaluate",
      session_id: "run_1",
      identity: "user_a",
      shared_dir: sharedDir,
      script: "1 + 2",
    })) as { ok: boolean; value: unknown };
    assert.equal(evalExpr.ok, true);
    assert.equal(evalExpr.value, 3);

    const evalBody = (await postJson(baseUrl, {
      op: "evaluate",
      session_id: "run_1",
      identity: "user_a",
      shared_dir: sharedDir,
      script: "const x = 40; return { answer: x + 2 };",
    })) as { ok: boolean; value: { answer: number } };
    assert.equal(evalBody.ok, true);
    assert.deepEqual(evalBody.value, { answer: 42 });

    // Header CRLF rejected
    const badHeader = await postJson(baseUrl, {
      op: "set_headers",
      session_id: "run_1",
      identity: "user_a",
      shared_dir: sharedDir,
      headers: { "X-Bad": "a\r\nEvil: 1" },
    });
    assert.equal(badHeader.ok, false);
    assert.match(String(badHeader.error), /CR\/LF/);

    // Close run_1 -> saves storageState for ALL identities under run_1 and closes contexts
    const closed = (await postJson(baseUrl, {
      op: "close",
      session_id: "run_1",
      shared_dir: sharedDir,
    })) as { ok: boolean; closed: boolean; closed_count: number };
    assert.equal(closed.ok, true);
    assert.equal(closed.closed, true);
    assert.equal(closed.closed_count, 2);
    assert.equal(mock.closedContexts.length, 2);

    // Run 2: reopen user_a -> restores storageState AND extraHTTPHeaders from disk
    const cookiesRun2A = (await postJson(baseUrl, {
      op: "cookies",
      session_id: "run_2",
      identity: "user_a",
      shared_dir: sharedDir,
    })) as { ok: boolean; cookies: MockCookie[] };
    assert.equal(cookiesRun2A.ok, true);
    assert.equal(cookiesRun2A.cookies.length, 1);
    assert.equal(cookiesRun2A.cookies[0]!.value, "tok_user_a");

    const run2CtxOpts = mock.contextCreations[mock.contextCreations.length - 1]!;
    assert.equal(run2CtxOpts.storageState, join(sharedDir, "user_a.json"));
    assert.deepEqual(run2CtxOpts.extraHTTPHeaders, { Authorization: "Bearer user_a_jwt", "X-Role": "user" });
    assert.equal(run2CtxOpts.proxy, undefined);

    // Run 2: reopen admin -> isolated from user_a
    const cookiesRun2Admin = (await postJson(baseUrl, {
      op: "cookies",
      session_id: "run_2",
      identity: "admin",
      shared_dir: sharedDir,
    })) as { ok: boolean; cookies: MockCookie[] };
    assert.equal(cookiesRun2Admin.ok, true);
    assert.equal(cookiesRun2Admin.cookies[0]!.value, "tok_admin");
    const run2AdminCtxOpts = mock.contextCreations[mock.contextCreations.length - 1]!;
    assert.equal(run2AdminCtxOpts.extraHTTPHeaders, undefined);
  } finally {
    await controller.shutdown();
    await closeServer(server);
  }
});

test("WP4-1b: pw-daemon auto-detects live proxy and falls back cleanly when proxy is offline", async () => {
  const dir = tmp("rn-pw-proxy-");
  const proxyServer = createTrafficProxy({ logPath: join(dir, "traffic.jsonl") });
  const proxyPort = await listenEphemeral(proxyServer);

  const mock = createMockBrowser();
  const { server: pwServer, controller } = createPlaywrightServer({
    launchBrowser: async () => mock.browser,
    proxyHealthUrl: `http://127.0.0.1:${proxyPort}/__rionext_health`,
    defaultProxyUrl: `http://127.0.0.1:${proxyPort}`,
    defaultSharedDir: join(dir, "sessions"),
  });
  const pwPort = await listenEphemeral(pwServer);

  try {
    await postJson(`http://127.0.0.1:${pwPort}/`, {
      op: "cookies",
      session_id: "run_online",
      identity: "anon",
    });
    assert.deepEqual(mock.contextCreations[0]?.proxy, {
      server: `http://127.0.0.1:${proxyPort}`,
      username: Buffer.from(dir, "utf8").toString("base64url"),
      password: "pw",
    });

    // Shut down proxy, open a new session -> falls back cleanly without proxy
    await closeServer(proxyServer);
    await postJson(`http://127.0.0.1:${pwPort}/`, {
      op: "cookies",
      session_id: "run_offline",
      identity: "anon",
    });
    assert.equal(mock.contextCreations[1]?.proxy, undefined);
  } finally {
    await controller.shutdown();
    await closeServer(pwServer);
  }
});

test("WP4-1c: KaliRuntime forwards shared_dir, identity, headers, cookies, script to pw-ctl.mjs", async () => {
  const dir = tmp("rn-pw-rt-");
  const docker = new FakeDockerCli();
  docker.next = { stdout: JSON.stringify({ ok: true, cookies: [] }), stderr: "", code: 0, timedOut: false };
  const rt = new KaliRuntime(docker);
  const opts = {
    campaignId: "camp_pw",
    runId: "run_pw_1",
    workspaceHost: join(dir, "workspace", "camp_pw"),
    dbPath: join(dir, "rionext.sqlite"),
    secretsPath: join(dir, "secrets.json"),
    artifactRoot: join(dir, "artifacts"),
    dataDir: dir,
    allowAssets: ["lab.internal"],
    network: "allowlist" as const,
    resolve: () => ["10.0.0.5"],
  };

  await rt.playwrightAsync(opts, {
    op: "set_headers",
    identity: "user_a",
    headers: { Authorization: "Bearer abc" },
  });
  const sent = JSON.parse(docker.lastInput ?? "{}") as Record<string, unknown>;
  assert.equal(sent.op, "set_headers");
  assert.equal(sent.session_id, "run_pw_1");
  assert.equal(sent.identity, "user_a");
  assert.equal(sent.shared_dir, "/workspace/shared/sessions");
  assert.deepEqual(sent.headers, { Authorization: "Bearer abc" });

  rt.closePlaywrightSession(opts);
  await new Promise((r) => setTimeout(r, 15));
  const closeSent = JSON.parse(docker.lastInput ?? "{}") as Record<string, unknown>;
  assert.equal(closeSent.op, "close");
  assert.equal(closeSent.session_id, "run_pw_1");
  assert.equal(closeSent.shared_dir, "/workspace/shared/sessions");
});

test("WP4-2: traffic-proxy records GET/POST JSONL and StorageService indexes, searches (FTS5+LIKE), and isolates campaigns", async () => {
  const dir = tmp("rn-traffic-");
  const wsA = join(dir, "workspace", "camp_a");
  const logPath = join(wsA, "shared", "traffic.jsonl");

  const targetServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      if (req.url?.startsWith("/api/v1/users")) {
        res.writeHead(200, { "content-type": "application/json", "x-role-check": "admin-list" });
        res.end(JSON.stringify({ users: [{ id: 1, role: "admin" }], auth: req.headers.authorization ?? null }));
        return;
      }
      if (req.url === "/api/v1/login" && req.method === "POST") {
        res.writeHead(201, { "content-type": "application/json", "set-cookie": "sid=abc123; HttpOnly" });
        res.end(JSON.stringify({ ok: true, echoed: body }));
        return;
      }
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    });
  });

  const targetPort = await listenEphemeral(targetServer);
  const proxyServer = createTrafficProxy({ logPath });
  const proxyPort = await listenEphemeral(proxyServer);

  const dbPath = join(dir, "rionext.sqlite");
  const store = new Store(dbPath);
  const storage = new StorageService(store, new ArtifactStore(join(dir, "artifacts")));

  try {
    // Health check
    const health = await fetch(`http://127.0.0.1:${proxyPort}/__rionext_health`);
    assert.equal(health.status, 200);
    assert.equal(await health.text(), "ok");

    // Proxy GET and POST
    const r1 = await proxyHttpRequest({
      proxyPort,
      method: "GET",
      targetUrl: `http://127.0.0.1:${targetPort}/api/v1/users?role=admin`,
      headers: { Authorization: "Bearer secret_token_xyz" },
    });
    assert.equal(r1.status, 200);
    assert.match(r1.body, /admin/);

    const r2 = await proxyHttpRequest({
      proxyPort,
      method: "POST",
      targetUrl: `http://127.0.0.1:${targetPort}/api/v1/login`,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "alice", password: "pw!" }),
    });
    assert.equal(r2.status, 201);

    assert.equal(existsSync(logPath), true);
    const lines = readFileSync(logPath, "utf8").trim().split("\n");
    assert.equal(lines.length, 2);

    // Search via StorageService (auto-ingests JSONL from workspace)
    const punctSearch = storage.searchHttpTraffic("camp_a", { query: "/api/v1/users?role=admin" });
    assert.equal(punctSearch.total_returned, 1);
    assert.equal(punctSearch.items[0]!.method, "GET");
    assert.equal(punctSearch.items[0]!.status, 200);

    // Search by Authorization header
    const authSearch = storage.searchHttpTraffic("camp_a", { query: "Authorization secret_token_xyz" });
    assert.equal(authSearch.total_returned, 1);
    const firstId = authSearch.items[0]!.traffic_id;

    // FTS5 hostile punctuation must never throw
    const hostileSearch = storage.searchHttpTraffic("camp_a", { query: 'OR AND "unbalanced (foo:bar) * ^' });
    assert.equal(hostileSearch.total_returned, 0);

    // Filter by method + status
    const postSearch = storage.searchHttpTraffic("camp_a", { method: "POST", status: 201, path_prefix: "/api/v1/" });
    assert.equal(postSearch.total_returned, 1);
    assert.equal(postSearch.items[0]!.path, "/api/v1/login");

    // getHttpTraffic returns full headers & bodies
    const full = storage.getHttpTraffic("camp_a", firstId);
    assert.ok(full);
    assert.equal(full.req_headers.authorization, "Bearer secret_token_xyz");
    assert.match(full.res_body, /admin/);

    // Incremental ingestion: send one more request and verify only 1 new record ingested
    await proxyHttpRequest({
      proxyPort,
      method: "GET",
      targetUrl: `http://127.0.0.1:${targetPort}/missing-page`,
    });
    assert.equal(storage.syncTrafficFromWorkspace("camp_a"), 1);
    assert.equal(storage.syncTrafficFromWorkspace("camp_a"), 0);

    // Strict cross-campaign isolation
    assert.equal(storage.getHttpTraffic("camp_b", firstId), null);
    assert.equal(storage.searchHttpTraffic("camp_b", { query: "secret_token_xyz" }).total_returned, 0);

    // Read-only store safety: never writes, can read existing rows cleanly
    const roStore = new Store(dbPath, { readOnly: true });
    const roStorage = new StorageService(roStore, new ArtifactStore(join(dir, "artifacts")));
    try {
      assert.equal(roStorage.syncTrafficFromWorkspace("camp_a"), 0);
      assert.equal(roStorage.getHttpTraffic("camp_a", firstId)?.id, firstId);
      assert.equal(roStorage.searchHttpTraffic("camp_a", { query: "secret_token_xyz" }).total_returned, 1);
    } finally {
      roStore.close();
    }
  } finally {
    store.close();
    await closeServer(proxyServer);
    await closeServer(targetServer);
  }
});

test("WP4-3: traffic_replay end-to-end IDOR/BAC flow, artifact dedup, egress & redirect SSRF defense, CRLF & cross-campaign checks", async () => {
  const dir = tmp("rn-replay-");
  const docker = new CustomFakeDockerCli();

  const seenCurlInvocations: Array<{ argv: string[]; input?: string }> = [];
  let redirectScenario: "idor" | "open_redirect_metadata" | "open_redirect_evil" | "in_scope_redirect" = "idor";

  docker.execResponder = (argv, opts) => {
    if (!argv.includes("curl")) return null;
    seenCurlInvocations.push({ argv: [...argv], input: opts?.input });
    const url = argv[argv.length - 1] ?? "";
    if (redirectScenario === "idor") {
      return {
        stdout:
          "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nX-Viewed-By: admin\r\n\r\n" +
          JSON.stringify({ secret: "admin-only-record", ok: true }),
        stderr: "",
        code: 0,
        timedOut: false,
      };
    }
    if (redirectScenario === "open_redirect_metadata") {
      return {
        stdout:
          "HTTP/1.1 302 Found\r\nLocation: http://169.254.169.254/latest/meta-data/\r\nContent-Length: 0\r\n\r\n",
        stderr: "",
        code: 0,
        timedOut: false,
      };
    }
    if (redirectScenario === "open_redirect_evil") {
      return {
        stdout: "HTTP/1.1 302 Found\r\nLocation: http://evil.com/steal\r\nContent-Length: 0\r\n\r\n",
        stderr: "",
        code: 0,
        timedOut: false,
      };
    }
    // in_scope_redirect: POST /login -> 302 /dashboard -> GET /dashboard 200
    if (url.endsWith("/login")) {
      return {
        stdout: "HTTP/1.1 302 Found\r\nLocation: /dashboard\r\nSet-Cookie: sid=logged_in\r\n\r\n",
        stderr: "",
        code: 0,
        timedOut: false,
      };
    }
    return {
      stdout: "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\nwelcome dashboard",
      stderr: "",
      code: 0,
      timedOut: false,
    };
  };

  let queuedTurns: ScriptedTurn[] = [];
  let turnIdx = 0;

  const engine = new Engine(makeRuntimeConfig(dir), {
    silent: true,
    maxCycles: 1,
    dockerCli: docker,
    kaliResolve: (host) => {
      if (host === "lab.internal") return ["10.0.0.8"];
      if (host === "169.254.169.254") return ["169.254.169.254"];
      if (host === "evil.com") return ["93.184.216.34"];
      return [host];
    },
    chooseExecute: ({ messages }) => {
      const turn = queuedTurns[turnIdx++] ?? { type: "text", text: "done" };
      if (turn.type === "tool_calls" && turn.calls[0]?.name === "finish_step") {
        // Pull the real observation_id from the prior submit_observation toolResult
        let obsId: string | null = null;
        for (let i = messages.length - 1; i >= 0; i--) {
          const m = messages[i] as { role?: string; toolName?: string; content?: Array<{ text?: string }> };
          if (m.role === "toolResult" && m.toolName === "submit_observation") {
            const text = (m.content ?? []).map((c) => c.text ?? "").join("");
            const parsed = JSON.parse(text) as { canonical_ids?: { observation_id?: string } };
            obsId = parsed.canonical_ids?.observation_id ?? null;
            break;
          }
        }
        return {
          type: "tool_calls",
          calls: [
            {
              name: "finish_step",
              arguments: {
                ...turn.calls[0].arguments,
                ...(obsId ? { evidence_refs: [obsId] } : {}),
              },
            },
          ],
        };
      }
      return turn;
    },
  });

  try {
    // Campaign A (Kali with open tool_allowlist so traffic_* tools are exposed)
    const specA = loadKaliSpec("camp_a");
    specA.tool_allowlist = [];
    engine.createCampaign(specA);
    engine.storage.setCampaignState("camp_a", "active", { kind: "user", id: "t" });

    // Campaign B (for cross-campaign isolation check)
    const specB = loadKaliSpec("camp_b");
    specB.tool_allowlist = [];
    engine.createCampaign(specB);
    engine.storage.setCampaignState("camp_b", "active", { kind: "user", id: "t" });

    // Verify legacy buildKaliFlagSpec with KALI_FLAG_TOOLS stays unchanged
    const flagSpec = buildKaliFlagSpec({ url: "http://lab.internal/", provider: "prv_t", model: "m" });
    assert.deepEqual(flagSpec.tool_allowlist, [...KALI_FLAG_TOOLS]);

    // Seed baseline proxy traffic in camp_a and camp_b
    const baseA = engine.storage.recordHttpTraffic("camp_a", {
      source: "proxy",
      method: "GET",
      url: "http://lab.internal/api/profile",
      status: 200,
      req_headers: {
        host: "lab.internal",
        cookie: "session=user_a",
        authorization: "Bearer tok_user_a",
        "x-keep": "yes",
      },
      res_headers: { "content-type": "application/json" },
      res_body: '{"user":"user_a"}',
      duration_ms: 15,
    });
    const baseB = engine.storage.recordHttpTraffic("camp_b", {
      source: "proxy",
      method: "GET",
      url: "http://lab.internal/secret-b",
      status: 200,
      req_headers: { authorization: "Bearer tok_camp_b" },
      res_body: '{"campaign":"b"}',
      duration_ms: 10,
    });

    // 3a: IDOR/BAC replay workflow + cross-campaign traffic_get/traffic_replay denial + out-of-scope + CRLF
    const lease1 = makeKaliLease(engine, "camp_a");
    const ctx1 = buildContextPack(engine.storage, lease1);
    assert.ok(ctx1.tool_names.includes("traffic_search"));
    assert.ok(ctx1.tool_names.includes("traffic_get"));
    assert.ok(ctx1.tool_names.includes("traffic_replay"));

    const toolResults: Array<{ name: string; isError: boolean; text: string }> = [];

    queuedTurns = [
      {
        type: "tool_calls",
        calls: [{ name: "traffic_search", arguments: { query: "/api/profile" } }],
      },
      {
        type: "tool_calls",
        calls: [{ name: "traffic_get", arguments: { traffic_id: baseA.id } }],
      },
      {
        type: "tool_calls",
        calls: [
          {
            name: "traffic_replay",
            arguments: {
              traffic_id: baseA.id,
              headers: { Cookie: "session=admin", Authorization: "Bearer tok_admin" },
            },
          },
        ],
      },
      // Cross-campaign traffic_get -> traffic_not_found
      {
        type: "tool_calls",
        calls: [{ name: "traffic_get", arguments: { traffic_id: baseB.id } }],
      },
      // Cross-campaign traffic_replay -> blocked in beforeToolCall with traffic_not_found
      {
        type: "tool_calls",
        calls: [{ name: "traffic_replay", arguments: { traffic_id: baseB.id } }],
      },
      // Out-of-scope URL -> blocked by egress_denied
      {
        type: "tool_calls",
        calls: [{ name: "traffic_replay", arguments: { method: "GET", url: "http://evil.com/steal" } }],
      },
      // Header CRLF injection -> blocked by invalid_input
      {
        type: "tool_calls",
        calls: [
          {
            name: "traffic_replay",
            arguments: {
              method: "GET",
              url: "http://lab.internal/api/profile",
              headers: { "X-Test": "a\r\nEvil: 1" },
            },
          },
        ],
      },
      {
        type: "tool_calls",
        calls: [
          {
            name: "submit_observation",
            arguments: {
              subject: "idor_replay_result",
              body: { replayed_from: baseA.id, status: 200 },
            },
          },
        ],
      },
      {
        type: "tool_calls",
        calls: [
          {
            name: "finish_step",
            arguments: {
              disposition: "resolved",
              summary: "checked replay flows",
              evidence_refs: [baseA.id],
            },
          },
        ],
      },
    ];
    turnIdx = 0;

    const origCreate = engine.factory.create.bind(engine.factory);
    let capturedWorker: ReturnType<typeof origCreate> | null = null;
    engine.factory.create = (mode, runId) => {
      const w = origCreate(mode, runId);
      capturedWorker = w;
      return w;
    };

    const outcome1 = await engine.runWorker(lease1);
    assert.equal(outcome1.reason, "resolved");

    const workerEvents = ((capturedWorker as unknown as { events?: Array<Record<string, unknown>> })?.events ?? []);
    for (const ev of workerEvents) {
      if (ev.type === "tool_execution_end") {
        const res = ev.result as { content?: Array<{ text?: string }> } | undefined;
        const text = (res?.content ?? []).map((c) => c.text ?? "").join("");
        toolResults.push({
          name: String(ev.toolName ?? ""),
          isError: Boolean(ev.isError),
          text,
        });
      }
    }

    // Only ONE curl command should have executed across all those calls (the valid IDOR replay!)
    assert.equal(seenCurlInvocations.length, 1, "blocked calls must never execute curl");
    const curlArgv = seenCurlInvocations[0]!.argv;
    assert.ok(curlArgv.includes("--path-as-is"));
    assert.ok(curlArgv.includes("Cookie: session=admin"));
    assert.ok(curlArgv.includes("Authorization: Bearer tok_admin"));
    assert.ok(curlArgv.includes("x-keep: yes"));
    assert.equal(curlArgv.some((a) => a.toLowerCase().includes("tok_user_a")), false, "baseline auth header overridden");
    assert.equal(curlArgv.some((a) => a.toLowerCase().includes("session=user_a")), false, "baseline cookie overridden");

    // Verify replay recorded in http_traffic with source='replay' and parent_id=baseA.id
    const replaySearch = engine.storage.searchHttpTraffic("camp_a", { source: "replay" });
    assert.equal(replaySearch.total_returned, 1);
    const replayRec = engine.storage.getHttpTraffic("camp_a", replaySearch.items[0]!.traffic_id)!;
    assert.equal(replayRec.source, "replay");
    assert.equal(replayRec.parent_id, baseA.id);
    assert.equal(replayRec.run_id, lease1.run_id);
    assert.equal(replayRec.status, 200);
    assert.match(replayRec.res_body, /admin-only-record/);

    // Verify single deduplicated artifact for the traffic_replay tool call
    const replayResultMsg = toolResults.find((r) => r.name === "traffic_replay" && !r.isError)!;
    assert.ok(replayResultMsg, "valid traffic_replay should succeed");
    const replayJson = JSON.parse(replayResultMsg.text) as { traffic_id: string; parent_id: string; artifact_id: string };
    assert.equal(replayJson.traffic_id, replayRec.id);
    assert.equal(replayJson.parent_id, baseA.id);
    assert.ok(replayJson.artifact_id);

    const replayObs = engine.storage
      .list("observations", "camp_a")
      .filter((o) => String(o.subject) === "tool_raw:traffic_replay");
    assert.equal(replayObs.length, 1);
    const obsRefs = JSON.parse(String(replayObs[0]!.artifact_refs_json)) as string[];
    assert.deepEqual(obsRefs, [replayJson.artifact_id], "afterToolCall must reuse traffic_replay artifact without duplicating");

    // Verify blocked/error tool results had expected reasons
    const blockedCrossGet = toolResults.find(
      (r) => r.name === "traffic_get" && r.text.includes("traffic_not_found"),
    );
    assert.ok(blockedCrossGet, "cross-campaign traffic_get must return traffic_not_found");
    assert.ok(blockedCrossGet.text.includes(baseB.id));

    const blockedReplays = toolResults.filter((r) => r.name === "traffic_replay" && r.isError);
    assert.equal(blockedReplays.length, 3);
    assert.ok(blockedReplays.some((r) => r.text.includes("traffic_not_found")));
    assert.ok(blockedReplays.some((r) => r.text.includes("egress_denied")));
    assert.ok(blockedReplays.some((r) => r.text.includes("invalid_input")));

    // 3c: Open-redirect to AWS metadata 169.254.169.254 -> hop 2 DENIED by egress_denied
    seenCurlInvocations.length = 0;
    redirectScenario = "open_redirect_metadata";
    const optsA = engine.kaliOpts("camp_a", "run_redir_meta");
    await assert.rejects(
      () =>
        engine.kali.replayTrafficAsync(optsA, {
          method: "GET",
          url: "http://lab.internal/redirect",
          follow_redirects: true,
        }),
      (err: unknown) => err instanceof DomainError && err.code === "egress_denied",
    );
    assert.equal(seenCurlInvocations.length, 1, "only hop 1 ran; hop 2 to metadata IP was denied before curl");

    // Open-redirect to http://evil.com/steal -> hop 2 DENIED by egress_denied
    seenCurlInvocations.length = 0;
    redirectScenario = "open_redirect_evil";
    await assert.rejects(
      () =>
        engine.kali.replayTrafficAsync(optsA, {
          method: "GET",
          url: "http://lab.internal/redirect",
          follow_redirects: true,
        }),
      (err: unknown) => err instanceof DomainError && err.code === "egress_denied",
    );
    assert.equal(seenCurlInvocations.length, 1, "only hop 1 ran; hop 2 to evil.com was denied before curl");

    // In-scope relative redirect: POST /login -> 302 /dashboard -> GET /dashboard (switches POST->GET, drops body)
    seenCurlInvocations.length = 0;
    redirectScenario = "in_scope_redirect";
    const redirOk = await engine.kali.replayTrafficAsync(optsA, {
      method: "POST",
      url: "http://lab.internal/login",
      headers: { "Content-Type": "application/json", "X-Trace": "1" },
      body: '{"u":"a"}',
      follow_redirects: true,
    });
    assert.equal(redirOk.code, 0);
    assert.equal(seenCurlInvocations.length, 2);
    // Hop 1 sent POST with body on stdin (never in argv)
    assert.ok(seenCurlInvocations[0]!.argv.includes("POST"));
    assert.ok(seenCurlInvocations[0]!.argv.includes("--data-binary"));
    assert.equal(seenCurlInvocations[0]!.input, '{"u":"a"}');
    assert.equal(seenCurlInvocations[0]!.argv.some((a) => a.includes('{"u":"a"}')), false, "body must never be in argv");
    // Hop 2 switched to GET without body or content-type
    assert.ok(seenCurlInvocations[1]!.argv.includes("GET"));
    assert.equal(seenCurlInvocations[1]!.argv.includes("--data-binary"), false);
    assert.equal(seenCurlInvocations[1]!.input, undefined);
    assert.equal(seenCurlInvocations[1]!.argv[seenCurlInvocations[1]!.argv.length - 1], "http://lab.internal/dashboard");

    const redirReceipt = JSON.parse(redirOk.stdout) as {
      ok: boolean;
      method: string;
      url: string;
      status: number;
      res_body: string;
      hops: number;
    };
    assert.equal(redirReceipt.ok, true);
    assert.equal(redirReceipt.method, "GET");
    assert.equal(redirReceipt.url, "http://lab.internal/dashboard");
    assert.equal(redirReceipt.status, 200);
    assert.equal(redirReceipt.res_body, "welcome dashboard");
    assert.equal(redirReceipt.hops, 1);
  } finally {
    engine.close();
  }
});

test("WP4-4: traffic_replay hardening (shorthand IPv4, internal ports, loopback redirect, header token, globoff, 6-hop limit, cross-origin auth strip, accept-encoding)", async () => {
  const dir = tmp("rn-replay-sec-");
  const docker = new CustomFakeDockerCli();

  const seenCurlInvocations: Array<{ argv: string[]; input?: string }> = [];
  let scenario:
    | "ok"
    | "redir_loopback"
    | "redir_shorthand"
    | "redir_6hops"
    | "redir_cross_origin" = "ok";

  docker.execResponder = (argv, opts) => {
    if (!argv.includes("curl")) return null;
    seenCurlInvocations.push({ argv: [...argv], input: opts?.input });
    const url = argv[argv.length - 1] ?? "";
    if (scenario === "redir_loopback") {
      return {
        stdout: "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:8080/internal\r\n\r\n",
        stderr: "",
        code: 0,
        timedOut: false,
      };
    }
    if (scenario === "redir_shorthand") {
      return {
        stdout: "HTTP/1.1 302 Found\r\nLocation: http://0x7f000001/admin\r\n\r\n",
        stderr: "",
        code: 0,
        timedOut: false,
      };
    }
    if (scenario === "redir_6hops") {
      return {
        stdout: `HTTP/1.1 302 Found\r\nLocation: http://lab.internal/hop/${seenCurlInvocations.length}\r\n\r\n`,
        stderr: "",
        code: 0,
        timedOut: false,
      };
    }
    if (scenario === "redir_cross_origin") {
      if (url.startsWith("http://lab.internal/")) {
        return {
          stdout: "HTTP/1.1 302 Found\r\nLocation: http://sub.lab.internal/final\r\n\r\n",
          stderr: "",
          code: 0,
          timedOut: false,
        };
      }
      return {
        stdout: "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\ncross-origin-ok",
        stderr: "",
        code: 0,
        timedOut: false,
      };
    }
    return {
      stdout: "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\nplain-body",
      stderr: "",
      code: 0,
      timedOut: false,
    };
  };

  let queuedTurns: ScriptedTurn[] = [];
  let turnIdx = 0;
  const engine = new Engine(makeRuntimeConfig(dir), {
    silent: true,
    maxCycles: 1,
    dockerCli: docker,
    kaliResolve: (host) => {
      if (host === "lab.internal" || host === "sub.lab.internal") return ["10.0.0.8"];
      return [host];
    },
    chooseExecute: () => queuedTurns[turnIdx++] ?? { type: "text", text: "done" },
  });

  try {
    const spec = loadKaliSpec("camp_sec");
    spec.tool_allowlist = [];
    engine.createCampaign(spec);
    engine.storage.setCampaignState("camp_sec", "active", { kind: "user", id: "t" });
    const opts = engine.kaliOpts("camp_sec", "run_sec_1");

    // 1. Shorthand IPv4 targets rejected before URL normalization
    for (const badUrl of [
      "http://0x7f000001/",
      "http://127.1/",
      "http://2130706433/",
      "http://0177.0.0.1/",
    ]) {
      await assert.rejects(
        () => engine.kali.replayTrafficAsync(opts, { method: "GET", url: badUrl }),
        (err: unknown) => err instanceof DomainError && err.code === "egress_denied",
        `shorthand IPv4 ${badUrl} must be denied`,
      );
    }
    assert.equal(seenCurlInvocations.length, 0);

    // 2. Internal container daemon loopback ports (18765, 18766) denied
    for (const badPortUrl of [
      "http://127.0.0.1:18765/",
      "http://127.0.0.1:18766/",
      "http://localhost:18765/health",
      "http://[::1]:18766/",
    ]) {
      await assert.rejects(
        () => engine.kali.replayTrafficAsync(opts, { method: "GET", url: badPortUrl }),
        (err: unknown) => err instanceof DomainError && err.code === "egress_denied",
        `internal daemon port ${badPortUrl} must be denied`,
      );
    }
    assert.equal(seenCurlInvocations.length, 0);

    // 3. Cross-origin redirect from non-loopback target to loopback 127.0.0.1:8080 denied
    scenario = "redir_loopback";
    await assert.rejects(
      () =>
        engine.kali.replayTrafficAsync(opts, {
          method: "GET",
          url: "http://lab.internal/start",
          follow_redirects: true,
        }),
      (err: unknown) => err instanceof DomainError && err.code === "egress_denied",
    );
    assert.equal(seenCurlInvocations.length, 1, "redirect to loopback must be blocked before hop 2 curl");

    // 4. Shorthand IPv4 redirect location denied
    seenCurlInvocations.length = 0;
    scenario = "redir_shorthand";
    await assert.rejects(
      () =>
        engine.kali.replayTrafficAsync(opts, {
          method: "GET",
          url: "http://lab.internal/start",
          follow_redirects: true,
        }),
      (err: unknown) => err instanceof DomainError && err.code === "egress_denied",
    );
    assert.equal(seenCurlInvocations.length, 1);

    // 5. Invalid RFC 7230 header name (@/etc/passwd, semicolon, control char value) rejected
    seenCurlInvocations.length = 0;
    const badHeaderCases: Array<Record<string, string>> = [
      { "@/etc/passwd": "1" },
      { "X-Bad;Name": "1" },
      { "X-Good": "val\x00nul" },
      { "X-Good": "val\x7fdel" },
    ];
    for (const badHeaders of badHeaderCases) {
      await assert.rejects(
        () =>
          engine.kali.replayTrafficAsync(opts, {
            method: "GET",
            url: "http://lab.internal/api",
            headers: badHeaders,
          }),
        (err: unknown) => err instanceof DomainError && err.code === "invalid_input",
      );
    }
    assert.equal(seenCurlInvocations.length, 0);

    // 6. URL with [1-10] brackets passes -g and -- immediately before normalized URL
    scenario = "ok";
    const bracketRes = await engine.kali.replayTrafficAsync(opts, {
      method: "GET",
      url: "http://lab.internal/items[1-10]",
    });
    assert.equal(bracketRes.code, 0);
    assert.equal(seenCurlInvocations.length, 1);
    const argv = seenCurlInvocations[0]!.argv;
    assert.ok(argv.includes("-g"), "curl argv must include -g (--globoff)");
    assert.equal(argv[argv.length - 2], "--", "curl argv must place -- immediately before url");
    assert.equal(argv[argv.length - 1], "http://lab.internal/items[1-10]");

    // 7. 6-hop redirect exceeds maxHops = 5 and throws DomainError("redirect_limit")
    seenCurlInvocations.length = 0;
    scenario = "redir_6hops";
    await assert.rejects(
      () =>
        engine.kali.replayTrafficAsync(opts, {
          method: "GET",
          url: "http://lab.internal/hop/0",
          follow_redirects: true,
        }),
      (err: unknown) => err instanceof DomainError && err.code === "redirect_limit",
    );
    assert.equal(seenCurlInvocations.length, 6, "initial request + 5 followed hops before 6th redirect throws");

    // 8. Cross-origin redirect between allowed origins strips Authorization and Cookie
    seenCurlInvocations.length = 0;
    scenario = "redir_cross_origin";
    const crossOriginRes = await engine.kali.replayTrafficAsync(opts, {
      method: "GET",
      url: "http://lab.internal/start",
      headers: {
        Authorization: "Bearer secret",
        Cookie: "sid=secret",
        "X-Keep": "ok",
      },
      follow_redirects: true,
    });
    assert.equal(crossOriginRes.code, 0);
    assert.equal(seenCurlInvocations.length, 2);
    const hop2Argv = seenCurlInvocations[1]!.argv;
    assert.equal(hop2Argv.some((a) => a.toLowerCase().includes("authorization:")), false);
    assert.equal(hop2Argv.some((a) => a.toLowerCase().includes("cookie:")), false);
    assert.ok(hop2Argv.includes("X-Keep: ok"));

    // 9. accept-encoding is stripped from baseline traffic headers during traffic_replay
    seenCurlInvocations.length = 0;
    scenario = "ok";
    const baseGzip = engine.storage.recordHttpTraffic("camp_sec", {
      source: "proxy",
      method: "GET",
      url: "http://lab.internal/page",
      status: 200,
      req_headers: {
        "accept-encoding": "gzip, deflate, br",
        "x-custom": "keepme",
      },
      res_body: "ok",
    });
    const lease = makeKaliLease(engine, "camp_sec");
    queuedTurns = [
      {
        type: "tool_calls",
        calls: [{ name: "traffic_replay", arguments: { traffic_id: baseGzip.id } }],
      },
      {
        type: "tool_calls",
        calls: [
          {
            name: "finish_step",
            arguments: { disposition: "resolved", summary: "checked accept-encoding strip" },
          },
        ],
      },
    ];
    turnIdx = 0;
    await engine.runWorker(lease);
    assert.equal(seenCurlInvocations.length, 1);
    const replayArgv = seenCurlInvocations[0]!.argv;
    assert.equal(
      replayArgv.some((a) => a.toLowerCase().includes("accept-encoding")),
      false,
      "accept-encoding must be stripped from replay baseline headers",
    );
    assert.ok(replayArgv.includes("x-custom: keepme"));
  } finally {
    engine.close();
  }
});

test("WP4-5: pw-daemon corrupted storageState resilience, shared_dir traversal rejection, close race, and per-campaign contest traffic routing", async () => {
  const contestDir = tmp("rn-contest-");
  const wsRoot = join(contestDir, "workspace");
  const campAShared = join(wsRoot, "camp_a", "shared");
  const campBShared = join(wsRoot, "camp_b", "shared");
  const campASessions = join(campAShared, "sessions");
  const campBSessions = join(campBShared, "sessions");
  const defaultLogPath = join(wsRoot, "shared", "traffic.jsonl");
  mkdirSync(campASessions, { recursive: true });
  mkdirSync(campBSessions, { recursive: true });

  // Corrupted & wrong-shape storageState files
  writeFileSync(join(campASessions, "corrupt.json"), "{truncated-json", "utf8");
  writeFileSync(join(campASessions, "badshape.json"), JSON.stringify({ cookies: "not-array" }), "utf8");

  // Upstream target server that records whether proxy-authorization leaked
  let upstreamSawProxyAuth = false;
  const targetServer = createServer((req, res) => {
    if (req.headers["proxy-authorization"]) {
      upstreamSawProxyAuth = true;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ path: req.url }));
  });
  const targetPort = await listenEphemeral(targetServer);

  const proxyServer = createTrafficProxy({ logPath: defaultLogPath, allowedRoot: wsRoot });
  const proxyPort = await listenEphemeral(proxyServer);

  // Mock browser with optional slow newContext gate to test op === "close" race
  const mock = createMockBrowser();
  let gateRelease: (() => void) | null = null;
  let blockNextContext = false;
  const origNewContext = mock.browser.newContext.bind(mock.browser);
  mock.browser.newContext = async (opts: Record<string, unknown> = {}) => {
    if (blockNextContext) {
      blockNextContext = false;
      await new Promise<void>((r) => {
        gateRelease = r;
      });
    }
    return origNewContext(opts);
  };

  const { server: pwServer, controller } = createPlaywrightServer({
    launchBrowser: async () => mock.browser,
    allowedRoot: wsRoot,
    defaultSharedDir: join(wsRoot, "shared", "sessions"),
    proxyHealthUrl: `http://127.0.0.1:${proxyPort}/__rionext_health`,
    defaultProxyUrl: `http://127.0.0.1:${proxyPort}`,
  });
  const pwPort = await listenEphemeral(pwServer);
  const pwUrl = `http://127.0.0.1:${pwPort}/`;

  const dbPath = join(contestDir, "rionext.sqlite");
  const store = new Store(dbPath);
  const storage = new StorageService(store, new ArtifactStore(join(contestDir, "artifacts")));

  try {
    // 1. Corrupted storageState JSON files are ignored cleanly without throwing
    const corruptRes = await postJson(pwUrl, {
      op: "cookies",
      session_id: "default",
      identity: "corrupt",
      shared_dir: campASessions,
    });
    assert.equal(corruptRes.ok, true);
    assert.equal(mock.contextCreations[mock.contextCreations.length - 1]?.storageState, undefined);

    const badShapeRes = await postJson(pwUrl, {
      op: "cookies",
      session_id: "default",
      identity: "badshape",
      shared_dir: campASessions,
    });
    assert.equal(badShapeRes.ok, true);
    assert.equal(mock.contextCreations[mock.contextCreations.length - 1]?.storageState, undefined);

    // 2. shared_dir and run_dir traversal / outside allowedRoot rejected
    for (const badDir of [
      `${campASessions}/../../../etc`,
      "/etc/passwd",
      `${campASessions}\0evil`,
    ]) {
      const rej = await postJson(pwUrl, {
        op: "status",
        session_id: "default",
        shared_dir: badDir,
      });
      assert.equal(rej.ok, false, `shared_dir ${badDir} must be rejected`);
    }

    const badRunDir = await postJson(pwUrl, {
      op: "screenshot",
      session_id: "default",
      identity: "corrupt",
      shared_dir: campASessions,
      run_dir: "/tmp/outside-workspace",
    });
    assert.equal(badRunDir.ok, false);

    // 3. Invalid RFC 7230 header name in set_headers rejected
    const badPwHeader = await postJson(pwUrl, {
      op: "set_headers",
      session_id: "default",
      identity: "corrupt",
      shared_dir: campASessions,
      headers: { "@/etc/passwd": "1" },
    });
    assert.equal(badPwHeader.ok, false);

    // 4. Two campaigns both using default session_id do not collide AND get distinct proxy usernames
    const campACookies = await postJson(pwUrl, {
      op: "set_cookies",
      session_id: "default",
      identity: "user_1",
      shared_dir: campASessions,
      cookies: [{ name: "c", value: "from_camp_a", url: "http://target.local" }],
    });
    assert.equal(campACookies.ok, true);
    const proxyOptsA = mock.contextCreations[mock.contextCreations.length - 1]?.proxy as {
      server: string;
      username: string;
      password: string;
    };
    assert.equal(proxyOptsA.server, `http://127.0.0.1:${proxyPort}`);
    assert.equal(proxyOptsA.username, Buffer.from(campAShared, "utf8").toString("base64url"));
    assert.equal(proxyOptsA.password, "pw");

    const campBCookies = await postJson(pwUrl, {
      op: "set_cookies",
      session_id: "default",
      identity: "user_1",
      shared_dir: campBSessions,
      cookies: [{ name: "c", value: "from_camp_b", url: "http://target.local" }],
    });
    assert.equal(campBCookies.ok, true);
    const proxyOptsB = mock.contextCreations[mock.contextCreations.length - 1]?.proxy as {
      server: string;
      username: string;
      password: string;
    };
    assert.equal(proxyOptsB.username, Buffer.from(campBShared, "utf8").toString("base64url"));

    // Verify zero session collision when reading cookies back for same session_id + identity
    const checkA = (await postJson(pwUrl, {
      op: "cookies",
      session_id: "default",
      identity: "user_1",
      shared_dir: campASessions,
    })) as { cookies: MockCookie[] };
    const checkB = (await postJson(pwUrl, {
      op: "cookies",
      session_id: "default",
      identity: "user_1",
      shared_dir: campBSessions,
    })) as { cookies: MockCookie[] };
    assert.equal(checkA.cookies[0]?.value, "from_camp_a");
    assert.equal(checkB.cookies[0]?.value, "from_camp_b");

    // 5. Close racing with in-flight newContext waits for start and closes the created context
    blockNextContext = true;
    const inflightStart = postJson(pwUrl, {
      op: "cookies",
      session_id: "race_run",
      identity: "racer",
      shared_dir: campASessions,
    });
    // Allow ensurePage to enter newContext gate
    await new Promise((r) => setTimeout(r, 30));
    const closePromise = postJson(pwUrl, {
      op: "close",
      session_id: "race_run",
      shared_dir: campASessions,
    });
    await new Promise((r) => setTimeout(r, 20));
    const releaseGate = gateRelease as (() => void) | null;
    assert.ok(releaseGate, "newContext should be parked at gate");
    releaseGate();
    const [startRes, closeRes] = await Promise.all([inflightStart, closePromise]);
    assert.equal(startRes.ok, true);
    assert.equal(closeRes.ok, true);
    assert.equal(closeRes.closed_count, 1, "close must await in-flight start and close it");

    // 6. Per-campaign contest traffic proxy routing via Proxy-Authorization
    const authA = `Basic ${Buffer.from(`${proxyOptsA.username}:${proxyOptsA.password}`, "utf8").toString("base64")}`;
    const authB = `Basic ${Buffer.from(`${proxyOptsB.username}:${proxyOptsB.password}`, "utf8").toString("base64")}`;
    const badTraversalUser = Buffer.from("/etc/passwd", "utf8").toString("base64url");
    const authBad = `Basic ${Buffer.from(`${badTraversalUser}:pw`, "utf8").toString("base64")}`;

    await proxyHttpRequest({
      proxyPort,
      method: "GET",
      targetUrl: `http://127.0.0.1:${targetPort}/camp-a-only`,
      headers: { "Proxy-Authorization": authA },
    });
    await proxyHttpRequest({
      proxyPort,
      method: "GET",
      targetUrl: `http://127.0.0.1:${targetPort}/camp-b-only`,
      headers: { "Proxy-Authorization": authB },
    });
    await proxyHttpRequest({
      proxyPort,
      method: "GET",
      targetUrl: `http://127.0.0.1:${targetPort}/fallback-check`,
      headers: { "Proxy-Authorization": authBad },
    });

    assert.equal(upstreamSawProxyAuth, false, "traffic-proxy must strip Proxy-Authorization before forwarding upstream");
    assert.equal(existsSync(join(campAShared, "traffic.jsonl")), true);
    assert.equal(existsSync(join(campBShared, "traffic.jsonl")), true);
    assert.equal(existsSync(defaultLogPath), true);

    // StorageService.searchHttpTraffic ingests per-campaign workspace logs with zero cross-campaign mixing
    const resA = storage.searchHttpTraffic("camp_a", { query: "camp-a-only" });
    assert.equal(resA.total_returned, 1);
    assert.equal(storage.searchHttpTraffic("camp_a", { query: "camp-b-only" }).total_returned, 0);

    const resB = storage.searchHttpTraffic("camp_b", { query: "camp-b-only" });
    assert.equal(resB.total_returned, 1);
    assert.equal(storage.searchHttpTraffic("camp_b", { query: "camp-a-only" }).total_returned, 0);
  } finally {
    store.close();
    await controller.shutdown();
    await closeServer(pwServer);
    await closeServer(proxyServer);
    await closeServer(targetServer);
  }
});
