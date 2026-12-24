import type { Metadata } from "next";
import { HotspotPortal } from "@/components/hotspot-portal";

export const metadata: Metadata = {
  title: "DSH Wi-Fi | Get connected",
  description: "Buy a DSH Wi-Fi pass with M-Pesa. No account needed.",
  robots: { index: false, follow: false },
};

export default function Page() {
  return <HotspotPortal />;
}
