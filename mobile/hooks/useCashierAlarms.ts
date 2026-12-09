// The cashier tablet's two alarms, and keeping its screen on.
//
// 1. A new QR table order: a chime every 10 seconds until someone opens the
//    queue on this tablet, then a reminder every 2 minutes while anything is
//    still waiting there.
// 2. A kitchen batch printed 20+ minutes ago and not marked served: a more
//    urgent tone when it crosses the line, then every 3 minutes until someone
//    taps "Sudah diantar" or mutes that batch.
//
// Both only ring while the app is in the foreground — a backgrounded or
// locked tablet does not run this timer. Push notifications for that are
// phase 2 (docs/architecture.md#cashier-alarms). "Seen" and "muted" are per
// device and are forgotten on restart, on purpose: a restart should not be a
// way to silence something nobody dealt with.
import { useCallback, useEffect, useRef, useState } from "react";
import { createAudioPlayer, setAudioModeAsync, AudioPlayer } from "expo-audio";
import { useKeepAwake } from "expo-keep-awake";
import { Order } from "../types/order";
import { TableRequest } from "../types/tables";
import { alarmApplies, batchKey, waitingBatches } from "../lib/kitchenBatches";

const TICK_MS = 10_000;
const REQUEST_REMINDER_MS = 2 * 60_000;
const SLOW_REPEAT_MS = 3 * 60_000;

function play(player: AudioPlayer | null) {
  if (!player) return;
  // An alarm that fails must never take the order screen down with it.
  player
    .seekTo(0)
    .then(() => player.play())
    .catch((e) => console.warn("Alarm sound failed:", e));
}

export function useCashierAlarms({
  requests,
  orders,
  queueOpen,
}: {
  requests: TableRequest[];
  orders: Order[];
  queueOpen: boolean;
}) {
  useKeepAwake();

  const requestPlayer = useRef<AudioPlayer | null>(null);
  const slowPlayer = useRef<AudioPlayer | null>(null);

  const seenRequests = useRef<Set<number>>(new Set());
  const lastRequestRing = useRef(0);

  const rungBatches = useRef<Set<string>>(new Set());
  const lastSlowRing = useRef(0);
  const [muted, setMuted] = useState<Set<string>>(new Set());

  // The interval reads these, not the props it closed over.
  const latest = useRef({ requests, orders, queueOpen, muted });
  latest.current = { requests, orders, queueOpen, muted };

  useEffect(() => {
    // Ring through the hardware silent switch on iOS; on Android this plays on
    // the media stream, so the tablet's media volume has to be up.
    setAudioModeAsync({ playsInSilentMode: true }).catch(() => {});
    try {
      requestPlayer.current = createAudioPlayer(require("../assets/sounds/table_request.wav"));
      slowPlayer.current = createAudioPlayer(require("../assets/sounds/slow_order.wav"));
    } catch (e) {
      console.warn("Alarm sounds unavailable:", e);
    }
    return () => {
      requestPlayer.current?.remove();
      slowPlayer.current?.remove();
      requestPlayer.current = null;
      slowPlayer.current = null;
    };
  }, []);

  const check = useCallback(() => {
    const { requests, orders, queueOpen, muted } = latest.current;
    const now = Date.now();

    // --- table requests -----------------------------------------------------
    if (queueOpen) {
      requests.forEach((r) => seenRequests.current.add(r.id));
    }
    const unseen = requests.some((r) => !seenRequests.current.has(r.id));
    if (requests.length === 0) {
      lastRequestRing.current = 0;
    } else if (unseen) {
      play(requestPlayer.current);
      lastRequestRing.current = now;
    } else if (!queueOpen) {
      // Everything here has been looked at but is still waiting: remind, less
      // often. The first pass only starts the clock.
      if (lastRequestRing.current === 0) {
        lastRequestRing.current = now;
      } else if (now - lastRequestRing.current >= REQUEST_REMINDER_MS) {
        play(requestPlayer.current);
        lastRequestRing.current = now;
      }
    }

    // --- slow batches -------------------------------------------------------
    let newlyOverdue = false;
    let anyOverdue = false;
    for (const order of orders) {
      if (!alarmApplies(order)) continue;
      for (const b of waitingBatches(order, now)) {
        if (!b.overdue) continue;
        const key = batchKey(order.id, b.printBatch);
        if (muted.has(key)) continue;
        anyOverdue = true;
        if (!rungBatches.current.has(key)) {
          rungBatches.current.add(key);
          newlyOverdue = true;
        }
      }
    }
    if (newlyOverdue || (anyOverdue && now - lastSlowRing.current >= SLOW_REPEAT_MS)) {
      play(slowPlayer.current);
      lastSlowRing.current = now;
    }
  }, []);

  useEffect(() => {
    const interval = setInterval(check, TICK_MS);
    return () => clearInterval(interval);
  }, [check]);

  // A new request rings at once rather than at the next tick.
  const newestRequest = requests.length ? requests[requests.length - 1].id : 0;
  useEffect(() => {
    check();
  }, [newestRequest, queueOpen, check]);

  const muteBatch = useCallback((orderId: number, printBatch: number) => {
    setMuted((prev) => new Set(prev).add(batchKey(orderId, printBatch)));
  }, []);

  return { muted, muteBatch };
}
