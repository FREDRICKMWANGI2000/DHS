/**
 * pdf.js-backed rendering and text extraction (browser-only). pdf.js tolerates far more broken
 * files than pdf-lib, so it doubles as the fallback reader for Repair PDF.
 */
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import { ToolError } from "./pdf-ops";

let pdfjsPromise: Promise<typeof import("pdfjs-dist")> | null = null;

async function pdfjs() {
  pdfjsPromise ??= import("pdfjs-dist").then((lib) => {
    lib.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString();
    return lib;
  });
  return pdfjsPromise;
}

export async function openPdf(bytes: Uint8Array, password?: string): Promise<PDFDocumentProxy> {
  const lib = await pdfjs();
  try {
    // pdf.js transfers the buffer to its worker, so hand it a copy and keep the caller's bytes intact.
    return await lib.getDocument({ data: bytes.slice(), password }).promise;
  } catch (error) {
    const name = (error as { name?: string })?.name;
    if (name === "PasswordException") throw new ToolError(password ? "That password didn’t open this PDF." : "This PDF is password-protected. Unlock it first with the Unlock PDF tool.");
    throw new ToolError("This file couldn’t be opened as a PDF.");
  }
}

export async function renderPage(page: PDFPageProxy, scale: number): Promise<HTMLCanvasElement> {
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const context = canvas.getContext("2d")!;
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvas, canvasContext: context, viewport }).promise;
  return canvas;
}

export function canvasToBytes(canvas: HTMLCanvasElement, type: "image/jpeg" | "image/png" | "image/webp", quality?: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => canvas.toBlob(async (blob) => {
    if (!blob) return reject(new ToolError("Your browser couldn’t create the image."));
    resolve(new Uint8Array(await blob.arrayBuffer()));
  }, type, quality));
}

/** Renders every page to JPEG at a target DPI. Page size in points is kept so PDFs rebuilt from these keep their dimensions. */
export async function rasterizePages(doc: PDFDocumentProxy, dpi: number, quality: number, onProgress?: (done: number, total: number) => void) {
  const pages: { jpeg: Uint8Array; width: number; height: number }[] = [];
  for (let n = 1; n <= doc.numPages; n += 1) {
    const page = await doc.getPage(n);
    const base = page.getViewport({ scale: 1 });
    const canvas = await renderPage(page, dpi / 72);
    pages.push({ jpeg: await canvasToBytes(canvas, "image/jpeg", quality), width: base.width, height: base.height });
    canvas.width = canvas.height = 0;
    page.cleanup();
    onProgress?.(n, doc.numPages);
  }
  return pages;
}

/** Extracts text per page, rebuilding lines from glyph positions and paragraphs from vertical gaps. */
export async function extractParagraphs(doc: PDFDocumentProxy): Promise<string[][]> {
  const pages: string[][] = [];
  for (let n = 1; n <= doc.numPages; n += 1) {
    const page = await doc.getPage(n);
    const content = await page.getTextContent();
    type Item = { str: string; transform: number[]; hasEOL?: boolean; height?: number };
    const items = (content.items as Item[]).filter((item) => typeof item.str === "string");
    const lines: { y: number; text: string; size: number }[] = [];
    let current: { y: number; text: string; size: number } | null = null;
    for (const item of items) {
      const y = item.transform[5];
      const size = Math.abs(item.transform[3]) || item.height || 10;
      if (!current || Math.abs(current.y - y) > size * 0.5) {
        if (current) lines.push(current);
        current = { y, text: item.str, size };
      } else current.text += item.str; // pdf.js emits inter-word spaces as their own items
      if (item.hasEOL) { lines.push(current); current = null; }
    }
    if (current) lines.push(current);
    const paragraphs: string[] = [];
    let buffer = "";
    lines.forEach((line, i) => {
      const gap = i > 0 ? lines[i - 1].y - line.y : 0;
      if (i > 0 && gap > line.size * 1.8 && buffer) { paragraphs.push(buffer.trim()); buffer = ""; }
      buffer += (buffer && !buffer.endsWith("-") ? " " : "") + line.text.trim();
    });
    if (buffer.trim()) paragraphs.push(buffer.trim());
    pages.push(paragraphs.filter(Boolean));
    page.cleanup();
  }
  return pages;
}
