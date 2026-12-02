import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { RuntimeConfig } from "../contracts/config.ts";
import { fetchAttachment } from "../domain/attachment-fetch.ts";
import { applyKindOverride, isChallengeKind, parseTcpEndpoint, type ChallengeKind, type TcpEndpoint } from "../domain/challenge-kind.ts";
import { classifyChallenge } from "../domain/challenge-triage.ts";
import { invalidInput } from "../domain/errors.ts";
import { originalRoot, stageInput } from "../domain/input-manifest.ts";
import { buildInputFlagSpec, buildKaliAssessmentSpec, buildKaliFlagSpec, campaignIdForInput, looksLikeHttpUrl, parseTargetUrl } from "../domain/quick-spec.ts";
import type { CampaignSpec } from "../domain/types.ts";
import { ProviderCatalog } from "../provider/catalog.ts";
import { resolveSlot } from "../provider/router.ts";
import type { StorageService } from "../storage/service.ts";
import { flagString } from "./args.ts";

export interface SeedStepPlan {
  question: string;
  method_family: string;
  fingerprint: string;
}

export type RunSource =
  | { kind: "url"; url: string; mode?: "goal_seeking" | "assessment"; goal?: string }
  | { kind: "spec"; path: string }
  | { kind: "input"; path: string; challengeKind?: ChallengeKind; endpoint?: TcpEndpoint; webUrl?: string; hint?: string }
  | { kind: "input-url"; url: string; challengeKind?: ChallengeKind; endpoint?: TcpEndpoint; webUrl?: string; hint?: string };

export interface LoadedRun {
  spec: unknown;
  /** Present for --input campaigns: a ready step pointing at the attachments. */
  seed?: SeedStepPlan;
}

export function pickRunSource(flags: Record<string, string | boolean>, positional: string[]): RunSource {
  const fromFlag = flagString(flags, "url");
  const fromPos = positional.find((p) => looksLikeHttpUrl(p));
  const usedPosUrl = !fromFlag && fromPos !== undefined ? fromPos : undefined;
  const extraPos =
    usedPosUrl !== undefined ? positional.filter((_p, idx) => idx !== positional.indexOf(usedPosUrl)) : positional;
  if (extraPos.length > 0) {
    throw invalidInput("unexpected_argument", `unexpected positional argument(s): ${extraPos.join(" ")}`);
  }
  const url = fromFlag ?? fromPos;
  const specPath = flagString(flags, "spec");
  const inputPath = flagString(flags, "input");
  const inputUrl = flagString(flags, "input-url");
  const kindRaw = flagString(flags, "kind");
  const endpointRaw = flagString(flags, "endpoint");
  const webUrlRaw = flagString(flags, "web-url");
  const hint = flagString(flags, "hint");
  const modeRaw = flagString(flags, "mode");
  const goalRaw = flagString(flags, "goal");
  const hasModeFlag = flags.mode !== undefined;
  const hasGoalFlag = flags.goal !== undefined;

  if (flags.input === true || inputPath === "true") {
    throw invalidInput("invalid_input", "--input requires a file or directory path");
  }
  if (flags["input-url"] === true || inputUrl === "true") {
    throw invalidInput("invalid_input_url", "--input-url requires an http(s) address");
  }
  const inputSources = [inputPath, inputUrl].filter((v) => v !== undefined);
  if (inputSources.length > 1 || (inputSources.length === 1 && (url || specPath))) {
    throw invalidInput("run_source_conflict", "--input/--input-url cannot be combined with each other, --url, or --spec");
  }
  if (url && specPath) {
    throw invalidInput("run_source_conflict", "--url and --spec cannot be used together");
  }

  if (inputPath || inputUrl) {
    if (hasModeFlag) throw invalidInput("mode_without_url", "--mode only applies to --url runs");
    if (hasGoalFlag) throw invalidInput("goal_without_url", "--goal only applies to --url runs");
    let challengeKind: ChallengeKind | undefined;
    if (kindRaw) {
      if (!isChallengeKind(kindRaw)) {
        throw invalidInput("invalid_kind", `--kind must be one of auto|web|reverse|pwn|misc|crypto|generic, got ${kindRaw}`);
      }
      if (kindRaw === "web") {
        throw invalidInput("invalid_kind", "--kind web targets a live URL; use --url instead of --input");
      }
      if (kindRaw !== "auto") challengeKind = kindRaw;
    }
    let endpoint: TcpEndpoint | undefined;
    if (endpointRaw) endpoint = parseTcpEndpoint(endpointRaw);
    let webUrl: string | undefined;
    if (webUrlRaw) webUrl = parseTargetUrl(webUrlRaw).toString();
    if (inputPath) return { kind: "input", path: inputPath, challengeKind, endpoint, webUrl, hint };
    return { kind: "input-url", url: inputUrl!, challengeKind, endpoint, webUrl, hint };
  }

  if (kindRaw) throw invalidInput("kind_without_input", "--kind only applies to --input/--input-url runs");
  if (endpointRaw) throw invalidInput("endpoint_without_input", "--endpoint only applies to --input/--input-url runs");
  if (webUrlRaw) throw invalidInput("web_url_without_input", "--web-url only applies to --input/--input-url runs");
  if (hint) throw invalidInput("hint_without_input", "--hint only applies to --input/--input-url runs");

  if (url) {
    if (url === "true") throw invalidInput("invalid_url", "--url requires an http(s) address");
    let mode: "goal_seeking" | "assessment" | undefined;
    if (hasModeFlag) {
      if (modeRaw !== "goal_seeking" && modeRaw !== "assessment") {
        throw invalidInput("invalid_mode", "--mode must be assessment or goal_seeking");
      }
      mode = modeRaw;
    }
    if (flags.goal === true) {
      throw invalidInput("invalid_goal", "--goal requires a non-empty text value");
    }
    if (hasGoalFlag && mode !== "assessment") {
      throw invalidInput("goal_requires_assessment", "--goal requires --mode assessment");
    }
    const source: Extract<RunSource, { kind: "url" }> = { kind: "url", url };
    if (mode !== undefined) source.mode = mode;
    if (goalRaw !== undefined) source.goal = goalRaw;
    return source;
  }
  if (!specPath) {
    throw invalidInput("missing_run_source", "pass a URL, --input <path>, --input-url <url>, or --spec <file>");
  }
  if (hasModeFlag) throw invalidInput("mode_without_url", "--mode cannot be combined with --spec");
  if (hasGoalFlag) throw invalidInput("goal_without_url", "--goal cannot be combined with --spec");
  return { kind: "spec", path: specPath };
}

function solverRoute(dataDir: string): { provider: string; model: string } {
  const catalog = new ProviderCatalog(dataDir);
  try {
    const route = resolveSlot(catalog, "solver");
    return { provider: route.provider.id, model: route.model.name };
  } catch (err) {
    throw invalidInput("solver_missing", err instanceof Error ? err.message : String(err));
  }
}

export function specFromUrl(
  url: string,
  dataDir: string,
  campaignId?: string,
  opts?: { mode?: "goal_seeking" | "assessment"; goal?: string },
): CampaignSpec {
  if (opts?.goal !== undefined && opts.mode !== "assessment") {
    throw invalidInput("goal_requires_assessment", "--goal requires --mode assessment");
  }
  const route = solverRoute(dataDir);
  if (opts?.mode === "assessment") {
    return buildKaliAssessmentSpec({
      url,
      provider: route.provider,
      model: route.model,
      campaign_id: campaignId,
      goal: opts.goal,
    });
  }
  return buildKaliFlagSpec({
    url,
    provider: route.provider,
    model: route.model,
    campaign_id: campaignId,
  });
}

/**
 * Stage the attachment, classify it deterministically, build the spec, and
 * plan the seed step. Everything happens before campaign creation so a bad
 * input fails before any campaign row exists.
 */
export function specFromInput(
  source: Extract<RunSource, { kind: "input" }>,
  dataDir: string,
  campaignId?: string,
  opts?: { containerRoot?: string },
): LoadedRun {
  const abs = resolve(source.path);
  const route = solverRoute(dataDir);
  const id = campaignId?.trim() || campaignIdForInput(basename(abs), abs);
  const workspaceHost = join(dataDir, "workspace", id);
  const manifest = stageInput(abs, workspaceHost);
  const detected = classifyChallenge({
    manifest,
    originalDir: originalRoot(workspaceHost),
    endpoint: source.endpoint,
    hint: source.hint,
  });
  const triage = applyKindOverride(detected, source.challengeKind);
  const root = opts?.containerRoot ?? "/workspace";
  const spec = buildInputFlagSpec({
    provider: route.provider,
    model: route.model,
    campaign_id: id,
    triage,
    detected_kind: detected.kind !== triage.kind ? detected.kind : undefined,
    input: {
      source_name: manifest.source_name,
      files: manifest.entries.length,
      total_bytes: manifest.total_bytes,
      sha256: manifest.sha256,
    },
    endpoint: source.endpoint,
    web_url: source.webUrl,
    container_root: opts?.containerRoot,
  });
  const overlayText = triage.overlay ? `/${triage.overlay}` : "";
  const endpointText = source.endpoint ? ` 远程服务 tcp://${source.endpoint.host}:${source.endpoint.port}（容器内可达，pwntools remote() 或 nc）。` : "";
  const webText = source.webUrl ? ` 本题还有 live web 靶机 ${source.webUrl}（容器内可达），附件是它的源码/配套材料；源码和靶机都是证据来源，按价值决定先审源码还是直接探测。` : "";
  const question =
    `挑战附件已就位：${root}/input/original（${manifest.entries.length} 个文件，SHA-256 清单见 ${root}/input/manifest.json）。` +
    `题型判定 ${triage.kind}${overlayText}（置信度 ${triage.confidence}），只作参考，分类错了可以跨题型用工具。` +
    `user_payload.skill_pack 是该题型可参考的方法（不是固定流程，允许跳步）；input/original 只读，中间产物写 ${root}/work，证据写 ${root}/artifacts。` +
    endpointText +
    webText +
    `恢复 flag 后调用 submit_fact，fact_key=flag_recovered，proposition 为 flag 原文。`;
  const seed: SeedStepPlan = {
    question,
    method_family: triage.seed_method_family,
    fingerprint: createHash("sha256").update(`seed|${id}|${triage.seed_method_family}`).digest("hex").slice(0, 32),
  };
  return { spec, seed };
}

/**
 * Download a remote attachment into a stable per-URL directory, so a repeated
 * --input-url run stages the same path and resumes the same campaign id.
 */
async function downloadInputUrl(url: string, dataDir: string): Promise<string> {
  const key = createHash("sha256").update(url).digest("hex").slice(0, 12);
  const dir = join(dataDir, "downloads", `dl_${key}`);
  rmSync(dir, { recursive: true, force: true });
  const got = await fetchAttachment(url, dir);
  process.stderr.write(`downloaded ${got.name} (${got.bytes}b, sha256 ${got.sha256.slice(0, 16)}...)\n`);
  return dir;
}

export async function loadCampaignSpec(flags: Record<string, string | boolean>, positional: string[], dataDir: string): Promise<LoadedRun> {
  const source = pickRunSource(flags, positional);
  if (source.kind === "spec") {
    return { spec: JSON.parse(readFileSync(resolve(source.path), "utf8")) as unknown };
  }
  if (source.kind === "input-url") {
    const dir = await downloadInputUrl(source.url, dataDir);
    const staged: Extract<RunSource, { kind: "input" }> = {
      kind: "input",
      path: dir,
      challengeKind: source.challengeKind,
      endpoint: source.endpoint,
      webUrl: source.webUrl,
      hint: source.hint,
    };
    return specFromInput(staged, dataDir, flagString(flags, "id"));
  }
  if (source.kind === "input") {
    return specFromInput(source, dataDir, flagString(flags, "id"));
  }
  return {
    spec: specFromUrl(
      source.url,
      dataDir,
      flagString(flags, "id"),
      source.mode !== undefined || source.goal !== undefined
        ? { mode: source.mode, goal: source.goal }
        : undefined,
    ),
  };
}

export interface ExecutionPolicyOverrides {
  bootstrap_first?: boolean;
  concurrent_decide?: boolean;
}

export interface CliHostConcurrencyResult {
  adjusted: boolean;
  capped: boolean;
  effective: number;
}

export function parseExecutionPolicyFlags(flags: Record<string, string | boolean>): ExecutionPolicyOverrides {
  const hasBootstrap = flags.bootstrap !== undefined && flags.bootstrap !== false;
  const hasNoBootstrap = flags["no-bootstrap"] !== undefined && flags["no-bootstrap"] !== false;
  if (hasBootstrap && hasNoBootstrap) {
    throw invalidInput("bootstrap_flag_conflict", "--bootstrap and --no-bootstrap cannot be used together");
  }
  const hasConcurrent = flags["concurrent-decide"] !== undefined && flags["concurrent-decide"] !== false;
  const hasNoConcurrent = flags["no-concurrent-decide"] !== undefined && flags["no-concurrent-decide"] !== false;
  if (hasConcurrent && hasNoConcurrent) {
    throw invalidInput(
      "concurrent_decide_flag_conflict",
      "--concurrent-decide and --no-concurrent-decide cannot be used together",
    );
  }
  const out: ExecutionPolicyOverrides = {};
  if (flags["no-bootstrap"] === true) {
    out.bootstrap_first = false;
  } else if (flags.bootstrap === true) {
    out.bootstrap_first = true;
  } else if (flags.bootstrap !== undefined && flags.bootstrap !== false) {
    throw invalidInput("invalid_bootstrap_flag", "--bootstrap is a boolean switch and takes no value");
  } else if (flags["no-bootstrap"] !== undefined && flags["no-bootstrap"] !== false) {
    throw invalidInput("invalid_bootstrap_flag", "--no-bootstrap is a boolean switch and takes no value");
  }

  if (flags["no-concurrent-decide"] === true) {
    out.concurrent_decide = false;
  } else if (flags["concurrent-decide"] === true) {
    out.concurrent_decide = true;
  } else if (flags["concurrent-decide"] !== undefined && flags["concurrent-decide"] !== false) {
    throw invalidInput("invalid_concurrent_decide_flag", "--concurrent-decide is a boolean switch and takes no value");
  } else if (flags["no-concurrent-decide"] !== undefined && flags["no-concurrent-decide"] !== false) {
    throw invalidInput("invalid_concurrent_decide_flag", "--no-concurrent-decide is a boolean switch and takes no value");
  }
  return out;
}

export function hasExplicitHostExecuteLimit(
  dataDir: string,
  flags: Record<string, string | boolean> = {},
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if ("max-concurrent-execute" in flags && flags["max-concurrent-execute"] !== undefined) {
    return true;
  }
  if (env.RIONEXT_MAX_CONCURRENT_EXECUTE != null && env.RIONEXT_MAX_CONCURRENT_EXECUTE !== "") {
    return true;
  }
  const filePath = join(dataDir, "runtime.json");
  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.max_concurrent_execute != null) {
        return true;
      }
    } catch {
      // invalid runtime.json is surfaced by resolveRuntimeConfig
    }
  }
  return false;
}

export function hasExplicitHostModelLimit(
  dataDir: string,
  flags: Record<string, string | boolean> = {},
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if ("max-inflight-model-calls" in flags && flags["max-inflight-model-calls"] !== undefined) {
    return true;
  }
  if (env.RIONEXT_MAX_INFLIGHT_MODEL_CALLS != null && env.RIONEXT_MAX_INFLIGHT_MODEL_CALLS !== "") {
    return true;
  }
  const filePath = join(dataDir, "runtime.json");
  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.max_inflight_model_calls != null) {
        return true;
      }
    } catch {
      // invalid runtime.json is surfaced by resolveRuntimeConfig
    }
  }
  return false;
}

export function applyCliHostExecuteConcurrency(
  cfg: RuntimeConfig,
  requestedWorkers: number,
  opts: { explicitHostLimit: boolean; explicitModelLimit?: boolean },
): CliHostConcurrencyResult {
  const target = Math.max(1, Math.min(8, Math.trunc(requestedWorkers)));
  if (!opts.explicitHostLimit && target > cfg.max_concurrent_execute) {
    cfg.max_concurrent_execute = target;
    if (!opts.explicitModelLimit) {
      cfg.max_inflight_model_calls = Math.max(cfg.max_inflight_model_calls, cfg.max_concurrent_execute + 1);
    }
    return { adjusted: true, capped: false, effective: cfg.max_concurrent_execute };
  }
  if (opts.explicitHostLimit && target > cfg.max_concurrent_execute) {
    return { adjusted: false, capped: true, effective: cfg.max_concurrent_execute };
  }
  return { adjusted: false, capped: false, effective: Math.min(target, cfg.max_concurrent_execute) };
}

/**
 * Seed one ready step for --input campaigns so the first Execute lands on the
 * attachments instead of letting Decide guess a plan from an empty frontier.
 * Deterministic fingerprint: re-seeding an existing campaign is a no-op.
 */
export function seedChallengeStep(storage: StorageService, campaignId: string, seed: SeedStepPlan): void {
  const root = storage.store.db
    .prepare("SELECT id FROM goals WHERE campaign_id = ? AND is_root = 1")
    .get(campaignId) as { id: string } | undefined;
  storage.proposeStepDirect({
    campaign_id: campaignId,
    producer_id: "cli",
    submission_id: `seed-${campaignId}`,
    question: seed.question,
    kind: "explore",
    goal_refs: root ? [root.id] : [],
    preconditions: { op: "all", of: [] },
    method_family: seed.method_family,
    expected_observations: ["triage", "analysis"],
    completion_criteria: "flag_recovered fact submitted",
    fingerprint: seed.fingerprint,
    reopen_rule: { kind: "always" },
    priority: 10,
    request_review: false,
    // CLI seeding is the trusted control plane, declared explicitly.
    authority: { source: "system", producer: "cli", reason: "challenge_seed_step" },
  });
}
