// The table cards printed from the web build: 80 x 120 mm, the size of the
// stands on the tables, with the table's QR on the front and "Cara Pesan" on
// the back. Pure HTML building, so the layout can be checked without a browser
// session; printQrCards.web.ts supplies the QR images, the logo and the fonts.

export type QrCard = { label: string; area?: string | null; /** Inline SVG. */ qrSvg: string };
export type QrCardAssets = { logo: string; semiBold: string; extraBold: string; black: string };

const CARD_W = 80;
const CARD_H = 120;
const PER_SHEET = 4;
// Four cards on A4, 10 mm apart and centred. The left and right margins are
// equal, so swapping the two columns on the back page puts every back exactly
// behind its front when the sheet is turned on its long edge.
const LEFTS = [20, 110];
const TOPS = [23.5, 153.5];

// Button names are the customer page's own (public/pesan/).
const STEPS: [string, string][] = [
  ["Scan kode QR", "Buka kamera HP, arahkan ke kode QR di sisi depan, lalu buka tautannya."],
  ["Pilih menu", "Tekan Tambah pada menu pilihan Anda."],
  ["Periksa pesanan", "Tekan Lihat pesanan. Atur jumlah dan tulis catatan bila perlu."],
  ["Kirim ke kasir", "Tekan Kirim ke kasir, pastikan nomor meja benar, lalu tekan Ya, kirim."],
  ["Tunggu di meja", "Pesanan akan diantar ke meja Anda."],
  ["Bayar di kasir", "Bayar setelah selesai makan."],
];

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** The largest size up to `max` pt at which `text` fits the card on one line,
 *  but never below `min`, where it wraps instead. */
function fitPt(text: string, max: number, min: number) {
  const WIDTH_PT = 190; // 67 mm of the 70 mm inside the padding
  const widthEm = [...text].reduce((em, c) => em + (/[MWmw@]/.test(c) ? 1.15 : 0.68), 0);
  return Math.max(min, Math.min(max, Math.floor(WIDTH_PT / Math.max(widthEm, 1))));
}

const css = (a: QrCardAssets) => `
@font-face { font-family: Nunito; font-weight: 600; src: url("${a.semiBold}"); }
@font-face { font-family: Nunito; font-weight: 800; src: url("${a.extraBold}"); }
@font-face { font-family: Nunito; font-weight: 900; src: url("${a.black}"); }
@page { size: A4 portrait; margin: 0; }
* { box-sizing: border-box; margin: 0; padding: 0; }
html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body { font-family: Nunito, system-ui, sans-serif; color: #1f2a1a; }
.sheet { position: relative; width: 210mm; height: 297mm; overflow: hidden; break-after: page; background: #fff; }
.sheet:last-of-type { break-after: auto; }
.card { position: absolute; width: ${CARD_W}mm; height: ${CARD_H}mm; }
.mark { position: absolute; background: #000; }
/* The colour runs 3 mm past the cut line, so a small shift in the printer or
   the cut leaves no white edge. */
.band { position: absolute; left: -3mm; right: -3mm; background: #3f6b33; }
.front .band { bottom: -3mm; height: 35mm; }
.logo { position: absolute; left: 26mm; top: 2.5mm; width: 28mm; height: 28mm; }
.qr { position: absolute; left: 15mm; top: 32mm; width: 50mm; height: 50mm; }
.qr svg { display: block; width: 100%; height: 100%; }
.foot { position: absolute; left: 5mm; right: 5mm; top: 88mm; height: 32mm; padding-bottom: 2mm; color: #fff; text-align: center; display: flex; flex-direction: column; align-items: center; justify-content: center; }
.scan { font-weight: 900; font-size: 13.5pt; line-height: 1.15; }
.label { font-weight: 900; line-height: 1.05; overflow-wrap: anywhere; }
.area { font-weight: 800; line-height: 1.2; color: #f7d9a8; overflow-wrap: anywhere; }
.back .band { top: -3mm; height: 18mm; }
.back h1 { position: absolute; left: 6mm; right: 6mm; top: 0; height: 15mm; display: flex; align-items: center; justify-content: center; color: #fff; font-weight: 900; font-size: 19pt; }
.steps { position: absolute; left: 6mm; right: 6mm; top: 19mm; list-style: none; }
.steps li { display: flex; gap: 3mm; align-items: flex-start; margin-bottom: 2.3mm; }
.steps .n { flex: none; width: 7mm; height: 7mm; border-radius: 50%; background: #d8903f; color: #fff; font-weight: 900; font-size: 11.5pt; line-height: 7mm; text-align: center; }
.steps b { display: block; font-weight: 900; font-size: 10.5pt; line-height: 1.2; }
.steps span { display: block; font-weight: 600; font-size: 8.6pt; line-height: 1.28; color: #3d4a37; }
.tip { position: absolute; left: 6mm; right: 6mm; bottom: 5mm; border-top: .35mm solid #d8903f; padding-top: 2.2mm; text-align: center; font-weight: 800; font-size: 8.6pt; line-height: 1.35; color: #3f6b33; }
.note { position: absolute; left: 20mm; right: 20mm; bottom: 7mm; font-weight: 600; font-size: 8pt; color: #555; display: flex; justify-content: space-between; align-items: center; }
.ruler { width: 50mm; height: 3mm; border: .3mm solid #555; border-top: 0; font-size: 7pt; line-height: 2.4mm; text-align: center; }
`;

function frontHtml(card: QrCard, logo: string) {
  const area = card.area
    ? `<div class="area" style="font-size:${fitPt(card.area, 10.5, 7.5)}pt">${escapeHtml(card.area)}</div>`
    : "";
  return (
    `<img class="logo" src="${logo}" alt=""><div class="qr">${card.qrSvg}</div><div class="band"></div>` +
    `<div class="foot"><div class="scan">Scan untuk memesan</div>` +
    `<div class="label" style="font-size:${fitPt(card.label, 33, 14)}pt">${escapeHtml(card.label)}</div>${area}</div>`
  );
}

// The same for every table, so no card can end up with another table's back.
const BACK_HTML =
  `<div class="band"></div><h1>Cara Pesan</h1><ol class="steps">` +
  STEPS.map(([title, text], i) => `<li><div class="n">${i + 1}</div><div><b>${title}</b><span>${text}</span></div></li>`).join("") +
  `</ol><div class="tip">Mau tambah? Scan lagi QR yang sama.<br>Ada kendala? Panggil pelayan kami.</div>`;

/** Short lines outside each corner, clear of the 3 mm of extra colour. */
function cutMarks(left: number, top: number) {
  let html = "";
  for (const x of [left, left + CARD_W]) {
    for (const y of [top, top + CARD_H]) {
      const markX = x === left ? x - 4.8 : x + 3.3;
      const markY = y === top ? y - 4.8 : y + 3.3;
      html += `<i class="mark" style="left:${markX}mm;top:${y - 0.1}mm;width:1.5mm;height:.2mm"></i>`;
      html += `<i class="mark" style="left:${x - 0.1}mm;top:${markY}mm;width:.2mm;height:1.5mm"></i>`;
    }
  }
  return html;
}

function sheetHtml(side: "front" | "back", contents: string[], note: string) {
  const cards = contents.map((content, i) => {
    const column = side === "back" ? 1 - (i % 2) : i % 2;
    const left = LEFTS[column];
    const top = TOPS[Math.floor(i / 2)];
    return `<div class="card ${side}" style="left:${left}mm;top:${top}mm">${content}</div>${cutMarks(left, top)}`;
  });
  return `<section class="sheet">${cards.join("")}<div class="note"><span>${note}</span><div class="ruler">5 cm</div></div></section>`;
}

/** The whole document: a front page, then its back page, for every four cards. */
export function qrCardsHtml(cards: QrCard[], assets: QrCardAssets) {
  let body = "";
  for (let i = 0; i < cards.length; i += PER_SHEET) {
    const group = cards.slice(i, i + PER_SHEET);
    const n = i / PER_SHEET + 1;
    body += sheetHtml(
      "front",
      group.map((c) => frontHtml(c, assets.logo)),
      `Lembar ${n}, depan. Cetak skala 100%, bolak-balik, balik di sisi panjang.`
    );
    body += sheetHtml("back", group.map(() => BACK_HTML), `Lembar ${n}, belakang`);
  }
  return `<!doctype html><html lang="id"><head><meta charset="utf-8"><title>QR Meja</title><style>${css(assets)}</style></head><body>${body}</body></html>`;
}
