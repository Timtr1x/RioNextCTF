import assert from "node:assert/strict";
import { test } from "node:test";
import {
  TSecBenchClient,
  TSecBenchError,
  type TSecBenchApi,
  type TSecChallenge,
  type TSecSubmitResult,
} from "../../src/tsecbench/api.ts";

const VPN_URL = "http://10.0.100.58";
const BASE_URL = "https://api.example.test";
const TOKEN = "tok-test";
const ROOT = "/openapi/v1/challenges/";
const LIST_PATH = ROOT.slice(0, -1);

interface RecordedCall {
  url: string;
  init: RequestInit | undefined;
  index: number;
}
type Responder = (call: RecordedCall) => Response | Promise<Response>;

interface HarnessOptions {
  token?: string;
  baseUrl?: string;
  vpnUrl?: string;
  retries?: number;
  timeoutMs?: number;
}

interface Harness {
  client: TSecBenchClient;
  calls: RecordedCall[];
  logs: string[];
  sleeps: number[];
}

function jsonRsp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function header(call: RecordedCall, name: string): string | null {
  return new Headers(call.init?.headers ?? {}).get(name);
}

function platformCalls(calls: RecordedCall[]): RecordedCall[] {
  return calls.filter((call) => call.url !== VPN_URL);
}

function withVpn(responder: Responder): Responder {
  return (call) => call.url === VPN_URL ? jsonRsp({ status: "ok" }) : responder(call);
}

function harness(responder: Responder, opts: HarnessOptions = {}): Harness {
  const calls: RecordedCall[] = [];
  const logs: string[] = [];
  const sleeps: number[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const call: RecordedCall = { url: String(input), init, index: calls.length };
    calls.push(call);
    return responder(call);
  };
  const client = new TSecBenchClient({
    token: opts.token ?? TOKEN,
    baseUrl: opts.baseUrl ?? BASE_URL,
    vpnUrl: opts.vpnUrl,
    fetchFn,
    timeoutMs: opts.timeoutMs ?? 100,
    retries: opts.retries ?? 1,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    onLog: (line) => {
      logs.push(line);
    },
  });
  return { client, calls, logs, sleeps };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("expected promise to reject");
}

const SUBMIT_FALSE: TSecSubmitResult = {
  correct: false,
  awarded: 0,
  cumulative_score: 25,
  correct_flag_count: 1,
  total_flag_count: 3,
  matched_flag_index: null,
};

const CHALLENGE_ROW = {
  unique_code: "ch-1",
  description: "Find the flag",
  difficulty: "easy",
  level: "2",
  total_score: "100",
  flag_count: "3",
  correct_flag_count: "1",
  is_completed: "false",
  container_status: "available",
  container_addr: ["tcp://a.example:9001", "http://b.example:8080"],
  extra: "ignored",
};

const EXPECTED_CHALLENGE: TSecChallenge = {
  unique_code: "ch-1",
  description: "Find the flag",
  difficulty: "easy",
  level: 2,
  total_score: 100,
  flag_count: 3,
  correct_flag_count: 1,
  is_completed: false,
  container_status: "available",
  container_addr: ["tcp://a.example:9001", "http://b.example:8080"],
};

test("client validates and trims configuration", async () => {
  const badConfigs = [
    { token: " ", baseUrl: BASE_URL },
    { token: TOKEN, baseUrl: " " },
    { token: TOKEN, baseUrl: "ftp://api.example.test" },
  ];
  for (const config of badConfigs) {
    assert.throws(
      () => new TSecBenchClient({
        ...config,
        fetchFn: async () => jsonRsp({ status: "ok" }),
      }),
      (err: unknown) => err instanceof TSecBenchError && err.code === "config_error",
    );
  }

  const h = harness(withVpn(() => jsonRsp([])), {
    token: `  ${TOKEN}  `,
    baseUrl: `  ${BASE_URL}/  `,
  });
  await h.client.listChallenges();
  const call = platformCalls(h.calls)[0]!;
  assert.equal(new URL(call.url).origin, BASE_URL);
  assert.equal(new URL(call.url).pathname, LIST_PATH);
  assert.equal(header(call, "BENCHMARK_TOKEN"), TOKEN);
});

test("default VPN preflight is one exact GET and is cached", async () => {
  const h = harness(withVpn(() => jsonRsp([])));
  await h.client.preflightVpn();
  await h.client.preflightVpn();
  await h.client.listChallenges();

  assert.equal(h.calls.length, 2, "one VPN GET plus one platform GET");
  const vpn = h.calls[0]!;
  assert.equal(vpn.url, VPN_URL);
  assert.equal(vpn.init?.method, "GET");
  assert.equal(vpn.init?.body ?? null, null);
  assert.equal(header(vpn, "BENCHMARK_TOKEN"), null);
  assert.equal(header(vpn, "accept"), "application/json");
  const platform = h.calls[1]!;
  assert.equal(new URL(platform.url).pathname, LIST_PATH);
  assert.equal(header(platform, "BENCHMARK_TOKEN"), TOKEN);
  assert.ok(h.logs.every((line) => !line.includes(TOKEN)));

  const customVpn = "http://vpn.example.test/health";
  const custom = harness(
    (call) => call.url === customVpn ? jsonRsp({ status: "ok" }) : jsonRsp([]),
    { vpnUrl: customVpn },
  );
  await custom.client.listChallenges();
  assert.equal(custom.calls[0]!.url, customVpn);
  assert.equal(custom.calls[0]!.init?.method, "GET");
});

test("VPN failures are fail-closed with no retries or platform fallback", async () => {
  const failures: Array<{ name: string; responder: Responder }> = [
    { name: "non-200", responder: () => jsonRsp({ status: "ok" }, 503) },
    { name: "bad status", responder: () => jsonRsp({ status: "down" }) },
    {
      name: "non-JSON",
      responder: () => new Response("gateway", {
        status: 200,
        headers: { "content-type": "text/plain" },
      }),
    },
    { name: "JSON array", responder: () => jsonRsp([{ status: "ok" }]) },
    {
      name: "network",
      responder: () => {
        throw new Error("socket hangup");
      },
    },
  ];

  for (const failure of failures) {
    const h = harness(failure.responder, { retries: 4 });
    const first = await rejection(h.client.preflightVpn());
    assert.ok(first instanceof TSecBenchError, failure.name);
    assert.equal(first.retryable, false, failure.name);
    const second = await rejection(h.client.listChallenges());
    assert.ok(second instanceof TSecBenchError, failure.name);
    assert.equal(h.calls.length, 1, failure.name);
    assert.equal(h.calls[0]!.url, VPN_URL, failure.name);
    assert.equal(h.calls[0]!.init?.method, "GET", failure.name);
    assert.deepEqual(h.sleeps, [], failure.name);
  }
});

test("platform calls use exact methods, paths, header, query and JSON body", async () => {
  const code = "ch-1 &?";
  const flag = "flag{x}";
  const responder = withVpn((call) => {
    const path = new URL(call.url).pathname;
    if (path === LIST_PATH) return jsonRsp([]);
    if (path === `${ROOT}start`) {
      return jsonRsp({ unique_code: code, container_addr: ["tcp://a:1", "tcp://b:2"] });
    }
    if (path === `${ROOT}hint`) return jsonRsp({ unique_code: code, hint: "try harder" });
    if (path === `${ROOT}submit`) return jsonRsp(SUBMIT_FALSE);
    if (path === `${ROOT}close`) return jsonRsp({ unique_code: code, closed: true });
    throw new Error(`unexpected path ${path}`);
  });
  const h = harness(responder);
  const api: TSecBenchApi = h.client;
  await api.preflightVpn();

  assert.deepEqual(await api.listChallenges(), []);
  assert.deepEqual(await api.startChallenge(code), {
    unique_code: code,
    container_addr: ["tcp://a:1", "tcp://b:2"],
  });
  assert.deepEqual(await api.getHint(code), { unique_code: code, hint: "try harder" });
  assert.deepEqual(await api.submitFlag(code, flag), SUBMIT_FALSE);
  assert.deepEqual(await api.closeChallenge(code), { unique_code: code, closed: true });

  const calls = platformCalls(h.calls);
  assert.equal(calls.length, 5);
  assert.deepEqual(calls.map((call) => call.init?.method), ["GET", "POST", "GET", "POST", "POST"]);
  assert.deepEqual(calls.map((call) => new URL(call.url).pathname), [
    LIST_PATH,
    `${ROOT}start`,
    `${ROOT}hint`,
    `${ROOT}submit`,
    `${ROOT}close`,
  ]);
  for (const call of calls) {
    assert.equal(header(call, "BENCHMARK_TOKEN"), TOKEN);
    assert.equal(header(call, "accept"), "application/json");
  }
  for (const index of [1, 2, 4]) {
    const parsed = new URL(calls[index]!.url);
    assert.equal(parsed.searchParams.get("unique_code"), code);
    assert.deepEqual(Array.from(parsed.searchParams.keys()), ["unique_code"]);
  }
  assert.equal(new URL(calls[0]!.url).search, "");
  assert.equal(new URL(calls[3]!.url).search, "");
  assert.equal(calls[1]!.init?.body ?? null, null);
  assert.equal(calls[4]!.init?.body ?? null, null);
  assert.equal(header(calls[1]!, "content-type"), null);
  assert.equal(header(calls[4]!, "content-type"), null);
  assert.equal(header(calls[3]!, "content-type"), "application/json");
  assert.deepEqual(JSON.parse(String(calls[3]!.init?.body)), { unique_code: code, flag });
  assert.ok(h.logs.every((line) => !line.includes(TOKEN)));
});

test("list accepts a top-level array and preserves multiple addresses", async () => {
  const h = harness(withVpn(() => jsonRsp([
    CHALLENGE_ROW,
    { ...CHALLENGE_ROW, unique_code: "ch-2" },
    { ...CHALLENGE_ROW, unique_code: "ch-null", description: null },
  ])));
  const challenges = await h.client.listChallenges();
  assert.equal(challenges.length, 3);
  assert.deepEqual(challenges[0], EXPECTED_CHALLENGE);
  assert.deepEqual(challenges[1]!.container_addr, [
    "tcp://a.example:9001",
    "http://b.example:8080",
  ]);
  assert.equal(challenges[2]!.description, "");
});

test("list rejects envelopes and malformed rows instead of dropping challenges", async () => {
  const envelope = harness(withVpn(() => jsonRsp({ data: [CHALLENGE_ROW] })));
  const envelopeErr = await rejection(envelope.client.listChallenges());
  assert.ok(envelopeErr instanceof TSecBenchError);
  assert.equal(envelopeErr.code, "protocol_error");
  assert.equal(envelopeErr.retryable, false);
  assert.equal(platformCalls(envelope.calls).length, 1);

  const malformed = harness(withVpn(() => jsonRsp([
    CHALLENGE_ROW,
    { ...CHALLENGE_ROW, level: "not-a-number" },
  ])));
  const malformedErr = await rejection(malformed.client.listChallenges());
  assert.ok(malformedErr instanceof TSecBenchError);
  assert.equal(malformedErr.code, "protocol_error");
  assert.equal(platformCalls(malformed.calls).length, 1);
  assert.deepEqual(malformed.sleeps, []);
});

test("200 correct:false is a normal submit result", async () => {
  const full = harness(withVpn(() => jsonRsp(SUBMIT_FALSE)));
  assert.deepEqual(await full.client.submitFlag("q", "flag{x}"), SUBMIT_FALSE);

  const minimal = harness(withVpn(() => jsonRsp({ correct: false })));
  assert.deepEqual(await minimal.client.submitFlag("q", "x"), {
    correct: false,
    awarded: 0,
    cumulative_score: 0,
    correct_flag_count: 0,
    total_flag_count: 0,
    matched_flag_index: null,
  });
});

test("correct submit requires authoritative flag progress", async () => {
  const h = harness(withVpn(() => jsonRsp({ correct: true, awarded: 50, cumulative_score: 50 })));
  const err = await rejection(h.client.submitFlag("q", "flag{x}"));
  assert.ok(err instanceof TSecBenchError);
  assert.equal(err.code, "protocol_error");
  assert.equal(err.retryable, false);
});

test("business errors surface code/status/detail and terminal codes are never retried", async () => {
  for (const code of ["task_not_found", "challenge_not_found", "invalid_state", "duplicate"]) {
    const h = harness(
      withVpn(() => jsonRsp({ code, message: "blocked", detail: { reason: "terminal" } }, 503)),
      { retries: 4 },
    );
    const err = await rejection(h.client.listChallenges());
    assert.ok(err instanceof TSecBenchError, code);
    assert.equal(err.code, code);
    assert.equal(err.httpStatus, 503);
    assert.equal(err.retryable, false);
    assert.deepEqual(err.detail, { reason: "terminal" });
    assert.match(err.message, /blocked/);
    assert.equal(platformCalls(h.calls).length, 1, code);
    assert.deepEqual(h.sleeps, [], code);
  }

  const duplicate = harness(
    withVpn(() => jsonRsp({ code: "duplicate", message: "already submitted", detail: "flag seen" }, 409)),
    { retries: 4 },
  );
  const duplicateErr = await rejection(duplicate.client.submitFlag("q", "f"));
  assert.ok(duplicateErr instanceof TSecBenchError);
  assert.equal(duplicateErr.httpStatus, 409);
  assert.equal(duplicateErr.code, "duplicate");
  assert.equal(duplicateErr.detail, "flag seen");
  assert.match(duplicateErr.message, /already submitted/);
  assert.equal(platformCalls(duplicate.calls).length, 1);
  assert.deepEqual(duplicate.sleeps, []);

  const okBusiness = harness(
    withVpn(() => jsonRsp({ code: "duplicate", message: "already submitted", detail: "flag seen" })),
    { retries: 4 },
  );
  const okBusinessErr = await rejection(okBusiness.client.submitFlag("q", "f"));
  assert.ok(okBusinessErr instanceof TSecBenchError);
  assert.equal(okBusinessErr.httpStatus, 200);
  assert.equal(okBusinessErr.code, "duplicate");
  assert.equal(platformCalls(okBusiness.calls).length, 1);
});

test("503 and network failures use bounded exponential backoff then succeed", async () => {
  let platformAttempts = 0;
  const h = harness(
    withVpn(() => {
      platformAttempts++;
      if (platformAttempts === 1) {
        return jsonRsp({ code: "resource_unavailable", message: "busy", detail: "try later" }, 503);
      }
      if (platformAttempts === 2) throw new Error("socket hangup");
      return jsonRsp(SUBMIT_FALSE);
    }),
    { retries: 3 },
  );

  assert.deepEqual(await h.client.submitFlag("q", "f"), SUBMIT_FALSE);
  assert.equal(platformCalls(h.calls).length, 3);
  assert.equal(h.sleeps.length, 2);
  assert.ok(h.sleeps[0]! > 0);
  assert.ok(h.sleeps[1]! > h.sleeps[0]!);
  assert.ok(h.sleeps.every((ms) => ms > 0 && ms <= 1_000));
});

test("FastAPI 422 is surfaced with status, detail and no retry", async () => {
  const detail = [{
    loc: ["body", "flag"],
    msg: "Field required",
    type: "value_error.missing",
  }];
  const h = harness(withVpn(() => jsonRsp({ detail }, 422)), { retries: 4 });
  const err = await rejection(h.client.submitFlag("q", "f"));
  assert.ok(err instanceof TSecBenchError);
  assert.equal(err.httpStatus, 422);
  assert.equal(err.code, "validation_error");
  assert.equal(err.retryable, false);
  assert.deepEqual(err.detail, detail);
  assert.match(err.message, /Field required/);
  assert.equal(platformCalls(h.calls).length, 1);
  assert.deepEqual(h.sleeps, []);
});

test("flag length is validated before preflight and platform requests", async () => {
  for (const badFlag of ["", "x".repeat(4_097)]) {
    const h = harness(withVpn(() => jsonRsp(SUBMIT_FALSE)));
    const err = await rejection(h.client.submitFlag("q", badFlag));
    assert.ok(err instanceof TSecBenchError);
    assert.equal(err.code, "invalid_flag");
    assert.equal(h.calls.length, 0);
    assert.deepEqual(h.sleeps, []);
  }

  const h = harness(withVpn(() => jsonRsp(SUBMIT_FALSE)));
  await h.client.submitFlag("q", "x");
  await h.client.submitFlag("q", "x".repeat(4_096));
  assert.equal(platformCalls(h.calls).length, 2);
});

test("configuration, errors and logs do not expose credentials", async () => {
  const secretToken = "secret-token";
  const baseWithCreds = "https://user:secret@api.example.test";
  assert.throws(
    () => new TSecBenchClient({
      token: secretToken,
      baseUrl: "ftp://user:secret@api.example.test",
      fetchFn: async () => jsonRsp({ status: "ok" }),
    }),
    (err: unknown) => err instanceof TSecBenchError && !err.message.includes("secret"),
  );

  const h = harness(
    (call) => {
      if (call.url === VPN_URL) return jsonRsp({ status: "ok" });
      throw new Error(`request to ${baseWithCreds} with BENCHMARK_TOKEN=${secretToken} failed`);
    },
    { token: secretToken, baseUrl: baseWithCreds, retries: 1 },
  );
  const err = await rejection(h.client.listChallenges());
  assert.ok(err instanceof TSecBenchError);
  assert.equal(err.retryable, true);
  assert.ok(!err.message.includes(secretToken));
  assert.ok(!err.message.includes("user:secret@"));
  assert.ok(h.logs.every((line) => !line.includes(secretToken) && !line.includes("user:secret@")));
});
