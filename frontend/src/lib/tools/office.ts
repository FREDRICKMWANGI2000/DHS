/**
 * Office document readers for the toolkit (browser-only: uses DOMParser).
 * Heavy libraries (mammoth, JSZip, read-excel-file) are imported lazily inside each function.
 */
import { PDFDocument, rgb, StandardFonts, type PDFFont, type PDFImage, type PDFPage } from "@cantoo/pdf-lib";
import { sanitizeForFont, ToolError } from "./pdf-ops";

// ── Word ────────────────────────────────────────────────────────────────────────────────

export async function docxToHtml(bytes: Uint8Array): Promise<string> {
  const mammoth = await import("mammoth");
  try {
    const result = await mammoth.convertToHtml({ arrayBuffer: bytes.slice().buffer as ArrayBuffer });
    return result.value;
  } catch {
    throw new ToolError("This file couldn’t be read as a Word document. Save it as .docx (Word 2007 or newer) and try again.");
  }
}

// ── Spreadsheets ────────────────────────────────────────────────────────────────────────

export type SheetTable = { name: string; rows: string[][] };

/** RFC 4180 CSV parser: quoted fields, escaped quotes, commas/newlines inside quotes. Detects ; and tab delimiters. */
export function parseCsv(text: string): string[][] {
  const source = text.replace(/^﻿/, "");
  const firstLine = source.split(/\r?\n/, 1)[0] ?? "";
  const delimiter = [",", ";", "\t"].sort((a, b) => firstLine.split(b).length - firstLine.split(a).length)[0];
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (quoted) {
      if (char === "\"" && source[i + 1] === "\"") { field += "\""; i += 1; }
      else if (char === "\"") quoted = false;
      else field += char;
    } else if (char === "\"" && field === "") quoted = true;
    else if (char === delimiter) { row.push(field); field = ""; }
    else if (char === "\n" || char === "\r") {
      if (char === "\r" && source[i + 1] === "\n") i += 1;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += char;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((cell) => cell.trim()));
}

function cellToText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toLocaleDateString("en-KE", { year: "numeric", month: "short", day: "numeric" });
  if (typeof value === "number") return new Intl.NumberFormat("en-KE", { maximumFractionDigits: 6 }).format(value);
  return String(value);
}

export async function readSpreadsheet(file: File): Promise<SheetTable[]> {
  if (/\.csv$/i.test(file.name) || file.type === "text/csv") return [{ name: file.name.replace(/\.csv$/i, ""), rows: parseCsv(await file.text()) }];
  const { default: readXlsxFile } = await import("read-excel-file/browser");
  try {
    const sheets = await readXlsxFile(file);
    return sheets.map((sheet) => ({
      name: sheet.sheet,
      // Drop trailing empty columns so wide-but-sparse sheets still fit the page.
      rows: trimEmptyColumns(sheet.data.map((row) => row.map(cellToText))).filter((r) => r.some((c) => c.trim())),
    })).filter((sheet) => sheet.rows.length);
  } catch {
    throw new ToolError("This file couldn’t be read as an Excel workbook. Use .xlsx (Excel 2007 or newer) or .csv.");
  }
}

function trimEmptyColumns(rows: string[][]): string[][] {
  const used = rows.reduce((max, row) => { let last = row.length; while (last > 0 && !row[last - 1]?.trim()) last -= 1; return Math.max(max, last); }, 0);
  return rows.map((row) => row.slice(0, used));
}

// ── PowerPoint ──────────────────────────────────────────────────────────────────────────

const EMU_PER_PT = 12700;
type Box = { x: number; y: number; w: number; h: number };
type Para = { runs: { text: string; bold: boolean; italic: boolean; size?: number; color?: string }[]; align: "l" | "ctr" | "r"; bullet: boolean; level: number };

// OOXML is namespaced (p:, a:, r:). Match on the unprefixed local name so lookups work regardless of
// prefix choice or DOM implementation.
const local = (el: Element) => el.localName.replace(/^.*:/, "");
const ns = (el: Element | Document, name: string) => Array.from(el.getElementsByTagName("*")).filter((e) => local(e) === name);
const elements = (el: Element) => Array.from(el.childNodes).filter((n): n is Element => n.nodeType === 1);
const child = (el: Element | null | undefined, name: string) => (el ? elements(el).find((c) => local(c) === name) ?? null : null);
const R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const relAttr = (el: Element | undefined, name: string) => el?.getAttribute(`r:${name}`) ?? el?.getAttributeNS(R_NS, name) ?? undefined;
const xml = (text: string) => new DOMParser().parseFromString(text, "application/xml");

function readXfrm(spPr: Element | null): Box | null {
  const xfrm = child(spPr, "xfrm");
  const off = child(xfrm, "off");
  const ext = child(xfrm, "ext");
  if (!off || !ext) return null;
  return { x: Number(off.getAttribute("x")) / EMU_PER_PT, y: Number(off.getAttribute("y")) / EMU_PER_PT, w: Number(ext.getAttribute("cx")) / EMU_PER_PT, h: Number(ext.getAttribute("cy")) / EMU_PER_PT };
}

function placeholderOf(shape: Element): { type: string; idx: string } | null {
  const ph = ns(shape, "ph")[0];
  if (!ph) return null;
  return { type: ph.getAttribute("type") ?? "body", idx: ph.getAttribute("idx") ?? "" };
}

function srgb(el: Element | null): string | undefined {
  const fill = el ? ns(el, "srgbClr")[0] : undefined;
  return fill?.getAttribute("val") ?? undefined;
}

function readParagraphs(txBody: Element, isTitle: boolean, isBody: boolean): Para[] {
  return elements(txBody).filter((c) => local(c) === "p").map((p) => {
    const pPr = child(p, "pPr");
    const runs = elements(p).filter((c) => ["r", "fld", "br"].includes(local(c))).map((r) => {
      if (local(r) === "br") return { text: "\n", bold: false, italic: false };
      const rPr = child(r, "rPr");
      const sz = rPr?.getAttribute("sz");
      return {
        text: child(r, "t")?.textContent ?? "",
        bold: rPr?.getAttribute("b") === "1" || isTitle,
        italic: rPr?.getAttribute("i") === "1",
        size: sz ? Number(sz) / 100 : undefined,
        color: srgb(child(rPr, "solidFill")),
      };
    });
    const noBullet = !!child(pPr, "buNone");
    const explicitBullet = !!child(pPr, "buChar") || !!child(pPr, "buAutoNum");
    return { runs, align: (pPr?.getAttribute("algn") as Para["align"]) ?? "l", bullet: explicitBullet || (isBody && !noBullet), level: Number(pPr?.getAttribute("lvl") ?? 0) };
  });
}

async function zipText(zip: import("jszip"), path: string): Promise<string | null> {
  const file = zip.file(path);
  return file ? file.async("text") : null;
}

function resolvePath(base: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const parts = base.split("/").slice(0, -1);
  for (const segment of target.split("/")) {
    if (segment === "..") parts.pop();
    else if (segment !== ".") parts.push(segment);
  }
  return parts.join("/");
}

async function relationships(zip: import("jszip"), partPath: string): Promise<Map<string, string>> {
  const relsPath = partPath.replace(/([^/]+)$/, "_rels/$1.rels");
  const text = await zipText(zip, relsPath);
  const map = new Map<string, string>();
  if (!text) return map;
  for (const rel of ns(xml(text), "Relationship")) map.set(rel.getAttribute("Id")!, resolvePath(partPath, rel.getAttribute("Target")!));
  return map;
}

/** Placeholder geometry inherited from slide layout, then master. */
async function placeholderGeometry(zip: import("jszip"), layoutPath: string | undefined) {
  const map = new Map<string, Box>();
  const visit = async (path: string | undefined, depth: number) => {
    if (!path || depth > 1) return;
    const text = await zipText(zip, path);
    if (!text) return;
    const doc = xml(text);
    for (const sp of ns(doc, "sp")) {
      const ph = placeholderOf(sp);
      const box = readXfrm(child(sp, "spPr"));
      if (!ph || !box) continue;
      for (const key of [`idx:${ph.idx}`, `type:${ph.type}`]) if (ph.idx || key.startsWith("type")) if (!map.has(key)) map.set(key, box);
    }
    const rels = await relationships(zip, path);
    const master = [...rels.values()].find((target) => /slideMasters\/slideMaster\d+\.xml$/.test(target));
    await visit(master, depth + 1);
  };
  await visit(layoutPath, 0);
  return map;
}

class SlideDrawer {
  constructor(private page: PDFPage, private fonts: { regular: PDFFont; bold: PDFFont; italic: PDFFont; boldItalic: PDFFont }, private height: number) {}

  private font(bold: boolean, italic: boolean) {
    return bold && italic ? this.fonts.boldItalic : bold ? this.fonts.bold : italic ? this.fonts.italic : this.fonts.regular;
  }

  fill(box: Box, hex: string) {
    this.page.drawRectangle({ x: box.x, y: this.height - box.y - box.h, width: box.w, height: box.h, color: hexColor(hex) });
  }

  image(img: PDFImage, box: Box) {
    this.page.drawImage(img, { x: box.x, y: this.height - box.y - box.h, width: box.w, height: box.h });
  }

  /** Lays text into the box, shrinking the font until it fits (like PowerPoint's autofit). */
  text(paras: Para[], box: Box, defaultSize: number, scale: number, anchor: "t" | "ctr" | "b" = "t") {
    const inset = 7.2;
    const width = Math.max(10, box.w - inset * 2);
    for (let shrink = 1; shrink >= 0.4; shrink -= 0.08) {
      const lines = this.layout(paras, width, defaultSize, scale * shrink);
      const total = lines.reduce((sum, l) => sum + l.height, 0);
      if (total <= box.h - inset * 2 || shrink - 0.08 < 0.4) {
        const free = Math.max(0, box.h - inset * 2 - total);
        let y = this.height - box.y - inset - (anchor === "ctr" ? free / 2 : anchor === "b" ? free : 0);
        for (const line of lines) {
          y -= line.height;
          const lineWidth = line.segments.reduce((s, seg) => s + seg.width, 0);
          let x = box.x + inset + line.indent + (line.align === "ctr" ? (width - line.indent - lineWidth) / 2 : line.align === "r" ? width - line.indent - lineWidth : 0);
          for (const seg of line.segments) {
            if (seg.text.trim()) this.page.drawText(seg.text, { x, y: y + line.height * 0.22, size: seg.size, font: seg.font, color: seg.color ? hexColor(seg.color) : rgb(0.1, 0.12, 0.18) });
            x += seg.width;
          }
        }
        return;
      }
    }
  }

  private layout(paras: Para[], width: number, defaultSize: number, scale: number) {
    type Seg = { text: string; font: PDFFont; size: number; width: number; color?: string };
    type Line = { segments: Seg[]; height: number; indent: number; align: Para["align"] };
    const lines: Line[] = [];
    for (const para of paras) {
      const hasText = para.runs.some((r) => r.text.trim());
      const baseIndent = para.level * 18;
      const firstSize = (para.runs[0]?.size ?? defaultSize) * scale;
      const bullet = para.bullet && hasText ? "\u2022  " : "";
      const bulletWidth = bullet ? this.fonts.regular.widthOfTextAtSize(bullet, firstSize) : 0;
      // Hanging indent: wrapped lines align with the text, not the bullet.
      let indent = baseIndent;
      let segments: Seg[] = bullet ? [{ text: bullet, font: this.fonts.regular, size: firstSize, width: bulletWidth, color: para.runs[0]?.color }] : [];
      let lineWidth = bulletWidth;
      let lineSize = defaultSize * scale;
      const push = () => {
        lines.push({ segments, height: lineSize * 1.2, indent, align: para.align });
        segments = []; lineWidth = 0; indent = baseIndent + bulletWidth; lineSize = defaultSize * scale;
      };
      for (const run of para.runs) {
        const size = (run.size ?? defaultSize) * scale;
        const font = this.font(run.bold, run.italic);
        for (const word of sanitizeForFont(run.text, font.getCharacterSet()).split(/(\s+|\n)/)) {
          if (!word) continue;
          if (word === "\n") { push(); continue; }
          const w = font.widthOfTextAtSize(word, size);
          if (word.trim() && lineWidth > 0 && lineWidth + w > width - indent) push();
          if (!word.trim() && lineWidth === 0) continue;
          segments.push({ text: word, font, size, width: w, color: run.color });
          lineWidth += w;
          lineSize = Math.max(lineSize, size);
        }
      }
      if (segments.length || !hasText) push();
    }
    return lines;
  }
}

function hexColor(hex: string) {
  const v = Number.parseInt(hex, 16);
  return rgb(((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255);
}

/**
 * Converts a .pptx to PDF by redrawing each slide: positioned text boxes (with autofit),
 * pictures (PNG/JPEG), tables and solid shape fills. Themes, gradients, charts and
 * animations are not reproduced.
 */
export async function pptxToPdf(bytes: Uint8Array): Promise<{ pdf: Uint8Array; slides: number; skippedImages: number }> {
  const { default: JSZip } = await import("jszip");
  let zip: import("jszip");
  try { zip = await JSZip.loadAsync(bytes); } catch { throw new ToolError("This file couldn’t be read as a PowerPoint presentation. Save it as .pptx and try again."); }
  const presentationText = await zipText(zip, "ppt/presentation.xml");
  if (!presentationText) throw new ToolError("This doesn’t look like a PowerPoint (.pptx) file. Older .ppt files need to be saved as .pptx first.");
  const presentation = xml(presentationText);
  const size = ns(presentation, "sldSz")[0];
  const width = size ? Number(size.getAttribute("cx")) / EMU_PER_PT : 960;
  const height = size ? Number(size.getAttribute("cy")) / EMU_PER_PT : 540;
  const presRels = await relationships(zip, "ppt/presentation.xml");
  const slidePaths = ns(presentation, "sldId").map((s) => presRels.get(relAttr(s, "id") ?? "")).filter((p): p is string => !!p);

  const doc = await PDFDocument.create();
  doc.setProducer("Digital Services Hub Tools");
  const fonts = {
    regular: await doc.embedFont(StandardFonts.Helvetica), bold: await doc.embedFont(StandardFonts.HelveticaBold),
    italic: await doc.embedFont(StandardFonts.HelveticaOblique), boldItalic: await doc.embedFont(StandardFonts.HelveticaBoldOblique),
  };
  const imageCache = new Map<string, PDFImage | null>();
  let skippedImages = 0;

  for (const slidePath of slidePaths) {
    const slideText = await zipText(zip, slidePath);
    if (!slideText) continue;
    const slide = xml(slideText);
    const rels = await relationships(zip, slidePath);
    const layoutPath = [...rels.values()].find((t) => /slideLayouts\/slideLayout\d+\.xml$/.test(t));
    const inherited = await placeholderGeometry(zip, layoutPath);
    const page = doc.addPage([width, height]);
    const drawer = new SlideDrawer(page, fonts, height);

    const bg = ns(slide, "bg")[0];
    const bgColor = bg ? srgb(child(child(bg, "bgPr"), "solidFill")) : undefined;
    if (bgColor) drawer.fill({ x: 0, y: 0, w: width, h: height }, bgColor);

    const spTree = ns(slide, "spTree")[0];
    if (!spTree) continue;
    let fallbackY = 40;
    const visit = async (container: Element, map: (b: Box) => Box) => {
      for (const node of elements(container)) {
        if (local(node) === "grpSp") {
          const grpPr = child(node, "grpSpPr");
          const xfrm = child(grpPr, "xfrm");
          const off = child(xfrm, "off"), ext = child(xfrm, "ext"), chOff = child(xfrm, "chOff"), chExt = child(xfrm, "chExt");
          if (off && ext && chOff && chExt) {
            const g = { x: +off.getAttribute("x")! / EMU_PER_PT, y: +off.getAttribute("y")! / EMU_PER_PT, w: +ext.getAttribute("cx")! / EMU_PER_PT, h: +ext.getAttribute("cy")! / EMU_PER_PT };
            const c = { x: +chOff.getAttribute("x")! / EMU_PER_PT, y: +chOff.getAttribute("y")! / EMU_PER_PT, w: +chExt.getAttribute("cx")! / EMU_PER_PT || 1, h: +chExt.getAttribute("cy")! / EMU_PER_PT || 1 };
            await visit(node, (b) => map({ x: g.x + (b.x - c.x) * (g.w / c.w), y: g.y + (b.y - c.y) * (g.h / c.h), w: b.w * (g.w / c.w), h: b.h * (g.h / c.h) }));
          } else await visit(node, map);
          continue;
        }
        if (local(node) === "sp") {
          const ph = placeholderOf(node);
          const own = readXfrm(child(node, "spPr"));
          const box = own ?? (ph ? inherited.get(`idx:${ph.idx}`) ?? inherited.get(`type:${ph.type}`) : undefined) ?? null;
          const isTitle = !!ph && (ph.type === "title" || ph.type === "ctrTitle");
          const isBody = !!ph && (ph.type === "body" || (ph.type !== "title" && ph.type !== "ctrTitle" && ph.type !== "subTitle" && !!ph.idx && ph.type !== "sldNum" && ph.type !== "dt" && ph.type !== "ftr"));
          if (ph && ["sldNum", "dt", "ftr"].includes(ph.type)) continue;
          const resolved = box ? map(box) : { x: 40, y: (fallbackY += 0), w: width - 80, h: isTitle ? 70 : height - fallbackY - 30 };
          if (!box) fallbackY += isTitle ? 80 : 0;
          const fill = srgb(child(child(node, "spPr"), "solidFill"));
          if (fill) drawer.fill(resolved, fill);
          const txBody = child(node, "txBody");
          if (txBody) {
            const scaleAttr = ns(txBody, "normAutofit")[0]?.getAttribute("fontScale");
            const scale = scaleAttr ? Number(scaleAttr) / 100000 : 1;
            const paras = readParagraphs(txBody, isTitle, isBody);
            const anchorAttr = child(txBody, "bodyPr")?.getAttribute("anchor");
            const anchor = anchorAttr === "ctr" || anchorAttr === "b" ? anchorAttr : ph?.type === "ctrTitle" ? "b" : "t";
            if (paras.some((p) => p.runs.some((r) => r.text.trim()))) drawer.text(paras, resolved, isTitle ? (ph?.type === "ctrTitle" ? 44 : 32) : ph?.type === "subTitle" ? 22 : isBody ? 20 : 18, scale, anchor);
          }
          continue;
        }
        if (local(node) === "pic") {
          const box = readXfrm(child(node, "spPr"));
          const embed = relAttr(ns(node, "blip")[0], "embed");
          const target = embed ? rels.get(embed) : undefined;
          if (!box || !target) continue;
          if (!imageCache.has(target)) {
            const data = await zip.file(target)?.async("uint8array");
            let image: PDFImage | null = null;
            try {
              if (data && /\.png$/i.test(target)) image = await doc.embedPng(data);
              else if (data && /\.jpe?g$/i.test(target)) image = await doc.embedJpg(data);
            } catch { image = null; }
            imageCache.set(target, image);
          }
          const image = imageCache.get(target);
          if (image) drawer.image(image, map(box)); else skippedImages += 1;
          continue;
        }
        if (local(node) === "graphicFrame") {
          const table = ns(node, "tbl")[0];
          const xfrm = child(node, "xfrm");
          const off = child(xfrm, "off"), ext = child(xfrm, "ext");
          if (!table || !off || !ext) continue;
          const box = map({ x: +off.getAttribute("x")! / EMU_PER_PT, y: +off.getAttribute("y")! / EMU_PER_PT, w: +ext.getAttribute("cx")! / EMU_PER_PT, h: +ext.getAttribute("cy")! / EMU_PER_PT });
          const rows = ns(table, "tr");
          const rowHeight = box.h / Math.max(1, rows.length);
          rows.forEach((tr, r) => {
            const cells = elements(tr).filter((c) => local(c) === "tc");
            const cellWidth = box.w / Math.max(1, cells.length);
            cells.forEach((tc, c) => {
              const cellBox = { x: box.x + c * cellWidth, y: box.y + r * rowHeight, w: cellWidth, h: rowHeight };
              page.drawRectangle({ x: cellBox.x, y: height - cellBox.y - cellBox.h, width: cellBox.w, height: cellBox.h, borderColor: rgb(0.8, 0.83, 0.88), borderWidth: 0.6, color: r === 0 ? rgb(0.93, 0.95, 0.99) : undefined });
              const txBody = child(tc, "txBody");
              if (txBody) drawer.text(readParagraphs(txBody, r === 0, false), cellBox, 12, 1, "ctr");
            });
          });
        }
      }
    };
    await visit(spTree, (b) => b);
  }
  if (!doc.getPageCount()) throw new ToolError("No slides were found in this presentation.");
  return { pdf: await doc.save({ useObjectStreams: true }), slides: doc.getPageCount(), skippedImages };
}

// ── PDF text -> Word ────────────────────────────────────────────────────────────────────

/** Builds a .docx from extracted paragraphs, one Word page per PDF page. */
export async function paragraphsToDocx(pages: string[][], title: string): Promise<Blob> {
  const { Document, Packer, Paragraph, TextRun, PageBreak } = await import("docx");
  const children = pages.flatMap((paragraphs, pageIndex) => [
    ...paragraphs.map((text) => new Paragraph({ children: [new TextRun({ text, font: "Calibri", size: 22 })], spacing: { after: 160, line: 300 } })),
    ...(pageIndex < pages.length - 1 ? [new Paragraph({ children: [new PageBreak()] })] : []),
  ]);
  const doc = new Document({ creator: "Digital Services Hub Tools", title, sections: [{ children }] });
  return Packer.toBlob(doc);
}
