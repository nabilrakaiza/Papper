// The website's version of menuPhoto.ts: the browser's file picker and a
// canvas. Drawing on a canvas keeps only the pixels, so the location, date and
// camera in the file are left behind.
import { LARGE_MAX_BYTES, LARGE_PX, PhotoError, PreparedPhoto, SMALL_PX } from "./menuPhoto.types";

function chooseFile(): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/*";
    // In the page, or Safari may drop it before the file is chosen.
    input.style.display = "none";
    document.body.appendChild(input);
    const done = (file: File | null) => {
      input.remove();
      resolve(file);
    };
    input.addEventListener("change", () => done(input.files?.[0] ?? null));
    input.addEventListener("cancel", () => done(null));
    input.click();
  });
}

function load(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      // iPhone photos (HEIC) open in Safari but not in Chrome.
      const heic = /\.(heic|heif)$/i.test(file.name) || /hei[cf]/i.test(file.type);
      reject(
        new PhotoError(
          heic
            ? "Browser ini tidak bisa membuka foto iPhone (HEIC). Unggah dari HP, atau ubah dulu ke JPG."
            : "File ini tidak bisa dibaca sebagai foto. Pilih foto JPG atau PNG."
        )
      );
    };
    img.src = url;
  });
}

/** The centre square of `source`, `size` pixels a side. */
function square(source: HTMLImageElement | HTMLCanvasElement, size: number): HTMLCanvasElement {
  const width = source instanceof HTMLImageElement ? source.naturalWidth : source.width;
  const height = source instanceof HTMLImageElement ? source.naturalHeight : source.height;
  const side = Math.min(width, height);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx || side === 0) throw new PhotoError("Foto ini tidak bisa dibaca. Coba foto lain.");
  ctx.fillStyle = "#ffffff"; // under a transparent PNG
  ctx.fillRect(0, 0, size, size);
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, (width - side) / 2, (height - side) / 2, side, side, 0, 0, size, size);
  return canvas;
}

function encode(canvas: HTMLCanvasElement, type: PreparedPhoto["contentType"], quality: number): Promise<Blob> {
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new PhotoError("Foto ini tidak bisa diproses. Coba foto lain."))),
      type,
      quality
    )
  );
}

/** Null when nothing was chosen. */
export async function pickMenuPhoto(): Promise<PreparedPhoto | null> {
  const file = await chooseFile();
  if (!file) return null;

  const img = await load(file);
  const large = square(img, Math.min(LARGE_PX, img.naturalWidth, img.naturalHeight));
  const small = square(large, SMALL_PX);

  // Safari cannot write WebP and quietly hands back a PNG instead.
  let big = await encode(large, "image/webp", 0.8);
  const contentType = big.type === "image/webp" ? "image/webp" : "image/jpeg";
  if (contentType === "image/jpeg") big = await encode(large, contentType, 0.8);
  if (big.size > LARGE_MAX_BYTES) big = await encode(large, contentType, 0.55);
  const list = await encode(small, contentType, 0.75);

  return {
    preview: large.toDataURL("image/jpeg", 0.8),
    ext: contentType === "image/webp" ? "webp" : "jpg",
    contentType,
    large: await big.arrayBuffer(),
    small: await list.arrayBuffer(),
  };
}
