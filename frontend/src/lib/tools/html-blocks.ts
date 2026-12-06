/**
 * HTML -> layout blocks. Uses DOMParser, which builds an inert document: scripts never run and
 * no images, styles or links are fetched, so untrusted HTML is safe to read here.
 */
import type { Block, Run } from "./layout";

const BLOCK_TAGS = new Set(["P", "DIV", "SECTION", "ARTICLE", "MAIN", "HEADER", "FOOTER", "ASIDE", "NAV", "BODY", "FIGURE", "FIGCAPTION", "ADDRESS", "CENTER"]);

function inlineRuns(node: Node, style: { bold?: boolean; italic?: boolean; mono?: boolean } = {}): Run[] {
  if (node.nodeType === Node.TEXT_NODE) {
    const text = (node.textContent ?? "").replace(/\s+/g, " ");
    return text ? [{ text, ...style }] : [];
  }
  if (!(node instanceof Element)) return [];
  const tag = node.tagName;
  if (tag === "BR") return [{ text: "\n", ...style }];
  if (["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "TITLE", "META", "LINK", "SVG", "IFRAME", "OBJECT"].includes(tag)) return [];
  if (tag === "IMG") { const alt = node.getAttribute("alt"); return alt ? [{ text: `[${alt}]`, italic: true }] : []; }
  const next = {
    bold: style.bold || ["B", "STRONG", "TH"].includes(tag) || /font-weight:\s*(bold|[6-9]00)/i.test(node.getAttribute("style") ?? ""),
    italic: style.italic || ["I", "EM", "CITE"].includes(tag),
    mono: style.mono || ["CODE", "KBD", "SAMP", "TT"].includes(tag),
  };
  return Array.from(node.childNodes).flatMap((child) => inlineRuns(child, next));
}

function trimRuns(runs: Run[]): Run[] {
  const out = runs.map((r) => ({ ...r }));
  while (out.length && !out[0].text.trim() && out[0].text !== "\n") out.shift();
  while (out.length && !out[out.length - 1].text.trim()) out.pop();
  if (out.length) { out[0].text = out[0].text.replace(/^ +/, ""); out[out.length - 1].text = out[out.length - 1].text.replace(/ +$/, ""); }
  return out;
}

function hasBlockChildren(element: Element): boolean {
  return Array.from(element.children).some((child) => BLOCK_TAGS.has(child.tagName) || /^(H[1-6]|UL|OL|TABLE|PRE|BLOCKQUOTE|HR)$/.test(child.tagName));
}

function walk(element: Element, blocks: Block[]): void {
  let pending: Run[] = [];
  const flush = () => {
    const runs = trimRuns(pending);
    if (runs.some((r) => r.text.trim())) blocks.push({ type: "paragraph", runs });
    pending = [];
  };
  for (const node of Array.from(element.childNodes)) {
    if (!(node instanceof Element)) { pending.push(...inlineRuns(node)); continue; }
    const tag = node.tagName;
    const heading = /^H([1-6])$/.exec(tag);
    if (heading) { flush(); const runs = trimRuns(inlineRuns(node)); if (runs.length) blocks.push({ type: "heading", level: Math.min(3, Number(heading[1])) as 1 | 2 | 3, runs }); continue; }
    if (tag === "UL" || tag === "OL") {
      flush();
      const items = Array.from(node.children).filter((li) => li.tagName === "LI").map((li) => trimRuns(inlineRuns(li))).filter((runs) => runs.length);
      if (items.length) blocks.push({ type: "list", ordered: tag === "OL", items });
      continue;
    }
    if (tag === "PRE") { flush(); blocks.push({ type: "pre", text: node.textContent ?? "" }); continue; }
    if (tag === "BLOCKQUOTE") { flush(); const runs = trimRuns(inlineRuns(node)); if (runs.length) blocks.push({ type: "quote", runs }); continue; }
    if (tag === "HR") { flush(); blocks.push({ type: "rule" }); continue; }
    if (tag === "TABLE") {
      flush();
      const rows = Array.from(node.querySelectorAll("tr")).map((tr) => Array.from(tr.children).map((cell) => (cell.textContent ?? "").replace(/\s+/g, " ").trim()));
      if (rows.length) blocks.push({ type: "table", rows, header: !!node.querySelector("th") });
      continue;
    }
    if (BLOCK_TAGS.has(tag) || tag === "LI") {
      flush();
      if (hasBlockChildren(node)) walk(node, blocks);
      else {
        const runs = trimRuns(inlineRuns(node));
        const centered = /text-align:\s*center/i.test(node.getAttribute("style") ?? "") || node.getAttribute("align") === "center" || tag === "CENTER";
        if (runs.some((r) => r.text.trim())) blocks.push({ type: "paragraph", runs, align: centered ? "center" : undefined });
      }
      continue;
    }
    pending.push(...inlineRuns(node));
  }
  flush();
}

export function htmlToBlocks(html: string): { blocks: Block[]; title?: string } {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const blocks: Block[] = [];
  walk(doc.body, blocks);
  const title = doc.title?.trim() || undefined;
  return { blocks, title };
}
