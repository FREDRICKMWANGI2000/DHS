import { JobEnqueueError } from "./errors";
import type { JobKindDefinition } from "./types";

export const JOB_NAME_PATTERN = /^[a-z0-9_.]{1,64}$/;
/** Same limit as the jobs_payload_object_size CHECK (octet_length(payload::text) <= 8192). */
export const MAX_PAYLOAD_BYTES = 8192;
export const MAX_PAYLOAD_DEPTH = 8;

/**
 * Keys that look like credentials are refused at any depth (spec 6.7). Payloads carry ids only.
 * Matches e.g. password, passwd, secret, token, access_token, api_key, apikey, private_key,
 * authorization, cookie, passkey, and the exact key "key".
 */
const SECRET_KEY_PATTERN = /(pass(word|wd)|secret|token|api[_-]?key|private[_-]?key|authorization|cookie|passkey)/i;

export function isSecretLikeKey(key: string): boolean {
  return key.trim().toLowerCase() === "key" || SECRET_KEY_PATTERN.test(key);
}

/** Returns the first secret-like key path found (for the error code only; values are never read out). */
export function findSecretLikeKey(value: unknown, depth = 0): boolean {
  if (depth > MAX_PAYLOAD_DEPTH) throw new JobEnqueueError("PAYLOAD_TOO_DEEP", `Job payload nesting exceeds ${MAX_PAYLOAD_DEPTH} levels.`);
  if (Array.isArray(value)) return value.some((v) => findSecretLikeKey(v, depth + 1));
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSecretLikeKey(k) || findSecretLikeKey(v, depth + 1)) return true;
    }
  }
  return false;
}

/**
 * Upper estimate of PostgreSQL's jsonb text size. jsonb prints `": "` and `", "` where JSON.stringify
 * prints `:` and `,`, so one byte is added per separator. Strings may contain `:` or `,`, which only
 * makes the estimate larger (safe direction).
 */
export function estimateJsonbTextBytes(value: unknown): number {
  const compact = JSON.stringify(value) ?? "";
  let separators = 0;
  for (const ch of compact) if (ch === ":" || ch === ",") separators += 1;
  return Buffer.byteLength(compact, "utf8") + separators;
}

export interface ValidatedPayload {
  version: number;
  payload: Record<string, unknown>;
}

export class JobRegistry {
  private readonly defs = new Map<string, JobKindDefinition<unknown>>();

  /** Wrap each definition with defineJobKind(). */
  constructor(definitions: ReadonlyArray<JobKindDefinition<unknown>>) {
    for (const d of definitions) {
      if (!JOB_NAME_PATTERN.test(d.kind) || !JOB_NAME_PATTERN.test(d.queue)) throw new Error(`Invalid job kind or queue name: ${d.kind}`);
      if (this.defs.has(d.kind)) throw new Error(`Duplicate job kind: ${d.kind}`);
      if (!d.versions[d.currentVersion]) throw new Error(`Job kind ${d.kind} has no schema for its current version.`);
      if (d.maxAttempts < 1 || d.maxAttempts > 25) throw new Error(`Job kind ${d.kind} has an invalid maxAttempts.`);
      this.defs.set(d.kind, d);
    }
  }

  public get(kind: string): JobKindDefinition<unknown> | undefined {
    return this.defs.get(kind);
  }

  public kinds(): string[] {
    return [...this.defs.keys()];
  }

  public queues(): string[] {
    return [...new Set([...this.defs.values()].map((d) => d.queue))];
  }

  /** `kind:version` pairs this process can run; the claim query only takes these (spec 6.6). */
  public knownKindVersions(queue?: string): string[] {
    const out: string[] = [];
    for (const d of this.defs.values()) {
      if (queue && d.queue !== queue) continue;
      for (const v of Object.keys(d.versions)) out.push(`${d.kind}:${v}`);
    }
    return out;
  }

  /**
   * Validates a payload for enqueue or claim. Throws JobEnqueueError with a code:
   * KIND_UNKNOWN, VERSION_UNSUPPORTED, PAYLOAD_NOT_OBJECT, PAYLOAD_SECRET_FIELD, PAYLOAD_TOO_DEEP,
   * PAYLOAD_TOO_LARGE or PAYLOAD_INVALID. Messages never contain payload values.
   */
  public validate(kind: string, version: number | undefined, payload: unknown): ValidatedPayload {
    const def = this.defs.get(kind);
    if (!def) throw new JobEnqueueError("KIND_UNKNOWN", "Unknown job kind.");
    const v = version ?? def.currentVersion;
    const schema = def.versions[v];
    if (!Number.isInteger(v) || !schema) throw new JobEnqueueError("VERSION_UNSUPPORTED", "Unsupported job payload version.");
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
      throw new JobEnqueueError("PAYLOAD_NOT_OBJECT", "Job payload must be a JSON object.");
    }
    if (findSecretLikeKey(payload)) throw new JobEnqueueError("PAYLOAD_SECRET_FIELD", "Job payload contains a secret-like field name.");
    if (estimateJsonbTextBytes(payload) > MAX_PAYLOAD_BYTES) {
      throw new JobEnqueueError("PAYLOAD_TOO_LARGE", `Job payload exceeds ${MAX_PAYLOAD_BYTES} bytes.`);
    }
    const parsed = schema.safeParse(payload);
    if (!parsed.success) throw new JobEnqueueError("PAYLOAD_INVALID", "Job payload does not match its schema.");
    return { version: v, payload: parsed.data as Record<string, unknown> };
  }
}
