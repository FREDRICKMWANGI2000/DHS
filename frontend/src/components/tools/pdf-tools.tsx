"use client";

import { useState, type ReactNode } from "react";
import type { DshTool } from "@/lib/tools/catalog";
import { baseName, downloadBlob, downloadPdf, downloadZip, pad, readBytes } from "@/lib/tools/files";
import { parsePageSelection } from "@/lib/tools/pages";
import { Field, FileDrop, FileList, Messages, Options, RunButton, Segmented, SizeResult, ToolPage, useFiles, useToolRunner } from "./tool-kit";

const pdfOps = () => import("@/lib/tools/pdf-ops");
const pdfRender = () => import("@/lib/tools/pdf-render");
const PDF_ACCEPT = ".pdf,application/pdf";

/** Single-PDF tools: pick one file, learn its page count, then run an action on it. */
function useSinglePdf(runner: ReturnType<typeof useToolRunner>) {
  const picked = useFiles(false);
  const [pages, setPages] = useState<number | null>(null);
  const file = picked.files[0]?.file;
  async function add(files: File[]) {
    runner.reset();
    picked.add(files);
    setPages(null);
    try {
      const { pageCount } = await pdfOps();
      setPages(await pageCount(await readBytes(files[0])));
    } catch (error) {
      // Encrypted files can still be picked (Unlock PDF needs them); just skip the count.
      if (!/password/i.test(String((error as Error).message))) runner.setError((error as Error).message);
    }
  }
  function clear() { picked.clear(); setPages(null); runner.reset(); }
  return { file, pages, add, clear, picked };
}

function SinglePdfShell({ tool, pdf, runner, children, action, actionLabel, workingLabel, ready = true }: {
  tool: DshTool; pdf: ReturnType<typeof useSinglePdf>; runner: ReturnType<typeof useToolRunner>; children?: ReactNode;
  action: () => Promise<string | void>; actionLabel: string; workingLabel?: string; ready?: boolean;
}) {
  return <ToolPage tool={tool}>
    {!pdf.file
      ? <FileDrop accept={PDF_ACCEPT} onFiles={pdf.add} onError={runner.setError} hint="PDF · up to 50 MB" />
      : <>
        <FileList files={pdf.picked.files} onRemove={pdf.clear} />
        {pdf.pages !== null && <p className="tk-meta">{pdf.pages} {pdf.pages === 1 ? "page" : "pages"}</p>}
        {children}
      </>}
    <Messages error={runner.error} status={runner.status} />
    <RunButton onClick={() => runner.run(action)} disabled={!pdf.file || !ready} working={runner.working} workingLabel={workingLabel}>{actionLabel}</RunButton>
  </ToolPage>;
}

export function MergePdfTool({ tool }: { tool: DshTool }) {
  const runner = useToolRunner();
  const picked = useFiles(true);
  return <ToolPage tool={tool}>
    {!picked.files.length
      ? <FileDrop accept={PDF_ACCEPT} multiple onFiles={(f) => { runner.reset(); picked.add(f); }} onError={runner.setError} hint="Two or more PDFs · up to 50 MB each" />
      : <>
        <FileList files={picked.files} onRemove={picked.remove} onMove={picked.move} />
        <FileDrop accept={PDF_ACCEPT} multiple onFiles={(f) => { runner.reset(); picked.add(f); }} onError={runner.setError} title="Add more PDFs" hint="They’ll be added to the end" />
      </>}
    <Messages error={runner.error} status={runner.status} />
    <RunButton onClick={() => runner.run(async () => {
      const { mergePdfs } = await pdfOps();
      const merged = await mergePdfs(await Promise.all(picked.files.map((item) => readBytes(item.file))));
      downloadPdf(merged, "merged.pdf");
      return `Merged ${picked.files.length} files into merged.pdf.`;
    })} disabled={picked.files.length < 2} working={runner.working} workingLabel="Merging…">{picked.files.length < 2 ? "Add at least two PDFs" : `Merge ${picked.files.length} PDFs`}</RunButton>
  </ToolPage>;
}

export function SplitPdfTool({ tool }: { tool: DshTool }) {
  const runner = useToolRunner();
  const pdf = useSinglePdf(runner);
  return <SinglePdfShell tool={tool} pdf={pdf} runner={runner} actionLabel="Split into pages" workingLabel="Splitting…" action={async () => {
    const { splitPdf } = await pdfOps();
    const parts = await splitPdf(await readBytes(pdf.file!));
    const name = baseName(pdf.file!.name);
    await downloadZip(parts.map((data, i) => ({ name: `${name}-page-${pad(i + 1, String(parts.length).length)}.pdf`, data })), `${name}-pages.zip`);
    return `Split into ${parts.length} files (ZIP).`;
  }} />;
}

function PageSelectTool({ tool, mode }: { tool: DshTool; mode: "remove" | "extract" }) {
  const runner = useToolRunner();
  const pdf = useSinglePdf(runner);
  const [selection, setSelection] = useState("");
  return <SinglePdfShell tool={tool} pdf={pdf} runner={runner} ready={!!selection.trim()} actionLabel={mode === "remove" ? "Remove pages" : "Extract pages"} workingLabel="Working…" action={async () => {
    const ops = await pdfOps();
    const bytes = await readBytes(pdf.file!);
    const indices = parsePageSelection(selection, pdf.pages ?? await ops.pageCount(bytes));
    const output = mode === "remove" ? await ops.removePages(bytes, indices) : await ops.extractPages(bytes, indices);
    downloadPdf(output, `${baseName(pdf.file!.name)}-${mode === "remove" ? "edited" : "extract"}.pdf`);
    return `${mode === "remove" ? "Removed" : "Extracted"} ${indices.length} ${indices.length === 1 ? "page" : "pages"}.`;
  }}>
    <Options><Field label={mode === "remove" ? "Pages to remove" : "Pages to keep"} hint="e.g. 2, 5-7, 10-" wide><input value={selection} onChange={(e) => setSelection(e.target.value)} placeholder={pdf.pages ? `1-${pdf.pages}` : "1-3, 5"} inputMode="numeric" /></Field></Options>
  </SinglePdfShell>;
}
export const RemovePagesTool = ({ tool }: { tool: DshTool }) => <PageSelectTool tool={tool} mode="remove" />;
export const ExtractPagesTool = ({ tool }: { tool: DshTool }) => <PageSelectTool tool={tool} mode="extract" />;

export function RotatePdfTool({ tool }: { tool: DshTool }) {
  const runner = useToolRunner();
  const pdf = useSinglePdf(runner);
  const [angle, setAngle] = useState<90 | 180 | 270>(90);
  const [scope, setScope] = useState<"all" | "some">("all");
  const [selection, setSelection] = useState("");
  return <SinglePdfShell tool={tool} pdf={pdf} runner={runner} ready={scope === "all" || !!selection.trim()} actionLabel="Rotate PDF" action={async () => {
    const ops = await pdfOps();
    const bytes = await readBytes(pdf.file!);
    const indices = scope === "all" ? null : parsePageSelection(selection, pdf.pages ?? await ops.pageCount(bytes));
    downloadPdf(await ops.rotatePdf(bytes, angle, indices), `${baseName(pdf.file!.name)}-rotated.pdf`);
  }}>
    <Options>
      <Segmented label="Rotate" value={angle} onChange={setAngle} options={[{ value: 90, label: "90° right" }, { value: 180, label: "180°" }, { value: 270, label: "90° left" }]} />
      <Segmented label="Pages" value={scope} onChange={setScope} options={[{ value: "all", label: "All pages" }, { value: "some", label: "Choose pages" }]} />
      {scope === "some" && <Field label="Pages to rotate" hint="e.g. 1, 3-4" wide><input value={selection} onChange={(e) => setSelection(e.target.value)} placeholder="1, 3-4" /></Field>}
    </Options>
  </SinglePdfShell>;
}

export function PageNumbersTool({ tool }: { tool: DshTool }) {
  const runner = useToolRunner();
  const pdf = useSinglePdf(runner);
  const [position, setPosition] = useState<import("@/lib/tools/pdf-ops").NumberPosition>("bottom-center");
  const [format, setFormat] = useState<"n" | "page-n" | "n-of-total">("n");
  const [startAt, setStartAt] = useState(1);
  const [fontSize, setFontSize] = useState(10);
  const [skipFirst, setSkipFirst] = useState(false);
  return <SinglePdfShell tool={tool} pdf={pdf} runner={runner} actionLabel="Add page numbers" action={async () => {
    const { addPageNumbers } = await pdfOps();
    downloadPdf(await addPageNumbers(await readBytes(pdf.file!), { position, format, startAt: Math.max(0, startAt || 1), fontSize: Math.min(24, Math.max(6, fontSize || 10)), skipFirst }), `${baseName(pdf.file!.name)}-numbered.pdf`);
  }}>
    <Options>
      <Field label="Position"><select value={position} onChange={(e) => setPosition(e.target.value as typeof position)}>
        <option value="bottom-center">Bottom centre</option><option value="bottom-right">Bottom right</option><option value="bottom-left">Bottom left</option>
        <option value="top-center">Top centre</option><option value="top-right">Top right</option><option value="top-left">Top left</option>
      </select></Field>
      <Field label="Format"><select value={format} onChange={(e) => setFormat(e.target.value as typeof format)}><option value="n">1, 2, 3</option><option value="page-n">Page 1</option><option value="n-of-total">1 of 10</option></select></Field>
      <Field label="Start at"><input type="number" min={0} value={startAt} onChange={(e) => setStartAt(Number(e.target.value))} /></Field>
      <Field label="Text size"><input type="number" min={6} max={24} value={fontSize} onChange={(e) => setFontSize(Number(e.target.value))} /></Field>
      <label className="tk-check"><input type="checkbox" checked={skipFirst} onChange={(e) => setSkipFirst(e.target.checked)} /> Don’t number the first page (cover)</label>
    </Options>
  </SinglePdfShell>;
}

export function AddWatermarkTool({ tool }: { tool: DshTool }) {
  const runner = useToolRunner();
  const pdf = useSinglePdf(runner);
  const [text, setText] = useState("CONFIDENTIAL");
  const [opacity, setOpacity] = useState(0.18);
  const [fontSize, setFontSize] = useState(64);
  const [color, setColor] = useState("#243f91");
  const [diagonal, setDiagonal] = useState(true);
  return <SinglePdfShell tool={tool} pdf={pdf} runner={runner} ready={!!text.trim()} actionLabel="Add watermark" action={async () => {
    const { addWatermark } = await pdfOps();
    downloadPdf(await addWatermark(await readBytes(pdf.file!), { text, opacity, fontSize, color, diagonal }), `${baseName(pdf.file!.name)}-watermarked.pdf`);
  }}>
    <Options>
      <Field label="Watermark text" wide><input value={text} maxLength={60} onChange={(e) => setText(e.target.value)} /></Field>
      <Field label={`Opacity · ${Math.round(opacity * 100)}%`}><input type="range" min={0.05} max={0.6} step={0.01} value={opacity} onChange={(e) => setOpacity(Number(e.target.value))} /></Field>
      <Field label="Text size"><input type="number" min={12} max={140} value={fontSize} onChange={(e) => setFontSize(Number(e.target.value))} /></Field>
      <Field label="Colour"><input type="color" value={color} onChange={(e) => setColor(e.target.value)} /></Field>
      <label className="tk-check"><input type="checkbox" checked={diagonal} onChange={(e) => setDiagonal(e.target.checked)} /> Place diagonally across the page</label>
    </Options>
  </SinglePdfShell>;
}

export function RemoveWatermarkTool({ tool }: { tool: DshTool }) {
  const runner = useToolRunner();
  const pdf = useSinglePdf(runner);
  return <SinglePdfShell tool={tool} pdf={pdf} runner={runner} actionLabel="Remove watermarks" action={async () => {
    const { removeWatermarks, ToolError } = await pdfOps();
    const result = await removeWatermarks(await readBytes(pdf.file!));
    const found = result.annotations + result.artifacts;
    if (!found) throw new ToolError("No removable watermarks were found. This tool removes watermarks that PDF tools and editors (including ours) mark as watermarks; text printed directly into the page can’t be separated.");
    downloadPdf(result.bytes, `${baseName(pdf.file!.name)}-clean.pdf`);
    return `Removed ${found} watermark ${found === 1 ? "mark" : "marks"}.`;
  }}>
    <p className="tk-note">Works on watermarks that PDF software marks as watermarks, such as those from Word, Acrobat and our Add Watermark tool. Only remove watermarks from documents you have the right to change.</p>
  </SinglePdfShell>;
}

export function CropPdfTool({ tool }: { tool: DshTool }) {
  const runner = useToolRunner();
  const pdf = useSinglePdf(runner);
  const [margins, setMargins] = useState({ top: 10, right: 10, bottom: 10, left: 10 });
  const set = (side: keyof typeof margins) => (e: React.ChangeEvent<HTMLInputElement>) => setMargins((m) => ({ ...m, [side]: Math.max(0, Number(e.target.value) || 0) }));
  return <SinglePdfShell tool={tool} pdf={pdf} runner={runner} actionLabel="Crop PDF" action={async () => {
    const { cropPdf } = await pdfOps();
    const mm = 72 / 25.4;
    downloadPdf(await cropPdf(await readBytes(pdf.file!), { top: margins.top * mm, right: margins.right * mm, bottom: margins.bottom * mm, left: margins.left * mm }), `${baseName(pdf.file!.name)}-cropped.pdf`);
  }}>
    <Options>
      {(["top", "right", "bottom", "left"] as const).map((side) => <Field key={side} label={`${side[0].toUpperCase()}${side.slice(1)} (mm)`}><input type="number" min={0} value={margins[side]} onChange={set(side)} /></Field>)}
    </Options>
  </SinglePdfShell>;
}

export function ProtectPdfTool({ tool }: { tool: DshTool }) {
  const runner = useToolRunner();
  const pdf = useSinglePdf(runner);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [allowPrinting, setAllowPrinting] = useState(true);
  return <SinglePdfShell tool={tool} pdf={pdf} runner={runner} ready={password.length >= 4 && password === confirm} actionLabel="Protect PDF" action={async () => {
    const { protectPdf } = await pdfOps();
    downloadPdf(await protectPdf(await readBytes(pdf.file!), password, allowPrinting), `${baseName(pdf.file!.name)}-protected.pdf`);
    return "Protected. Keep your password safe: it can’t be recovered.";
  }}>
    <Options>
      <Field label="Password" hint="At least 4 characters"><input type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
      <Field label="Confirm password" hint={confirm && confirm !== password ? "Passwords don’t match" : undefined}><input type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} /></Field>
      <label className="tk-check"><input type="checkbox" checked={allowPrinting} onChange={(e) => setAllowPrinting(e.target.checked)} /> Allow printing</label>
    </Options>
  </SinglePdfShell>;
}

export function UnlockPdfTool({ tool }: { tool: DshTool }) {
  const runner = useToolRunner();
  const pdf = useSinglePdf(runner);
  const [password, setPassword] = useState("");
  return <SinglePdfShell tool={tool} pdf={pdf} runner={runner} ready={!!password} actionLabel="Unlock PDF" action={async () => {
    const { unlockPdf } = await pdfOps();
    downloadPdf(await unlockPdf(await readBytes(pdf.file!), password), `${baseName(pdf.file!.name)}-unlocked.pdf`);
  }}>
    <Options><Field label="Current password" hint="You need the password that opens this PDF." wide><input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} /></Field></Options>
  </SinglePdfShell>;
}

export function RepairPdfTool({ tool }: { tool: DshTool }) {
  const runner = useToolRunner();
  const pdf = useSinglePdf(runner);
  return <SinglePdfShell tool={tool} pdf={pdf} runner={runner} actionLabel="Repair PDF" workingLabel="Repairing…" action={async () => {
    const { repairPdfStructure, pdfFromJpegPages } = await pdfOps();
    const bytes = await readBytes(pdf.file!);
    const name = `${baseName(pdf.file!.name)}-repaired.pdf`;
    const rebuilt = await repairPdfStructure(bytes);
    if (rebuilt) { downloadPdf(rebuilt, name); return "Repaired: the file structure was rebuilt and all text is kept."; }
    // Deeper damage: pdf.js can often still read the pages, so redraw them into a fresh PDF.
    const { openPdf, rasterizePages } = await pdfRender();
    const doc = await openPdf(bytes);
    const pages = await rasterizePages(doc, 150, 0.85, (done, total) => runner.setStatus(`Recovering page ${done} of ${total}…`));
    downloadPdf(await pdfFromJpegPages(pages), name);
    return `Recovered ${pages.length} ${pages.length === 1 ? "page" : "pages"} as images. Text in the recovered file can’t be selected.`;
  }} />;
}

export function CompressPdfTool({ tool }: { tool: DshTool }) {
  const runner = useToolRunner();
  const pdf = useSinglePdf(runner);
  const [level, setLevel] = useState<"light" | "strong">("light");
  const [sizes, setSizes] = useState<{ before: number; after: number } | null>(null);
  return <SinglePdfShell tool={tool} pdf={pdf} runner={runner} actionLabel="Compress PDF" workingLabel="Compressing…" action={async () => {
    setSizes(null);
    const ops = await pdfOps();
    const bytes = await readBytes(pdf.file!);
    let output: Uint8Array;
    if (level === "light") output = await ops.compressPdfLossless(bytes);
    else {
      const { openPdf, rasterizePages } = await pdfRender();
      const pages = await rasterizePages(await openPdf(bytes), 110, 0.6, (done, total) => runner.setStatus(`Compressing page ${done} of ${total}…`));
      output = await ops.pdfFromJpegPages(pages);
    }
    setSizes({ before: bytes.length, after: output.length });
    if (output.length >= bytes.length) throw new ops.ToolError(level === "light" ? "This PDF is already well optimised. Try Strong compression for a smaller file." : "This PDF is already as small as it can get.");
    downloadPdf(output, `${baseName(pdf.file!.name)}-compressed.pdf`);
  }}>
    <Options>
      <Segmented label="Compression" value={level} onChange={(v) => { setLevel(v); setSizes(null); }} options={[{ value: "light", label: "Light · keeps text" }, { value: "strong", label: "Strong · smallest file" }]} />
      {level === "strong" && <p className="tk-note">Strong compression turns pages into images, so text can’t be selected or searched afterwards.</p>}
    </Options>
    {sizes && <SizeResult before={sizes.before} after={sizes.after} />}
  </SinglePdfShell>;
}

export function PdfToJpgTool({ tool }: { tool: DshTool }) {
  const runner = useToolRunner();
  const pdf = useSinglePdf(runner);
  const [dpi, setDpi] = useState(150);
  return <SinglePdfShell tool={tool} pdf={pdf} runner={runner} actionLabel="Convert to JPG" workingLabel="Converting…" action={async () => {
    const { openPdf, renderPage, canvasToBytes } = await pdfRender();
    const doc = await openPdf(await readBytes(pdf.file!));
    const name = baseName(pdf.file!.name);
    const images: { name: string; data: Uint8Array }[] = [];
    for (let n = 1; n <= doc.numPages; n += 1) {
      runner.setStatus(`Converting page ${n} of ${doc.numPages}…`);
      const page = await doc.getPage(n);
      const canvas = await renderPage(page, dpi / 72);
      images.push({ name: `${name}-page-${pad(n, String(doc.numPages).length)}.jpg`, data: await canvasToBytes(canvas, "image/jpeg", 0.88) });
      canvas.width = canvas.height = 0;
    }
    if (images.length === 1) downloadBlob(new Blob([images[0].data.slice().buffer as ArrayBuffer], { type: "image/jpeg" }), images[0].name);
    else await downloadZip(images, `${name}-jpg.zip`);
    return `Converted ${images.length} ${images.length === 1 ? "page" : "pages"} to JPG.`;
  }}>
    <Options><Segmented label="Image quality" value={dpi} onChange={setDpi} options={[{ value: 96, label: "Screen" }, { value: 150, label: "Standard" }, { value: 220, label: "High · print" }]} /></Options>
  </SinglePdfShell>;
}

export function PdfConverterTool({ tool }: { tool: DshTool }) {
  const runner = useToolRunner();
  const picked = useFiles(false);
  const [direction, setDirection] = useState<"pdf-to-word" | "to-pdf">("pdf-to-word");
  const file = picked.files[0]?.file;
  const accept = direction === "pdf-to-word" ? PDF_ACCEPT : ".docx,.txt,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain";
  return <ToolPage tool={tool}>
    <Options><Segmented label="Convert" value={direction} onChange={(v) => { setDirection(v); picked.clear(); runner.reset(); }} options={[{ value: "pdf-to-word", label: "PDF → Word" }, { value: "to-pdf", label: "Word or TXT → PDF" }]} /></Options>
    {!file
      ? <FileDrop accept={accept} onFiles={(f) => { runner.reset(); picked.add(f); }} onError={runner.setError} hint={direction === "pdf-to-word" ? "PDF · up to 50 MB" : "DOCX or TXT · up to 50 MB"} />
      : <FileList files={picked.files} onRemove={() => { picked.clear(); runner.reset(); }} />}
    {direction === "pdf-to-word" && <p className="tk-note">Brings across the text and paragraphs. Complex layouts, images and scanned pages aren’t reproduced.</p>}
    <Messages error={runner.error} status={runner.status} />
    <RunButton onClick={() => runner.run(async () => {
      const name = baseName(file!.name);
      if (direction === "pdf-to-word") {
        const { openPdf, extractParagraphs } = await pdfRender();
        const pages = await extractParagraphs(await openPdf(await readBytes(file!)));
        const { ToolError } = await pdfOps();
        if (!pages.some((p) => p.length)) throw new ToolError("No text was found. This looks like a scanned PDF (pictures of pages), which needs OCR to convert.");
        const { paragraphsToDocx } = await import("@/lib/tools/office");
        downloadBlob(await paragraphsToDocx(pages, name), `${name}.docx`);
        return `Converted ${pages.length} ${pages.length === 1 ? "page" : "pages"} to Word.`;
      }
      const { blocksToPdf, textToBlocks } = await import("@/lib/tools/layout");
      if (/\.txt$/i.test(file!.name)) { downloadPdf(await blocksToPdf(textToBlocks(await file!.text()), { size: "a4" }, name), `${name}.pdf`); return; }
      const [{ docxToHtml }, { htmlToBlocks }] = await Promise.all([import("@/lib/tools/office"), import("@/lib/tools/html-blocks")]);
      downloadPdf(await blocksToPdf(htmlToBlocks(await docxToHtml(await readBytes(file!))).blocks, { size: "a4" }, name), `${name}.pdf`);
    })} disabled={!file} working={runner.working} workingLabel="Converting…">{direction === "pdf-to-word" ? "Convert to Word" : "Convert to PDF"}</RunButton>
  </ToolPage>;
}
