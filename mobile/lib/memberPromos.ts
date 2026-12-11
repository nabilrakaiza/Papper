// Promo rules in words, for the planner, the till and the owner page.
//
// Pure formatting: the database decides whether a promo applies and for how
// much (member_promo_compute). Kept apart from lib/members.ts so it can be
// imported without a Supabase client.
import type { PromoDiscountType, PromoRules } from "../types/member";
import { MONTHS_LONG } from "./jakartaDate";

function rupiah(n: number): string {
  return "Rp " + Math.round(n).toLocaleString("id-ID");
}

export const DISCOUNT_TYPES: { key: PromoDiscountType; label: string; hint: string }[] = [
  { key: "percent", label: "Diskon %", hint: "Persen dari harga per item" },
  { key: "amount", label: "Potongan Rp", hint: "Rupiah dari harga per item" },
  { key: "price", label: "Harga spesial", hint: "Item dijual dengan harga ini" },
  { key: "bogo", label: "Beli 1 gratis 1", hint: "Item kedua yang sama gratis atau didiskon" },
];

/** ISO day numbers, Monday first, as the planner shows them. */
export const PROMO_DAYS: { day: number; label: string }[] = [
  { day: 1, label: "Sen" },
  { day: 2, label: "Sel" },
  { day: 3, label: "Rab" },
  { day: 4, label: "Kam" },
  { day: 5, label: "Jum" },
  { day: 6, label: "Sab" },
  { day: 7, label: "Min" },
];

/** "Diskon 20%", "Potong Rp 5.000", "Harga spesial Rp 20.000", "Beli 1 gratis 1". */
export function discountLabel(type: PromoDiscountType, value: number): string {
  switch (type) {
    case "percent":
      return `Diskon ${value}%`;
    case "amount":
      return `Potong ${rupiah(value)}`;
    case "price":
      return `Harga spesial ${rupiah(value)}`;
    case "bogo":
      return value >= 100 ? "Beli 1 gratis 1" : `Beli 1, item kedua diskon ${value}%`;
  }
}

/** "Sen–Jum 14:00–17:00", "Setiap hari", "Sab, Min". */
export function windowLabel(rules: Pick<PromoRules, "days" | "time_from" | "time_to">): string {
  const days = rules.days && rules.days.length < 7 ? [...rules.days].sort((a, b) => a - b) : null;
  let dayText = "Setiap hari";
  if (days) {
    const consecutive = days.every((d, i) => i === 0 || d === days[i - 1] + 1);
    const name = (d: number) => PROMO_DAYS.find((x) => x.day === d)?.label ?? String(d);
    dayText =
      consecutive && days.length > 2
        ? `${name(days[0])} – ${name(days[days.length - 1])}`
        : days.map(name).join(", ");
  }
  if (!rules.time_from || !rules.time_to) return dayText;
  const to = rules.time_to === "24:00" || rules.time_to === "00:00" ? "24:00" : rules.time_to;
  return `${dayText} ${rules.time_from} – ${to}`;
}

/** The optional limits, one phrase each; empty when there are none. */
export function limitsLabel(
  rules: Pick<PromoRules, "per_member_limit" | "per_order_limit" | "min_spend">
): string[] {
  const out: string[] = [];
  if (rules.per_member_limit) out.push(`maks ${rules.per_member_limit}x per member`);
  if (rules.per_order_limit) out.push(`maks ${rules.per_order_limit}x per pesanan`);
  if (rules.min_spend) out.push(`min. belanja ${rupiah(rules.min_spend)}`);
  return out;
}

/** What it covers: "Dessert, Kopi Susu". */
export function scopeLabel(categories: string[], menuNames: string[]): string {
  return [...categories, ...menuNames].join(", ") || "-";
}

/** "2026-12-01" → "Desember 2026". */
export function monthLabel(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return `${MONTHS_LONG[m - 1]} ${y}`;
}
