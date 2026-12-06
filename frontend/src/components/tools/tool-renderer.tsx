"use client";

import type { ComponentType } from "react";
import { getTool, type DshTool } from "@/lib/tools/catalog";
import { CompressImageTool, ConvertImageTool, ResizeImageTool } from "./image-tools";
import { ExcelToPdfTool, HtmlToPdfTool, PowerPointToPdfTool, TextToPdfTool, WordToPdfTool } from "./document-tools";
import { PdfEditorTool } from "./pdf-editor";
import {
  AddWatermarkTool, CompressPdfTool, CropPdfTool, ExtractPagesTool, MergePdfTool, PageNumbersTool, PdfConverterTool, PdfToJpgTool,
  ProtectPdfTool, RemovePagesTool, RemoveWatermarkTool, RepairPdfTool, RotatePdfTool, SplitPdfTool, UnlockPdfTool,
} from "./pdf-tools";
import { QrCodeTool, WordCounterTool } from "./utility-tools";

const PANELS: Record<string, ComponentType<{ tool: DshTool }>> = {
  "pdf-editor": PdfEditorTool,
  "pdf-converter": PdfConverterTool,
  "merge-pdf": MergePdfTool,
  "split-pdf": SplitPdfTool,
  "compress-pdf": CompressPdfTool,
  "remove-pages": RemovePagesTool,
  "extract-pages": ExtractPagesTool,
  "rotate-pdf": RotatePdfTool,
  "add-page-numbers": PageNumbersTool,
  "add-watermark": AddWatermarkTool,
  "remove-watermark": RemoveWatermarkTool,
  "crop-pdf": CropPdfTool,
  "protect-pdf": ProtectPdfTool,
  "unlock-pdf": UnlockPdfTool,
  "repair-pdf": RepairPdfTool,
  "pdf-to-jpg": PdfToJpgTool,
  "html-to-pdf": HtmlToPdfTool,
  "excel-to-pdf": ExcelToPdfTool,
  "powerpoint-to-pdf": PowerPointToPdfTool,
  "resize-image": ResizeImageTool,
  "compress-image": CompressImageTool,
  "convert-image": ConvertImageTool,
  "word-to-pdf": WordToPdfTool,
  "text-to-pdf": TextToPdfTool,
  "word-counter": WordCounterTool,
  "qr-code-generator": QrCodeTool,
};

/** Slugs served by /tools/[slug] (standalone tools keep their own routes). */
export const ROUTED_TOOL_SLUGS = Object.keys(PANELS);

export function ToolRenderer({ slug }: { slug: string }) {
  const tool = getTool(slug);
  const Panel = PANELS[slug];
  if (!tool || !Panel) return null;
  return <Panel tool={tool} />;
}
