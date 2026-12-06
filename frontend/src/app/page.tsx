import Link from "next/link";
import Image from "next/image";
import { ArrowRight, Check, Wifi } from "lucide-react";
import { DSH_BRAND } from "@/lib/constants/theme";
import { plans } from "@/lib/wifi-plans";
import { SiteNavbar } from "@/components/site-navbar";
import { SiteFooter } from "@/components/site-footer";
import { ScrollReveal } from "@/components/scroll-reveal";
import { HeroTypewriter } from "@/components/hero-typewriter";
import { HomeFaq } from "@/components/home-faq";
import { FAQ_JSON_LD } from "@/lib/faqs";
import { WhatsAppIcon } from "@/components/whatsapp-icon";

const whatsapp = `https://wa.me/${DSH_BRAND.whatsappNumber}`;

const popularServices = [
  { slug: "cv-resume", name: "CV & Resume", category: "Career & study", blurb: "A modern, ATS-ready CV that gets you noticed.", image: "/service-career.webp" },
  { slug: "printing", name: "Printing", category: "Print & photo", blurb: "Crisp prints of documents, forms and photos.", image: "/service-printing.webp" },
  { slug: "graphic-design", name: "Graphic Design", category: "Documents & design", blurb: "Posters, flyers and business cards that stand out.", image: "/service-graphic-design.webp" },
  { slug: "ecitizen-kra", name: "eCitizen & KRA", category: "Internet & online", blurb: "KRA PIN, iTax returns and eCitizen applications.", image: "/service-ecitizen.webp" },
];

// Describes how buying Wi-Fi works today. Online M-Pesa checkout and automatic activation are not
// integrated yet, so the payment step says the team helps; update this when the integration ships.
const wifiSteps = [
  { title: "Join the DSH Wi-Fi", text: "Connect your phone or laptop to the DSH network at our location." },
  { title: "Open the customer portal", text: "Go to the Wi-Fi page to see every package and its price." },
  { title: "Choose a package", text: `Time-based passes from KES ${Math.min(...plans.map((p) => p.price))} for ${plans[0].duration}.` },
  { title: "Pay with our team", text: "We help you pay and get connected. Online M-Pesa checkout is coming soon." },
  { title: "Track your access", text: "Sign in to your account to see your active pass and time remaining." },
];

const portalPreview = plans.slice(0, 3);


export default function Home() {
  return <div className="landing" id="top">
    <SiteNavbar />
    <ScrollReveal />
    <main>
      <section className="hp-hero" aria-labelledby="hero-title">
        <div className="hp-hero-copy">
          <h1 id="hero-title">Reliable <em>Wi-Fi</em> and digital services to move you <em>forward.</em></h1>
          <HeroTypewriter text="Get connected, write a CV that gets noticed, print and scan, and sort out eCitizen and KRA, with a friendly team ready to help." />
          <div className="hp-actions">
            <Link href="/connect" className="hp-btn hp-btn-primary">Get Wi-Fi access <ArrowRight size={18} aria-hidden="true" /></Link>
            <Link href="/services" className="hp-btn hp-btn-secondary">Explore services</Link>
          </div>
          <a className="hp-hero-whatsapp" href={whatsapp} target="_blank" rel="noreferrer"><WhatsAppIcon size={16} /> Or chat with us on WhatsApp</a>
        </div>
        <div className="hp-hero-media">
          <Image src="/dsh-hero.png" alt="A customer working on a laptop at DSH" fill priority sizes="(max-width: 900px) 100vw, 50vw" />
        </div>
      </section>

      <section className="hp-wifi" id="wifi" aria-labelledby="wifi-title">
        <div className="hp-wifi-intro" data-reveal>
          <p className="hp-kicker">Wi-Fi access &amp; captive portal</p>
          <h2 id="wifi-title">Get online in <em>minutes.</em></h2>
          <p className="hp-wifi-lead">Connect to reliable Wi-Fi, explore available packages, and manage your internet access through a simple customer portal.</p>
          <div className="hp-actions">
            <Link href="/connect" className="hp-btn hp-btn-primary">See Wi-Fi packages <ArrowRight size={18} aria-hidden="true" /></Link>
            <Link href="/account" className="hp-btn hp-btn-ghost">My account</Link>
          </div>
        </div>
        <ol className="hp-steps" data-reveal>
          {wifiSteps.map((step, i) => <li key={step.title}><span aria-hidden="true">{String(i + 1).padStart(2, "0")}</span><div><h3>{step.title}</h3><p>{step.text}</p></div></li>)}
        </ol>
        <figure className="hp-portal" data-reveal>
          <div className="hp-portal-screen" aria-hidden="true">
            <div className="hp-portal-bar"><Wifi size={14} /> DSH Wi-Fi</div>
            <p className="hp-portal-title">Choose a Wi-Fi package</p>
            <ul>{portalPreview.map((plan) => <li key={plan.name} className={plan.featured ? "is-selected" : undefined}><span><b>{plan.name}</b><small>{plan.duration}</small></span><strong>KES {plan.price}</strong>{plan.featured && <Check size={16} />}</li>)}</ul>
            <span className="hp-portal-button">Continue</span>
          </div>
          <figcaption>A preview of the DSH customer portal.</figcaption>
        </figure>
      </section>

      <section className="hp-section" aria-labelledby="services-title">
        <div className="hp-section-head" data-reveal>
          <div><p className="hp-kicker">Services</p><h2 id="services-title">What can we help with <em>today?</em></h2></div>
          <Link href="/services" className="hp-text-link">See all services <ArrowRight size={16} aria-hidden="true" /></Link>
        </div>
        <div className="hp-services" data-reveal>
          {popularServices.map((service) => <Link key={service.slug} href={`/services?service=${service.slug}`} className="hp-service">
            <span className="hp-service-image"><Image src={service.image} alt="" fill sizes="(max-width: 700px) 100vw, (max-width: 1100px) 50vw, 25vw" /></span>
            <small>{service.category}</small>
            <h3>{service.name}</h3>
            <p>{service.blurb}</p>
          </Link>)}
        </div>
      </section>

      <section className="hp-section hp-faq" id="faq" aria-labelledby="faq-title" data-reveal>
        <HomeFaq />
        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(FAQ_JSON_LD).replace(/</g, "\\u003c") }} />
      </section>

      <section className="hp-cta" aria-labelledby="cta-title">
        <h2 id="cta-title">Ready when <em>you are.</em></h2>
        <div className="hp-actions">
          <Link href="/connect" className="hp-btn hp-btn-primary">Get Wi-Fi access <ArrowRight size={18} aria-hidden="true" /></Link>
          <a href={whatsapp} target="_blank" rel="noreferrer" className="hp-btn hp-btn-ghost"><WhatsAppIcon size={17} /> Talk to us</a>
        </div>
      </section>
    </main>
    <SiteFooter />
  </div>;
}
