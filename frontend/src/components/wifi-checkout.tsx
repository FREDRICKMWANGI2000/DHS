"use client";

import Link from "next/link";
import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, Clock3, Loader2, RefreshCw, Smartphone, X, XCircle } from "lucide-react";
import { apiRequest, ApiError } from "@/lib/api";
import { useSession } from "@/lib/session";
import type { PortalDevice } from "@/lib/portal";
import type { WifiPackage } from "@/components/wifi-packages";

/** Purchase status as returned by the backend. Payment, payer, device and Wi-Fi access are reported separately. */
type PaymentStage = "SENDING" | "AWAITING_CUSTOMER" | "VERIFYING" | "NEEDS_RECONCILIATION" | "CONFIRMED" | "FAILED" | "CANCELLED";
type AccessStage = "NOT_STARTED" | "WAITING_FOR_DEVICE" | "VERIFYING_DEVICE" | "DEVICE_REJECTED" | "ACTIVATING" | "ACTIVE" | "FAILED" | "ENDED";
type DeviceStage = "NOT_PROVIDED" | "CLAIMED" | "VERIFIED" | "REJECTED";
export type Purchase = {
  paymentId: string;
  reference: string;
  testMode: boolean;
  package: { name: string; durationMinutes: number };
  amount: string;
  currency: string;
  phoneMasked: string | null;
  payment: { status: string; stage: PaymentStage; message: string };
  payer?: { relationship: "SELF" | "OTHER"; phoneMasked: string | null; message: string };
  device?: { stage: DeviceStage; simulated: boolean | null; message: string };
  access: { stage: AccessStage; simulated: boolean | null; realInternet: boolean; expiresAt: string | null; pass?: "NOT_STARTED" | "PENDING" | "VALID" | "EXPIRED" | "REVOKED" | "FAILED"; connectivity?: "CONNECTED" | "TEMPORARILY_DISCONNECTED" | "RECONNECTING" | "UNKNOWN" | "SIMULATED" | null; message: string };
};
type GuestStatus = { purchase: Purchase; continueUrl: string | null };

const FINAL_PAYMENT: PaymentStage[] = ["FAILED", "CANCELLED", "NEEDS_RECONCILIATION"];
const FINAL_ACCESS: AccessStage[] = ["ACTIVE", "WAITING_FOR_DEVICE", "DEVICE_REJECTED", "FAILED", "ENDED"];
/** Guests wait on the hotspot page while the gateway checks their device, so keep polling that stage for a while. */
const GUEST_POLL_LIMIT_MS = 15 * 60_000;

function isSettled(p: Purchase): boolean {
  if (FINAL_PAYMENT.includes(p.payment.stage)) return true;
  return p.payment.stage === "CONFIRMED" && FINAL_ACCESS.includes(p.access.stage);
}

function newRequestId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) => (Number(c) ^ (Math.random() * 16) >> (Number(c) / 4)).toString(16));
}

const PHONE_RE = /^(\+?254|0)?[17]\d{8}$/;
const digitsOf = (v: string) => v.replace(/[\s\-()]/g, "");

/** Customer-facing headline for each stage; the detail line comes from the backend. */
const PAYMENT_TITLES: Record<PaymentStage, string> = {
  SENDING: "Waiting for M-Pesa payment",
  AWAITING_CUSTOMER: "Waiting for M-Pesa payment",
  VERIFYING: "Payment verification pending",
  NEEDS_RECONCILIATION: "Payment verification pending",
  CONFIRMED: "Payment confirmed",
  FAILED: "Payment not completed",
  CANCELLED: "Payment not completed",
};
const ACCESS_TITLES: Record<AccessStage, string> = {
  NOT_STARTED: "Wi-Fi access",
  WAITING_FOR_DEVICE: "Waiting for device verification",
  VERIFYING_DEVICE: "Waiting for device verification",
  DEVICE_REJECTED: "Device verification failed",
  ACTIVATING: "Authorizing Wi-Fi access",
  ACTIVE: "Wi-Fi access activated",
  FAILED: "Wi-Fi activation failed",
  ENDED: "Wi-Fi pass ended",
};

type Tone = "wait" | "ok" | "bad";
function StatusRow({ label, tone, message }: { label: string; tone: Tone; message: string }) {
  const Icon = tone === "ok" ? CheckCircle2 : tone === "bad" ? XCircle : Clock3;
  return <div className={`pay-status-row pay-status-${tone}`}>
    <Icon size={18} aria-hidden="true" />
    {/* Skip the detail line when it only repeats the headline. */}
    <div><b>{label}</b>{message.replace(/\.$/, "") !== label && <p>{message}</p>}</div>
  </div>;
}

const paymentTone = (s: PaymentStage): Tone => (s === "CONFIRMED" ? "ok" : s === "FAILED" || s === "CANCELLED" ? "bad" : "wait");
const accessTone = (s: AccessStage): Tone => (s === "ACTIVE" ? "ok" : s === "FAILED" || s === "DEVICE_REJECTED" ? "bad" : "wait");
const deviceTone = (s: DeviceStage): Tone => (s === "VERIFIED" ? "ok" : s === "REJECTED" ? "bad" : "wait");

type Props = {
  /** The package being bought; omitted when resuming an existing guest purchase. */
  pkg?: WifiPackage;
  durationLabel?: string;
  onClose: () => void;
  /** Captive portal device: when present the checkout is a guest checkout for this device. */
  device?: PortalDevice | null;
  /** A guest purchase recovered after a refresh. */
  initialPurchase?: Purchase;
};

/**
 * M-Pesa (sandbox) checkout for one Wi-Fi package, then live status. The amount shown is the package
 * price from the API; the server always charges the database price.
 *
 * - Guest mode (opened from the captive portal with a device): no account needed. The purchase is tied to
 *   this browser by an HttpOnly cookie, and can be paid by someone else's M-Pesa number. Only the device
 *   that opened the portal receives access, and only after the gateway verifies it.
 * - Account mode: the signed-in customer's purchase, as before.
 */
export function WifiCheckout({ pkg, durationLabel, onClose, device = null, initialPurchase }: Props) {
  const session = useSession();
  const guest = Boolean(device) || Boolean(initialPurchase);
  const [phone, setPhone] = useState("");
  const [phoneTouched, setPhoneTouched] = useState(false);
  const [payerMode, setPayerMode] = useState<"SELF" | "OTHER">("SELF");
  const [payerPhone, setPayerPhone] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [purchase, setPurchase] = useState<Purchase | null>(initialPurchase ?? null);
  const [continueUrl, setContinueUrl] = useState<string | null>(null);
  const [pollingPaused, setPollingPaused] = useState(false);
  const [pollRound, setPollRound] = useState(0);
  const requestId = useRef(newRequestId());
  const dialogRef = useRef<HTMLDivElement>(null);

  const signedInPhone = session.status === "signed-in" ? session.user.phoneNumber ?? "" : "";
  const phoneValue = phoneTouched ? phone : signedInPhone.replace(/^\+254/, "0");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !submitting) onClose(); };
    window.addEventListener("keydown", onKey);
    dialogRef.current?.focus();
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, submitting]);

  const fetchStatus = useCallback(async (paymentId: string): Promise<Purchase> => {
    if (guest) {
      const next = await apiRequest<GuestStatus>("/wifi/guest/purchase");
      setContinueUrl(next.continueUrl);
      return next.purchase;
    }
    return (await apiRequest<{ purchase: Purchase }>(`/wifi/purchases/${paymentId}`)).purchase;
  }, [guest]);

  // Poll until payment and access have both settled: every 3 s at first, then every 10 s. Guests waiting
  // for device verification keep polling for up to 15 minutes, then can check again by hand.
  useEffect(() => {
    if (!purchase || pollingPaused) return;
    const waitingOnDevice = purchase.payment.stage === "CONFIRMED" && purchase.access.stage === "VERIFYING_DEVICE";
    if (isSettled(purchase) && !waitingOnDevice) return;
    const startedAt = Date.now();
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        const next = await fetchStatus(purchase.paymentId);
        if (cancelled) return;
        setPurchase(next);
        if (isSettled(next) && !(next.payment.stage === "CONFIRMED" && next.access.stage === "VERIFYING_DEVICE")) return;
      } catch {
        // Keep polling; a brief network problem shouldn't end the checkout.
      }
      if (cancelled) return;
      const elapsed = Date.now() - startedAt;
      if (guest && elapsed > GUEST_POLL_LIMIT_MS) { setPollingPaused(true); return; }
      timer = setTimeout(tick, elapsed < 180_000 ? 3000 : 10_000);
    };
    timer = setTimeout(tick, 3000);
    return () => { cancelled = true; clearTimeout(timer); };
    // Restart only when a different purchase starts or polling is resumed, not on every status update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [purchase?.paymentId, pollingPaused, pollRound, fetchStatus]);

  const recoverGuestPurchase = useCallback(async (): Promise<boolean> => {
    try {
      const existing = await apiRequest<GuestStatus>("/wifi/guest/purchase");
      setPurchase(existing.purchase);
      setContinueUrl(existing.continueUrl);
      return true;
    } catch {
      return false;
    }
  }, []);

  const submit = useCallback(async (event: FormEvent) => {
    event.preventDefault();
    if (submitting || !pkg) return;
    setError(null);
    const digits = digitsOf(phoneValue);
    if (!PHONE_RE.test(digits)) {
      setError(guest && payerMode === "OTHER" ? "Enter your own phone number, for example 0712 345 678." : "Enter a valid Safaricom number, for example 0712 345 678.");
      return;
    }
    const payerDigits = digitsOf(payerPhone);
    if (guest && payerMode === "OTHER" && !PHONE_RE.test(payerDigits)) {
      setError("Enter the payer's Safaricom number, for example 0722 345 678.");
      return;
    }
    setSubmitting(true);
    try {
      if (guest && device) {
        const started = await apiRequest<{ purchase: Purchase }>("/wifi/guest/purchases", {
          packageId: pkg.id,
          clientRequestId: requestId.current,
          phoneNumber: digits,
          payer: payerMode === "OTHER" ? { mode: "OTHER", phoneNumber: payerDigits } : { mode: "SELF" },
          device,
        });
        setPurchase(started.purchase);
      } else {
        const { purchase: started } = await apiRequest<{ purchase: Purchase }>("/wifi/purchases", { packageId: pkg.id, phoneNumber: digits, clientRequestId: requestId.current });
        setPurchase(started);
      }
    } catch (err) {
      if (err instanceof ApiError && err.code === "PURCHASE_IN_PROGRESS") {
        if (guest && (await recoverGuestPurchase())) return;
        if (!guest && typeof err.details.paymentId === "string") {
          try {
            const { purchase: existing } = await apiRequest<{ purchase: Purchase }>(`/wifi/purchases/${err.details.paymentId}`);
            setPurchase(existing);
            return;
          } catch { /* fall through to the message */ }
        }
      }
      setError(err instanceof ApiError ? err.message : "We couldn't start the payment. Please try again.");
      // A definite rejection can be retried with a fresh request; anything else keeps the same ID.
      if (err instanceof ApiError && ((err.status < 500 && err.code !== "PURCHASE_IN_PROGRESS") || err.code === "PAYMENT_REQUEST_REJECTED")) requestId.current = newRequestId();
    } finally {
      setSubmitting(false);
    }
  }, [device, guest, payerMode, payerPhone, phoneValue, pkg, recoverGuestPurchase, submitting]);

  const restart = () => { requestId.current = newRequestId(); setPurchase(null); setError(null); setContinueUrl(null); setPollingPaused(false); };
  const checkAgain = () => { setPollingPaused(false); setPollRound((n) => n + 1); };
  const priceLabel = pkg ? `${pkg.currency} ${Number(pkg.price).toLocaleString("en-KE")}` : "";

  let body: React.ReactNode;
  if (!guest && session.status === "loading") {
    body = <p className="form-subtitle"><Loader2 size={14} className="spin" aria-hidden="true" /> Checking your account…</p>;
  } else if (!guest && session.status !== "signed-in") {
    body = <>
      <p className="form-subtitle">To buy without an account, connect to the <b>DSH Wi-Fi</b> network: the Wi-Fi login page opens and lets you pay with M-Pesa straight away.</p>
      <p className="form-subtitle">Already have an account? Sign in to buy here and keep your pass and receipt in one place.</p>
      <Link className="button button-gold full-button" href="/login?next=/connect">Sign in to continue</Link>
      <p className="form-switch">New here?<Link href="/register">Create an account</Link></p>
    </>;
  } else if (!purchase && pkg) {
    const other = guest && payerMode === "OTHER";
    body = <form className="form-stack" onSubmit={submit} noValidate>
      <div className="checkout-summary">
        <div><span>Pass</span><b>{pkg.name}</b></div>
        <div><span>Duration</span><b>{durationLabel}</b></div>
        <div><span>Amount</span><b>{priceLabel}</b></div>
      </div>
      {guest && <fieldset className="payer-choice">
        <legend>Who is paying?</legend>
        <label className={payerMode === "SELF" ? "payer-option payer-option-active" : "payer-option"}>
          <input type="radio" name="payer" value="SELF" checked={payerMode === "SELF"} onChange={() => setPayerMode("SELF")} />
          <span><b>Pay using my M-Pesa number</b><small>You are paying for your own connection.</small></span>
        </label>
        <label className={payerMode === "OTHER" ? "payer-option payer-option-active" : "payer-option"}>
          <input type="radio" name="payer" value="OTHER" checked={payerMode === "OTHER"} onChange={() => setPayerMode("OTHER")} />
          <span><b>Someone else will pay</b><small>They get the M-Pesa prompt; this device gets the Wi-Fi.</small></span>
        </label>
      </fieldset>}
      <label className="phone-label">{other ? "Your phone number" : "M-Pesa number"}
        <input inputMode="tel" autoComplete="tel" placeholder="0712 345 678" value={phoneValue} maxLength={16}
          onChange={(e) => { setPhoneTouched(true); setPhone(e.target.value); }} aria-describedby="checkout-phone-hint" />
      </label>
      {other && <label className="phone-label">Payer&apos;s M-Pesa number
        <input inputMode="tel" autoComplete="off" placeholder="0722 345 678" value={payerPhone} maxLength={16}
          onChange={(e) => setPayerPhone(e.target.value)} aria-describedby="checkout-phone-hint" />
      </label>}
      <p id="checkout-phone-hint" className="form-tip checkout-tip">
        {other
          ? "Someone else is paying for this connection. We'll send the M-Pesa prompt to the payer's phone; only this device receives the Wi-Fi."
          : "We'll send an M-Pesa prompt to this phone. Enter your PIN there to pay."}
      </p>
      {error && <p className="form-error" role="alert">{error}</p>}
      <button className="button button-gold full-button" type="submit" disabled={submitting} aria-busy={submitting}>
        {submitting ? <><Loader2 size={15} className="spin" aria-hidden="true" /> Sending prompt…</> : other ? <>Send request to payer · {priceLabel}</> : <>Pay {priceLabel}</>}
      </button>
      {guest && <p className="form-switch checkout-account-links">Have a DSH account?<Link href="/login?next=/hotspot">Sign in</Link><span aria-hidden="true">·</span><Link href="/register">Register</Link></p>}
    </form>;
  } else if (purchase) {
    const done = isSettled(purchase);
    const waitingOnDevice = purchase.payment.stage === "CONFIRMED" && purchase.access.stage === "VERIFYING_DEVICE";
    const canRetry = purchase.payment.stage === "FAILED" || purchase.payment.stage === "CANCELLED";
    const otherPayer = purchase.payer?.relationship === "OTHER";
    const showDevice = guest && purchase.device && purchase.payment.stage === "CONFIRMED";
    body = <div className="form-stack" aria-live="polite">
      {purchase.payment.stage === "AWAITING_CUSTOMER" && <div className="pay-prompt"><Smartphone size={22} aria-hidden="true" />
        <p>{otherPayer
          ? <>We have sent the payment request to the payer&apos;s phone{purchase.payer?.phoneMasked ? ` (${purchase.payer.phoneMasked})` : ""}. Ask them to enter their M-Pesa PIN.</>
          : <>Check your phone{purchase.phoneMasked ? ` (${purchase.phoneMasked})` : ""} and enter your M-Pesa PIN.</>}</p>
      </div>}
      {guest && purchase.payer && <p className="checkout-payer-note">{purchase.payer.message}</p>}
      <StatusRow label={PAYMENT_TITLES[purchase.payment.stage]} tone={paymentTone(purchase.payment.stage)} message={purchase.payment.message} />
      {showDevice && <StatusRow label="Receiving device" tone={deviceTone(purchase.device!.stage)} message={purchase.device!.message} />}
      <StatusRow label={ACCESS_TITLES[purchase.access.stage]} tone={accessTone(purchase.access.stage)} message={purchase.access.message} />
      {purchase.access.stage === "ACTIVE" && purchase.access.simulated && <p className="form-hint"><b>Test mode:</b> this activation is simulated. No router was contacted and this device can&apos;t browse the internet with it.</p>}
      {continueUrl && purchase.access.realInternet && <a className="button button-gold full-button" href={continueUrl} rel="noopener noreferrer">Continue to the page you wanted</a>}
      <p className="checkout-ref">Reference <b>{purchase.reference}</b> · {purchase.currency} {Number(purchase.amount).toLocaleString("en-KE")}</p>
      {(!done || waitingOnDevice) && !pollingPaused && <p className="checkout-wait"><Loader2 size={14} className="spin" aria-hidden="true" /> Updating automatically…</p>}
      {pollingPaused && <button type="button" className="button button-outline full-button" onClick={checkAgain}><RefreshCw size={14} aria-hidden="true" /> Check again</button>}
      {canRetry && pkg && <button type="button" className="button button-gold full-button" onClick={restart}>Try again</button>}
      {((done && !canRetry) || (canRetry && !pkg)) && <button type="button" className="button button-outline full-button" onClick={onClose}>{waitingOnDevice ? "Close (keeps checking on this page)" : "Done"}</button>}
    </div>;
  }

  const title = purchase ? "Your payment" : pkg ? `Buy ${pkg.name}` : "Your payment";
  return <div className="checkout-overlay" role="presentation" onClick={(e) => { if (e.target === e.currentTarget && !submitting) onClose(); }}>
    <div className="form-card checkout-dialog" role="dialog" aria-modal="true" aria-labelledby="checkout-title" tabIndex={-1} ref={dialogRef}>
      <div className="checkout-dialog-head">
        <div className="form-card-top"><span>{guest ? "GUEST CHECKOUT · M-PESA" : "M-PESA CHECKOUT"}</span></div>
        <button type="button" className="checkout-close" onClick={onClose} aria-label="Close checkout" disabled={submitting}><X size={18} /></button>
      </div>
      <h2 id="checkout-title">{title}</h2>
      <p className="checkout-test-banner">Test mode (M-Pesa sandbox): no real money is charged.</p>
      {body}
    </div>
  </div>;
}
