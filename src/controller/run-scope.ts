/**
 * Per-run lifetime owner.
 *
 * A worker run owns a small set of resources that must all die together and
 * exactly once: the heartbeat timer, the worker/gateway abort switch, the
 * active-worker registry entry, the Kali Playwright session. They are released
 * on success and on every exception path, so an aborted or crashed run never
 * leaves a timer polling, a gateway admitting calls, or a browser session
 * behind.
 *
 * `defer`, `abort` and `dispose` are idempotent. One failing disposer is
 * reported but never prevents the remaining cleanups from running — a broken
 * Playwright close must not keep a model gateway open.
 */
export type ScopeDisposer = () => void;

export interface ScopeDisposeReport {
  /** How many disposers this dispose call actually ran. */
  disposed: number;
  /** Errors thrown by individual disposers (already contained). */
  errors: unknown[];
}

interface DisposerEntry {
  fn: ScopeDisposer;
  done: boolean;
}

export class RunScope {
  private readonly entries: DisposerEntry[] = [];
  private readonly ctrl = new AbortController();
  private report: ScopeDisposeReport | null = null;
  private abortReason: unknown = undefined;
  private abortNotified = false;

  /** The scope's cancellation signal. Aborted by abort() or dispose(). */
  get signal(): AbortSignal {
    return this.ctrl.signal;
  }

  get aborted(): boolean {
    return this.ctrl.signal.aborted;
  }

  get disposed(): boolean {
    return this.report !== null;
  }

  get reason(): unknown {
    return this.abortReason;
  }

  /**
   * Register a cleanup that runs exactly once: on the returned handle, on
   * abort(), or on dispose() — whichever comes first. Registering after the
   * scope is already disposed runs the cleanup immediately, so a late caller
   * never leaks what it just created.
   */
  defer(fn: ScopeDisposer): ScopeDisposer {
    const entry: DisposerEntry = { fn, done: false };
    if (this.report) {
      // Disposed while this call was being set up: release right away.
      const errors: unknown[] = [];
      this.runEntry(entry, errors);
      return () => {};
    }
    this.entries.push(entry);
    return () => {
      const errors: unknown[] = [];
      this.runEntry(entry, errors);
    };
  }

  /**
   * Run exactly once when the scope aborts (external cancellation). A scope
   * that is disposed without aborting also fires these: dispose means "this
   * run is over", never "keep working".
   */
  onAbort(fn: (reason: unknown) => void): void {
    const listener = (): void => {
      try {
        fn(this.abortReason);
      } catch {
        // one abort handler must not prevent the others
      }
    };
    if (this.aborted) {
      listener();
      return;
    }
    this.ctrl.signal.addEventListener("abort", listener, { once: true });
    this.defer(() => this.ctrl.signal.removeEventListener("abort", listener));
  }

  /** setInterval as a scope resource: unref'd and cleared exactly once. */
  interval(fn: () => void, ms: number): void {
    const timer = setInterval(fn, ms);
    timer.unref();
    this.defer(() => clearInterval(timer));
  }

  /** setTimeout as a scope resource: unref'd and cleared exactly once. */
  timeout(fn: () => void, ms: number): void {
    const timer = setTimeout(fn, ms);
    timer.unref();
    this.defer(() => clearTimeout(timer));
  }

  /**
   * Follow an external AbortSignal: when it fires, this scope aborts with its
   * reason. The listener is removed on dispose.
   */
  follow(signal: AbortSignal): void {
    if (signal.aborted) {
      this.abort(signal.reason);
      return;
    }
    const listener = (): void => this.abort(signal.reason);
    signal.addEventListener("abort", listener, { once: true });
    this.defer(() => signal.removeEventListener("abort", listener));
  }

  /** Cancel the run. Idempotent; the first reason wins. */
  abort(reason?: unknown): void {
    if (this.abortNotified) return;
    this.abortNotified = true;
    this.abortReason = reason;
    if (!this.ctrl.signal.aborted) this.ctrl.abort(reason);
  }

  /**
   * Release everything. Aborts first (a disposed run must not keep sending),
   * then runs every registered cleanup once. Idempotent: the first report is
   * returned for every later call.
   */
  dispose(): ScopeDisposeReport {
    if (this.report) return this.report;
    this.abort("disposed");
    const errors: unknown[] = [];
    let disposedCount = 0;
    for (const entry of this.entries.splice(0, this.entries.length)) {
      if (this.runEntry(entry, errors)) disposedCount += 1;
    }
    this.report = { disposed: disposedCount, errors };
    return this.report;
  }

  private runEntry(entry: DisposerEntry, errors: unknown[]): boolean {
    if (entry.done) return false;
    entry.done = true;
    try {
      entry.fn();
    } catch (err) {
      errors.push(err);
    }
    return true;
  }
}
