/**
 * Last router-observed connectivity of ACTIVE Wi-Fi sessions, kept in memory.
 *
 * A session being ACTIVE in DSH means the PASS is valid; it does not mean the device is online right
 * now (it may be asleep, out of range, or logged out by keepalive-timeout). The lifecycle worker reads
 * the router on every pass and records what it saw here; provisioning and reconnection record
 * CONNECTED when the router confirms a login. Customer status reads this so it never shows "connected"
 * just because the database says ACTIVE.
 *
 * Process-local by design (no migration): after a restart, or on another instance, the state is
 * UNKNOWN until the next worker pass. Observations older than `maxAgeMs` also count as UNKNOWN.
 */

export type ConnectivityState = "CONNECTED" | "TEMPORARILY_DISCONNECTED" | "RECONNECTING";

interface Observation {
  state: ConnectivityState;
  code: string;
  at: number;
}

const observations = new Map<string, Observation>();
const MAX_ENTRIES = 50_000;

export function recordConnectivity(wifiSessionId: string, state: ConnectivityState, code: string, at: Date = new Date()): void {
  if (observations.size >= MAX_ENTRIES && !observations.has(wifiSessionId)) {
    const oldest = observations.keys().next().value;
    if (oldest) observations.delete(oldest);
  }
  observations.set(wifiSessionId, { state, code: code.slice(0, 64), at: at.getTime() });
}

export function forgetConnectivity(wifiSessionId: string): void {
  observations.delete(wifiSessionId);
}

export function readConnectivity(wifiSessionId: string, now: Date = new Date(), maxAgeMs = 120_000): { state: ConnectivityState | "UNKNOWN"; code: string | null; observedAt: Date | null } {
  const o = observations.get(wifiSessionId);
  if (!o || now.getTime() - o.at > maxAgeMs) return { state: "UNKNOWN", code: null, observedAt: o ? new Date(o.at) : null };
  return { state: o.state, code: o.code, observedAt: new Date(o.at) };
}

/** Tests only. */
export function resetConnectivity(): void {
  observations.clear();
}
