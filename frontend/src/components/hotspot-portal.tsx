"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowRight, CheckCircle2, Clock3, MonitorSmartphone, ShieldCheck, Smartphone, TriangleAlert } from "lucide-react";
import { apiRequest } from "@/lib/api";
import { dshWebsiteUrl, hasPortalParams, maskMac, readPortalParams, savePortalDevice, usePortalDevice } from "@/lib/portal";
import { Eyebrow, Frame } from "@/components/customer-flow";
import { WifiPackageGrid } from "@/components/wifi-packages";
import { WifiCheckout, type Purchase } from "@/components/wifi-checkout";

/** A purchase still worth showing straight away after a refresh or a return from the website. */
function stillInProgress(p: Purchase): boolean {
  if (p.payment.stage === "FAILED" || p.payment.stage === "CANCELLED") return false;
  return p.access.stage !== "ACTIVE" && p.access.stage !== "ENDED" && p.access.stage !== "FAILED";
}

/**
 * The captive portal landing page. MikroTik's HotSpot login page redirects here with the device's MAC
 * and IP; customers then buy a pass as guests, with no account and no internet access yet.
 */
export function HotspotPortal() {
  const router = useRouter();
  const device = usePortalDevice();
  const [recovered, setRecovered] = useState<Purchase | null>(null);
  const [showRecovered, setShowRecovered] = useState(false);
  const website = dshWebsiteUrl();

  useEffect(() => {
    // Read the router's redirect parameters once, remember them for this tab, then drop them from the
    // address bar so the MAC doesn't linger in history or get shared with the link.
    const params = new URLSearchParams(window.location.search);
    const fromUrl = readPortalParams(params);
    if (fromUrl) savePortalDevice(fromUrl);
    if (hasPortalParams(params)) router.replace("/hotspot", { scroll: false });

    // A guest purchase from this browser (HttpOnly cookie) survives refreshes and visits to the website.
    let cancelled = false;
    apiRequest<{ purchase: Purchase }>("/wifi/guest/purchase")
      .then(({ purchase }) => {
        if (cancelled) return;
        setRecovered(purchase);
        if (stillInProgress(purchase)) setShowRecovered(true);
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [router]);

  return <Frame active="hotspot">
    <section className="hotspot-hero">
      <Eyebrow>DSH WI-FI · GUEST CHECKOUT</Eyebrow>
      <h1>You&apos;re on <em>DSH Wi-Fi.</em><br />Let&apos;s get you online.</h1>
      <p>Choose a pass and pay with M-Pesa. No account needed: your phone number is only used for the payment prompt and receipt.</p>
      <ol className="hotspot-steps">
        <li><span>1</span><div><b>Pick a pass</b><small>Prices come straight from DSH.</small></div></li>
        <li><span>2</span><div><b>Approve on M-Pesa</b><small>On your phone, or someone else pays for you.</small></div></li>
        <li><span>3</span><div><b>We authorize this device</b><small>Access starts once the router confirms it.</small></div></li>
      </ol>
      {device && <p className="hotspot-device"><MonitorSmartphone size={16} aria-hidden="true" /><span>This device: <b>{maskMac(device.mac)}</b>. Only this device receives the pass you buy here.</span></p>}
      {device === null && <div className="hotspot-device hotspot-device-missing" role="status">
        <TriangleAlert size={16} aria-hidden="true" />
        <p><b>We couldn&apos;t identify this device.</b> Connect to the DSH Wi-Fi network and open any web page: the Wi-Fi login page brings you back here ready to buy. You can still browse the passes below.</p>
      </div>}
    </section>

    {recovered && <section className="hotspot-resume" aria-label="Your recent Wi-Fi purchase">
      <div>{stillInProgress(recovered) ? <Clock3 size={18} aria-hidden="true" /> : <CheckCircle2 size={18} aria-hidden="true" />}
        <p><b>Your purchase {recovered.reference}</b><span>{recovered.package.name} · {recovered.payment.message}</span></p></div>
      <button type="button" className="button button-outline" onClick={() => setShowRecovered(true)}>View status</button>
    </section>}

    <section className="hotspot-passes" id="passes" aria-labelledby="passes-title">
      <h2 id="passes-title">Choose your pass</h2>
      {device === undefined
        ? <p className="dash-loading" role="status">Preparing checkout…</p>
        : <WifiPackageGrid guestDevice={device} />}
    </section>

    <p className="hotspot-safety"><ShieldCheck size={16} aria-hidden="true" /> Test mode: payments use the M-Pesa sandbox and Wi-Fi activation is simulated. No real money moves and no real internet access is granted yet.</p>

    <section className="hotspot-explore" aria-labelledby="explore-title">
      <div>
        <Eyebrow>DIGITAL SERVICES HUB</Eyebrow>
        <h2 id="explore-title">Need more than Wi-Fi?</h2>
        <p>Explore the digital services available through Digital Services Hub.</p>
      </div>
      {website.external
        ? <a className="button button-outline" href={website.href}>Explore DSH Services <ArrowRight size={15} aria-hidden="true" /></a>
        : <Link className="button button-outline" href={website.href}>Explore DSH Services <ArrowRight size={15} aria-hidden="true" /></Link>}
    </section>

    <div className="hotspot-account">
      <Smartphone size={16} aria-hidden="true" />
      <p>Have a DSH account? <Link href="/login?next=/hotspot">Sign in</Link> or <Link href="/register">create one</Link> to keep your receipts together. It&apos;s optional.</p>
    </div>

    {showRecovered && recovered && <WifiCheckout initialPurchase={recovered} onClose={() => setShowRecovered(false)} />}
  </Frame>;
}
