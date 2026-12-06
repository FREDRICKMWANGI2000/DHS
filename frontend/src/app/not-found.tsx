import Link from "next/link";
import { Eyebrow, Frame } from "@/components/customer-flow";

export default function NotFound() {
  return (
    <Frame>
      <section className="dash-shell">
        <Eyebrow>404 · PAGE NOT FOUND</Eyebrow>
        <h1>This page <em>isn’t here.</em></h1>
        <p className="dash-lead">The link may be old or mistyped. Try one of these instead.</p>
        <div className="hp-actions">
          <Link href="/" className="hp-btn hp-btn-primary">Go home</Link>
          <Link href="/connect" className="hp-btn hp-btn-secondary">Wi-Fi packages</Link>
        </div>
      </section>
    </Frame>
  );
}
