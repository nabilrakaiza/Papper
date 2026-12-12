import { Order } from "../types/order";

export async function printReceipt(order: Order) {
  // No Bluetooth printer on web — no-op or fallback behavior
  console.warn("Printing is not supported on web.");
  // Optionally: trigger a browser print dialog, or generate a PDF instead
}
// The web build prints QR sheets through the browser instead (tables.tsx).
export type TableQrSticker = { label: string; area?: string | null; url: string };

export async function printTableQrCodes(
  _printer: { address: string },
  _tables: TableQrSticker[],
): Promise<{ error: string | null }> {
  return { error: "Cetak lewat printer thermal hanya tersedia di aplikasi tablet." };
}
