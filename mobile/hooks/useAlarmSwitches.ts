// This tablet's notification switches (lib/alarmSwitches.ts) for a screen.
import { useSyncExternalStore } from "react";
import { AlarmRole, alarmKinds, subscribeSwitches, switchesSnapshot } from "../lib/alarmSwitches";

export function useAlarmSwitches(role: AlarmRole) {
  const { loaded, on } = useSyncExternalStore(subscribeSwitches, switchesSnapshot, switchesSnapshot);
  return {
    /** False for a moment after the app starts, before the saved ones are in. */
    ready: loaded,
    /** Which of this role's alarms are on right now. */
    on: on[role],
    anyOff: loaded && alarmKinds(role).some((kind) => !on[role][kind]),
  };
}
