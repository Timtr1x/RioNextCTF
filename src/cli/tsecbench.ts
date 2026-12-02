import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { availableParallelism, totalmem } from "node:os";
import { SharedKali } from "../contest/shared-kali.ts";
import { ProviderCatalog } from "../provider/catalog.ts";
import { resolveSlot } from "../provider/router.ts";
import { parseWorkersFlag } from "../contracts/config.ts";
import { TSecBenchClient } from "../tsecbench/api.ts";
import { TSecRunnerFactory } from "../tsecbench/runner.ts";
import { hasStrategistSlot, TSecStrategyAgent } from "../tsecbench/strategy.ts";
import { TSecSupervisor, type TSecSlotInfo } from "../tsecbench/supervisor.ts";

export const TSEC_HELP = `RioNext TSecBench fully automatic mode

  rionext tsecbench run [--slots 3] [--workers 1] [--hint-after-minutes 15]
                        [--rotate-after-minutes 20] [--activity-grace-minutes 5]
                        [--max-stall-minutes 40] [--max-concurrent-execute N]
                        [--duration-minutes N] [--max-cycles 1000]
  rionext tsecbench status
  rionext tsecbench stop

Required environment:
  BENCHMARK_TOKEN       task UUID; sent only as the BENCHMARK_TOKEN header
  BENCHMARK_BASE_URL    benchmark API base URL

Before any benchmark request, run performs exactly one HTTP VPN preflight at
http://10.0.100.58 and exits unless HTTP 200 JSON has status="ok".

No manual flag acceptance is used. Containers start/close automatically (hard
cap 3), every flag is submitted automatically, and partial flags resume the
same campaign. A platform hint is requested at most once per challenge after
the time gate. Configure an explicit strategist model to let the TSecBench-only
strategy agent choose start/hint/reset/close actions:

  rionext provider slots --strategist mdl_...

Without that slot, deterministic selection and time-gated hints remain fully
automatic. State lives in <data-dir>/tsecbench/. Restarting run reconciles with
the platform board and resumes existing campaigns.
`;

const SHARED_CONTAINER_NAME = "rionext-kali-tsecbench";

function paths(baseDir: string): { dir: string; stateFile: string; stopFile: string } {
  const dir = join(baseDir, "tsecbench");
  return { dir, stateFile: join(dir, "state.json"), stopFile: join(dir, "STOP") };
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function credentials(): { token: string; baseUrl: string } {
  const token = process.env.BENCHMARK_TOKEN?.trim();
  const baseUrl = process.env.BENCHMARK_BASE_URL?.trim();
  if (!token) throw new Error("BENCHMARK_TOKEN is required");
  if (!baseUrl) throw new Error("BENCHMARK_BASE_URL is required");
  return { token, baseUrl };
}

function syncProviders(baseDir: string, dir: string, log: (line: string) => void): void {
  for (const file of ["providers.json", "provider-secrets.json"]) {
    const source = join(baseDir, file);
    const destination = join(dir, file);
    if (!existsSync(source)) continue;
    const changed = !existsSync(destination) || !readFileSync(source).equals(readFileSync(destination));
    if (changed) {
      copyFileSync(source, destination);
      log(`synced ${file} into tsecbench dir`);
    }
  }
}

function minutesFlag(value: string | boolean | undefined, fallback: number, allowZero: boolean): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || (allowZero ? parsed < 0 : parsed <= 0)) {
    throw new Error(`invalid minutes value: ${String(value)}`);
  }
  return parsed;
}

export async function handleTSecBenchCommand(
  positional: string[],
  flags: Record<string, string | boolean>,
  baseDir: string,
): Promise<void> {
  const sub = positional[0] ?? "run";
  const { dir, stateFile, stopFile } = paths(baseDir);
  const log = (line: string): void => console.log(`[${new Date().toISOString()}] ${line}`);

  if (sub === "status") {
    if (!existsSync(stateFile)) {
      console.log(`no TSecBench state in ${dir}`);
      return;
    }
    const state = JSON.parse(readFileSync(stateFile, "utf8")) as {
      pid?: number;
      updated_at?: string;
      updatedAt?: string;
      ticks?: number;
      awarded?: number;
      active?: TSecSlotInfo[];
      finished?: TSecSlotInfo[];
      quarantined?: string[];
      deferred?: string[];
      strategyRationale?: string;
    };
    console.log(`pid ${state.pid} (${state.pid && pidAlive(state.pid) ? "alive" : "gone"}) ticks ${state.ticks ?? 0}`);
    console.log(`updated ${state.updatedAt ?? state.updated_at ?? "unknown"}; awarded ${state.awarded ?? 0}`);
    console.log(`strategy: ${state.strategyRationale ?? "unknown"}`);
    for (const slot of state.active ?? []) {
      console.log(`  ${slot.uniqueCode} ${slot.phase} flags wrong=${slot.wrongAttempts} resets=${slot.resetCount} ${slot.note}`);
    }
    if (state.quarantined?.length) console.log(`quarantined: ${state.quarantined.join(", ")}`);
    if (state.deferred?.length) console.log(`deferred: ${state.deferred.join(", ")}`);
    return;
  }

  if (sub === "stop") {
    mkdirSync(dir, { recursive: true });
    writeFileSync(stopFile, String(Date.now()), "utf8");
    const runner = new TSecRunnerFactory(dir, {});
    const cancelled = runner.control().cancelAll();
    runner.dispose();
    try {
      new SharedKali({ name: SHARED_CONTAINER_NAME, mountHost: join(dir, "workspace"), dataDir: dir }).kill();
    } catch {
      // No surviving local container is fine. The live supervisor closes all
      // remote containers after observing STOP; a later run reconciles the rest.
    }
    console.log(cancelled.length ? `stop requested; cancelled: ${cancelled.join(", ")}` : "stop requested");
    return;
  }

  if (sub !== "run") throw new Error(`unknown tsecbench subcommand ${sub}\n${TSEC_HELP}`);

  mkdirSync(dir, { recursive: true });
  const { token, baseUrl } = credentials();
  const api = new TSecBenchClient({ token, baseUrl, onLog: log });
  try {
    await api.preflightVpn();
  } catch (err) {
    throw new Error(
      `VPN preflight failed; no benchmark API was called. Reconnect the range VPN and restart. ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  log("VPN preflight passed");

  syncProviders(baseDir, dir, log);
  if (!existsSync(join(dir, "providers.json"))) {
    throw new Error(`no provider catalog in ${baseDir}; run rionext provider add first`);
  }
  const catalog = new ProviderCatalog(dir);
  try {
    resolveSlot(catalog, "solver");
  } catch (err) {
    throw new Error(`solver slot unusable: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (existsSync(stateFile)) {
    try {
      const state = JSON.parse(readFileSync(stateFile, "utf8")) as { pid?: number };
      if (state.pid && state.pid !== process.pid && pidAlive(state.pid)) {
        throw new Error(`TSecBench supervisor already running (pid ${state.pid}); stop it first`);
      }
    } catch (err) {
      if (err instanceof SyntaxError) {
        // Corrupt state is replaced; platform reconciliation remains authoritative.
      } else throw err;
    }
  }
  rmSync(stopFile, { force: true });

  const slots = Number(flags.slots ?? 3);
  if (!Number.isInteger(slots) || slots < 1 || slots > 3) throw new Error("--slots must be an integer from 1 to 3");
  const hintAfterMs = minutesFlag(flags["hint-after-minutes"], 15, true) * 60_000;
  const rotateAfterMs = minutesFlag(flags["rotate-after-minutes"], 20, true) * 60_000;
  const activityGraceMs = minutesFlag(flags["activity-grace-minutes"], 5, true) * 60_000;
  const maxStallMs = minutesFlag(flags["max-stall-minutes"], 40, true) * 60_000;
  const duration = flags["duration-minutes"] === undefined ? null : minutesFlag(flags["duration-minutes"], 1, false);
  const deadlineMs = duration == null ? null : Date.now() + duration * 60_000;
  const limits = {
    cpus: String(Math.max(1, Math.min(4, availableParallelism()))),
    memory: `${Math.max(2, Math.min(6, Math.floor(totalmem() / 1024 ** 3)))}g`,
  };
  const shared = { name: SHARED_CONTAINER_NAME, mountHost: join(dir, "workspace"), limits };
  const runner = new TSecRunnerFactory(dir, {
    maxCycles: Number(flags["max-cycles"] ?? 1000) || 1000,
    shared,
    workers: parseWorkersFlag(flags) ?? undefined,
    flags,
    deadlineMs,
    onLog: log,
  });
  const sharedKali = new SharedKali({
    name: shared.name,
    mountHost: shared.mountHost,
    dataDir: dir,
    limits,
    onLog: log,
  });
  const strategist = hasStrategistSlot(catalog) ? new TSecStrategyAgent(catalog) : undefined;
  log(strategist ? "strategy agent enabled (strategist slot)" : "no strategist slot; deterministic fully automatic strategy");

  const supervisor = new TSecSupervisor({
    dir,
    api,
    runner,
    strategist,
    sharedKali,
    maxActive: slots,
    hintAfterMs,
    stallTimeoutMs: rotateAfterMs,
    activityGraceMs,
    maxStallMs,
    deadlineMs,
    stateFile,
    stopFile,
    onLog: log,
  });
  const onSignal = (): void => {
    log("signal received; automatic cleanup requested");
    supervisor.requestStop();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    await supervisor.run();
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    runner.dispose();
  }
}
