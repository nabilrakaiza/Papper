// Web only: opens the table cards (qrCards.ts) in a new window, then the
// browser's print dialog. Kept out of the tablet bundle, with its logo and fonts.
import { Asset } from "expo-asset";
import { toString as qrToSvg } from "qrcode";
import { Nunito_600SemiBold, Nunito_800ExtraBold, Nunito_900Black } from "@expo-google-fonts/nunito";
import type { TableQrSticker } from "./printer";
import { qrCardsHtml } from "./qrCards";

const logo = require("../assets/images/logonabawi.png");

// Absolute, because the new window is about:blank.
const assetUrl = (module: any) => new URL(Asset.fromModule(module).uri, window.location.href).href;

/** Resolves to an error message, or null once the window is ready to print. */
export async function printQrCards(tables: TableQrSticker[]): Promise<string | null> {
  // Opened before the first await: Safari blocks a window opened after one.
  const w = window.open("", "_blank");
  if (!w) return "Jendela cetak diblokir browser. Izinkan pop-up untuk situs ini.";
  try {
    const cards = await Promise.all(
      tables.map(async (t) => ({
        label: t.label,
        area: t.area,
        qrSvg: await qrToSvg(t.url, { type: "svg", errorCorrectionLevel: "M", margin: 2 }),
      }))
    );
    w.document.write(
      qrCardsHtml(cards, {
        logo: assetUrl(logo),
        semiBold: assetUrl(Nunito_600SemiBold),
        extraBold: assetUrl(Nunito_800ExtraBold),
        black: assetUrl(Nunito_900Black),
      })
    );
    // Printing before the logo and fonts arrive would leave them out.
    w.addEventListener("load", () => {
      w.document.fonts.ready.then(() => w.print());
    });
    w.document.close();
    return null;
  } catch {
    w.close();
    return "Gagal menyiapkan kartu QR. Silakan coba lagi.";
  }
}
