// A menu's photo and description on the customer page, as an admin manages
// them. The database holds what an admin set; without that the page falls back
// to its own files (public/pesan/details.js and foto/), and so does this, so
// the screen shows what a customer sees. See docs/database.md#menu-details.
import "../public/pesan/details.js"; // sets window.PAPPER_DETAILS, as on the page
import { supabase } from "./supabase";
import { isConnectionError, NO_CONNECTION } from "./errors";
import { qrBaseUrl } from "./tableQr";
import type { PreparedPhoto } from "./menuPhoto.types";

export const DESCRIPTION_MAX = 400;
const BUCKET = "menu-photos";
/** A changed photo gets a new name, so phones may keep each one for a year. */
const CACHE_SECONDS = "31536000";

/** menu_details as stored: null = the page's own file, "" = none on purpose. */
export type StoredDetails = { description: string | null; photo: string | null };
export const NOTHING_STORED: StoredDetails = { description: null, photo: null };

export type PhotoUrls = { small: string; large: string };

type OwnDetails = { text?: string; photo?: boolean };
const OWN: Record<number, OwnDetails> = (globalThis as any).PAPPER_DETAILS ?? {};

/** What the page has in its own files for this menu. */
export function ownText(menuId: number): string {
  return OWN[menuId]?.text ?? "";
}

export function ownPhoto(menuId: number): PhotoUrls | null {
  const base = qrBaseUrl();
  if (!OWN[menuId]?.photo || !base) return null;
  return { small: `${base}/pesan/foto/${menuId}-s.webp`, large: `${base}/pesan/foto/${menuId}.webp` };
}

const smallName = (photo: string) => photo.replace(/\.(webp|jpg)$/, "-s.$1");

export function photoOf(menuId: number, stored: StoredDetails): PhotoUrls | null {
  if (stored.photo === null) return ownPhoto(menuId);
  if (stored.photo === "") return null;
  const url = (name: string) => supabase.storage.from(BUCKET).getPublicUrl(name).data.publicUrl;
  return { small: url(smallName(stored.photo)), large: url(stored.photo) };
}

export function textOf(menuId: number, stored: StoredDetails): string {
  return stored.description ?? ownText(menuId);
}

const REASONS: Record<string, string> = {
  not_found: "Menu ini tidak ditemukan.",
  too_long: `Deskripsi maksimal ${DESCRIPTION_MAX} huruf.`,
  too_big: "Foto ini terlalu besar. Coba foto lain.",
  not_uploaded: "Foto belum terunggah. Silakan coba lagi.",
  invalid_photo: "Foto ini tidak bisa dipakai. Coba foto lain.",
};

type Result = { error: string | null };

function failure(error: { message?: string; code?: string }, what: string): Result {
  console.error(`Failed to save a menu's ${what}:`, error.message);
  if (isConnectionError(error)) return { error: `${NO_CONNECTION} Belum tersimpan.` };
  return { error: "Gagal menyimpan. Silakan coba lagi." };
}

async function setPhoto(menuId: number, photo: string | null): Promise<Result> {
  const { data, error } = await supabase.rpc("set_menu_photo", { p_menu_id: menuId, p_photo: photo });
  if (error) return failure(error, "photo");
  if (!data?.ok) return { error: REASONS[data?.reason] ?? "Gagal menyimpan foto." };
  return { error: null };
}

/**
 * Delete this menu's pictures except the one in use, also any left by an
 * earlier save that was cut off. A failure only wastes a little space, and the
 * next change tries again.
 */
async function removeOldPhotos(menuId: number, keep: string | null) {
  const bucket = supabase.storage.from(BUCKET);
  const { data } = await bucket.list(String(menuId));
  const old = (data ?? [])
    .map((f) => `${menuId}/${f.name}`)
    .filter((name) => !keep || (name !== keep && name !== smallName(keep)));
  if (old.length === 0) return;
  const { error } = await bucket.remove(old);
  if (error) console.warn("Failed to remove old menu photos:", error.message);
}

/** 32 random hex digits, the only names the bucket accepts. */
function randomName(): string {
  let name = Date.now().toString(16);
  while (name.length < 32) name += Math.floor(Math.random() * 16).toString(16);
  return name.slice(0, 32);
}

export async function savePhoto(menuId: number, photo: PreparedPhoto): Promise<Result> {
  const bucket = supabase.storage.from(BUCKET);
  const name = `${menuId}/${randomName()}.${photo.ext}`;
  const options = { contentType: photo.contentType, cacheControl: CACHE_SECONDS, upsert: false };
  const uploads = await Promise.all([
    bucket.upload(name, photo.large, options),
    bucket.upload(smallName(name), photo.small, options),
  ]);
  const failed = uploads.find((u) => u.error)?.error;
  const result = failed ? failure({ message: failed.message }, "photo") : await setPhoto(menuId, name);
  if (result.error) {
    // The page still shows the old one; leave nothing behind.
    await bucket.remove([name, smallName(name)]);
    return result;
  }
  await removeOldPhotos(menuId, name);
  return result;
}

/** No photo on the page, even if it has a file of its own. */
export async function removePhoto(menuId: number): Promise<Result> {
  const result = await setPhoto(menuId, OWN[menuId]?.photo ? "" : null);
  if (!result.error) await removeOldPhotos(menuId, null);
  return result;
}

/** Back to the photo that came with the page. */
export async function restorePhoto(menuId: number): Promise<Result> {
  const result = await setPhoto(menuId, null);
  if (!result.error) await removeOldPhotos(menuId, null);
  return result;
}

export async function saveDescription(menuId: number, text: string): Promise<Result> {
  const clean = text.trim();
  const { data, error } = await supabase.rpc("set_menu_description", {
    p_menu_id: menuId,
    // The page's own text needs no copy here; an empty one is stored as "".
    p_description: clean === ownText(menuId) ? null : clean,
  });
  if (error) return failure(error, "description");
  if (!data?.ok) return { error: REASONS[data?.reason] ?? "Gagal menyimpan deskripsi." };
  return { error: null };
}
