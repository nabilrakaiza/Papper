export type Profile = {
  id: string;
  /**
   * 'pending' is every new account until a superadmin promotes it; the
   * database grants it nothing (see app_role() in
   * supabase/migrations/20261211100000_staff_access_gate.sql).
   */
  role: 'cashier' | 'admin' | 'superadmin' | 'owner' | 'kitchen' | 'pending';
  name: string;
}
export const STAFF_ROLES = ['cashier', 'admin', 'superadmin', 'owner', 'kitchen'] as const;

/**
 * Roles offered two-step verification. It is optional: they can turn it on
 * from Profil (superadmin) or the sidebar (owner), and nobody is made to. An
 * account that has turned it on needs its code at sign-in and every
 * TWO_STEP_RECHECK_DAYS; the database enforces that part (app_role()).
 */
export const TWO_STEP_ROLES: readonly Profile['role'][] = ['superadmin', 'owner'];

/**
 * Days a session's two-step check lasts before the code is asked again. The
 * database enforces it: two_step_recheck_days() in
 * supabase/migrations/20261212100800_two_step_recheck.sql. Keep the two equal.
 */
export const TWO_STEP_RECHECK_DAYS = 30;
