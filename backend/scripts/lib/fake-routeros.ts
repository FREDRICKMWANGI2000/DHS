/**
 * Stateful FAKE MikroTik RouterOS for tests: a real TLS server speaking the RouterOS API wire protocol,
 * with a throwaway PKI. It models the HotSpot menus DSH uses (host, active, user, user/profile, cookie)
 * and enough router behaviour to test the session lifecycle:
 *   - per-user accumulated `uptime`, `limit-uptime` (logout + refused login when reached) and the
 *     profile's per-login `session-timeout`;
 *   - keepalive drops, devices returning (possibly with a new IP) and leaving;
 *   - MAC cookies created on login and, when `cookieLogin` is on, automatic cookie re-login when the
 *     device returns. With `cookieLoginWithoutUser` it is deliberately PESSIMISTIC: a cookie keeps
 *     working after its user is removed (RouterOS does not document either way), so tests prove DSH
 *     removes cookies itself.
 * Time only moves when a test calls `advance()`. Nothing here talks to a real router.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { AddressInfo } from "node:net";
import { execFileSync } from "node:child_process";
import { encodeSentence, formatRouterOsDuration, parseRouterOsDuration, RouterOsConnectionConfig, SentenceDecoder } from "../../src/services/gateway";

export type Row = Record<string, string>;

/* ── PKI ─────────────────────────────────────────────────────────────────────────────────────── */

export const PKI = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-fake-ros-"));
const ssl = (args: string[]) => execFileSync("openssl", args, { cwd: PKI, stdio: "ignore" });
ssl(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "2", "-subj", "/CN=dsh-test-ca", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign"]);
for (const [name, san] of [["router", "IP:127.0.0.1"], ["router-wrong-ip", "IP:127.0.0.2"]]) {
  fs.writeFileSync(path.join(PKI, `${name}.ext`), `subjectAltName=${san}\nbasicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature,keyAgreement\nextendedKeyUsage=serverAuth\n`);
  ssl(["req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=${name}`]);
  ssl(["x509", "-req", "-in", `${name}.csr`, "-CA", "ca.crt", "-CAkey", "ca.key", "-out", `${name}.crt`, "-extfile", `${name}.ext`, "-days", "2"]);
}
export const pem = (name: string) => fs.readFileSync(path.join(PKI, name));
export const CA_PATH = path.join(PKI, "ca.crt");
export function removePki(): void {
  fs.rmSync(PKI, { recursive: true, force: true });
}

/* ── accounts and constants ──────────────────────────────────────────────────────────────────── */

export const READ_USER = "dsh_api";
export const READ_PASS = `r-${crypto.randomBytes(12).toString("hex")}`;
export const PROV_USER = "dsh_provision";
export const PROV_PASS = `p-${crypto.randomBytes(12).toString("hex")}`;
export const SERVER = "dsh-hotspot";
export const SUBNETS = [{ base: ((10 << 24) | (5 << 16) | (50 << 8)) >>> 0, mask: 0xffffff00, text: "10.5.50.0/24" }];
export const WRITE_COMMANDS = ["/ip/hotspot/user/add", "/ip/hotspot/user/set", "/ip/hotspot/user/remove", "/ip/hotspot/active/login", "/ip/hotspot/active/remove", "/ip/hotspot/cookie/remove"];

/** The five real DSH profiles (names, timeouts and cookie timeouts as on the CHR). */
export const DSH_PROFILES: Array<[string, number]> = [["dsh-quick-connect", 60], ["dsh-standard", 120], ["dsh-extended", 240], ["dsh-day-pass", 480], ["dsh-full-day", 1440]];

export interface FakeOptions {
  leaf?: string;
  noHotspot?: boolean;
  /** Close the connection right after performing (but before acknowledging) this command. */
  dropAfter?: string;
  loginTrap?: boolean;
  loginNotListed?: boolean;
  delay?: Record<string, number>;
  /** The HotSpot server allows `mac-cookie` login (not the RouterOS default). */
  cookieLogin?: boolean;
  /** Pessimistic: a cookie still logs in after its user was removed. */
  cookieLoginWithoutUser?: boolean;
}

const secs = (v: string | undefined) => parseRouterOsDuration(v) ?? 0;

export class FakeRouter {
  readonly commands: string[][] = [];
  readonly sockets = new Set<tls.TLSSocket>();
  servers: Row[] = [];
  hosts: Row[] = [];
  users: Row[] = [];
  profiles: Row[] = [];
  active: Row[] = [];
  cookies: Row[] = [];
  private nextId = 0x10;
  private server!: tls.Server;
  port = 0;

  constructor(public o: FakeOptions = {}) {
    if (!o.noHotspot) this.servers.push({ ".id": "*1", name: SERVER, interface: "ether2", profile: "hsprof1", disabled: "false" });
    for (const [name, minutes] of DSH_PROFILES) {
      const t = formatRouterOsDuration(minutes * 60);
      this.profiles.push({ ".id": this.id(), name, "shared-users": "1", "session-timeout": t, "mac-cookie-timeout": t, "add-mac-cookie": "true", "keepalive-timeout": "2m", "idle-timeout": "none", "rate-limit": "" });
    }
  }

  id(): string {
    return `*${(this.nextId++).toString(16).toUpperCase()}`;
  }

  addHost(mac: string, ip: string, extra: Row = {}) {
    this.hosts = this.hosts.filter((h) => h["mac-address"] !== mac);
    this.hosts.push({ ".id": this.id(), "mac-address": mac, address: ip, "to-address": ip, server: SERVER, authorized: "false", bypassed: "false", "idle-time": "5s", "host-dead-time": "0s", ...extra });
  }

  writes(): string[][] {
    return this.commands.filter((c) => WRITE_COMMANDS.includes(c[0]));
  }

  userByName(name: string): Row | undefined {
    return this.users.find((u) => u.name === name);
  }

  /* ── simulated router behaviour ── */

  /** Ends an active login, adding its time to the user's accumulated uptime. */
  private logout(a: Row) {
    const u = this.userByName(a.user);
    if (u) u.uptime = `${secs(u.uptime) + secs(a.uptime)}s`;
    this.active = this.active.filter((x) => x !== a);
  }

  /** keepalive-timeout: the device stopped answering, so the router logs it out. Its host entry goes stale. */
  keepaliveDrop(mac: string) {
    for (const a of this.active.filter((x) => x["mac-address"] === mac)) this.logout(a);
    for (const h of this.hosts.filter((x) => x["mac-address"] === mac)) h["idle-time"] = "10m";
  }

  /** The device left entirely (no host entry). */
  deviceLeaves(mac: string) {
    this.keepaliveDrop(mac);
    this.hosts = this.hosts.filter((h) => h["mac-address"] !== mac);
  }

  /** The device is back (maybe with a new IP). With cookie login enabled, the router may log it in by itself. */
  deviceReturns(mac: string, ip: string): Row | null {
    this.addHost(mac, ip);
    if (!this.o.cookieLogin || this.active.some((a) => a["mac-address"] === mac)) return null;
    const cookie = this.cookies.find((c) => c["mac-address"] === mac);
    if (!cookie) return null;
    const u = this.userByName(cookie.user);
    if (!u && !this.o.cookieLoginWithoutUser) return null;
    if (u && (u.disabled === "true" || u.disabled === "yes" || this.limitReached(u))) return null;
    const a = { ".id": this.id(), user: cookie.user, "mac-address": mac, address: ip, server: SERVER, uptime: "0s", "login-by": "mac-cookie" };
    this.active.push(a);
    return a;
  }

  private limitReached(u: Row): boolean {
    const limit = secs(u["limit-uptime"]);
    return limit > 0 && secs(u.uptime) >= limit;
  }

  /** Moves router time forward: uptimes grow; limit-uptime and session-timeout log users out; cookies expire. */
  advance(seconds: number) {
    for (const a of [...this.active]) {
      const u = this.userByName(a.user);
      const profile = this.profiles.find((p) => p.name === u?.profile);
      const sessionTimeout = secs(profile?.["session-timeout"]);
      const limit = u ? secs(u["limit-uptime"]) : 0;
      const usedBefore = u ? secs(u.uptime) : 0;
      let allowed = seconds;
      if (sessionTimeout > 0) allowed = Math.min(allowed, sessionTimeout - secs(a.uptime));
      if (limit > 0) allowed = Math.min(allowed, limit - usedBefore - secs(a.uptime));
      allowed = Math.max(0, allowed);
      a.uptime = `${secs(a.uptime) + allowed}s`;
      // RouterOS logs the user out the moment a limit is *reached*, including when a step lands exactly on it.
      const sessionDone = sessionTimeout > 0 && secs(a.uptime) >= sessionTimeout;
      const limitDone = limit > 0 && usedBefore + secs(a.uptime) >= limit;
      if (allowed < seconds || sessionDone || limitDone) this.logout(a);
    }
    for (const c of [...this.cookies]) {
      const left = secs(c["expires-in"]) - seconds;
      if (left <= 0) this.cookies = this.cookies.filter((x) => x !== c);
      else c["expires-in"] = `${left}s`;
    }
  }

  /* ── server ── */

  async start(): Promise<this> {
    await this.listen(0);
    return this;
  }

  private async listen(port: number) {
    const leaf = this.o.leaf ?? "router";
    this.server = tls.createServer({ key: pem(`${leaf}.key`), cert: pem(`${leaf}.crt`), minVersion: "TLSv1.2" }, (s) => this.handle(s));
    this.server.on("tlsClientError", () => undefined);
    await new Promise<void>((r) => this.server.listen(port, "127.0.0.1", r));
    this.port = (this.server.address() as AddressInfo).port;
  }

  /** The router becomes unreachable (connection refused) but keeps its state. */
  async goOffline(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  /** Back online on the same port with the same state. */
  async goOnline(): Promise<void> {
    await this.listen(this.port);
  }

  stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    return new Promise((r) => (this.server.listening ? this.server.close(() => r()) : r()));
  }

  get openSockets(): number {
    return [...this.sockets].filter((s) => !s.destroyed).length;
  }

  private table(p: string): Row[] | null {
    switch (p) {
      case "/ip/hotspot": return this.servers;
      case "/ip/hotspot/host": return this.hosts;
      case "/ip/hotspot/active": return this.active;
      case "/ip/hotspot/user": return this.users.map(({ password: _p, ...rest }) => rest);
      case "/ip/hotspot/user/profile": return this.profiles;
      case "/ip/hotspot/cookie": return this.cookies;
      case "/system/identity": return [{ name: "CHR" }];
      default: return null;
    }
  }

  private handle(socket: tls.TLSSocket) {
    this.sockets.add(socket);
    socket.on("close", () => this.sockets.delete(socket));
    socket.on("error", () => undefined);
    const decoder = new SentenceDecoder();
    let account: string | null = null;
    const send = (words: string[]) => socket.write(encodeSentence(words));
    socket.on("data", (chunk: Buffer) => {
      for (const words of decoder.push(chunk)) {
        this.commands.push(words);
        const [cmd, ...rest] = words;
        const attrs: Row = Object.fromEntries(rest.filter((w) => w.startsWith("=")).map((w) => { const i = w.indexOf("=", 1); return [w.slice(1, i), w.slice(i + 1)]; }));
        const where: Row = Object.fromEntries(rest.filter((w) => w.startsWith("?")).map((w) => { const i = w.indexOf("="); return [w.slice(1, i), w.slice(i + 1)]; }));
        const tag = rest.find((w) => w.startsWith(".tag=")) ?? ".tag=";
        const done = (extra: string[] = []) => send(["!done", ...extra, tag]);
        const trap = (message: string) => { send(["!trap", `=message=${message}`, tag]); done(); };
        const reply = () => {
          if (cmd === "/login") {
            if (attrs.name === READ_USER && attrs.password === READ_PASS) account = READ_USER;
            else if (attrs.name === PROV_USER && attrs.password === PROV_PASS) account = PROV_USER;
            else return trap("invalid user name or password (6)");
            return done();
          }
          if (!account) { send(["!fatal", "not logged in"]); socket.end(); return; }
          if (cmd.endsWith("/print")) {
            const rows = this.table(cmd.slice(0, -"/print".length));
            if (!rows) return trap("no such command");
            for (const r of rows.filter((row) => Object.entries(where).every(([k, v]) => row[k] === v))) send(["!re", ...Object.entries(r).map(([k, v]) => `=${k}=${v}`), tag]);
            return done();
          }
          if (!WRITE_COMMANDS.includes(cmd)) return trap("no such command");
          // The read-only account has no `write` policy on a real router.
          if (account !== PROV_USER) return trap("not enough permissions (9)");
          const drop = () => { if (this.o.dropAfter === cmd) { socket.destroy(); return true; } return false; };
          switch (cmd) {
            case "/ip/hotspot/user/add": {
              if (this.users.some((u) => u.name === attrs.name)) return trap("failure: already have user with this name");
              const id = this.id();
              this.users.push({ ".id": id, disabled: "false", uptime: "0s", ...attrs });
              if (drop()) return;
              return done([`=ret=${id}`]);
            }
            case "/ip/hotspot/user/set": {
              const u = this.users.find((x) => x[".id"] === attrs[".id"]);
              if (!u) return trap("no such item");
              Object.assign(u, attrs);
              if (drop()) return;
              return done();
            }
            case "/ip/hotspot/user/remove":
              this.users = this.users.filter((x) => x[".id"] !== attrs[".id"]);
              return done();
            case "/ip/hotspot/active/remove": {
              const a = this.active.find((x) => x[".id"] === attrs[".id"]);
              if (a) this.logout(a);
              return done();
            }
            case "/ip/hotspot/cookie/remove":
              this.cookies = this.cookies.filter((x) => x[".id"] !== attrs[".id"]);
              return done();
            case "/ip/hotspot/active/login": {
              if (this.o.loginTrap) return trap("login failed");
              const u = this.users.find((x) => x.name === attrs.user);
              if (!u || u.password !== attrs.password || u["mac-address"] !== attrs["mac-address"]) return trap("invalid username or password");
              if (u.disabled === "yes" || u.disabled === "true") return trap("user disabled");
              if (this.limitReached(u)) return trap(`user ${u.name} has reached uptime limit`);
              if (!this.hosts.some((h) => h["mac-address"] === attrs["mac-address"])) return trap("no such host");
              if (!this.o.loginNotListed) {
                this.active.push({ ".id": this.id(), user: attrs.user, "mac-address": attrs["mac-address"], address: attrs.ip, server: u.server ?? SERVER, uptime: "0s", "login-by": "admin" });
                const profile = this.profiles.find((p) => p.name === u.profile);
                if (profile?.["add-mac-cookie"] === "true" && !this.cookies.some((c) => c.user === u.name && c["mac-address"] === attrs["mac-address"])) {
                  this.cookies.push({ ".id": this.id(), user: u.name, "mac-address": attrs["mac-address"], "expires-in": profile["mac-cookie-timeout"], "mac-cookie": "true" });
                }
              }
              return done();
            }
          }
        };
        const ms = this.o.delay?.[cmd];
        if (ms) setTimeout(reply, ms); else reply();
      }
    });
  }
}

export async function withFake(o: FakeOptions, fn: (f: FakeRouter) => Promise<void>) {
  const f = await new FakeRouter(o).start();
  try {
    await fn(f);
  } finally {
    await f.stop();
  }
}

export const readCfg = (port: number, o: Partial<RouterOsConnectionConfig> = {}): RouterOsConnectionConfig => ({
  host: "127.0.0.1", port, username: READ_USER, password: READ_PASS, ca: pem("ca.crt"), caPath: CA_PATH, connectTimeoutMs: 2000, requestTimeoutMs: 2000, allowMutations: false, ...o,
});
export const provCfg = (port: number, o: Partial<RouterOsConnectionConfig> = {}) => readCfg(port, { username: PROV_USER, password: PROV_PASS, allowMutations: true, ...o });
