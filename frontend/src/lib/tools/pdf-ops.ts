/**
 * PDF operations for the DSH toolkit. Pure functions: bytes in, bytes out, no DOM access,
 * so they run in the browser and can be exercised from Node in tests.
 * Loaded on demand by the tool UI (dynamic import) to keep page bundles small.
 */
import {
  degrees, EncryptedPDFError, PDFArray, PDFDict, PDFDocument, PDFName, PDFOperator, PDFOperatorNames, PDFRawStream, PDFRef,
  PDFStream, rgb, StandardFonts, decodePDFRawStream, type PDFPage,
} from "@cantoo/pdf-lib";

type PDFOperatorArg = Parameters<typeof PDFOperator.of>[1] extends (infer A)[] | undefined ? A : never;

const PDF_PRODUCER = "Digital Services Hub Tools";

export class ToolError extends Error {}

/** Loads a PDF, translating library failures into messages a customer can act on. */
export async function loadPdf(bytes: Uint8Array, options: { password?: string; tolerant?: boolean } = {}): Promise<PDFDocument> {
  try {
    const doc = await PDFDocument.load(bytes, {
      password: options.password,
      updateMetadata: false,
      throwOnInvalidObject: !options.tolerant,
    });
    return doc;
  } catch (error) {
    if (error instanceof EncryptedPDFError || /encrypt|password/i.test(String((error as Error)?.message))) {
      throw new ToolError(options.password
        ? "That password didn’t open this PDF. Check it and try again."
        : "This PDF is password-protected. Unlock it first with the Unlock PDF tool.");
    }
    throw new ToolError("This file couldn’t be read as a PDF. If it’s damaged, try the Repair PDF tool.");
  }
}

async function save(doc: PDFDocument, options: { objectStreams?: boolean } = {}): Promise<Uint8Array> {
  doc.setProducer(PDF_PRODUCER);
  doc.setModificationDate(new Date());
  return doc.save({ useObjectStreams: options.objectStreams ?? true });
}

async function copyInto(target: PDFDocument, source: PDFDocument, indices: number[]): Promise<void> {
  const pages = await target.copyPages(source, indices);
  pages.forEach((page) => target.addPage(page));
}

// ── Organise ────────────────────────────────────────────────────────────────────────────

export async function mergePdfs(files: Uint8Array[]): Promise<Uint8Array> {
  if (files.length < 2) throw new ToolError("Add at least two PDFs to merge.");
  const merged = await PDFDocument.create();
  for (const bytes of files) {
    const source = await loadPdf(bytes);
    await copyInto(merged, source, source.getPageIndices());
  }
  return save(merged);
}

export async function pageCount(bytes: Uint8Array): Promise<number> {
  return (await loadPdf(bytes)).getPageCount();
}

export async function splitPdf(bytes: Uint8Array): Promise<Uint8Array[]> {
  const source = await loadPdf(bytes);
  const parts: Uint8Array[] = [];
  for (const index of source.getPageIndices()) {
    const single = await PDFDocument.create();
    await copyInto(single, source, [index]);
    parts.push(await save(single));
  }
  return parts;
}

export async function extractPages(bytes: Uint8Array, indices: number[]): Promise<Uint8Array> {
  const source = await loadPdf(bytes);
  const output = await PDFDocument.create();
  await copyInto(output, source, indices);
  return save(output);
}

export async function removePages(bytes: Uint8Array, indices: number[]): Promise<Uint8Array> {
  const doc = await loadPdf(bytes);
  if (indices.length >= doc.getPageCount()) throw new ToolError("You can’t remove every page. Keep at least one.");
  [...indices].sort((a, b) => b - a).forEach((index) => doc.removePage(index));
  return save(doc);
}

export async function rotatePdf(bytes: Uint8Array, angle: 90 | 180 | 270, indices: number[] | null): Promise<Uint8Array> {
  const doc = await loadPdf(bytes);
  const targets = indices ?? doc.getPageIndices();
  for (const index of targets) {
    const page = doc.getPage(index);
    page.setRotation(degrees((page.getRotation().angle + angle) % 360));
  }
  return save(doc);
}

// ── Stamp ───────────────────────────────────────────────────────────────────────────────

export type NumberPosition = "bottom-center" | "bottom-right" | "bottom-left" | "top-center" | "top-right" | "top-left";

export async function addPageNumbers(bytes: Uint8Array, options: { position: NumberPosition; format: "n" | "page-n" | "n-of-total"; startAt: number; fontSize: number; skipFirst: boolean }): Promise<Uint8Array> {
  const doc = await loadPdf(bytes);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const pages = doc.getPages();
  const numbered = options.skipFirst ? pages.length - 1 : pages.length;
  pages.forEach((page, index) => {
    if (options.skipFirst && index === 0) return;
    const n = options.startAt + (options.skipFirst ? index - 1 : index);
    const label = options.format === "n" ? String(n) : options.format === "page-n" ? `Page ${n}` : `${n} of ${options.startAt + numbered - 1}`;
    const { x, y, width, height } = visibleBox(page);
    const textWidth = font.widthOfTextAtSize(label, options.fontSize);
    const margin = 28;
    const [vertical, horizontal] = options.position.split("-") as ["top" | "bottom", "left" | "center" | "right"];
    const tx = horizontal === "left" ? x + margin : horizontal === "right" ? x + width - margin - textWidth : x + (width - textWidth) / 2;
    const ty = vertical === "top" ? y + height - margin - options.fontSize : y + margin;
    page.drawText(label, { x: tx, y: ty, size: options.fontSize, font, color: rgb(0.2, 0.24, 0.32) });
  });
  return save(doc);
}

/** The area a viewer shows: the crop box if set, otherwise the media box. */
function visibleBox(page: PDFPage) {
  return page.getCropBox();
}

function hexToRgb(hex: string) {
  const value = Number.parseInt(hex.replace("#", ""), 16);
  return rgb(((value >> 16) & 255) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255);
}

/**
 * Draws a diagonal text watermark on each page. The drawing is wrapped in a standard
 * `/Artifact <</Subtype /Watermark>> BDC … EMC` marked-content section — the same tagging Acrobat
 * and Word use — so screen readers skip it and Remove Watermark can take it out again cleanly.
 */
export async function addWatermark(bytes: Uint8Array, options: { text: string; opacity: number; fontSize: number; color: string; diagonal: boolean }): Promise<Uint8Array> {
  const text = options.text.trim();
  if (!text) throw new ToolError("Enter the watermark text.");
  const doc = await loadPdf(bytes);
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  const safeText = sanitizeForFont(text, font.getCharacterSet());
  for (const page of doc.getPages()) {
    const { x, y, width, height } = visibleBox(page);
    const size = Math.min(options.fontSize, (Math.hypot(width, height) * 0.8) / Math.max(1, safeText.length * 0.6));
    const textWidth = font.widthOfTextAtSize(safeText, size);
    const angle = options.diagonal ? Math.atan2(height, width) : 0;
    const cx = x + width / 2;
    const cy = y + height / 2;
    // Start point such that the text's centre lands on the page centre after rotation.
    const sx = cx - (Math.cos(angle) * textWidth) / 2 + (Math.sin(angle) * size) / 3;
    const sy = cy - (Math.sin(angle) * textWidth) / 2 - (Math.cos(angle) * size) / 3;
    // BDC takes an inline property dictionary. pdf-lib’s operator typings omit PDFDict, but it serialises
    // like any other PDF object (covered by the add/remove watermark round-trip test).
    const marker = doc.context.obj({ Type: "Pagination", Subtype: "Watermark" }) as unknown as PDFOperatorArg;
    page.pushOperators(PDFOperator.of(PDFOperatorNames.BeginMarkedContentSequence, [PDFName.of("Artifact"), marker]));
    page.drawText(safeText, { x: sx, y: sy, size, font, color: hexToRgb(options.color), opacity: options.opacity, rotate: degrees((angle * 180) / Math.PI) });
    page.pushOperators(PDFOperator.of(PDFOperatorNames.EndMarkedContent));
  }
  return save(doc);
}

/** Removes watermark annotations and `/Artifact … /Watermark` marked content. Content baked into page drawings without tagging can’t be identified, so it is left alone. */
export async function removeWatermarks(bytes: Uint8Array): Promise<{ bytes: Uint8Array; annotations: number; artifacts: number }> {
  const doc = await loadPdf(bytes);
  let annotations = 0;
  let artifacts = 0;
  for (const page of doc.getPages()) {
    const annots = page.node.Annots();
    if (annots) {
      const kept = PDFArray.withContext(doc.context);
      for (let i = 0; i < annots.size(); i += 1) {
        const annot = annots.lookup(i, PDFDict);
        if (annot.get(PDFName.of("Subtype")) === PDFName.of("Watermark")) annotations += 1;
        else kept.push(annots.get(i));
      }
      page.node.set(PDFName.of("Annots"), kept);
    }
    const contents = page.node.get(PDFName.of("Contents"));
    const refs = contents instanceof PDFArray ? contents.asArray() : contents ? [contents] : [];
    for (const ref of refs) {
      const stream = ref instanceof PDFRef ? doc.context.lookup(ref) : ref;
      if (!(stream instanceof PDFStream)) continue;
      const raw = stream instanceof PDFRawStream ? decodePDFRawStream(stream).decode() : stream.getContents();
      const source = latin1Decode(raw);
      const { text, removed } = stripWatermarkArtifacts(source);
      if (!removed) continue;
      artifacts += removed;
      const replacement = doc.context.flateStream(latin1Encode(text));
      if (ref instanceof PDFRef) doc.context.assign(ref, replacement);
      else page.node.set(PDFName.of("Contents"), doc.context.register(replacement));
    }
  }
  return { bytes: await save(doc), annotations, artifacts };
}

/** Removes `/Artifact <<… /Watermark …>> BDC … EMC` sections, honouring nested marked content. Exported for tests. */
export function stripWatermarkArtifacts(content: string): { text: string; removed: number } {
  const opener = /\/Artifact\s*<<[^>]*\/Subtype\s*\/Watermark[^>]*>>\s*BDC/g;
  let result = "";
  let cursor = 0;
  let removed = 0;
  let match: RegExpExecArray | null;
  while ((match = opener.exec(content))) {
    let depth = 1;
    const tokens = /\b(BDC|BMC|EMC)\b/g;
    tokens.lastIndex = match.index + match[0].length;
    let end = -1;
    let token: RegExpExecArray | null;
    while ((token = tokens.exec(content))) {
      depth += token[1] === "EMC" ? -1 : 1;
      if (depth === 0) { end = token.index + 3; break; }
    }
    if (end < 0) break;
    result += content.slice(cursor, match.index);
    cursor = end;
    opener.lastIndex = end;
    removed += 1;
  }
  return { text: result + content.slice(cursor), removed };
}

function latin1Decode(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 1) text += String.fromCharCode(bytes[i]);
  return text;
}

function latin1Encode(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i) & 255;
  return bytes;
}

// ── Page geometry ───────────────────────────────────────────────────────────────────────

/** Trims each side by the given number of points (1 mm = 2.835 pt) by setting the crop box. */
export async function cropPdf(bytes: Uint8Array, margins: { top: number; right: number; bottom: number; left: number }): Promise<Uint8Array> {
  const doc = await loadPdf(bytes);
  for (const page of doc.getPages()) {
    const { x, y, width, height } = page.getMediaBox();
    const w = width - margins.left - margins.right;
    const h = height - margins.top - margins.bottom;
    if (w < 36 || h < 36) throw new ToolError("Those margins are larger than the page. Try smaller values.");
    page.setCropBox(x + margins.left, y + margins.bottom, w, h);
    page.setTrimBox(x + margins.left, y + margins.bottom, w, h);
  }
  return save(doc);
}

// ── Security ────────────────────────────────────────────────────────────────────────────

export async function protectPdf(bytes: Uint8Array, password: string, allowPrinting: boolean): Promise<Uint8Array> {
  if (password.length < 4) throw new ToolError("Use a password of at least 4 characters.");
  const doc = await loadPdf(bytes);
  // @cantoo/pdf-lib 2.11 encrypts Info-dictionary strings twice, so readers show the title/producer as
  // garbage. Dropping the Info dictionary keeps protected files clean (verified by decrypting with qpdf).
  doc.context.trailerInfo.Info = undefined;
  // Owner password is random: nobody (including DSH) can lift the restrictions without re-creating the file.
  const ownerPassword = Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, "0")).join("");
  doc.encrypt({
    userPassword: password,
    ownerPassword,
    permissions: { printing: allowPrinting ? "highResolution" : undefined, modifying: false, copying: false, annotating: false, fillingForms: true, contentAccessibility: true, documentAssembly: false },
  });
  return doc.save({ useObjectStreams: false });
}

export async function unlockPdf(bytes: Uint8Array, password: string): Promise<Uint8Array> {
  const doc = await loadPdf(bytes, { password });
  return save(doc);
}

// ── Repair & size ───────────────────────────────────────────────────────────────────────

/** Re-reads the file tolerantly and writes a fresh cross-reference table. Returns null if the structure is beyond structural repair. */
export async function repairPdfStructure(bytes: Uint8Array): Promise<Uint8Array | null> {
  try {
    const doc = await loadPdf(bytes, { tolerant: true });
    if (doc.getPageCount() === 0) return null;
    const rebuilt = await PDFDocument.create();
    await copyInto(rebuilt, doc, doc.getPageIndices());
    return save(rebuilt);
  } catch (error) {
    if (error instanceof ToolError && /password/i.test(error.message)) throw error;
    return null;
  }
}

/** Lossless optimisation: drops unused objects and packs the rest into compressed object streams. */
export async function compressPdfLossless(bytes: Uint8Array): Promise<Uint8Array> {
  const source = await loadPdf(bytes);
  const fresh = await PDFDocument.create();
  await copyInto(fresh, source, source.getPageIndices());
  const title = source.getTitle();
  if (title) fresh.setTitle(title);
  return save(fresh, { objectStreams: true });
}

/** Builds a PDF from page images (used by strong compression and repair fallback). */
export async function pdfFromJpegPages(pages: { jpeg: Uint8Array; width: number; height: number }[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (const item of pages) {
    const image = await doc.embedJpg(item.jpeg);
    const page = doc.addPage([item.width, item.height]);
    page.drawImage(image, { x: 0, y: 0, width: item.width, height: item.height });
  }
  return save(doc);
}

// ── Editing ─────────────────────────────────────────────────────────────────────────────

export type TextStamp = { pageIndex: number; x: number; y: number; text: string; size: number; color: string; bold: boolean };

/** Writes text at PDF user-space coordinates (already converted from screen space by pdf.js). */
export async function stampText(bytes: Uint8Array, stamps: TextStamp[]): Promise<Uint8Array> {
  const doc = await loadPdf(bytes);
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  for (const stamp of stamps) {
    const page = doc.getPage(stamp.pageIndex);
    const font = stamp.bold ? bold : regular;
    const rotation = page.getRotation().angle % 360;
    const lines = sanitizeForFont(stamp.text, font.getCharacterSet()).split(/\r?\n/);
    lines.forEach((line, i) => {
      // Offset each line "down" relative to how the viewer displays the page.
      const step = (i + 1) * stamp.size * 1.2 - stamp.size * 0.25;
      const [dx, dy] = rotation === 90 ? [step, 0] : rotation === 180 ? [0, step] : rotation === 270 ? [-step, 0] : [0, -step];
      page.drawText(line, { x: stamp.x + dx, y: stamp.y + dy, size: stamp.size, font, color: hexToRgb(stamp.color), rotate: degrees(rotation) });
    });
  }
  return save(doc);
}

/** Replaces characters a standard PDF font can’t draw (e.g. emoji) so export never fails. */
export function sanitizeForFont(text: string, supported: number[]): string {
  const set = new Set(supported);
  return Array.from(text.normalize("NFC"), (char) => {
    if (char === "\n" || char === "\r") return char;
    if (char === "\t") return "    ";
    const code = char.codePointAt(0)!;
    return set.has(code) ? char : (FALLBACKS[char] ?? "?");
  }).join("");
}

const FALLBACKS: Record<string, string> = { "−": "-", "‐": "-", "‑": "-", " ": " ", " ": " ", " ": " ", "→": "->", "←": "<-", "✓": "v", "✔": "v", "✕": "x" };
