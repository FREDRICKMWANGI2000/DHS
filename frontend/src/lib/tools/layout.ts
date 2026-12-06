/**
 * A small typesetting engine: structured blocks -> paginated PDF (A4 or slide/landscape pages).
 * Shared by Text, Word, HTML and Excel to PDF. Pure (no DOM) so it can be unit-tested in Node.
 */
import { PDFDocument, rgb, StandardFonts, type PDFFont, type PDFPage } from "@cantoo/pdf-lib";
import { sanitizeForFont } from "./pdf-ops";

export type Run = { text: string; bold?: boolean; italic?: boolean; mono?: boolean };
export type Block =
  | { type: "heading"; level: 1 | 2 | 3; runs: Run[] }
  | { type: "paragraph"; runs: Run[]; align?: "left" | "center" }
  | { type: "list"; ordered: boolean; items: Run[][] }
  | { type: "quote"; runs: Run[] }
  | { type: "pre"; text: string }
  | { type: "table"; rows: string[][]; header?: boolean }
  | { type: "rule" }
  | { type: "pagebreak" };

export type PageSetup = { size: "a4" | "a4-landscape"; margin?: number };

const SIZES = { "a4": [595.28, 841.89], "a4-landscape": [841.89, 595.28] } as const;
const INK = rgb(0.086, 0.13, 0.227);
const SOFT = rgb(0.35, 0.4, 0.5);
const RULE = rgb(0.86, 0.88, 0.92);
const BAND = rgb(0.955, 0.965, 0.985);

type Fonts = { regular: PDFFont; bold: PDFFont; italic: PDFFont; boldItalic: PDFFont; mono: PDFFont };

class Typesetter {
  page!: PDFPage;
  y = 0;
  readonly width: number;
  readonly height: number;
  readonly margin: number;

  constructor(readonly doc: PDFDocument, readonly fonts: Fonts, setup: PageSetup) {
    [this.width, this.height] = SIZES[setup.size];
    this.margin = setup.margin ?? 56;
    this.newPage();
  }

  get contentWidth() { return this.width - this.margin * 2; }

  newPage() {
    this.page = this.doc.addPage([this.width, this.height]);
    this.y = this.height - this.margin;
  }

  ensure(space: number) {
    if (this.y - space < this.margin) this.newPage();
  }

  fontFor(run: Run): PDFFont {
    if (run.mono) return this.fonts.mono;
    if (run.bold && run.italic) return this.fonts.boldItalic;
    if (run.bold) return this.fonts.bold;
    if (run.italic) return this.fonts.italic;
    return this.fonts.regular;
  }

  clean(text: string, font: PDFFont) {
    return sanitizeForFont(text, font.getCharacterSet());
  }

  /** Greedy line breaking across styled runs; very long words are hard-split. */
  wrap(runs: Run[], size: number, maxWidth: number): { text: string; font: PDFFont; width: number }[][] {
    const lines: { text: string; font: PDFFont; width: number }[][] = [];
    let line: { text: string; font: PDFFont; width: number }[] = [];
    let lineWidth = 0;
    const flush = () => { lines.push(line); line = []; lineWidth = 0; };
    for (const run of runs) {
      const font = this.fontFor(run);
      const parts = this.clean(run.text, font).split(/(\n|\s+)/);
      for (const part of parts) {
        if (!part) continue;
        if (part === "\n") { flush(); continue; }
        if (/^\s+$/.test(part)) {
          if (!line.length) continue;
          const w = font.widthOfTextAtSize(" ", size);
          line.push({ text: " ", font, width: w });
          lineWidth += w;
          continue;
        }
        let word = part;
        let w = font.widthOfTextAtSize(word, size);
        while (w > maxWidth) {
          let cut = word.length - 1;
          while (cut > 1 && font.widthOfTextAtSize(word.slice(0, cut), size) > maxWidth - lineWidth) cut -= 1;
          if (lineWidth > 0 && cut <= 1) { flush(); continue; }
          line.push({ text: word.slice(0, cut), font, width: font.widthOfTextAtSize(word.slice(0, cut), size) });
          flush();
          word = word.slice(cut);
          w = font.widthOfTextAtSize(word, size);
        }
        if (lineWidth + w > maxWidth && line.length) {
          while (line.length && line[line.length - 1].text === " ") lineWidth -= line.pop()!.width;
          flush();
        }
        line.push({ text: word, font, width: w });
        lineWidth += w;
      }
    }
    if (line.length) flush();
    return lines;
  }

  paragraph(runs: Run[], options: { size: number; leading?: number; indent?: number; color?: ReturnType<typeof rgb>; after?: number; align?: "left" | "center"; prefix?: Run }) {
    const leading = options.leading ?? options.size * 1.45;
    const indent = options.indent ?? 0;
    const lines = this.wrap(runs, options.size, this.contentWidth - indent);
    lines.forEach((segments, index) => {
      this.ensure(leading);
      const lineWidth = segments.reduce((sum, s) => sum + s.width, 0);
      let x = this.margin + indent + (options.align === "center" ? (this.contentWidth - indent - lineWidth) / 2 : 0);
      const baseline = this.y - options.size;
      if (index === 0 && options.prefix) {
        const font = this.fontFor(options.prefix);
        const label = this.clean(options.prefix.text, font);
        this.page.drawText(label, { x: this.margin + indent - font.widthOfTextAtSize(label, options.size) - 6, y: baseline, size: options.size, font, color: options.color ?? INK });
      }
      for (const segment of segments) {
        if (segment.text.trim()) this.page.drawText(segment.text, { x, y: baseline, size: options.size, font: segment.font, color: options.color ?? INK });
        x += segment.width;
      }
      this.y -= leading;
    });
    this.y -= options.after ?? options.size * 0.6;
  }

  rule() {
    this.ensure(14);
    this.page.drawLine({ start: { x: this.margin, y: this.y - 6 }, end: { x: this.width - this.margin, y: this.y - 6 }, thickness: 0.75, color: RULE });
    this.y -= 16;
  }

  table(rows: string[][], header: boolean) {
    if (!rows.length) return;
    const size = 9;
    const pad = 5;
    const columns = Math.max(...rows.map((row) => row.length));
    const font = this.fonts.regular;
    const bold = this.fonts.bold;
    // Natural width per column (capped), then scale to the available width.
    const natural = Array.from({ length: columns }, (_, c) => Math.min(220, Math.max(28, ...rows.map((row, r) => ((r === 0 && header) ? bold : font).widthOfTextAtSize(this.clean(row[c] ?? "", font), size) + pad * 2))));
    const total = natural.reduce((a, b) => a + b, 0);
    const scale = Math.min(1, this.contentWidth / total);
    const widths = natural.map((w) => w * scale);
    const drawRow = (row: string[], isHeader: boolean, zebra: boolean) => {
      const cellLines = widths.map((w, c) => this.wrap([{ text: row[c] ?? "", bold: isHeader }], size, w - pad * 2));
      const height = Math.max(1, ...cellLines.map((l) => l.length)) * size * 1.3 + pad * 2;
      if (this.y - height < this.margin) {
        this.newPage();
        if (header && !isHeader) drawRow(rows[0], true, false);
      }
      let x = this.margin;
      if (isHeader || zebra) this.page.drawRectangle({ x, y: this.y - height, width: widths.reduce((a, b) => a + b, 0), height, color: isHeader ? rgb(0.93, 0.95, 0.99) : BAND });
      cellLines.forEach((lines, c) => {
        lines.forEach((segments, li) => {
          let sx = x + pad;
          for (const s of segments) {
            if (s.text.trim()) this.page.drawText(s.text, { x: sx, y: this.y - pad - size - li * size * 1.3, size, font: s.font, color: INK });
            sx += s.width;
          }
        });
        x += widths[c];
      });
      this.page.drawLine({ start: { x: this.margin, y: this.y - height }, end: { x: this.margin + widths.reduce((a, b) => a + b, 0), y: this.y - height }, thickness: 0.5, color: RULE });
      this.y -= height;
    };
    rows.forEach((row, index) => drawRow(row, header && index === 0, !(header && index === 0) && index % 2 === 0));
    this.y -= 12;
  }
}

async function loadFonts(doc: PDFDocument): Promise<Fonts> {
  const [regular, bold, italic, boldItalic, mono] = await Promise.all([
    doc.embedFont(StandardFonts.Helvetica), doc.embedFont(StandardFonts.HelveticaBold), doc.embedFont(StandardFonts.HelveticaOblique),
    doc.embedFont(StandardFonts.HelveticaBoldOblique), doc.embedFont(StandardFonts.Courier),
  ]);
  return { regular, bold, italic, boldItalic, mono };
}

/** Typesets blocks into a new PDF. */
export async function blocksToPdf(blocks: Block[], setup: PageSetup = { size: "a4" }, title?: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  if (title) doc.setTitle(title);
  doc.setProducer("Digital Services Hub Tools");
  const t = new Typesetter(doc, await loadFonts(doc), setup);
  for (const block of blocks) {
    switch (block.type) {
      case "heading": {
        const size = block.level === 1 ? 22 : block.level === 2 ? 16 : 13;
        t.ensure(size * 3);
        t.y -= block.level === 1 ? 4 : 8;
        t.paragraph(block.runs.map((r) => ({ ...r, bold: true })), { size, leading: size * 1.25, after: size * 0.5 });
        break;
      }
      case "paragraph": t.paragraph(block.runs, { size: 11, align: block.align }); break;
      case "quote": t.paragraph(block.runs.map((r) => ({ ...r, italic: true })), { size: 11, indent: 18, color: SOFT }); break;
      case "pre": t.paragraph([{ text: block.text, mono: true }], { size: 9.5, leading: 12.5 }); break;
      case "list":
        block.items.forEach((item, i) => t.paragraph(item, { size: 11, indent: 18, after: 3, prefix: { text: block.ordered ? `${i + 1}.` : "•" } }));
        t.y -= 6;
        break;
      case "table": t.table(block.rows, block.header ?? true); break;
      case "rule": t.rule(); break;
      case "pagebreak": if (t.y < t.height - t.margin) t.newPage(); break;
    }
  }
  return doc.save({ useObjectStreams: true });
}

/** Plain text -> blocks: blank lines separate paragraphs; single newlines are kept. */
export function textToBlocks(text: string): Block[] {
  return text.replace(/\r\n?/g, "\n").split(/\n{2,}/).map((chunk) => chunk.replace(/\s+$/, "")).filter(Boolean)
    .map((chunk) => ({ type: "paragraph", runs: [{ text: chunk }] }) as Block);
}
