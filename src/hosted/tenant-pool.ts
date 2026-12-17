import { Database } from "bun:sqlite";
import * as Fs from "node:fs";
import * as Path from "node:path";

/** Tenant containers stop after this long without work (must match deploy/cloudflare/worker.ts). */
export const TENANT_IDLE_MS = 2 * 60 * 1000;

export class QuotaExceededError extends Error {}

export interface TenantPoolOptions {
  readonly tenantId: string;
  readonly dataDir: string;
  readonly maxSlots: number;
  /** Monthly container time, including the idle tail each container is kept warm for. */
  readonly monthlySeconds: number;
  readonly now?: () => number;
}

/**
 * Leases container slots to one customer. Guarantees a slot never runs two shards at
 * once (they share a work dir), caps parallelism at the plan limit across all of the
 * customer's runs, and stops new work once the monthly container time is used up.
 */
export class TenantPool {
  readonly tenantId: string;
  private readonly free: Array<number>;
  private readonly waiting: Array<(slot: number) => void> = [];
  private readonly warmUntil = new Map<number, number>();
  private readonly db: Database;
  private readonly now: () => number;

  constructor(private readonly opts: TenantPoolOptions) {
    this.tenantId = opts.tenantId;
    this.now = opts.now ?? Date.now;
    this.free = Array.from({ length: opts.maxSlots }, (_, i) => i);
    Fs.mkdirSync(opts.dataDir, { recursive: true });
    this.db = new Database(Path.join(opts.dataDir, "usage.db"), { create: true });
    this.db.run("PRAGMA busy_timeout = 5000;");
    this.db.run("CREATE TABLE IF NOT EXISTS usage (month TEXT PRIMARY KEY, ms INTEGER NOT NULL);");
  }

  private month(): string {
    return new Date(this.now()).toISOString().slice(0, 7);
  }

  private charge(ms: number): void {
    this.db
      .query(
        "INSERT INTO usage (month, ms) VALUES (?1, ?2) ON CONFLICT(month) DO UPDATE SET ms = ms + excluded.ms",
      )
      .run(this.month(), Math.round(ms));
  }

  usedSeconds(): number {
    const row = this.db
      .query<{ ms: number }, [string]>("SELECT ms FROM usage WHERE month = ?1")
      .get(this.month());
    return Math.max(0, Math.round((row?.ms ?? 0) / 1000));
  }

  async withSlot<T>(fn: (slot: number) => Promise<T>): Promise<T> {
    const slot = this.free.shift() ?? (await new Promise<number>((r) => this.waiting.push(r)));
    try {
      if (this.usedSeconds() >= this.opts.monthlySeconds) {
        throw new QuotaExceededError(
          `Monthly compute limit reached (${Math.round(this.opts.monthlySeconds / 3600)} container-hours). It resets on the 1st (UTC).`,
        );
      }
      const startedAt = this.now();
      // The previous run already paid for this container's idle tail; refund the unused part.
      const refund = Math.max(0, (this.warmUntil.get(slot) ?? 0) - startedAt);
      this.warmUntil.delete(slot);
      try {
        return await fn(slot);
      } finally {
        const endedAt = this.now();
        this.charge(endedAt - startedAt + TENANT_IDLE_MS - refund);
        this.warmUntil.set(slot, endedAt + TENANT_IDLE_MS);
      }
    } finally {
      const next = this.waiting.shift();
      if (next) next(slot);
      else {
        // Lowest slots first, so small runs keep hitting the same warm containers.
        this.free.push(slot);
        this.free.sort((a, b) => a - b);
      }
    }
  }

  close(): void {
    this.db.close();
  }
}
