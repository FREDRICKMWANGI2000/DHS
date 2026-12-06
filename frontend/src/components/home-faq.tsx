"use client";

import Image from "next/image";
import { useId, useRef, useState, type KeyboardEvent } from "react";
import { DSH_BRAND } from "@/lib/constants/theme";
import { FAQS } from "@/lib/faqs";
import { WhatsAppIcon } from "@/components/whatsapp-icon";

/**
 * FAQ as a question selector: the questions are a vertical tab list and one shared answer area shows the
 * selected answer. Every answer is rendered in the same grid cell, so the area always has the height of the
 * longest answer and switching questions never shifts the layout.
 */
export function HomeFaq() {
  const [active, setActive] = useState(0);
  const tabs = useRef<Array<HTMLButtonElement | null>>([]);
  const base = useId();

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    const last = FAQS.length - 1;
    const next = { ArrowDown: active + 1, ArrowRight: active + 1, ArrowUp: active - 1, ArrowLeft: active - 1, Home: 0, End: last }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const index = next < 0 ? last : next > last ? 0 : next;
    setActive(index);
    tabs.current[index]?.focus();
  }

  return (
    <div className="faqx">
      <div className="faqx-intro">
        <p className="faqx-eyebrow">Frequently asked questions</p>
        <h2 id="faq-title">Good <em>questions.</em><br />Clear <em>answers.</em></h2>
        <p className="faqx-lede">Everything you need to know about getting online and getting things done at DSH. If something isn’t covered here, just ask us.</p>
        <figure className="faqx-photo">
          <Image src="/service-internet.webp" alt="Customers working at computers and laptops in a cyber café" fill sizes="(max-width: 1000px) 100vw, 36vw" />
        </figure>
        <a className="faqx-contact" href={`https://wa.me/${DSH_BRAND.whatsappNumber}`} target="_blank" rel="noreferrer">
          <WhatsAppIcon size={16} /> Ask us on WhatsApp
        </a>
      </div>

      <div className="faqx-selector">
        <div className="faqx-questions" role="tablist" aria-orientation="vertical" aria-label="Questions">
          {FAQS.map((f, i) => (
            <button
              key={f.q}
              ref={(el) => { tabs.current[i] = el; }}
              id={`${base}-tab-${i}`}
              type="button"
              role="tab"
              aria-selected={active === i}
              aria-controls={`${base}-panel-${i}`}
              tabIndex={active === i ? 0 : -1}
              className="faqx-question"
              onClick={() => setActive(i)}
              onKeyDown={onKeyDown}
            >
              <span>{f.q}</span>
            </button>
          ))}
        </div>

        <div className="faqx-answer">
          {FAQS.map((f, i) => (
            <div
              key={f.q}
              id={`${base}-panel-${i}`}
              role="tabpanel"
              aria-labelledby={`${base}-tab-${i}`}
              className={`faqx-panel${active === i ? " is-active" : ""}`}
              inert={active !== i}
              tabIndex={active === i ? 0 : -1}
            >
              <p className="faqx-asked">{f.q}</p>
              <p className="faqx-text">{f.a}</p>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
