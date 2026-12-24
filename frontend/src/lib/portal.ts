/**
 * Captive portal (MikroTik HotSpot) context in the browser.
 *
 * The router's login page sends the customer to /hotspot with its variables in the query string:
 *   mac=$(mac-esc)  ip=$(ip)  login=$(link-login-only-esc)  dst=$(link-orig-esc)  identity=$(identity)
 * Those values are only a *claim*: the backend validates them (format, router host, subnet) and the
 * device is activated only after the gateway confirms it. Nothing here is trusted by the server.
 *
 * The context is kept in sessionStorage (this tab only, gone when the tab closes) so the customer can
 * browse the DSH website and come back without losing their checkout. It is not a credential: the
 * guest purchase itself is tied to an HttpOnly cookie the backend sets.
 */

import { useMemo, useSyncExternalStore } from "react";

export type PortalDevice = {
  mac: string;
  ip?: string;
  loginUrl?: string;
  originalUrl?: string;
  identity?: string;
};

const STORAGE_KEY = "dsh_portal_ctx";
const CHANGE_EVENT = "dsh-portal-ctx-change";
const MAC_RE = /^(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$|^[0-9A-Fa-f]{12}$/;
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

function clean(value: string | null | undefined, max: number): string | undefined {
  const v = value?.trim();
  return v && v.length <= max ? v : undefined;
}

/** Reads the router's redirect parameters. Returns null when no usable MAC is present. */
export function readPortalParams(params: URLSearchParams): PortalDevice | null {
  const mac = clean(params.get("mac"), 17);
  if (!mac || !MAC_RE.test(mac)) return null;
  const ip = clean(params.get("ip"), 15);
  const device: PortalDevice = { mac };
  if (ip && IPV4_RE.test(ip)) device.ip = ip;
  const login = clean(params.get("login") ?? params.get("link-login-only"), 512);
  if (login) device.loginUrl = login;
  const dst = clean(params.get("dst") ?? params.get("link-orig"), 2048);
  if (dst && /^https?:\/\//i.test(dst)) device.originalUrl = dst;
  const identity = clean(params.get("identity"), 64);
  if (identity) device.identity = identity;
  return device;
}

/** True when the URL carries any router redirect parameter (used to tidy the address bar). */
export function hasPortalParams(params: URLSearchParams): boolean {
  return ["mac", "ip", "login", "link-login-only", "dst", "link-orig", "identity"].some((k) => params.has(k));
}

export function savePortalDevice(device: PortalDevice): void {
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(device));
    window.dispatchEvent(new Event(CHANGE_EVENT));
  } catch {
    // Storage can be unavailable (private mode, captive browser). Checkout still works on this page.
  }
}

export function loadPortalDevice(): PortalDevice | null {
  try {
    return parseStored(window.sessionStorage.getItem(STORAGE_KEY));
  } catch {
    return null;
  }
}

function parseStored(raw: string | null): PortalDevice | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PortalDevice>;
    return typeof parsed.mac === "string" && MAC_RE.test(parsed.mac) ? (parsed as PortalDevice) : null;
  } catch {
    return null;
  }
}

const LOADING = "\u0000loading";
function subscribe(onChange: () => void) {
  window.addEventListener(CHANGE_EVENT, onChange);
  return () => window.removeEventListener(CHANGE_EVENT, onChange);
}
/** Router parameters in the current URL win over what this tab remembered. Returns a JSON string (stable by value). */
function snapshot(): string {
  const fromUrl = readPortalParams(new URLSearchParams(window.location.search));
  if (fromUrl) return JSON.stringify(fromUrl);
  try {
    return window.sessionStorage.getItem(STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

/**
 * The captive portal device for this tab: `undefined` while rendering on the server or hydrating,
 * `null` when this tab didn't come from the Wi-Fi login page.
 */
export function usePortalDevice(): PortalDevice | null | undefined {
  const raw = useSyncExternalStore(subscribe, snapshot, () => LOADING);
  return useMemo(() => (raw === LOADING ? undefined : parseStored(raw)), [raw]);
}

/** Shows enough of the MAC for the customer to recognise it, as the backend does in its own logs. */
export function maskMac(mac: string): string {
  const hex = mac.replace(/[^0-9A-Fa-f]/g, "").toUpperCase();
  if (hex.length !== 12) return "unknown device";
  return `${hex.slice(0, 2)}:${hex.slice(2, 4)}:••:••:••:${hex.slice(10, 12)}`;
}

/**
 * Where "Explore DSH Services" goes. The DSH website is this same Next.js app (no separate site is
 * deployed), so by default it is the relative /services page on the portal's own host, which a single
 * walled-garden entry covers. NEXT_PUBLIC_DSH_WEBSITE_URL may point elsewhere; it must be an absolute
 * http(s) URL without credentials, otherwise it is ignored.
 */
export function dshWebsiteUrl(): { href: string; external: boolean } {
  const configured = process.env.NEXT_PUBLIC_DSH_WEBSITE_URL?.trim();
  if (configured) {
    try {
      const url = new URL(configured);
      if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) return { href: url.toString(), external: true };
    } catch {
      // Invalid value: fall back to the built-in services page.
    }
  }
  return { href: "/services", external: false };
}
