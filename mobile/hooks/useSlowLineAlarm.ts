// The slow-line alarm, shared by the cashier tablet and the kitchen/bar
// monitor: any line printed longer ago than today's alarm time (the
// superadmin's, weekday or weekend, 20 minutes by default) and not marked
// served rings when it crosses the line, then every 3 minutes until it is
// served or muted on this device. The superadmin can also turn it off for
// everyone, and each tablet for itself (lib/alarmSwitches.ts), which only
// silences it. Also keeps the screen on.
//
// Only rings while the app is in the foreground: a backgrounded or locked
// tablet does not run this timer, and late food has no push notification yet
// (docs/architecture.md#push-notifications). Mutes are per device and forgotten on restart,
// on purpose: a restart should not be a way to silence something nobody dealt
// with.
import { useCallback, useEffect, useRef, useState } from "react";
import { useKeepAwake } from "expo-keep-awake";
import { Order } from "../types/order";
import { Alarm, loadAlarm, playAlarm, unloadAlarm } from "../lib/alarmSounds";
import { AlarmRole, alarmOn } from "../lib/alarmSwitches";
import { alarmApplies, waitingLines } from "../lib/kitchenStatus";
import { useKitchenSettings } from "./useKitchenSettings";

export const ALARM_TICK_MS = 10_000;
const SLOW_REPEAT_MS = 3 * 60_000;

export function useSlowLineAlarm(orders: Order[], role: AlarmRole) {
  useKeepAwake();
  // Keeps lib/kitchenStatus on the superadmin's current setting; a line only
  // counts as overdue (below) while the timer and the kitchen system are on.
  const { settings, refetch: refetchKitchen } = useKitchenSettings();
  const kitchenEnabled = settings?.kitchenEnabled ?? true;

  const alarm = useRef<Alarm | null>(null);
  const rung = useRef<Set<string>>(new Set());
  const lastRing = useRef(0);
  const [muted, setMuted] = useState<Set<string>>(new Set());

  const latest = useRef({ orders, muted });
  latest.current = { orders, muted };

  useEffect(() => {
    alarm.current = loadAlarm("late");
    return () => {
      unloadAlarm(alarm.current);
      alarm.current = null;
    };
  }, []);

  const check = useCallback(() => {
    // Nothing is marked as rung, so switching it back on rings for what is late.
    if (!alarmOn(role, "late")) return;
    const { orders, muted } = latest.current;
    const now = Date.now();
    let newlyOverdue = false;
    let anyOverdue = false;

    for (const order of orders) {
      if (!alarmApplies(order)) continue;
      for (const l of waitingLines(order, now)) {
        if (!l.overdue || muted.has(l.key)) continue;
        anyOverdue = true;
        if (!rung.current.has(l.key)) {
          rung.current.add(l.key);
          newlyOverdue = true;
        }
      }
    }

    if (newlyOverdue || (anyOverdue && now - lastRing.current >= SLOW_REPEAT_MS)) {
      playAlarm(alarm.current);
      lastRing.current = now;
    }
  }, [role]);

  useEffect(() => {
    const interval = setInterval(check, ALARM_TICK_MS);
    return () => clearInterval(interval);
  }, [check]);

  const muteLines = useCallback((keys: string[]) => {
    setMuted((prev) => {
      const next = new Set(prev);
      keys.forEach((k) => next.add(k));
      return next;
    });
  }, []);

  return { muted, muteLines, kitchenEnabled, refetchKitchen };
}
