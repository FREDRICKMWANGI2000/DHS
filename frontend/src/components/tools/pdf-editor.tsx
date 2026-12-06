"use client";

import { useEffect, useRef, useState, type MouseEvent } from "react";
import { Bold, Trash2 } from "lucide-react";
import type { PageViewport } from "pdfjs-dist";
import type { DshTool } from "@/lib/tools/catalog";
import { baseName, downloadPdf, readBytes } from "@/lib/tools/files";
import { FileDrop, FileList, Messages, RunButton, ToolPage, useFiles, useToolRunner } from "./tool-kit";

type RenderedPage = { url: string; viewport: PageViewport; widthPt: number };
type Stamp = { id: string; page: number; xr: number; yr: number; text: string; size: number; color: string; bold: boolean };

const MAX_EDITOR_PAGES = 60;

export function PdfEditorTool({ tool }: { tool: DshTool }) {
  const runner = useToolRunner();
  const picked = useFiles(false);
  const [pages, setPages] = useState<RenderedPage[]>([]);
  const [stamps, setStamps] = useState<Stamp[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const [style, setStyle] = useState({ size: 14, color: "#0e1a36", bold: false });
  const urls = useRef<string[]>([]);
  const file = picked.files[0]?.file;

  useEffect(() => () => urls.current.forEach((url) => URL.revokeObjectURL(url)), []);

  async function open(files: File[]) {
    runner.reset();
    urls.current.forEach((url) => URL.revokeObjectURL(url));
    urls.current = [];
    setPages([]); setStamps([]);
    picked.add(files);
    await runner.run(async () => {
      const { openPdf, renderPage } = await import("@/lib/tools/pdf-render");
      const doc = await openPdf(await readBytes(files[0]));
      const count = Math.min(doc.numPages, MAX_EDITOR_PAGES);
      const rendered: RenderedPage[] = [];
      for (let n = 1; n <= count; n += 1) {
        runner.setStatus(`Loading page ${n} of ${count}…`);
        const page = await doc.getPage(n);
        const scale = 1000 / page.getViewport({ scale: 1 }).width;
        const viewport = page.getViewport({ scale });
        const canvas = await renderPage(page, scale);
        const blob = await new Promise<Blob>((resolve) => canvas.toBlob((b) => resolve(b!), "image/jpeg", 0.85));
        const url = URL.createObjectURL(blob);
        urls.current.push(url);
        rendered.push({ url, viewport, widthPt: viewport.width / scale });
        canvas.width = canvas.height = 0;
        setPages([...rendered]);
      }
      return doc.numPages > MAX_EDITOR_PAGES
        ? `Showing the first ${MAX_EDITOR_PAGES} pages. Click on a page to add text.`
        : "Click anywhere on a page to add text.";
    });
  }

  function place(event: MouseEvent<HTMLElement>, page: number) {
    if ((event.target as HTMLElement).closest(".tk-stamp")) return;
    const box = event.currentTarget.getBoundingClientRect();
    const stamp: Stamp = { id: crypto.randomUUID(), page, xr: (event.clientX - box.left) / box.width, yr: (event.clientY - box.top) / box.height, text: "", ...style };
    setStamps((current) => [...current, stamp]);
    setActive(stamp.id);
  }

  const update = (id: string, patch: Partial<Stamp>) => setStamps((current) => current.map((s) => (s.id === id ? { ...s, ...patch } : s)));
  const remove = (id: string) => setStamps((current) => current.filter((s) => s.id !== id));
  const activeStamp = stamps.find((s) => s.id === active);
  const filled = stamps.filter((s) => s.text.trim());

  function setStyleAndActive(patch: Partial<typeof style>) {
    setStyle((current) => ({ ...current, ...patch }));
    if (active) update(active, patch);
  }

  return <ToolPage tool={tool}>
    {!file ? <FileDrop accept=".pdf,application/pdf" onFiles={open} onError={runner.setError} hint="PDF · up to 50 MB" /> : <>
      <FileList files={picked.files} onRemove={() => { picked.clear(); setPages([]); setStamps([]); runner.reset(); }} />
      <div className="tk-editor-toolbar" role="toolbar" aria-label="Text style">
        <label>Size <input type="number" min={6} max={72} value={activeStamp?.size ?? style.size} onChange={(e) => setStyleAndActive({ size: Math.min(72, Math.max(6, Number(e.target.value) || 14)) })} /></label>
        <label>Colour <input type="color" value={activeStamp?.color ?? style.color} onChange={(e) => setStyleAndActive({ color: e.target.value })} /></label>
        <button type="button" className={(activeStamp?.bold ?? style.bold) ? "is-active" : ""} aria-pressed={activeStamp?.bold ?? style.bold} onClick={() => setStyleAndActive({ bold: !(activeStamp?.bold ?? style.bold) })}><Bold size={15} aria-hidden="true" /> Bold</button>
        <span>{filled.length} text {filled.length === 1 ? "box" : "boxes"}</span>
      </div>
      <div className="tk-editor-pages">
        {pages.map((page, index) => <figure key={page.url} className="tk-editor-page" onClick={(e) => place(e, index)}>
          {/* eslint-disable-next-line @next/next/no-img-element -- local blob: render of the PDF page */}
          <img src={page.url} alt={`Page ${index + 1}`} draggable={false} />
          {stamps.filter((s) => s.page === index).map((s) => <div key={s.id} className={`tk-stamp ${active === s.id ? "is-active" : ""}`} style={{ left: `${s.xr * 100}%`, top: `${s.yr * 100}%` }}>
            <textarea
              autoFocus={active === s.id}
              value={s.text}
              rows={Math.max(1, s.text.split("\n").length)}
              placeholder="Type here"
              aria-label={`Text on page ${index + 1}`}
              onFocus={() => setActive(s.id)}
              onChange={(e) => update(s.id, { text: e.target.value })}
              onBlur={() => { if (!s.text.trim()) remove(s.id); }}
              style={{ fontSize: `${(s.size / page.widthPt) * 100}cqw`, color: s.color, fontWeight: s.bold ? 700 : 400, width: `${Math.max(6, s.text.split("\n").reduce((m, l) => Math.max(m, l.length), 0) + 2)}ch` }}
            />
            <button type="button" aria-label="Delete text" onMouseDown={(e) => e.preventDefault()} onClick={() => remove(s.id)}><Trash2 size={13} /></button>
          </div>)}
          <figcaption>Page {index + 1}</figcaption>
        </figure>)}
      </div>
    </>}
    <Messages error={runner.error} status={runner.status} />
    <RunButton onClick={() => runner.run(async () => {
      const { stampText } = await import("@/lib/tools/pdf-ops");
      const payload = filled.map((s) => {
        const { viewport } = pages[s.page];
        const [x, y] = viewport.convertToPdfPoint(s.xr * viewport.width, s.yr * viewport.height);
        return { pageIndex: s.page, x, y, text: s.text, size: s.size, color: s.color, bold: s.bold };
      });
      downloadPdf(await stampText(await readBytes(file!), payload), `${baseName(file!.name)}-edited.pdf`);
      return `Saved with ${payload.length} text ${payload.length === 1 ? "box" : "boxes"}.`;
    })} disabled={!file || !filled.length} working={runner.working} workingLabel="Saving…">{filled.length ? "Save edited PDF" : "Click a page to add text"}</RunButton>
  </ToolPage>;
}
