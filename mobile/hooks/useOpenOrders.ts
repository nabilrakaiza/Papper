// Every unpaid order, read-only, for the superadmin's Rincian Pesanan: the
// lines carry the print and serve times that the minutes and the kitchen
// status are worked out from (lib/kitchenStatus.ts).
//
// Its own small query rather than more columns on that page's list, which can
// span a month: only open orders have a running clock, and they are few.
import { useCallback, useRef, useState } from "react";
import { useFocusEffect } from "expo-router";
import { supabase } from "../lib/supabase";
import { ORDER_SELECT, toOrder } from "../lib/orderRow";
import { Order } from "../types/order";

const REFRESH_MS = 30_000;
/** One tap at the till writes many rows; read once for all of them. */
const SETTLE_MS = 400;

export function useOpenOrders(enabled: boolean): Map<number, Order> {
  const [open, setOpen] = useState<Map<number, Order>>(new Map());
  // Only the newest answer counts: a slow one must not undo a later one.
  const latest = useRef(0);

  const fetchOpen = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const { data, error } = await supabase.from("orders").select(ORDER_SELECT).eq("status", "unpaid");
      // A failed read keeps what is shown; the next one is 30 seconds away.
      if (error || !data || mine !== latest.current) return;
      setOpen(new Map(data.map((o) => [o.id as number, toOrder(o)])));
    } catch (e) {
      console.warn("Failed to fetch open orders:", e);
    }
  }, []);

  // Only while the page is in front. Every fetch re-renders it, which is also
  // what moves the minutes.
  useFocusEffect(
    useCallback(() => {
      if (!enabled) return;
      let settle: ReturnType<typeof setTimeout> | undefined;
      const soon = () => {
        clearTimeout(settle);
        settle = setTimeout(fetchOpen, SETTLE_MS);
      };
      fetchOpen();
      const interval = setInterval(fetchOpen, REFRESH_MS);
      const channel = supabase
        .channel("admin-open-orders")
        .on("postgres_changes", { event: "*", schema: "public", table: "orders" }, soon)
        .on("postgres_changes", { event: "*", schema: "public", table: "order_items" }, soon)
        .subscribe();
      return () => {
        clearTimeout(settle);
        clearInterval(interval);
        supabase.removeChannel(channel);
      };
    }, [enabled, fetchOpen])
  );

  return open;
}
