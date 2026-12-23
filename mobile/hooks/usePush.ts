// Connects push notifications (lib/push.ts) to the cashier screens.
import { useEffect, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import {
  onPushReceived,
  pushStatus,
  refreshPush,
  registerPush,
  setAlarmsMounted,
  subscribePush,
} from "../lib/push";

/** Where this device stands, for the screens that tell the cashier. */
export function usePushStatus() {
  return useSyncExternalStore(subscribePush, pushStatus, pushStatus);
}

/**
 * Mounted once for every cashier screen, next to the in-app alarms. `refetch`
 * runs when a push arrives while the app is in front: proof there is something
 * new, even if the realtime connection has dropped.
 */
export function usePushRegistration(refetch: () => void) {
  useEffect(() => {
    setAlarmsMounted(true);
    registerPush(true);
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") refreshPush();
    });
    return () => {
      setAlarmsMounted(false);
      sub.remove();
    };
  }, []);

  useEffect(() => onPushReceived(refetch), [refetch]);
}
