// Kitchen status, derived from the lines and never stored, so it cannot drift
// from them. Shared by the kitchen/bar monitor, the cashier's order cards and
// the slow-line alarm, so the colours and the sound always agree.
//
//   line   unprinted → cooking (ticket printed) → served
//   round  one print batch: "Belum dicetak", "Dimasak x/y" or "Tersaji"
//   order  "Lunas", "Tersaji · menunggu bayar" or "Diproses x/y"
//
// A "kitchen line" is every row of an order sharing round, dish, name and note:
// a line the split bill carved between payers is still one line to the
// kitchen, exactly as the ticket prints it, and mark_items_served serves it as
// one. See docs/architecture.md#kitchen-status.
import { Order, OrderItem } from "../types/order";
import { SLOW_LINE_MINUTES, WARN_LINE_MINUTES } from "../types/tables";

export type LineState = "unprinted" | "cooking" | "served";

export type KitchenLine = {
  key: string;
  printBatch: number;
  menuId: number | null;
  name: string;
  note?: string;
  quantity: number;
  /** Every row behind this line; mark_items_served takes any of them. */
  itemIds: number[];
  state: LineState;
  sentAt: Date | null;
  servedAt: Date | null;
  /** Whole minutes since printed, on this device's clock. 0 if unknown. */
  minutes: number;
  /** Yellow: waiting WARN_LINE_MINUTES or more. */
  warn: boolean;
  /** Red, and rings: waiting SLOW_LINE_MINUTES or more. */
  overdue: boolean;
};

export type RoundStatus = {
  printBatch: number;
  label: string;
  state: LineState;
  lines: KitchenLine[];
  servedQty: number;
  totalQty: number;
  /** Minutes the oldest unserved printed line in this round has waited. */
  waitingMinutes: number | null;
  overdue: boolean;
};

export type OrderKitchenSummary = {
  rounds: RoundStatus[];
  servedQty: number;
  totalQty: number;
  unprintedQty: number;
  /** Lines printed and not yet served. */
  cookingQty: number;
  waitingMinutes: number | null;
  overdue: boolean;
  /** Short label for the order's chip. */
  label: string;
  tone: "paid" | "served" | "cooking" | "unprinted" | "empty";
};

export const roundLabel = (printBatch: number) => `Ronde ${printBatch}`;

const live = (i: OrderItem) => !i.isCancelled && i.quantity > 0;

function itemState(i: OrderItem): LineState {
  if (!i.isSent) return "unprinted";
  return i.servedAt ? "served" : "cooking";
}

export const lineKey = (orderId: number, l: Pick<KitchenLine, "printBatch" | "menuId" | "name" | "note">) =>
  `${orderId}|${l.printBatch}|${l.menuId ?? ""}|${l.name}|${l.note ?? ""}`;

export function kitchenLines(order: Order, now: number = Date.now()): KitchenLine[] {
  const byKey = new Map<string, KitchenLine>();

  for (const i of order.items) {
    if (!live(i)) continue;
    const key = lineKey(order.id, { printBatch: i.printBatch, menuId: i.menuId, name: i.name, note: i.note });
    const state = itemState(i);
    const existing = byKey.get(key);

    if (!existing) {
      byKey.set(key, {
        key,
        printBatch: i.printBatch,
        menuId: i.menuId,
        name: i.name,
        note: i.note,
        quantity: i.quantity,
        itemIds: i.id != null ? [i.id] : [],
        state,
        sentAt: i.sentAt ?? null,
        servedAt: i.servedAt ?? null,
        minutes: 0,
        warn: false,
        overdue: false,
      });
      continue;
    }

    existing.quantity += i.quantity;
    if (i.id != null) existing.itemIds.push(i.id);
    // The least advanced row decides: one unprinted piece means the line has
    // not all gone to the kitchen.
    const rank = { unprinted: 0, cooking: 1, served: 2 } as const;
    if (rank[state] < rank[existing.state]) existing.state = state;
    if (i.sentAt && (!existing.sentAt || i.sentAt < existing.sentAt)) existing.sentAt = i.sentAt;
    if (!i.servedAt) existing.servedAt = null;
  }

  const lines = [...byKey.values()];
  for (const l of lines) {
    if (l.state === "cooking" && l.sentAt) {
      l.minutes = Math.max(0, Math.floor((now - l.sentAt.getTime()) / 60000));
      l.warn = l.minutes >= WARN_LINE_MINUTES;
      l.overdue = l.minutes >= SLOW_LINE_MINUTES;
    }
    if (l.state !== "served") l.servedAt = null;
  }

  return lines.sort((a, b) => a.printBatch - b.printBatch || a.name.localeCompare(b.name));
}

function roundsOf(lines: KitchenLine[]): RoundStatus[] {
  const byBatch = new Map<number, KitchenLine[]>();
  for (const l of lines) {
    const list = byBatch.get(l.printBatch) ?? [];
    list.push(l);
    byBatch.set(l.printBatch, list);
  }

  return [...byBatch.entries()]
    .sort(([a], [b]) => a - b)
    .map(([printBatch, ls]) => {
      const totalQty = ls.reduce((s, l) => s + l.quantity, 0);
      const servedQty = ls.filter((l) => l.state === "served").reduce((s, l) => s + l.quantity, 0);
      const waiting = ls.filter((l) => l.state === "cooking" && l.sentAt);
      const state: LineState = ls.some((l) => l.state === "unprinted")
        ? "unprinted"
        : ls.every((l) => l.state === "served")
        ? "served"
        : "cooking";
      return {
        printBatch,
        label: roundLabel(printBatch),
        state,
        lines: ls,
        servedQty,
        totalQty,
        waitingMinutes: waiting.length ? Math.max(...waiting.map((l) => l.minutes)) : null,
        overdue: waiting.some((l) => l.overdue),
      };
    });
}

export function roundStateLabel(r: RoundStatus): string {
  if (r.state === "unprinted") return "Belum dicetak";
  if (r.state === "served") return "Tersaji";
  return `Dimasak ${r.servedQty}/${r.totalQty}`;
}

export function orderKitchenSummary(order: Order, now: number = Date.now()): OrderKitchenSummary {
  const lines = kitchenLines(order, now);
  const rounds = roundsOf(lines);
  const sum = (f: (l: KitchenLine) => boolean) => lines.filter(f).reduce((s, l) => s + l.quantity, 0);

  const totalQty = sum(() => true);
  const servedQty = sum((l) => l.state === "served");
  const unprintedQty = sum((l) => l.state === "unprinted");
  const cookingQty = sum((l) => l.state === "cooking");
  const waiting = lines.filter((l) => l.state === "cooking" && l.sentAt);

  let label: string;
  let tone: OrderKitchenSummary["tone"];
  if (order.status === "paid") {
    label = cookingQty > 0 ? `Lunas · diantar ${servedQty}/${totalQty}` : "Lunas";
    tone = "paid";
  } else if (totalQty === 0) {
    label = "Kosong";
    tone = "empty";
  } else if (servedQty === totalQty) {
    label = "Tersaji · menunggu bayar";
    tone = "served";
  } else if (cookingQty === 0 && servedQty === 0) {
    label = "Belum dicetak";
    tone = "unprinted";
  } else {
    label = `Diproses ${servedQty}/${totalQty}`;
    tone = "cooking";
  }

  return {
    rounds,
    servedQty,
    totalQty,
    unprintedQty,
    cookingQty,
    waitingMinutes: waiting.length ? Math.max(...waiting.map((l) => l.minutes)) : null,
    overdue: waiting.some((l) => l.overdue),
    label,
    tone,
  };
}

/**
 * Whether this order's unserved lines should ring at all.
 *
 * An open order, yes. A paid one only if it is takeaway: a dine-in table pays
 * at the end, after eating, so its food has arrived whether or not anyone
 * tapped served. A takeaway may pay first and still be waiting. Cancelled
 * orders never.
 */
export function alarmApplies(order: Order): boolean {
  if (order.status === "unpaid") return true;
  if (order.status === "paid") return !order.isDineIn;
  return false;
}

/** Printed, unserved lines the kitchen still owes, oldest first. */
export function waitingLines(order: Order, now: number = Date.now()): KitchenLine[] {
  return kitchenLines(order, now)
    .filter((l) => l.state === "cooking")
    .sort((a, b) => b.minutes - a.minutes);
}

/** Does the kitchen still owe this order anything it has been given? */
export function kitchenOwes(order: Order): boolean {
  return order.items.some((i) => live(i) && i.isSent && !i.servedAt);
}
