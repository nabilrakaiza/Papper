-- Two-step verification is asked for again every 30 days.
--
-- Until now a session that passed the code once (aal2) kept that for as long
-- as it lived, and a tablet or laptop session lives for months: the device was
-- remembered forever. Now app_role() also wants the most recent second-factor
-- check of this session to be at most two_step_recheck_days() old. After that
-- the account gets nothing until the code is entered again. The app shows the
-- same code screen as after a fresh login; nobody is signed out.
--
-- Where the time comes from: the JWT's `amr` claim lists how this session
-- authenticated, e.g. [{"method":"password","timestamp":…},
-- {"method":"totp","timestamp":…}]. GoTrue builds it from auth.mfa_amr_claims
-- for the session, so a token refresh keeps the original time, and entering
-- the code again on the same session moves it forward (both checked on the
-- local stack, 2026-12-11). Reading the claim keeps app_role() as cheap as it
-- was: no extra table lookup, once per statement through the
-- `(select public.app_role())` initplan.
--
-- Accounts without a verified factor are unaffected (admin, cashier and
-- kitchen don't enrol; superadmin and owner are made to by the app).
--
-- The 30 lives here and in TWO_STEP_RECHECK_DAYS (types/profile.ts).

create or replace function public.two_step_recheck_days()
returns integer
language sql
immutable
as $$ select 30 $$;

comment on function public.two_step_recheck_days() is
  'How many days a session''s two-step check lasts before app_role() wants the code again. Mirrored by TWO_STEP_RECHECK_DAYS in types/profile.ts.';

-- Unix time of this session's latest second-factor check, or NULL.
create or replace function public.two_step_verified_at()
returns bigint
language sql
stable
set search_path = public
as $$
  select max((a ->> 'timestamp')::bigint)
  from jsonb_array_elements(
         case when jsonb_typeof(auth.jwt() -> 'amr') = 'array' then auth.jwt() -> 'amr' else '[]'::jsonb end
       ) a
  where a ->> 'method' in ('totp', 'phone', 'webauthn')
    and a ->> 'timestamp' ~ '^[0-9]+$';
$$;

revoke all on function public.two_step_verified_at() from public, anon;
grant execute on function public.two_step_verified_at() to authenticated;

create or replace function public.app_role()
returns text
language sql
stable
security definer
set search_path = public
as $$
  select p.role
  from public.profiles p
  where p.id = auth.uid()
    and p.role in ('cashier', 'admin', 'superadmin', 'owner', 'kitchen')
    and (
      (
        coalesce(auth.jwt() ->> 'aal', 'aal1') = 'aal2'
        and public.two_step_verified_at()
              >= extract(epoch from now())::bigint - public.two_step_recheck_days() * 86400
      )
      or not exists (
        select 1 from auth.mfa_factors f
        where f.user_id = p.id and f.status = 'verified'
      )
    );
$$;

revoke all on function public.app_role() from public, anon;
grant execute on function public.app_role() to authenticated;

comment on function public.app_role() is
  'The caller''s staff role, or NULL: no session, a pending account, or an account with a verified TOTP factor on a session that has not passed it (aal1) or passed it more than two_step_recheck_days() ago. Every role check goes through this. See docs/security.md#two-step-verification.';
