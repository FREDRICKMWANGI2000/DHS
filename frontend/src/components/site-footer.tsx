"use client";

import Link from "next/link";
import { useSyncExternalStore } from "react";
import { ArrowUp, MapPin } from "lucide-react";
import { DSH_BRAND } from "@/lib/constants/theme";
import { BrandLogo } from "@/components/brand-logo";
import { WhatsAppIcon } from "@/components/whatsapp-icon";

const BUILD_YEAR = Number(process.env.NEXT_PUBLIC_BUILD_YEAR) || 2026;

/** The visitor's current year. Prerendered HTML carries the build year; the browser's clock takes over on hydration. */
function CurrentYear() {
  const year = useSyncExternalStore(() => () => {}, () => new Date().getFullYear(), () => BUILD_YEAR);
  return <>{year}</>;
}

const serviceLinks = [
  { label: "Wi-Fi access", href: "/connect" },
  { label: "Career & study", href: `/services?category=${encodeURIComponent("Career & study")}` },
  { label: "Documents & design", href: `/services?category=${encodeURIComponent("Documents & design")}` },
  { label: "Print & photo", href: `/services?category=${encodeURIComponent("Print & photo")}` },
  { label: "eCitizen & online services", href: `/services?category=${encodeURIComponent("Internet & online")}` },
  { label: "Free online tools", href: "/tools" },
];

const quickLinks = [
  { label: "Home", href: "/" },
  { label: "Wi-Fi", href: "/connect" },
  { label: "Services", href: "/services" },
  { label: "FAQ", href: "/#faq" },
  { label: "My Account", href: "/account" },
  { label: "Contact", href: "#contact" },
];

export function SiteFooter() {
  const whatsapp = `https://wa.me/${DSH_BRAND.whatsappNumber}`;
  return (
    <footer className="dsh-footer">
      <div className="dsh-footer-grid">
        <div className="dsh-footer-brand">
          <Link href="/" className="brand"><BrandLogo /><span><b>DSH</b><small>DIGITAL SERVICES HUB</small></span></Link>
          <p>Wi-Fi access and everyday digital services in one place: CVs and applications, printing, documents, eCitizen help and free file tools.</p>
        </div>
        <nav aria-labelledby="footer-services">
          <h2 id="footer-services">Our Services</h2>
          <ul>{serviceLinks.map((link) => <li key={link.label}><Link href={link.href}>{link.label}</Link></li>)}</ul>
        </nav>
        <nav aria-labelledby="footer-quick">
          <h2 id="footer-quick">Quick Links</h2>
          <ul>{quickLinks.map((link) => <li key={link.label}><Link href={link.href}>{link.label}</Link></li>)}</ul>
        </nav>
        <div id="contact" className="dsh-footer-contact">
          <h2>Contact Us</h2>
          <ul>
            <li><a href={whatsapp} target="_blank" rel="noreferrer"><WhatsAppIcon size={16} /> WhatsApp {DSH_BRAND.whatsappDisplay}</a></li>
            <li><MapPin size={16} aria-hidden="true" /> {DSH_BRAND.location}</li>
          </ul>
        </div>
      </div>
      <div className="dsh-footer-legal">
        <Link href="/terms">Terms of Service</Link>
      </div>
      <div className="dsh-footer-bottom">
        <p>© <CurrentYear /> {DSH_BRAND.name}. All rights reserved.</p>
        <a href="#top" className="dsh-back-to-top" aria-label="Back to top"><ArrowUp size={18} aria-hidden="true" /></a>
      </div>
    </footer>
  );
}
