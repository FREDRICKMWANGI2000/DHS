import { NextFunction, Request, RequestHandler, Response } from "express";
import { env } from "../config/env";
import { db, pool as applicationPool } from "../db/client";
import { DbExecutor, recordSecurityAudit } from "../services/auth/audit.service";
import type { RateLimitKeyKind } from "../services/rate-limit/key";
import { defaultRateLimitLogger, rateLimitFailureReason } from "../services/rate-limit/resilient-store";
import { createRateLimitRuntime } from "../services/rate-limit/runtime";
import { sendError } from "../utils/api-response";

export interface RateLimitEntry {
  count: number;
  resetAtMs: number;
}

/**
 * Replaceable rate-limit store abstraction.
 * RATE_LIMIT_STORE=memory (default): per-process counters. RATE_LIMIT_STORE=postgres: counters shared
 * in PostgreSQL, with a per-process memory fallback while PostgreSQL is slow or unavailable.
 */
export interface RateLimitStore {
  increment(
    key: string,
    windowMs: number,
    nowMs?: number
  ): Promise<RateLimitEntry>;
  reset(key: string): Promise<void>;
  clearAll(): Promise<void>;
  /**
   * Optional key builder. Stores that persist keys (PostgreSQL) return an HMAC-based key so no raw
   * IP, phone number, email or user id is ever stored. Stores without it get the plain key.
   */
  keyFor?(kind: RateLimitKeyKind, scope: string, identifier: string): string;
}

/** Builds the store key for one limit. */
export function rateLimitKey(store: RateLimitStore, kind: RateLimitKeyKind, scope: string, identifier: string): string {
  return store.keyFor ? store.keyFor(kind, scope, identifier) : `${kind}:${scope}:${identifier}`;
}

/**
 * Records the "limit exceeded" audit event. A failed audit write (for example while the database is
 * down) is logged without details and does NOT change the outcome: the request is still refused with
 * 429 (decision S6-D1).
 */
async function auditRateLimitExceeded(
  params: Parameters<typeof recordSecurityAudit>[0],
  executor: DbExecutor,
  limitType: "ip" | "identifier"
): Promise<void> {
  try {
    await recordSecurityAudit(params, executor);
  } catch (err) {
    defaultRateLimitLogger({ event: "rate_limit.audit_failed", limitType, reason: rateLimitFailureReason(err) });
  }
}

export class MemoryRateLimitStore implements RateLimitStore {
  private readonly buckets = new Map<string, RateLimitEntry>();

  public async increment(
    key: string,
    windowMs: number,
    nowMs: number = Date.now()
  ): Promise<RateLimitEntry> {
    const existing = this.buckets.get(key);
    if (!existing || existing.resetAtMs <= nowMs) {
      const fresh: RateLimitEntry = {
        count: 1,
        resetAtMs: nowMs + windowMs,
      };
      this.buckets.set(key, fresh);
      return fresh;
    }

    existing.count += 1;
    return existing;
  }

  public async reset(key: string): Promise<void> {
    this.buckets.delete(key);
  }

  public async clearAll(): Promise<void> {
    this.buckets.clear();
  }
}

/**
 * Store selection, validated at startup (config/env.ts). In postgres mode a missing or invalid
 * RATE_LIMIT_HMAC_SECRET throws here, so the backend refuses to start. Tests inject their own stores.
 */
export const rateLimitRuntime = createRateLimitRuntime(() => new MemoryRateLimitStore(), {
  mode: env.rateLimitStore,
  queryTimeoutMs: env.rateLimitQueryTimeoutMs,
  hmacKey: () => env.rateLimitHmacKey,
  connectionString: () => env.databaseUrl,
  adminPool: () => applicationPool,
});

export const defaultRateLimitStore: RateLimitStore = rateLimitRuntime.store;

/**
 * Per-process store for the high-frequency payment status scopes (decision S6-D6). It is the same
 * object as defaultRateLimitStore in memory mode, so nothing changes there. In postgres mode these
 * scopes are still per process: with N API instances a client can poll up to N x the limit.
 */
export const localOnlyRateLimitStore: RateLimitStore = rateLimitRuntime.localStore;

export const DEFAULT_AUTH_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
export const DEFAULT_REGISTER_IP_MAX = 5;
export const DEFAULT_LOGIN_IP_MAX = 10;
export const DEFAULT_LOGIN_IDENTIFIER_MAX = 5;
export const DEFAULT_VERIFY_EMAIL_IP_MAX = 10;
export const DEFAULT_RESEND_VERIFICATION_IP_MAX = 10;
export const DEFAULT_RESEND_VERIFICATION_USER_MAX = 3;
export const DEFAULT_VERIFY_PHONE_IP_MAX = 10;
export const DEFAULT_FORGOT_PASSWORD_IP_MAX = 5;
export const DEFAULT_RESET_PASSWORD_IP_MAX = 5;

/**
 * Safely extracts the client IP address using Express's `req.ip` (which only honors
 * `X-Forwarded-For` when `app.set('trust proxy', ...)` is explicitly configured).
 * Never reads raw `X-Forwarded-For` directly.
 */
export function getSafeClientIp(req: Request): string {
  if (typeof req.ip === "string" && req.ip.trim().length > 0) {
    return req.ip.trim();
  }
  const remoteAddr = req.socket?.remoteAddress;
  if (typeof remoteAddr === "string" && remoteAddr.trim().length > 0) {
    return remoteAddr.trim();
  }
  return "unknown";
}

export interface IpRateLimiterOptions {
  scope: string;
  windowMs?: number;
  maxRequests: number;
  store?: RateLimitStore;
  executor?: DbExecutor;
}

/**
 * Creates an Express IP-based rate-limiting middleware that runs BEFORE expensive Argon2id work.
 */
export function createIpRateLimiter(
  options: IpRateLimiterOptions
): RequestHandler {
  const windowMs = options.windowMs ?? DEFAULT_AUTH_WINDOW_MS;
  const maxRequests = options.maxRequests;
  const store = options.store ?? defaultRateLimitStore;
  const executor = options.executor ?? db;

  return async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const nowMs = Date.now();
      const clientIp = getSafeClientIp(req);
      const key = rateLimitKey(store, "ip", options.scope, clientIp);

      const entry = await store.increment(key, windowMs, nowMs);
      const remaining = Math.max(0, maxRequests - entry.count);
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((entry.resetAtMs - nowMs) / 1000)
      );

      res.setHeader("RateLimit-Limit", String(maxRequests));
      res.setHeader("RateLimit-Remaining", String(remaining));
      res.setHeader("RateLimit-Reset", String(retryAfterSeconds));

      if (entry.count > maxRequests) {
        res.setHeader("Retry-After", String(retryAfterSeconds));

        await auditRateLimitExceeded(
          {
            actorUserId: req.auth?.user.id ?? null,
            action: "auth.rate_limit.exceeded",
            entityType: "rate_limit",
            entityId: options.scope,
            ipAddress: clientIp,
            metadata: {
              scope: options.scope,
              limitType: "ip",
              maxRequests,
              windowMs,
              retryAfterSeconds,
            },
          },
          executor,
          "ip"
        );

        sendError(
          res,
          429,
          "RATE_LIMITED",
          "Too many requests. Please wait before trying again."
        );
        return;
      }

      next();
    } catch {
      sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
    }
  };
}

export interface IdentifierRateLimitCheckParams {
  scope: string;
  normalizedIdentifier: string;
  clientIp: string;
  windowMs?: number;
  maxRequests?: number;
  store?: RateLimitStore;
  executor?: DbExecutor;
}

export interface IdentifierRateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

/**
 * Evaluates an identifier-scoped rate limit (e.g., normalized email or E.164 phone number)
 * before performing Argon2id password verification.
 */
export async function checkIdentifierRateLimit(
  params: IdentifierRateLimitCheckParams
): Promise<IdentifierRateLimitResult> {
  const windowMs = params.windowMs ?? DEFAULT_AUTH_WINDOW_MS;
  const maxRequests = params.maxRequests ?? DEFAULT_LOGIN_IDENTIFIER_MAX;
  const store = params.store ?? defaultRateLimitStore;
  const executor = params.executor ?? db;
  const nowMs = Date.now();

  const key = rateLimitKey(store, "id", params.scope, params.normalizedIdentifier);
  const entry = await store.increment(key, windowMs, nowMs);
  const retryAfterSeconds = Math.max(
    1,
    Math.ceil((entry.resetAtMs - nowMs) / 1000)
  );

  if (entry.count > maxRequests) {
    await auditRateLimitExceeded(
      {
        actorUserId: null,
        action: "auth.rate_limit.exceeded",
        entityType: "rate_limit",
        entityId: params.scope,
        ipAddress: params.clientIp,
        metadata: {
          scope: params.scope,
          limitType: "identifier",
          maxRequests,
          windowMs,
          retryAfterSeconds,
        },
      },
      executor,
      "identifier"
    );

    return {
      allowed: false,
      retryAfterSeconds,
    };
  }

  return {
    allowed: true,
    retryAfterSeconds,
  };
}
