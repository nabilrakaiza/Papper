// Names for member benefits, shared by the till, receipts and reports.
//
// Kept apart from lib/members.ts (which talks to Supabase) so the receipt
// renderer and its tests can import it without pulling in a client.
import { MemberBenefitKind, OrderItem } from "../types/order";

/** How a benefit reads on screen and on the receipt. Short: the receipt is 32 columns. */
export const BENEFIT_LABEL: Record<MemberBenefitKind, string> = {
  tumbler: "Diskon tumbler",
  reward: "Voucher stempel",
  birthday: "Voucher ultah",
  welcome: "Paket member",
  promo: "Promo member",
};

/** One line under a discounted item: "Voucher stempel" or "Voucher stempel + Diskon tumbler". */
export function benefitLabel(kinds: readonly MemberBenefitKind[]): string {
  const unique = [...new Set(kinds)];
  return unique.length === 0 ? "Diskon member" : unique.map((k) => BENEFIT_LABEL[k]).join(" + ");
}

/** True when any line on the order carries a member benefit. */
export function hasLineDiscount(items: readonly Pick<OrderItem, "discountAmount">[]): boolean {
  return items.some((i) => (i.discountAmount ?? 0) > 0);
}
