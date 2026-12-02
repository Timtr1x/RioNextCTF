/**
 * Isolated TSecBench OpenAPI client. VPN preflight is fail-closed: a client
 * never sends a platform request unless its single preflight has succeeded.
 */
import { setTimeout as delay } from "node:timers/promises";

export type TSecContainerStatus = "pending" | "available" | "stop_pending" | "stopped";

export interface TSecChallenge {
  unique_code: string;
  description: string;
  difficulty: string;
  level: number;
  total_score: number;
  flag_count: number;
  correct_flag_count: number;
  is_completed: boolean;
  container_status: TSecContainerStatus;
  container_addr: string[];
}

export interface TSecSubmitResult {
  correct: boolean;
  awarded: number;
  cumulative_score: number;
  correct_flag_count: number;
  total_flag_count: number;
  matched_flag_index: number | null;
}

export class TSecBenchError extends Error {
  readonly httpStatus: number | null;
  readonly code: string;
  readonly retryable: boolean;
  readonly detail: unknown;

  constructor(
    code: string,
    message: string,
    httpStatus: number | null = null,
    retryable = false,
    detail: unknown = null,
  ) {
    super(message);
    this.name = "TSecBenchError";
    this.httpStatus = httpStatus;
    this.code = code;
    this.retryable = retryable;
    this.detail = detail;
  }
}

export interface TSecBenchApi {
  preflightVpn(): Promise<void>;
  listChallenges(): Promise<TSecChallenge[]>;
  startChallenge(code: string): Promise<{ unique_code: string; container_addr: string[] }>;
  getHint(code: string): Promise<{ unique_code: string; hint: string | null }>;
  submitFlag(code: string, flag: string): Promise<TSecSubmitResult>;
  closeChallenge(code: string): Promise<{ unique_code: string; closed: boolean }>;
}

export interface TSecBenchClientOptions {
  token: string;
  baseUrl: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  retries?: number;
  sleep?: (ms: number) => Promise<void>;
  onLog?: (line: string) => void;
  vpnUrl?: string;
}

type FetchFn = typeof fetch;
type JsonObject = Record<string, unknown>;
type VpnState = "unchecked" | "ok" | "failed";

interface PromiseResolvers<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

interface PromiseConstructorWithResolvers {
  withResolvers<T>(): PromiseResolvers<T>;
}

// Node >=22 provides Promise.withResolvers; lib ES2023 does not declare it.
const promiseConstructor = Promise as unknown as PromiseConstructorWithResolvers;

interface PlatformRequest {
  method: "GET" | "POST";
  segment: string;
  query?: Record<string, string>;
  body?: unknown;
  label: string;
}

interface WireResponse {
  status: number;
  text: string;
}

const DEFAULT_VPN_URL = "http://10.0.100.58";
const PLATFORM_ROOT = "/openapi/v1/challenges";
const DEFAULT_ATTEMPTS = 4;
const DEFAULT_TIMEOUT_MS = 20_000;
const BASE_BACKOFF_MS = 100;
const MAX_BACKOFF_MS = 1_000;

const CONTAINER_STATUSES: Record<TSecContainerStatus, true> = {
  pending: true,
  available: true,
  stop_pending: true,
  stopped: true,
};
const NEVER_RETRY: Record<string, true> = {
  task_not_found: true,
  challenge_not_found: true,
  invalid_state: true,
  duplicate: true,
};
const RETRY_CODES: Record<string, true> = {
  rate_limited: true,
  too_many_requests: true,
  internal_error: true,
  resource_unavailable: true,
  http_429: true,
  http_500: true,
  http_503: true,
};

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstDefined(obj: JsonObject, keys: readonly string[]): unknown {
  for (const key of keys) {
    const value = obj[key];
    if (value !== undefined) return value;
  }
  return undefined;
}

function asString(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function asNonEmptyString(value: unknown): string | null {
  const text = asString(value);
  return text !== null && text.trim().length > 0 ? text : null;
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function asBoolean(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (value === 0 || value === 1) return value === 1;
  if (typeof value === "string") {
    const text = value.trim().toLowerCase();
    if (text === "true" || text === "1" || text === "yes") return true;
    if (text === "false" || text === "0" || text === "no") return false;
  }
  return null;
}

function asCode(value: unknown): string | null {
  if (typeof value === "string") {
    const text = value.trim();
    return text.length > 0 ? text : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function isSuccessEnvelopeCode(value: unknown): boolean {
  return value === undefined || value === 0 || value === "0" || value === 200 || value === "200"
    || value === "ok" || value === "success";
}

function describe(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function isContainerStatus(value: string): value is TSecContainerStatus {
  return CONTAINER_STATUSES[value as TSecContainerStatus] === true;
}

function protocolError(message: string, httpStatus: number | null = null): TSecBenchError {
  return new TSecBenchError("protocol_error", message, httpStatus, false);
}

function configError(message: string): TSecBenchError {
  return new TSecBenchError("config_error", message, null, false);
}

function requireHttpUrl(value: unknown, label: string): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) throw configError(`${label} is required`);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw configError(`${label} must be an http(s) URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw configError(`${label} must be an http(s) URL`);
  }
  return raw;
}

function statusFallbackCode(status: number): string {
  if (status === 400) return "bad_request";
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 422) return "validation_error";
  if (status === 429) return "rate_limited";
  if (status === 500) return "internal_error";
  if (status === 503) return "resource_unavailable";
  return `http_${status}`;
}

function requireObject(value: unknown, label: string): JsonObject {
  if (!isObject(value)) throw protocolError(`${label} must be a JSON object`);
  return value;
}

function requireString(value: unknown, label: string): string {
  const text = asString(value);
  if (text === null) throw protocolError(`${label} must be a string`);
  return text;
}

function requireNumber(value: unknown, label: string): number {
  const number = asNumber(value);
  if (number === null) throw protocolError(`${label} must be a finite number`);
  return number;
}

function requireBoolean(value: unknown, label: string): boolean {
  const flag = asBoolean(value);
  if (flag === null) throw protocolError(`${label} must be a boolean`);
  return flag;
}

function parseAddresses(value: unknown, label: string): string[] {
  if (value === null || value === "") return [];
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) {
    return value.map((entry, index) => {
      const text = asString(entry);
      if (text === null) throw protocolError(`${label}[${index}] must be a string`);
      return text;
    });
  }
  throw protocolError(`${label} must be a string or an array of strings`);
}

function parseChallenge(value: unknown, index: number): TSecChallenge {
  const label = `challenge[${index}]`;
  const row = requireObject(value, label);

  const unique_code = asNonEmptyString(row.unique_code);
  if (unique_code === null) throw protocolError(`${label}.unique_code must be a non-empty string`);
  const description = row.description === null ? "" : requireString(row.description, `${label}.description`);
  const difficulty = requireString(row.difficulty, `${label}.difficulty`);
  const level = requireNumber(row.level, `${label}.level`);
  const total_score = requireNumber(row.total_score, `${label}.total_score`);
  const flag_count = requireNumber(row.flag_count, `${label}.flag_count`);
  const correct_flag_count = requireNumber(row.correct_flag_count, `${label}.correct_flag_count`);
  const is_completed = requireBoolean(row.is_completed, `${label}.is_completed`);
  const status = asString(row.container_status);
  if (status === null || !isContainerStatus(status)) {
    throw protocolError(`${label}.container_status is invalid`);
  }
  const container_addr = parseAddresses(row.container_addr, `${label}.container_addr`);

  return {
    unique_code,
    description,
    difficulty,
    level,
    total_score,
    flag_count,
    correct_flag_count,
    is_completed,
    container_status: status,
    container_addr,
  };
}

/** Accept an optional `{ code: 0, data: {...} }` envelope for object responses. */
function responseObject(value: unknown, label: string): JsonObject {
  const outer = requireObject(value, label);
  const data = outer.data;
  if (isObject(data) && isSuccessEnvelopeCode(outer.code)) return data;
  return outer;
}

function parseStart(value: unknown, requestedCode: string): { unique_code: string; container_addr: string[] } {
  const obj = responseObject(value, "start response");
  const unique_code = asNonEmptyString(obj.unique_code) ?? requestedCode;
  const addresses = firstDefined(obj, ["container_addr", "container_addresses", "addresses"]);
  return {
    unique_code,
    container_addr: parseAddresses(addresses ?? [], "start response.container_addr"),
  };
}

function parseHint(value: unknown, requestedCode: string): { unique_code: string; hint: string | null } {
  const obj = responseObject(value, "hint response");
  const unique_code = asNonEmptyString(obj.unique_code) ?? requestedCode;
  const rawHint = firstDefined(obj, ["hint", "hint_text", "data"]);
  if (rawHint === undefined || rawHint === null) return { unique_code, hint: null };
  const hint = asString(rawHint);
  if (hint === null) throw protocolError("hint response.hint must be a string or null");
  return { unique_code, hint };
}

function numberOrZero(obj: JsonObject, keys: readonly string[]): number {
  return asNumber(firstDefined(obj, keys)) ?? 0;
}

function parseSubmitResult(value: unknown): TSecSubmitResult {
  const obj = responseObject(value, "submit response");
  const correct = asBoolean(firstDefined(obj, ["correct", "is_correct", "accepted", "success"]));
  if (correct === null) throw protocolError("submit response.correct must be a boolean");

  const matchedRaw = firstDefined(obj, ["matched_flag_index", "flag_index", "index"]);
  const matched_flag_index = matchedRaw === undefined || matchedRaw === null
    ? null
    : asNumber(matchedRaw);

  return {
    correct,
    awarded: numberOrZero(obj, ["awarded", "awarded_score", "score_delta", "delta_score", "score"]),
    cumulative_score: numberOrZero(obj, ["cumulative_score", "current_score", "total_score", "score"]),
    correct_flag_count: correct
      ? requireNumber(firstDefined(obj, ["correct_flag_count", "correct_count", "correct_flags"]), "submit response.correct_flag_count")
      : numberOrZero(obj, ["correct_flag_count", "correct_count", "correct_flags"]),
    total_flag_count: correct
      ? requireNumber(firstDefined(obj, ["total_flag_count", "flag_count", "total_flags", "total"]), "submit response.total_flag_count")
      : numberOrZero(obj, ["total_flag_count", "flag_count", "total_flags", "total"]),
    matched_flag_index,
  };
}

function parseClose(value: unknown, requestedCode: string): { unique_code: string; closed: boolean } {
  const obj = responseObject(value, "close response");
  const unique_code = asNonEmptyString(obj.unique_code) ?? requestedCode;
  const rawClosed = firstDefined(obj, ["closed", "success", "ok"]);
  let closed = true;
  if (rawClosed !== undefined && rawClosed !== null) {
    closed = requireBoolean(rawClosed, "close response.closed");
  } else {
    const state = asString(firstDefined(obj, ["status", "container_status", "state"]));
    if (state !== null && /^(pending|starting|available|running|stop_pending)$/i.test(state)) {
      closed = false;
    }
  }
  return { unique_code, closed };
}

export class TSecBenchClient implements TSecBenchApi {
  private readonly token: string;
  private readonly baseUrl: string;
  private readonly vpnUrl: string;
  private readonly fetchFn: FetchFn;
  private readonly timeoutMs: number;
  private readonly attempts: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly onLog: (line: string) => void;
  private vpnState: VpnState = "unchecked";
  private vpnCheck: Promise<void> | null = null;
  private vpnFailure: TSecBenchError | null = null;

  constructor(opts: TSecBenchClientOptions) {
    if (!opts || typeof opts !== "object") throw configError("options are required");
    const token = typeof opts.token === "string" ? opts.token.trim() : "";
    if (!token) throw configError("token is required");
    this.token = token;
    this.baseUrl = requireHttpUrl(opts.baseUrl, "baseUrl");
    this.vpnUrl = requireHttpUrl(opts.vpnUrl ?? DEFAULT_VPN_URL, "vpnUrl");
    this.fetchFn = opts.fetchFn ?? ((input, init) => globalThis.fetch(input, init));

    const timeout = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isFinite(timeout) || timeout < 0) {
      throw configError("timeoutMs must be a finite non-negative number");
    }
    this.timeoutMs = Math.max(1, Math.floor(timeout));

    const retries = opts.retries ?? DEFAULT_ATTEMPTS;
    if (!Number.isFinite(retries) || retries < 0) {
      throw configError("retries must be a finite non-negative integer");
    }
    this.attempts = Math.max(1, Math.floor(retries));
    this.sleep = opts.sleep ?? delay<void>;
    this.onLog = opts.onLog ?? (() => {});
  }

  async preflightVpn(): Promise<void> {
    if (this.vpnState === "ok") return;
    if (this.vpnState === "failed") {
      throw this.vpnFailure ?? configError("VPN preflight failed");
    }
    if (this.vpnCheck === null) {
      this.vpnCheck = this.performVpnCheck().then(
        () => {
          this.vpnState = "ok";
          this.log("tsecbench: VPN preflight ok");
        },
        (err: unknown) => {
          let failure: TSecBenchError;
          if (err instanceof TSecBenchError) {
            failure = err.retryable
              ? new TSecBenchError(err.code, err.message, err.httpStatus, false, err.detail)
              : err;
          } else {
            failure = new TSecBenchError(
              "vpn_preflight_error",
              this.redact(err instanceof Error ? err.message : String(err)),
              null,
              false,
            );
          }
          this.vpnState = "failed";
          this.vpnFailure = failure;
          this.log(`tsecbench: VPN preflight failed (${failure.code})`);
          throw failure;
        },
      );
    }
    await this.vpnCheck;
  }

  async listChallenges(): Promise<TSecChallenge[]> {
    return this.request(
      { method: "GET", segment: "", label: "list challenges" },
      (body) => {
        if (!Array.isArray(body)) throw protocolError("list response must be a top-level array");
        return body.map((row, index) => parseChallenge(row, index));
      },
    );
  }

  async startChallenge(code: string): Promise<{ unique_code: string; container_addr: string[] }> {
    const unique_code = this.requireCode(code);
    return this.request(
      {
        method: "POST",
        segment: "start",
        query: { unique_code },
        label: "start challenge",
      },
      (body) => parseStart(body, unique_code),
    );
  }

  async getHint(code: string): Promise<{ unique_code: string; hint: string | null }> {
    const unique_code = this.requireCode(code);
    return this.request(
      {
        method: "GET",
        segment: "hint",
        query: { unique_code },
        label: "get hint",
      },
      (body) => parseHint(body, unique_code),
    );
  }

  async submitFlag(code: string, flag: string): Promise<TSecSubmitResult> {
    const unique_code = this.requireCode(code);
    const safeFlag = this.requireFlag(flag);
    return this.request(
      {
        method: "POST",
        segment: "submit",
        body: { unique_code, flag: safeFlag },
        label: "submit flag",
      },
      parseSubmitResult,
    );
  }

  async closeChallenge(code: string): Promise<{ unique_code: string; closed: boolean }> {
    const unique_code = this.requireCode(code);
    return this.request(
      {
        method: "POST",
        segment: "close",
        query: { unique_code },
        label: "close challenge",
      },
      (body) => parseClose(body, unique_code),
    );
  }

  private async performVpnCheck(): Promise<void> {
    const init: RequestInit = {
      method: "GET",
      headers: { Accept: "application/json" },
    };
    let wire: WireResponse;
    try {
      wire = await this.fetchWire(this.vpnUrl, init, "VPN preflight");
    } catch (err) {
      const cause = this.normalizeError(err, "VPN preflight");
      throw new TSecBenchError(
        "vpn_network_error",
        this.redact(`VPN preflight request failed: ${cause.message}`),
        cause.httpStatus,
        false,
        cause.detail,
      );
    }
    if (wire.status !== 200) {
      throw new TSecBenchError(
        "vpn_unavailable",
        `VPN preflight returned HTTP ${wire.status}`,
        wire.status,
        false,
      );
    }

    let body: unknown;
    try {
      body = this.parseBody(wire, "VPN preflight");
    } catch (err) {
      const cause = this.normalizeError(err, "VPN preflight");
      throw new TSecBenchError(
        "vpn_protocol_error",
        this.redact(`VPN preflight returned invalid JSON: ${cause.message}`),
        wire.status,
        false,
        cause.detail,
      );
    }
    if (!isObject(body)) {
      throw new TSecBenchError(
        "vpn_protocol_error",
        "VPN preflight must return a JSON object",
        wire.status,
        false,
      );
    }
    if (body.status !== "ok") {
      const code = asCode(body.code) ?? "vpn_unhealthy";
      const message = asNonEmptyString(firstDefined(body, ["message", "msg"]))
        ?? `status was ${describe(body.status)}`;
      const detail = "detail" in body ? body.detail : null;
      throw new TSecBenchError(
        code,
        this.redact(`VPN preflight failed: ${message}`),
        wire.status,
        false,
        detail,
      );
    }
  }

  private async request<T>(spec: PlatformRequest, parse: (body: unknown) => T): Promise<T> {
    await this.preflightVpn();
    const url = this.platformUrl(spec);
    const init = this.platformInit(spec);
    let last: TSecBenchError | null = null;

    for (let attempt = 1; attempt <= this.attempts; attempt++) {
      try {
        const wire = await this.fetchWire(url, init, spec.label);
        const body = this.parseBody(wire, spec.label);
        const responseError = this.errorFor(wire, body, spec.label);
        if (responseError !== null) throw responseError;
        const result = parse(body);
        this.log(`tsecbench: ${spec.label} HTTP ${wire.status}`);
        return result;
      } catch (err) {
        const error = this.normalizeError(err, spec.label);
        last = error;
        if (!error.retryable || attempt === this.attempts) throw error;
        this.log(`tsecbench: ${spec.label} ${error.code}; retry ${attempt}/${this.attempts}`);
        try {
          await this.sleep(this.backoffMs(attempt));
        } catch (sleepErr) {
          throw this.normalizeError(sleepErr, `${spec.label} backoff`);
        }
      }
    }

    throw last ?? new TSecBenchError("network_error", `${spec.label} failed`, null, true);
  }

  private async fetchWire(url: string, init: RequestInit, label: string): Promise<WireResponse> {
    const controller = new AbortController();
    const timeoutError = new TSecBenchError(
      "timeout",
      `${label} timed out after ${this.timeoutMs}ms`,
      null,
      true,
    );
    let timer: NodeJS.Timeout | undefined;
    const { promise: timeout, reject: rejectTimeout } = promiseConstructor.withResolvers<never>();
    timer = setTimeout(() => {
      controller.abort();
      rejectTimeout(timeoutError);
    }, this.timeoutMs);
    const work = (async (): Promise<WireResponse> => {
      const response = await this.fetchFn(url, { ...init, signal: controller.signal });
      const text = await response.text();
      return { status: response.status, text };
    })();

    try {
      return await Promise.race([work, timeout]);
    } catch (err) {
      if (controller.signal.aborted) throw timeoutError;
      throw this.normalizeError(err, label);
    } finally {
      clearTimeout(timer);
    }
  }

  private parseBody(wire: WireResponse, label: string): unknown {
    if (wire.text.trim().length === 0) return null;
    try {
      return JSON.parse(wire.text) as unknown;
    } catch {
      // Infrastructure failures may be HTML/plain text; their status still decides retryability.
      if (wire.status === 422 || wire.status === 429 || wire.status >= 500) return null;
      throw protocolError(`${label} returned invalid JSON`, wire.status);
    }
  }

  private errorFor(wire: WireResponse, body: unknown, label: string): TSecBenchError | null {
    const status = wire.status;
    const ok = status >= 200 && status < 300;
    const obj = isObject(body) ? body : null;
    const codeRaw = obj === null ? undefined : firstDefined(obj, ["code", "error_code", "error"]);
    const bodyCode = asCode(codeRaw);
    const hasVerdict = obj !== null
      && ("correct" in obj || "is_correct" in obj || "accepted" in obj);
    const hasBusinessShape = obj !== null
      && bodyCode !== null
      && !isSuccessEnvelopeCode(codeRaw)
      && ("message" in obj || "msg" in obj)
      && "detail" in obj
      && !hasVerdict;

    if (status === 422) {
      const code = bodyCode !== null && !/^\d+$/.test(bodyCode) ? bodyCode : "validation_error";
      const detail = obj?.detail ?? null;
      return new TSecBenchError(
        code,
        this.redact(this.errorMessage(obj, wire.text, label, status)),
        status,
        false,
        detail,
      );
    }
    if (!ok || hasBusinessShape) {
      const code = bodyCode ?? statusFallbackCode(status);
      const detail = obj?.detail ?? null;
      return new TSecBenchError(
        code,
        this.redact(this.errorMessage(obj, wire.text, label, status)),
        status,
        this.isRetryable(status, code),
        detail,
      );
    }
    return null;
  }

  private errorMessage(
    obj: JsonObject | null,
    rawText: string,
    label: string,
    status: number,
  ): string {
    const rawMessage = obj === null ? undefined : firstDefined(obj, ["message", "msg"]);
    const message = asString(rawMessage)?.trim() ?? "";
    const detailText = describe(obj?.detail).trim();
    const parts: string[] = [];
    if (message) parts.push(message);
    if (detailText && detailText !== message) parts.push(detailText);
    if (parts.length === 0) {
      const raw = rawText.trim();
      if (raw && raw.length <= 300 && !raw.startsWith("<")) parts.push(raw);
    }
    if (parts.length === 0) parts.push(`${label} failed with HTTP ${status}`);
    return parts.join(": ").slice(0, 1_000);
  }

  private isRetryable(status: number, code: string): boolean {
    const normalized = code.toLowerCase();
    if (NEVER_RETRY[normalized] === true) return false;
    if (status === 422) return false;
    return status === 429 || status >= 500 || RETRY_CODES[normalized] === true;
  }

  private platformUrl(spec: PlatformRequest): string {
    const url = new URL(`${PLATFORM_ROOT}${spec.segment ? `/${spec.segment}` : ""}`, this.baseUrl);
    if (spec.query !== undefined) {
      for (const [key, value] of Object.entries(spec.query)) url.searchParams.set(key, value);
    }
    return url.toString();
  }

  private platformInit(spec: PlatformRequest): RequestInit {
    const headers: Record<string, string> = {
      Accept: "application/json",
      BENCHMARK_TOKEN: this.token,
    };
    const init: RequestInit = { method: spec.method };
    if (spec.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(spec.body);
    }
    init.headers = headers;
    return init;
  }

  private backoffMs(attempt: number): number {
    const exponent = Math.min(Math.max(attempt - 1, 0), 20);
    return Math.min(BASE_BACKOFF_MS * 2 ** exponent, MAX_BACKOFF_MS);
  }

  private requireCode(code: string): string {
    if (typeof code !== "string" || code.trim().length === 0) {
      throw configError("unique_code is required");
    }
    return code;
  }

  private requireFlag(flag: string): string {
    if (typeof flag !== "string" || flag.length < 1 || flag.length > 4_096) {
      throw new TSecBenchError(
        "invalid_flag",
        "flag length must be between 1 and 4096 characters",
        null,
        false,
      );
    }
    return flag;
  }

  private normalizeError(err: unknown, label: string): TSecBenchError {
    if (err instanceof TSecBenchError) return err;
    const message = err instanceof Error ? err.message : String(err);
    return new TSecBenchError(
      "network_error",
      this.redact(`${label}: ${message}`),
      null,
      true,
    );
  }

  private redact(text: string): string {
    let out = text.split(this.token).join("[redacted]");
    out = out.replace(/(https?:\/\/)[^\s/@]+@/gi, "$1[redacted]@");
    out = out.replace(/(BENCHMARK_TOKEN\s*[:=]\s*)\S+/gi, "$1[redacted]");
    return out;
  }

  private log(line: string): void {
    try {
      this.onLog(this.redact(line));
    } catch {
      // Logging must never change the API outcome.
    }
  }
}
