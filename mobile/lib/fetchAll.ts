// Reading more rows than one response carries.
//
// The API returns at most 1,000 rows per request (max_rows) and says nothing
// when it leaves the rest out. A page that adds up a month of order lines on
// the device then shows a total that is too low and looks perfectly normal.
// Use these for any list whose rows are summed or counted over a period.
//
// Both throw rather than return part of the rows: a figure that is missing can
// be retried, a wrong one is believed.
import { supabase } from "./supabase";

const PAGE_SIZE = 1000;
/** Ids go in the URL, so a long list of them is split over several requests. */
const IDS_PER_REQUEST = 200;

type PageResult = { data: unknown; error: unknown; count: number | null };

/**
 * Every row of a query. `page` builds it for one range and must select with
 * `{ count: "exact" }`, which is how this knows it has them all whatever the
 * server's limit is, and order by something unique, so no row falls between
 * two pages.
 */
export async function fetchAll<T>(page: (from: number, to: number) => PromiseLike<PageResult>): Promise<T[]> {
  const rows: T[] = [];
  for (;;) {
    const { data, error, count } = await page(rows.length, rows.length + PAGE_SIZE - 1);
    if (error) throw error;
    if (!Array.isArray(data) || count === null) throw new Error("fetchAll: no rows or no count in the answer");
    rows.push(...(data as T[]));
    if (rows.length >= count) return rows;
    if (data.length === 0) throw new Error(`fetchAll: got ${rows.length} of ${count} rows`);
  }
}

/** Every line or payment of these orders, by id within each group of orders. */
export async function fetchForOrders<T>(
  table: "order_items" | "order_payments",
  columns: string,
  orderIds: number[]
): Promise<T[]> {
  const groups: number[][] = [];
  for (let i = 0; i < orderIds.length; i += IDS_PER_REQUEST) groups.push(orderIds.slice(i, i + IDS_PER_REQUEST));
  const parts = await Promise.all(
    groups.map((ids) =>
      fetchAll<T>((from, to) =>
        supabase.from(table).select(columns, { count: "exact" }).in("order_id", ids).order("id").range(from, to)
      )
    )
  );
  return parts.flat();
}

/** What an order's total is worked out from (rowsSubtotal, orderTotal). */
export type PricedLine = { order_id: number; price: number; quantity: number; discount_amount: number | null };
export const PRICED_LINE_COLUMNS = "order_id, price, quantity, discount_amount";
