"use client";

import { useEffect, useRef, useState, type DragEvent } from "react";
import Link from "next/link";
import { ArrowDown, ArrowLeft, ArrowUp, FileImage, Plus, Upload, X } from "lucide-react";

type ImageFile = { id: string; file: File; preview: string };
type PdfImage = { bytes: Uint8Array; width: number; height: number };

const encoder = new TextEncoder();
const maxFiles = 20;
const maxFileSize = 15 * 1024 * 1024;
const maxTotalSize = 50 * 1024 * 1024;

function joinBytes(parts: Uint8Array[]) {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let position = 0;
  for (const part of parts) {
    result.set(part, position);
    position += part.length;
  }
  return result;
}

async function imageToJpeg(file: File): Promise<PdfImage> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 2500 / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Your browser couldn’t prepare one of those images.");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, width, height);
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();

  const jpeg = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error(`Couldn’t convert ${file.name} to PDF.`)), "image/jpeg", 0.92);
  });
  return { bytes: new Uint8Array(await jpeg.arrayBuffer()), width, height };
}

function createPdf(images: PdfImage[]) {
  const pageWidth = 595.28;
  const pageHeight = 841.89;
  const objects: Uint8Array[] = [];
  objects.push(encoder.encode("<< /Type /Catalog /Pages 2 0 R >>"));
  const pageIds = images.map((_, index) => 3 + index * 3);
  objects.push(encoder.encode(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${images.length} >>`));

  images.forEach((image, index) => {
    const pageId = pageIds[index];
    const imageId = pageId + 1;
    const contentId = pageId + 2;
    const scale = Math.min(pageWidth / image.width, pageHeight / image.height);
    const width = image.width * scale;
    const height = image.height * scale;
    const x = (pageWidth - width) / 2;
    const y = (pageHeight - height) / 2;
    const content = encoder.encode(`q\n${width.toFixed(2)} 0 0 ${height.toFixed(2)} ${x.toFixed(2)} ${y.toFixed(2)} cm\n/Im0 Do\nQ`);

    objects.push(encoder.encode(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /XObject << /Im0 ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>`));
    objects.push(joinBytes([
      encoder.encode(`<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${image.bytes.length} >>\nstream\n`),
      image.bytes,
      encoder.encode("\nendstream"),
    ]));
    objects.push(encoder.encode(`<< /Length ${content.length} >>\nstream\n${new TextDecoder().decode(content)}\nendstream`));
  });

  const header = joinBytes([encoder.encode("%PDF-1.4\n%"), new Uint8Array([0xe2, 0xe3, 0xcf, 0xd3]), encoder.encode("\n")]);
  const chunks: Uint8Array[] = [header];
  const offsets = [0];
  let byteOffset = header.length;
  objects.forEach((object, index) => {
    const start = encoder.encode(`${index + 1} 0 obj\n`);
    const end = encoder.encode("\nendobj\n");
    offsets.push(byteOffset);
    chunks.push(start, object, end);
    byteOffset += start.length + object.length + end.length;
  });
  const xrefOffset = byteOffset;
  const xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  chunks.push(encoder.encode(xref));
  return joinBytes(chunks);
}

function formatBytes(bytes: number) {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function ImageToPdfTool() {
  const inputRef = useRef<HTMLInputElement>(null);
  const previewUrls = useRef<string[]>([]);
  const [files, setFiles] = useState<ImageFile[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  useEffect(() => () => previewUrls.current.forEach((url) => URL.revokeObjectURL(url)), []);

  function addFiles(fileList: FileList | File[]) {
    setError("");
    setStatus("");
    const candidates = Array.from(fileList);
    const supported = candidates.filter((file) => ["image/jpeg", "image/png", "image/webp"].includes(file.type));
    const tooLarge = supported.find((file) => file.size > maxFileSize);
    if (candidates.length !== supported.length) setError("Choose JPG, PNG or WebP images.");
    if (tooLarge) setError(`${tooLarge.name} is larger than the 15 MB limit.`);
    const accepted = supported.filter((file) => file.size <= maxFileSize);
    const availableSlots = maxFiles - files.length;
    const addedFiles = accepted.slice(0, Math.max(availableSlots, 0));
    if (accepted.length > availableSlots) setError(`You can add up to ${maxFiles} images at a time.`);
    const totalSize = files.reduce((total, item) => total + item.file.size, 0) + addedFiles.reduce((total, file) => total + file.size, 0);
    if (totalSize > maxTotalSize) {
      setError("The combined image size must be 50 MB or less.");
      return;
    }
    const newItems = addedFiles.map((file) => {
      const preview = URL.createObjectURL(file);
      previewUrls.current.push(preview);
      return { id: crypto.randomUUID(), file, preview };
    });
    setFiles((current) => [...current, ...newItems]);
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setIsDragging(false);
    addFiles(event.dataTransfer.files);
  }

  function removeFile(id: string) {
    const removed = files.find((item) => item.id === id);
    if (removed) {
      URL.revokeObjectURL(removed.preview);
      previewUrls.current = previewUrls.current.filter((url) => url !== removed.preview);
    }
    setFiles((current) => current.filter((item) => item.id !== id));
  }

  function moveFile(index: number, direction: -1 | 1) {
    setFiles((current) => {
      const target = index + direction;
      if (target < 0 || target >= current.length) return current;
      const reordered = [...current];
      [reordered[index], reordered[target]] = [reordered[target], reordered[index]];
      return reordered;
    });
  }

  async function createPdfFile() {
    if (!files.length || working) return;
    setWorking(true);
    setError("");
    setStatus("Preparing your PDF…");
    try {
      const images: PdfImage[] = [];
      for (const [index, item] of files.entries()) {
        setStatus(`Preparing image ${index + 1} of ${files.length}…`);
        images.push(await imageToJpeg(item.file));
      }
      const pdf = createPdf(images);
      const url = URL.createObjectURL(new Blob([pdf], { type: "application/pdf" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = "dsh-images.pdf";
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setStatus(`Your PDF is ready with ${files.length} ${files.length === 1 ? "page" : "pages"}.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Couldn’t create the PDF. Please try again.");
      setStatus("");
    } finally {
      setWorking(false);
    }
  }

  return <div className="image-pdf-tool">
    <header className="image-pdf-heading">
      <span className="image-pdf-title-icon"><FileImage size={23} aria-hidden="true" /></span>
      <div><h1>Image to PDF</h1><p>Turn photos of documents into one PDF.</p></div>
      <Link href="/tools" className="image-pdf-back"><ArrowLeft size={15} aria-hidden="true" /> All tools</Link>
    </header>

    <section className="image-pdf-workspace" aria-label="Create a PDF from images">
      <input ref={inputRef} className="visually-hidden" type="file" accept="image/jpeg,image/png,image/webp" multiple onChange={(event) => { if (event.currentTarget.files) addFiles(event.currentTarget.files); event.currentTarget.value = ""; }} />
      {!files.length ? <div className={`image-pdf-dropzone ${isDragging ? "is-dragging" : ""}`} onDragOver={(event) => { event.preventDefault(); setIsDragging(true); }} onDragLeave={() => setIsDragging(false)} onDrop={handleDrop}>
        <button type="button" className="image-pdf-pick" onClick={() => inputRef.current?.click()}><Upload size={25} aria-hidden="true" /><strong>Tap to choose files</strong><span>Add photos in the order you want the pages.</span><small>JPG, PNG or WebP · up to {maxFiles} images</small></button>
      </div> : <>
        <div className="image-pdf-file-toolbar"><div><strong>{files.length} {files.length === 1 ? "image" : "images"} selected</strong><span>Arrange the order for your PDF pages</span></div><button type="button" onClick={() => inputRef.current?.click()}><Plus size={16} aria-hidden="true" /> Add images</button></div>
        {/* eslint-disable-next-line @next/next/no-img-element -- previews are local blob: URLs, which next/image cannot optimize */}
        <div className="image-pdf-file-grid">{files.map((item, index) => <article className="image-pdf-file" key={item.id}><div className="image-pdf-preview"><img src={item.preview} alt={`Preview of ${item.file.name}`} /><span>{index + 1}</span></div><div className="image-pdf-file-meta"><strong title={item.file.name}>{item.file.name}</strong><small>{formatBytes(item.file.size)}</small></div><div className="image-pdf-file-actions"><button type="button" onClick={() => moveFile(index, -1)} disabled={index === 0} aria-label={`Move ${item.file.name} earlier`}><ArrowUp size={15} /></button><button type="button" onClick={() => moveFile(index, 1)} disabled={index === files.length - 1} aria-label={`Move ${item.file.name} later`}><ArrowDown size={15} /></button><button type="button" onClick={() => removeFile(item.id)} aria-label={`Remove ${item.file.name}`}><X size={15} /></button></div></article>)}</div>
      </>}
      {error && <p className="image-pdf-message is-error" role="alert">{error}</p>}
      {status && <p className="image-pdf-message" role="status">{status}</p>}
      <button type="button" className="image-pdf-create" disabled={!files.length || working} onClick={createPdfFile}>{working ? "Creating PDF…" : "Create PDF"}</button>
      <p className="image-pdf-privacy">Your images are processed in your browser and aren’t uploaded.</p>
    </section>
  </div>;
}
