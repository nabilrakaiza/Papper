// QR table ordering and kitchen timing. See docs/database.md#table-qr-ordering.

/** A dining table. The QR token is never part of this — only a superadmin reads it. */
export type DiningTable = {
  id: number;
  label: string;
  isActive: boolean;
};

/** A table as the superadmin's Meja screen sees it, token included. */
export type DiningTableWithToken = DiningTable & {
  token: string;
  createdAt: Date;
};

export type TableRequestStatus = "pending" | "accepted" | "rejected" | "expired";

export type TableRequestItem = {
  id: number;
  menuId: number;
  /** Copied from the menu when the customer sent it, never from the customer. */
  name: string;
  price: number;
  quantity: number;
  note: string | null;
};

/** An order a customer sent from a table QR, waiting for the cashier. */
export type TableRequest = {
  id: number;
  tableId: number;
  tableLabel: string;
  customerName: string | null;
  /**
   * False when the customer sent it from a table staff had not opened (Buka
   * meja): it still arrives, but the cashier should check the customer is
   * really there before accepting.
   */
  tableWasOpen: boolean;
  status: TableRequestStatus;
  createdAt: Date;
  items: TableRequestItem[];
};

export type QrSettings = {
  enabled: boolean;
  /** "HH:MM", Asia/Jakarta. */
  opensAt: string;
  closesAt: string;
};

/**
 * Default minutes a printed line may wait unserved before it turns red and
 * rings. The live value is the superadmin's, per weekday and weekend, in
 * kitchen_settings; this is only used until it has been fetched.
 */
export const SLOW_LINE_MINUTES = 20;

/** The superadmin's alarm setting (kitchen_settings). */
export type KitchenSettings = {
  alarmEnabled: boolean;
  weekdayMinutes: number;
  weekendMinutes: number;
};

/** Pending requests older than this are expired by the database. */
export const TABLE_REQUEST_TTL_MINUTES = 10;

/**
 * Why a table takes QR orders right now (table_open_reason in
 * 20261211100100_table_open_gate.sql), or null when it does not:
 *   order   it has an unpaid order
 *   opened  staff tapped Buka meja in the last 30 minutes
 *   paid    an order on it was paid in the last 15 minutes
 */
export type TableOpenReason = "order" | "opened" | "paid";

/** A table on the cashier's Meja sheet. */
export type StaffTable = {
  id: number;
  label: string;
  openReason: TableOpenReason | null;
  /** When an 'opened' or 'paid' table closes itself; null otherwise. */
  openUntil: Date | null;
  unpaidOrderIds: number[];
};

/** Minutes a Buka meja lasts with no order. Mirrors table_open_reason. */
export const TABLE_OPEN_MINUTES = 30;
