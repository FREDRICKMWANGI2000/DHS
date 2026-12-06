"use client";

import Link from "next/link";
import Image from "next/image";
import { useEffect, useState, type FormEvent, type ReactNode, Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft, BookOpen, Eye, EyeOff, Mail, Phone, UserRound, BriefcaseBusiness, Camera,  Copy, FilePenLine, FileText, Files, Globe2, GraduationCap, Image as ImageIcon, Keyboard, Landmark, LockKeyhole, Palette, PenLine, Printer, QrCode, ScanLine, Search, Wifi, X } from "lucide-react";
import { API_BASE_URL, apiRequest } from "@/lib/api";
import { dashboardPathFor, safeNextPath, setSignedInUser, useSession, type SessionUser } from "@/lib/session";
import { plans } from "@/lib/wifi-plans";
import { ReceiptSkeleton, ReceiptView } from "@/components/receipt-view";
import { WhatsAppIcon } from "@/components/whatsapp-icon";
import { BrandLogo } from "@/components/brand-logo";
import { SiteFooter } from "@/components/site-footer";
import { ImageToPdfTool } from "@/components/image-to-pdf-tool";
import { TermsContent } from "@/components/terms-content";
import { ToolRenderer } from "@/components/tools/tool-renderer";
import { DSH_TOOLS, mixedToolOrder, TOOL_CATEGORIES, toolHref } from "@/lib/tools/catalog";
import { CaseConverterTool, PercentageConverterTool } from "@/components/text-utility-tools";


function Brand() {
  return <Link href="/" className="brand"><BrandLogo /><span><b>DSH</b><small>CONNECT · CREATE · GET THINGS DONE</small></span></Link>;
}

function Header({ active = "" }: { active?: string }) {
  const session = useSession();
  const signedIn = session.status === "signed-in";
  return <header className="site-header"><Brand /><nav aria-label="Main navigation"><Link className={active === "connect" ? "nav-active" : ""} href="/connect">Wi-Fi</Link><Link className={active === "services" ? "nav-active" : ""} href="/services">Services</Link><Link className={active === "tools" ? "nav-active" : ""} href="/tools">Tools</Link><Link className="nav-account" href={signedIn ? "/account" : "/login"}>{signedIn ? "My account" : "Sign in"}</Link></nav></header>;
}


export function Frame({ children, active }: { children: ReactNode; active?: string }) {
  return <div className="flow-page" id="top"><Header active={active} /><main className="flow-main">{children}</main><SiteFooter /></div>;
}

export function Eyebrow({ children }: { children: ReactNode }) { return <div className="eyebrow"><span />{children}</div>; }

function AuthForm({ mode }: { mode: "login" | "register" }) {
  const router = useRouter();
  const session = useSession();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const register = mode === "register";

  // Already signed in (e.g. back button after login): skip the form.
  useEffect(() => {
    if (session.status === "signed-in" && !busy) router.replace(safeNextPath(new URLSearchParams(window.location.search).get("next")) ?? dashboardPathFor(session.user.role));
  }, [session, busy, router]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError("");
    const form = new FormData(event.currentTarget);
    const fields = Object.fromEntries(form.entries()) as Record<string, string>;
    if (register && fields.password !== fields.confirmPassword) { setError("The two passwords don’t match."); return; }
    setBusy(true);
    try {
      const payload = register
        ? { firstName: fields.firstName, lastName: fields.lastName, email: fields.email, phoneNumber: fields.phoneNumber || undefined, password: fields.password }
        : { identifier: fields.identifier, password: fields.password };
      const { user } = await apiRequest<{ user: SessionUser }>(register ? "/auth/register" : "/auth/login", payload);
      setSignedInUser(user);
      // The role comes from the server's response, never from anything the browser chose.
      router.push(safeNextPath(new URLSearchParams(window.location.search).get("next")) ?? dashboardPathFor(user.role));
    } catch (err) { setError(err instanceof Error ? err.message : "Could not connect. Please try again."); setBusy(false); }
  }
  return <Frame><section className={`auth-stage ${register ? "is-register" : "is-login"}`}>
    <div className="auth-panel">
      <div className="auth-welcome-wrap" aria-hidden="true"><div className="auth-welcome">
        <h2>{register ? "WELCOME" : "WELCOME BACK"}<em>!</em></h2>
        <p>{register ? "Create your free DSH account to keep track of your Wi-Fi access." : "Sign in to check your Wi-Fi access and manage your account."}</p>
      </div></div>
      <div className="auth-form">
        <h1>{register ? "Register" : "Sign in"}</h1>
        <form onSubmit={submit} className="auth-fields">
          {register && <div className="auth-row">
            <AuthField label="First name" icon={<UserRound size={16} />}><input name="firstName" autoComplete="given-name" required /></AuthField>
            <AuthField label="Last name" icon={<UserRound size={16} />}><input name="lastName" autoComplete="family-name" required /></AuthField>
          </div>}
          <AuthField label={register ? "Email" : "Email or mobile number"} icon={register ? <Mail size={16} /> : <UserRound size={16} />}><input name={register ? "email" : "identifier"} type={register ? "email" : "text"} autoComplete={register ? "email" : "username"} required /></AuthField>
          {register && <AuthField label="Mobile number (optional)" icon={<Phone size={16} />}><input name="phoneNumber" type="tel" autoComplete="tel" placeholder="+254 7XX XXX XXX" pattern="^(\+?254|0)[17][0-9]{8}$" title="A Kenyan mobile number, e.g. 0712 345 678 or +254 712 345 678" /></AuthField>}
          <PasswordField register={register} />
          {register && <AuthField label="Confirm password" icon={<LockKeyhole size={16} />}><input name="confirmPassword" type="password" autoComplete="new-password" required minLength={12} /></AuthField>}
          {!register && <Link className="auth-forgot" href="/forgot-password">Forgot password?</Link>}
          {error && <p className="auth-error" role="alert">{error}</p>}
          <button className="auth-submit" disabled={busy}>{busy ? "Please wait…" : register ? "Register" : "Sign in"}</button>
        </form>
        <p className="auth-switch">{register ? "Already have an account?" : "New around here?"} <Link href={register ? "/login" : "/register"}>{register ? "Sign in" : "Create an account"}</Link></p>
        <p className="auth-secure"><LockKeyhole size={13} aria-hidden="true" /> Your connection is private and encrypted</p>
      </div>
    </div>
  </section></Frame>;
}

/** Underline-style field: visible label, input, and a decorative icon on the right. */
function AuthField({ label, icon, children, action }: { label: string; icon?: ReactNode; children: ReactNode; action?: ReactNode }) {
  return <label className="auth-field"><span>{label}</span><div>{children}{action ?? <i aria-hidden="true">{icon}</i>}</div></label>;
}

function PasswordField({ register }: { register: boolean }) {
  const [visible, setVisible] = useState(false);
  return <AuthField label="Password" action={<button type="button" className="auth-reveal" onClick={() => setVisible((v) => !v)} aria-label={visible ? "Hide password" : "Show password"} aria-pressed={visible}>{visible ? <EyeOff size={16} /> : <Eye size={16} />}</button>}>
    <input name="password" type={visible ? "text" : "password"} placeholder={register ? "At least 12 characters" : undefined} autoComplete={register ? "new-password" : "current-password"} required minLength={register ? 12 : 1} />
  </AuthField>;
}

export function LoginPage() { return <AuthForm mode="login" />; }
export function RegisterPage() { return <AuthForm mode="register" />; }

export function ConnectPage() {
  return <Frame active="connect"><section className="section-heading"><Eyebrow>DSH HIGH-SPEED WI-FI</Eyebrow><h1>Your next hour<br />starts <em>right here.</em></h1><p>Pick a pass that suits your day. Fast, reliable internet is just a few taps away.</p></section><div className="plan-grid">{plans.map((plan, i) => <article className={`plan-card ${plan.featured ? "plan-featured" : ""}`} key={plan.name}><div className="plan-number">0{i + 1} <span>{plan.featured ? "MOST POPULAR" : "WI-FI PASS"}</span></div><h2>{plan.name}</h2><p>{plan.detail}</p><div className="plan-price"><small>KES</small> {plan.price}<span> / {plan.duration}</span></div><Link className={plan.featured ? "button button-gold full-button" : "button button-outline full-button"} href={`/payment?plan=${encodeURIComponent(plan.name)}`}>Choose this pass</Link></article>)}</div><div className="wifi-footnote"><Wifi size={17} aria-hidden="true" /><p><b>How to buy:</b> choose a pass and our team will help you pay and get connected. Online M-Pesa checkout is coming soon. <Link href="/portal">Check my Wi-Fi access</Link></p></div></Frame>;
}

type CatalogService = {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  price: string;
  currency: string;
  pricingUnit: "FIXED" | "PER_PAGE" | "PER_HOUR" | "PER_SESSION" | "PER_SET";
};

/** Card presentation per catalog slug: category filter, a photo used by no other service, and an icon. */
const servicePresentation: Record<string, { category: string; image: string; icon: typeof Files }> = {
  "cv-resume": { category: "Career & study", image: "/service-career.webp", icon: Files },
  "job-applications": { category: "Career & study", image: "/service-job-applications.webp", icon: BriefcaseBusiness },
  "cover-letters": { category: "Career & study", image: "/service-cover-letters.webp", icon: PenLine },
  "student-applications": { category: "Career & study", image: "/service-student-applications.webp", icon: GraduationCap },
  typing: { category: "Documents & design", image: "/service-documents.webp", icon: Keyboard },
  "document-formatting": { category: "Documents & design", image: "/service-formatting.webp", icon: FileText },
  "pdf-services": { category: "Documents & design", image: "/service-pdf.webp", icon: FilePenLine },
  "graphic-design": { category: "Documents & design", image: "/service-graphic-design.webp", icon: Palette },
  printing: { category: "Print & photo", image: "/service-printing.webp", icon: Printer },
  photocopying: { category: "Print & photo", image: "/service-photocopying.webp", icon: Copy },
  scanning: { category: "Print & photo", image: "/service-scanner.webp", icon: ScanLine },
  "binding-lamination": { category: "Print & photo", image: "/service-binding.webp", icon: BookOpen },
  "passport-photos": { category: "Print & photo", image: "/service-passport-photos.webp", icon: Camera },
  "cyber-cafe": { category: "Internet & online", image: "/service-internet.webp", icon: Wifi },
  "internet-access": { category: "Internet & online", image: "/service-internet-access.webp", icon: Globe2 },
  "ecitizen-kra": { category: "Internet & online", image: "/service-ecitizen.webp", icon: Landmark },
};

const pricingLabels: Record<CatalogService["pricingUnit"], string> = {
  FIXED: "fixed price",
  PER_PAGE: "per page",
  PER_HOUR: "per hour",
  PER_SESSION: "per session",
  PER_SET: "per set",
};

const whatsappNumber = "254794400999";

function serviceWhatsAppLink(service: CatalogService) {
  const message = `Hi DSH, I’d like help with ${service.name}.`;
  return `https://wa.me/${whatsappNumber}?text=${encodeURIComponent(message)}`;
}

export function ServicesPage() {
  return <Suspense fallback={<Frame active="services"><p className="dash-loading" role="status">Loading services…</p></Frame>}><ServicesCatalog /></Suspense>;
}

function ServicesCatalog() {
  const searchParams = useSearchParams();
  const [catalog, setCatalog] = useState<CatalogService[]>([]);
  const [catalogState, setCatalogState] = useState<"loading" | "ready" | "error">("loading");
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("All services");

  useEffect(() => {
    let current = true;
    fetch(`${API_BASE_URL}/services`, { credentials: "include", cache: "no-store" })
      .then(async (response) => {
        const payload = await response.json();
        if (!response.ok) throw new Error("Could not load the service catalog.");
        return payload.data?.services as CatalogService[];
      })
      .then((services) => {
        if (current) { setCatalog(Array.isArray(services) ? services : []); setCatalogState("ready"); }
      })
      .catch(() => { if (current) setCatalogState("error"); });
    return () => { current = false; };
  }, []);

  // Apply ?service= / ?category= deep links whenever the URL changes, not only on first mount: Next keeps
  // this page mounted between visits, so a tile clicked on the homepage must still update the filter.
  const linkKey = catalogState === "ready" ? searchParams.toString() : null;
  const [appliedLinkKey, setAppliedLinkKey] = useState<string | null>(null);
  if (linkKey !== null && linkKey !== appliedLinkKey) {
    setAppliedLinkKey(linkKey);
    const requestedService = catalog.find((service) => service.slug === searchParams.get("service"));
    const requestedCategory = searchParams.get("category");
    setQuery(requestedService ? requestedService.name : "");
    // Only accept a category that actually exists in the catalog.
    setCategory(requestedCategory && catalog.some((service) => servicePresentation[service.slug]?.category === requestedCategory) ? requestedCategory : "All services");
  }

  const categories = ["All services", ...new Set(catalog.map((item) => servicePresentation[item.slug]?.category).filter((value): value is string => Boolean(value)))];
  // Group cards by category (in the order categories first appear) so related services sit together.
  const categoryRank = (service: CatalogService) => { const rank = categories.indexOf(servicePresentation[service.slug]?.category ?? ""); return rank < 0 ? categories.length : rank; };
  const filteredServices = [...catalog].sort((a, b) => categoryRank(a) - categoryRank(b)).filter((service) => {
    const presentation = servicePresentation[service.slug];
    const matchesCategory = category === "All services" || presentation?.category === category;
    const searchable = `${service.name} ${service.description ?? ""} ${service.slug} ${presentation?.category ?? ""}`.toLocaleLowerCase();
    return matchesCategory && searchable.includes(query.trim().toLocaleLowerCase());
  });

  return <Frame active="services">
    <section className="services-marketplace">
      <header className="services-marketplace-heading">
        <Eyebrow>HERE WHEN YOU NEED A HAND</Eyebrow>
        <h1>Explore Our <em>Services</em></h1>
        <p>Discover convenient digital, business and connectivity services designed to make your everyday tasks easier.</p>
        <div className="services-account-links"><span>Book help from your DSH account</span><Link href="/login?next=%2Fservices">Sign in</Link><i /> <Link href="/register?next=%2Fservices">Create account</Link></div>
      </header>

      <div className="services-controls">
        <label className="services-search"><Search size={19} aria-hidden="true" /><span className="visually-hidden">Search services</span><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search services…" type="search" />{query && <button type="button" onClick={() => setQuery("")} aria-label="Clear search"><X size={17} /></button>}</label>
        <div className="service-categories" aria-label="Filter services by category">
          {categories.map((item) => <button key={item} type="button" className={category === item ? "service-category is-active" : "service-category"} aria-pressed={category === item} onClick={() => setCategory(item)}>{item}</button>)}
        </div>
      </div>

      <div className="service-results-line"><span>{catalogState === "ready" ? `${filteredServices.length} ${filteredServices.length === 1 ? "service" : "services"}` : "Our services"}</span><span>Friendly local support, every step of the way</span></div>
      {catalogState === "loading" ? <div className="services-loading" role="status">Loading services…</div> : catalogState === "error" ? <div className="services-empty" role="alert"><h2>We couldn’t load the services.</h2><p>Please try again in a moment, or contact our team on WhatsApp.</p><a href={`https://wa.me/${whatsappNumber}?text=${encodeURIComponent("Hi DSH, could you help me explore your services?")}`}><WhatsAppIcon size={18} /> Talk to us on WhatsApp</a></div> : filteredServices.length ? <div className="services-market-grid">
        {filteredServices.map((service, index) => {
          const presentation = servicePresentation[service.slug] ?? { category: "Digital services", image: "/service-documents.webp", icon: ImageIcon };
          const Icon = presentation.icon;
          const amount = new Intl.NumberFormat("en-KE", { maximumFractionDigits: 2 }).format(Number(service.price));
          return <article className="service-market-card" key={service.id}>
            <div className="service-market-image">
              <Image src={presentation.image} alt="" fill sizes="(max-width: 700px) 100vw, (max-width: 1050px) 50vw, (max-width: 1600px) 33vw, 25vw" priority={index < 3} />
              <span className="service-category-label">{presentation.category}</span>
            </div>
            <div className="service-market-body">
              <span className="service-market-icon" aria-hidden="true"><Icon size={21} strokeWidth={1.8} /></span>
              <h2>{service.name}</h2>
              <p>{service.description || "Friendly, practical help from our local team."}</p>
              <div className="service-market-price"><small>From</small><strong>{service.currency} {amount}</strong><span>{pricingLabels[service.pricingUnit]}</span></div>
              <div className="service-market-actions">
                <Link className="service-market-book" href={`/login?next=${encodeURIComponent(`/services?service=${service.slug}`)}`}>Book online</Link>
                <a className="service-market-whatsapp" href={serviceWhatsAppLink(service)} target="_blank" rel="noreferrer" aria-label={`Ask about ${service.name} on WhatsApp`}><WhatsAppIcon size={17} /> WhatsApp</a>
              </div>
            </div>
          </article>;
        })}
      </div> : <div className="services-empty"><h2>No services match those filters.</h2><p>Try another search or show all services.</p><button type="button" onClick={() => { setQuery(""); setCategory("All services"); }}>Clear filters</button></div>}
      <div className="services-market-footer"><span>Need a little guidance?</span><p>Tell us what you’re working on. We’ll help you find the right service.</p><a href={`https://wa.me/${whatsappNumber}?text=${encodeURIComponent("Hi DSH, I’d like help finding the right service.")}`} target="_blank" rel="noreferrer"><WhatsAppIcon size={17} /> Chat with our team</a></div>
    </section>
  </Frame>;
}

const toolFilters = ["All", ...TOOL_CATEGORIES] as const;
const MIXED_TOOLS = mixedToolOrder();

export function ToolsPage() {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<(typeof toolFilters)[number]>("All");
  const needle = query.trim().toLocaleLowerCase();
  const filteredTools = MIXED_TOOLS.filter((tool) => (category === "All" || tool.category === category)
    && `${tool.name} ${tool.description} ${tool.category}`.toLocaleLowerCase().includes(needle));

  return <Frame active="tools">
    <section className="tools-marketplace">
      <header className="tools-heading"><Eyebrow>DSH TOOLKIT</Eyebrow><h1>Tools for your <em>everyday files.</em></h1><p>{DSH_TOOLS.length} free tools for PDFs, images and documents. Everything runs on your device, so your files stay private.</p></header>
      <div className="tools-discovery">
        <label className="tools-search"><Search size={18} aria-hidden="true" /><span className="visually-hidden">Search tools</span><input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search tools... e.g. PDF, image, converter" />{query && <button type="button" aria-label="Clear search" onClick={() => setQuery("")}><X size={17} /></button>}</label>
        <div className="tools-categories" aria-label="Filter tools by category">{toolFilters.map((item) => <button type="button" key={item} onClick={() => setCategory(item)} className={`tools-category ${category === item ? "is-active" : ""}`} aria-pressed={category === item}>{item === "All" ? <Files size={14} aria-hidden="true" /> : item === "PDF" ? <FileText size={14} aria-hidden="true" /> : item === "Image" ? <ImageIcon size={14} aria-hidden="true" /> : item === "Document" ? <FilePenLine size={14} aria-hidden="true" /> : <QrCode size={14} aria-hidden="true" />}{item}</button>)}</div>
      </div>
      <div className="tools-result-count" aria-live="polite">{filteredTools.length} {filteredTools.length === 1 ? "tool" : "tools"}</div>
      {filteredTools.length ? <div className="tools-grid">{filteredTools.map((tool) => {
        const Icon = tool.icon;
        return <Link key={tool.slug} href={toolHref(tool)} className={`tool-card tool-${tool.category.toLowerCase()} tool-card-ready`} aria-label={`Open ${tool.name}`}>
          <div className="tool-card-main"><span className="tool-icon"><Icon size={20} strokeWidth={2.5} aria-hidden="true" /></span><div className="tool-card-copy"><h2>{tool.name}</h2><p>{tool.description}</p></div></div><span className="tool-badge">{tool.category}</span>
        </Link>;
      })}</div> : <div className="tools-empty"><h2>No tools found</h2><p>Try a different search term or choose another category.</p><button type="button" onClick={() => { setQuery(""); setCategory("All"); }}>Clear filters</button></div>}
      <div className="tools-help"><span>Need help with a document?</span><p>Our team can take care of editing, typing and PDF tasks for you.</p><Link href="/services">Explore document services</Link></div>
    </section>
  </Frame>;
}

/** Frame for every kit-based tool page (/tools/[slug]). */
/** The e-receipt page (/r/[token]). The token is only known at request time, hence the Suspense boundary. */
export function ReceiptPageFrame() {
  return <Frame><Suspense fallback={<ReceiptSkeleton />}><ReceiptView /></Suspense></Frame>;
}

export function ToolPageFrame({ slug }: { slug: string }) {
  return <Frame active="tools"><ToolRenderer slug={slug} /></Frame>;
}

export function ImageToPdfPage() {
  return <Frame active="tools"><ImageToPdfTool /></Frame>;
}

export function PercentageConverterPage() {
  return <Frame active="tools"><PercentageConverterTool /></Frame>;
}

export function CaseConverterPage() {
  return <Frame active="tools"><CaseConverterTool /></Frame>;
}

export function ForgotPasswordPage() { const [message, setMessage] = useState(""); async function submit(event: FormEvent<HTMLFormElement>) { event.preventDefault(); const form = new FormData(event.currentTarget); try { const result = await apiRequest<{ message?: string }>("/auth/forgot-password", { identifier: form.get("identifier") }); setMessage(result.message || "If the account exists, recovery instructions will be sent shortly."); } catch (error) { setMessage(error instanceof Error ? error.message : "Please try again."); } } return <Frame><section className="simple-form"><Eyebrow>ACCOUNT RECOVERY</Eyebrow><h1>Let’s get you<br /><em>back in.</em></h1><p>Enter the email or phone number on your account and we’ll send recovery instructions.</p><form className="form-stack" onSubmit={submit}><label>Email or mobile number<input name="identifier" required placeholder="you@example.com or +254 7…" /></label>{message && <p className="form-hint" role="status">{message}</p>}<button className="button button-gold full-button">Send recovery instructions</button></form><Link href="/login" className="back-link"><ArrowLeft size={14} aria-hidden="true" /> Back to sign in</Link></section></Frame>; }

/** Reads the single-use token the backend puts in the URL fragment (`#token=...`), which never reaches the server logs. */
function readFragmentToken(): string | null {
  const token = new URLSearchParams(window.location.hash.slice(1)).get("token");
  return token && token.trim() ? token.trim() : null;
}

/** Drops the used token from the address bar and browser history entry. */
function clearFragmentToken() {
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
}

export function VerifyEmailPage() {
  const [state, setState] = useState<"idle" | "busy" | "done" | "error">("idle");
  const [message, setMessage] = useState("");
  async function verify() {
    const token = readFragmentToken();
    if (!token) { setState("error"); setMessage("This verification link is incomplete. Please open the full link from your email, or request a new one from your account."); return; }
    setState("busy"); setMessage("");
    try {
      const result = await apiRequest<{ message?: string }>("/auth/verify-email", { token });
      clearFragmentToken();
      setState("done"); setMessage(result.message || "Email address has been verified.");
    } catch (error) { setState("error"); setMessage(error instanceof Error ? error.message : "Please try again."); }
  }
  return <Frame><section className="simple-form"><Eyebrow>EMAIL VERIFICATION</Eyebrow><h1>Confirm your<br /><em>email address.</em></h1><p>One tap and your DSH account is verified.</p>
    {message && <p className={state === "error" ? "form-error" : "form-hint"} role={state === "error" ? "alert" : "status"}>{message}</p>}
    {state === "done" ? <Link className="button button-gold full-button" href="/account">Go to your account</Link> : <button type="button" className="button button-gold full-button" onClick={verify} disabled={state === "busy"}>{state === "busy" ? "Verifying…" : "Verify my email"}</button>}
    <Link href="/login" className="back-link"><ArrowLeft size={14} aria-hidden="true" /> Back to sign in</Link></section></Frame>;
}

export function ResetPasswordPage() {
  const [state, setState] = useState<"idle" | "busy" | "done" | "error">("idle");
  const [message, setMessage] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const newPassword = String(form.get("newPassword") ?? "");
    if (newPassword !== String(form.get("confirmPassword") ?? "")) { setState("error"); setMessage("The two passwords don’t match."); return; }
    const token = readFragmentToken();
    if (!token) { setState("error"); setMessage("This reset link is incomplete or has already been used. Please request a new one."); return; }
    setState("busy"); setMessage("");
    try {
      const result = await apiRequest<{ message?: string }>("/auth/reset-password", { token, newPassword });
      clearFragmentToken();
      setState("done"); setMessage(result.message || "Your password has been reset. Please sign in with your new password.");
    } catch (error) { setState("error"); setMessage(error instanceof Error ? error.message : "Please try again."); }
  }
  return <Frame><section className="simple-form"><Eyebrow>ACCOUNT RECOVERY</Eyebrow><h1>Choose a<br /><em>new password.</em></h1><p>Use at least 12 characters. You’ll be signed out everywhere once it’s changed.</p>
    {state === "done" ? <><p className="form-hint" role="status">{message}</p><Link className="button button-gold full-button" href="/login">Sign in</Link></> : <form className="form-stack" onSubmit={submit}>
      <label>New password<input name="newPassword" type="password" autoComplete="new-password" placeholder="At least 12 characters" minLength={12} required /></label>
      <label>Confirm new password<input name="confirmPassword" type="password" autoComplete="new-password" placeholder="Type it again" minLength={12} required /></label>
      {message && <p className="form-error" role="alert">{message}</p>}
      <button className="button button-gold full-button" disabled={state === "busy"}>{state === "busy" ? "Please wait…" : "Reset password"}</button>
    </form>}
    {state === "error" && <Link href="/forgot-password" className="forgot-link">Request a new reset link</Link>}
    <Link href="/login" className="back-link"><ArrowLeft size={14} aria-hidden="true" /> Back to sign in</Link></section></Frame>;
}

export function TermsPage() {
  return <Frame><TermsContent contactHref={`https://wa.me/${whatsappNumber}`} /></Frame>;
}
