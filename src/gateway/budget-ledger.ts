import { DomainError } from "../domain/errors.ts";
import { nowIso } from "../storage/db.ts";
import type { StorageService } from "../storage/service.ts";

export type Resource = "cost" | "tokens" | "calls";

export class BudgetLedger {
  constructor(private readonly storage: StorageService) {}

  snapshot(campaignId: string): Record<string, number | string> {
    const row = this.storage.store.db.prepare("SELECT * FROM budget_accounts WHERE campaign_id = ?").get(campaignId) as
      | Record<string, unknown>
      | undefined;
    if (!row) throw new DomainError("budget_missing", "no budget account", "protocol_error");
    return row as Record<string, number | string>;
  }

  remainingCalls(campaignId: string): number {
    const snap = this.snapshot(campaignId);
    return Number(snap.free_calls);
  }

  canAdmit(campaignId: string, calls = 1, tokens = 0, cost = 0): boolean {
    const snap = this.snapshot(campaignId);
    if (Number(snap.overrun_calls) > 0 || Number(snap.overrun_tokens) > 0 || Number(snap.overrun_cost) > 0) return false;
    const totalCalls = Number(snap.total_calls);
    const totalTokens = Number(snap.total_tokens);
    const totalCost = Number(snap.total_cost_micro);
    if (totalCalls > 0 && Number(snap.free_calls) < calls) return false;
    if (totalTokens > 0 && Number(snap.free_tokens) < tokens) return false;
    if (totalCost > 0 && Number(snap.free_cost) < cost) return false;
    if (totalCalls === 0 && totalTokens === 0 && totalCost === 0) return false;
    return true;
  }

  reserve(campaignId: string, idempotencyKey: string, calls: number, tokens: number, cost: number): void {
    this.storage.store.transaction(() => {
      const existing = this.storage.store.db
        .prepare("SELECT id FROM budget_entries WHERE campaign_id = ? AND idempotency_key = ?")
        .get(campaignId, idempotencyKey);
      if (existing) return;
      if (!this.canAdmit(campaignId, calls, tokens, cost)) {
        throw new DomainError("budget_exhausted", "root budget cap reached", "budget", { campaignId, calls, tokens, cost });
      }
      const totals = this.storage.store.db
        .prepare("SELECT total_calls, total_tokens, total_cost_micro FROM budget_accounts WHERE campaign_id = ?")
        .get(campaignId) as { total_calls: number; total_tokens: number; total_cost_micro: number };
      // total == 0 means the resource is unmetered: track reserved/spent but
      // never drive free below zero or invent overrun.
      const decCalls = Number(totals.total_calls) > 0 ? calls : 0;
      const decTokens = Number(totals.total_tokens) > 0 ? tokens : 0;
      const decCost = Number(totals.total_cost_micro) > 0 ? cost : 0;
      this.storage.store.db
        .prepare(
          `UPDATE budget_accounts SET
            free_calls = free_calls - ?, reserved_calls = reserved_calls + ?,
            free_tokens = free_tokens - ?, reserved_tokens = reserved_tokens + ?,
            free_cost = free_cost - ?, reserved_cost = reserved_cost + ?
           WHERE campaign_id = ?`,
        )
        .run(decCalls, calls, decTokens, tokens, decCost, cost, campaignId);
      this.storage.store.db
        .prepare(
          "INSERT INTO budget_entries(id, campaign_id, idempotency_key, kind, amount, resource, created_at) VALUES (?, ?, ?, 'reserve', ?, 'mixed', ?)",
        )
        .run(`bgt_${idempotencyKey}`, campaignId, idempotencyKey, calls, nowIso());
    });
  }

  tryReserve(campaignId: string, idempotencyKey: string, calls: number, tokens: number, cost: number): boolean {
    try {
      this.reserve(campaignId, idempotencyKey, calls, tokens, cost);
      return true;
    } catch (err) {
      if (err instanceof DomainError && err.code === "budget_exhausted") return false;
      throw err;
    }
  }

  releasePrepared(campaignId: string, idempotencyKey: string, calls: number, tokens: number, cost: number): void {
    this.settle(campaignId, idempotencyKey, 0, 0, 0, calls, tokens, cost);
  }

  markLiability(campaignId: string, idempotencyKey: string, calls: number, tokens: number, cost: number): void {
    this.storage.store.transaction(() => {
      const key = `liability:${idempotencyKey}`;
      const existing = this.storage.store.db
        .prepare("SELECT id FROM budget_entries WHERE campaign_id = ? AND idempotency_key = ?")
        .get(campaignId, key);
      if (existing) return;
      const bucket = this.storage.store.db
        .prepare("SELECT reserved_calls, reserved_tokens, reserved_cost FROM budget_accounts WHERE campaign_id = ?")
        .get(campaignId) as { reserved_calls: number; reserved_tokens: number; reserved_cost: number };
      if (Number(bucket.reserved_calls) < calls || Number(bucket.reserved_tokens) < tokens || Number(bucket.reserved_cost) < cost) {
        throw new DomainError(
          "budget_invariant",
          `reserved bucket ${String(bucket.reserved_calls)}/${String(bucket.reserved_tokens)}/${String(bucket.reserved_cost)} cannot cover ${calls}/${tokens}/${cost}`,
          "protocol_error",
        );
      }
      this.storage.store.db
        .prepare(
          `UPDATE budget_accounts SET
            reserved_calls = reserved_calls - ?, liability_calls = liability_calls + ?,
            reserved_tokens = reserved_tokens - ?, liability_tokens = liability_tokens + ?,
            reserved_cost = reserved_cost - ?, liability_cost = liability_cost + ?
           WHERE campaign_id = ?`,
        )
        .run(calls, calls, tokens, tokens, cost, cost, campaignId);
      this.storage.store.db
        .prepare(
          "INSERT INTO budget_entries(id, campaign_id, idempotency_key, kind, amount, resource, created_at) VALUES (?, ?, ?, 'liability', ?, 'mixed', ?)",
        )
        .run(`bgt_${key}`, campaignId, key, calls, nowIso());
    });
  }

  reconcileLiability(
    campaignId: string,
    idempotencyKey: string,
    actualCalls: number,
    liabilityCalls: number,
    actualTokens = 0,
    liabilityTokens = 0,
    actualCost = 0,
    liabilityCost = 0,
  ): void {
    this.storage.store.transaction(() => {
      const key = `reconcile:${idempotencyKey}`;
      const existing = this.storage.store.db
        .prepare("SELECT id FROM budget_entries WHERE campaign_id = ? AND idempotency_key = ?")
        .get(campaignId, key);
      if (existing) return;
      this.moveLiability("calls", campaignId, liabilityCalls, actualCalls);
      this.moveLiability("tokens", campaignId, liabilityTokens, actualTokens);
      this.moveLiability("cost", campaignId, liabilityCost, actualCost);
      this.storage.store.db
        .prepare(
          "INSERT INTO budget_entries(id, campaign_id, idempotency_key, kind, amount, resource, created_at) VALUES (?, ?, ?, 'reconcile', ?, 'mixed', ?)",
        )
        .run(`bgt_${key}`, campaignId, key, actualCalls, nowIso());
    });
  }

  settle(campaignId: string, idempotencyKey: string, calls: number, tokens: number, cost: number, reservedCalls: number, reservedTokens: number, reservedCost: number): void {
    this.storage.store.transaction(() => {
      const settleKey = `settle:${idempotencyKey}`;
      const existing = this.storage.store.db
        .prepare("SELECT id FROM budget_entries WHERE campaign_id = ? AND idempotency_key = ?")
        .get(campaignId, settleKey);
      if (existing) return;
      this.applySettle("calls", campaignId, reservedCalls, calls);
      this.applySettle("tokens", campaignId, reservedTokens, tokens);
      this.applySettle("cost", campaignId, reservedCost, cost);
      this.storage.store.db
        .prepare(
          "INSERT INTO budget_entries(id, campaign_id, idempotency_key, kind, amount, resource, created_at) VALUES (?, ?, ?, 'settle', ?, 'mixed', ?)",
        )
        .run(`bgt_${settleKey}`, campaignId, settleKey, calls, nowIso());
    });
  }

  private applySettle(resource: Resource, campaignId: string, reserved: number, actual: number): void {
    const free = resource === "calls" ? "free_calls" : resource === "tokens" ? "free_tokens" : "free_cost";
    const reservedCol = resource === "calls" ? "reserved_calls" : resource === "tokens" ? "reserved_tokens" : "reserved_cost";
    const spent = resource === "calls" ? "spent_calls" : resource === "tokens" ? "spent_tokens" : "spent_cost";
    const overrun = resource === "calls" ? "overrun_calls" : resource === "tokens" ? "overrun_tokens" : "overrun_cost";
    const total = resource === "calls" ? "total_calls" : resource === "tokens" ? "total_tokens" : "total_cost_micro";
    const row = this.storage.store.db
      .prepare(`SELECT ${free} as free, ${reservedCol} as reserved, ${total} as total FROM budget_accounts WHERE campaign_id = ?`)
      .get(campaignId) as { free: number; reserved: number; total: number };
    let nextFree = Number(row.free);
    // Never clamp an exhausted reserve to zero: that would hide a second
    // consumption of the same reservation. C12-C13 production paths use
    // InvocationResolution, which enforces the same invariant explicitly.
    if (Number(row.reserved) < reserved) {
      throw new DomainError("budget_invariant", `reserved bucket ${String(row.reserved)} < ${reserved}`, "protocol_error");
    }
    let nextReserved = Number(row.reserved) - reserved;
    let extra = 0;
    if (Number(row.total) > 0) {
      if (actual <= reserved) {
        nextFree += reserved - actual;
      } else {
        extra = actual - reserved;
        if (nextFree >= extra) {
          nextFree -= extra;
          extra = 0;
        } else {
          extra -= nextFree;
          nextFree = 0;
        }
      }
    }
    // Unmetered (total == 0): free/overrun stay untouched; spent is recorded.
    this.storage.store.db
      .prepare(
        `UPDATE budget_accounts SET ${free} = ?, ${reservedCol} = ?, ${spent} = ${spent} + ?, ${overrun} = ${overrun} + ? WHERE campaign_id = ?`,
      )
      .run(nextFree, nextReserved, actual, extra, campaignId);
  }

  private moveLiability(resource: Resource, campaignId: string, liability: number, actual: number): void {
    const free = resource === "calls" ? "free_calls" : resource === "tokens" ? "free_tokens" : "free_cost";
    const liab = resource === "calls" ? "liability_calls" : resource === "tokens" ? "liability_tokens" : "liability_cost";
    const spent = resource === "calls" ? "spent_calls" : resource === "tokens" ? "spent_tokens" : "spent_cost";
    const overrun = resource === "calls" ? "overrun_calls" : resource === "tokens" ? "overrun_tokens" : "overrun_cost";
    const total = resource === "calls" ? "total_calls" : resource === "tokens" ? "total_tokens" : "total_cost_micro";
    const row = this.storage.store.db
      .prepare(`SELECT ${free} as free, ${liab} as liability, ${total} as total FROM budget_accounts WHERE campaign_id = ?`)
      .get(campaignId) as { free: number; liability: number; total: number };
    let nextFree = Number(row.free);
    if (Number(row.liability) < liability) {
      throw new DomainError("budget_invariant", `liability bucket ${String(row.liability)} < ${liability}`, "protocol_error");
    }
    let nextLiab = Number(row.liability) - liability;
    let extra = 0;
    if (Number(row.total) > 0) {
      if (actual <= liability) {
        nextFree += liability - actual;
      } else {
        extra = actual - liability;
        if (nextFree >= extra) {
          nextFree -= extra;
          extra = 0;
        } else {
          extra -= nextFree;
          nextFree = 0;
        }
      }
    }
    this.storage.store.db
      .prepare(`UPDATE budget_accounts SET ${free} = ?, ${liab} = ?, ${spent} = ${spent} + ?, ${overrun} = ${overrun} + ? WHERE campaign_id = ?`)
      .run(nextFree, nextLiab, actual, extra, campaignId);
  }
}
