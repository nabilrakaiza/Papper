// Push notifications are for the cashier's Android tablet only (lib/push.ts).
// The web build has no cashier, so there it does nothing, and expo-notifications
// stays out of the bundle.
import type { PushStatus, SwitchSync } from "./push";

export type { PushStatus, SwitchSync };
export const pushSwitchSync = (): SwitchSync => "ok";
export const syncPushSwitches = async () => {};
export const subscribePush = (_listener: () => void) => () => {};
export const pushStatus = (): PushStatus => "off";
export const pushRings = () => false;
export const setAlarmsMounted = (_mounted: boolean) => {};
export const registerPush = async (_ask: boolean) => {};
export const refreshPush = () => {};
export const onPushReceived = (_listener: () => void) => () => {};
export const unregisterPush = async () => {};
export const requestTestPush = async (): Promise<{ error: string | null }> => ({ error: null });
export const allowPush = async () => {};
