import {
  CaseSensitive, Code2, Crop, Droplet, Eraser, FileImage, FileMinus, FilePenLine, FilePlus, FileSpreadsheet, FileText, Files, Hash,
  Image as ImageIcon, ListOrdered, LockKeyhole, LockOpen, Minimize2, Percent, Presentation, QrCode, Repeat, RotateCw, Scaling,
  Scissors, Split, Type, Wrench, type LucideIcon,
} from "lucide-react";

export type ToolCategory = "PDF" | "Image" | "Document" | "Utility";

export type DshTool = {
  slug: string;
  name: string;
  description: string;
  category: ToolCategory;
  icon: LucideIcon;
  /** Tools that predate the shared tool kit keep their own static route under /tools. */
  standalone?: boolean;
};

/** Single source of truth for the toolkit: drives the grid, the /tools/[slug] routes and page metadata. */
export const DSH_TOOLS: DshTool[] = [
  { slug: "pdf-editor", name: "PDF Editor", description: "Click anywhere on a page to add text, then export your PDF", category: "PDF", icon: FilePenLine },
  { slug: "pdf-converter", name: "PDF Converter", description: "Convert PDF to Word (.docx), or Word and TXT to PDF", category: "PDF", icon: Split },
  { slug: "merge-pdf", name: "Merge PDF", description: "Combine multiple PDF files into a single document", category: "PDF", icon: Files },
  { slug: "split-pdf", name: "Split PDF", description: "Split a PDF into individual pages (ZIP download)", category: "PDF", icon: Scissors },
  { slug: "compress-pdf", name: "Compress PDF", description: "Reduce PDF file size for email and uploads", category: "PDF", icon: Minimize2 },
  { slug: "remove-pages", name: "Remove Pages", description: "Remove specific pages from a PDF document", category: "PDF", icon: FileMinus },
  { slug: "extract-pages", name: "Extract Pages", description: "Extract specific pages into a new PDF", category: "PDF", icon: FilePlus },
  { slug: "rotate-pdf", name: "Rotate PDF", description: "Rotate PDF pages by 90, 180 or 270 degrees", category: "PDF", icon: RotateCw },
  { slug: "add-page-numbers", name: "Add Page Numbers", description: "Add page numbers to every page of a PDF", category: "PDF", icon: ListOrdered },
  { slug: "add-watermark", name: "Add Watermark", description: "Add a text watermark to every page of a PDF", category: "PDF", icon: Droplet },
  { slug: "remove-watermark", name: "Remove Watermark", description: "Remove watermarks added by PDF tools and editors", category: "PDF", icon: Eraser },
  { slug: "crop-pdf", name: "Crop PDF", description: "Trim the margins from PDF pages", category: "PDF", icon: Crop },
  { slug: "protect-pdf", name: "Protect PDF", description: "Add password protection to a PDF file", category: "PDF", icon: LockKeyhole },
  { slug: "unlock-pdf", name: "Unlock PDF", description: "Remove the password from a PDF you can open", category: "PDF", icon: LockOpen },
  { slug: "repair-pdf", name: "Repair PDF", description: "Rebuild damaged PDF files so they open again", category: "PDF", icon: Wrench },
  { slug: "pdf-to-jpg", name: "PDF to JPG", description: "Turn PDF pages into JPG images (ZIP download)", category: "Image", icon: FileImage },
  { slug: "html-to-pdf", name: "HTML to PDF", description: "Turn HTML content into a clean, printable PDF", category: "Document", icon: Code2 },
  { slug: "excel-to-pdf", name: "Excel to PDF", description: "Convert spreadsheets (XLSX or CSV) to PDF tables", category: "Document", icon: FileSpreadsheet },
  { slug: "powerpoint-to-pdf", name: "PowerPoint to PDF", description: "Convert PowerPoint slides (PPTX) to PDF", category: "Document", icon: Presentation },
  { slug: "image-to-pdf", name: "Image to PDF", description: "Convert one or multiple images into a PDF document", category: "Image", icon: ImageIcon, standalone: true },
  { slug: "case-converter", name: "Case Converter", description: "Convert text to uppercase, lowercase, title case or sentence case", category: "Document", icon: CaseSensitive, standalone: true },
  { slug: "resize-image", name: "Resize Image", description: "Resize images to exact pixels or a percentage", category: "Image", icon: Scaling },
  { slug: "compress-image", name: "Compress Image", description: "Make image files smaller for sharing and upload", category: "Image", icon: Minimize2 },
  { slug: "convert-image", name: "Convert Image", description: "Convert between JPG, PNG and WebP", category: "Image", icon: Repeat },
  { slug: "word-to-pdf", name: "Word to PDF", description: "Turn a Word document (.docx) into a shareable PDF", category: "Document", icon: FileText },
  { slug: "text-to-pdf", name: "Text to PDF", description: "Save plain text as a clean PDF document", category: "Document", icon: Type },
  { slug: "word-counter", name: "Word Counter", description: "Count words, characters, sentences and reading time", category: "Utility", icon: Hash },
  { slug: "qr-code-generator", name: "QR Code Generator", description: "Create a QR code from a link or short text", category: "Utility", icon: QrCode },
  { slug: "percentage-converter", name: "Percentage Converter", description: "Calculate a percentage, find the total, or compare values", category: "Utility", icon: Percent, standalone: true },
];

export const TOOL_CATEGORIES: ToolCategory[] = ["PDF", "Image", "Document", "Utility"];

export function getTool(slug: string): DshTool | undefined {
  return DSH_TOOLS.find((tool) => tool.slug === slug);
}

export function toolHref(tool: DshTool): string {
  return `/tools/${tool.slug}`;
}

/**
 * Interleaves categories so the grid reads as a varied mix instead of "all PDF, then all images".
 * Each category's items are spread evenly across the list (item i of n sits at fraction (i + ½) / n),
 * so the largest category is evenly punctuated by the smaller ones. Deterministic: same order every render.
 */
export function mixedToolOrder(tools: DshTool[] = DSH_TOOLS): DshTool[] {
  const byCategory = new Map<ToolCategory, DshTool[]>();
  for (const tool of tools) byCategory.set(tool.category, [...(byCategory.get(tool.category) ?? []), tool]);
  const ranked: { tool: DshTool; key: number; tiebreak: number }[] = [];
  for (const [category, items] of byCategory) {
    items.forEach((tool, index) => ranked.push({ tool, key: (index + 0.5) / items.length, tiebreak: TOOL_CATEGORIES.indexOf(category) }));
  }
  return ranked.sort((a, b) => a.key - b.key || a.tiebreak - b.tiebreak).map((entry) => entry.tool);
}
