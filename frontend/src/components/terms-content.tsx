import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import type { ReactNode } from "react";

/**
 * Digital Services Hub — Terms of Service.
 *
 * Every statement here must match behaviour the application actually implements or the business has
 * actually decided. Policies that have not been decided (refund amounts, cancellation windows, data
 * retention, a registered business name/address) are deliberately NOT stated as fact. Update the
 * date below whenever the text changes, and have the final wording reviewed by a Kenyan advocate.
 */
export const TERMS_LAST_UPDATED = "4 December 2026";

type Section = { title: string; body: ReactNode };

function sections(contactHref: string): Section[] {
  const contact = <a href={contactHref} target="_blank" rel="noreferrer">contact our team on WhatsApp</a>;
  return [
    {
      title: "Introduction and acceptance",
      body: <>
        <p>These Terms of Service (“Terms”) govern your use of Digital Services Hub (“DSH”, “we”, “us”), including this website, your DSH account, our Wi-Fi network and the digital services we offer.</p>
        <p>By creating an account, buying a Wi-Fi pass, requesting a service or otherwise using DSH, you agree to these Terms. If you do not agree, please do not use DSH.</p>
      </>,
    },
    {
      title: "Our services",
      body: <>
        <p>DSH provides:</p>
        <ul>
          <li><b>Wi-Fi access</b> through time-based passes (see <Link href="/connect">Wi-Fi passes</Link>).</li>
          <li><b>Digital and cyber services</b> such as CV and cover letter writing, job applications, typing, document formatting, PDF services, printing, scanning, passport photos, cyber café and internet access (see <Link href="/services">Services</Link>).</li>
          <li><b>Free online tools</b> for everyday files (see <Link href="/tools">Tools</Link>). Some tools run entirely in your browser; others are still being built.</li>
        </ul>
        <p>We may add, change or withdraw services from time to time. The services and prices shown on our website at the time you order are the ones that apply to that order.</p>
      </>,
    },
    {
      title: "Your account and its security",
      body: <>
        <p>Some features require a DSH account. You must keep your password confidential and must not share your account. Passwords must be at least 12 characters long.</p>
        <p>You are responsible for activity that happens under your account. If you think someone else has accessed it, reset your password straight away using <Link href="/forgot-password">account recovery</Link> and {contact}. Resetting your password signs your account out on all devices.</p>
      </>,
    },
    {
      title: "Accurate information",
      body: <>
        <p>You agree to give us accurate, current and complete information, including your name, email address and mobile number, and to keep it up to date. We may ask you to verify your email address or phone number.</p>
        <p>We are not responsible for delays or errors caused by incorrect information you provide, for example a wrong M-Pesa number or misspelt details in a document you ask us to prepare.</p>
      </>,
    },
    {
      title: "Wi-Fi passes and acceptable network use",
      body: <>
        <p>Each Wi-Fi pass gives access for the duration shown when you buy it. A pass is activated once payment is confirmed. Time is counted from activation, and unused time does not carry over unless we tell you otherwise.</p>
        <p>When using the DSH network you must not:</p>
        <ul>
          <li>break any law of Kenya, including the Computer Misuse and Cybercrimes Act;</li>
          <li>access, attack, scan or interfere with other users, devices or networks;</li>
          <li>distribute malware, spam or unlawful, abusive or infringing material;</li>
          <li>resell or share your pass, or try to bypass our payment or access controls;</li>
          <li>use the network in a way that unreasonably degrades it for other customers.</li>
        </ul>
        <p>Speeds are not guaranteed and can vary with the number of users, your device and conditions outside our control.</p>
      </>,
    },
    {
      title: "Digital, cyber and document services",
      body: <>
        <p>When you request a service, our team prepares the work based on the instructions and materials you give us. Please check finished work carefully before you use or submit it. You remain responsible for the content of documents submitted in your name, such as job applications and CVs.</p>
        <p>We help you prepare and submit applications, but we cannot guarantee any outcome — for example, that an application will be accepted or that you will be offered a job.</p>
      </>,
    },
    {
      title: "Prices and payment",
      body: <>
        <p>Prices are shown in Kenya Shillings (KES) on our website, together with how they are charged (for example per page, per hour or per set). The price of an order is fixed at the price shown when you place it; later price changes do not affect orders already placed.</p>
        <p>You agree to pay the full price for the services and passes you order. We may not start a service, or may not activate a pass, until payment is confirmed.</p>
      </>,
    },
    {
      title: "M-Pesa payments and confirmation",
      body: <>
        <p>We accept payment through M-Pesa. When you pay online, we send a payment request (STK push) to the number you enter, and you approve it on your phone with your M-Pesa PIN. Never share your M-Pesa PIN with anyone, including DSH staff.</p>
        <p>A payment counts as complete only once we receive confirmation from M-Pesa. If you are charged but your pass or order is not updated, {contact} with your M-Pesa confirmation message so we can investigate. M-Pesa is operated by Safaricom, and its own terms apply to your M-Pesa account.</p>
      </>,
    },
    {
      title: "Availability and interruptions",
      body: <>
        <p>We work to keep DSH available, but the website, Wi-Fi network and services may sometimes be interrupted — for example by power outages, internet provider faults, maintenance or events outside our control. We do not guarantee uninterrupted or error-free service.</p>
      </>,
    },
    {
      title: "Your responsibilities and prohibited activities",
      body: <>
        <p>You agree not to:</p>
        <ul>
          <li>use DSH for fraud, impersonation or any unlawful purpose;</li>
          <li>ask us to prepare false, forged or misleading documents;</li>
          <li>access another person’s account, orders or files, or attempt to;</li>
          <li>probe, overload or attack our website, systems or network;</li>
          <li>harass or abuse our staff or other customers.</li>
        </ul>
      </>,
    },
    {
      title: "Documents and content you provide",
      body: <>
        <p>You may upload or share documents, photos and other material so that we can provide a service. You confirm that you have the right to share that material and that it does not break any law or anyone else’s rights.</p>
        <p>You keep ownership of your content. You allow DSH to use it only as needed to provide the service you requested. Files attached to an order can be seen by you, by staff assigned to your order and by our administrators. Do not send us documents you do not need us to see.</p>
      </>,
    },
    {
      title: "Intellectual property",
      body: <>
        <p>The DSH name, logo, website design and our own content belong to DSH and may not be copied or used without our permission. Work we prepare for you, such as a CV or formatted document, is provided for your own personal use.</p>
      </>,
    },
    {
      title: "Cancellations, refunds and disputes",
      body: <>
        <p>If you want to cancel an order, or believe you were charged incorrectly or a service was not delivered as agreed, {contact} as soon as possible with your order details and M-Pesa confirmation. We will review each request and reply with the outcome.</p>
        <p>Nothing in these Terms limits any right you have under Kenyan consumer protection law.</p>
      </>,
    },
    {
      title: "Limitation of liability",
      body: <>
        <p>To the extent permitted by law, DSH is not liable for indirect or consequential loss, such as lost opportunities, lost income or lost data, arising from your use of DSH, from interruptions to the network or website, or from documents you submit after reviewing them.</p>
        <p>Where we are found liable, our liability for any claim is limited to the amount you paid for the specific pass or service the claim relates to. Nothing in these Terms excludes liability that cannot be excluded under Kenyan law, including liability for fraud or for death or personal injury caused by negligence.</p>
      </>,
    },
    {
      title: "Suspension and termination",
      body: <>
        <p>We may suspend or disable an account, or refuse service, if we reasonably believe it is being used in breach of these Terms, for fraud or abuse, or in a way that puts other customers, our staff or our systems at risk. Where appropriate, we will tell you why.</p>
        <p>If you want to close your account, {contact}.</p>
      </>,
    },
    {
      title: "Changes to these Terms",
      body: <>
        <p>We may update these Terms from time to time. The date at the top of this page shows when they last changed. Changes apply from that date and do not affect orders placed before it. Continuing to use DSH after a change means you accept the updated Terms.</p>
      </>,
    },
    {
      title: "Contact and support",
      body: <>
        <p>For help, questions about these Terms, payment issues or complaints, {contact}. These Terms are governed by the laws of Kenya.</p>
      </>,
    },
  ];
}

export function TermsContent({ contactHref }: { contactHref: string }) {
  const items = sections(contactHref);
  return (
    <article className="terms-page">
      <header className="terms-header">
        <div className="eyebrow"><span />TERMS OF SERVICE</div>
        <h1>Terms of <em>Service.</em></h1>
        <p className="terms-updated">Last updated: {TERMS_LAST_UPDATED}</p>
        <p>Please read these Terms carefully. They explain what you can expect from DSH and what we expect from you when you use our Wi-Fi, digital services and website.</p>
      </header>
      <nav className="terms-toc" aria-label="Sections">
        <ol>{items.map((item, i) => <li key={item.title}><a href={`#section-${i + 1}`}>{item.title}</a></li>)}</ol>
      </nav>
      <ol className="terms-sections">
        {items.map((item, i) => (
          <li key={item.title} id={`section-${i + 1}`}>
            <h2><span>{i + 1}.</span> {item.title}</h2>
            {item.body}
          </li>
        ))}
      </ol>
      <footer className="terms-footer">
        <a className="button button-gold" href={contactHref} target="_blank" rel="noreferrer">Talk to us on WhatsApp</a>
        <Link href="/" className="back-link"><ArrowLeft size={14} aria-hidden="true" /> Back home</Link>
      </footer>
    </article>
  );
}
