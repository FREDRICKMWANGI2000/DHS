"use client";

import { useState, type ReactNode } from "react";
import type { DshTool } from "@/lib/tools/catalog";
import { baseName, downloadBlob, downloadZip } from "@/lib/tools/files";
import type { ImageFormat } from "@/lib/tools/images";
import { Field, FileDrop, FileList, Messages, Options, RunButton, Segmented, SizeResult, ToolPage, useFiles, useToolRunner } from "./tool-kit";

const IMAGE_ACCEPT = "image/jpeg,image/png,image/webp,image/gif,image/bmp,image/avif,.jpg,.jpeg,.png,.webp,.gif,.bmp,.avif";
const images = () => import("@/lib/tools/images");

type Job = (bitmap: ImageBitmap, file: File) => Promise<{ blob: Blob; format: ImageFormat }>;

/** Batch shell: process each picked image with `job`, then download one file or a ZIP. */
function ImageBatch({ tool, options, job, actionLabel, suffix, showSavings }: { tool: DshTool; options: ReactNode; job: Job; actionLabel: string; suffix: string; showSavings?: boolean }) {
  const runner = useToolRunner();
  const picked = useFiles(true);
  const [sizes, setSizes] = useState<{ before: number; after: number } | null>(null);
  return <ToolPage tool={tool}>
    {!picked.files.length
      ? <FileDrop accept={IMAGE_ACCEPT} multiple onFiles={(f) => { runner.reset(); setSizes(null); picked.add(f); }} onError={runner.setError} hint="JPG, PNG, WebP, GIF or BMP · one or many" />
      : <>
        <FileList files={picked.files} onRemove={picked.remove} />
        <FileDrop accept={IMAGE_ACCEPT} multiple onFiles={(f) => { runner.reset(); setSizes(null); picked.add(f); }} onError={runner.setError} title="Add more images" hint="Drop or choose" />
      </>}
    <Options>{options}</Options>
    {showSavings && sizes && <SizeResult before={sizes.before} after={sizes.after} />}
    <Messages error={runner.error} status={runner.status} />
    <RunButton onClick={() => runner.run(async () => {
      const { decodeImage, FORMAT_EXTENSIONS } = await images();
      const outputs: { name: string; data: Blob }[] = [];
      let before = 0;
      let after = 0;
      for (const [index, item] of picked.files.entries()) {
        runner.setStatus(`Processing ${index + 1} of ${picked.files.length}…`);
        const bitmap = await decodeImage(item.file);
        try {
          const { blob, format } = await job(bitmap, item.file);
          outputs.push({ name: `${baseName(item.file.name)}${suffix}.${FORMAT_EXTENSIONS[format]}`, data: blob });
          before += item.file.size;
          after += blob.size;
        } finally {
          bitmap.close();
        }
      }
      setSizes({ before, after });
      if (outputs.length === 1) downloadBlob(outputs[0].data, outputs[0].name);
      else await downloadZip(outputs, `dsh-images${suffix}.zip`);
      return `${outputs.length} ${outputs.length === 1 ? "image is" : "images are"} ready${outputs.length > 1 ? " (ZIP)" : ""}.`;
    })} disabled={!picked.files.length} working={runner.working} workingLabel="Processing…">{actionLabel}</RunButton>
  </ToolPage>;
}

/** Keeps JPG/PNG/WebP as they are; anything else (GIF, BMP, AVIF) is saved as PNG. */
function sameFormat(file: File): ImageFormat {
  return (["image/jpeg", "image/png", "image/webp"] as const).find((type) => type === file.type) ?? "image/png";
}

export function ResizeImageTool({ tool }: { tool: DshTool }) {
  const [mode, setMode] = useState<"percent" | "pixels">("percent");
  const [percent, setPercent] = useState(50);
  const [width, setWidth] = useState(1280);
  const [height, setHeight] = useState(720);
  const [keepRatio, setKeepRatio] = useState(true);
  return <ImageBatch tool={tool} actionLabel="Resize images" suffix="-resized"
    options={<>
      <Segmented label="Resize by" value={mode} onChange={setMode} options={[{ value: "percent", label: "Percentage" }, { value: "pixels", label: "Exact size" }]} />
      {mode === "percent"
        ? <Field label={`Scale · ${percent}%`} wide><input type="range" min={5} max={200} step={5} value={percent} onChange={(e) => setPercent(Number(e.target.value))} /></Field>
        : <>
          <Field label="Width (px)"><input type="number" min={1} max={12000} value={width} onChange={(e) => setWidth(Number(e.target.value))} /></Field>
          <Field label="Height (px)"><input type="number" min={1} max={12000} value={height} onChange={(e) => setHeight(Number(e.target.value))} /></Field>
          <label className="tk-check"><input type="checkbox" checked={keepRatio} onChange={(e) => setKeepRatio(e.target.checked)} /> Keep proportions (fit inside this size)</label>
        </>}
    </>}
    job={async (bitmap, file) => {
      const { encodeImage } = await images();
      const format = sameFormat(file);
      let size: { width: number; height: number };
      if (mode === "percent") size = { width: (bitmap.width * percent) / 100, height: (bitmap.height * percent) / 100 };
      else if (keepRatio) { const ratio = Math.min(width / bitmap.width, height / bitmap.height); size = { width: bitmap.width * ratio, height: bitmap.height * ratio }; }
      else size = { width, height };
      if (size.width < 1 || size.height < 1 || size.width > 12000 || size.height > 12000) throw new Error("Choose a size between 1 and 12,000 pixels.");
      return { blob: await encodeImage(bitmap, size.width, size.height, format, 0.92), format };
    }} />;
}

export function CompressImageTool({ tool }: { tool: DshTool }) {
  const [quality, setQuality] = useState(70);
  const [format, setFormat] = useState<"image/jpeg" | "image/webp">("image/jpeg");
  const [maxSide, setMaxSide] = useState(2048);
  return <ImageBatch tool={tool} actionLabel="Compress images" suffix="-compressed" showSavings
    options={<>
      <Field label={`Quality · ${quality}%`} hint="Lower = smaller file" wide><input type="range" min={10} max={95} value={quality} onChange={(e) => setQuality(Number(e.target.value))} /></Field>
      <Segmented label="Save as" value={format} onChange={setFormat} options={[{ value: "image/jpeg", label: "JPG · works everywhere" }, { value: "image/webp", label: "WebP · smallest" }]} />
      <Segmented label="Largest side" value={maxSide} onChange={setMaxSide} options={[{ value: 1280, label: "1280 px" }, { value: 2048, label: "2048 px" }, { value: 100000, label: "Original" }]} />
    </>}
    job={async (bitmap) => {
      const { encodeImage, fitWithin } = await images();
      const size = fitWithin(bitmap.width, bitmap.height, maxSide, maxSide);
      return { blob: await encodeImage(bitmap, size.width, size.height, format, quality / 100), format };
    }} />;
}

export function ConvertImageTool({ tool }: { tool: DshTool }) {
  const [format, setFormat] = useState<ImageFormat>("image/png");
  const [quality, setQuality] = useState(90);
  return <ImageBatch tool={tool} actionLabel="Convert images" suffix=""
    options={<>
      <Segmented label="Convert to" value={format} onChange={setFormat} options={[{ value: "image/png", label: "PNG" }, { value: "image/jpeg", label: "JPG" }, { value: "image/webp", label: "WebP" }]} />
      {format !== "image/png" && <Field label={`Quality · ${quality}%`} wide><input type="range" min={40} max={100} value={quality} onChange={(e) => setQuality(Number(e.target.value))} /></Field>}
      {format === "image/jpeg" && <p className="tk-note">JPG has no transparency, so transparent areas become white.</p>}
    </>}
    job={async (bitmap) => {
      const { encodeImage } = await images();
      return { blob: await encodeImage(bitmap, bitmap.width, bitmap.height, format, quality / 100), format };
    }} />;
}
