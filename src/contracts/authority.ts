import type { ControllerLease, RunLease } from "../domain/types.ts";

/**
 * Who is allowed to write business state. This is a server-internal contract:
 * it is never a model tool parameter, never parsed from an HTTP body, and
 * never echoed back to a worker. C11 will require every production write path
 * to build one from a live lease or an explicit recovery/archival context.
 */
export type WriteAuthoritySource = "worker" | "controller" | "recovery" | "archival" | "system";

interface WriteAuthorityBase {
  /** Stable producer id for audit (worker id, recovery task, CLI entry). */
  producer: string;
  /** Why this write is allowed without a worker lease; required off-worker. */
  reason?: string;
}

/**
 * Explicit provenance for one write. `run` is the live RunLease a worker write
 * must re-prove inside its transaction; `controller` is the ControllerLease a
 * controller/recovery write acts under. Non-worker sources carry a reason so
 * an audit can tell a legitimate recovery/archival write from a stale worker.
 */
export type WriteAuthority =
  | (WriteAuthorityBase & {
      source: "worker";
      run: RunLease;
      controller?: ControllerLease;
    })
  | (WriteAuthorityBase & {
      source: "controller";
      controller: ControllerLease;
      run?: RunLease;
    })
  | (WriteAuthorityBase & {
      source: "recovery" | "archival" | "system";
      reason: string;
      run?: RunLease;
      controller?: ControllerLease;
    });

/** Worker writes always carry the lease they must re-prove in the write txn. */
export function isWorkerAuthority(authority: WriteAuthority): authority is Extract<WriteAuthority, { source: "worker" }> {
  return authority.source === "worker";
}
