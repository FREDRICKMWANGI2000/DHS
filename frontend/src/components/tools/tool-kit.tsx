"use client";

import Link from "next/link";
import { cloneElement, isValidElement, useId, useRef, useState, type DragEvent, type ReactElement, type ReactNode } from "react";
import { ArrowDown, ArrowLeft, ArrowUp, FileText, Image as ImageIcon, Plus, ShieldCheck, Upload, X } from "lucide-react";
import type { DshTool } from "@/lib/tools/catalog";
import { formatBytes, matchesAccept, MAX_FILE_BYTES } from "@/lib/tools/files";

/** Page chrome shared by every tool: titled header, workspace card and the on-device privacy promise. */
export function ToolPage({ tool, children }: { tool: DshTool; children: ReactNode }) {
  const Icon = tool.icon;
  return <div className="image-pdf-tool">
    <header className="image-pdf-heading">
      <span className={`image-pdf-title-icon tk-icon tk-icon-${tool.category.toLowerCase()}`}><Icon size={23} aria-hidden="true" /></span>
      <div><h1>{tool.name}</h1><p>{tool.description}.</p></div>
      <Link href="/tools" className="image-pdf-back"><ArrowLeft size={15} aria-hidden="true" /> All tools</Link>
    </header>
    <section className="image-pdf-workspace tk-workspace" aria-label={tool.name}>
      {children}
      <p className="image-pdf-privacy tk-privacy"><ShieldCheck size={13} aria-hidden="true" /> Processed on your device. Your files are never uploaded.</p>
    </section>
  </div>;
}

/** Tracks the busy / error / status lifecycle of a tool action and turns thrown errors into friendly messages. */
export function useToolRunner() {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  async function run(action: () => Promise<string | void>) {
    if (working) return;
    setWorking(true); setError(""); setStatus("Working on it…");
    try {
      const done = await action();
      setStatus(done || "Done. Your download has started.");
    } catch (cause) {
      setStatus("");
      setError(cause instanceof Error && cause.message ? cause.message : "Something went wrong. Please try again.");
    } finally {
      setWorking(false);
    }
  }
  return { working, error, status, setStatus, setError, run, reset: () => { setError(""); setStatus(""); } };
}

export function Messages({ error, status }: { error: string; status: string }) {
  return <>
    {error && <p className="image-pdf-message is-error" role="alert">{error}</p>}
    {!error && status && <p className="image-pdf-message" role="status">{status}</p>}
  </>;
}

export function RunButton({ onClick, disabled, working, children, workingLabel = "Working…" }: { onClick: () => void; disabled?: boolean; working: boolean; children: ReactNode; workingLabel?: string }) {
  return <button type="button" className="image-pdf-create" disabled={disabled || working} onClick={onClick} aria-busy={working}>{working ? workingLabel : children}</button>;
}

export type PickedFile = { id: string; file: File };

/** Drag-and-drop / tap-to-pick area. Validates type and size before handing files over. */
export function FileDrop({ accept, multiple = false, onFiles, onError, title, hint }: { accept: string; multiple?: boolean; onFiles: (files: File[]) => void; onError: (message: string) => void; title?: string; hint: string }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  function accept_(list: FileList | File[]) {
    const files = Array.from(list);
    const wrongType = files.find((file) => !matchesAccept(file, accept));
    const tooBig = files.find((file) => file.size > MAX_FILE_BYTES);
    if (wrongType) onError(`${wrongType.name} isn’t a supported file for this tool.`);
    else if (tooBig) onError(`${tooBig.name} is larger than ${formatBytes(MAX_FILE_BYTES)}.`);
    const valid = files.filter((file) => matchesAccept(file, accept) && file.size <= MAX_FILE_BYTES);
    if (valid.length) onFiles(multiple ? valid : valid.slice(0, 1));
  }
  function drop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragging(false);
    accept_(event.dataTransfer.files);
  }
  return <div className={`image-pdf-dropzone ${dragging ? "is-dragging" : ""}`} onDragOver={(event) => { event.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)} onDrop={drop}>
    <input ref={inputRef} className="visually-hidden" type="file" accept={accept} multiple={multiple} onChange={(event) => { if (event.currentTarget.files) accept_(event.currentTarget.files); event.currentTarget.value = ""; }} />
    <button type="button" className="image-pdf-pick" onClick={() => inputRef.current?.click()}>
      <Upload size={25} aria-hidden="true" />
      <strong>{title ?? (multiple ? "Choose files or drop them here" : "Choose a file or drop it here")}</strong>
      <small>{hint}</small>
    </button>
  </div>;
}

/** Selected files with optional reordering. Images get a small file-type icon; everything else a document icon. */
export function FileList({ files, onRemove, onMove, onAdd, addLabel = "Add more" }: { files: PickedFile[]; onRemove: (id: string) => void; onMove?: (index: number, direction: -1 | 1) => void; onAdd?: () => void; addLabel?: string }) {
  return <div className="tk-files">
    <div className="image-pdf-file-toolbar">
      <div><strong>{files.length} {files.length === 1 ? "file" : "files"} selected</strong>{onMove && files.length > 1 && <span>Use the arrows to set the order</span>}</div>
      {onAdd && <button type="button" onClick={onAdd}><Plus size={16} aria-hidden="true" /> {addLabel}</button>}
    </div>
    <ol className="tk-file-list">
      {files.map((item, index) => <li key={item.id} className="tk-file-row">
        <span className="tk-file-icon" aria-hidden="true">{item.file.type.startsWith("image/") ? <ImageIcon size={17} /> : <FileText size={17} />}</span>
        <span className="tk-file-name" title={item.file.name}>{item.file.name}</span>
        <small>{formatBytes(item.file.size)}</small>
        <span className="image-pdf-file-actions">
          {onMove && <>
            <button type="button" onClick={() => onMove(index, -1)} disabled={index === 0} aria-label={`Move ${item.file.name} up`}><ArrowUp size={15} /></button>
            <button type="button" onClick={() => onMove(index, 1)} disabled={index === files.length - 1} aria-label={`Move ${item.file.name} down`}><ArrowDown size={15} /></button>
          </>}
          <button type="button" onClick={() => onRemove(item.id)} aria-label={`Remove ${item.file.name}`}><X size={15} /></button>
        </span>
      </li>)}
    </ol>
  </div>;
}

/** Manages a picked-file list (add / remove / reorder) for single- or multi-file tools. */
export function useFiles(multiple: boolean) {
  const [files, setFiles] = useState<PickedFile[]>([]);
  return {
    files,
    add: (incoming: File[]) => setFiles((current) => [...(multiple ? current : []), ...incoming.map((file) => ({ id: crypto.randomUUID(), file }))]),
    remove: (id: string) => setFiles((current) => current.filter((item) => item.id !== id)),
    move: (index: number, direction: -1 | 1) => setFiles((current) => {
      const target = index + direction;
      if (target < 0 || target >= current.length) return current;
      const next = [...current];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    }),
    clear: () => setFiles([]),
  };
}

/**
 * One labelled control in the options panel. The hint is linked with aria-describedby rather than
 * placed inside the label, so assistive tech announces the field as just its label.
 */
export function Field({ label, hint, children, wide }: { label: string; hint?: string; children: ReactElement<{ id?: string; "aria-describedby"?: string }>; wide?: boolean }) {
  const id = useId();
  const control = isValidElement(children) ? cloneElement(children, { id, "aria-describedby": hint ? `${id}-hint` : undefined }) : children;
  return <div className={`tk-field ${wide ? "tk-field-wide" : ""}`}>
    <label htmlFor={id}>{label}</label>
    {control}
    {hint && <small id={`${id}-hint`}>{hint}</small>}
  </div>;
}

export function Options({ children }: { children: ReactNode }) {
  return <div className="tk-options">{children}</div>;
}

/** Pill-style single choice, reusing the toolkit’s tab styling. */
export function Segmented<T extends string | number>({ label, value, options, onChange }: { label: string; value: T; options: { value: T; label: string }[]; onChange: (value: T) => void }) {
  return <div className="tk-field tk-field-wide" role="group" aria-label={label}>
    <span>{label}</span>
    <div className="utility-mode-tabs tk-segmented">{options.map((option) => <button key={String(option.value)} type="button" className={value === option.value ? "is-active" : ""} aria-pressed={value === option.value} onClick={() => onChange(option.value)}>{option.label}</button>)}</div>
  </div>;
}

/** Compact before/after size readout for compression-style tools. */
export function SizeResult({ before, after }: { before: number; after: number }) {
  const saved = before > 0 ? Math.round((1 - after / before) * 100) : 0;
  return <div className="tk-size-result" aria-live="polite">
    <div><span>Original</span><strong>{formatBytes(before)}</strong></div>
    <div><span>New</span><strong>{formatBytes(after)}</strong></div>
    <div className={saved > 0 ? "is-good" : ""}><span>Saved</span><strong>{saved > 0 ? `${saved}%` : "—"}</strong></div>
  </div>;
}
