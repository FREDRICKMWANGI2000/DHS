"use client";

import { useState } from "react";
import type { DshTool } from "@/lib/tools/catalog";
import type { Block } from "@/lib/tools/layout";
import { baseName, downloadPdf, readBytes } from "@/lib/tools/files";
import { FileDrop, FileList, Messages, Options, RunButton, Segmented, ToolPage, useFiles, useToolRunner } from "./tool-kit";

const layout = () => import("@/lib/tools/layout");
const office = () => import("@/lib/tools/office");
const htmlBlocks = () => import("@/lib/tools/html-blocks");

/** Shared shell for "upload one file -> PDF" converters. */
function FileToPdf({ tool, accept, hint, note, convert, label = "Convert to PDF" }: {
  tool: DshTool; accept: string; hint: string; note?: string; label?: string;
  convert: (file: File, setStatus: (s: string) => void) => Promise<string | void>;
}) {
  const runner = useToolRunner();
  const picked = useFiles(false);
  const file = picked.files[0]?.file;
  return <ToolPage tool={tool}>
    {!file ? <FileDrop accept={accept} onFiles={(f) => { runner.reset(); picked.add(f); }} onError={runner.setError} hint={hint} />
      : <FileList files={picked.files} onRemove={() => { picked.clear(); runner.reset(); }} />}
    {note && <p className="tk-note">{note}</p>}
    <Messages error={runner.error} status={runner.status} />
    <RunButton onClick={() => runner.run(() => convert(file!, runner.setStatus))} disabled={!file} working={runner.working} workingLabel="Converting…">{label}</RunButton>
  </ToolPage>;
}

export function WordToPdfTool({ tool }: { tool: DshTool }) {
  return <FileToPdf tool={tool} accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document" hint="Word .docx · up to 50 MB"
    note="Keeps headings, paragraphs, bold and italic text, lists and tables. Fonts are standardised and images aren’t included."
    convert={async (file) => {
      const [{ blocksToPdf }, { docxToHtml }, { htmlToBlocks }] = await Promise.all([layout(), office(), htmlBlocks()]);
      const name = baseName(file.name);
      downloadPdf(await blocksToPdf(htmlToBlocks(await docxToHtml(await readBytes(file))).blocks, { size: "a4" }, name), `${name}.pdf`);
    }} />;
}

export function ExcelToPdfTool({ tool }: { tool: DshTool }) {
  const runner = useToolRunner();
  const picked = useFiles(false);
  const [orientation, setOrientation] = useState<"a4-landscape" | "a4">("a4-landscape");
  const file = picked.files[0]?.file;
  return <ToolPage tool={tool}>
    {!file ? <FileDrop accept=".xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv" onFiles={(f) => { runner.reset(); picked.add(f); }} onError={runner.setError} hint="Excel .xlsx or .csv · up to 50 MB" />
      : <FileList files={picked.files} onRemove={() => { picked.clear(); runner.reset(); }} />}
    <Options><Segmented label="Page" value={orientation} onChange={setOrientation} options={[{ value: "a4-landscape", label: "Landscape" }, { value: "a4", label: "Portrait" }]} /></Options>
    <p className="tk-note">Each sheet becomes a titled table, with the header row repeated on every page. Formulas show their calculated values.</p>
    <Messages error={runner.error} status={runner.status} />
    <RunButton onClick={() => runner.run(async () => {
      const [{ blocksToPdf }, { readSpreadsheet }] = await Promise.all([layout(), office()]);
      const sheets = await readSpreadsheet(file!);
      if (!sheets.length) throw new Error("This workbook has no data to convert.");
      const blocks = sheets.flatMap((sheet, i): Block[] => [
        ...(i > 0 ? [{ type: "pagebreak" } satisfies Block] : []),
        { type: "heading", level: 2, runs: [{ text: sheet.name }] },
        { type: "table", rows: sheet.rows, header: true },
      ]);
      const name = baseName(file!.name);
      downloadPdf(await blocksToPdf(blocks, { size: orientation, margin: 36 }, name), `${name}.pdf`);
      return `Converted ${sheets.length} ${sheets.length === 1 ? "sheet" : "sheets"} to PDF.`;
    })} disabled={!file} working={runner.working} workingLabel="Converting…">Convert to PDF</RunButton>
  </ToolPage>;
}

export function PowerPointToPdfTool({ tool }: { tool: DshTool }) {
  return <FileToPdf tool={tool} accept=".pptx,application/vnd.openxmlformats-officedocument.presentationml.presentation" hint="PowerPoint .pptx · up to 50 MB"
    note="Redraws each slide with its text boxes, pictures, tables and colours in place. Theme designs, charts and animations aren’t reproduced."
    convert={async (file) => {
      const { pptxToPdf } = await office();
      const result = await pptxToPdf(await readBytes(file));
      downloadPdf(result.pdf, `${baseName(file.name)}.pdf`);
      return `Converted ${result.slides} ${result.slides === 1 ? "slide" : "slides"}.${result.skippedImages ? ` ${result.skippedImages} image${result.skippedImages === 1 ? " was" : "s were"} in an unsupported format and left out.` : ""}`;
    }} />;
}

/** Paste-or-upload text tools (Text to PDF, HTML to PDF). */
function PasteOrUpload({ tool, accept, hint, placeholder, toPdf, preview }: {
  tool: DshTool; accept: string; hint: string; placeholder: string; preview?: boolean;
  toPdf: (source: string) => Promise<{ bytes: Uint8Array; title?: string }>;
}) {
  const runner = useToolRunner();
  const [source, setSource] = useState("");
  const [fileName, setFileName] = useState("document");
  return <ToolPage tool={tool}>
    <label className="case-input-label">Paste your content, or upload a file below
      <textarea value={source} onChange={(e) => setSource(e.target.value)} placeholder={placeholder} rows={10} spellCheck={!preview} />
    </label>
    <FileDrop accept={accept} onFiles={async (files) => { runner.reset(); setSource(await files[0].text()); setFileName(baseName(files[0].name)); }} onError={runner.setError} title="Or upload a file" hint={hint} />
    {/* sandbox="" disables scripts, forms, popups and same-origin access, so pasted HTML can’t run or reach the page. */}
    {preview && source.trim() && <div className="tk-preview"><span>Preview</span><iframe title="HTML preview" sandbox="" srcDoc={source} /></div>}
    <Messages error={runner.error} status={runner.status} />
    <RunButton onClick={() => runner.run(async () => {
      const { bytes, title } = await toPdf(source);
      downloadPdf(bytes, `${(title || fileName).replace(/[\\/:*?"<>|]+/g, "-").slice(0, 80)}.pdf`);
    })} disabled={!source.trim()} working={runner.working} workingLabel="Creating PDF…">Create PDF</RunButton>
  </ToolPage>;
}

export function TextToPdfTool({ tool }: { tool: DshTool }) {
  return <PasteOrUpload tool={tool} accept=".txt,.md,text/plain" hint="Plain text .txt" placeholder="Type or paste text here. Leave a blank line between paragraphs."
    toPdf={async (source) => { const { blocksToPdf, textToBlocks } = await layout(); return { bytes: await blocksToPdf(textToBlocks(source)) }; }} />;
}

export function HtmlToPdfTool({ tool }: { tool: DshTool }) {
  return <PasteOrUpload tool={tool} preview accept=".html,.htm,text/html" hint="HTML file" placeholder={"<h1>Title</h1>\n<p>Your content…</p>"}
    toPdf={async (source) => {
      const [{ blocksToPdf }, { htmlToBlocks }] = await Promise.all([layout(), htmlBlocks()]);
      const { blocks, title } = htmlToBlocks(source);
      if (!blocks.length) throw new Error("There’s no readable content in this HTML.");
      return { bytes: await blocksToPdf(blocks, { size: "a4" }, title), title };
    }} />;
}

