// The cashier tablet's alarms, each with its own sound (lib/alarmSounds.ts):
// the slow-line alarm it shares with the kitchen/bar monitor
// (useSlowLineAlarm), a chime for new QR table orders, and another for customer
// requests (the bill, cutlery, a waiter, ...). The last two ring every 10
// seconds until someone opens the queue on this tablet, then remind every 2
// minutes while anything there is still unanswered. With the queue already
// open a new one rings once: the tablet may have been left on that screen.
//
// A table that has not ordered in a while (TableCheck) knocks when it comes up,
// then every 10 minutes until someone answers it. Nobody is waiting there, so
// it is the calm one.
//
// Each can be switched off on this tablet (lib/alarmSwitches.ts), which only
// silences it: what is waiting still shows. Switched back on, it rings for
// whatever is still waiting.
//
// While the app is not in front, push notifications ring instead (lib/push.ts).
import { useCallback, useEffect, useRef } from "react";
import { AppState } from "react-native";
import { Order } from "../types/order";
import { TableCall, TableCheck, TableRequest } from "../types/tables";
import { Alarm, loadAlarm, playAlarm, unloadAlarm } from "../lib/alarmSounds";
import { alarmOn } from "../lib/alarmSwitches";
import { pushRings } from "../lib/push";
import { ALARM_TICK_MS, useSlowLineAlarm } from "./useSlowLineAlarm";

const REMINDER_MS = 2 * 60_000;
// Also in push_table_checks(), for a locked tablet.
const CHECK_REPEAT_MS = 10 * 60_000;

/** Rings `kind` while any of `ids` is waiting, as described above. */
function useWaitingChime(kind: "order" | "call", ids: number[], queueOpen: boolean) {
  const alarm = useRef<Alarm | null>(null);
  const seen = useRef<Set<number>>(new Set());
  const lastRing = useRef(0);
  const wasOpen = useRef(false);

  // The interval reads these, not the props it closed over.
  const latest = useRef({ ids, queueOpen });
  latest.current = { ids, queueOpen };

  useEffect(() => {
    alarm.current = loadAlarm(kind);
    return () => {
      unloadAlarm(alarm.current);
      alarm.current = null;
    };
  }, [kind]);

  const check = useCallback(() => {
    // Locked or behind another app, yet still running for a moment: the push
    // rings, and one order must not ring twice. Nothing is marked as seen, so
    // this rings as usual once the app is back.
    if (AppState.currentState !== "active" && pushRings()) return;

    const { ids, queueOpen } = latest.current;
    const now = Date.now();
    // Silent, but what has been looked at still counts as seen.
    const ring = () => {
      if (alarmOn("cashier", kind)) playAlarm(alarm.current);
      lastRing.current = now;
    };

    const unseen = ids.some((id) => !seen.current.has(id));
    // Opening the queue is what silences it, so that alone does not ring.
    const justOpened = queueOpen && !wasOpen.current;
    wasOpen.current = queueOpen;
    if (queueOpen) {
      ids.forEach((id) => seen.current.add(id));
    }
    if (ids.length === 0) {
      lastRing.current = 0;
    } else if (unseen && !justOpened) {
      ring();
    } else {
      // Everything here has been looked at but is still waiting: remind, less
      // often. The first pass only starts the clock.
      if (lastRing.current === 0 || justOpened) {
        lastRing.current = now;
      } else if (now - lastRing.current >= REMINDER_MS) {
        ring();
      }
    }
  }, [kind]);

  useEffect(() => {
    const interval = setInterval(check, ALARM_TICK_MS);
    return () => clearInterval(interval);
  }, [check]);

  // A new one rings at once rather than at the next tick.
  const newest = ids.length ? Math.max(...ids) : 0;
  useEffect(() => {
    check();
  }, [newest, queueOpen, check]);
}

/** Knocks for the tables to check, as described above. */
function useTableCheckChime(checks: TableCheck[]) {
  const alarm = useRef<Alarm | null>(null);
  const rung = useRef<Set<string>>(new Set());
  const lastRing = useRef(0);
  // With the due time: the same table after "Masih ada" is a new alarm.
  const ids = checks.map((c) => `${c.key}@${c.dueAt.getTime()}`);
  const latest = useRef(ids);
  latest.current = ids;

  useEffect(() => {
    alarm.current = loadAlarm("check");
    return () => {
      unloadAlarm(alarm.current);
      alarm.current = null;
    };
  }, []);

  const check = useCallback(() => {
    // As in useWaitingChime: the push rings instead.
    if (AppState.currentState !== "active" && pushRings()) return;
    // Nothing is marked as rung, so switching it back on rings at once.
    if (!alarmOn("cashier", "check")) return;
    const waiting = latest.current;
    const now = Date.now();
    const isNew = waiting.some((id) => !rung.current.has(id));
    rung.current = new Set(waiting);
    if (waiting.length > 0 && (isNew || now - lastRing.current >= CHECK_REPEAT_MS)) {
      playAlarm(alarm.current);
      lastRing.current = now;
    }
  }, []);

  const key = ids.join();
  useEffect(() => {
    check();
    const interval = setInterval(check, ALARM_TICK_MS);
    return () => clearInterval(interval);
  }, [key, check]);
}

export function useCashierAlarms({
  requests,
  calls,
  checks,
  orders,
  queueOpen,
}: {
  requests: TableRequest[];
  calls: TableCall[];
  checks: TableCheck[];
  orders: Order[];
  queueOpen: boolean;
}) {
  const slow = useSlowLineAlarm(orders, "cashier");
  useWaitingChime("order", requests.map((r) => r.id), queueOpen);
  // An accepted call is being dealt with: it stays listed but stops ringing.
  useWaitingChime("call", calls.filter((c) => c.status === "pending").map((c) => c.id), queueOpen);
  useTableCheckChime(checks);
  return slow;
}
