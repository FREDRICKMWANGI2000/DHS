"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { RefreshCw, WifiOff } from "lucide-react";
import { apiRequest } from "@/lib/api";
import { WifiCheckout } from "@/components/wifi-checkout";
import { usePortalDevice, type PortalDevice } from "@/lib/portal";

/** Public Wi-Fi package as returned by GET /api/v1/wifi/packages (no router details). */
export type WifiPackage = {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  price: string;
  currency: string;
  durationMinutes: number;
  /** Kilobits per second; null when DSH sets no per-user limit. */
  downloadLimitKbps: number | null;
  uploadLimitKbps: number | null;
};

/** Visual highlight only; the price and details still come from the API. */
const FEATURED_SLUG = "standard";

export function formatDuration(minutes: number): string {
  if (minutes % 1440 === 0 && minutes >= 2880) return `${minutes / 1440} days`;
  if (minutes % 60 === 0) return minutes === 60 ? "1 hour" : `${minutes / 60} hours`;
  if (minutes < 60) return `${minutes} minutes`;
  const h = Math.floor(minutes / 60);
  return `${h} h ${minutes % 60} min`;
}

export function formatSpeed(kbps: number): string {
  if (kbps >= 1000) {
    const mbps = kbps / 1000;
    return `${Number.isInteger(mbps) ? mbps : mbps.toFixed(1)} Mbps`;
  }
  return `${kbps} kbps`;
}

function formatPrice(price: string): string {
  const value = Number(price);
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

type LoadState = { status: "loading" } | { status: "ready"; packages: WifiPackage[] } | { status: "error"; message: string };

/**
 * Wi-Fi package cards loaded from the backend, with loading, empty and error states.
 * With a captive portal device (passed in, or remembered in this tab from /hotspot) buying opens a guest
 * checkout for that device; otherwise the account checkout.
 */
export function WifiPackageGrid({ guestDevice }: { guestDevice?: PortalDevice | null } = {}) {
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const rememberedDevice = usePortalDevice();
  const device = guestDevice !== undefined ? guestDevice : rememberedDevice ?? null;
  // Online M-Pesa checkout appears only when the backend reports it is configured (sandbox for now).
  const [checkoutAvailable, setCheckoutAvailable] = useState(false);
  const [selected, setSelected] = useState<WifiPackage | null>(null);

  useEffect(() => {
    let cancelled = false;
    apiRequest<{ available: boolean }>("/payments/mpesa/availability")
      .then(({ available }) => { if (!cancelled) setCheckoutAvailable(available); })
      .catch(() => { if (!cancelled) setCheckoutAvailable(false); });
    return () => { cancelled = true; };
  }, []);

  const load = useCallback(() => {
    setState({ status: "loading" });
    apiRequest<{ packages: WifiPackage[] }>("/wifi/packages")
      .then(({ packages }) => setState({ status: "ready", packages }))
      .catch(() => setState({ status: "error", message: "We couldn’t load the Wi-Fi packages right now." }));
  }, []);

  useEffect(() => {
    let cancelled = false;
    apiRequest<{ packages: WifiPackage[] }>("/wifi/packages")
      .then(({ packages }) => { if (!cancelled) setState({ status: "ready", packages }); })
      .catch(() => { if (!cancelled) setState({ status: "error", message: "We couldn’t load the Wi-Fi packages right now." }); });
    return () => { cancelled = true; };
  }, []);

  if (state.status === "loading") {
    return <div className="plan-grid" aria-busy="true" aria-label="Loading Wi-Fi packages">
      {[0, 1, 2].map((i) => <article key={i} className="plan-card plan-skeleton" aria-hidden="true"><span /><span /><span /><span /></article>)}
      <span className="sr-only" role="status">Loading Wi-Fi packages…</span>
    </div>;
  }

  if (state.status === "error") {
    return <div className="plan-state" role="alert">
      <WifiOff size={22} aria-hidden="true" />
      <div><p><b>{state.message}</b> Please try again, or ask the DSH team for today’s prices.</p>
        <button type="button" className="button button-outline" onClick={load}><RefreshCw size={14} aria-hidden="true" /> Try again</button></div>
    </div>;
  }

  if (state.packages.length === 0) {
    return <div className="plan-state" role="status">
      <WifiOff size={22} aria-hidden="true" />
      <p><b>No Wi-Fi packages are available right now.</b> Please check back soon or ask the DSH team.</p>
    </div>;
  }

  return <><div className="plan-grid">
    {state.packages.map((pkg, i) => {
      const featured = pkg.slug === FEATURED_SLUG;
      const duration = formatDuration(pkg.durationMinutes);
      const speeds = [pkg.downloadLimitKbps && `↓ ${formatSpeed(pkg.downloadLimitKbps)}`, pkg.uploadLimitKbps && `↑ ${formatSpeed(pkg.uploadLimitKbps)}`].filter(Boolean);
      return <article className={`plan-card ${featured ? "plan-featured" : ""}`} key={pkg.id}>
        <div className="plan-number">{String(i + 1).padStart(2, "0")} <span>{featured ? "MOST POPULAR" : "WI-FI PASS"}</span></div>
        <h2>{pkg.name}</h2>
        {pkg.description && <p>{pkg.description}</p>}
        {speeds.length > 0 && <p className="plan-speed">Up to {speeds.join(" · ")}</p>}
        <div className="plan-price"><small>{pkg.currency}</small> {formatPrice(pkg.price)}<span> / {duration}</span></div>
        {checkoutAvailable
          ? <button type="button" className={featured ? "button button-gold full-button" : "button button-outline full-button"} onClick={() => setSelected(pkg)}>Buy with M-Pesa</button>
          // Without online checkout this opens the assisted (WhatsApp / desk) purchase page.
          : <Link className={featured ? "button button-gold full-button" : "button button-outline full-button"} href={`/payment?plan=${encodeURIComponent(pkg.name)}`}>Choose this pass</Link>}
      </article>;
    })}
  </div>
  {selected && <WifiCheckout key={selected.id} pkg={selected} device={device} durationLabel={formatDuration(selected.durationMinutes)} onClose={() => setSelected(null)} />}
  </>;
}
