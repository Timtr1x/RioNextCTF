export interface DeadlineResult<T> {
  ok: boolean;
  value?: T;
  residual: "none" | "uncertain" | "timeout";
}

/** Node timers store delays in a signed 32-bit int; larger values fire at once. */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

export interface CancelSource {
  signal?: AbortSignal;
  /** Reason recorded when this source fires. */
  reason: string;
}

export interface Cancellation {
  signal: AbortSignal;
  readonly reason: string | null;
  readonly aborted: boolean;
  /** Removes every listener/timer. Idempotent; never aborts the signal. */
  dispose(): void;
}

/**
 * One per-call cancellation switch for the whole model lifecycle: worker /
 * engine abort, the caller's stream signal, lease loss, gateway close and the
 * campaign/call fixed deadline all feed the same AbortSignal used by the
 * semaphore queue and the provider request.
 *
 * Listeners use `{ once: true }` and are removed by `dispose()`, so a stream
 * that ends normally never leaves listeners on a long-lived worker signal.
 * `dispose()` is idempotent and does not abort; only a real source or the
 * deadline aborts the combined signal.
 */
export function cancellationSignal(
  sources: readonly CancelSource[],
  deadline?: { at: number; reason: string },
): Cancellation {
  const ctrl = new AbortController();
  const cleanups: Array<() => void> = [];
  let reason: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  const fire = (why: string): void => {
    if (ctrl.signal.aborted) return;
    reason = why;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    ctrl.abort(why);
  };
  /**
   * Node's timers store the delay in a signed 32-bit int: anything above
   * 2147483647ms (~24.8 days) fires immediately. A 30-day campaign deadline
   * would therefore abort a live call. Clamp the wait and re-arm until the
   * real instant; clock jumps in either direction are handled the same way.
   */
  const arm = (): void => {
    if (disposed || ctrl.signal.aborted || !deadline) return;
    const remaining = deadline.at - Date.now();
    if (remaining <= 0) {
      fire(deadline.reason);
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      if (disposed || ctrl.signal.aborted) return;
      if (Date.now() >= deadline.at) fire(deadline.reason);
      else arm();
    }, Math.min(remaining, MAX_TIMER_DELAY_MS));
    timer.unref?.();
  };
  for (const source of sources) {
    const signal = source.signal;
    if (!signal) continue;
    if (signal.aborted) {
      fire(source.reason);
      break;
    }
    const listener = (): void => fire(source.reason);
    signal.addEventListener("abort", listener, { once: true });
    cleanups.push(() => signal.removeEventListener("abort", listener));
  }
  if (!ctrl.signal.aborted) arm();
  return {
    signal: ctrl.signal,
    get reason(): string | null {
      return reason;
    },
    get aborted(): boolean {
      return ctrl.signal.aborted;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      for (const cleanup of cleanups.splice(0, cleanups.length)) cleanup();
    },
  };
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
