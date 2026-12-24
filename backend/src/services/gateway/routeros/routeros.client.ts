import tls from "node:tls";
import { classifyTlsError, RouterOsError, UNREACHABLE_SOCKET_CODES } from "./routeros.errors";
import { encodeSentence, parseReply, Reply, SentenceDecoder } from "./routeros.protocol";
import type { RouterOsConnectionConfig } from "./routeros.config";

/**
 * Minimal MikroTik RouterOS native API client over TLS (API-SSL, port 8729).
 *
 * - TLS only. The router's certificate must chain to the configured DSH CA (system CAs are not
 *   trusted) and its subjectAltName must match the configured router IP. `rejectUnauthorized` is
 *   always true and there is no plain-TCP code path at all.
 * - Read-only. The only command it will send, apart from login, is `<path>/print` for the paths in
 *   READ_ONLY_PATHS. Write commands are refused before anything leaves the process. (The RouterOS
 *   user should also only have the `read` and `api` policies; this is defence in depth.)
 * - One command at a time. Commands are queued, tagged and matched to their replies; a timeout or a
 *   protocol error closes the connection rather than risk reading another command's reply.
 * - Nothing is logged here, and errors never include the password or raw router/socket text.
 */

/** RouterOS menus this client may read (`<path>/print`). Extend deliberately. */
export const READ_ONLY_PATHS = [
  "/system/identity",
  "/system/resource",
  "/system/license",
  "/interface",
  "/ip/address",
  "/ip/hotspot",
  "/ip/hotspot/host",
  "/ip/hotspot/active",
  "/ip/hotspot/user",
  "/ip/hotspot/user/profile",
  "/ip/hotspot/cookie",
] as const;
export type ReadOnlyPath = (typeof READ_ONLY_PATHS)[number];

/**
 * The only configuration-changing commands DSH may ever send, with the attributes each may carry.
 * They are refused unless the connection was opened with `allowMutations: true` (provisioning account,
 * ROUTEROS_PROVISIONING_ENABLED and ROUTEROS_ALLOW_MUTATIONS all set). Nothing from an HTTP request is
 * ever passed through as a command: callers use typed functions that build these.
 */
export const MUTATION_COMMANDS = {
  "/ip/hotspot/user/add": ["name", "password", "profile", "mac-address", "limit-uptime", "server", "comment", "disabled"],
  // limit-uptime: re-tightened to the remaining wall-clock time before every DSH-initiated login.
  "/ip/hotspot/user/set": [".id", "password", "disabled", "limit-uptime"],
  "/ip/hotspot/user/remove": [".id"],
  "/ip/hotspot/active/login": ["user", "password", "mac-address", "ip"],
  "/ip/hotspot/active/remove": [".id"],
  // Cookie (browser and MAC) entries: removing one forces the device to log in again.
  "/ip/hotspot/cookie/remove": [".id"],
} as const satisfies Record<string, readonly string[]>;
export type MutationCommand = keyof typeof MUTATION_COMMANDS;

const PROPERTY_NAME = /^[a-z0-9.-]{1,64}$/;
/** Attribute and query values: printable text only, so nothing can smuggle extra protocol words or control bytes. */
export function isSafeRouterOsValue(value: string): boolean {
  if (typeof value !== "string" || value.length > 256) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

const MAX_ROWS = 5_000;
const CLOSE_GRACE_MS = 1_000;

/** What was verified about the router's TLS certificate (all public information). */
export interface RouterOsTlsInfo {
  verified: true;
  protocol: string | null;
  cipher: string | null;
  subject: string | null;
  issuer: string | null;
  subjectAltName: string | null;
  validFrom: string | null;
  validTo: string | null;
  fingerprint256: string | null;
}

type Row = Record<string, string>;
interface Pending {
  tag: string;
  phase: "login" | "command";
  rows: Row[];
  trap: { category: string | null } | null;
  resolve: (rows: Row[]) => void;
  reject: (err: RouterOsError) => void;
  timer: NodeJS.Timeout;
}

export interface RouterOsClientDeps {
  /** Injected for tests; defaults to node:tls connect. */
  tlsConnect?: typeof tls.connect;
}

export class RouterOsApiClient {
  private socket: tls.TLSSocket | null = null;
  private readonly decoder = new SentenceDecoder();
  private pending: Pending | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private tagCounter = 0;
  /** Tag whose `!empty` already settled the command; a following `!done` for it is expected. */
  private settledByEmpty: string | null = null;
  private state: "new" | "connecting" | "open" | "closing" | "closed" = "new";
  private closedPromise: Promise<void> | null = null;
  private _tlsInfo: RouterOsTlsInfo | null = null;

  private constructor(private readonly config: RouterOsConnectionConfig, private readonly deps: RouterOsClientDeps) {}

  /** Opens a verified TLS connection and logs in. Rejects with a classified RouterOsError. */
  static async connect(config: RouterOsConnectionConfig, deps: RouterOsClientDeps = {}): Promise<RouterOsApiClient> {
    const client = new RouterOsApiClient(config, deps);
    try {
      await client.openSocket();
      await client.login();
      return client;
    } catch (err) {
      client.destroy();
      throw err;
    }
  }

  get tlsInfo(): RouterOsTlsInfo | null {
    return this._tlsInfo;
  }

  get isOpen(): boolean {
    return this.state === "open";
  }

  get isClosed(): boolean {
    return this.state === "closed";
  }

  /**
   * Runs `<path>/print` and returns its rows. Only READ_ONLY_PATHS are accepted. `where` adds exact-match
   * query words (`?name=value`, all must match).
   */
  print(path: string, options: { proplist?: readonly string[]; where?: Readonly<Record<string, string>> } = {}): Promise<Row[]> {
    if (!(READ_ONLY_PATHS as readonly string[]).includes(path)) {
      return Promise.reject(new RouterOsError("ROUTEROS_COMMAND_NOT_ALLOWED"));
    }
    const words = [`${path}/print`];
    if (options.proplist?.length) {
      if (!options.proplist.every((p) => PROPERTY_NAME.test(p))) return Promise.reject(new RouterOsError("ROUTEROS_COMMAND_NOT_ALLOWED"));
      words.push(`=.proplist=${options.proplist.join(",")}`);
    }
    for (const [name, value] of Object.entries(options.where ?? {})) {
      if (!PROPERTY_NAME.test(name) || !isSafeRouterOsValue(value)) return Promise.reject(new RouterOsError("ROUTEROS_COMMAND_NOT_ALLOWED"));
      words.push(`?${name}=${value}`);
    }
    return this.enqueue(words, "command");
  }

  /** True when this connection may send MUTATION_COMMANDS. */
  get mutationsAllowed(): boolean {
    return this.config.allowMutations === true;
  }

  /**
   * Sends one allow-listed configuration command. Refused (before anything is sent) unless the
   * connection allows mutations, the command is in MUTATION_COMMANDS, every attribute is allowed for
   * it and every value is safe printable text. Returns the reply rows (`ret` holds a new item's id).
   */
  mutate(command: MutationCommand, attributes: Readonly<Record<string, string>>): Promise<Row[]> {
    if (!this.mutationsAllowed) return Promise.reject(new RouterOsError("ROUTEROS_COMMAND_NOT_ALLOWED", { detailCode: "MUTATIONS_DISABLED" }));
    const allowed = MUTATION_COMMANDS[command] as readonly string[] | undefined;
    if (!allowed) return Promise.reject(new RouterOsError("ROUTEROS_COMMAND_NOT_ALLOWED"));
    const words: string[] = [command];
    for (const [name, value] of Object.entries(attributes)) {
      if (!allowed.includes(name) || typeof value !== "string" || !isSafeRouterOsValue(value)) {
        return Promise.reject(new RouterOsError("ROUTEROS_COMMAND_NOT_ALLOWED", { detailCode: "ATTRIBUTE_REFUSED" }));
      }
      if (name === ".id" && !/^\*[0-9A-F]{1,8}$/.test(value)) return Promise.reject(new RouterOsError("ROUTEROS_COMMAND_NOT_ALLOWED", { detailCode: "BAD_ID" }));
      words.push(`=${name}=${value}`);
    }
    return this.enqueue(words, "command");
  }

  /** Closes the connection (gracefully if possible). Safe to call more than once. */
  close(): Promise<void> {
    if (this.state === "closed") return Promise.resolve();
    if (this.closedPromise) return this.closedPromise;
    const socket = this.socket;
    if (!socket || this.state === "new" || this.state === "connecting") {
      this.destroy();
      return Promise.resolve();
    }
    this.state = "closing";
    this.failPending(new RouterOsError("ROUTEROS_CONNECTION_CLOSED", { phase: "command" }));
    this.closedPromise = new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.destroy();
        resolve();
      };
      const timer = setTimeout(done, CLOSE_GRACE_MS);
      socket.once("close", done);
      socket.end();
    });
    return this.closedPromise;
  }

  /* ── connection ─────────────────────────────────────────────────────────────────────────── */

  private openSocket(): Promise<void> {
    this.state = "connecting";
    const { host, port, ca, connectTimeoutMs } = this.config;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let tcpConnected = false;
      const connectFn = this.deps.tlsConnect ?? tls.connect;
      const socket = connectFn({
        host,
        port,
        ca: [ca],
        rejectUnauthorized: true,
        minVersion: "TLSv1.2",
        // Host is an IP literal: Node then sends no SNI and checks the certificate's IP SANs.
        checkServerIdentity: tls.checkServerIdentity,
      });
      this.socket = socket;

      const fail = (err: RouterOsError) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.destroy();
        reject(err);
      };
      const timer = setTimeout(() => fail(new RouterOsError("ROUTEROS_TIMEOUT", { phase: "connect", detailCode: tcpConnected ? "TLS_HANDSHAKE_TIMEOUT" : "TCP_CONNECT_TIMEOUT" })), connectTimeoutMs);

      socket.once("connect", () => { tcpConnected = true; });
      socket.once("secureConnect", () => {
        if (settled) return;
        if (!socket.authorized) {
          const code = (socket.authorizationError as unknown as { code?: string } | null)?.code ?? String(socket.authorizationError ?? "");
          fail(new RouterOsError("ROUTEROS_TLS_ERROR", { phase: "connect", tlsFailure: classifyTlsError(code), detailCode: code || undefined }));
          return;
        }
        settled = true;
        clearTimeout(timer);
        this._tlsInfo = describeTls(socket);
        this.state = "open";
        socket.on("data", (chunk: Buffer) => this.onData(chunk));
        socket.on("error", (err: NodeJS.ErrnoException) => this.terminate(new RouterOsError("ROUTEROS_CONNECTION_CLOSED", { detailCode: err.code })));
        socket.on("close", () => this.terminate(new RouterOsError("ROUTEROS_CONNECTION_CLOSED")));
        resolve();
      });
      socket.once("error", (err: NodeJS.ErrnoException) => {
        const code = err.code;
        if (!tcpConnected && code && UNREACHABLE_SOCKET_CODES.has(code)) {
          fail(new RouterOsError("ROUTEROS_UNREACHABLE", { phase: "connect", detailCode: code }));
          return;
        }
        // Anything after the TCP connection opened (or a certificate verification code) is a TLS failure.
        fail(new RouterOsError("ROUTEROS_TLS_ERROR", { phase: "connect", tlsFailure: classifyTlsError(code), detailCode: code }));
      });
      socket.once("close", () => {
        fail(tcpConnected
          ? new RouterOsError("ROUTEROS_TLS_ERROR", { phase: "connect", tlsFailure: "HANDSHAKE_FAILED", detailCode: "CLOSED_DURING_HANDSHAKE" })
          : new RouterOsError("ROUTEROS_UNREACHABLE", { phase: "connect", detailCode: "CLOSED" }));
      });
    });
  }

  private async login(): Promise<void> {
    try {
      const rows = await this.enqueue(["/login", `=name=${this.config.username}`, `=password=${this.config.password}`], "login");
      // RouterOS before 6.43 answered with a challenge (=ret=); DSH requires the modern login.
      if (rows.some((r) => "ret" in r && r.ret !== "")) throw new RouterOsError("ROUTEROS_PROTOCOL_ERROR", { phase: "login", detailCode: "LEGACY_LOGIN_UNSUPPORTED" });
    } catch (err) {
      if (err instanceof RouterOsError && err.code === "ROUTEROS_CONNECTION_CLOSED") {
        // The router drops the connection when the user isn't allowed to log in from here.
        throw new RouterOsError("ROUTEROS_AUTH_FAILED", { phase: "login", detailCode: "CLOSED_DURING_LOGIN" });
      }
      throw err;
    }
  }

  /* ── commands ───────────────────────────────────────────────────────────────────────────── */

  private enqueue(words: string[], phase: Pending["phase"]): Promise<Row[]> {
    const run = this.queue.then(() => this.execute(words, phase));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private execute(words: string[], phase: Pending["phase"]): Promise<Row[]> {
    return new Promise<Row[]>((resolve, reject) => {
      if (this.state !== "open" || !this.socket) {
        reject(new RouterOsError("ROUTEROS_CONNECTION_CLOSED", { phase }));
        return;
      }
      const tag = String(++this.tagCounter);
      const timer = setTimeout(() => this.terminate(new RouterOsError("ROUTEROS_TIMEOUT", { phase })), this.config.requestTimeoutMs);
      this.pending = { tag, phase, rows: [], trap: null, resolve, reject, timer };
      this.socket.write(encodeSentence([...words, `.tag=${tag}`]));
    });
  }

  private onData(chunk: Buffer): void {
    let sentences: string[][];
    try {
      sentences = this.decoder.push(chunk);
    } catch (err) {
      this.terminate(err instanceof RouterOsError ? err : new RouterOsError("ROUTEROS_PROTOCOL_ERROR"));
      return;
    }
    for (const sentence of sentences) {
      if (this.state !== "open") return;
      try {
        this.dispatch(parseReply(sentence));
      } catch (err) {
        this.terminate(err instanceof RouterOsError ? err : new RouterOsError("ROUTEROS_PROTOCOL_ERROR"));
        return;
      }
    }
  }

  private dispatch(reply: Reply): void {
    if (reply.type === "!fatal") {
      const phase = this.pending?.phase;
      this.terminate(phase === "login"
        ? new RouterOsError("ROUTEROS_AUTH_FAILED", { phase, detailCode: "FATAL_DURING_LOGIN" })
        : new RouterOsError("ROUTEROS_CONNECTION_CLOSED", { phase, detailCode: "FATAL" }));
      return;
    }
    if (reply.type === "!done" && reply.tag !== null && reply.tag === this.settledByEmpty) {
      this.settledByEmpty = null;
      return;
    }
    const p = this.pending;
    if (!p || reply.tag !== p.tag) throw new RouterOsError("ROUTEROS_PROTOCOL_ERROR", { detailCode: "UNEXPECTED_REPLY" });

    switch (reply.type) {
      case "!re":
        if (p.rows.length >= MAX_ROWS) throw new RouterOsError("ROUTEROS_PROTOCOL_ERROR", { detailCode: "TOO_MANY_ROWS" });
        p.rows.push(reply.attributes);
        return;
      case "!trap":
        // Keep only the numeric category; the router's message text is not passed on.
        p.trap = { category: reply.attributes.category ?? null };
        return;
      case "!empty":
        this.settledByEmpty = p.tag;
        this.finish(p);
        return;
      case "!done":
        if ("ret" in reply.attributes) p.rows.push({ ret: reply.attributes.ret });
        this.finish(p);
        return;
    }
  }

  private finish(p: Pending): void {
    clearTimeout(p.timer);
    this.pending = null;
    if (p.trap) {
      p.reject(p.phase === "login"
        ? new RouterOsError("ROUTEROS_AUTH_FAILED", { phase: "login", detailCode: "INVALID_CREDENTIALS" })
        : new RouterOsError("ROUTEROS_COMMAND_FAILED", { phase: "command", detailCode: p.trap.category ? `TRAP_CATEGORY_${p.trap.category}` : "TRAP" }));
    } else {
      p.resolve(p.rows);
    }
  }

  private failPending(err: RouterOsError): void {
    const p = this.pending;
    if (!p) return;
    clearTimeout(p.timer);
    this.pending = null;
    p.reject(err);
  }

  /** Closes the connection because of an error, failing the command in flight. */
  private terminate(err: RouterOsError): void {
    if (this.state === "closed") return;
    this.failPending(err);
    this.destroy();
  }

  private destroy(): void {
    this.state = "closed";
    this.failPending(new RouterOsError("ROUTEROS_CONNECTION_CLOSED"));
    if (this.socket && !this.socket.destroyed) this.socket.destroy();
  }
}

function describeTls(socket: tls.TLSSocket): RouterOsTlsInfo {
  const cert = socket.getPeerCertificate();
  const name = (o: Record<string, unknown> | undefined) => (o && typeof o.CN === "string" ? `CN=${o.CN}` : null);
  return {
    verified: true,
    protocol: socket.getProtocol() ?? null,
    cipher: socket.getCipher()?.name ?? null,
    subject: name(cert?.subject as unknown as Record<string, unknown>),
    issuer: name(cert?.issuer as unknown as Record<string, unknown>),
    subjectAltName: cert?.subjectaltname ?? null,
    validFrom: cert?.valid_from ?? null,
    validTo: cert?.valid_to ?? null,
    fingerprint256: cert?.fingerprint256 ?? null,
  };
}

/** Connects, runs `fn`, and always closes the connection afterwards. */
export async function withRouterOsClient<T>(config: RouterOsConnectionConfig, fn: (client: RouterOsApiClient) => Promise<T>, deps: RouterOsClientDeps = {}): Promise<T> {
  const client = await RouterOsApiClient.connect(config, deps);
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}
