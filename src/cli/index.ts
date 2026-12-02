#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { applyExecuteLimitFlags, applyFinalizationFlags, parseWorkersFlag, resolveRuntimeConfig } from "../contracts/config.ts";
import { Engine, restoreEngineData } from "../controller/engine.ts";
import { DomainError } from "../domain/errors.ts";
import { runReactBaseline } from "../eval/baseline-react.ts";
import { auditCampaign, formatLifecycleAudit, listAuditCampaigns, openAuditDatabase } from "../gateway/lifecycle-audit.ts";
import { HELP, flagString, parseArgs, resolveCampaignId } from "./args.ts";
import {
  applyCliHostExecuteConcurrency,
  hasExplicitHostExecuteLimit,
  hasExplicitHostModelLimit,
  loadCampaignSpec,
  parseExecutionPolicyFlags,
  seedChallengeStep,
  type ExecutionPolicyOverrides,
} from "./run-spec.ts";
import { formatList, formatProgress, formatStatus, formatVerify } from "./format.ts";
import { KALI_HELP, handleKaliCommand } from "./kali.ts";
import { CONTEST_HELP, handleContestCommand } from "./contest.ts";
import { TSEC_HELP, handleTSecBenchCommand } from "./tsecbench.ts";
import { PROVIDER_HELP, handleProviderCommand } from "./providers.ts";

function dataDir(flags: Record<string, string | boolean>): string {
  if (typeof flags["data-dir"] === "string") return resolve(flags["data-dir"]);
  if (process.env.RIONEXT_DATA) return resolve(process.env.RIONEXT_DATA);
  return resolve(process.cwd(), ".rionext");
}

const DEFAULT_PROGRESS_MS = 300_000;

function progressMs(flags: Record<string, string | boolean>): number {
  if (flags["progress-ms"] === undefined) return DEFAULT_PROGRESS_MS;
  const n = Number(flags["progress-ms"]);
  return Number.isFinite(n) ? n : DEFAULT_PROGRESS_MS;
}

function startProgressLog(engine: Engine, id: string, intervalMs: number): () => void {
  if (intervalMs <= 0) return () => {};
  const tick = (): void => {
    try {
      console.log(formatProgress(new Date().toISOString(), engine.status(id), engine.storage.recentInvocations(id, 6)));
    } catch {
      // campaign row may not exist yet
    }
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

async function runCampaign(engine: Engine, id: string, flags: Record<string, string | boolean>, json: boolean): Promise<void> {
  const stop = json ? () => {} : startProgressLog(engine, id, progressMs(flags));
  try {
    await engine.start(id);
  } finally {
    stop();
  }
}

/** --workers N and execution policy flags write into the spec before creation;
 *  they persist in execution_policy (U01/U04/WP7). */
function applyPolicyOverridesToSpec(
  spec: unknown,
  workers: number | null,
  overrides: ExecutionPolicyOverrides,
): void {
  if (workers == null && Object.keys(overrides).length === 0) return;
  const s = spec as {
    execution_policy?: {
      max_execute_workers?: number;
      bootstrap_first?: boolean;
      concurrent_decide?: boolean;
    };
  };
  // Multi-worker CLI runs enable concurrent_decide by default unless opted out
  // (--no-concurrent-decide or explicit spec value), so a slow Execute fragment
  // cannot starve idle workers or freeze Decide re-planning for the whole turn cap.
  const autoConcurrentDecide =
    workers != null &&
    workers >= 2 &&
    overrides.concurrent_decide === undefined &&
    s.execution_policy?.concurrent_decide === undefined
      ? { concurrent_decide: true }
      : {};
  s.execution_policy = {
    ...s.execution_policy,
    ...autoConcurrentDecide,
    ...(workers != null ? { max_execute_workers: workers } : {}),
    ...(overrides.bootstrap_first !== undefined ? { bootstrap_first: overrides.bootstrap_first } : {}),
    ...(overrides.concurrent_decide !== undefined ? { concurrent_decide: overrides.concurrent_decide } : {}),
  };
}

function logHostConcurrencyNotice(
  res: { adjusted: boolean; capped: boolean; effective: number },
  requestedWorkers: number,
  cfg: { max_concurrent_execute: number; max_inflight_model_calls: number },
  json: boolean,
): void {
  if (json) return;
  if (res.adjusted) {
    process.stderr.write(
      `[rionext] auto-matched host concurrency: max_concurrent_execute=${cfg.max_concurrent_execute} (requested ${requestedWorkers}, max_inflight_model_calls=${cfg.max_inflight_model_calls})\n`,
    );
  } else if (res.capped) {
    process.stderr.write(
      `[rionext] campaign requests ${requestedWorkers} workers, capped by explicit host limit max_concurrent_execute=${res.effective}\n`,
    );
  }
}

/** States where stopping is the intended outcome, not an exhausted cycle budget. */
const SETTLED_CAMPAIGN_STATES = new Set([
  "completed",
  "cancelled",
  "awaiting_verify",
  "plateau",
  "blocked",
  "budget_paused",
  "paused",
  "closing",
]);

/**
 * run/start drive the controller for at most --max-cycles cycles, and polling
 * an in-flight Execute burns one cycle per ~2s wait. Hitting the cap while the
 * campaign is still created/active/waiting means "still working", not "done".
 * Intentional stops (verify, plateau, pause, budget) already print their own status.
 */
function logStoppedEarlyNotice(id: string, state: unknown, maxCycles: number, json: boolean): void {
  if (json) return;
  if (typeof state !== "string" || SETTLED_CAMPAIGN_STATES.has(state)) return;
  process.stderr.write(
    `[rionext] controller stopped after ${maxCycles} cycles; campaign ${id} is still ${state}. Resume: rionext start ${id} --max-cycles <N>\n`,
  );
}

/**
 * --workers on start: update the persisted request through the control plane.
 * A running campaign (live controller) refuses: pause it, wait for the
 * boundary, then start with the new value (U11).
 */
function updateExecutionPolicy(engine: Engine, id: string, workers: number): void {
  engine.setExecutionWorkers(id, workers);
}

function printHelp(topic?: string): void {  if (topic === "provider" || topic === "providers") {
    console.log(PROVIDER_HELP);
    return;
  }
  if (topic === "kali") {
    console.log(KALI_HELP);
    return;
  }
  if (topic === "contest") {
    console.log(CONTEST_HELP);
    return;
  }
  if (topic === "tsecbench") {
    console.log(TSEC_HELP);
    return;
  }
  console.log(HELP);
}

function emit(obj: unknown, json: boolean, text?: string): void {
  if (json) {
    console.log(JSON.stringify(obj, null, 2));
    return;
  }
  if (text) {
    console.log(text);
    return;
  }
  if (obj && typeof obj === "object") {
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (v && typeof v === "object") console.log(`${k}: ${JSON.stringify(v)}`);
      else console.log(`${k}: ${v}`);
    }
    return;
  }
  console.log(String(obj));
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  let { cmd } = parsed;
  const { positional, flags } = parsed;
  const json = Boolean(flags.json);
  if (flags.help || cmd === "--help" || cmd === "-h") {
    printHelp(positional[0] ?? (cmd === "provider" || cmd === "providers" ? "provider" : cmd === "kali" ? "kali" : undefined));
    return;
  }
  if (cmd === "help" && typeof flags.url === "string") cmd = "run";
  // --workers is honored by run/create/start and automatic platform modes.
  // Elsewhere it must fail loudly instead of being silently ignored (U12).
  let workers: number | null = null;
  try {
    workers = parseWorkersFlag(flags);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 2;
    return;
  }
  if (workers != null && !["run", "create", "start", "contest", "tsecbench"].includes(String(cmd))) {
    console.error(`--workers is not supported for ${String(cmd)}; use it with run/create/start/contest/tsecbench`);
    process.exitCode = 2;
    return;
  }
  let policyOverrides: ExecutionPolicyOverrides = {};
  try {
    policyOverrides = parseExecutionPolicyFlags(flags);
  } catch (err) {
    if (err instanceof DomainError) console.error(`${err.code}: ${err.message}`);
    else console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 2;
    return;
  }
  if (Object.keys(policyOverrides).length > 0 && !["run", "create"].includes(String(cmd))) {
    console.error(
      `--bootstrap/--no-bootstrap and --concurrent-decide/--no-concurrent-decide are not supported for ${String(cmd)}; use them with run/create`,
    );
    process.exitCode = 2;
    return;
  }
  if (cmd === "help") {
    printHelp(positional[0]);
    return;
  }
  const dir = dataDir(flags);
  if (cmd === "health") {
    const kali = handleKaliCommand(["status"]) as Record<string, unknown>;
    emit(
      {
        docker: kali.docker ?? false,
        kali_master: kali.master_present ?? false,
        kali_image: kali.image ?? null,
        data_dir: dir,
      },
      json,
      `docker ${kali.docker ? "ok" : "missing"}  kali ${kali.master_present ? "ok" : "missing"}  data ${dir}`,
    );
    return;
  }
  if (cmd === "kali") {
    if (flags.help || positional[0] === "help" || positional[0] === "?") {
      console.log(KALI_HELP);
      return;
    }
    try {
      const rest = process.argv.slice(2).filter((a) => a !== "kali" && a !== "campaign");
      const result = handleKaliCommand(rest);
      if (result && typeof result === "object" && "help" in result) {
        console.log(String((result as { help: string }).help));
        return;
      }
      emit(result, true);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    }
    return;
  }
  if (cmd === "audit") {
    // C16: read-only. Open SQLite with readOnly:true and never construct an
    // Engine (which would run the v7 migration and may write). On a legacy v6
    // database the report derives phases from ledger keys instead.
    try {
      const cfgAudit = resolveRuntimeConfig(dir, flags);
      if (!existsSync(cfgAudit.db_path)) {
        throw new DomainError(
          "audit_database_missing",
          `no database at ${cfgAudit.db_path}; check --data-dir or run a campaign first`,
          "invalid_input",
          { db_path: cfgAudit.db_path },
        );
      }
      const db = openAuditDatabase(cfgAudit.db_path);
      try {
        const id = resolveCampaignId(flags, positional, listAuditCampaigns(db));
        const report = auditCampaign(db, id);
        emit(report, json, formatLifecycleAudit(report));
      } finally {
        db.close();
      }
    } catch (err) {
      if (err instanceof DomainError) {
        console.error(`${err.code}: ${err.message}`);
        process.exitCode = 2;
      } else {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      }
    }
    return;
  }
  if (cmd === "restore") {
    const from = flags.from;
    if (typeof from !== "string") throw new Error("--from is required");
    emit(restoreEngineData(resolve(from), dir), true);
    return;
  }
  if (cmd === "ui" || cmd === "web" || cmd === "serve") {
    const port = flags.port ? Number(flags.port) : 7780;
    const { startUiServer } = await import("../web/server.ts");
    // Resolve runtime limits once, before serving: a broken runtime.json fails
    // the command here, not after the port is open. The same snapshot goes to
    // the EngineHost so it never resolves a second, possibly different config.
    const runtime = resolveRuntimeConfig(dir, flags);
    const ui = await startUiServer({
      dataDir: dir,
      port,
      maxCycles: flags["max-cycles"] ? Number(flags["max-cycles"]) : 1000,
      flags,
      runtime,
    });
    console.log(`rionext ui ${ui.url}  data ${dir}`);
    console.log("campaigns started here run inside this process; Ctrl+C stops the server, not the data");
    const shutdown = (): void => {
      void ui.close().then(() => process.exit(0));
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }
  if (cmd === "provider" || cmd === "providers") {
    if (flags.help || positional[0] === "help") {
      console.log(PROVIDER_HELP);
      return;
    }
    try {
      const result = await handleProviderCommand(process.argv.slice(3), flags, dir);
      if (result && typeof result === "object" && "help" in result) {
        console.log(String((result as { help: string }).help));
        return;
      }
      emit(result, json || true);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    }
    return;
  }
  if (cmd === "contest") {
    if (flags.help || positional[0] === "help" || positional[0] === "?") {
      console.log(CONTEST_HELP);
      return;
    }
    try {
      await handleContestCommand(positional, flags, dir);
    } catch (err) {
      if (err instanceof DomainError) {
        console.error(`${err.code}: ${err.message}`);
        process.exitCode = 2;
      } else {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      }
    }
    return;
  }
  if (cmd === "tsecbench") {
    if (flags.help || positional[0] === "help" || positional[0] === "?") {
      console.log(TSEC_HELP);
      return;
    }
    try {
      await handleTSecBenchCommand(positional, flags, dir);
    } catch (err) {
      if (err instanceof DomainError) {
        console.error(`${err.code}: ${err.message}`);
        process.exitCode = 2;
      } else {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      }
    }
    return;
  }
  let cfg;
  try {
    cfg = applyExecuteLimitFlags(applyFinalizationFlags(resolveRuntimeConfig(dir, flags), flags), flags);
  } catch (err) {
    if (err instanceof DomainError) {
      console.error(`${err.code}: ${err.message}`);
      process.exitCode = 2;
    } else {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    }
    return;
  }
  if (flags["lease-ms"]) cfg.lease_ttl_ms = Number(flags["lease-ms"]);
  if (flags["run-lease-ms"]) cfg.run_lease_ms = Number(flags["run-lease-ms"]);
  const maxCycles = flags["max-cycles"] ? Number(flags["max-cycles"]) : 1000;
  const explicitHostLimit = hasExplicitHostExecuteLimit(dir, flags, process.env);
  const explicitModelLimit = hasExplicitHostModelLimit(dir, flags, process.env);
  let engine: Engine | null = null;
  const needsId = !["run", "create", "list", "backup", "baseline"].includes(cmd);
  try {
    if (cmd === "run") {
      const loaded = await loadCampaignSpec(flags, positional, dir);
      applyPolicyOverridesToSpec(loaded.spec, workers, policyOverrides);
      const spec = loaded.spec as {
        campaign_id?: string;
        execution_policy?: { max_execute_workers?: number };
      };
      engine = new Engine(cfg, { maxCycles });
      let created = false;
      try {
        engine.createCampaign(spec);
        created = true;
      } catch (err) {
        if (!(err instanceof DomainError && err.code === "campaign_exists")) throw err;
      }
      const id = typeof spec.campaign_id === "string" ? spec.campaign_id : "";
      if (!id) throw new Error("spec.campaign_id is required");
      if (created && loaded.seed) seedChallengeStep(engine.storage, id, loaded.seed);
      if (!created && workers != null) updateExecutionPolicy(engine, id, workers);
      const effectiveRequested = workers ?? engine.storage.getCampaign(id).spec.execution_policy?.max_execute_workers ?? 1;
      const match = applyCliHostExecuteConcurrency(cfg, effectiveRequested, { explicitHostLimit, explicitModelLimit });
      logHostConcurrencyNotice(match, effectiveRequested, cfg, json);
      if (cfg.max_inflight_model_calls > engine.providerSemaphore.capacity) {
        engine.close();
        engine = null;
        engine = new Engine(cfg, { maxCycles });
      }
      await runCampaign(engine, id, flags, json);
      const st = engine.status(id);
      logStoppedEarlyNotice(id, st.state, maxCycles, json);
      emit({ created, id, ...st }, json, formatStatus(st));
      return;
    }
    if (cmd === "create") {
      const loaded = await loadCampaignSpec(flags, positional, dir);
      applyPolicyOverridesToSpec(loaded.spec, workers, policyOverrides);
      engine = new Engine(cfg, { maxCycles });
      const rec = engine.createCampaign(loaded.spec);
      if (loaded.seed) seedChallengeStep(engine.storage, rec.id, loaded.seed);
      emit({ created: rec.id, state: rec.state, started: false }, json, `created ${rec.id}  ${rec.state}`);
      return;
    }
    if (cmd === "baseline") {
      const specPath = flags.spec;
      if (typeof specPath !== "string") throw new Error("--spec is required");
      const spec = JSON.parse(readFileSync(resolve(specPath), "utf8")) as unknown;
      emit(await runReactBaseline(spec, dir), true);
      return;
    }
    engine = new Engine(cfg, { maxCycles });
    if (cmd === "list") {
      const rows = engine.listCampaigns();
      emit(rows, json, formatList(rows));
      return;
    }
    if (cmd === "backup") {
      const out = flags.out;
      if (typeof out !== "string") throw new Error("--out is required");
      emit(await engine.backupTo(resolve(out)), true);
      return;
    }
    const id = needsId ? resolveCampaignId(flags, positional, engine.listCampaigns()) : "";
    switch (cmd) {
      case "start": {
        if (workers != null) updateExecutionPolicy(engine, id, workers);
        const existingCampaign = engine.storage.getCampaign(id);
        const requestedWorkers = workers ?? existingCampaign.spec.execution_policy?.max_execute_workers ?? 1;
        const prevModelCap = engine.providerSemaphore.capacity;
        const match = applyCliHostExecuteConcurrency(cfg, requestedWorkers, { explicitHostLimit, explicitModelLimit });
        logHostConcurrencyNotice(match, requestedWorkers, cfg, json);
        if (cfg.max_inflight_model_calls > prevModelCap) {
          engine.close();
          engine = null;
          engine = new Engine(cfg, { maxCycles });
        }
        await runCampaign(engine, id, flags, json);
        const st = engine.status(id);
        logStoppedEarlyNotice(id, st.state, maxCycles, json);
        emit(st, json, formatStatus(st));
        break;
      }
      case "status": {
        const st = engine.status(id);
        emit(st, json, formatStatus(st));
        break;
      }
      case "events":
        emit({ events: engine.storage.list("events", id) }, json);
        break;
      case "steps":
        emit({ steps: engine.storage.list("steps", id) }, json);
        break;
      case "facts":
        emit({ facts: engine.storage.list("facts", id) }, json);
        break;
      case "findings":
        emit({ findings: engine.storage.list("findings", id) }, json);
        break;
      case "report": {
        const existing = engine.storage.latestReport(id);
        const report = existing ?? engine.writeReport(id, engine.storage.getCampaign(id).state);
        emit(report, json);
        break;
      }
      case "cancel":
        emit({ cancel_epoch: engine.cancel(id), state: "cancelled" }, json, `cancelled ${id}`);
        break;
      case "pause":
        engine.pause(id);
        emit({ state: "paused" }, json, `paused ${id}`);
        break;
      case "resume":
        engine.resume(id);
        emit({ state: engine.storage.getCampaign(id).state }, json, `${id}  ${engine.storage.getCampaign(id).state}`);
        break;
      case "hint": {
        const text = flagString(flags, "text") ?? positional.slice(1).join(" ");
        if (!text) throw new Error("hint requires --text");
        const epoch = engine.hint(id, text);
        emit({ epoch, command: "hint" }, json, `hint recorded on ${id}`);
        break;
      }
      case "accept":
      case "reject":
      case "verify-goal": {
        const accept = cmd === "accept" || Boolean(flags.accept);
        const reject = cmd === "reject" || Boolean(flags.reject);
        if (accept === reject) throw new Error("use rionext accept [id] or rionext reject [id] --text <why>");
        const result = engine.verifyGoal(id, {
          accept,
          text: flagString(flags, "text") ?? "",
          factId: flagString(flags, "fact"),
        });
        emit(result, json, formatVerify(result, id, accept));
        if (!accept && flags.continue) {
          await runCampaign(engine, id, flags, json);
          const st = engine.status(id);
          emit(st, json, formatStatus(st));
        }
        break;
      }
      case "repair": {
        const result = engine.repair(id);
        emit(result, json, `repair ${id}: ${result.reason}${result.repaired ? " (back to active)" : ""}`);
        break;
      }
      case "revise-budget":
        emit(
          {
            epoch: engine.reviseBudget(id, {
              max_calls: flags["max-calls"] ? Number(flags["max-calls"]) : undefined,
              max_tokens: flags["max-tokens"] ? Number(flags["max-tokens"]) : undefined,
              max_cost_micro: flags["max-cost-micro"] ? Number(flags["max-cost-micro"]) : undefined,
            }),
            command: "revise_budget",
          },
          json,
        );
        break;
      case "revise-scope":
        emit({ epoch: engine.reviseScope(id, String(flags["scope-version"] ?? "")), command: "revise_scope" }, json);
        break;
      case "explain-step":
        emit(engine.explainStep(id, String(flags.step ?? positional[1] ?? "")), json);
        break;
      case "operations":
        emit({ operations: engine.listOperations(id) }, json);
        break;
      case "observations":
        emit({ observations: engine.storage.list("observations", id) }, json);
        break;
      case "invocations":
        emit({ invocations: engine.storage.list("invocations", id) }, json);
        break;
      case "coverage":
        emit({ coverage: engine.storage.list("coverage_items", id) }, json);
        break;
      case "goals":
        emit({ goals: engine.storage.list("goals", id) }, json);
        break;
      case "artifacts":
        emit({ artifacts: engine.storage.list("artifacts", id) }, json);
        break;
      case "reconcile": {
        const inv = flagString(flags, "invocation");
        const verdict = flagString(flags, "verdict");
        if (verdict) {
          if (!inv) throw new Error("reconcile --verdict requires --invocation <id>");
          if (!["confirmed_not_sent", "confirmed_completed", "acknowledged_unknown"].includes(verdict)) {
            throw new Error("--verdict must be confirmed_not_sent | confirmed_completed | acknowledged_unknown");
          }
          const numeric = (key: string): number | undefined => {
            const raw = flags[key];
            // A bare/empty flag is missing, not zero.
            if (typeof raw !== "string" || raw.trim() === "") return undefined;
            return Number(raw);
          };
          const actualKeys = ["actual-calls", "actual-tokens", "actual-cost-micro"] as const;
          const hasActual = actualKeys.some((key) => flags[key] !== undefined);
          const note = flagString(flags, "note") ?? "";
          const basis = flagString(flags, "basis") ?? note;
          const budgetArg = hasActual
            ? {
                actual: {
                  calls: numeric("actual-calls"),
                  tokens: numeric("actual-tokens"),
                  cost: numeric("actual-cost-micro"),
                },
                basis,
              }
            : basis
              ? { basis }
              : undefined;
          const adjudicated = engine.adjudicate(
            id,
            inv,
            verdict as "confirmed_not_sent" | "confirmed_completed" | "acknowledged_unknown",
            note,
            budgetArg,
          );
          emit(
            { adjudicate: adjudicated, invocation: inv, verdict },
            json,
            `adjudicate ${inv}: ${adjudicated.state}${adjudicated.budget_action ? ` budget=${adjudicated.budget_action}` : ""}`,
          );
          break;
        }
        emit({ reconcile: await engine.reconcile(id, inv), invocation: inv ?? null }, json);
        break;
      }
      default:
        throw new Error(`unknown command ${cmd}\n${HELP}`);
    }
  } catch (err) {
    if (err instanceof DomainError) {
      console.error(`${err.code}: ${err.message}`);
      process.exitCode = 2;
    } else {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    }
  } finally {
    engine?.close();
  }
}

await main();
