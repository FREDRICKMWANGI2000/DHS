"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { ArrowLeft, ArrowRight, CircleCheck, LogOut, MailWarning, Wifi } from "lucide-react";
import { apiRequest, ApiError } from "@/lib/api";
import { ROLE_LABELS, signOut, useRequireSession, type SessionUser } from "@/lib/session";
import { Eyebrow, Frame } from "@/components/customer-flow";
import { plans } from "@/lib/wifi-plans";
import { WhatsAppIcon } from "@/components/whatsapp-icon";

const WHATSAPP_URL = "https://wa.me/254794400999";

type WifiSession = {
  id: string;
  packageNameSnapshot: string;
  durationMinutesSnapshot: number;
  status: "PENDING_PAYMENT" | "PENDING_AUTHORIZATION" | "ACTIVE" | "EXPIRED" | "REVOKED" | "FAILED";
  startedAt: string | null;
  expiresAt: string | null;
};

const WIFI_STATUS_LABELS: Record<WifiSession["status"], string> = {
  PENDING_PAYMENT: "Waiting for payment",
  PENDING_AUTHORIZATION: "Activating",
  ACTIVE: "Active",
  EXPIRED: "Expired",
  REVOKED: "Ended by DSH",
  FAILED: "Failed",
};

function SessionLoading() {
  return <Frame><section className="dash-shell" aria-busy="true"><p className="dash-loading" role="status">Checking your session…</p></section></Frame>;
}

function SessionUnavailable() {
  return <Frame><section className="dash-shell"><h1>We couldn’t reach DSH.</h1><p className="dash-lead">Your account details couldn’t be loaded. Check your connection and try again.</p><button type="button" className="button button-gold" onClick={() => window.location.reload()}>Try again</button></section></Frame>;
}

function useSignOut() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  async function run() {
    setBusy(true);
    try { await signOut(); } finally { router.replace("/login"); }
  }
  return { busy, run };
}

function EmailVerification({ user }: { user: SessionUser }) {
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  if (!user.email) return null;
  if (user.emailVerifiedAt) return <p className="dash-verified"><CircleCheck size={16} aria-hidden="true" /> {user.email} is verified.</p>;
  async function resend() {
    setBusy(true); setMessage("");
    try {
      const result = await apiRequest<{ message?: string }>("/auth/resend-verification", { type: "EMAIL" });
      setMessage(result.message || "If the address can receive email, a verification link is on its way.");
    } catch (err) { setMessage(err instanceof Error ? err.message : "Please try again."); }
    finally { setBusy(false); }
  }
  return (
    <div className="dash-notice">
      <MailWarning size={18} aria-hidden="true" />
      <div>
        <p><b>Verify your email address.</b> We’ll send a link to {user.email}. Verifying helps you recover your account if you forget your password.</p>
        <button type="button" className="button button-outline" onClick={resend} disabled={busy}>{busy ? "Sending…" : "Send verification email"}</button>
        {message && <p className="form-hint" role="status">{message}</p>}
      </div>
    </div>
  );
}

/** The signed-in dashboard. It adapts to the role the server reports; it never trusts a role chosen by the browser. */
export function AccountPage() {
  const session = useRequireSession();
  const logout = useSignOut();
  if (session.status === "error") return <SessionUnavailable />;
  if (session.status !== "signed-in") return <SessionLoading />;
  const { user } = session;
  const isCustomer = user.role === "CUSTOMER";
  return (
    <Frame>
      <section className="dash-shell">
        <Eyebrow>{ROLE_LABELS[user.role].toUpperCase()} ACCOUNT</Eyebrow>
        <h1>Hello, <em>{user.firstName}.</em></h1>
        <p className="dash-lead">{isCustomer ? "Manage your Wi-Fi access and get help with our services." : "You’re signed in with a team account. Staff and admin tools are not on the website yet. Your access to customer records is still enforced by the server."}</p>
        <EmailVerification user={user} />
        <dl className="dash-details">
          <div><dt>Name</dt><dd>{user.firstName} {user.lastName}</dd></div>
          {user.email && <div><dt>Email</dt><dd>{user.email}</dd></div>}
          {user.phoneNumber && <div><dt>Mobile</dt><dd>{user.phoneNumber}</dd></div>}
          <div><dt>Account type</dt><dd>{ROLE_LABELS[user.role]}</dd></div>
        </dl>
        <nav className="dash-links" aria-label="Account shortcuts">
          {isCustomer && <Link href="/portal">My Wi-Fi access <ArrowRight size={15} aria-hidden="true" /></Link>}
          <Link href="/connect">Wi-Fi packages <ArrowRight size={15} aria-hidden="true" /></Link>
          <Link href="/services">Services <ArrowRight size={15} aria-hidden="true" /></Link>
          <Link href="/forgot-password">Change password <ArrowRight size={15} aria-hidden="true" /></Link>
        </nav>
        <button type="button" className="button button-outline dash-signout" onClick={logout.run} disabled={logout.busy}><LogOut size={16} aria-hidden="true" /> {logout.busy ? "Signing out…" : "Sign out"}</button>
      </section>
    </Frame>
  );
}

function useCountdown(expiresAt: string | null) {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    if (!expiresAt) return;
    const tick = () => setNow(Date.now());
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [expiresAt]);
  if (!expiresAt || now === null) return null;
  const left = Math.max(0, Math.floor((new Date(expiresAt).getTime() - now) / 1000));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.floor(left / 3600))}:${pad(Math.floor((left % 3600) / 60))}:${pad(left % 60)}`;
}

function ActiveSession({ wifi }: { wifi: WifiSession }) {
  const remaining = useCountdown(wifi.expiresAt);
  return (
    <div className="portal-active">
      <p className="portal-state"><Wifi size={18} aria-hidden="true" /> Pass active · {wifi.packageNameSnapshot}</p>
      <p className="portal-timer" aria-live="off">{remaining ?? "--:--:--"}</p>
      <p className="dash-lead">Time remaining{wifi.expiresAt ? `, until ${new Date(wifi.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : ""}.</p>
    </div>
  );
}

/** The customer's real Wi-Fi access, read from the role-scoped /wifi/sessions endpoint. */
export function PortalPage() {
  const session = useRequireSession();
  const [sessions, setSessions] = useState<WifiSession[] | null>(null);
  const [loadedAt, setLoadedAt] = useState(0);
  const [error, setError] = useState("");
  const signedIn = session.status === "signed-in";
  const isCustomer = signedIn && session.user.role === "CUSTOMER";

  useEffect(() => {
    if (!isCustomer) return;
    let cancelled = false;
    apiRequest<{ wifiSessions: WifiSession[] }>("/wifi/sessions")
      .then(({ wifiSessions }) => { if (!cancelled) { setSessions(wifiSessions); setLoadedAt(Date.now()); } })
      .catch((err: unknown) => { if (!cancelled) setError(err instanceof ApiError ? err.message : "Your Wi-Fi access couldn’t be loaded."); });
    return () => { cancelled = true; };
  }, [isCustomer]);

  if (session.status === "error") return <SessionUnavailable />;
  if (!signedIn) return <SessionLoading />;

  if (!isCustomer) {
    return <Frame><section className="dash-shell"><Eyebrow>WI-FI PORTAL</Eyebrow><h1>This page is for <em>customers.</em></h1><p className="dash-lead">The Wi-Fi portal shows a customer’s own access. Team accounts don’t buy Wi-Fi passes here.</p><Link className="button button-gold" href="/account">Go to my account</Link></section></Frame>;
  }

  const active = sessions?.find((s) => s.status === "ACTIVE" && (!s.expiresAt || new Date(s.expiresAt).getTime() > loadedAt));
  const pending = sessions?.find((s) => s.status === "PENDING_PAYMENT" || s.status === "PENDING_AUTHORIZATION");
  const history = (sessions ?? []).filter((s) => s !== active).slice(0, 5);

  return (
    <Frame>
      <section className="dash-shell">
        <Eyebrow>MY WI-FI</Eyebrow>
        <h1>Your <em>Wi-Fi access.</em></h1>
        {error && <p className="auth-error" role="alert">{error}</p>}
        {!sessions && !error && <p className="dash-loading" role="status">Loading your Wi-Fi access…</p>}
        {sessions && (active ? <ActiveSession wifi={active} /> : (
          <div className="portal-empty">
            <p className="dash-lead">{pending ? `Your ${pending.packageNameSnapshot} pass is ${WIFI_STATUS_LABELS[pending.status].toLowerCase()}.` : "You don’t have an active Wi-Fi pass right now."}</p>
            <Link className="button button-gold" href="/connect">See Wi-Fi packages</Link>
          </div>
        ))}
        {history.length > 0 && (
          <table className="dash-table">
            <caption>Recent passes</caption>
            <thead><tr><th scope="col">Pass</th><th scope="col">Status</th><th scope="col">Started</th></tr></thead>
            <tbody>{history.map((s) => <tr key={s.id}><td>{s.packageNameSnapshot}</td><td>{WIFI_STATUS_LABELS[s.status]}</td><td>{s.startedAt ? new Date(s.startedAt).toLocaleString() : "–"}</td></tr>)}</tbody>
          </table>
        )}
        <Link href="/account" className="back-link"><ArrowLeft size={14} aria-hidden="true" /> My account</Link>
      </section>
    </Frame>
  );
}

/**
 * Online M-Pesa checkout is not wired up yet (no payment provider integration exists), so this page
 * says so plainly instead of pretending to send an STK push.
 */
export function PaymentPage({ planName }: { planName?: string }) {
  const plan = plans.find((p) => p.name === planName) ?? plans.find((p) => p.featured) ?? plans[0];
  const message = `Hi DSH, I’d like the ${plan.name} Wi-Fi pass (KES ${plan.price} for ${plan.duration}).`;
  return (
    <Frame active="connect">
      <section className="dash-shell">
        <Eyebrow>WI-FI PASS</Eyebrow>
        <h1>{plan.name} <em>· KES {plan.price}</em></h1>
        <p className="dash-lead">{plan.duration} of Wi-Fi access. {plan.detail}.</p>
        <div className="dash-notice">
          <WhatsAppIcon size={18} />
          <div>
            <p><b>Online M-Pesa checkout is coming soon.</b> For now, our team will help you buy this pass and get connected. Message us on WhatsApp, or ask at the DSH desk.</p>
            <a className="button button-gold" href={`${WHATSAPP_URL}?text=${encodeURIComponent(message)}`} target="_blank" rel="noreferrer">Get this pass on WhatsApp</a>
          </div>
        </div>
        <Link href="/connect" className="back-link"><ArrowLeft size={14} aria-hidden="true" /> All Wi-Fi packages</Link>
      </section>
    </Frame>
  );
}
