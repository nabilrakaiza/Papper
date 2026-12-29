// The app's alarm sounds, one per kind of event so staff can tell them apart
// without looking:
//
//   order  a new QR table order       two-note chime, high then low
//   call   a customer request         four quick rising notes, played twice
//   late   food past its alarm time   three bursts of three sharp beeps
//   check  a table with no new order  two pairs of low knocks
//   ticket a new ticket in the kitchen  a counter bell struck twice
//
// Synthesised by scripts/build_alarm_sounds.py. Two alarms due at the same
// moment play one after the other: on top of each other neither is
// recognisable.
import { createAudioPlayer, setAudioModeAsync, AudioPlayer } from "expo-audio";

export type AlarmKind = "order" | "call" | "late" | "check" | "ticket";

const SOUNDS: Record<AlarmKind, { source: number; ms: number }> = {
  order: { source: require("../assets/sounds/table_request.wav"), ms: 1200 },
  call: { source: require("../assets/sounds/table_call.wav"), ms: 2500 },
  late: { source: require("../assets/sounds/slow_order.wav"), ms: 3600 },
  check: { source: require("../assets/sounds/table_check.wav"), ms: 1600 },
  ticket: { source: require("../assets/sounds/new_ticket.wav"), ms: 1700 },
};

/** A breath between two alarms that were due together. */
const GAP_MS = 500;

export type Alarm = { kind: AlarmKind; player: AudioPlayer; removed: boolean };

export function loadAlarm(kind: AlarmKind): Alarm | null {
  // Ring through the hardware silent switch on iOS; on Android this plays on
  // the media stream, so the tablet's media volume has to be up.
  setAudioModeAsync({ playsInSilentMode: true }).catch(() => {});
  try {
    return { kind, player: createAudioPlayer(SOUNDS[kind].source), removed: false };
  } catch (e) {
    console.warn("Alarm sound unavailable:", e);
    return null;
  }
}

export function unloadAlarm(alarm: Alarm | null) {
  if (!alarm) return;
  alarm.removed = true;
  alarm.player.remove();
}

let busyUntil = 0;

function start(alarm: Alarm) {
  // Its screen may have closed while it waited its turn.
  if (alarm.removed) return;
  // An alarm that fails must never take the screen down with it.
  try {
    alarm.player
      .seekTo(0)
      .then(() => {
        if (!alarm.removed) alarm.player.play();
      })
      .catch((e) => console.warn("Alarm sound failed:", e));
  } catch (e) {
    console.warn("Alarm sound failed:", e);
  }
}

export function playAlarm(alarm: Alarm | null) {
  if (!alarm) return;
  const now = Date.now();
  const at = Math.max(now, busyUntil);
  busyUntil = at + SOUNDS[alarm.kind].ms + GAP_MS;
  if (at === now) start(alarm);
  else setTimeout(() => start(alarm), at - now);
}
