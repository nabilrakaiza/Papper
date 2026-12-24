// Shared by lib/menuPhoto.ts (the app) and lib/menuPhoto.web.ts (the website).

/** The same sizes as the files in public/pesan/foto: square, large and list. */
export const LARGE_PX = 900;
export const SMALL_PX = 176;

/** Above this the large one is saved again at a lower quality. */
export const LARGE_MAX_BYTES = 300_000;

export type PreparedPhoto = {
  /** Something an <Image> can show before it is uploaded. */
  preview: string;
  ext: "webp" | "jpg";
  contentType: "image/webp" | "image/jpeg";
  large: ArrayBuffer;
  small: ArrayBuffer;
};

/** Its message is meant for the person choosing the photo. */
export class PhotoError extends Error {}
