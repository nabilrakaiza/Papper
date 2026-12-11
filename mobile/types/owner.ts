// Shapes returned by the owner_* report functions
// (supabase/migrations/20260926100100_owner_reports.sql). Money is integer
// Rupiah except where noted; dates are Asia/Jakarta "YYYY-MM-DD".
import type { PromoDiscountType } from "./member";

export type SalesSummary = {
  transactions: number;
  /** Σ price × qty, before discount and tax. */
  gross: number;
  /**
   * Rupiah given away by member benefits (free reward drinks, tumbler
   * discounts…), taken off lines before the order's discount %.
   * 20261209180000_line_discounts.sql; absent from a database without it.
   */
  line_discount?: number;
  /** Gross less both discounts, rounded per order. */
  net: number;
  /** The order-% discount only: gross − line_discount − discount = net. */
  discount: number;
  /** Collected less net. Shown on its own, never counted as revenue. */
  tax: number;
  /** What the customers actually paid: net + tax. Equals Penjualan's total. */
  collected: number;
};

export type SalesCosting = {
  cogs: number;
  /** Net sales of lines whose menu has an HPP. */
  costed_net: number;
  /** Net sales of lines with no HPP: custom items and menus never costed. */
  uncosted_net: number;
};

export type DailySales = {
  date: string;
  gross: number;
  net: number;
  /** What customers paid that day: Σ orderTotal(). Matches Penjualan's bars. */
  collected: number;
  orders: number;
};
export type WeekdaySales = { dow: number; gross: number; orders: number };
export type HourlySales = { hour: number; gross: number; orders: number };

export type ItemSales = {
  /** Null for a custom off-menu item. */
  menu_id: number | null;
  name: string;
  /** The menu's current category; "Custom" for off-menu items. */
  category: string;
  qty: number;
  gross: number;
  /** Rupiah of member line discounts on this item. */
  line_discount?: number;
  /** Rows carrying a free reward, birthday or welcome benefit. */
  free_qty?: number;
  net: number;
  /** Null when the menu has no HPP set. */
  cogs: number | null;
};

export type PaymentMethodSales = {
  /** Null for a paid order with no payment row. */
  method: string | null;
  /** Payers, not orders: a split bill counts once per payer. */
  count: number;
  amount: number;
};

export type SalesReport = {
  summary: SalesSummary;
  costing: SalesCosting;
  daily: DailySales[];
  weekday: WeekdaySales[];
  hourly: HourlySales[];
  items: ItemSales[];
  payments: PaymentMethodSales[];
};

/**
 * daily_sales_report (20260929100100_daily_sales_report.sql): the same report
 * for one Jakarta day, for the cashier's Penjualan Harian screen. Worked out by
 * the same SQL as SalesReport, so the figures match the owner's for that day
 * exactly — less every cost figure, and the per-day and per-weekday series,
 * which mean nothing over a single day.
 */
export type DailySalesReport = {
  summary: SalesSummary;
  hourly: HourlySales[];
  items: Omit<ItemSales, "cogs">[];
  payments: PaymentMethodSales[];
};

export type OrderStatus = "unpaid" | "paid" | "cancelled";

export type OwnerOrderRow = {
  id: number;
  daily_number: number | null;
  created_at: string;
  customer_name: string | null;
  seat: string | null;
  is_dine_in: boolean | null;
  status: OrderStatus;
  discount: number;
  /** Tax percentage, 0–100. */
  tax: number;
  /** Times the order was reopened to correct it after payment. 0 = never. */
  reopen_seq: number;
  item_count: number;
  /** Member line discounts on the order. */
  line_discount?: number;
  /** orderTotal(): charged if paid, current if open, forgone if cancelled. */
  total: number;
  methods: string[];
};

export type OwnerOrdersPage = { total_count: number; rows: OwnerOrderRow[] };

export type PurchaseItem = {
  stock_id: number | null;
  /** Set when the item is a bahan non-stok; stock_id is then null. */
  non_stock_item_id?: number | null;
  name: string;
  unit: string | null;
  purchases: number;
  quantity: number;
  spend: number;
  min_price: number;
  max_price: number;
  /** Unit price of the earliest purchase in the period. */
  first_price: number;
  /** Unit price of the latest purchase in the period. */
  last_price: number;
  last_bought: string;
};

export type PurchaseReport = {
  summary: { spend: number; purchases: number; items: number };
  items: PurchaseItem[];
  daily: { date: string; spend: number; purchases: number }[];
};

/** owner_member_report (20261209180100_members.sql): counts and money, no personal data. */
export type MemberReport = {
  members: {
    total: number;
    active: number;
    /** Active, with the membership running out within 30 days. */
    expiring: number;
    expired: number;
    /** Registered, membership not paid yet. */
    pending: number;
    /** Agreed to promotional messages. */
    consent: number;
  };
  /** Membership years bought in the range: first ones and renewals. */
  sales: { joins: number; renewals: number };
  stamps_earned: number;
  /** Per benefit kind, on orders paid in the range. */
  benefits: Partial<Record<"tumbler" | "reward" | "birthday" | "welcome" | "promo", { count: number; amount: number }>>;
  /** Per member promo, on orders paid in the range. Adds up to benefits.promo. */
  promos: {
    id: number;
    title: string;
    /** "YYYY-MM-01". */
    month: string;
    discount_type: PromoDiscountType;
    discount_value: number;
    /** Discounted units (pairs for buy 1 get 1). */
    uses: number;
    lines: number;
    amount: number;
  }[];
  /** Paid orders linked to a member in the range, and what they came to. */
  member_orders: { orders: number; members: number; collected: number };
};
