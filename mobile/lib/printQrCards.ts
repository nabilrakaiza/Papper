import type { TableQrSticker } from "./printer";

// The tablet prints QR stickers on the thermal printer (printTableQrCodes).
// The cards need the browser's print dialog; see printQrCards.web.ts.
export async function printQrCards(_tables: TableQrSticker[]): Promise<string | null> {
  return "Cetak kartu QR hanya tersedia di versi web.";
}
