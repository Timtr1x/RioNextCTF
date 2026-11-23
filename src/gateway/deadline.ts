export interface DeadlineResult<T> {
  ok: boolean;
  value?: T;
  residual: "none" | "uncertain" | "timeout";
}

export interface RunDeadlineSource {
  getRun(runId: string): Record<string, unknown>;
}

/**
 * An AbortSignal that fires when the run's DATABASE lease actually lapses —
 * not when a snapshot taken at call time says so. A live worker's heartbeats
 * keep moving the row, so a long call or a long queue wait is never truncated
 * by a stale initial TTL; a dead worker's calls still die within one poll of
 * the real expiry.
 *
 * `dispose` (and its alias `stop`) is idempotent and clears the poll timer;
 * once the signal has aborted the watcher never polls again.
 */
export function leaseWatchSignal(
  storage: RunDeadlineSource,
  runId: string,
  pollMs = 2_000,
): { signal: AbortSignal; stop: () => void; dispose: () => void; readonly aborted: boolean } {
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;
  const clear = (): void => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
  const fire = (reason: string): void => {
    if (!ctrl.signal.aborted) ctrl.abort(reason);
    // An aborted watch has nothing left to observe: stop polling in the same
    // tick instead of leaving a dead interval behind.
    clear();
  };
  timer = setInterval(() => {
    if (disposed || ctrl.signal.aborted) {
      clear();
      return;
    }
    try {
      const dl = Number(storage.getRun(runId).deadline_ms);
      if (Date.now() >= dl) fire("lease_expired");
    } catch {
      fire("run_unreadable");
    }
  }, pollMs);
  timer.unref();
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    clear();
  };
  return {
    signal: ctrl.signal,
    stop: dispose,
    dispose,
    get aborted(): boolean {
      return ctrl.signal.aborted;
    },
  };
}

export async function runWithOuterDeadline<T>(
  ms: number,
  fn: (signal: AbortSignal) => Promise<T>,
  ignoresAbort = false,
): Promise<DeadlineResult<T>> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const work = fn(ctrl.signal);
    const raced = await Promise.race([
      work.then((value) => ({ tag: "ok" as const, value })),
      new Promise<{ tag: "timeout" }>((resolve) => {
        ctrl.signal.addEventListener("abort", () => resolve({ tag: "timeout" }));
      }),
    ]);
    if (raced.tag === "timeout") {
      if (!ignoresAbort) {
        return { ok: false, residual: "timeout" };
      }
      return { ok: false, residual: "uncertain" };
    }
    return { ok: true, value: raced.value, residual: "none" };
  } finally {
    clearTimeout(timer);
  }
}

/** Tool-dispatch guard: aborts the invocation when the run's real lease
 *  lapses (polled), leaving per-call timeouts to the container-side caps. */
export async function runWithLeaseWatch<T>(
  storage: RunDeadlineSource,
  runId: string,
  fn: (signal: AbortSignal) => Promise<T>,
  ignoresAbort = false,
): Promise<DeadlineResult<T>> {
  const watch = leaseWatchSignal(storage, runId);
  try {
    const work = fn(watch.signal);
    const raced = await Promise.race([
      work.then((value) => ({ tag: "ok" as const, value })),
      new Promise<{ tag: "timeout" }>((resolve) => {
        watch.signal.addEventListener("abort", () => resolve({ tag: "timeout" }));
      }),
    ]);
    if (raced.tag === "timeout") {
      if (!ignoresAbort) return { ok: false, residual: "timeout" };
      return { ok: false, residual: "uncertain" };
    }
    return { ok: true, value: raced.value, residual: "none" };
  } finally {
    watch.stop();
  }
}
