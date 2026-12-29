// The notification switches: which alarms make a sound on this tablet. Kept on
// the tablet, not on the account, and separately for the cashier and the
// kitchen/bar monitor. Off only means silent: whatever is late or waiting still
// shows. See docs/architecture.md#notification-switches.
//
// The cashier's order and request alarms can only be switched off for the rest
// of the day (Asia/Jakarta): the switch keeps the day it was turned off, and any
// other day counts as on. A customer may be waiting, and nobody should be able
// to silence that for good by forgetting to switch it back.
import AsyncStorage from "@react-native-async-storage/async-storage";
import type { AlarmKind } from "./alarmSounds";
import { IsoDate, todayJakarta } from "./jakartaDate";

export type AlarmRole = "cashier" | "kitchen";

/** On or off until changed, or the Jakarta day it is off for. */
type SwitchValue = boolean | IsoDate;
type Switches = Record<AlarmRole, Partial<Record<AlarmKind, SwitchValue>>>;

/** Each role's alarms, in the order its settings list them, and how they start. */
const DEFAULTS: Record<AlarmRole, [AlarmKind, boolean][]> = {
  cashier: [["order", true], ["call", true], ["late", true], ["check", true]],
  kitchen: [["ticket", true], ["late", true], ["order", false], ["call", false], ["check", false]],
};

export const alarmKinds = (role: AlarmRole): AlarmKind[] => DEFAULTS[role].map(([kind]) => kind);

/** Whether switching this off lasts only until the next day, and asks first. */
export const offForTodayOnly = (role: AlarmRole, kind: AlarmKind) =>
  role === "cashier" && (kind === "order" || kind === "call");

const STORAGE_KEY = "papper.alarmSwitches.v1";

let switches: Switches = { cashier: {}, kitchen: {} };
let loaded = false;

/** What the screens show, as plain data: which alarms are on right now. */
export type SwitchesSnapshot = {
  /** False for a moment after the app starts, before the saved ones are in. */
  loaded: boolean;
  /** The Jakarta day this is for. */
  day: IsoDate;
  on: Record<AlarmRole, Partial<Record<AlarmKind, boolean>>>;
};

function takeSnapshot(): SwitchesSnapshot {
  const on = (role: AlarmRole) => Object.fromEntries(alarmKinds(role).map((kind) => [kind, alarmOn(role, kind)]));
  return { loaded, day: todayJakarta(), on: { cashier: on("cashier"), kitchen: on("kitchen") } };
}

// Replaced, never changed in place: the React compiler reuses a render whose
// inputs are the same, so a screen has to read this and not alarmOn().
let snapshot = takeSnapshot();
const listeners = new Set<() => void>();

function changed() {
  snapshot = takeSnapshot();
  listeners.forEach((l) => l());
}

const loading: Promise<void> = AsyncStorage.getItem(STORAGE_KEY)
  .then((raw) => {
    const saved = raw ? JSON.parse(raw) : null;
    switches = { cashier: { ...saved?.cashier }, kitchen: { ...saved?.kitchen } };
  })
  // Unreadable: everything as it starts, which is on for what matters.
  .catch((e) => console.warn("Notification switches not loaded:", e))
  .then(() => {
    loaded = true;
    changed();
  });

export const switchesReady = () => loading;

/**
 * Whether this alarm may sound now. False until the switches have been read, a
 * moment after the app starts, so one that is off does not slip through; the
 * alarms look again every few seconds. For the alarms; a screen uses
 * hooks/useAlarmSwitches.ts.
 */
export function alarmOn(role: AlarmRole, kind: AlarmKind): boolean {
  if (!loaded) return false;
  const value = switches[role][kind];
  if (typeof value === "string") return value !== todayJakarta();
  if (typeof value === "boolean") return value;
  return DEFAULTS[role].find(([k]) => k === kind)?.[1] ?? false;
}

export function setAlarmOn(role: AlarmRole, kind: AlarmKind, on: boolean) {
  // The screens only offer this once the saved ones are in.
  if (!loaded) return;
  const value: SwitchValue = on || !offForTodayOnly(role, kind) ? on : todayJakarta();
  switches = { ...switches, [role]: { ...switches[role], [kind]: value } };
  changed();
  AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(switches)).catch((e) =>
    console.warn("Notification switch not saved:", e)
  );
}

/** The cashier's switches as set_push_switches() takes them. */
export function pushSwitchArgs() {
  const offDay = (kind: AlarmKind) => (alarmOn("cashier", kind) ? null : todayJakarta());
  return {
    p_check_off: !alarmOn("cashier", "check"),
    p_order_off_on: offDay("order"),
    p_call_off_on: offDay("call"),
  };
}

let dayTimer: ReturnType<typeof setInterval> | undefined;

export function subscribeSwitches(listener: () => void) {
  listeners.add(listener);
  // At midnight the switches that were off for the day come back on.
  dayTimer ??= setInterval(() => {
    if (snapshot.day !== todayJakarta()) changed();
  }, 30_000);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      clearInterval(dayTimer);
      dayTimer = undefined;
    }
  };
}

export const switchesSnapshot = () => snapshot;
