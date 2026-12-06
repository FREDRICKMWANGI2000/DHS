/**
 * Parses human page selections such as "1-3, 5, 8-" into sorted, de-duplicated zero-based indices.
 * Throws an Error with a customer-friendly message when the selection is invalid.
 */
export function parsePageSelection(input: string, pageCount: number): number[] {
  const text = input.replace(/\s+/g, "");
  if (!text) throw new Error("Enter the pages you want, for example 1-3, 5.");
  const pages = new Set<number>();
  for (const part of text.split(",")) {
    if (!part) continue;
    const match = /^(\d+)?(-)?(\d+)?$/.exec(part);
    if (!match || (!match[1] && !match[3])) throw new Error(`“${part}” isn’t a valid page or range. Use numbers like 2 or 4-7.`);
    const start = match[1] ? Number(match[1]) : 1;
    const end = match[2] ? (match[3] ? Number(match[3]) : pageCount) : start;
    if (start < 1 || end < 1) throw new Error("Page numbers start at 1.");
    if (start > pageCount || end > pageCount) throw new Error(`This PDF has ${pageCount} ${pageCount === 1 ? "page" : "pages"}. “${part}” is out of range.`);
    if (start > end) throw new Error(`“${part}” runs backwards. Write the smaller page first, e.g. ${end}-${start}.`);
    for (let page = start; page <= end; page += 1) pages.add(page - 1);
  }
  if (!pages.size) throw new Error("Enter the pages you want, for example 1-3, 5.");
  return [...pages].sort((a, b) => a - b);
}
