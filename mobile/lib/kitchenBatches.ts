// Kitchen batch timing: which batches of an order are still on their way to
// the table, and which have waited too long. Shared by the order card and the
// slow-order alarm, so the red card and the sound always agree.
import { Order } from "../types/order";
import { KitchenBatch, SLOW_BATCH_MINUTES } from "../types/tables";

export type WaitingBatch = KitchenBatch & {
  /** Whole minutes since the ticket printed, on this device's clock. */
  minutes: number;
  overdue: boolean;
};

/** "Pesanan awal" for the first ticket, "Tambahan 1", "Tambahan 2"… after it. */
export function batchLabel(printBatch: number): string {
  return printBatch <= 1 ? "Pesanan awal" : `Tambahan ${printBatch - 1}`;
}

/**
 * Whether this order's unserved batches should ring at all.
 *
 * An open order, yes. A paid one only if it is takeaway: a dine-in table pays
 * at the end, after eating, so its food has arrived whether or not anyone
 * tapped "Sudah diantar". A takeaway may pay first and still be waiting.
 * Cancelled orders never.
 */
export function alarmApplies(order: Order): boolean {
  if (order.status === "unpaid") return true;
  if (order.status === "paid") return !order.isDineIn;
  return false;
}

/**
 * Printed, not yet served, and still holding a live line — a batch whose lines
 * were all removed after printing has nothing left to carry out.
 */
export function waitingBatches(order: Order, now: number = Date.now()): WaitingBatch[] {
  return (order.batches ?? [])
    .filter((b) => !b.servedAt)
    .filter((b) => order.items.some((i) => i.printBatch === b.printBatch && !i.isCancelled && i.quantity > 0))
    .map((b) => {
      const minutes = Math.max(0, Math.floor((now - b.sentAt.getTime()) / 60000));
      return { ...b, minutes, overdue: minutes >= SLOW_BATCH_MINUTES };
    });
}

export const batchKey = (orderId: number, printBatch: number) => `${orderId}:${printBatch}`;
