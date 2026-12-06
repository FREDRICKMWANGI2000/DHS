"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Menu, X } from "lucide-react";
import { BrandLogo } from "@/components/brand-logo";
import { useSession } from "@/lib/session";

const links = [
  { label: "Home", href: "/", current: true },
  { label: "Wi-Fi", href: "/connect" },
  { label: "Services", href: "/services" },
  { label: "Tools", href: "/tools" },
  { label: "FAQ", href: "#faq" },
  { label: "Contact", href: "#contact" },
];

function NavigationLinks({ onNavigate }: { onNavigate?: () => void }) {
  return <>
    {links.map(({ label, href, current }) => <Link
      key={label}
      href={href}
      className={current ? "nav-current" : undefined}
      aria-current={current ? "page" : undefined}
      onClick={onNavigate}
    >{label}</Link>)}
  </>;
}

export function SiteNavbar() {
  const [menuOpen, setMenuOpen] = useState(false);
  const session = useSession();
  const signedIn = session.status === "signed-in";

  useEffect(() => {
    if (!menuOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [menuOpen]);

  return <header className="site-header landing-header">
    <Link href="/" className="brand"><BrandLogo /><span><b>DSH</b><small>DIGITAL SERVICES HUB</small></span></Link>
    <nav className="landing-nav" aria-label="Main navigation"><NavigationLinks /></nav>
    <div className="header-actions">
      <Link className="nav-signin" href={signedIn ? "/account" : "/login"}>{signedIn ? "My account" : "Sign in"}</Link>
      <Link className="nav-primary" href="/connect">Get Wi-Fi</Link>
    </div>
    <button
      className="mobile-nav-trigger"
      type="button"
      aria-expanded={menuOpen}
      aria-controls="mobile-navigation"
      aria-label={menuOpen ? "Close menu" : "Open menu"}
      onClick={() => setMenuOpen((open) => !open)}
    >
      {menuOpen ? <X size={18} aria-hidden="true" /> : <Menu size={18} aria-hidden="true" />}
      <span aria-hidden="true">{menuOpen ? "Close" : "Menu"}</span>
    </button>
    <nav id="mobile-navigation" className={`mobile-nav-drawer${menuOpen ? " is-open" : ""}`} aria-label="Mobile navigation" hidden={!menuOpen}>
      <NavigationLinks onNavigate={() => setMenuOpen(false)} />
      <Link href={signedIn ? "/account" : "/login"} onClick={() => setMenuOpen(false)}>{signedIn ? "My account" : "Sign in"}</Link>
    </nav>
  </header>;
}
