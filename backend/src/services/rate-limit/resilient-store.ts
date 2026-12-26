import type { RateLimitEntry, RateLimitStore } from "../../middleware/rate-limit";
import { computeRateLimitKey, isHashedRateLimitKey, RateLimitKeyError, RateLimitKeyKind } from "./key";
import { RateLimitResultError } from "./postgres-store";

/**
 * Structured rate-limit events. Fields are fixed, non-sensitive values only (reason codes, counts,
 * durations). Never pass keys, identifiers, IPs, HMACs, secrets or database error messages here.
 */
export type RateLimitLogEvent =
  | { event: "rate_limit.store_selected"; store: "memory" | "postgres"; queryTimeoutMs?: number; poolMax?: number }
  | { event: "rate_limit.store_degraded"; reason: string; fallbackRequests: number }
  | { event: "rate_limit.store_recovered"; degradedForMs: number; fallbackRequests: number }
  | { event: "rate_limit.cleanup"; deleted: number }
  | { event: "rate_limit.cleanup_failed"; reason: string }
  | { event: "rate_limit.audit_failed"; limitType: "ip" | "identifier"; reason: string };

export type RateLimitLogger = (entry: RateLimitLogEvent) => void;

export const defaultRateLimitLogger: RateLimitLogger = (entry) => {
  const { event, ...fields } = entry;
  const line = `[rate-limit] ${event} ${JSON.stringify(fields)}`;
  if (event === "rate_limit.store_degraded" || event.endsWith("_failed")) console.warn(line);
  else console.log(line);
};

/** Turns an error into a short reason code. Messages and details are never used: they can quote row data. */
export function rateLimitFailureReason(err: unknown): string {
  if (err instanceof RateLimitDeadlineError) return "deadline";
  if (err instanceof RateLimitResultError) return "bad_result";
  const e = err as { code?: unknown; message?: unknown } | null;
  const code = typeof e?.code === "string" ? e.code : "";
  if (code === "57014") return "timeout"; // query_canceled (statement_timeout)
  if (/^[0-9A-Z]{5}$/.test(code)) return `query_error_${code}`; // SQLSTATE only
  if (["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EHOSTUNREACH", "ETIMEDOUT", "EAI_AGAIN"].includes(code)) return "connect";
  const message = typeof e?.message === "string" ? e.message : "";
  if (/timeout/i.test(message) && /connect/i.test(message)) return "connect_timeout";
  if (/Query read timeout/i.test(message)) return "timeout";
  if (/Connection terminated/i.test(message)) return "connect";
  return "error";
}

export class RateLimitDeadlineError extends Error {
  constructor() {
    super("Rate-limit store deadline exceeded.");
    this.name = "RateLimitDeadlineError";
  }
}

export interface ResilientRateLimitStoreOptions {
  /** The shared store (PostgreSQL). */
  primary: RateLimitStore;
  /** Per-process store used while the primary is failing. */
  fallback: RateLimitStore;
  /** Decoded RATE_LIMIT_HMAC_SECRET. */
  hmacKey: Buffer;
  /** Overall deadline for one primary call (query timeout + a small margin). */
  deadlineMs: number;
  /** While degraded, try the primary at most this often (decision S6-D3: 5 s). */
  retryIntervalMs?: number;
  /** Repeat the degraded warning at most this often. */
  degradedLogIntervalMs?: number;
  logger?: RateLimitLogger;
  clock?: () => number;
}

/**
 * PostgreSQL first, memory when PostgreSQL is slow or down; never "allow without counting".
 * - Keys are HMACed before either store sees them (keyFor), so in postgres mode no raw identifier is
 *   held anywhere, the fallback included.
 * - A timeout, connection error or malformed result counts the request in the fallback store.
 * - While degraded, only one call per retry interval goes to PostgreSQL; the rest use memory at once.
 * - If the fallback also fails, the error propagates and the request is refused (HTTP 500).
 *
 * LIMITATION: the fallback is per process. With several API instances, a client can make up to
 * N x the limit while PostgreSQL is unavailable, and fallback counts are not merged back.
 */
export class ResilientRateLimitStore implements RateLimitStore {
  private readonly retryIntervalMs: number;
  private readonly degradedLogIntervalMs: number;
  private readonly logger: RateLimitLogger;
  private readonly clock: () => number;
  private degradedSinceMs: number | null = null;
  private nextProbeAtMs = 0;
  private lastDegradedLogMs = Number.NEGATIVE_INFINITY;
  private fallbackRequests = 0;

  constructor(private readonly options: ResilientRateLimitStoreOptions) {
    this.retryIntervalMs = options.retryIntervalMs ?? 5_000;
    this.degradedLogIntervalMs = options.degradedLogIntervalMs ?? 60_000;
    this.logger = options.logger ?? defaultRateLimitLogger;
    this.clock = options.clock ?? Date.now;
  }

  public keyFor(kind: RateLimitKeyKind, scope: string, identifier: string): string {
    return computeRateLimitKey(this.options.hmacKey, kind, scope, identifier);
  }

  /** True while requests are being counted in memory. */
  public get isDegraded(): boolean {
    return this.degradedSinceMs !== null;
  }

  public async increment(key: string, windowMs: number, nowMs: number = Date.now()): Promise<RateLimitEntry> {
    // A raw key here is a programming error: refuse it (the request fails closed) rather than store it.
    if (!isHashedRateLimitKey(key)) throw new RateLimitKeyError("Refusing a rate-limit key that is not hashed.");

    const now = this.clock();
    if (this.degradedSinceMs !== null && now < this.nextProbeAtMs) {
      return this.countInFallback(key, windowMs, nowMs);
    }
    if (this.degradedSinceMs !== null) {
      // Claim the probe before awaiting, so concurrent requests don't all retry PostgreSQL.
      this.nextProbeAtMs = now + this.retryIntervalMs;
    }

    try {
      const entry = await this.withDeadline(this.options.primary.increment(key, windowMs, nowMs));
      if (this.degradedSinceMs !== null) {
        this.logger({
          event: "rate_limit.store_recovered",
          degradedForMs: Math.max(0, this.clock() - this.degradedSinceMs),
          fallbackRequests: this.fallbackRequests,
        });
        this.degradedSinceMs = null;
        this.fallbackRequests = 0;
        this.lastDegradedLogMs = Number.NEGATIVE_INFINITY;
      }
      return entry;
    } catch (err) {
      const failedAt = this.clock();
      if (this.degradedSinceMs === null) this.degradedSinceMs = failedAt;
      this.nextProbeAtMs = failedAt + this.retryIntervalMs;
      if (failedAt - this.lastDegradedLogMs >= this.degradedLogIntervalMs) {
        this.lastDegradedLogMs = failedAt;
        this.logger({ event: "rate_limit.store_degraded", reason: rateLimitFailureReason(err), fallbackRequests: this.fallbackRequests });
      }
      return this.countInFallback(key, windowMs, nowMs);
    }
  }

  public async reset(key: string): Promise<void> {
    await this.options.fallback.reset(key);
    await this.withDeadline(this.options.primary.reset(key));
  }

  public async clearAll(): Promise<void> {
    await this.options.fallback.clearAll();
    await this.options.primary.clearAll();
  }

  private async countInFallback(key: string, windowMs: number, nowMs: number): Promise<RateLimitEntry> {
    const entry = await this.options.fallback.increment(key, windowMs, nowMs);
    this.fallbackRequests += 1;
    return entry;
  }

  private withDeadline<T>(work: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new RateLimitDeadlineError()), this.options.deadlineMs);
      timer.unref?.();
    });
    // A late result after the deadline is ignored; its rejection must not become unhandled.
    work.catch(() => undefined);
    return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
  }
}
