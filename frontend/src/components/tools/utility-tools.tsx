"use client";

import { useEffect, useMemo, useState } from "react";
import { Download, RotateCcw } from "lucide-react";
import type { DshTool } from "@/lib/tools/catalog";
import { downloadBlob } from "@/lib/tools/files";
import { Field, Messages, Options, Segmented, ToolPage } from "./tool-kit";

function countText(text: string) {
  const trimmed = text.trim();
  if (!trimmed) return { words: 0, characters: 0, noSpaces: 0, sentences: 0, paragraphs: 0, readingMinutes: 0, speakingMinutes: 0, top: [] as [string, number][] };
  const words = [...new Intl.Segmenter(undefined, { granularity: "word" }).segment(trimmed)].filter((s) => s.isWordLike).map((s) => s.segment.toLocaleLowerCase());
  const sentences = [...new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(trimmed)].filter((s) => s.segment.trim()).length;
  const frequency = new Map<string, number>();
  for (const word of words) if (word.length >= 4 && !STOP_WORDS.has(word)) frequency.set(word, (frequency.get(word) ?? 0) + 1);
  return {
    words: words.length,
    characters: [...text].length,
    noSpaces: [...text.replace(/\s/g, "")].length,
    sentences,
    paragraphs: trimmed.split(/\n\s*\n/).filter((p) => p.trim()).length,
    readingMinutes: words.length / 238,
    speakingMinutes: words.length / 150,
    top: [...frequency].filter(([, n]) => n > 1).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 6),
  };
}

const STOP_WORDS = new Set("that this with from have will your they their there what when where which about would could should been were into than then them these those also just more some only very much such over well".split(" "));

function duration(minutes: number) {
  if (minutes === 0) return "0 sec";
  if (minutes < 1) return `${Math.max(1, Math.round(minutes * 60))} sec`;
  const whole = Math.floor(minutes);
  const seconds = Math.round((minutes - whole) * 60);
  return seconds ? `${whole} min ${seconds} sec` : `${whole} min`;
}

export function WordCounterTool({ tool }: { tool: DshTool }) {
  const [text, setText] = useState("");
  const stats = useMemo(() => countText(text), [text]);
  const number = new Intl.NumberFormat("en-KE");
  return <ToolPage tool={tool}>
    <label className="case-input-label">Your text<textarea value={text} onChange={(e) => setText(e.target.value)} placeholder="Type or paste your text here…" rows={10} /></label>
    <dl className="tk-stats" aria-live="polite">
      <div className="is-primary"><dt>Words</dt><dd>{number.format(stats.words)}</dd></div>
      <div><dt>Characters</dt><dd>{number.format(stats.characters)}</dd></div>
      <div><dt>Without spaces</dt><dd>{number.format(stats.noSpaces)}</dd></div>
      <div><dt>Sentences</dt><dd>{number.format(stats.sentences)}</dd></div>
      <div><dt>Paragraphs</dt><dd>{number.format(stats.paragraphs)}</dd></div>
      <div><dt>Reading time</dt><dd>{duration(stats.readingMinutes)}</dd></div>
      <div><dt>Speaking time</dt><dd>{duration(stats.speakingMinutes)}</dd></div>
    </dl>
    {stats.top.length > 0 && <div className="tk-keywords"><span>Most used words</span>{stats.top.map(([word, n]) => <b key={word}>{word} <small>×{n}</small></b>)}</div>}
    <button type="button" className="utility-reset" onClick={() => setText("")}><RotateCcw size={15} aria-hidden="true" /> Clear text</button>
  </ToolPage>;
}

export function QrCodeTool({ tool }: { tool: DshTool }) {
  const [text, setText] = useState("https://");
  const [dark, setDark] = useState("#0e1a36");
  const [light, setLight] = useState("#ffffff");
  const [level, setLevel] = useState<"L" | "M" | "Q" | "H">("M");
  const [size, setSize] = useState(512);
  const [svg, setSvg] = useState("");
  const [error, setError] = useState("");
  const content = text.trim();
  const ready = content && content !== "https://";

  useEffect(() => {
    if (!ready) return;
    let current = true;
    import("qrcode").then((QRCode) => QRCode.toString(content, { type: "svg", errorCorrectionLevel: level, margin: 2, color: { dark, light } }))
      .then((markup) => { if (current) { setSvg(markup); setError(""); } })
      .catch(() => { if (current) { setSvg(""); setError("That’s too much text for one QR code. Try a shorter link or message."); } });
    return () => { current = false; };
  }, [content, ready, dark, light, level]);

  async function downloadPng() {
    const QRCode = await import("qrcode");
    const url = await QRCode.toDataURL(content, { errorCorrectionLevel: level, margin: 2, width: size, color: { dark, light } });
    downloadBlob(await (await fetch(url)).blob(), "dsh-qr-code.png");
  }

  const preview = ready && svg ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}` : "";
  return <ToolPage tool={tool}>
    <div className="tk-qr">
      <div className="tk-qr-form">
        <Field label="Link or text" wide><textarea className="tk-textarea" value={text} maxLength={1200} rows={3} onChange={(e) => setText(e.target.value)} placeholder="https://example.com" /></Field>
        <Options>
          <Field label="Code colour"><input type="color" value={dark} onChange={(e) => setDark(e.target.value)} /></Field>
          <Field label="Background"><input type="color" value={light} onChange={(e) => setLight(e.target.value)} /></Field>
          <Segmented label="Error correction" value={level} onChange={setLevel} options={[{ value: "L", label: "Low" }, { value: "M", label: "Medium" }, { value: "Q", label: "High" }, { value: "H", label: "Max · logo-safe" }]} />
          <Segmented label="PNG size" value={size} onChange={setSize} options={[{ value: 256, label: "Small" }, { value: 512, label: "Medium" }, { value: 1024, label: "Print" }]} />
        </Options>
      </div>
      <div className="tk-qr-preview">
        {/* eslint-disable-next-line @next/next/no-img-element -- generated SVG data URL */}
        {preview ? <img src={preview} alt={`QR code for ${content}`} /> : <span>Your QR code will appear here</span>}
        <div className="tk-qr-actions">
          <button type="button" disabled={!preview} onClick={downloadPng}><Download size={15} aria-hidden="true" /> PNG</button>
          <button type="button" disabled={!preview} onClick={() => downloadBlob(new Blob([svg], { type: "image/svg+xml" }), "dsh-qr-code.svg")}><Download size={15} aria-hidden="true" /> SVG</button>
        </div>
      </div>
    </div>
    <Messages error={error} status="" />
  </ToolPage>;
}
