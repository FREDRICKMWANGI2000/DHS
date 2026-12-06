"use client";

import { useEffect, useRef, useState } from "react";

/**
 * Types `text` out, pauses, erases it and repeats. The layout never shifts (an invisible copy reserves
 * the space), screen readers get the whole sentence once, and reduced-motion visitors see static text.
 */
export function HeroTypewriter({ text, className = "" }: { text: string; className?: string }) {
  const DESCRIPTION = text;
  const textRef = useRef<HTMLParagraphElement>(null);
  const [typedText, setTypedText] = useState(DESCRIPTION);
  const [isAnimating, setIsAnimating] = useState(false);

  useEffect(() => {
    // Reduced motion: keep the full static description (the initial state).
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (reducedMotion.matches) return;

    const target = textRef.current;
    if (!target) return;

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setTypedText("");
          setIsAnimating(true);
          observer.disconnect();
        }
      },
      { threshold: 0.35 },
    );

    observer.observe(target);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!isAnimating) return;
    const CHARACTERS = Array.from(DESCRIPTION);

    let position = 0;
    let deleting = false;
    let timeoutId: number;

    const tick = () => {
      if (!deleting) {
        position = Math.min(position + 1, CHARACTERS.length);
        setTypedText(CHARACTERS.slice(0, position).join(""));

        if (position === CHARACTERS.length) {
          deleting = true;
          timeoutId = window.setTimeout(tick, 1800);
          return;
        }

        timeoutId = window.setTimeout(tick, 48);
        return;
      }

      position = Math.max(position - 1, 0);
      setTypedText(CHARACTERS.slice(0, position).join(""));

      if (position === 0) {
        deleting = false;
        timeoutId = window.setTimeout(tick, 500);
        return;
      }

      timeoutId = window.setTimeout(tick, 25);
    };

    timeoutId = window.setTimeout(tick, 250);

    return () => window.clearTimeout(timeoutId);
  }, [isAnimating, DESCRIPTION]);

  return (
    <p
      ref={textRef}
      className={`hero-typewriter ${className}`.trim()}
    >
      <span className="sr-only">{DESCRIPTION}</span>
      <span className="typewriter-reserve" aria-hidden="true">
        {DESCRIPTION}
      </span>
      <span className="typewriter-output" aria-hidden="true">
        {typedText}
        {isAnimating && <span className="typewriter-cursor" />}
      </span>
    </p>
  );
}
