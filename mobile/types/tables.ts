// QR table ordering and kitchen batch timing. See docs/database.md#table-qr-ordering.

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
  status: TableRequestStatus;
  createdAt: Date;
  items: TableRequestItem[];
};

/**
 * One kitchen ticket's worth of an order: when it was first printed (server
 * clock) and when someone tapped "Sudah diantar". Only batches printed after
 * the feature shipped have one.
 */
export type KitchenBatch = {
  printBatch: number;
  sentAt: Date;
  servedAt: Date | null;
};

export type QrSettings = {
  enabled: boolean;
  /** "HH:MM", Asia/Jakarta. */
  opensAt: string;
  closesAt: string;
};

/** Minutes a sent batch may wait before its order is flagged and rings. */
export const SLOW_BATCH_MINUTES = 20;

/** Pending requests older than this are expired by the database. */
export const TABLE_REQUEST_TTL_MINUTES = 10;
