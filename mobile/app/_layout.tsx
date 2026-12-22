import { useEffect, useMemo, useState } from "react";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { Slot, router, useSegments } from "expo-router";
import { ActivityIndicator, View, Platform, Text, TouchableOpacity } from "react-native";
import { AuthProvider, useAuth } from "../context/AuthContext";
import { SafeAreaProvider } from "react-native-safe-area-context";
import "../global.css";
import * as NavigationBar from 'expo-navigation-bar';
import { BottomSheetModalProvider } from "@gorhom/bottom-sheet";
import { useFonts, Nunito_700Bold } from "@expo-google-fonts/nunito";
import { startTrail } from "../lib/printerTrail";
import AccessGateScreen from "../components/AccessGateScreen";

function Spinner() {
  return (
    <View className="flex-1 items-center justify-center bg-gray-100">
      <ActivityIndicator size="large" color="#3a7bd5" />
    </View>
  );
}

type Target = {
  group: string;
  path:
    | "/(auth)/login"
    | "/(admin)/(tabs)"
    | "/(admin)/(tabs)/ringkasan"
    | "/(cashier)/(tabs)"
    | "/(owner)/ringkasan"
    | "/(kitchen)";
};

/**
 * Where a user belongs: the group the guard waits for, and the route the
 * redirect sends them to. Deliberately one function -- a guard that disagreed
 * with the redirect would hold the spinner forever.
 *
 * Null means there is nothing to decide: a saved login that could not be
 * restored yet, or a session whose profile could not be fetched. Both get the
 * retry screen rather than a redirect.
 */
function targetFor(
  session: unknown,
  role: string | undefined,
  profileError: string | null
): Target | null {
  if (!session) return profileError ? null : { group: "(auth)", path: "/(auth)/login" };
  // The superadmin lands on Ringkasan, the summary of everything.
  if (role === "superadmin") return { group: "(admin)", path: "/(admin)/(tabs)/ringkasan" };
  if (role === "admin") return { group: "(admin)", path: "/(admin)/(tabs)" };
  if (role === "cashier") return { group: "(cashier)", path: "/(cashier)/(tabs)" };
  // The kitchen/bar monitor. App only; AuthContext turns it away on the web.
  if (role === "kitchen") return { group: "(kitchen)", path: "/(kitchen)" };
  // Web only; AuthContext signs an owner out before a profile ever reaches
  // here on a phone.
  if (role === "owner") return { group: "(owner)", path: "/(owner)/ringkasan" };

  // No profile and no excuse for it -- the account really has no usable role.
  if (!profileError) return { group: "(auth)", path: "/(auth)/login" };

  return null;
}

// app/_layout.tsx
function RootNavigator() {
  const { session, profile, gate, loading, profileError, retryProfile, signOut } = useAuth();
  const [ready, setReady] = useState(false);
  const segments = useSegments();

  // Memoised so the object identity is stable: the redirect effect below
  // depends on it, and a fresh object each render would re-fire it each render.
  //
  // Keyed on whether a session exists, not on the session object. supabase-js
  // hands over a new object for the same login every time the token refreshes
  // and, on web, every time the browser tab becomes visible again -- and each
  // one used to re-fire the redirect and throw the user back to their first
  // screen.
  const hasSession = !!session;
  //
  // Null while an access gate is up: the gate screen renders instead of any
  // route, and redirecting underneath it would only mount screens whose
  // queries the database is about to refuse.
  const target = useMemo(
    () => (gate ? null : targetFor(hasSession, profile?.role, profileError)),
    [gate, hasSession, profile?.role, profileError]
  );

  // Already somewhere this user belongs: a reload on the web lands on the URL
  // it was on, and redirecting from there would discard it for the first tab.
  const inTargetGroup = !!target && segments[0] === target.group;

  // The tab bars ask for Nunito_700Bold but nothing ever loaded it, so the
  // labels silently fell back to the system font.
  //
  // Deliberately gated on `fontsLoaded || fontError`, not on `fontsLoaded`
  // alone: a font that fails to load is a cosmetic problem, and waiting on it
  // forever would turn it into the same splash-spinner hang we just fixed.
  const [fontsLoaded, fontError] = useFonts({ Nunito_700Bold });

  useEffect(() => {
    if (fontError) console.warn("Nunito failed to load, using system font:", fontError);
  }, [fontError]);

  useEffect(() => {
    if (Platform.OS !== 'android') return;

    NavigationBar.setVisibilityAsync('hidden');
    const subscription = NavigationBar.addVisibilityListener(({ visibility }) => {
      if (visibility === 'visible') {
        setTimeout(() => {
          NavigationBar.setVisibilityAsync('hidden');
        }, 3000);
      }
    });

    return () => {
      subscription.remove();
    };
  }, []);


  useEffect(() => {
    if (!loading) setReady(true);
  }, [loading]);

  useEffect(() => {
    if (!ready || !target || inTargetGroup) return;

    router.replace(target.path);
  }, [ready, target, inTargetGroup]);

  if (!ready || (!fontsLoaded && !fontError)) {
    return <Spinner />;
  }

  // A saved login that could not be restored in time, or a valid session whose
  // profile could not be fetched. Sending the user to log
  // in was the worst available option: they cannot sign in without a network
  // either, and the attempt reports itself as a wrong password. Hold here and
  // offer the two things that can actually help.
  if (!profile && profileError) {
    return (
      <View className="flex-1 items-center justify-center bg-gray-100 px-8">
        <Text className="text-base font-black text-gray-900 mb-2 text-center">
          Tidak bisa memuat profil
        </Text>
        <Text className="text-sm font-bold text-gray-500 mb-6 text-center">
          {profileError}
        </Text>

        <TouchableOpacity
          onPress={retryProfile}
          disabled={loading}
          className={`w-full rounded-2xl py-4 items-center mb-3 ${loading ? "bg-blue-300" : "bg-blue-500"}`}
        >
          <Text className="text-sm font-extrabold text-white">{loading ? "Mencoba..." : "Coba Lagi"}</Text>
        </TouchableOpacity>

        {/* Signing out would wait behind a login still being restored. */}
        {session && (
          <TouchableOpacity
            onPress={signOut}
            className="w-full border-2 border-gray-200 rounded-2xl py-3 items-center"
          >
            <Text className="text-sm font-extrabold text-gray-500">Keluar</Text>
          </TouchableOpacity>
        )}
      </View>
    );
  }

  // Signed in, but the database will not serve this account yet: a new
  // account nobody has promoted, or two-step verification to enrol in or pass.
  if (session && profile && gate) {
    return <AccessGateScreen gate={gate} />;
  }

  // Nothing renders until the route matches who is logged in. router.replace
  // only runs in the effect above, a render *after* the one that would have
  // mounted the screen -- and that frame was enough for the admin Stok screen
  // to run its queries with no session, which the database refused out loud
  // once anon lost its grants. A screen the user has no business on should not
  // mount at all, not even briefly.
  if (!target || !inTargetGroup) {
    return <Spinner />;
  }

  return <Slot />;
}

export default function RootLayout() {
  // Read back the previous session's print trail before anything can overwrite
  // it. If the app died mid-print, this is the only record of how far it got.
  useEffect(() => {
    startTrail();
  }, []);

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <AuthProvider>
          <BottomSheetModalProvider>
            <RootNavigator />
          </BottomSheetModalProvider>
        </AuthProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}