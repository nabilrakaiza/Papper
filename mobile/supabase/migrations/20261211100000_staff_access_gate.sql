-- One gate for every staff check: new accounts start with no access, and an
-- account with two-step verification (TOTP) gets nothing until it has passed it.
--
-- WHY
--
-- 1. New accounts were cashiers. handle_new_user gave every account
--    `role = 'cashier'`, and most table policies only asked "is this a signed-in
--    user?" (`auth.role() = 'authenticated'`, or `true`). Anyone who could create
--    an account could read every order and payment. Open sign-up is now off in
--    Auth settings, but an account created by mistake (or sign-up switched back
--    on) should still land with nothing. New accounts are now `pending`, which
--    no policy or function admits; a superadmin promotes them by hand.
--
-- 2. Two-step verification has to be enforced by the database, not the app.
--    Supabase records how a session signed in as the JWT's `aal` claim: `aal1`
--    after a password, `aal2` after a TOTP code too. An app screen that asks for
--    the code is not enough on its own: the password alone still gets a valid
--    aal1 token, and the API answers whoever holds one.
--
-- THE RULE: app_role()
--
-- The caller's role, or NULL (no access) when
--   * there is no session or no profile,
--   * the role is not one of the five staff roles (`pending`, or anything else),
--   * the account has a verified TOTP factor and this session is not aal2.
--
-- Per account, once enrolled: two-step is required of an account from the
-- moment it has a verified factor, and not before. That is what lets a
-- superadmin or owner enrol from a password session (the bootstrap), lets the
-- old APK keep working for everyone who has not enrolled, and keeps one
-- switch per account (remove the factor in Dashboard → Users to undo it). The
-- app makes enrolment compulsory for superadmin and owner; see
-- docs/security.md#two-step-verification.
--
-- WHAT USES IT
--
--   * caller_role(), which the QR, kitchen and member functions already call,
--     now returns app_role(): those functions are gated with no other change.
--   * Every RLS policy that named a role, or let any signed-in user in, now asks
--     app_role(). The duplicate `orders` policies are collapsed into one each.
--   * Every definer function that read profiles.role itself is re-created from
--     its latest body with that lookup swapped for app_role(). Nothing else in
--     those bodies changes.
--   * check_stock_for_order and deduct_stock_for_order checked nobody; they now
--     refuse a session with no access.
--   * reject_owner_writes, on every table staff write to, now also refuses any
--     write from a session app_role() says no to: a backstop under every write
--     path, including ones added later that forget to check.
--
-- `profiles` keeps its "read your own row" policy, so a pending or
-- not-yet-verified user can still read their own role: that is how the app
-- knows to show "Akun belum aktif" or ask for the code.

-- ---------------------------------------------------------------------------
-- 1. New accounts: pending
-- ---------------------------------------------------------------------------

alter table public.profiles alter column role set default 'pending';

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- Every new account starts with no access. Promoting someone is a deliberate,
  -- out-of-band act (docs/operations.md#adding-a-staff-account) rather than
  -- something the signup payload can ask for. `profiles` has no UPDATE policy,
  -- so clients cannot change a role afterwards either.
  insert into public.profiles (id, role)
  values (new.id, 'pending');

  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- 2. The gate
-- ---------------------------------------------------------------------------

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
      coalesce(auth.jwt() ->> 'aal', 'aal1') = 'aal2'
      or not exists (
        select 1 from auth.mfa_factors f
        where f.user_id = p.id and f.status = 'verified'
      )
    );
$$;

revoke all on function public.app_role() from public, anon;
grant execute on function public.app_role() to authenticated;

comment on function public.app_role() is
  'The caller''s staff role, or NULL: no session, a pending account, or an account with a verified TOTP factor on a session that has not passed it (aal1). Every role check goes through this. See docs/security.md#two-step-verification.';

-- The name the QR, kitchen and member functions already use.
create or replace function public.caller_role()
returns text
language sql
stable
security definer
set search_path = public
as $$
  select public.app_role();
$$;

-- What the app asks after login: which screen to show. Readable by the caller
-- about themselves only, so it says nothing about anyone else.
create or replace function public.my_access()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'role', p.role,
    'effective_role', public.app_role(),
    'aal', coalesce(auth.jwt() ->> 'aal', 'aal1'),
    'has_verified_factor', exists (
      select 1 from auth.mfa_factors f where f.user_id = p.id and f.status = 'verified'
    )
  )
  from public.profiles p
  where p.id = auth.uid();
$$;

revoke all on function public.my_access() from public, anon;
grant execute on function public.my_access() to authenticated;

-- ---------------------------------------------------------------------------
-- 3. The write backstop
-- ---------------------------------------------------------------------------

create or replace function public.reject_owner_writes()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_role text;
begin
  -- No session: the SQL editor, a migration, or the anonymous QR functions,
  -- which check their own token. Nothing to decide here.
  if auth.uid() is null then
    return null;
  end if;

  v_role := public.app_role();

  if v_role is null then
    raise exception 'Akun ini belum aktif atau belum verifikasi dua langkah.'
      using errcode = '42501';
  end if;

  if v_role = 'owner' then
    raise exception 'Akun owner hanya dapat melihat data.'
      using errcode = '42501';
  end if;

  if v_role = 'kitchen'
     and coalesce(current_setting('app.kitchen_serving', true), '') <> 'true'
  then
    raise exception 'Akun dapur hanya dapat menandai menu sudah diantar.'
      using errcode = '42501';
  end if;

  return null;
end;
$$;

-- ---------------------------------------------------------------------------
-- 4. Policies
-- ---------------------------------------------------------------------------
--
-- `(select public.app_role())` rather than a bare call: Postgres then evaluates
-- it once per statement instead of once per row.
--
-- "Staff" below is any of the five roles. Writes by owner and kitchen are still
-- refused by reject_owner_writes, as before.

-- orders: five policies, two of them duplicates, become three.
drop policy if exists "Authenticated can insert orders" on public.orders;
drop policy if exists "Authenticated can read orders" on public.orders;
drop policy if exists "authenticated can read orders" on public.orders;
drop policy if exists "Authenticated can update orders" on public.orders;
drop policy if exists "authenticated can update orders" on public.orders;

create policy "Staff can read orders" on public.orders
  for select to authenticated using ((select public.app_role()) is not null);
create policy "Staff can insert orders" on public.orders
  for insert to authenticated with check ((select public.app_role()) is not null);
create policy "Staff can update orders" on public.orders
  for update to authenticated using ((select public.app_role()) is not null)
  with check ((select public.app_role()) is not null);

-- order_items
drop policy if exists "Authenticated can read order_items" on public.order_items;
drop policy if exists "Authenticated can insert order_items" on public.order_items;
drop policy if exists "Authenticated can update order_items" on public.order_items;
drop policy if exists "Authenticated can delete order_items" on public.order_items;

create policy "Staff can read order_items" on public.order_items
  for select to authenticated using ((select public.app_role()) is not null);
create policy "Staff can insert order_items" on public.order_items
  for insert to authenticated with check ((select public.app_role()) is not null);
create policy "Staff can update order_items" on public.order_items
  for update to authenticated using ((select public.app_role()) is not null)
  with check ((select public.app_role()) is not null);
create policy "Staff can delete order_items" on public.order_items
  for delete to authenticated using ((select public.app_role()) is not null);

-- order_payments
drop policy if exists "Authenticated can read order_payments" on public.order_payments;
drop policy if exists "Authenticated can insert order_payments" on public.order_payments;
drop policy if exists "Authenticated can update order_payments" on public.order_payments;
drop policy if exists "Authenticated can delete order_payments" on public.order_payments;

create policy "Staff can read order_payments" on public.order_payments
  for select to authenticated using ((select public.app_role()) is not null);
create policy "Staff can insert order_payments" on public.order_payments
  for insert to authenticated with check ((select public.app_role()) is not null);
create policy "Staff can update order_payments" on public.order_payments
  for update to authenticated using ((select public.app_role()) is not null)
  with check ((select public.app_role()) is not null);
create policy "Staff can delete order_payments" on public.order_payments
  for delete to authenticated using ((select public.app_role()) is not null);

-- menus: readable by staff (was: anyone, including a pending account)
drop policy if exists "Anyone can read menus" on public.menus;
drop policy if exists "Superadmin can insert menus" on public.menus;
drop policy if exists "Superadmin can update menus" on public.menus;

create policy "Staff can read menus" on public.menus
  for select to authenticated using ((select public.app_role()) is not null);
create policy "Superadmin can insert menus" on public.menus
  for insert to authenticated with check ((select public.app_role()) = 'superadmin');
create policy "Superadmin can update menus" on public.menus
  for update to authenticated using ((select public.app_role()) = 'superadmin');

-- menu_ingredients: recipes, readable by staff (was: anyone)
drop policy if exists "Anyone can read menu_ingredients" on public.menu_ingredients;
drop policy if exists "Admin and superadmin can manage menu_ingredients" on public.menu_ingredients;

create policy "Staff can read menu_ingredients" on public.menu_ingredients
  for select to authenticated using ((select public.app_role()) is not null);
create policy "Admin and superadmin can manage menu_ingredients" on public.menu_ingredients
  for all to authenticated
  using ((select public.app_role()) in ('admin', 'superadmin'))
  with check ((select public.app_role()) in ('admin', 'superadmin'));

-- menu_non_stock_items
drop policy if exists "Admin and superadmin can manage menu non-stock items" on public.menu_non_stock_items;
create policy "Admin and superadmin can manage menu non-stock items" on public.menu_non_stock_items
  for all to authenticated
  using ((select public.app_role()) in ('admin', 'superadmin'))
  with check ((select public.app_role()) in ('admin', 'superadmin'));

-- non_stock_items
drop policy if exists "Admin and superadmin can read non-stock items" on public.non_stock_items;
drop policy if exists "Superadmin can insert non-stock items" on public.non_stock_items;
drop policy if exists "Superadmin can update non-stock items" on public.non_stock_items;

create policy "Admin and superadmin can read non-stock items" on public.non_stock_items
  for select to authenticated using ((select public.app_role()) in ('admin', 'superadmin'));
create policy "Superadmin can insert non-stock items" on public.non_stock_items
  for insert to authenticated with check ((select public.app_role()) = 'superadmin');
create policy "Superadmin can update non-stock items" on public.non_stock_items
  for update to authenticated using ((select public.app_role()) = 'superadmin')
  with check ((select public.app_role()) = 'superadmin');

-- stock
drop policy if exists "Admin and superadmin can read stock" on public.stock;
drop policy if exists "Admin and superadmin can update stock" on public.stock;
drop policy if exists "Superadmin can insert stock" on public.stock;

create policy "Admin and superadmin can read stock" on public.stock
  for select to authenticated using ((select public.app_role()) in ('admin', 'superadmin'));
create policy "Admin and superadmin can update stock" on public.stock
  for update to authenticated using ((select public.app_role()) in ('admin', 'superadmin'));
create policy "Superadmin can insert stock" on public.stock
  for insert to authenticated with check ((select public.app_role()) = 'superadmin');

-- expenses, logs
drop policy if exists "admins can read expenses" on public.expenses;
create policy "admins can read expenses" on public.expenses
  for select to authenticated using ((select public.app_role()) in ('admin', 'superadmin'));

drop policy if exists "Admin and superadmin can read override log" on public.order_override_log;
create policy "Admin and superadmin can read override log" on public.order_override_log
  for select to authenticated using ((select public.app_role()) in ('admin', 'superadmin'));

drop policy if exists "Superadmin can read admin_correction_log" on public.admin_correction_log;
create policy "Superadmin can read admin_correction_log" on public.admin_correction_log
  for select to authenticated using ((select public.app_role()) = 'superadmin');

-- QR ordering: staff reads (was: any signed-in user)
drop policy if exists "Staff read tables" on public.tables;
create policy "Staff read tables" on public.tables
  for select to authenticated using ((select public.app_role()) is not null);

drop policy if exists "Staff read qr settings" on public.qr_settings;
create policy "Staff read qr settings" on public.qr_settings
  for select to authenticated using ((select public.app_role()) is not null);

drop policy if exists "Staff read table requests" on public.table_requests;
create policy "Staff read table requests" on public.table_requests
  for select to authenticated using ((select public.app_role()) is not null);

drop policy if exists "Staff read table request items" on public.table_request_items;
create policy "Staff read table request items" on public.table_request_items
  for select to authenticated using ((select public.app_role()) is not null);

-- members: member_settings was readable by any signed-in user. The rest
-- already go through caller_role(), which is now app_role().
drop policy if exists member_settings_read on public.member_settings;
create policy member_settings_read on public.member_settings
  for select to authenticated using ((select public.app_role()) is not null);

-- ---------------------------------------------------------------------------
-- 5. Definer functions that looked the role up themselves
-- ---------------------------------------------------------------------------
--
-- Each is its latest body (as of 20261209190000) with only the role lookup
-- replaced:
--
--   not exists (select 1 from profiles where id = auth.uid() and role = 'x')
--     -> coalesce(public.app_role(), '') <> 'x'            (and `role in (...)`)
--   not exists (select 1 from profiles where id = auth.uid())
--     -> public.app_role() is null
--   select role into v_role from public.profiles where id = auth.uid();
--     -> v_role := public.app_role();
--   if v_actor is null then                                (the PIN functions)
--     -> if v_actor is null or public.app_role() is null then
--
-- The PIN functions still look up the approving superadmin by PIN hash; that
-- lookup is about who typed the PIN, not who is calling, and is unchanged.
-- check_stock_for_order and deduct_stock_for_order gain a staff check at the
-- top. CREATE OR REPLACE keeps each function's existing grants.

CREATE OR REPLACE FUNCTION public.cancel_order_with_pin(p_order_id bigint, p_pin text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
declare
  v_actor    uuid := auth.uid();
  v_admin_id uuid;
begin
  if v_actor is null or public.app_role() is null then
    raise exception 'Not authenticated' using errcode = '42501';
  end if;

  if public.pin_attempts_exhausted(v_actor) then
    insert into public.order_override_log (order_id, cashier_id, action, success)
    values (p_order_id, v_actor, 'cancel_blocked', false);
    return false;
  end if;

  select id into v_admin_id
  from public.profiles
  where role = 'superadmin'
    and pin_hash is not null
    and pin_hash = extensions.crypt(p_pin, pin_hash)
  limit 1;

  insert into public.order_override_log
    (order_id, cashier_id, admin_id, action, success)
  values
    (p_order_id, v_actor, v_admin_id, 'cancel', v_admin_id is not null);

  if v_admin_id is null then
    return false;
  end if;

  perform set_config('app.pin_verified', 'true', true);

  update public.orders set status = 'cancelled' where id = p_order_id;

  update public.order_items set is_cancelled = true where order_id = p_order_id;

  perform set_config('app.pin_verified', 'false', true);

  return true;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.cancel_order_with_pin_v2(p_order_id bigint, p_pin text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
declare
  v_actor    uuid := auth.uid();
  v_admin_id uuid;
  v_fails    integer;
  v_oldest   timestamptz;
begin
  if v_actor is null or public.app_role() is null then
    raise exception 'Not authenticated' using errcode = '42501';
  end if;

  select count(*), min(created_at) into v_fails, v_oldest
  from public.order_override_log
  where cashier_id = v_actor
    and action in ('cancel', 'delete', 'reopen')
    and not success
    and created_at > now() - interval '15 minutes';

  if v_fails >= 5 then
    insert into public.order_override_log (order_id, cashier_id, action, success)
    values (p_order_id, v_actor, 'cancel_blocked', false);

    return jsonb_build_object(
      'ok', false,
      'reason', 'locked_out',
      'retry_after_seconds',
        greatest(0, ceil(extract(epoch from (v_oldest + interval '15 minutes' - now())))::int)
    );
  end if;

  select id into v_admin_id
  from public.profiles
  where role = 'superadmin'
    and pin_hash is not null
    and pin_hash = extensions.crypt(p_pin, pin_hash)
  limit 1;

  insert into public.order_override_log
    (order_id, cashier_id, admin_id, action, success)
  values
    (p_order_id, v_actor, v_admin_id, 'cancel', v_admin_id is not null);

  if v_admin_id is null then
    return jsonb_build_object(
      'ok', false,
      'reason', 'invalid_pin',
      'attempts_left', greatest(0, 5 - (v_fails + 1))
    );
  end if;

  perform set_config('app.pin_verified', 'true', true);

  update public.orders     set status = 'cancelled' where id = p_order_id;
  update public.order_items set is_cancelled = true where order_id = p_order_id;

  perform set_config('app.pin_verified', 'false', true);

  return jsonb_build_object('ok', true);
end;
$function$
;

CREATE OR REPLACE FUNCTION public.correct_stock(p_stock_id bigint, p_quantity numeric, p_price_per_unit integer, p_note text DEFAULT NULL::text, p_name text DEFAULT NULL::text, p_unit text DEFAULT NULL::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_old_quantity numeric;
  v_old_price integer;
  v_old_name text;
  v_old_unit text;
  v_name text;
  v_unit text;
begin
  if coalesce(public.app_role(), '') <> 'superadmin' then
    raise exception 'not authorized' using errcode = '42501';
  end if;

  select quantity, price_per_unit, name, unit
  into v_old_quantity, v_old_price, v_old_name, v_old_unit
  from stock where id = p_stock_id;

  -- Null leaves the field alone; anything else is taken as the new value, so a
  -- blank one is a mistake rather than a way of saying "unchanged".
  v_name := coalesce(btrim(p_name), v_old_name);
  v_unit := coalesce(btrim(p_unit), v_old_unit);

  if v_name = '' then
    raise exception 'Stock name must not be empty' using errcode = '22023';
  end if;
  if v_unit = '' then
    raise exception 'Stock unit must not be empty' using errcode = '22023';
  end if;

  if (lower(v_name), lower(v_unit))
       is distinct from (lower(btrim(v_old_name)), lower(btrim(v_old_unit)))
     and exists (
       select 1 from stock
       where id <> p_stock_id
         and lower(btrim(name)) = lower(v_name)
         and lower(btrim(unit)) = lower(v_unit)
     )
  then
    raise exception 'Another stock item is already called "%" (%)', v_name, v_unit
      using errcode = '23505';
  end if;

  perform set_config('app.stock_correction', 'true', true);

  update stock
  set name = v_name, unit = v_unit,
      quantity = p_quantity, price_per_unit = p_price_per_unit, updated_at = now()
  where id = p_stock_id;

  insert into admin_correction_log
    (action, superadmin_id, stock_id, target_name, new_name, old_unit, new_unit,
     old_quantity, new_quantity, old_price_per_unit, new_price_per_unit, note)
  values
    ('stock_correction', auth.uid(), p_stock_id, v_old_name,
     case when v_name is distinct from v_old_name then v_name end,
     case when v_unit is distinct from v_old_unit then v_old_unit end,
     case when v_unit is distinct from v_old_unit then v_unit end,
     v_old_quantity, p_quantity, v_old_price, p_price_per_unit, p_note);
end;
$function$
;

CREATE OR REPLACE FUNCTION public.daily_sales_report(p_date date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_report jsonb;
begin
  if public.app_role() is null then
    raise exception 'Not authorised' using errcode = '42501';
  end if;

  if p_date is null then
    raise exception 'Invalid date' using errcode = '22023';
  end if;

  v_report := public.sales_report_data(p_date, p_date);

  return (v_report - 'costing' - 'daily' - 'weekday')
    || jsonb_build_object(
         'items',
         coalesce((
           select jsonb_agg(item - 'cogs' order by ord)
           from jsonb_array_elements(v_report -> 'items') with ordinality as t(item, ord)
         ), '[]'::jsonb)
       );
end;
$function$
;

CREATE OR REPLACE FUNCTION public.delete_expense_entry(p_expense_id bigint, p_note text DEFAULT NULL::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_name text;
  v_quantity numeric;
  v_price integer;
  v_stock_id bigint;
begin
  if coalesce(public.app_role(), '') <> 'superadmin' then
    raise exception 'not authorized' using errcode = '42501';
  end if;

  select name, quantity, price_per_unit, stock_id
  into v_name, v_quantity, v_price, v_stock_id
  from expenses where id = p_expense_id;

  delete from expenses where id = p_expense_id;

  insert into admin_correction_log
    (action, superadmin_id, stock_id, target_name, old_quantity, old_price_per_unit, note)
  values
    ('expense_deleted', auth.uid(), v_stock_id, v_name, v_quantity, v_price, p_note);
end;
$function$
;

CREATE OR REPLACE FUNCTION public.delete_order_with_pin(p_order_id bigint, p_pin text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
declare
  v_actor    uuid := auth.uid();
  v_admin_id uuid;
begin
  if v_actor is null or public.app_role() is null then
    raise exception 'Not authenticated' using errcode = '42501';
  end if;

  if public.pin_attempts_exhausted(v_actor) then
    insert into public.order_override_log (order_id, cashier_id, action, success)
    values (p_order_id, v_actor, 'delete_blocked', false);
    return false;
  end if;

  select id into v_admin_id
  from public.profiles
  where role = 'superadmin'
    and pin_hash is not null
    and pin_hash = extensions.crypt(p_pin, pin_hash)
  limit 1;

  insert into public.order_override_log
    (order_id, cashier_id, admin_id, action, success)
  values
    (p_order_id, v_actor, v_admin_id, 'delete', v_admin_id is not null);

  if v_admin_id is null then
    return false;
  end if;

  perform set_config('app.pin_verified', 'true', true);

  delete from public.order_items where order_id = p_order_id;

  update public.order_override_log set order_id = null where order_id = p_order_id;

  delete from public.orders where id = p_order_id;

  perform set_config('app.pin_verified', 'false', true);

  return true;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.non_stock_usage_check(p_from date, p_to date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_from   timestamptz;
  v_to     timestamptz;
  v_result jsonb;
begin
  if coalesce(public.app_role(), '') <> 'superadmin' then
    raise exception 'Not authorised' using errcode = '42501';
  end if;

  if p_from is null or p_to is null or p_to < p_from then
    raise exception 'Invalid date range' using errcode = '22023';
  end if;

  v_from := p_from::timestamp at time zone 'Asia/Jakarta';
  v_to   := (p_to + 1)::timestamp at time zone 'Asia/Jakarta';

  with
  sold as (
    select mn.non_stock_item_id    as item_id,
           sum(oi.quantity * mn.portions) as portions
    from orders o
    join order_items oi          on oi.order_id = o.id
    join menus m                 on m.id = oi.menu_id
    join menu_non_stock_items mn on mn.menu_id = m.id
    where o.status = 'paid'
      and o.paid_at >= v_from
      and o.paid_at <  v_to
      and coalesce(m.cogs_mode, 'ingredients') = 'ingredients'
    group by mn.non_stock_item_id
  ),
  bought as (
    select e.non_stock_item_id as item_id,
           count(*)            as purchases,
           sum(e.quantity)     as quantity,
           sum(e.total_cost)   as spend
    from expenses e
    where e.non_stock_item_id is not null
      and e.expense_date >= v_from
      and e.expense_date <  v_to
    group by e.non_stock_item_id
  ),
  per_item as (
    select n.id,
           n.name,
           n.unit,
           n.is_active,
           n.price_per_unit,
           n.portions_per_unit,
           n.price_per_unit / n.portions_per_unit                  as cost_per_portion,
           coalesce(s.portions, 0)                                 as portions_sold,
           coalesce(s.portions, 0) * n.price_per_unit / n.portions_per_unit as estimated_cost,
           coalesce(b.purchases, 0)                                as purchases,
           coalesce(b.quantity, 0)                                 as quantity_bought,
           coalesce(b.spend, 0)                                    as spend
    from non_stock_items n
    left join sold s   on s.item_id = n.id
    left join bought b on b.item_id = n.id
    -- A removed item still shows if it was bought or sold in the range.
    where n.is_active or s.item_id is not null or b.item_id is not null
  )
  select jsonb_build_object(
    'summary', jsonb_build_object(
      'spend',          coalesce(round(sum(spend)), 0),
      'estimated_cost', coalesce(round(sum(estimated_cost)), 0)
    ),
    'items', coalesce(jsonb_agg(jsonb_build_object(
      'id',                          id,
      'name',                        name,
      'unit',                        unit,
      'is_active',                   is_active,
      'price_per_unit',              price_per_unit,
      'portions_per_unit',           portions_per_unit,
      'cost_per_portion',            round(cost_per_portion, 2),
      'portions_sold',               portions_sold,
      'estimated_cost',              round(estimated_cost),
      'purchases',                   purchases,
      'quantity_bought',             quantity_bought,
      'spend',                       round(spend),
      'suggested_portions_per_unit', case when quantity_bought > 0 and portions_sold > 0
                                          then round(portions_sold / quantity_bought, 1) end
    ) order by greatest(spend, estimated_cost) desc, name), '[]'::jsonb)
  )
  into v_result
  from per_item;

  return v_result;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.override_log_report(p_from timestamp with time zone, p_to timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_role text;
  v_rows jsonb;
begin
  v_role := public.app_role();

  -- Matches the table's own read policy rather than narrowing to superadmin:
  -- an admin can already read these rows directly, so refusing them here would
  -- only mean they read the raw UUIDs instead of the names.
  if v_role is null or v_role not in ('admin', 'superadmin') then
    raise exception 'Not authorised' using errcode = '42501';
  end if;

  select coalesce(jsonb_agg(r order by r.created_at desc), '[]'::jsonb)
    into v_rows
  from (
    select
      l.id,
      l.order_id,
      l.action,
      l.success,
      l.created_at,
      -- The staff member who attempted it, and the superadmin whose PIN
      -- approved it. admin_id is null on a failure, and both are null for rows
      -- written before the columns were populated.
      c.name as cashier_name,
      a.name as admin_name
    from public.order_override_log l
    left join public.profiles c on c.id = l.cashier_id
    left join public.profiles a on a.id = l.admin_id
    where l.created_at >= p_from
      and l.created_at < p_to
  ) r;

  return v_rows;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.owner_orders(p_from date, p_to date, p_status text DEFAULT NULL::text, p_search text DEFAULT NULL::text, p_limit integer DEFAULT 50, p_offset integer DEFAULT 0)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_from   timestamptz;
  v_to     timestamptz;
  v_result jsonb;
begin
  if coalesce(public.app_role(), '') not in ('owner', 'superadmin') then
    raise exception 'Not authorised' using errcode = '42501';
  end if;

  if p_from is null or p_to is null or p_to < p_from then
    raise exception 'Invalid date range' using errcode = '22023';
  end if;

  v_from := p_from::timestamp at time zone 'Asia/Jakarta';
  v_to   := (p_to + 1)::timestamp at time zone 'Asia/Jakarta';

  with
  matched as (
    select o.*
    from orders o
    where o.created_at >= v_from
      and o.created_at <  v_to
      and (p_status is null or o.status = p_status)
      and (
        nullif(trim(p_search), '') is null
        or o.customer_name ilike '%' || trim(p_search) || '%'
        or o.daily_number::text = trim(p_search)
      )
  ),
  page as (
    select m.*
    from matched m
    order by m.created_at desc, m.id desc
    limit greatest(least(coalesce(p_limit, 50), 200), 1)
    offset greatest(coalesce(p_offset, 0), 0)
  )
  select jsonb_build_object(
    'total_count', (select count(*) from matched),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id',            p.id,
               'daily_number',  p.daily_number,
               'created_at',    p.created_at,
               'customer_name', p.customer_name,
               'seat',          p.seat,
               'is_dine_in',    p.is_dine_in,
               'status',        p.status,
               'discount',      p.discount,
               'tax',           p.tax,
               'reopen_seq',    p.reopen_seq,
               'item_count',    li.item_count,
               'line_discount', li.line_discount,
               'total',         floor((li.gross - li.line_discount)::float8
                                  * (1::float8 - least(greatest(coalesce(p.discount, 0), 0), 100)::float8 / 100::float8)
                                  * (1::float8 + least(greatest(coalesce(p.tax, 10), 0), 100)::float8 / 100::float8)
                                  + 0.5)::bigint,
               'methods',       pm.methods
             ) order by p.created_at desc, p.id desc)
      from page p
      cross join lateral (
        select coalesce(sum(oi.quantity), 0) as item_count,
               coalesce(sum(oi.price * oi.quantity), 0) as gross,
               coalesce(sum(oi.discount_amount), 0) as line_discount
        from order_items oi where oi.order_id = p.id
      ) li
      cross join lateral (
        select coalesce(jsonb_agg(distinct op.method_of_payment), '[]'::jsonb) as methods
        from order_payments op where op.order_id = p.id
      ) pm
    ), '[]'::jsonb)
  )
  into v_result;

  return v_result;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.owner_purchase_report(p_from date, p_to date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_from   timestamptz;
  v_to     timestamptz;
  v_result jsonb;
begin
  if coalesce(public.app_role(), '') not in ('owner', 'superadmin') then
    raise exception 'Not authorised' using errcode = '42501';
  end if;

  if p_from is null or p_to is null or p_to < p_from then
    raise exception 'Invalid date range' using errcode = '22023';
  end if;

  v_from := p_from::timestamp at time zone 'Asia/Jakarta';
  v_to   := (p_to + 1)::timestamp at time zone 'Asia/Jakarta';

  with
  bought as (
    select e.*,
           e.expense_date at time zone 'Asia/Jakarta' as local_at
    from expenses e
    where e.expense_date >= v_from
      and e.expense_date <  v_to
  ),
  per_item as (
    select b.stock_id,
           b.non_stock_item_id,
           trim(min(b.name))                                            as bought_name,
           count(*)                                                     as purchases,
           sum(b.quantity)                                              as quantity,
           sum(b.total_cost)                                            as spend,
           min(b.price_per_unit)                                        as min_price,
           max(b.price_per_unit)                                        as max_price,
           (array_agg(b.price_per_unit order by b.expense_date, b.id))[1]      as first_price,
           (array_agg(b.price_per_unit order by b.expense_date desc, b.id desc))[1] as last_price,
           max(b.expense_date)                                          as last_bought
    from bought b
    group by b.stock_id,
             b.non_stock_item_id,
             case when b.stock_id is null and b.non_stock_item_id is null
                  then lower(trim(b.name)) end
  )
  select jsonb_build_object(
    'summary', (
      select jsonb_build_object(
        'spend',     coalesce(round(sum(total_cost)), 0),
        'purchases', count(*),
        -- Prefixed: a stock id and a non-stock id can be the same number.
        'items',     count(distinct coalesce('s' || stock_id,
                                             'n' || non_stock_item_id,
                                             lower(trim(name))))
      )
      from bought
    ),
    'items', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'stock_id',          pi.stock_id,
               'non_stock_item_id', pi.non_stock_item_id,
               'name',              coalesce(s.name, n.name, pi.bought_name),
               'unit',              coalesce(s.unit, n.unit),
               'purchases',         pi.purchases,
               'quantity',          pi.quantity,
               'spend',             round(pi.spend),
               'min_price',         pi.min_price,
               'max_price',         pi.max_price,
               'first_price',       pi.first_price,
               'last_price',        pi.last_price,
               'last_bought',       pi.last_bought
             ) order by pi.spend desc), '[]'::jsonb)
      from per_item pi
      left join stock s           on s.id = pi.stock_id
      left join non_stock_items n on n.id = pi.non_stock_item_id
    ),
    'daily', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'date',      d.day,
               'spend',     coalesce(x.spend, 0),
               'purchases', coalesce(x.purchases, 0)
             ) order by d.day), '[]'::jsonb)
      from (select generate_series(p_from::timestamp, p_to::timestamp, interval '1 day')::date as day) d
      left join (
        select local_at::date as day, round(sum(total_cost)) as spend, count(*) as purchases
        from bought group by 1
      ) x on x.day = d.day
    )
  )
  into v_result;

  return v_result;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.owner_sales_report(p_from date, p_to date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  if coalesce(public.app_role(), '') not in ('owner', 'superadmin') then
    raise exception 'Not authorised' using errcode = '42501';
  end if;

  return public.sales_report_data(p_from, p_to);
end;
$function$
;

CREATE OR REPLACE FUNCTION public.record_non_stock_purchase(p_item_id bigint, p_quantity numeric, p_price_per_unit integer, p_expense_date timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_item public.non_stock_items%rowtype;
  v_date timestamptz := coalesce(p_expense_date, now());
  v_id   bigint;
begin
  if coalesce(public.app_role(), '') not in ('admin', 'superadmin') then
    raise exception 'Not authorised' using errcode = '42501';
  end if;

  if p_quantity is null or p_quantity <= 0 then
    raise exception 'Jumlah harus lebih besar dari 0.' using errcode = '22023';
  end if;

  if p_price_per_unit is null or p_price_per_unit <= 0 then
    raise exception 'Harga harus lebih besar dari 0.' using errcode = '22023';
  end if;

  select * into v_item
  from non_stock_items
  where id = p_item_id
  for update;

  if not found or not v_item.is_active then
    raise exception 'Bahan non-stok tidak ditemukan.' using errcode = 'P0002';
  end if;

  insert into expenses (non_stock_item_id, name, quantity, price_per_unit, expense_date)
  values (v_item.id, v_item.name, p_quantity, p_price_per_unit, v_date)
  returning id into v_id;

  if v_item.last_purchase_date is null or v_date >= v_item.last_purchase_date then
    update non_stock_items
    set price_per_unit     = p_price_per_unit,
        last_purchase_date = v_date,
        updated_at         = now()
    where id = v_item.id;
  end if;

  return v_id;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.reopen_order_with_pin(p_order_id bigint, p_pin text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
declare
  v_actor    uuid := auth.uid();
  v_admin_id uuid;
  v_status   text;
  v_fails    integer;
  v_oldest   timestamptz;
  v_round    integer;
begin
  if v_actor is null or public.app_role() is null then
    raise exception 'Not authenticated' using errcode = '42501';
  end if;

  -- Counts the same failures the other PIN RPCs do, and is counted by them in
  -- turn — one PIN, one lockout, however it was attempted.
  select count(*), min(created_at) into v_fails, v_oldest
  from public.order_override_log
  where cashier_id = v_actor
    and action in ('cancel', 'delete', 'reopen')
    and not success
    and created_at > now() - interval '15 minutes';

  if v_fails >= 5 then
    insert into public.order_override_log (order_id, cashier_id, action, success)
    values (p_order_id, v_actor, 'reopen_blocked', false);

    return jsonb_build_object(
      'ok', false,
      'reason', 'locked_out',
      'retry_after_seconds',
        greatest(0, ceil(extract(epoch from (v_oldest + interval '15 minutes' - now())))::int)
    );
  end if;

  select status into v_status from public.orders where id = p_order_id;

  -- Checked before the PIN is looked at, and returned without an audit row,
  -- because this is not a failed attempt at anything — there is nothing here to
  -- approve. Counting it would let a cashier lock themselves out by tapping the
  -- wrong card.
  if v_status is null then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  -- A cancelled order is a different problem with a different answer, and
  -- reviving one would put a voided sale back into the revenue figures.
  if v_status <> 'paid' then
    return jsonb_build_object('ok', false, 'reason', 'not_paid');
  end if;

  select id into v_admin_id
  from public.profiles
  where role = 'superadmin'
    and pin_hash is not null
    and pin_hash = extensions.crypt(p_pin, pin_hash)
  limit 1;

  insert into public.order_override_log
    (order_id, cashier_id, admin_id, action, success)
  values
    (p_order_id, v_actor, v_admin_id, 'reopen', v_admin_id is not null);

  if v_admin_id is null then
    return jsonb_build_object(
      'ok', false,
      'reason', 'invalid_pin',
      'attempts_left', greatest(0, 5 - (v_fails + 1))
    );
  end if;

  perform set_config('app.pin_verified', 'true', true);

  update public.orders
  set status     = 'unpaid',
      reopen_seq = reopen_seq + 1
  where id = p_order_id
  returning reopen_seq into v_round;

  perform set_config('app.pin_verified', 'false', true);

  return jsonb_build_object('ok', true, 'reopen_seq', v_round);
end;
$function$
;

CREATE OR REPLACE FUNCTION public.stock_usage_report(p_from timestamp with time zone, p_to timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_items    jsonb;
  v_unmapped jsonb;
begin
  if coalesce(public.app_role(), '') <> 'superadmin' then
    raise exception 'not authorized' using errcode = '42501';
  end if;

  select coalesce(jsonb_agg(row_to_json(t)), '[]'::jsonb)
  into v_items
  from (
    select s.id             as stock_id,
           s.name           as stock_name,
           s.unit,
           sum(oi.quantity * mi.quantity)                      as quantity_used,
           s.price_per_unit,
           sum(oi.quantity * mi.quantity) * s.price_per_unit   as value_used
    from order_items oi
    join orders           o  on o.id = oi.order_id
    join menu_ingredients mi on mi.menu_id = oi.menu_id
    join stock            s  on s.id = mi.stock_id
    where oi.is_stock_deducted is true
      and o.created_at >= p_from
      and o.created_at <  p_to
    group by s.id, s.name, s.unit, s.price_per_unit
    order by 6 desc
  ) t;

  -- Lines the report cannot attribute to any stock item: custom off-menu items
  -- (no menu row) and menus costed manually (no ingredient rows).
  select jsonb_build_object(
           'custom_lines',  count(*) filter (where oi.menu_id is null),
           'recipeless_lines', count(*) filter (
             where oi.menu_id is not null
               and not exists (select 1 from menu_ingredients mi where mi.menu_id = oi.menu_id)
           )
         )
  into v_unmapped
  from order_items oi
  join orders o on o.id = oi.order_id
  where oi.is_stock_deducted is true
    and o.created_at >= p_from
    and o.created_at <  p_to;

  return jsonb_build_object('items', v_items, 'unmapped', v_unmapped);
end;
$function$
;

CREATE OR REPLACE FUNCTION public.toggle_menu_availability(p_menu_id bigint)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  if public.app_role() is null then
    raise exception 'not authorized' using errcode = '42501';
  end if;

  update menus set available = not available where id = p_menu_id;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.check_stock_for_order(p_items jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_item record;
  v_ingredient record;
  v_current_quantity numeric;
  v_shortages jsonb := '[]'::jsonb;
begin
  -- Staff only. auth.uid() is null for the SQL editor and for definer callers
  -- with no session, which keep working.
  if auth.uid() is not null and public.app_role() is null then
    raise exception 'Not authorised' using errcode = '42501';
  end if;

  for v_item in
    select (item->>'menu_id')::int as menu_id, (item->>'quantity')::int as quantity
    from jsonb_array_elements(p_items) as item
  loop
    for v_ingredient in
      select mi.stock_id, s.name as stock_name, mi.quantity * v_item.quantity as total_needed
      from menu_ingredients mi
      join stock s on s.id = mi.stock_id
      where mi.menu_id = v_item.menu_id
    loop
      select quantity into v_current_quantity
      from stock
      where id = v_ingredient.stock_id;

      if v_current_quantity < v_ingredient.total_needed then
        v_shortages := v_shortages || jsonb_build_object(
          'stock_id', v_ingredient.stock_id,
          'stock_name', v_ingredient.stock_name,
          'needed', v_ingredient.total_needed,
          'available', v_current_quantity
        );
      end if;
    end loop;
  end loop;

  return jsonb_build_object('shortages', v_shortages);
end;
$function$
;

CREATE OR REPLACE FUNCTION public.deduct_stock_for_order(p_order_id integer, p_force boolean DEFAULT false)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_item record;
  v_ingredient record;
  v_current_quantity numeric;
begin
  -- Staff only. auth.uid() is null for the SQL editor and for definer callers
  -- with no session, which keep working.
  if auth.uid() is not null and public.app_role() is null then
    raise exception 'Not authorised' using errcode = '42501';
  end if;

  for v_item in
    select oi.menu_id, (oi.quantity - oi.stock_deducted_qty) as pending
    from order_items oi
    where oi.order_id = p_order_id
      and oi.quantity > oi.stock_deducted_qty
  loop
    -- A custom off-menu line has a NULL menu_id and therefore no recipe, so
    -- this finds nothing and it consumes no stock. It is still brought up to
    -- date by the UPDATE below, because there is nothing left to take for it.
    for v_ingredient in
      select mi.stock_id, mi.quantity * v_item.pending as total_needed
      from menu_ingredients mi
      where mi.menu_id = v_item.menu_id
    loop
      select quantity into v_current_quantity
      from stock
      where id = v_ingredient.stock_id
      for update;

      if not p_force and v_current_quantity < v_ingredient.total_needed then
        raise exception 'Insufficient stock for stock_id %', v_ingredient.stock_id
          using errcode = 'P0001';
      end if;

      update stock
      set quantity = quantity - v_ingredient.total_needed,
          updated_at = now()
      where id = v_ingredient.stock_id;
    end loop;
  end loop;

  -- Only ever raised. A row whose stock_deducted_qty already exceeds its
  -- quantity is not in this set, so a reduced line keeps the larger, truer
  -- figure instead of having it written back down to what is currently ordered.
  update order_items
  set stock_deducted_qty = quantity
  where order_id = p_order_id
    and quantity > stock_deducted_qty;
end;
$function$
;

