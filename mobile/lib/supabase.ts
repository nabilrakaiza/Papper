import { createClient } from "@supabase/supabase-js";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { AppState, Platform } from "react-native";

// Papper Test (the "test" profile in eas.json) passes the test stack under its
// own names. EAS also injects the live project's values under the usual names
// into every build, and does not say which wins when both are set, so sharing
// the names could quietly point the test app at the live database.
const supabaseUrl = (process.env.EXPO_PUBLIC_TEST_SUPABASE_URL || process.env.EXPO_PUBLIC_SUPABASE_URL)!;
const supabaseAnonKey = (process.env.EXPO_PUBLIC_TEST_SUPABASE_ANON_KEY || process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY)!;

// Requests on Android have no time limit of their own, and a login or token
// refresh that hangs holds the auth lock, so every other request waits behind
// it. Timing out lets supabase-js retry, and it reports a connection error
// without dropping the saved login. Auth only: cutting off a slow write could
// report an order as not saved when it was.
const AUTH_TIMEOUT_MS = 20_000;
const fetchWithAuthTimeout: typeof fetch = (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!url.includes("/auth/v1/") || init?.signal) return fetch(input, init);
  const controller = new AbortController();
  // Left running so it also covers reading the body; aborting a finished
  // request does nothing.
  setTimeout(() => controller.abort(), AUTH_TIMEOUT_MS);
  return fetch(input, { ...init, signal: controller.signal });
};

export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  global: { fetch: fetchWithAuthTimeout },
  auth: {
    storage: AsyncStorage,
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: false,
  },
});

// supabase-js refreshes the access token on a timer, and on native that timer
// stops being serviced once the app is backgrounded. Coming back to a
// long-backgrounded app therefore left us holding an expired token until the
// next tick happened to fire — every query in between failed with a 401.
// Tying the refresher to foreground/background restarts it (and forces an
// immediate refresh) the moment the app becomes active again.
//
// Web is excluded: the browser keeps timers running and supabase-js already
// hooks visibility changes there itself.
if (Platform.OS !== "web") {
  AppState.addEventListener("change", (state) => {
    if (state === "active") {
      supabase.auth.startAutoRefresh();
    } else {
      supabase.auth.stopAutoRefresh();
    }
  });
}
