/** Browser-side file helpers shared by every tool. Nothing here uploads anything. */

export const MAX_FILE_BYTES = 50 * 1024 * 1024;

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** "Quarterly report.final.pdf" -> "Quarterly report.final" */
export function baseName(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return (dot > 0 ? fileName.slice(0, dot) : fileName).trim() || "document";
}

export function readBytes(file: File): Promise<Uint8Array> {
  return file.arrayBuffer().then((buffer) => new Uint8Array(buffer));
}

export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function downloadBytes(bytes: Uint8Array, fileName: string, type: string): void {
  // Copy into a fresh ArrayBuffer so the Blob never aliases a larger shared buffer.
  downloadBlob(new Blob([bytes.slice().buffer as ArrayBuffer], { type }), fileName);
}

export const downloadPdf = (bytes: Uint8Array, fileName: string) => downloadBytes(bytes, fileName, "application/pdf");

/** Bundles files into a ZIP (JSZip is loaded only when needed). */
export async function downloadZip(entries: { name: string; data: Uint8Array | Blob }[], zipName: string): Promise<void> {
  const { default: JSZip } = await import("jszip");
  const zip = new JSZip();
  for (const entry of entries) zip.file(entry.name, entry.data);
  downloadBlob(await zip.generateAsync({ type: "blob", compression: "DEFLATE" }), zipName);
}

export function matchesAccept(file: File, accept: string): boolean {
  const name = file.name.toLowerCase();
  return accept.split(",").map((rule) => rule.trim().toLowerCase()).some((rule) => {
    if (!rule) return false;
    if (rule.startsWith(".")) return name.endsWith(rule);
    if (rule.endsWith("/*")) return file.type.startsWith(rule.slice(0, -1));
    return file.type === rule;
  });
}

export function pad(value: number, width: number): string {
  return String(value).padStart(width, "0");
}
