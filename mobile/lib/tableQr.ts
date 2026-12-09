// The URL a table's QR code carries: the customer page (public/pesan/) with the
// table's token in the query string. See docs/operations.md#table-qr-ordering.
import { Platform } from "react-native";

/**
 * Where the customer page is served — the web deployment's origin, e.g.
 * https://papper.example.com. Set EXPO_PUBLIC_QR_BASE_URL for the tablet build;
 * the web build falls back to its own origin, since the page ships with it.
 */
export function qrBaseUrl(): string | null {
  const configured = process.env.EXPO_PUBLIC_QR_BASE_URL?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  if (Platform.OS === "web" && typeof window !== "undefined") return window.location.origin;
  return null;
}

export function tableOrderUrl(token: string): string | null {
  const base = qrBaseUrl();
  return base ? `${base}/pesan/?t=${encodeURIComponent(token)}` : null;
}
