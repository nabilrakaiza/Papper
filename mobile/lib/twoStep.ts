// When a session's two-step check has run out (see TWO_STEP_RECHECK_DAYS).
// Kept free of React Native so it can be tested on its own.
import { TWO_STEP_RECHECK_DAYS } from "../types/profile";

export type AssuranceLevel = {
  currentLevel: string | null;
  nextLevel: string | null;
  /** Usually { method, timestamp }; plain method names carry no time. */
  currentAuthenticationMethods: (string | { method: string; timestamp: number })[];
};

const SECOND_FACTORS = ["totp", "phone", "webauthn"];

/**
 * An aal2 session whose latest code is older than TWO_STEP_RECHECK_DAYS. Read
 * from the token's `amr` (which a refresh keeps), the same claim app_role()
 * reads, so the app asks exactly when the database starts refusing.
 */
export function twoStepIsStale(aal: AssuranceLevel, now = Date.now()): boolean {
  if (aal.currentLevel !== "aal2") return false;
  const times = aal.currentAuthenticationMethods.flatMap((m) =>
    typeof m === "object" && SECOND_FACTORS.includes(m.method) && Number.isFinite(m.timestamp)
      ? [m.timestamp]
      : []
  );
  if (times.length === 0) return true;
  return now / 1000 - Math.max(...times) > TWO_STEP_RECHECK_DAYS * 86400;
}
