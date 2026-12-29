// Push notifications for the cashier tablet: the ring that still works when the
// screen is locked, another app is in front, or Papper is closed. The database
// sends them (supabase/migrations/20261224110000_push_notifications.sql); this
// file registers the device and says how Android should ring.
//
// Never two rings for one order: while Papper is in front, the alarms in
// hooks/useCashierAlarms.ts do the ringing and a push that arrives is swallowed
// here; while it is not, the push rings and those alarms hold back (pushRings).
//
// Nothing in here may break the app. A build without Firebase, a tablet without
// Google Play or a database without the push functions all end in "unavailable",
// and the alarms work as they did before push existed.
//
// The web build gets lib/push.web.ts instead.
import { Linking, Platform } from "react-native";
import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import { pushSwitchArgs, subscribeSwitches, switchesReady } from "./alarmSwitches";
import { supabase } from "./supabase";

/**
 *   off          not signed in as a cashier, or not tried yet
 *   ready        this device is registered and will ring
 *   denied       Android's notification permission is missing
 *   unavailable  no push token or the database refused it; tried again whenever
 *                the app comes to the front
 */
export type PushStatus = "off" | "ready" | "denied" | "unavailable";

// Android fixes a channel's sound and importance when it is first created; only
// a new id can change them. The ids are also in the SQL that sends
// (push_notifications.sql, table_check_alarm.sql), and
// Android drops a push that names a channel the app has not created: to change
// one, create the new id here, ship that build to every tablet, and only then
// change the SQL.
const CHANNELS = [
  { id: "order-v1", name: "Pesanan meja", sound: "push_order.wav" },
  { id: "call-v1", name: "Permintaan pelanggan", sound: "push_call.wav" },
  { id: "check-v1", name: "Cek meja", sound: "push_check.wav" },
];

let status: PushStatus = "off";
let token: string | null = null;
let running: Promise<void> | null = null;
let registeredAt = 0;
let alarmsMounted = false;
const listeners = new Set<() => void>();

function setStatus(next: PushStatus) {
  if (next === status) return;
  status = next;
  listeners.forEach((l) => l());
}

export function subscribePush(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export const pushStatus = () => status;

/** Whether pushes ring this device, so the in-app alarms need not when it is locked. */
export const pushRings = () => status === "ready";

/** Whether the in-app alarms are running (the cashier screens are mounted). */
export function setAlarmsMounted(mounted: boolean) {
  alarmsMounted = mounted;
}

// Only asked while the app is in front; otherwise Android shows the push by
// itself. A test always shows, or trying it with the app open looks broken. So
// does anything that arrives while the alarms are not running, for example on
// the "Tidak bisa memuat profil" screen.
if (Platform.OS === "android") {
  Notifications.setNotificationHandler({
    handleNotification: async (notification) => {
      const show = !alarmsMounted || notification.request.content.data?.kind === "test";
      return { shouldShowBanner: show, shouldShowList: show, shouldPlaySound: show, shouldSetBadge: false };
    },
  });
}

async function createChannels() {
  for (const c of CHANNELS) {
    await Notifications.setNotificationChannelAsync(c.id, {
      name: c.name,
      importance: Notifications.AndroidImportance.MAX,
      sound: c.sound,
      // The alarm stream: it has its own volume, and a tablet with its
      // notifications turned down to silent still rings.
      audioAttributes: {
        usage: Notifications.AndroidAudioUsage.ALARM,
        contentType: Notifications.AndroidAudioContentType.SONIFICATION,
      },
      vibrationPattern: [0, 400, 200, 400, 200, 400],
      enableVibrate: true,
      lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
    });
  }
}

async function register(ask: boolean) {
  // Before the permission question: Android 13 only asks once a channel exists.
  await createChannels();

  let permission = await Notifications.getPermissionsAsync();
  if (!permission.granted && ask && permission.canAskAgain) {
    permission = await Notifications.requestPermissionsAsync();
  }
  if (!permission.granted) {
    setStatus("denied");
    return;
  }

  const projectId = Constants.expoConfig?.extra?.eas?.projectId;
  const expoToken = (await Notifications.getExpoPushTokenAsync({ projectId })).data;
  const { data, error } = await supabase.rpc("register_push_device", {
    p_token: expoToken,
    p_platform: Platform.OS,
  });
  if (error || !data?.ok) {
    console.warn("Push registration refused:", error?.message ?? data?.reason);
    setStatus("unavailable");
    return;
  }
  // Tells the database this build can answer the table check alarm. A database
  // without it answers with an error, and simply never sends that push.
  const { error: checkError } = await supabase.rpc("enable_check_push", { p_token: expoToken });
  if (checkError) console.warn("Table check push not enabled:", checkError.message);
  token = expoToken;
  registeredAt = Date.now();
  setStatus("ready");
  // A device the database did not know starts with everything on.
  switchesSent = null;
  syncPushSwitches();
}

/**
 *   ok           the database knows this tablet's switches
 *   failed       not yet; tried again every minute
 *   unsupported  a database without them: a locked tablet rings for everything
 */
export type SwitchSync = "ok" | "failed" | "unsupported";

let switchSync: SwitchSync = "ok";
let switchesSent: string | null = null;
let syncing = false;
const SYNC_WAIT_MS = 20_000;

export const pushSwitchSync = () => switchSync;

function setSwitchSync(next: SwitchSync) {
  if (next === switchSync) return;
  switchSync = next;
  listeners.forEach((l) => l());
}

/**
 * Tell the database which alarms are off on this tablet, so a locked one stays
 * silent too. Does nothing when it already knows. One at a time, and again if a
 * switch changed meanwhile, so the last word is always the current state.
 */
export async function syncPushSwitches() {
  if (syncing || !token) return;
  syncing = true;
  try {
    await switchesReady();
    while (token) {
      const args = { p_token: token, ...pushSwitchArgs() };
      const state = JSON.stringify(args);
      if (state === switchesSent) break;
      const { data, error } = await Promise.race([
        supabase.rpc("set_push_switches", args),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("no answer in time")), SYNC_WAIT_MS)),
      ]);
      if (error || !data?.ok) {
        setSwitchSync(error?.code === "PGRST202" ? "unsupported" : "failed");
        break;
      }
      switchesSent = state;
      setSwitchSync("ok");
    }
  } catch (e) {
    console.warn("Notification switches not sent:", e);
    setSwitchSync("failed");
  } finally {
    syncing = false;
  }
}

if (Platform.OS === "android") subscribeSwitches(syncPushSwitches);

// Long enough for someone to answer Android's permission question.
const REGISTER_WAIT_MS = 60_000;

/**
 * Register this device for the signed-in cashier. Safe to call often: one run
 * at a time. `ask` shows Android's permission question if it is still open.
 */
export function registerPush(ask: boolean): Promise<void> {
  if (Platform.OS !== "android") return Promise.resolve();
  // The request for a token can hang without failing, and would then block every
  // later try. An answer that comes after the wait still counts.
  running ??= Promise.race([
    register(ask),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("no answer in time")), REGISTER_WAIT_MS)),
  ])
    .catch((e) => {
      console.warn("Push notifications unavailable:", e);
      // A dropped connection does not undo a registration that worked.
      if (registeredAt === 0) setStatus("unavailable");
    })
    .finally(() => {
      running = null;
    });
  return running;
}

const REFRESH_MS = 60 * 60_000;

/** The app came to the front: clear the tray, and register again if it is due. */
export function refreshPush() {
  if (Platform.OS !== "android") return;
  Notifications.dismissAllNotificationsAsync().catch(() => {});
  if (status !== "ready" || Date.now() - registeredAt > REFRESH_MS) {
    registerPush(false);
    return;
  }
  // The permission can be taken away in Android's settings while we were gone.
  Notifications.getPermissionsAsync()
    .then((p) => {
      if (!p.granted) setStatus("denied");
    })
    .catch(() => {});
}

/** Runs when a push arrives with the app in front. */
export function onPushReceived(listener: () => void) {
  if (Platform.OS !== "android") return () => {};
  const sub = Notifications.addNotificationReceivedListener(listener);
  return () => sub.remove();
}

const SIGN_OUT_WAIT_MS = 3000;

/**
 * Before signing out, while the session can still remove its own device. Waits
 * only briefly: the database also stops on its own once the session has ended.
 */
export async function unregisterPush() {
  const old = token;
  token = null;
  switchesSent = null;
  registeredAt = 0;
  setStatus("off");
  if (Platform.OS !== "android") return;
  Notifications.dismissAllNotificationsAsync().catch(() => {});
  if (!old) return;
  await Promise.race([
    supabase.rpc("unregister_push_device", { p_token: old }).then(
      ({ error }) => {
        if (error) console.warn("Push unregister failed:", error.message);
      },
      () => {}
    ),
    new Promise((resolve) => setTimeout(resolve, SIGN_OUT_WAIT_MS)),
  ]);
}

/** Ask the database to ring this device within the next minute or so. */
export async function requestTestPush(): Promise<{ error: string | null }> {
  const failed = { error: "Gagal meminta notifikasi coba. Periksa jaringan, lalu coba lagi." };
  if (!token) return failed;
  try {
    const { data, error } = await supabase.rpc("request_test_push", { p_token: token });
    return error || !data?.ok ? failed : { error: null };
  } catch {
    return failed;
  }
}

/** Ask for the permission, or open Android's settings if it may not ask again. */
export async function allowPush() {
  if (Platform.OS !== "android") return;
  const { granted, canAskAgain } = await Notifications.getPermissionsAsync();
  if (granted || canAskAgain) await registerPush(true);
  else await Linking.openSettings();
}
