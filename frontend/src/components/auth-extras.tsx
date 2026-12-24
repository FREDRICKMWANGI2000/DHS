"use client";

import { useEffect, useState, useSyncExternalStore, type FormEvent, type ReactNode } from "react";
import { Check, Circle, Eye, EyeOff } from "lucide-react";
import { ApiError, apiRequest } from "@/lib/api";

/* ── Pending verification hand-off ─────────────────────────────────────────────────────────
   Registration and a blocked sign-in pass the address to /verify-email/pending through
   sessionStorage (this tab only), never through the URL, so it doesn't end up in history or logs. */

const PENDING_KEY = "dsh:pending-verification";
export type PendingVerification = { email: string; sent: boolean | null };

export function rememberPendingVerification(value: PendingVerification) {
  try { sessionStorage.setItem(PENDING_KEY, JSON.stringify(value)); } catch { /* storage unavailable */ }
}

const noopSubscribe = () => () => {};
export function usePendingVerification(): PendingVerification | null {
  const raw = useSyncExternalStore(noopSubscribe, () => {
    try { return sessionStorage.getItem(PENDING_KEY); } catch { return null; }
  }, () => null);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PendingVerification>;
    return typeof parsed.email === "string" ? { email: parsed.email, sent: typeof parsed.sent === "boolean" ? parsed.sent : null } : null;
  } catch { return null; }
}

/* ── Password field with show/hide and an optional strength meter ─────────────────────────── */

export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 128;

export function passwordChecks(password: string) {
  return [
    { label: `At least ${PASSWORD_MIN} characters`, ok: password.length >= PASSWORD_MIN },
    { label: "A letter", ok: /[A-Za-z]/.test(password) },
    { label: "A number or symbol", ok: /[^A-Za-z\s]/.test(password) },
  ];
}

const STRENGTH_LABELS = ["", "Weak", "Fair", "Good", "Strong"] as const;

/** 0 = empty, 1 = misses a requirement, 2 = meets them, 3–4 = longer and more varied. */
export function passwordScore(password: string): number {
  if (!password) return 0;
  if (!passwordChecks(password).every((c) => c.ok)) return 1;
  let score = 2;
  if (password.length >= 16) score++;
  const kinds = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9\s]/].filter((r) => r.test(password)).length;
  if (kinds >= 3) score++;
  return Math.min(score, 4);
}

export function PasswordStrength({ password, id }: { password: string; id?: string }) {
  if (!password) return null;
  const score = passwordScore(password);
  return <div className="pw-meter" id={id} data-score={score}>
    <div className="pw-meter-bars" aria-hidden="true">{[1, 2, 3, 4].map((n) => <span key={n} className={n <= score ? "is-on" : undefined} />)}</div>
    <p className="pw-meter-label" aria-live="polite">Strength: <b>{STRENGTH_LABELS[score]}</b></p>
    <ul className="pw-meter-checks">
      {passwordChecks(password).map((c) => <li key={c.label} className={c.ok ? "is-ok" : undefined}>
        {c.ok ? <Check size={12} aria-hidden="true" /> : <Circle size={10} aria-hidden="true" />}<span>{c.label}<span className="sr-only">{c.ok ? " (done)" : " (missing)"}</span></span>
      </li>)}
    </ul>
  </div>;
}

/** Visibility toggle button shared by every password input. */
export function RevealButton({ visible, onToggle, className = "auth-reveal" }: { visible: boolean; onToggle: () => void; className?: string }) {
  return <button type="button" className={className} onClick={onToggle} aria-label={visible ? "Hide password" : "Show password"} aria-pressed={visible}>
    {visible ? <EyeOff size={16} /> : <Eye size={16} />}
  </button>;
}

/** Light-theme password input (used on the reset page). */
export function PlainPasswordInput({ label, name, value, onChange, autoComplete, placeholder, describedBy, children }: {
  label: string; name: string; value: string; onChange: (v: string) => void; autoComplete: string; placeholder?: string; describedBy?: string; children?: ReactNode;
}) {
  const [visible, setVisible] = useState(false);
  return <label>{label}
    <span className="pw-input">
      <input name={name} type={visible ? "text" : "password"} value={value} onChange={(e) => onChange(e.target.value)} autoComplete={autoComplete} placeholder={placeholder} minLength={PASSWORD_MIN} maxLength={PASSWORD_MAX} required aria-describedby={describedBy} />
      <RevealButton visible={visible} onToggle={() => setVisible((v) => !v)} className="pw-reveal" />
    </span>
    {children}
  </label>;
}

/* ── Resend verification email ─────────────────────────────────────────────────────────── */

const RESEND_WAIT_SECONDS = 60;

function useCountdown() {
  const [until, setUntil] = useState(0);
  const [now, setNow] = useState(0);
  useEffect(() => {
    if (until <= now) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [until, now]);
  const remaining = Math.max(0, Math.ceil((until - now) / 1000));
  return { remaining, start: (seconds: number) => { const t = Date.now(); setNow(t); setUntil(t + seconds * 1000); } };
}

/**
 * Asks the backend to send a fresh verification link. The answer is the same whether or not the
 * address has an account, so the message shown never reveals that either.
 */
export function useResendVerification() {
  const [state, setState] = useState<"idle" | "busy" | "sent" | "error">("idle");
  const [message, setMessage] = useState("");
  const countdown = useCountdown();
  async function send(email: string) {
    setState("busy"); setMessage("");
    try {
      const result = await apiRequest<{ message?: string }>("/auth/verification/resend", { email });
      setState("sent");
      setMessage(result.message || "If your account requires email verification, a verification link has been sent.");
      countdown.start(RESEND_WAIT_SECONDS);
    } catch (error) {
      setState("error");
      setMessage(error instanceof ApiError && error.status === 429
        ? "You’ve asked for several links in a short time. Please wait a few minutes, then try again."
        : error instanceof Error ? error.message : "Could not connect. Please try again.");
      if (error instanceof ApiError && error.status === 429) countdown.start(RESEND_WAIT_SECONDS);
    }
  }
  return { state, message, remaining: countdown.remaining, send };
}

export function ResendVerificationForm({ initialEmail = "", intro }: { initialEmail?: string; intro?: ReactNode }) {
  const resend = useResendVerification();
  const waiting = resend.remaining > 0;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const email = String(new FormData(event.currentTarget).get("email") ?? "").trim();
    if (email) void resend.send(email);
  }
  return <form className="form-stack resend-form" onSubmit={submit} noValidate={false}>
    {intro}
    <label>Email address<input key={initialEmail} name="email" type="email" autoComplete="email" defaultValue={initialEmail} required placeholder="you@example.com" /></label>
    {resend.message && <p className={resend.state === "error" ? "form-error" : "form-hint"} role={resend.state === "error" ? "alert" : "status"}>{resend.message}</p>}
    <button className="button button-gold full-button" disabled={resend.state === "busy" || waiting}>
      {resend.state === "busy" ? "Sending…" : waiting ? `Send again in ${resend.remaining}s` : resend.state === "sent" ? "Send another link" : "Send a new verification link"}
    </button>
  </form>;
}
