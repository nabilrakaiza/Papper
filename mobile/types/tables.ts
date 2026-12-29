// QR table ordering and kitchen timing. See docs/database.md#table-qr-ordering.

/**
 * An area of the café (Area Bar, Deck Atas, ...) that tables are grouped by,
 * in `sortOrder`. A table with no area is shown under NO_AREA_NAME.
 */
export type TableArea = {
  id: number;
  name: string;
  sortOrder: number;
};

/** Where a table with no area is listed, after every named area. */
export const NO_AREA_NAME = "Lainnya";

/** A dining table. The QR token is never part of this — only a superadmin reads it. */
export type DiningTable = {
  id: number;
  label: string;
  isActive: boolean;
  /** Null: the table is in Lainnya. */
  areaId: number | null;
  area: string | null;
  /** Its place in its area, 1 first (tables.sort_order). Null from a database without it. */
  sortOrder: number | null;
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

/** The cashier's last message to the customer who sent an order or a request. */
export type CustomerReply = { text: string; at: Date };

/** An order a customer sent from a table QR, waiting for the cashier. */
export type TableRequest = {
  id: number;
  tableId: number;
  tableLabel: string;
  /** The table's area, or null for Lainnya. */
  tableArea: string | null;
  customerName: string | null;
  /**
   * False when the customer sent it from a table staff had not opened (Buka
   * meja): it still arrives, but the cashier should check the customer is
   * really there before accepting.
   */
  tableWasOpen: boolean;
  status: TableRequestStatus;
  createdAt: Date;
  /** Undefined from a database without replies: the app then offers none. */
  reply: CustomerReply | null | undefined;
  items: TableRequestItem[];
};

/** What a customer can ask for from the table QR page, besides an order. */
export type TableCallKind = "bill" | "cutlery" | "tissue" | "clean" | "waiter" | "other";

export const TABLE_CALL_NAMES: Record<TableCallKind, string> = {
  bill: "Minta bill",
  cutlery: "Alat makan",
  tissue: "Tisu",
  clean: "Bersihkan meja",
  waiter: "Panggil pelayan",
  other: "Lainnya",
};

/** A customer request (table_calls) that is still going. */
export type TableCall = {
  id: number;
  tableId: number;
  tableLabel: string;
  tableArea: string | null;
  kind: TableCallKind;
  note: string | null;
  /** pending: nobody has answered. accepted: someone is on it. */
  status: "pending" | "accepted";
  tableWasOpen: boolean;
  createdAt: Date;
  /** Undefined from a database without replies: the app then offers none. */
  reply: CustomerReply | null | undefined;
};

export type QrSettings = {
  enabled: boolean;
  /**
   * Whether the customer page offers requests (bill, cutlery, waiter, ...).
   * Null against a database without them: the app then shows nothing of it.
   */
  callsEnabled: boolean | null;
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
  /**
   * The whole kitchen system (monitor, alarms, served tracking on the cashier
   * and the customer page). Off: the café works as before kitchen status
   * existed. Superadmin only, set_kitchen_enabled().
   */
  kitchenEnabled: boolean;
  alarmEnabled: boolean;
  weekdayMinutes: number;
  weekendMinutes: number;
  /**
   * The table check alarm (kitchen_settings.table_check_*), which does not
   * depend on the kitchen system. Null against a database without it.
   */
  tableCheck: { enabled: boolean; minutes: number } | null;
};

/** Pending requests older than this are expired by the database. */
export const TABLE_REQUEST_TTL_MINUTES = 10;

/** How long after sending an order a phone still shows it, and so a reply to it. */
export const REPLY_WINDOW_MINUTES = 180;

/**
 * Why a table takes QR orders right now (table_open_reason, latest in
 * 20261212100600_close_table_when_paid.sql), or null when it does not:
 *   order   it has an unpaid order
 *   opened  staff tapped Buka meja in the last 30 minutes
 * Paying the last unpaid order closes the table.
 */
export type TableOpenReason = "order" | "opened";

/** A table on the cashier's Meja sheet. */
export type StaffTable = {
  id: number;
  label: string;
  /** Null: the table is in Lainnya. */
  areaId: number | null;
  area: string | null;
  /** The area's place in the café's order; null for Lainnya. */
  areaSort: number | null;
  /** The table's place in its area, 1 first (tables.sort_order). */
  sortOrder: number | null;
  openReason: TableOpenReason | null;
  /** When an 'opened' table closes itself; null otherwise. */
  openUntil: Date | null;
  unpaidOrderIds: number[];
  /**
   * False: the table check alarm is off for this table, until someone turns it
   * back on. Null against a database without the alarm.
   */
  checkAlarm: boolean | null;
};

/**
 * A table whose guests have an unpaid bill but have not ordered in a while
 * (tables_to_check), or an order with no table ("Tulis sendiri"). Which ones
 * those are is decided in the database: 20261226110000_table_check_alarm.sql.
 */
export type TableCheck = {
  key: string;
  label: string;
  area: string | null;
  orderIds: number[];
  lastOrderAt: Date;
  /** When it started ringing: a later one for the same table is a new alarm. */
  dueAt: Date;
};

/** What the kitchen/bar monitor can also ring for (kitchen_notices). */
export const NOTICE_KINDS = ["order", "call", "check"] as const;
export type NoticeKind = (typeof NOTICE_KINDS)[number];

/** Something a cashier still has to answer, as the monitor sees it. */
export type KitchenNotice = {
  key: string;
  kind: NoticeKind;
  label: string;
  area: string | null;
  /** What was asked for. Only for a call. */
  callKind: TableCallKind | null;
  /** When it was sent; for a check, the table's last order. */
  since: Date;
};

/** Minutes a Buka meja lasts with no order. Mirrors table_open_reason. */
export const TABLE_OPEN_MINUTES = 30;
