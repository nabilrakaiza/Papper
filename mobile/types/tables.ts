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

/** Minutes a printed line may wait unserved before it turns red and rings. */
export const SLOW_LINE_MINUTES = 20;

/** Minutes after which a waiting line turns yellow. */
export const WARN_LINE_MINUTES = 10;

/** Pending requests older than this are expired by the database. */
export const TABLE_REQUEST_TTL_MINUTES = 10;
