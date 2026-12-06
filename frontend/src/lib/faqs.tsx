import Link from "next/link";
import type { ReactNode } from "react";
import { DSH_BRAND } from "@/lib/constants/theme";
import { plans } from "@/lib/wifi-plans";

const whatsapp = `https://wa.me/${DSH_BRAND.whatsappNumber}`;
const cheapest = plans.reduce((a, b) => (b.price < a.price ? b : a));
const priciest = plans.reduce((a, b) => (b.price > a.price ? b : a));

// `plain` repeats the answer as text for the FAQ structured data. Answers must match how DSH works
// today: online M-Pesa checkout is not integrated yet, so no answer may say it is.
type Faq = { q: string; a: ReactNode; plain: string };

export const FAQS: Faq[] = [
  { q: "How do I connect to DSH Wi-Fi?",
    a: <>Join the DSH Wi-Fi network at our location, then pick a package on the <Link href="/connect">Wi-Fi page</Link>. Our team will get you connected.</>,
    plain: "Join the DSH Wi-Fi network at our location, then pick a package on the Wi-Fi page. Our team will get you connected." },
  { q: "Which Wi-Fi packages are available?",
    a: <>{plans.length} time-based passes, from KES {cheapest.price} for {cheapest.duration} to KES {priciest.price} for {priciest.duration}. Time starts when your pass is activated. <Link href="/connect">Compare packages</Link>.</>,
    plain: `${plans.length} time-based passes, from KES ${cheapest.price} for ${cheapest.duration} to KES ${priciest.price} for ${priciest.duration}. Time starts when your pass is activated.` },
  { q: "How do I pay for a Wi-Fi package?",
    a: <>Online M-Pesa checkout isn’t available yet. Our team will help you pay on <a href={whatsapp} target="_blank" rel="noreferrer">WhatsApp</a> or at the DSH desk. Never share your M-Pesa PIN with anyone.</>,
    plain: "Online M-Pesa checkout isn't available yet. Our team will help you pay on WhatsApp or at the DSH desk. Never share your M-Pesa PIN with anyone." },
  { q: "Do I need an account?",
    a: <>No. You can browse and buy without one. A free <Link href="/register">DSH account</Link> lets you see your active pass and time remaining.</>,
    plain: "No. You can browse and buy without one. A free DSH account lets you see your active pass and time remaining." },
  { q: "What digital services are available?",
    a: <>CVs and cover letters, job and student applications, typing, printing, scanning, passport photos, graphic design, and eCitizen and KRA help. <Link href="/services">See all services</Link>.</>,
    plain: "CVs and cover letters, job and student applications, typing, printing, scanning, passport photos, graphic design, and eCitizen and KRA help." },
  { q: "My payment succeeded, but I am not connected. What should I do?",
    a: <>Send your M-Pesa confirmation message to us on <a href={whatsapp} target="_blank" rel="noreferrer">WhatsApp</a> and our team will check it.</>,
    plain: "Send your M-Pesa confirmation message to us on WhatsApp and our team will check it." },
];

/** schema.org FAQPage data, so search engines can show these answers. */
export const FAQ_JSON_LD = {
  "@context": "https://schema.org",
  "@type": "FAQPage",
  mainEntity: FAQS.map((f) => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.plain } })),
};
