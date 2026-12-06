/** Canvas-based image processing (browser-only). Files never leave the device. */
import { ToolError } from "./pdf-ops";

export type ImageFormat = "image/jpeg" | "image/png" | "image/webp";
export const FORMAT_EXTENSIONS: Record<ImageFormat, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
export const FORMAT_LABELS: Record<ImageFormat, string> = { "image/jpeg": "JPG", "image/png": "PNG", "image/webp": "WebP" };

export async function decodeImage(file: File): Promise<ImageBitmap> {
  try {
    // Honour EXIF orientation so phone photos come out the right way up.
    return await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    throw new ToolError(`${file.name} couldn’t be opened. Use a JPG, PNG, WebP or GIF image.`);
  }
}

/** Draws the bitmap at the target size and encodes it. JPEG gets a white background, since it has no transparency. */
export async function encodeImage(bitmap: ImageBitmap, width: number, height: number, format: ImageFormat, quality = 0.9): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  const context = canvas.getContext("2d");
  if (!context) throw new ToolError("Your browser couldn’t process this image.");
  if (format === "image/jpeg") { context.fillStyle = "#ffffff"; context.fillRect(0, 0, canvas.width, canvas.height); }
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, format, format === "image/png" ? undefined : quality));
  canvas.width = canvas.height = 0;
  if (!blob) throw new ToolError("Your browser couldn’t create this image format. Try JPG or PNG.");
  // Some browsers silently fall back to PNG for unsupported types (e.g. WebP on older Safari).
  if (blob.type !== format) throw new ToolError(`Your browser can’t save ${FORMAT_LABELS[format]} images. Try ${format === "image/webp" ? "JPG" : "PNG"} instead.`);
  return blob;
}

/** Fits width × height inside a bounding box while keeping the aspect ratio (never upscales). */
export function fitWithin(width: number, height: number, maxWidth: number, maxHeight: number) {
  const ratio = Math.min(1, maxWidth / width, maxHeight / height);
  return { width: Math.round(width * ratio), height: Math.round(height * ratio) };
}
