"use client";

import { useState } from "react";
import Link from "next/link";
import { ArrowLeft, CaseSensitive, Copy, Percent, RotateCcw } from "lucide-react";

type PercentageMode = "percent-of" | "what-percent" | "change";

const percentageModes: { id: PercentageMode; label: string; firstLabel: string; secondLabel: string; firstPlaceholder: string; secondPlaceholder: string }[] = [
  { id: "percent-of", label: "Percent of a number", firstLabel: "Percentage", secondLabel: "Number", firstPlaceholder: "e.g. 15", secondPlaceholder: "e.g. 2400" },
  { id: "what-percent", label: "What percentage?", firstLabel: "Part", secondLabel: "Whole", firstPlaceholder: "e.g. 30", secondPlaceholder: "e.g. 150" },
  { id: "change", label: "Percentage change", firstLabel: "Original value", secondLabel: "New value", firstPlaceholder: "e.g. 80", secondPlaceholder: "e.g. 100" },
];

function displayNumber(value: number) {
  return new Intl.NumberFormat("en-KE", { maximumFractionDigits: 4 }).format(value);
}

export function PercentageConverterTool() {
  const [mode, setMode] = useState<PercentageMode>("percent-of");
  const [first, setFirst] = useState("");
  const [second, setSecond] = useState("");
  const selectedMode = percentageModes.find((item) => item.id === mode)!;
  const a = first.trim() ? Number(first) : NaN;
  const b = second.trim() ? Number(second) : NaN;
  let result: number | null = null;
  let resultSuffix = "";
  let resultPrefix = "";
  if (Number.isFinite(a) && Number.isFinite(b)) {
    if (mode === "percent-of") { result = a * b / 100; resultPrefix = "Result"; }
    if (mode === "what-percent" && b !== 0) { result = a / b * 100; resultSuffix = "%"; resultPrefix = "Percentage"; }
    if (mode === "change" && a !== 0) {
      const change = ((b - a) / Math.abs(a)) * 100;
      result = Math.abs(change);
      resultSuffix = "%";
      resultPrefix = change > 0 ? "Increase" : change < 0 ? "Decrease" : "Change";
    }
  }

  return <div className="simple-tool-page">
    <header className="utility-tool-heading"><span className="utility-tool-icon utility-icon-percent"><Percent size={23} aria-hidden="true" /></span><div><h1>Percentage Converter</h1><p>Work out percentages and compare values.</p></div><Link href="/tools" className="image-pdf-back"><ArrowLeft size={15} aria-hidden="true" /> All tools</Link></header>
    <section className="basic-tool-workspace">
      <div className="utility-mode-tabs" role="group" aria-label="Percentage calculation type">{percentageModes.map((item) => <button key={item.id} type="button" className={mode === item.id ? "is-active" : ""} aria-pressed={mode === item.id} onClick={() => setMode(item.id)}>{item.label}</button>)}</div>
      <div className="percentage-inputs"><label>{selectedMode.firstLabel}<input type="number" inputMode="decimal" step="any" value={first} onChange={(event) => setFirst(event.target.value)} placeholder={selectedMode.firstPlaceholder} /></label><span className="percentage-operator">{mode === "percent-of" ? "% of" : mode === "what-percent" ? "of" : "to"}</span><label>{selectedMode.secondLabel}<input type="number" inputMode="decimal" step="any" value={second} onChange={(event) => setSecond(event.target.value)} placeholder={selectedMode.secondPlaceholder} /></label></div>
      <div className="percentage-result" aria-live="polite"><span>{resultPrefix || "Your result"}</span><strong>{result === null ? "—" : `${displayNumber(result)}${resultSuffix}`}</strong>{mode === "percent-of" && result !== null && <small>{displayNumber(a)}% of {displayNumber(b)} is {displayNumber(result)}</small>}</div>
      <button className="utility-reset" type="button" onClick={() => { setFirst(""); setSecond(""); }}><RotateCcw size={15} aria-hidden="true" /> Clear values</button>
    </section>
  </div>;
}

type LetterCase = "uppercase" | "lowercase" | "titlecase" | "sentencecase";
const caseOptions: { id: LetterCase; label: string }[] = [
  { id: "uppercase", label: "UPPERCASE" },
  { id: "lowercase", label: "lowercase" },
  { id: "titlecase", label: "Title Case" },
  { id: "sentencecase", label: "Sentence case" },
];

function convertCase(text: string, mode: LetterCase) {
  if (mode === "uppercase") return text.toLocaleUpperCase();
  if (mode === "lowercase") return text.toLocaleLowerCase();
  if (mode === "titlecase") return text.toLocaleLowerCase().replace(/\b\p{L}/gu, (letter) => letter.toLocaleUpperCase());
  return text.toLocaleLowerCase().replace(/(^\s*\p{L}|[.!?]\s+\p{L})/gu, (letter) => letter.toLocaleUpperCase());
}

export function CaseConverterTool() {
  const [text, setText] = useState("");
  const [mode, setMode] = useState<LetterCase>("uppercase");
  const [copied, setCopied] = useState(false);
  const result = convertCase(text, mode);

  async function copyResult() {
    if (!result) return;
    try {
      await navigator.clipboard.writeText(result);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  }

  return <div className="simple-tool-page">
    <header className="utility-tool-heading"><span className="utility-tool-icon utility-icon-case"><CaseSensitive size={24} aria-hidden="true" /></span><div><h1>Case Converter</h1><p>Change your text to the case you need.</p></div><Link href="/tools" className="image-pdf-back"><ArrowLeft size={15} aria-hidden="true" /> All tools</Link></header>
    <section className="basic-tool-workspace case-tool-workspace">
      <div className="case-tool-tabs" role="group" aria-label="Choose text case">{caseOptions.map((option) => <button key={option.id} type="button" className={mode === option.id ? "is-active" : ""} aria-pressed={mode === option.id} onClick={() => setMode(option.id)}>{option.label}</button>)}</div>
      <label className="case-input-label">Your text<textarea value={text} onChange={(event) => setText(event.target.value)} placeholder="Type or paste your text here…" rows={6} /></label>
      <div className="case-output-heading"><span>Converted text</span><button type="button" onClick={copyResult} disabled={!result}><Copy size={15} aria-hidden="true" />{copied ? "Copied" : "Copy"}</button></div>
      <div className="case-output" aria-live="polite">{result || <span>Your converted text will appear here.</span>}</div>
      <div className="case-tool-footer"><span>{text.length} characters</span><button type="button" className="utility-reset" onClick={() => { setText(""); setCopied(false); }}><RotateCcw size={15} aria-hidden="true" /> Clear text</button></div>
    </section>
  </div>;
}
