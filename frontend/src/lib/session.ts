"use client";

import { useEffect, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { apiRequest, ApiError } from "@/lib/api";

export type UserRole = "CUSTOMER" | "STAFF" | "ADMIN" | "SUPER_ADMIN";

export type SessionUser = {
  id: string;
  firstName: string;
  lastName: string;
  email: string | null;
  phoneNumber: string | null;
  role: UserRole;
  status: string;
  emailVerifiedAt: string | null;
  phoneVerifiedAt: string | null;
};

export type SessionState = { status: "loading" } | { status: "signed-out" } | { status: "signed-in"; user: SessionUser } | { status: "error" };

export const ROLE_LABELS: Record<UserRole, string> = { CUSTOMER: "Customer", STAFF: "Staff", ADMIN: "Administrator", SUPER_ADMIN: "Super administrator" };

/**
 * Where each role lands after signing in. The frontend currently has one authenticated dashboard,
 * /account, which adapts to the role; staff and admin work is done through the role-checked API.
 * When dedicated staff/admin dashboards are built, map them here (and nowhere else).
 */
const ROLE_DASHBOARDS: Record<UserRole, string> = {
  CUSTOMER: "/account",
  STAFF: "/account",
  ADMIN: "/account",
  SUPER_ADMIN: "/account",
};

export function dashboardPathFor(role: UserRole): string {
  return ROLE_DASHBOARDS[role] ?? "/account";
}

/**
 * Accepts only same-origin relative paths for post-login redirects. Rejects protocol-relative
 * ("//evil"), backslash tricks ("/\\evil", which browsers treat as "//evil"), and control characters.
 */
export function safeNextPath(raw: string | null | undefined): string | null {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//") || /[\\\u0000-\u001f\u007f]/.test(raw)) return null;
  try {
    const base = "https://dsh.invalid";
    const url = new URL(raw, base);
    if (url.origin !== base) return null;
    if (url.pathname === "/login" || url.pathname === "/register") return null;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return null;
  }
}

// One shared /auth/me lookup for the whole page (header, guards, dashboards).
const LOADING: SessionState = { status: "loading" };
let state: SessionState = LOADING;
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();
const setState = (next: SessionState) => { state = next; listeners.forEach((listener) => listener()); };

export function refreshSession(): Promise<void> {
  inflight ??= apiRequest<{ user: SessionUser }>("/auth/me")
    .then(({ user }) => setState({ status: "signed-in", user }))
    .catch((err: unknown) => setState(err instanceof ApiError && (err.status === 401 || err.status === 403) ? { status: "signed-out" } : { status: "error" }))
    .finally(() => { inflight = null; });
  return inflight;
}

/** Records the user returned by login/register so the header updates without another request. */
export function setSignedInUser(user: SessionUser) { setState({ status: "signed-in", user }); }

export async function signOut(): Promise<void> {
  try { await apiRequest("/auth/logout", {}); } finally { setState({ status: "signed-out" }); }
}

let started = false;
export function useSession(): SessionState {
  const snapshot = useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    () => state,
    () => LOADING,
  );
  useEffect(() => { if (!started) { started = true; void refreshSession(); } }, []);
  return snapshot;
}

/**
 * Client-side guard for signed-in pages: sends signed-out visitors (including expired or revoked
 * sessions) to /login?next=<this page>. The backend still authorises every API call itself.
 */
export function useRequireSession(): SessionState {
  const session = useSession();
  const router = useRouter();
  // Re-check on every visit, so a session that expired since the last page is caught immediately.
  useEffect(() => { void refreshSession(); }, []);
  useEffect(() => {
    if (session.status === "signed-out") {
      const here = `${window.location.pathname}${window.location.search}`;
      router.replace(`/login?next=${encodeURIComponent(here)}`);
    }
  }, [session.status, router]);
  return session;
}
