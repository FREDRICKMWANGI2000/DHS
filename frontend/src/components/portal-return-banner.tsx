"use client";

import Link from "next/link";
import { ArrowLeft, Wifi } from "lucide-react";
import { usePortalDevice } from "@/lib/portal";

/**
 * Shown on DSH website pages opened from the captive portal (same tab), so the customer can get back
 * to their Wi-Fi checkout. Their pending purchase is kept by the backend cookie and this tab's storage.
 */
export function PortalReturnBanner() {
  if (!usePortalDevice()) return null;
  return <div className="portal-return-banner" role="region" aria-label="Wi-Fi checkout">
    <Wifi size={15} aria-hidden="true" />
    <p>You&apos;re browsing DSH from the Wi-Fi login page.</p>
    <Link href="/hotspot"><ArrowLeft size={14} aria-hidden="true" /> Back to Wi-Fi checkout</Link>
  </div>;
}
