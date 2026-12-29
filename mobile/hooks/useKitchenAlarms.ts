// The kitchen/bar monitor's alarms (docs/architecture.md#kitchen-alarms): the
// late-food one it shares with the cashier, and
//
//   ticket  a bell, once, when a printed round reaches the kitchen. On to start
//           with.
//   order, call, check
//           what the cashier still has to answer (a QR order, a customer
//           request, a table to check): the cashier's sound, once, and a short
//           message with the table. Off to start with, and read only, through
//           kitchen_notices(): answering stays with the cashier.
//
// Each can be switched off on this tablet (lib/alarmSwitches.ts). They only
// ring while the app is open; there is no push for the kitchen.
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import { Order } from "../types/order";
import { KitchenNotice, NOTICE_KINDS, NoticeKind } from "../types/tables";
import { Alarm, loadAlarm, playAlarm, unloadAlarm } from "../lib/alarmSounds";
import { alarmOn } from "../lib/alarmSwitches";
import { supabase } from "../lib/supabase";
import { useAlarmSwitches } from "./useAlarmSwitches";
import { useSlowLineAlarm } from "./useSlowLineAlarm";

/** Tickets printed this soon after the bell are part of the same ring. */
const TICKET_QUIET_MS = 10_000;
const NOTICES_REFRESH_MS = 15_000;

/** Rings when a round is printed. `onMonitor`: the orders the screen shows. */
function useTicketBell(orders: Order[], loaded: boolean, onMonitor: (o: Order) => boolean, kitchenEnabled: boolean) {
  const alarm = useRef<Alarm | null>(null);
  // Every print seen so far, by its time: the database stamps all lines of one
  // print with the same instant, and combining tables or splitting a bill keeps
  // it, so neither looks like a new ticket. Null until the first list is in.
  const seen = useRef<Set<number> | null>(null);
  const lastRing = useRef(0);

  useEffect(() => {
    alarm.current = loadAlarm("ticket");
    return () => {
      unloadAlarm(alarm.current);
      alarm.current = null;
    };
  }, []);

  useEffect(() => {
    if (!loaded) return;
    // What is there when the app opens is not new.
    const first = seen.current === null;
    const known = (seen.current ??= new Set());
    let isNew = false;
    for (const order of orders) {
      const shown = onMonitor(order);
      for (const i of order.items) {
        if (!i.isSent || !i.sentAt || i.isCancelled || i.quantity <= 0) continue;
        const printedAt = i.sentAt.getTime();
        if (known.has(printedAt)) continue;
        known.add(printedAt);
        if (shown) isNew = true;
      }
    }
    // Switched off, prints still count as seen: switching it on must not ring
    // for old ones.
    if (first || !isNew || !kitchenEnabled || !alarmOn("kitchen", "ticket")) return;
    const now = Date.now();
    if (now - lastRing.current < TICKET_QUIET_MS) return;
    playAlarm(alarm.current);
    lastRing.current = now;
  }, [orders, loaded, onMonitor, kitchenEnabled]);
}

function toNotice(n: any): KitchenNotice {
  return {
    key: n.key,
    kind: n.kind,
    label: n.label ?? "Tanpa meja",
    area: n.area ?? null,
    callKind: n.call_kind ?? null,
    since: new Date(n.since),
  };
}

function useKitchenNotices(kitchenEnabled: boolean) {
  const { on } = useAlarmSwitches("kitchen");
  // Newest arrival first: the one that just rang must be the one in view.
  const [notices, setNotices] = useState<KitchenNotice[]>([]);
  // False against a database without kitchen_notices(). Null: not asked yet.
  const [available, setAvailable] = useState<boolean | null>(null);
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());

  const alarms = useRef<Partial<Record<NoticeKind, Alarm | null>>>({});
  const seen = useRef<Set<string>>(new Set());
  // The kinds whose waiting ones have been noted since they were switched on:
  // only what comes after that is new.
  const primed = useRef<Set<NoticeKind>>(new Set());
  const enabled = useRef(kitchenEnabled);
  enabled.current = kitchenEnabled;

  useEffect(() => {
    const loaded = alarms.current;
    NOTICE_KINDS.forEach((kind) => (loaded[kind] = loadAlarm(kind)));
    return () => NOTICE_KINDS.forEach((kind) => unloadAlarm(loaded[kind] ?? null));
  }, []);

  const refresh = useCallback(async () => {
    try {
      const { data, error } = await supabase.rpc("kitchen_notices");
      if (error) {
        // PGRST202: no such function. Anything else is a bad moment, and what
        // is on screen stays until the next try.
        if (error.code === "PGRST202") setAvailable(false);
        else console.warn("Failed to fetch kitchen notices:", error.message);
        return;
      }
      setAvailable(true);
      const next = ((data as any[]) ?? []).map(toNotice);
      setNotices((prev) => {
        const before = new Map(prev.map((n, i) => [n.key, i]));
        return [...next].reverse().sort((a, b) => (before.get(a.key) ?? -1) - (before.get(b.key) ?? -1));
      });
      for (const kind of NOTICE_KINDS) {
        if (!enabled.current || !alarmOn("kitchen", kind)) {
          primed.current.delete(kind);
          continue;
        }
        const fresh = next.filter((n) => n.kind === kind && !seen.current.has(n.key));
        fresh.forEach((n) => seen.current.add(n.key));
        if (primed.current.has(kind) && fresh.length > 0) playAlarm(alarms.current[kind] ?? null);
        primed.current.add(kind);
      }
    } catch (e) {
      console.warn("Failed to fetch kitchen notices:", e);
    }
  }, []);

  const onKinds = NOTICE_KINDS.filter((kind) => on[kind]).join();
  const watching = kitchenEnabled && onKinds !== "";

  // Once in any case, to know whether this database has them.
  useEffect(() => {
    refresh();
  }, [refresh, onKinds]);

  // Asked for rather than listened to: the realtime rows carry the customer's
  // name and note, which the kitchen has no use for.
  useEffect(() => {
    if (!watching) return;
    const interval = setInterval(refresh, NOTICES_REFRESH_MS);
    const appState = AppState.addEventListener("change", (state) => {
      if (state === "active") refresh();
    });
    return () => {
      clearInterval(interval);
      appState.remove();
    };
  }, [watching, refresh]);

  return {
    noticesAvailable: available !== false,
    notices: watching ? notices.filter((n) => on[n.kind] && !dismissed.has(n.key)) : [],
    dismissNotice: useCallback((key: string) => setDismissed((prev) => new Set(prev).add(key)), []),
    refetchNotices: refresh,
  };
}

export function useKitchenAlarms(orders: Order[], loaded: boolean, onMonitor: (o: Order) => boolean) {
  const slow = useSlowLineAlarm(orders, "kitchen");
  useTicketBell(orders, loaded, onMonitor, slow.kitchenEnabled);
  return { ...slow, ...useKitchenNotices(slow.kitchenEnabled) };
}
