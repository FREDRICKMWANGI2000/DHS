"use client";

import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import { CircleCheck, Copy, Printer, RotateCcw, Wifi, Files, Check } from "lucide-react";
import { API_BASE_URL } from "@/lib/api";
import { DSH_BRAND } from "@/lib/constants/theme";
import { WhatsAppIcon } from "@/components/whatsapp-icon";

type PublicReceipt = {
  receiptNumber: string;
  kind: "WIFI" | "SERVICE";
  description: string;
  amount: string;
  currency: string;
  mpesaReceiptNumber: string | null;
  paidAt: string;
  issuedAt: string;
  recipientPhoneMasked: string | null;
  paymentStatus: "PAID" | "REVERSED";
};

type LoadState = { state: "loading" } | { state: "ready"; receipt: PublicReceipt } | { state: "missing" } | { state: "error" };

const WHATSAPP = "254794400999";
const dateTime = new Intl.DateTimeFormat("en-KE", { dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Nairobi" });

function money(amount: string, currency: string) {
  return `${currency} ${new Intl.NumberFormat("en-KE", { minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(Number(amount))}`;
}

export function ReceiptSkeleton() {
  return <section className="receipt-stage" aria-busy="true"><div className="receipt-card is-loading"><div className="receipt-head" /><div className="receipt-body"><span /><span /><span /><span /></div></div></section>;
}

/** The e-receipt opened from the SMS link. The token in the URL is the only key, so nothing here is cached. */
export function ReceiptView() {
  const { token } = useParams<{ token: string }>();
  const [load, setLoad] = useState<LoadState>({ state: "loading" });
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let current = true;
    fetch(`${API_BASE_URL}/receipts/${encodeURIComponent(token)}`, { cache: "no-store", referrerPolicy: "no-referrer" })
      .then(async (response) => {
        if (!current) return;
        if (response.status === 404) { setLoad({ state: "missing" }); return; }
        if (!response.ok) throw new Error("load failed");
        const payload = await response.json();
        if (current) setLoad({ state: "ready", receipt: payload.data.receipt as PublicReceipt });
      })
      .catch(() => { if (current) setLoad({ state: "error" }); });
    return () => { current = false; };
  }, [token]);

  if (load.state === "loading") return <ReceiptSkeleton />;

  if (load.state !== "ready") {
    const missing = load.state === "missing";
    return <section className="receipt-stage"><div className="receipt-card receipt-problem" role="alert">
      <h1>{missing ? "This receipt link doesn’t work" : "We couldn’t load your receipt"}</h1>
      <p>{missing ? "Check that the whole link from the SMS was opened. If we texted you this receipt again, only the newest link works." : "Please check your connection and try again in a moment."}</p>
      <div className="receipt-actions">
        {!missing && <button type="button" onClick={() => window.location.reload()}><RotateCcw size={16} aria-hidden="true" /> Try again</button>}
        <a href={`https://wa.me/${WHATSAPP}?text=${encodeURIComponent("Hi DSH, I need help with my payment receipt.")}`} target="_blank" rel="noreferrer"><WhatsAppIcon size={16} /> Ask us on WhatsApp</a>
      </div>
    </div></section>;
  }

  const { receipt } = load;
  const reversed = receipt.paymentStatus === "REVERSED";
  const KindIcon = receipt.kind === "WIFI" ? Wifi : Files;

  async function copyReference() {
    if (!receipt.mpesaReceiptNumber) return;
    try { await navigator.clipboard.writeText(receipt.mpesaReceiptNumber); setCopied(true); setTimeout(() => setCopied(false), 1800); } catch { /* clipboard blocked: the code is still visible */ }
  }

  return <section className="receipt-stage">
    <article className={`receipt-card ${reversed ? "is-reversed" : ""}`} aria-labelledby="receipt-title">
      <header className="receipt-head">
        <div className="receipt-brand"><b>{DSH_BRAND.shortName}</b><span>{DSH_BRAND.name}</span></div>
        <span className={`receipt-status ${reversed ? "is-reversed" : ""}`}>{reversed ? "Reversed" : <><CircleCheck size={14} aria-hidden="true" /> Paid</>}</span>
        <h1 id="receipt-title"><small>Payment receipt</small>{money(receipt.amount, receipt.currency)}</h1>
        <p><KindIcon size={15} aria-hidden="true" /> {receipt.description}</p>
      </header>
      <dl className="receipt-body">
        <div><dt>Receipt no.</dt><dd className="receipt-mono">{receipt.receiptNumber}</dd></div>
        <div><dt>Paid on</dt><dd>{dateTime.format(new Date(receipt.paidAt))}</dd></div>
        <div><dt>Paid with</dt><dd>M-Pesa</dd></div>
        {receipt.mpesaReceiptNumber && <div><dt>M-Pesa reference</dt><dd className="receipt-mono receipt-ref">{receipt.mpesaReceiptNumber}<button type="button" onClick={copyReference} aria-label="Copy M-Pesa reference">{copied ? <Check size={14} /> : <Copy size={14} />}</button></dd></div>}
        {receipt.recipientPhoneMasked && <div><dt>Sent to</dt><dd>{receipt.recipientPhoneMasked}</dd></div>}
        <div className="receipt-total"><dt>Total</dt><dd>{money(receipt.amount, receipt.currency)}</dd></div>
      </dl>
      {reversed && <p className="receipt-note">This payment was reversed, so this receipt is no longer valid as proof of payment.</p>}
      <footer className="receipt-foot">Issued by {DSH_BRAND.name} · {DSH_BRAND.location}</footer>
    </article>
    <div className="receipt-actions">
      <button type="button" onClick={() => window.print()}><Printer size={16} aria-hidden="true" /> Save as PDF</button>
      <a href={`https://wa.me/${WHATSAPP}?text=${encodeURIComponent(`Hi DSH, I have a question about receipt ${receipt.receiptNumber}.`)}`} target="_blank" rel="noreferrer"><WhatsAppIcon size={16} /> Questions?</a>
    </div>
    <p className="receipt-privacy">Keep this link private: anyone who has it can view this receipt. <Link href="/">Back to DSH</Link></p>
  </section>;
}
