/** Error codes stored in jobs.last_error_code must match this (also enforced by a CHECK constraint). */
export const JOB_ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;
export const MAX_SAFE_MESSAGE_LENGTH = 300;

/**
 * The only way a handler reports a failure with a message. `safeMessage` is written by the handler
 * itself and must not contain exception text, personal data or secrets.
 */
export class JobError extends Error {
  public readonly code: string;
  public readonly safeMessage: string | null;
  public readonly retryable: boolean;

  constructor(code: string, safeMessage: string | null, options: { retryable: boolean }) {
    super(code);
    this.name = "JobError";
    if (!JOB_ERROR_CODE_PATTERN.test(code)) throw new Error("Invalid job error code.");
    this.code = code;
    this.safeMessage = safeMessage === null ? null : safeMessage.slice(0, MAX_SAFE_MESSAGE_LENGTH);
    this.retryable = options.retryable;
  }
}

export interface ClassifiedJobError {
  code: string;
  message: string | null;
  retryable: boolean;
}

/**
 * Turns anything a handler threw into what may be stored. A JobError keeps its code and safe message;
 * every other value becomes UNHANDLED (retryable) with NO message, so exception text, SQL details or
 * personal data never reach the database, the logs or the admin API.
 */
export function classifyJobError(err: unknown): ClassifiedJobError {
  if (err instanceof JobError) return { code: err.code, message: err.safeMessage, retryable: err.retryable };
  return { code: "UNHANDLED", message: null, retryable: true };
}

/** Raised at enqueue for an invalid job; the message names the rule, never payload values. */
export class JobEnqueueError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "JobEnqueueError";
  }
}

export class JobsTableMissingError extends Error {
  constructor() {
    super("JOB_RUNNER_ENABLED=true but table 'jobs' does not exist. Apply the job queue migration or set JOB_RUNNER_ENABLED=false.");
    this.name = "JobsTableMissingError";
  }
}

/**
 * Reason code for a queue-side database failure, for logs only: never the message or detail.
 * query_error_<SQLSTATE>, timeout (57014), connect, connect_timeout or error.
 */
export function jobFailureReason(err: unknown): string {
  const e = err as { code?: unknown; message?: unknown } | null;
  const code = typeof e?.code === "string" ? e.code : "";
  if (code === "57014") return "timeout";
  if (/^[0-9A-Z]{5}$/.test(code)) return `query_error_${code}`;
  if (code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "ECONNRESET" || code === "EHOSTUNREACH") return "connect";
  if (typeof e?.message === "string" && /timeout exceeded when trying to connect/i.test(e.message)) return "connect_timeout";
  return "error";
}
