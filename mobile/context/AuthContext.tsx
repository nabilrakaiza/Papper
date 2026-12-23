import { createContext, useContext, useEffect, useState, ReactNode } from "react";
import { Session } from "@supabase/supabase-js";
import { supabase } from "../lib/supabase";
import { isConnectionError, NO_CONNECTION } from "../lib/errors";
import { Profile, STAFF_ROLES, TWO_STEP_ROLES } from "@/types/profile";
import { twoStepIsStale } from "@/lib/twoStep";
import { unregisterPush } from "@/lib/push";
import { AppState, Platform } from "react-native";

/**
 * A signed-in account the database will not serve yet, and the screen that
 * explains it. Checked in this order:
 *
 *   inactive     a 'pending' account (or any role this build does not know).
 *                Nothing to do but ask a superadmin.
 *   mfa_verify   the account has two-step verification and this session has
 *                not passed it (aal1). The database refuses it everything until
 *                the code is entered.
 *   mfa_recheck  it passed, but more than TWO_STEP_RECHECK_DAYS ago. Same
 *                screen and same refusal, worded as the routine re-check.
 *                Entering the code moves the time forward; nobody signs out.
 *   mfa_enroll   the setup screen, only when the user asked for it
 *                (startTwoStepSetup, from Profil or the owner's sidebar).
 *                Two-step is optional: nobody is sent here on their own, and
 *                "Nanti saja" (cancelTwoStepSetup) goes back.
 *
 * See docs/security.md#two-step-verification.
 */
export type AccessGate = "inactive" | "mfa_verify" | "mfa_recheck" | "mfa_enroll";

type AuthContextType = {
  session: Session | null;
  profile: Profile | null;
  /** Set when the account is signed in but must not reach its screens yet. */
  gate: AccessGate | null;
  loading: boolean;
  authError: string | null;
  /** Set when a session exists but its profile could not be loaded. */
  profileError: string | null;
  /** The account has a verified two-step factor (needs the code at sign-in). */
  twoStepOn: boolean;
  /** Opens the optional two-step setup screen (mfa_enroll). */
  startTwoStepSetup: () => void;
  cancelTwoStepSetup: () => void;
  retryProfile: () => void;
  signOut: () => Promise<void>;
  clearAuthError: () => void;
};

const AuthContext = createContext<AuthContextType>({
  session: null,
  profile: null,
  gate: null,
  loading: true,
  authError: null,
  profileError: null,
  twoStepOn: false,
  startTwoStepSetup: () => {},
  cancelTwoStepSetup: () => {},
  retryProfile: () => {},
  signOut: async () => {},
  clearAuthError: () => {},
});

/** How long the startup spinner, or a login, waits before offering a retry. */
const STARTUP_WAIT_MS = 10_000;
const NO_ANSWER = "Server belum menjawab. Periksa jaringan Anda, lalu coba lagi.";
const LOAD_FAILED = "Terjadi kesalahan. Silakan coba lagi.";

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [gate, setGate] = useState<AccessGate | null>(null);
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [profileAttempt, setProfileAttempt] = useState(0);
  const [twoStepOn, setTwoStepOn] = useState(false);
  // The user tapped "Aktifkan verifikasi dua langkah". Kept apart from `gate`
  // so a token refresh, which recomputes the gate, does not close the setup
  // screen half-way.
  const [setupRequested, setSetupRequested] = useState(false);

  const retryProfile = () => {
    setLoading(true);
    setProfileAttempt((n) => n + 1);
  };

  // supabase-js runs onAuthStateChange callbacks while holding its internal auth
  // lock, and every supabase.from()/auth.* call awaits that same lock to attach
  // the access token. Awaiting one from inside the callback deadlocks: the lock
  // waits on the callback, the callback waits on the lock, and `loading` never
  // flips — the app sits on the splash spinner forever. So this callback stays
  // synchronous; the profile is fetched in the effect below, outside the lock.
  useEffect(() => {
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, s) => {
      setSession(s);
      if (!s) {
        setProfile(null);
        setGate(null);
        setTwoStepOn(false);
        setSetupRequested(false);
        setProfileError(null);
        setLoading(false);
      }
    });

    return () => {
      subscription.unsubscribe();
    };
  }, []);

  // Restoring the saved login can hang too: an expired token (every morning) is
  // refreshed over the network before the callback above hears anything. The
  // refresh carries on behind the retry screen and signs in when it succeeds.
  useEffect(() => {
    if (!loading || session) return;
    const timer = setTimeout(() => {
      setProfileError(NO_ANSWER);
      setLoading(false);
    }, STARTUP_WAIT_MS);
    return () => clearTimeout(timer);
  }, [loading, session]);

  const userId = session?.user.id ?? null;

  // Keyed on the access token, not the user id.
  //
  // Signing in again mints a new token for the *same* user, so a dependency of
  // [userId] never changed and this effect never re-ran: after a failed fetch
  // the profile stayed null for the life of the process, and a correct login
  // just bounced back to the login screen until the app was restarted. The
  // token also changes on every refresh, so a failure now heals itself within
  // the refresh cycle instead of needing a restart.
  const accessToken = session?.access_token ?? null;

  useEffect(() => {
    if (!userId) return;

    let cancelled = false;

    // A request that hangs neither returns nor throws, so nothing below would
    // ever end the wait. Only the waiting is given up: an answer that comes
    // later is still used, and clears the error by itself.
    const slowTimer = setTimeout(() => {
      setProfileError(NO_ANSWER);
      setLoading(false);
    }, STARTUP_WAIT_MS);

    // Every way out goes through here.
    const finish = () => {
      clearTimeout(slowTimer);
      setLoading(false);
    };

    const loadProfile = async () => {
      const { data, error } = await supabase
        .from("profiles")
        .select("id, role, name")
        .eq("id", userId)
        .single();

      if (cancelled) return;

      // Never reaching the server is not the same as the server saying no.
      // Both used to clear the profile, and _layout reads a session with no
      // profile as "not authorised" and sends the user to log in — throwing
      // away a perfectly good session because of a dropped request, and landing
      // them on a screen that cannot work offline either.
      if (error && isConnectionError(error)) {
        setProfileError(NO_CONNECTION);
        finish();
        return;
      }

      if (error || !data) {
        console.error("Error fetching profile:", error);
        setProfile(null);
        setProfileError(null);
        finish();
        return;
      }

      const prof = data as Profile;

      // A new account, before anyone promotes it. Kept signed in so the screen
      // can say why nothing works, instead of a login that "fails" for no reason.
      if (!(STAFF_ROLES as readonly string[]).includes(prof.role)) {
        setProfile(prof);
        setGate("inactive");
        setProfileError(null);
        finish();
        return;
      }

      // Each platform admits the roles that have screens on it. The owner
      // dashboard is built for a desktop browser and has no phone layout, so an
      // owner account is turned away from the app the same way a cashier is
      // turned away from the web. The kitchen/bar monitor is app only too: it
      // needs the keep-awake and the alarm sound, which a browser tab cannot
      // promise.
      const rejection =
        Platform.OS === "web"
          ? prof.role !== "admin" && prof.role !== "superadmin" && prof.role !== "owner"
            ? "Hanya akun admin dan owner yang dapat masuk di versi web."
            : null
          : prof.role === "owner"
          ? "Akun owner hanya dapat digunakan di versi web."
          : null;

      if (rejection) {
        setAuthError(rejection);
        setProfile(null);
        finish();
        // Don't keep the rejected session around. Safe to await here — we are
        // outside the auth-state-change callback, so no lock is held.
        await supabase.auth.signOut();
        return;
      }

      // Two-step verification. Read from the session's own token and the
      // user's factor list, outside the auth callback (see the lock note above).
      // nextLevel 'aal2' means the account has a verified factor.
      const { data: aal, error: aalError } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();

      if (cancelled) return;

      if (aalError) {
        if (isConnectionError(aalError)) {
          setProfileError(NO_CONNECTION);
          finish();
          return;
        }
        console.error("Error reading assurance level:", aalError);
      }

      // Two-step is optional (docs/security.md#two-step-verification): a
      // password alone gets in. Only an account that has enrolled is asked for
      // its code, at sign-in and every TWO_STEP_RECHECK_DAYS, because the
      // database (app_role()) refuses it otherwise.
      const enrolled = aal?.nextLevel === "aal2";
      const nextGate: AccessGate | null =
        enrolled && aal.currentLevel !== "aal2"
          ? "mfa_verify"
          : aal && twoStepIsStale(aal)
          ? "mfa_recheck"
          : null;

      setProfile(prof);
      setTwoStepOn(enrolled);
      if (enrolled) setSetupRequested(false);
      setGate(nextGate);
      setProfileError(null);
      finish();
    };

    loadProfile().catch((e) => {
      if (cancelled) return;
      console.error("Loading the profile threw:", e);
      setProfileError(LOAD_FAILED);
      finish();
    });

    return () => {
      cancelled = true;
      clearTimeout(slowTimer);
    };
  }, [userId, accessToken, profileAttempt]);

  // An app left open past the 30 days. The effect above already re-checks on
  // every token refresh (about hourly while open); this catches it sooner: on
  // coming back to the app or the browser tab, and every 5 minutes. Reading
  // the level decodes the session's own token, no request.
  const signedInWithoutGate = !!profile && !gate;

  // The setup screen, on request, for the roles it is offered to.
  const canSetUp = !!profile && TWO_STEP_ROLES.includes(profile.role) && !twoStepOn;
  const shownGate: AccessGate | null = gate ?? (setupRequested && canSetUp ? "mfa_enroll" : null);
  const startTwoStepSetup = () => setSetupRequested(true);
  const cancelTwoStepSetup = () => setSetupRequested(false);
  useEffect(() => {
    if (!signedInWithoutGate) return;
    const check = async () => {
      const { data } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
      if (data && twoStepIsStale(data)) setGate("mfa_recheck");
    };
    const timer = setInterval(check, 5 * 60 * 1000);
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") check();
    });
    return () => {
      clearInterval(timer);
      sub.remove();
    };
  }, [signedInWithoutGate]);

  const signOut = async () => {
    await unregisterPush();
    // This device only. The default signs the account out everywhere, and a
    // cashier account is shared between tablets: signing out of one silenced
    // the orders on all the others.
    await supabase.auth.signOut({ scope: "local" });
  };

  const clearAuthError = () => setAuthError(null);

  return (
    <AuthContext.Provider
      value={{
        session,
        profile,
        gate: shownGate,
        loading,
        authError,
        profileError,
        twoStepOn,
        startTwoStepSetup,
        cancelTwoStepSetup,
        retryProfile,
        signOut,
        clearAuthError,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export const useAuth = () => useContext(AuthContext);
