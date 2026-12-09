// The cashier tablet's alarms: the 20-minute slow-line alarm it shares with
// the kitchen/bar monitor (useSlowLineAlarm), plus a chime for new QR table
// orders — every 10 seconds until someone opens the queue on this tablet, then
// a reminder every 2 minutes while anything is still waiting there.
import { useCallback, useEffect, useRef } from "react";
import { AudioPlayer } from "expo-audio";
import { Order } from "../types/order";
import { TableRequest } from "../types/tables";
import { ALARM_TICK_MS, loadAlarm, playAlarm, useSlowLineAlarm } from "./useSlowLineAlarm";

const REQUEST_REMINDER_MS = 2 * 60_000;

export function useCashierAlarms({
  requests,
  orders,
  queueOpen,
}: {
  requests: TableRequest[];
  orders: Order[];
  queueOpen: boolean;
}) {
  const slow = useSlowLineAlarm(orders);

  const player = useRef<AudioPlayer | null>(null);
  const seen = useRef<Set<number>>(new Set());
  const lastRing = useRef(0);

  // The interval reads these, not the props it closed over.
  const latest = useRef({ requests, queueOpen });
  latest.current = { requests, queueOpen };

  useEffect(() => {
    player.current = loadAlarm(require("../assets/sounds/table_request.wav"));
    return () => {
      player.current?.remove();
      player.current = null;
    };
  }, []);

  const check = useCallback(() => {
    const { requests, queueOpen } = latest.current;
    const now = Date.now();

    if (queueOpen) {
      requests.forEach((r) => seen.current.add(r.id));
    }
    const unseen = requests.some((r) => !seen.current.has(r.id));
    if (requests.length === 0) {
      lastRing.current = 0;
    } else if (unseen) {
      playAlarm(player.current);
      lastRing.current = now;
    } else if (!queueOpen) {
      // Everything here has been looked at but is still waiting: remind, less
      // often. The first pass only starts the clock.
      if (lastRing.current === 0) {
        lastRing.current = now;
      } else if (now - lastRing.current >= REQUEST_REMINDER_MS) {
        playAlarm(player.current);
        lastRing.current = now;
      }
    }
  }, []);

  useEffect(() => {
    const interval = setInterval(check, ALARM_TICK_MS);
    return () => clearInterval(interval);
  }, [check]);

  // A new request rings at once rather than at the next tick.
  const newestRequest = requests.length ? requests[requests.length - 1].id : 0;
  useEffect(() => {
    check();
  }, [newestRequest, queueOpen, check]);

  return slow;
}
