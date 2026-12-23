-- Rule tests for the staff access gate (20261211100000), the Buka meja table
-- gate (20261211100100), the kitchen alarm setting (20261212100100), the
-- membership menu kept off the QR menu (20261212100200), closed-table orders
-- flagged for checking (20261212100300), partial serving (20261212100400),
-- the table's bill on the QR page (20261212100500), the 30-day two-step
-- re-check (20261212100800), an order moving to another table
-- (20261212100900), table areas with bulk add (20261212120000), the
-- kitchen system switch (20261219100000), the tables' order within an
-- area (20261219110000) and customer requests (20261223100000).
--
-- Run like members_test.sql: against a throwaway local Postgres holding every
-- migration, the Supabase stubs and the staff accounts from fixtures.sql. It
-- creates its own accounts, menus, tables and orders and leaves them behind;
-- never run it against a real database. Every check raises on failure, so
-- reaching the final "all security tests passed" notice is the pass condition.

\set ON_ERROR_STOP 1
reset role;

create or replace function s_ok(p_cond boolean, p_msg text) returns void
language plpgsql as $$
begin
  if p_cond is distinct from true then raise exception 'FAILED: %', p_msg; end if;
  raise notice 'ok: %', p_msg;
end $$;

create or replace function s_raises(p_sql text, p_msg text) returns void
language plpgsql as $$
begin
  begin
    execute p_sql;
  exception when others then
    raise notice 'ok: % (%)', p_msg, sqlerrm;
    return;
  end;
  raise exception 'FAILED: expected an error: %', p_msg;
end $$;

-- Act as a user: the JWT subject, its `aal` claim and, like GoTrue, an `amr`
-- list with the password sign-in and (at aal2) the TOTP check, p_totp_age ago.
create or replace function s_as(p_user uuid, p_aal text default 'aal1',
                                p_totp_age interval default interval '1 minute') returns void
language plpgsql as $$
declare
  v_now bigint := extract(epoch from now())::bigint;
  v_amr jsonb := jsonb_build_array(jsonb_build_object('method', 'password', 'timestamp', v_now - 3600));
begin
  if p_aal = 'aal2' then
    v_amr := v_amr || jsonb_build_object('method', 'totp',
                                         'timestamp', v_now - extract(epoch from p_totp_age)::bigint);
  end if;
  perform set_config('request.jwt.claim.sub', coalesce(p_user::text, ''), false);
  perform set_config('request.jwt.claims',
    case when p_user is null then ''
         else jsonb_build_object('sub', p_user, 'aal', p_aal, 'amr', v_amr)::text end, false);
end $$;

grant execute on function s_ok(boolean, text), s_raises(text, text) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Fixtures (as postgres)
-- ---------------------------------------------------------------------------

-- A brand-new account, through the real signup trigger.
insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000e1', 'baru@x');

-- A superadmin and an owner who will enrol in two-step, and a kitchen account.
set session_replication_role = replica;
insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000000e2', 'super2@x'),
  ('00000000-0000-0000-0000-0000000000e3', 'owner2@x'),
  ('00000000-0000-0000-0000-0000000000e4', 'dapur@x');
insert into profiles (id, role, name) values
  ('00000000-0000-0000-0000-0000000000e2', 'superadmin', 'Super 2FA'),
  ('00000000-0000-0000-0000-0000000000e3', 'owner', 'Owner 2FA'),
  ('00000000-0000-0000-0000-0000000000e4', 'kitchen', 'Dapur');
set session_replication_role = origin;

insert into menus (name, price, category, available, is_active) values ('S Kopi', 20000, 'Coffee', true, true);
insert into tables (label) values ('S Meja 1'), ('S Meja 2');

select s_ok((select role from profiles where id = '00000000-0000-0000-0000-0000000000e1') = 'pending',
  'a new account starts pending');
select s_ok((select column_default from information_schema.columns
             where table_name = 'profiles' and column_name = 'role') like '%pending%',
  'profiles.role defaults to pending');

-- ---------------------------------------------------------------------------
-- 1. A pending account gets nothing
-- ---------------------------------------------------------------------------

select s_as('00000000-0000-0000-0000-0000000000e1');
set role authenticated;

select s_ok(public.app_role() is null, 'pending: app_role is null');
select s_ok((select count(*) from profiles) = 1, 'pending: can read its own profile');
select s_ok((public.my_access() ->> 'role') = 'pending', 'pending: my_access names the role');
select s_ok((public.my_access() ->> 'effective_role') is null, 'pending: my_access has no effective role');
select s_ok((select count(*) from orders) = 0, 'pending: reads no orders');
select s_ok((select count(*) from menus) = 0, 'pending: reads no menus');
select s_ok((select count(*) from tables) = 0, 'pending: reads no tables');
select s_ok((select count(*) from member_settings) = 0, 'pending: reads no member settings');
select s_raises($$insert into orders (customer_name, seat, discount, is_dine_in) values ('x', 'x', 0, true)$$,
  'pending: cannot insert an order');
select s_raises($$select public.owner_sales_report(current_date, current_date)$$, 'pending: no owner report');
select s_raises($$select public.daily_sales_report(current_date)$$, 'pending: no daily report');
select s_raises($$select public.check_stock_for_order('[]'::jsonb)$$, 'pending: no stock check');
select s_raises($$select public.deduct_stock_for_order(1, false)$$, 'pending: no stock deduction');
select s_raises($$select public.toggle_menu_availability(1)$$, 'pending: cannot toggle a menu');
select s_raises($$select public.cancel_order_with_pin_v2(1, '123456')$$, 'pending: no PIN functions');
select s_raises($$select public.member_directory(null, null)$$, 'pending: no member directory');
select s_raises($$select public.staff_tables()$$, 'pending: no table list');
select s_raises($$select public.open_table((select 1::bigint))$$, 'pending: cannot open a table');

reset role;

-- ---------------------------------------------------------------------------
-- 2. Two-step verification, per account once enrolled
-- ---------------------------------------------------------------------------

-- Not enrolled yet: a password session is enough (the bootstrap, and the old APK).
select s_as('00000000-0000-0000-0000-0000000000e2', 'aal1');
set role authenticated;
select s_ok(public.app_role() = 'superadmin', 'no factor: aal1 superadmin has access');
select s_ok((select count(*) from stock) >= 0, 'no factor: aal1 superadmin reads stock');
reset role;

-- An unverified factor (enrolment started, code never confirmed) changes nothing.
insert into auth.mfa_factors (user_id, status) values ('00000000-0000-0000-0000-0000000000e2', 'unverified');
select s_as('00000000-0000-0000-0000-0000000000e2', 'aal1');
set role authenticated;
select s_ok(public.app_role() = 'superadmin', 'unverified factor: still aal1 access');
reset role;

-- Verified: aal1 is now locked out of everything.
insert into auth.mfa_factors (user_id, status) values ('00000000-0000-0000-0000-0000000000e2', 'verified');
insert into auth.mfa_factors (user_id, status) values ('00000000-0000-0000-0000-0000000000e3', 'verified');

select s_as('00000000-0000-0000-0000-0000000000e2', 'aal1');
set role authenticated;
select s_ok(public.app_role() is null, 'verified factor + aal1: no access');
select s_ok((public.my_access() ->> 'has_verified_factor')::boolean, 'my_access reports the factor');
select s_ok((public.my_access() ->> 'role') = 'superadmin', 'my_access still names the role');
select s_ok((select count(*) from orders) = 0, 'verified factor + aal1: reads no orders');
select s_ok((select count(*) from stock) = 0, 'verified factor + aal1: reads no stock');
select s_raises($$select public.correct_stock(1, 1, 1, 'x', null, null)$$, 'verified factor + aal1: no stock correction');
select s_raises($$select public.list_tables_with_tokens()$$, 'verified factor + aal1: no QR tokens');
select s_raises($$insert into stock (name, unit, quantity, price_per_unit) values ('x', 'g', 1, 1)$$,
  'verified factor + aal1: cannot insert stock');
reset role;

select s_as('00000000-0000-0000-0000-0000000000e3', 'aal1');
set role authenticated;
select s_raises($$select public.owner_sales_report(current_date, current_date)$$, 'owner + aal1: no owner report');
select s_raises($$select public.owner_member_report(current_date, current_date)$$, 'owner + aal1: no member report');
reset role;

-- After the code: aal2 works.
select s_as('00000000-0000-0000-0000-0000000000e2', 'aal2');
set role authenticated;
select s_ok(public.app_role() = 'superadmin', 'verified factor + aal2: superadmin');
select s_ok(public.list_tables_with_tokens() is not null, 'verified factor + aal2: reads QR tokens');
reset role;

select s_as('00000000-0000-0000-0000-0000000000e3', 'aal2');
set role authenticated;
select s_ok(public.owner_sales_report(current_date, current_date) is not null, 'owner + aal2: owner report');
reset role;

-- The code is asked again every two_step_recheck_days() (20261212100800).
select s_ok(public.two_step_recheck_days() = 30, 'two-step re-check is 30 days');

select s_as('00000000-0000-0000-0000-0000000000e2', 'aal2', interval '29 days 23 hours');
set role authenticated;
select s_ok(public.app_role() = 'superadmin', 'code entered 29 days ago: still in');
reset role;

select s_as('00000000-0000-0000-0000-0000000000e2', 'aal2', interval '31 days');
set role authenticated;
select s_ok(public.app_role() is null, 'code entered 31 days ago: no access');
select s_ok((select count(*) from orders) = 0, 'code entered 31 days ago: reads no orders');
select s_raises($$select public.list_tables_with_tokens()$$, 'code entered 31 days ago: no QR tokens');
reset role;

select s_as('00000000-0000-0000-0000-0000000000e3', 'aal2', interval '31 days');
set role authenticated;
select s_raises($$select public.owner_sales_report(current_date, current_date)$$, 'owner, code 31 days old: no owner report');
reset role;

-- aal2 with no second-factor time in amr (a malformed or foreign token): refused.
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000e2', false);
select set_config('request.jwt.claims', jsonb_build_object('sub', '00000000-0000-0000-0000-0000000000e2',
  'aal', 'aal2', 'amr', jsonb_build_array(jsonb_build_object('method', 'password', 'timestamp', 1)))::text, false);
set role authenticated;
select s_ok(public.app_role() is null, 'aal2 without a totp time: no access');
reset role;
select set_config('request.jwt.claims', jsonb_build_object('sub', '00000000-0000-0000-0000-0000000000e2',
  'aal', 'aal2', 'amr', 'not a list'::text)::text, false);
set role authenticated;
select s_ok(public.app_role() is null, 'aal2 with a malformed amr: no access, no error');
reset role;

-- No factor enrolled: the age doesn't matter (a cashier signed in long ago).
select s_as((select id from profiles where role = 'cashier' and name = 'Kasir'), 'aal1');
set role authenticated;
select s_ok(public.app_role() = 'cashier', 'no factor, old session: still in');
reset role;

-- An account without a factor is unaffected by any of this.
select s_as((select id from profiles where role = 'cashier' and name = 'Kasir'));
set role authenticated;
select s_ok(public.app_role() = 'cashier', 'cashier without a factor: unchanged');
select s_ok((select count(*) from menus) > 0, 'cashier reads menus');
reset role;

-- ---------------------------------------------------------------------------
-- 3. Buka meja
-- ---------------------------------------------------------------------------

create temporary table s_ctx as
select (select id from tables where label = 'S Meja 1') as t1,
       (select id from tables where label = 'S Meja 2') as t2,
       (select token from tables where label = 'S Meja 1') as tok1,
       (select id from menus where name = 'S Kopi') as kopi;
grant select on s_ctx to anon, authenticated;

-- QR open around the clock for the test.
update qr_settings set enabled = true, opens_at = '00:00', closes_at = '00:00';

-- A closed table: the menu says so, and an order still arrives, flagged for
-- the cashier to check (20261212100300).
select s_as(null);
set role anon;
select s_ok((public.qr_menu((select tok1 from s_ctx)) ->> 'table_open')::boolean = false, 'closed table: qr_menu says closed');
select s_ok((public.submit_table_order((select tok1 from s_ctx),
  jsonb_build_array(jsonb_build_object('menu_id', (select kopi from s_ctx), 'quantity', 1)), 'A') ->> 'table_was_open')::boolean = false,
  'closed table: submit accepted, flagged table_was_open = false');
reset role;
select s_ok((select status = 'pending' and not table_was_open from table_requests
             where id = (select max(id) from table_requests where table_id = (select t1 from s_ctx))),
  'closed table: the request waits in the queue, flagged');
set role anon;
select s_raises($$select public.open_table((select t1 from s_ctx))$$, 'anon cannot open a table');
reset role;

-- Kitchen and owner cannot open tables.
select s_as('00000000-0000-0000-0000-0000000000e4');
set role authenticated;
select s_raises($$select public.open_table((select t1 from s_ctx))$$, 'kitchen cannot open a table');
reset role;

-- The cashier opens it.
select s_as((select id from profiles where role = 'cashier' and name = 'Kasir'));
set role authenticated;
select s_ok((public.open_table((select t1 from s_ctx)) ->> 'ok')::boolean, 'cashier opens table 1');
select s_ok((select (x ->> 'open_reason') from jsonb_array_elements(public.staff_tables()) x
             where (x ->> 'id')::bigint = (select t1 from s_ctx)) = 'opened', 'staff_tables: opened');
reset role;

select s_as(null);
set role anon;
select s_ok((public.qr_menu((select tok1 from s_ctx)) ->> 'table_open')::boolean, 'open table: qr_menu says open');
select s_ok((public.submit_table_order((select tok1 from s_ctx),
  jsonb_build_array(jsonb_build_object('menu_id', (select kopi from s_ctx), 'quantity', 1)), 'A') ->> 'table_was_open')::boolean,
  'open table: submit accepted, not flagged');
reset role;

-- Accepting makes an unpaid order on the table, which keeps it open after the
-- 30 minutes of Buka meja run out.
select s_as((select id from profiles where role = 'cashier' and name = 'Kasir'));
set role authenticated;
select s_ok((public.accept_table_request(
  (select max(id) from table_requests where table_id = (select t1 from s_ctx)), null, true) ->> 'ok')::boolean,
  'cashier accepts the request');
reset role;

update tables set opened_at = now() - interval '2 hours' where id = (select t1 from s_ctx);
select s_ok(public.table_open_reason((select t1 from s_ctx)) = 'order', 'unpaid order keeps the table open');

-- Buka meja alone expires after 30 minutes.
update tables set opened_at = now() - interval '31 minutes' where id = (select t2 from s_ctx);
select s_ok(public.table_open_reason((select t2 from s_ctx)) is null, 'Buka meja expires after 30 minutes');
update tables set opened_at = now() - interval '29 minutes' where id = (select t2 from s_ctx);
select s_ok(public.table_open_reason((select t2 from s_ctx)) = 'opened', 'Buka meja lasts 30 minutes');
update tables set opened_at = null where id = (select t2 from s_ctx);

-- Paying the last unpaid order closes the table at once (20261212100600);
-- with a second order still unpaid it stays open.
insert into orders (customer_name, seat, discount, is_dine_in, table_id)
values ('S Second', 'S Meja 1', 0, true, (select t1 from s_ctx));
select set_config('app.pin_verified', 'true', false);
update orders set status = 'paid'
where table_id = (select t1 from s_ctx) and status = 'unpaid' and customer_name <> 'S Second';
select set_config('app.pin_verified', '', false);
select s_ok(public.table_open_reason((select t1 from s_ctx)) = 'order', 'one of two paid: still open');

update tables set opened_at = now() where id = (select t1 from s_ctx);
select set_config('app.pin_verified', 'true', false);
update orders set status = 'paid' where customer_name = 'S Second';
select set_config('app.pin_verified', '', false);
select s_ok(public.table_open_reason((select t1 from s_ctx)) is null, 'last one paid: closed at once, Buka meja too');
select s_ok((select closed_at is not null and opened_at is null from tables where id = (select t1 from s_ctx)),
  'closed the way Tutup meja closes');

-- Tutup meja beats an unpaid order made before it.
select s_as((select id from profiles where role = 'cashier' and name = 'Kasir'));
set role authenticated;
select public.open_table((select t1 from s_ctx));
reset role;

insert into orders (customer_name, seat, discount, is_dine_in, table_id)
values ('S', 'S Meja 1', 0, true, (select t1 from s_ctx));

select s_as((select id from profiles where role = 'cashier' and name = 'Kasir'));
set role authenticated;
select s_ok((public.close_table((select t1 from s_ctx)) ->> 'ok')::boolean, 'cashier closes table 1');
reset role;
select s_ok(public.table_open_reason((select t1 from s_ctx)) is null, 'Tutup meja closes despite an unpaid order');

select s_as(null);
set role anon;
select s_ok((public.submit_table_order((select tok1 from s_ctx),
  jsonb_build_array(jsonb_build_object('menu_id', (select kopi from s_ctx), 'quantity', 1)), 'A') ->> 'table_was_open')::boolean = false,
  'after Tutup meja: submit flagged for checking');
reset role;

-- Moving an order: to table 2, which opens it; a paid order cannot move.
select s_as((select id from profiles where role = 'cashier' and name = 'Kasir'));
set role authenticated;
select s_ok((public.set_order_table(
  (select max(id) from orders where table_id = (select t1 from s_ctx) and status = 'unpaid'),
  (select t2 from s_ctx)) ->> 'seat') = 'S Meja 2', 'order moved to table 2, seat renamed');
select s_ok(((public.set_order_table(
  (select max(id) from orders where table_id = (select t1 from s_ctx) and status = 'paid'),
  (select t2 from s_ctx))) ->> 'reason') = 'order_not_open', 'a paid order cannot move');
reset role;
select s_ok(public.table_open_reason((select t2 from s_ctx)) = 'order', 'table 2 open through the moved order');

-- Kitchen cannot move orders; pending cannot either.
select s_as('00000000-0000-0000-0000-0000000000e4');
set role authenticated;
select s_raises($$select public.set_order_table(1, null)$$, 'kitchen cannot move orders');
reset role;

-- table_open_reason is internal.
select s_as((select id from profiles where role = 'cashier' and name = 'Kasir'));
set role authenticated;
select s_raises($$select public.table_open_reason(1)$$, 'table_open_reason is not callable by clients');
reset role;

-- ---------------------------------------------------------------------------
-- 4. The write backstop
-- ---------------------------------------------------------------------------

-- A definer function writing for a locked-out session is still refused by
-- reject_owner_writes, even though RLS does not apply to it.
select s_as('00000000-0000-0000-0000-0000000000e2', 'aal1');
set role authenticated;
select s_raises($$select public.accept_table_request(1, null, true)$$, 'aal1 superadmin cannot accept requests');
reset role;

-- The SQL editor (no session) still writes.
select s_as(null);
update tables set label = label where id = (select t1 from s_ctx);
select s_ok(true, 'no session: writes still allowed');

-- ---------------------------------------------------------------------------
-- 5. Kitchen alarm setting
-- ---------------------------------------------------------------------------

select s_ok((select alarm_enabled and weekday_minutes = 20 and weekend_minutes = 20 from kitchen_settings),
  'kitchen alarm starts on, 20 / 20');

-- Staff read it; a pending account does not.
select s_as('00000000-0000-0000-0000-0000000000e4');
set role authenticated;
select s_ok((select count(*) from kitchen_settings) = 1, 'kitchen reads the alarm setting');
select s_raises($$select public.update_kitchen_settings(false, null, null)$$, 'kitchen cannot change the alarm');
reset role;

select s_as('00000000-0000-0000-0000-0000000000e1');
set role authenticated;
select s_ok((select count(*) from kitchen_settings) = 0, 'pending cannot read the alarm setting');
reset role;

select s_as((select id from profiles where role = 'cashier' and name = 'Kasir'));
set role authenticated;
select s_raises($$select public.update_kitchen_settings(false, null, null)$$, 'cashier cannot change the alarm');
select s_raises($$update kitchen_settings set alarm_enabled = false$$, 'cashier cannot write the table directly');
reset role;

select s_as((select id from profiles where role = 'admin' and name = 'Admin'));
set role authenticated;
select s_raises($$select public.update_kitchen_settings(false, null, null)$$, 'admin cannot change the alarm');
reset role;

select s_as((select id from profiles where role = 'superadmin' and name = 'Super'));
set role authenticated;
select public.update_kitchen_settings(null, 20, 25);
select s_ok((select alarm_enabled and weekday_minutes = 20 and weekend_minutes = 25 from kitchen_settings),
  'superadmin sets weekend to 25, leaves the rest');
select public.update_kitchen_settings(false, null, null);
select s_ok((select not alarm_enabled from kitchen_settings), 'superadmin turns the alarm off');
select s_raises($$select public.update_kitchen_settings(null, 2, null)$$, 'minutes below 5 are refused');
reset role;
select s_as(null);
set role anon;
select s_raises($$select public.update_kitchen_settings(true, null, null)$$, 'anon cannot call it');
reset role;

-- The kitchen system switch (20261219100000): superadmin only.
select s_ok((select kitchen_enabled from kitchen_settings), 'kitchen system starts on');
select s_as('00000000-0000-0000-0000-0000000000e4');
set role authenticated;
select s_raises($$select public.set_kitchen_enabled(false)$$, 'kitchen cannot turn the kitchen system off');
select s_raises($$select public.kitchen_enabled()$$, 'kitchen_enabled() is not callable by staff');
reset role;
select s_as((select id from profiles where role = 'cashier' and name = 'Kasir'));
set role authenticated;
select s_raises($$select public.set_kitchen_enabled(false)$$, 'cashier cannot turn the kitchen system off');
select s_raises($$update kitchen_settings set kitchen_enabled = false$$, 'cashier cannot write kitchen_enabled directly');
reset role;
select s_as((select id from profiles where role = 'admin' and name = 'Admin'));
set role authenticated;
select s_raises($$select public.set_kitchen_enabled(false)$$, 'admin cannot turn the kitchen system off');
reset role;
select s_as('00000000-0000-0000-0000-0000000000e1');
set role authenticated;
select s_raises($$select public.set_kitchen_enabled(false)$$, 'pending cannot turn the kitchen system off');
reset role;
select s_as(null);
set role anon;
select s_raises($$select public.set_kitchen_enabled(false)$$, 'anon cannot turn the kitchen system off');
select s_raises($$select public.kitchen_enabled()$$, 'anon cannot read kitchen_enabled()');
reset role;
select s_ok((select kitchen_enabled from kitchen_settings), 'kitchen system still on after the refusals');
select s_as((select id from profiles where role = 'superadmin' and name = 'Super'));
set role authenticated;
select public.set_kitchen_enabled(false);
select s_ok((select not kitchen_enabled and not alarm_enabled from kitchen_settings), 'superadmin turns the kitchen system off');
select s_raises($$select public.set_kitchen_enabled(null)$$, 'on or off is required');
select public.set_kitchen_enabled(true);
select s_ok((select kitchen_enabled from kitchen_settings), 'superadmin turns it back on');
reset role;

-- ---------------------------------------------------------------------------
-- 6. The membership menu is never ordered from a table
-- ---------------------------------------------------------------------------

insert into menus (name, price, category, available, is_active) values ('S Member Baru', 50000, 'Lain Lain', true, true);
update member_settings set membership_menu_id = (select id from menus where name = 'S Member Baru');
create temporary table s_member as select id from menus where name = 'S Member Baru';
grant select on s_member to anon, authenticated;

-- Clear the queue so the per-table pending limit does not answer first.
update table_requests set status = 'expired' where status = 'pending';

select s_as((select id from profiles where role = 'cashier' and name = 'Kasir'));
set role authenticated;
select public.open_table((select t1 from s_ctx));
reset role;

select s_as(null);
set role anon;
select s_ok(not exists (
  select 1 from jsonb_array_elements(public.qr_menu((select tok1 from s_ctx)) -> 'menu') m
  where m ->> 'name' = 'S Member Baru'), 'qr_menu leaves the membership out');
select s_ok(exists (
  select 1 from jsonb_array_elements(public.qr_menu((select tok1 from s_ctx)) -> 'menu') m
  where m ->> 'name' = 'S Kopi'), 'qr_menu still lists other menus');
select s_ok((public.submit_table_order((select tok1 from s_ctx),
  jsonb_build_array(jsonb_build_object('menu_id', (select id from s_member), 'quantity', 1)), 'A')
  ->> 'reason') = 'unavailable', 'ordering the membership from a table is refused');
select s_raises($$select public.is_membership_menu(1)$$, 'is_membership_menu is not callable by clients');
reset role;

-- ---------------------------------------------------------------------------
-- 7. Serving part of a line
-- ---------------------------------------------------------------------------

-- An order with 2x Kopi printed, as two rows (one carved for a second payer)
-- plus a 1x row of the same dish in a later round.
insert into orders (customer_name, seat, discount, is_dine_in) values ('S Partial', 'S', 0, true);
create temporary table s_part as select (select max(id) from orders where customer_name = 'S Partial') as oid;
grant select on s_part to anon, authenticated;
insert into order_items (order_id, menu_id, name, price, quantity, print_batch, customer_num, is_sent)
select (select oid from s_part), (select kopi from s_ctx), 'S Kopi', 20000, 1, 1, n, true from (values (1), (2)) v(n);
insert into order_items (order_id, menu_id, name, price, quantity, print_batch, customer_num, is_sent)
values ((select oid from s_part), (select kopi from s_ctx), 'S Kopi', 20000, 1, 2, 1, false);
create temporary table s_rows as
  select array_agg(id order by id) filter (where print_batch = 1) as r1,
         array_agg(id order by id) filter (where print_batch = 2) as r2
  from order_items where order_id = (select oid from s_part);
grant select on s_rows to anon, authenticated;

select s_as('00000000-0000-0000-0000-0000000000e4');
set role authenticated;
select s_ok((public.set_line_served_units((select oid from s_part), array[(select r1[1] from s_rows)], 1) ->> 'total')::int = 2,
  'kitchen serves 1 of the 2 (the line spans both rows)');
reset role;
select s_ok((select sum(served_qty) = 1 and count(*) filter (where served_at is not null) = 1
             from order_items where id = any ((select r1 from s_rows)::bigint[])), 'one unit out, its row served, the other not');

select s_as('00000000-0000-0000-0000-0000000000e4');
set role authenticated;
select public.set_line_served_units((select oid from s_part), array[(select r1[2] from s_rows)], 2);
reset role;
select s_ok((select bool_and(served_at is not null and served_qty = quantity)
             from order_items where id = any ((select r1 from s_rows)::bigint[])), 'then both');

select s_as('00000000-0000-0000-0000-0000000000e4');
set role authenticated;
select public.mark_items_served((select oid from s_part), (select r1 from s_rows), false);
reset role;
select s_ok((select bool_and(served_at is null and served_qty = 0)
             from order_items where id = any ((select r1 from s_rows)::bigint[])), 'undo clears the count too');

select s_as('00000000-0000-0000-0000-0000000000e4');
set role authenticated;
select s_ok((public.set_line_served_units((select oid from s_part), (select r1 from s_rows), 3) ->> 'reason') = 'invalid_units',
  'cannot serve more than were ordered');
select s_ok((public.set_line_served_units((select oid from s_part), (select r2 from s_rows), 1) ->> 'reason') = 'not_sent',
  'an unprinted round cannot be served');
select s_raises($$update order_items set served_qty = 1 where id = (select r1[1] from s_rows)$$,
  'kitchen cannot write served_qty directly');
reset role;

-- Nobody else changes served_qty: a cashier's direct write is ignored.
select s_as((select id from profiles where role = 'cashier' and name = 'Kasir'));
set role authenticated;
update order_items set served_qty = 1 where id = (select r1[1] from s_rows);
reset role;
select s_ok((select served_qty = 0 from order_items where id = (select r1[1] from s_rows)),
  'a direct write to served_qty is ignored');

select s_as(null);
set role anon;
select s_raises($$select public.set_line_served_units(1, array[1::bigint], 1)$$, 'anon cannot serve');
reset role;

-- ---------------------------------------------------------------------------
-- 8. The table's bill on the QR page
-- ---------------------------------------------------------------------------

insert into tables (label) values ('S Meja 3');
create temporary table s_t3 as
  select id, token from tables where label = 'S Meja 3';
grant select on s_t3 to anon, authenticated;

-- Closed: nothing but the label.
select s_as(null);
set role anon;
select s_ok((public.table_bill((select token from s_t3)) ->> 'open')::boolean = false
            and public.table_bill((select token from s_t3)) -> 'orders' is null,
  'closed table: table_bill shows no orders');
select s_ok((public.table_bill('nope') ->> 'reason') = 'invalid_table', 'unknown token: invalid_table');
reset role;

-- An earlier group, paid 5 minutes ago, before this group's Buka meja.
insert into orders (customer_name, seat, discount, tax, is_dine_in, table_id)
values ('S Earlier', 'S Meja 3', 0, 10, true, (select id from s_t3));
insert into order_items (order_id, menu_id, name, price, quantity, print_batch, is_sent)
values ((select max(id) from orders where customer_name = 'S Earlier'), (select kopi from s_ctx), 'S Kopi', 20000, 1, 1, true);
select set_config('app.pin_verified', 'true', false);
update orders set status = 'paid' where customer_name = 'S Earlier';
select set_config('app.pin_verified', '', false);
set session_replication_role = replica;
update orders set paid_at = now() - interval '5 minutes' where customer_name = 'S Earlier';
set session_replication_role = origin;

select s_as((select id from profiles where role = 'cashier' and name = 'Kasir'));
set role authenticated;
select public.open_table((select id from s_t3));
reset role;

-- This group: 2x Kopi printed with one out, 1x Kopi not yet printed, taken
-- at the till straight onto the table.
insert into orders (customer_name, seat, discount, tax, is_dine_in, table_id)
values ('S Group', 'S Meja 3', 0, 10, true, (select id from s_t3));
insert into order_items (order_id, menu_id, name, price, quantity, print_batch, is_sent)
values ((select max(id) from orders where customer_name = 'S Group'), (select kopi from s_ctx), 'S Kopi', 20000, 2, 1, true),
       ((select max(id) from orders where customer_name = 'S Group'), (select kopi from s_ctx), 'S Kopi', 20000, 1, 2, false);
select s_as('00000000-0000-0000-0000-0000000000e4');
set role authenticated;
select public.set_line_served_units((select max(id) from orders where customer_name = 'S Group'),
  array[(select min(id) from order_items where order_id = (select max(id) from orders where customer_name = 'S Group'))], 1);
reset role;

select s_as(null);
set role anon;
create temporary table s_bill as select public.table_bill((select token from s_t3)) as b;
select s_ok(jsonb_array_length((select b -> 'orders' from s_bill)) = 1, 'open table: only this visit''s order');
select s_ok((select b -> 'orders' -> 0 ->> 'customer_name' from s_bill) = 'S Group', 'the earlier group''s bill is not shown');
select s_ok((select (b -> 'orders' -> 0 ->> 'total')::int from s_bill) = 66000, 'total is 3 x 20000 + 10% tax');
select s_ok((select (b -> 'orders' -> 0 -> 'lines' -> 0 ->> 'served_qty')::int from s_bill) = 1
            and (select b -> 'orders' -> 0 -> 'lines' -> 0 ->> 'state' from s_bill) = 'cooking',
  'printed line: 1 of 2 out, still cooking');
select s_ok((select b -> 'orders' -> 0 -> 'lines' -> 1 ->> 'state' from s_bill) = 'waiting', 'unprinted line: waiting');
select s_ok(not ((select b::text from s_bill) ~* 'method|member|served_by|cash'), 'no payment method, member or staff in it');
reset role;

-- Kitchen system off: the same bill says 'received' for every line, never
-- "cooking" or how many are out, and has no new field.
update kitchen_settings set kitchen_enabled = false where id;
select s_as(null);
set role anon;
create temporary table s_bill_off as select public.table_bill((select token from s_t3)) as b;
select s_ok((select bool_and(l ->> 'state' = 'received' and (l ->> 'served_qty')::int = 0)
             from s_bill_off, jsonb_array_elements(b -> 'orders' -> 0 -> 'lines') l),
  'kitchen off: every bill line is received, nothing served');
select s_ok((select (b -> 'orders' -> 0 ->> 'total')::int from s_bill_off) = 66000, 'kitchen off: the total is unchanged');
select s_ok((select array(select jsonb_object_keys(b -> 'orders' -> 0 -> 'lines' -> 0)) from s_bill_off)
            = (select array(select jsonb_object_keys(b -> 'orders' -> 0 -> 'lines' -> 0)) from s_bill),
  'kitchen off: no extra field on a line');
select s_ok(not ((select b::text from s_bill_off) ~* 'kitchen_enabled'), 'kitchen off: the setting itself is not exposed');
reset role;
update kitchen_settings set kitchen_enabled = true where id;

-- The group pays: the table closes and the bill is gone for whoever scans next.
select set_config('app.pin_verified', 'true', false);
update orders set status = 'paid' where customer_name = 'S Group';
select set_config('app.pin_verified', '', false);
select s_as(null);
set role anon;
select s_ok((public.table_bill((select token from s_t3)) ->> 'open')::boolean = false
            and public.table_bill((select token from s_t3)) -> 'orders' is null,
  'after paying in full: no bill for the next group');
reset role;

-- ---------------------------------------------------------------------------
-- 9. An order moves to another table
-- ---------------------------------------------------------------------------

insert into tables (label) values ('S Meja 4'), ('S Meja 5'), ('S Meja 6');
create temporary table s_mv as
  select (select id from tables where label = 'S Meja 4') t4, (select token from tables where label = 'S Meja 4') tok4,
         (select id from tables where label = 'S Meja 5') t5, (select token from tables where label = 'S Meja 5') tok5,
         (select id from tables where label = 'S Meja 6') t6,
         null::uuid req, null::bigint ord;
grant select, update on s_mv to anon, authenticated;

-- Meja 5's previous group paid 10 minutes ago and the table closed.
insert into orders (customer_name, seat, discount, tax, is_dine_in, table_id)
values ('S Sebelumnya', 'S Meja 5', 0, 10, true, (select t5 from s_mv));
select set_config('app.pin_verified', 'true', false);
update orders set status = 'paid' where customer_name = 'S Sebelumnya';
select set_config('app.pin_verified', '', false);
set session_replication_role = replica;
update orders set paid_at = now() - interval '10 minutes' where customer_name = 'S Sebelumnya';
set session_replication_role = origin;
select s_ok(public.table_open_reason((select t5 from s_mv)) is null, 'move: Meja 5 starts closed');

-- A group at Meja 4 orders by QR; the cashier accepts.
select s_as((select id from profiles where role = 'cashier' and name = 'Kasir'));
set role authenticated;
select public.open_table((select t4 from s_mv));
reset role;
select s_as(null);
set role anon;
update s_mv set req = (public.submit_table_order((select tok4 from s_mv),
  jsonb_build_array(jsonb_build_object('menu_id', (select kopi from s_ctx), 'quantity', 1)), 'S Pindah') ->> 'request_id')::uuid;
reset role;
select s_as((select id from profiles where role = 'cashier' and name = 'Kasir'));
set role authenticated;
update s_mv set ord = (public.accept_table_request(
  (select id from table_requests where public_id = (select req from s_mv)), null, true) ->> 'order_id')::bigint;
reset role;
select s_ok((select ord from s_mv) is not null, 'move: the request became an order');

select s_as(null);
set role anon;
select s_ok((public.table_request_status((select tok4 from s_mv), (select req from s_mv)) ->> 'moved')::boolean = false,
  'move: not moved yet');
reset role;

-- Kitchen system off: the accepted request's line reads 'received' instead
-- of 'waiting' / 'cooking'; back on, it is the kitchen's state again.
update kitchen_settings set kitchen_enabled = false where id;
select s_as(null);
set role anon;
select s_ok((public.table_request_status((select tok4 from s_mv), (select req from s_mv)) -> 'items' -> 0 ->> 'kitchen') = 'received',
  'kitchen off: request line is received');
reset role;
update kitchen_settings set kitchen_enabled = true where id;
select s_as(null);
set role anon;
select s_ok((public.table_request_status((select tok4 from s_mv), (select req from s_mv)) -> 'items' -> 0 ->> 'kitchen') = 'waiting',
  'kitchen on: request line is waiting again');
reset role;

-- The cashier moves it to Meja 5: Meja 4 closes, Meja 5 opens.
select s_as((select id from profiles where role = 'cashier' and name = 'Kasir'));
set role authenticated;
select s_ok((public.set_order_table((select ord from s_mv), (select t5 from s_mv)) ->> 'ok')::boolean, 'move: Meja 4 -> Meja 5');
reset role;
select s_ok(public.table_open_reason((select t4 from s_mv)) is null, 'move: the only order left, old table closed');
select s_ok((select closed_at is not null and opened_at is null from tables where id = (select t4 from s_mv)),
  'move: old table closed like Tutup meja (Buka meja cleared)');
select s_ok(public.table_open_reason((select t5 from s_mv)) = 'order', 'move: new table open');
select s_as(null);
set role anon;
select s_ok(jsonb_array_length(public.table_bill((select tok5 from s_mv)) -> 'orders') = 1
            and public.table_bill((select tok5 from s_mv)) -> 'orders' -> 0 ->> 'customer_name' = 'S Pindah',
  'move: new table''s bill has the moved order, not the previous group''s');
reset role;

-- The phone still on Meja 4's page learns where it went, and nothing more.
select s_as(null);
set role anon;
create temporary table s_mvst as
  select public.table_request_status((select tok4 from s_mv), (select req from s_mv)) as r;
select s_ok((select (r ->> 'moved')::boolean from s_mvst), 'move: old page told the order moved');
select s_ok((select r ->> 'moved_to_label' from s_mvst) = 'S Meja 5', 'move: with the new table''s label');
select s_ok(position((select tok5 from s_mv) in (select r::text from s_mvst)) = 0, 'move: never the new table''s token');
select s_ok((public.table_bill((select tok4 from s_mv)) ->> 'open')::boolean = false
            and public.table_bill((select tok4 from s_mv)) -> 'orders' is null,
  'move: old table''s bill shows nothing');
reset role;

-- Moved back: Meja 4 opens again, Meja 5 closes, the notice goes away.
select s_as((select id from profiles where role = 'cashier' and name = 'Kasir'));
set role authenticated;
select public.set_order_table((select ord from s_mv), (select t4 from s_mv));
reset role;
select s_ok(public.table_open_reason((select t4 from s_mv)) = 'order'
            and public.table_open_reason((select t5 from s_mv)) is null, 'moved back: Meja 4 open, Meja 5 closed');
select s_as(null);
set role anon;
select s_ok((public.table_request_status((select tok4 from s_mv), (select req from s_mv)) ->> 'moved')::boolean = false,
  'moved back: notice gone');
reset role;

-- Two orders at Meja 4, one moves: Meja 4 stays open for the other.
insert into orders (customer_name, seat, discount, tax, is_dine_in, table_id)
values ('S Tetap', 'S Meja 4', 0, 10, true, (select t4 from s_mv));
select s_as((select id from profiles where role = 'cashier' and name = 'Kasir'));
set role authenticated;
select public.set_order_table((select ord from s_mv), (select t5 from s_mv));
reset role;
select s_ok(public.table_open_reason((select t4 from s_mv)) = 'order', 'move one of two: old table stays open');

-- Gabung meja: Meja 6's only order merged into the one at Meja 5.
insert into orders (customer_name, seat, discount, tax, is_dine_in, table_id)
values ('S Gabung', 'S Meja 6', 0, 10, true, (select t6 from s_mv));
select s_as((select id from profiles where role = 'cashier' and name = 'Kasir'));
set role authenticated;
select public.open_table((select t6 from s_mv));
select s_ok((public.merge_orders((select max(id) from orders where customer_name = 'S Gabung'), (select ord from s_mv)) ->> 'ok')::boolean,
  'merge: Meja 6 into Meja 5');
reset role;
select s_ok(public.table_open_reason((select t6 from s_mv)) is null, 'merge: the source''s table closes');
select s_ok(public.table_open_reason((select t5 from s_mv)) = 'order', 'merge: the target''s table stays open');

-- Merging two orders on the same table leaves it open.
insert into orders (customer_name, seat, discount, tax, is_dine_in, table_id)
values ('S Satu Meja', 'S Meja 4', 0, 10, true, (select t4 from s_mv));
select s_as((select id from profiles where role = 'cashier' and name = 'Kasir'));
set role authenticated;
select public.merge_orders((select max(id) from orders where customer_name = 'S Satu Meja'),
                           (select max(id) from orders where customer_name = 'S Tetap'));
reset role;
select s_ok(public.table_open_reason((select t4 from s_mv)) = 'order', 'merge on the same table: stays open');

-- Taking the order off tables altogether (Bawa pulang) closes Meja 5 too.
select s_as((select id from profiles where role = 'cashier' and name = 'Kasir'));
set role authenticated;
select public.set_order_table((select ord from s_mv), null);
reset role;
select s_ok(public.table_open_reason((select t5 from s_mv)) is null, 'unlinked from its table: the table closes');
select s_as(null);
set role anon;
select s_ok((public.table_request_status((select tok4 from s_mv), (select req from s_mv)) ->> 'moved')::boolean
            and public.table_request_status((select tok4 from s_mv), (select req from s_mv)) ->> 'moved_to_label' is null,
  'unlinked: old page told it moved, no label');
reset role;

-- ---------------------------------------------------------------------------
-- 10. Table areas and bulk add (20261212120000)
-- ---------------------------------------------------------------------------

-- Only a superadmin manages areas. Pending, kitchen, cashier, admin and owner
-- are all refused, and nobody writes table_areas directly.
select s_as('00000000-0000-0000-0000-0000000000e1');
set role authenticated;
select s_ok((select count(*) from table_areas) = 0, 'pending: reads no areas');
select s_raises($$select public.create_table_area('S Area X')$$, 'pending: cannot add an area');
reset role;

select s_as(null);
set role anon;
select s_raises($$select public.create_table_area('S Area X')$$, 'anon: cannot add an area');
select s_raises($$select public.bulk_create_tables(null, 'S X-', 1, 2, 2)$$, 'anon: cannot bulk add');
select s_raises($$select count(*) from table_areas$$, 'anon: cannot read areas');
reset role;

select s_as('00000000-0000-0000-0000-0000000000e4');
set role authenticated;
select s_raises($$select public.create_table_area('S Area X')$$, 'kitchen: cannot add an area');
reset role;

select s_as('00000000-0000-0000-0000-0000000000e3', 'aal2');
set role authenticated;
select s_raises($$select public.create_table_area('S Area X')$$, 'owner: cannot add an area');
select s_raises($$select public.bulk_create_tables(null, 'S X-', 1, 2, 2)$$, 'owner: cannot bulk add');
reset role;

select s_as('00000000-0000-0000-0000-00000000000d');
set role authenticated;
select s_raises($$select public.create_table_area('S Area X')$$, 'admin: cannot add an area');
select s_raises($$select public.bulk_create_tables(null, 'S X-', 1, 2, 2)$$, 'admin: cannot bulk add');
reset role;

select s_as((select id from profiles where role = 'cashier' and name = 'Kasir'));
set role authenticated;
select s_raises($$select public.create_table_area('S Area X')$$, 'cashier: cannot add an area');
select s_raises($$select public.bulk_create_tables(null, 'S X-', 1, 2, 2)$$, 'cashier: cannot bulk add');
select s_raises($$select public.create_table('S X-1', null)$$, 'cashier: cannot add a table');
select s_raises($$select public.set_table_area((select t1 from s_ctx), null)$$, 'cashier: cannot move a table between areas');
select s_raises($$insert into table_areas (name) values ('S Area X')$$, 'cashier: cannot insert an area directly');
select s_raises($$update tables set area_id = null$$, 'cashier: cannot write tables directly');
reset role;
select s_ok(not exists (select 1 from table_areas where name = 'S Area X'), 'refused callers added no area');
select s_ok(not exists (select 1 from tables where label like 'S X-%'), 'refused callers added no table');

-- The superadmin sets up two areas and fills one.
select s_as('00000000-0000-0000-0000-00000000000a');
set role authenticated;
select public.create_table_area('S Area Jurang');
select public.create_table_area('S Deck Atas');
select s_raises($$select public.create_table_area(' s area jurang ')$$, 'area names are unique, any case');
select s_raises($$select public.create_table_area('   ')$$, 'area name is required');
reset role;

create temporary table s_ar as
  select (select id from table_areas where name = 'S Area Jurang') jurang,
         (select id from table_areas where name = 'S Deck Atas') deck,
         null::jsonb first_bulk, null::jsonb second_bulk;
grant select, update on s_ar to anon, authenticated;
select s_ok((select sort_order from table_areas where id = (select jurang from s_ar))
            < (select sort_order from table_areas where id = (select deck from s_ar)), 'a new area goes last');

select s_as('00000000-0000-0000-0000-00000000000a');
set role authenticated;
update s_ar set first_bulk = public.bulk_create_tables((select jurang from s_ar), 'S J3-', 1, 5, 2);
reset role;
select s_ok((select first_bulk -> 'created' from s_ar)
            = '["S J3-01", "S J3-02", "S J3-03", "S J3-04", "S J3-05"]'::jsonb, 'bulk add: J3-01 .. J3-05, zero-padded');
select s_ok((select count(*) from tables where label like 'S J3-%' and area_id = (select jurang from s_ar)) = 5,
  'bulk add: all five in the area');

-- Again, wider, with one label already there in another case: only the new ones.
insert into tables (label) values ('s j3-07');
select s_as('00000000-0000-0000-0000-00000000000a');
set role authenticated;
update s_ar set second_bulk = public.bulk_create_tables((select jurang from s_ar), 'S J3-', 0, 7, 2);
reset role;
select s_ok((select second_bulk -> 'created' from s_ar) = '["S J3-00", "S J3-06"]'::jsonb, 'bulk add again: only the new labels');
select s_ok((select second_bulk -> 'skipped' from s_ar)
            = '["S J3-01", "S J3-02", "S J3-03", "S J3-04", "S J3-05", "S J3-07"]'::jsonb,
  'bulk add again: existing labels skipped, any case');
select s_ok((select count(*) from tables where lower(label) like 's j3-%') = 8, 'bulk add again: no duplicates');
select s_ok((select area_id from tables where label = 's j3-07') is null, 'a skipped table keeps its own area');

select s_as('00000000-0000-0000-0000-00000000000a');
set role authenticated;
select s_ok(public.bulk_create_tables(null, 'S C', 1, 3, 0) -> 'created' = '["S C1", "S C2", "S C3"]'::jsonb,
  'bulk add without padding: C1 .. C3, in Lainnya');
select s_ok(public.bulk_create_tables(null, 'S P', 9, 10, 0) -> 'created' = '["S P9", "S P10"]'::jsonb,
  'bulk add without padding: 9, 10');
select s_raises($$select public.bulk_create_tables(null, 'S R', 5, 4, 0)$$, 'bulk add: from after to refused');
select s_raises($$select public.bulk_create_tables(null, 'S R', 1, 101, 0)$$, 'bulk add: more than 100 refused');
select s_raises($$select public.bulk_create_tables(null, 'S R', -1, 1, 0)$$, 'bulk add: negative numbers refused');
select s_raises($$select public.bulk_create_tables(-1, 'S R', 1, 2, 0)$$, 'bulk add: unknown area refused');
select s_raises($$select public.bulk_create_tables(null, repeat('x', 39), 1, 10, 0)$$, 'bulk add: label over 40 characters refused');

-- One table at a time, with or without an area (the old one-argument call still works).
select s_ok((public.create_table('S Deck-01', (select deck from s_ar)) ->> 'area_id')::bigint = (select deck from s_ar),
  'create_table with an area');
select s_ok((public.create_table(p_label => 'S Lain 1') ->> 'area_id') is null, 'create_table with only a label: Lainnya');

-- Move, rename, reorder.
select public.set_table_area((select id from tables where label = 'S Meja 1'), (select deck from s_ar));
select public.rename_table_area((select deck from s_ar), 'S Deck Atas Baru');
select s_raises($$select public.rename_table_area((select deck from s_ar), 'S Area Jurang')$$, 'rename onto another area''s name refused');
select s_raises($$select public.set_table_area((select t1 from s_ctx), -1)$$, 'move to an unknown area refused');
select public.reorder_table_areas(array[(select deck from s_ar), (select jurang from s_ar)]);
reset role;
select s_ok((select area_id from tables where label = 'S Meja 1') = (select deck from s_ar), 'table moved to another area');
select s_ok((select name from table_areas where id = (select deck from s_ar)) = 'S Deck Atas Baru', 'area renamed');
select s_ok((select sort_order from table_areas where id = (select deck from s_ar))
            < (select sort_order from table_areas where id = (select jurang from s_ar)), 'areas reordered');

-- The superadmin's list and the cashier's list carry the area, in area order.
select s_as('00000000-0000-0000-0000-00000000000a');
set role authenticated;
select s_ok((select x ->> 'area' from jsonb_array_elements(public.list_tables_with_tokens()) x
             where x ->> 'label' = 'S J3-02') = 'S Area Jurang', 'list_tables_with_tokens: area');
reset role;

select s_as((select id from profiles where role = 'cashier' and name = 'Kasir'));
set role authenticated;
select s_ok((select count(*) from table_areas where name like 'S %') = 2, 'cashier reads the areas');
select s_ok((select x ->> 'area' from jsonb_array_elements(public.staff_tables()) x
             where x ->> 'label' = 'S Meja 1') = 'S Deck Atas Baru', 'staff_tables: area name');
select s_ok((select (x ->> 'area_id') is null and (x ->> 'area') is null from jsonb_array_elements(public.staff_tables()) x
             where x ->> 'label' = 'S Meja 2'), 'staff_tables: no area is null (Lainnya)');
select s_ok((select min(o) from jsonb_array_elements(public.staff_tables()) with ordinality e(x, o)
             where x ->> 'area_id' = (select deck from s_ar)::text)
            < (select min(o) from jsonb_array_elements(public.staff_tables()) with ordinality e(x, o)
               where x ->> 'area_id' = (select jurang from s_ar)::text), 'staff_tables: in area order');
select public.open_table((select id from tables where label = 'S J3-02'));
reset role;

-- The customer's page gets the area with the label; a Lainnya table gets none.
create temporary table s_tok as select label, token from tables where label in ('S J3-02', 'S J3-03', 'S Meja 2');
grant select on s_tok to anon;
select s_as(null);
set role anon;
select s_ok((select public.qr_menu(token) from s_tok where label = 'S J3-02') ->> 'table_area' = 'S Area Jurang',
  'qr_menu: the area');
select s_ok((select public.qr_menu(token) from s_tok where label = 'S J3-02') ->> 'table_label' = 'S J3-02',
  'qr_menu: the label, unchanged');
select s_ok((select public.qr_menu(token) ? 'table_area' and public.qr_menu(token) ->> 'table_area' is null
             from s_tok where label = 'S Meja 2'), 'qr_menu: no area for a Lainnya table');
select s_ok((select public.table_bill(token) from s_tok where label = 'S J3-02') ->> 'table_area' = 'S Area Jurang',
  'table_bill (open table): the area');
select s_ok((select public.table_bill(token) from s_tok where label = 'S J3-03') ->> 'table_area' = 'S Area Jurang',
  'table_bill (closed table): the area');
reset role;

-- A moved order tells the old table's page the new table's area too.
update tables set area_id = (select jurang from s_ar) where id = (select t5 from s_mv);
select s_as((select id from profiles where role = 'cashier' and name = 'Kasir'));
set role authenticated;
select public.set_order_table((select ord from s_mv), (select t5 from s_mv));
reset role;
select s_as(null);
set role anon;
select s_ok((public.table_request_status((select tok4 from s_mv), (select req from s_mv)) ->> 'moved_to_area') = 'S Area Jurang',
  'table_request_status: the new table''s area');
select s_ok((public.table_request_status((select tok4 from s_mv), (select req from s_mv)) ? 'table_area'),
  'table_request_status: the table''s own area');
reset role;

-- Deleting an area puts its tables in Lainnya; the tables stay.
select s_as((select id from profiles where role = 'cashier' and name = 'Kasir'));
set role authenticated;
select s_raises($$select public.delete_table_area((select jurang from s_ar))$$, 'cashier: cannot delete an area');
reset role;
select s_as('00000000-0000-0000-0000-00000000000a');
set role authenticated;
select s_ok((public.delete_table_area((select jurang from s_ar)) ->> 'moved_to_lainnya')::int = 8,
  'delete area: reports its tables');
reset role;
select s_ok((select count(*) from tables where label like 'S J3-%' and area_id is null) = 7,
  'delete area: its tables are in Lainnya');

-- ---------------------------------------------------------------------------
-- 11. Table order within an area (20261219110000)
-- ---------------------------------------------------------------------------

-- The deleted area's tables went last in Lainnya in their old order (01 .. 05,
-- then 00 and 06 from the second bulk add), after the tables already there.
select s_ok((select sort_order from tables where label = 'S J3-05') < (select sort_order from tables where label = 'S J3-00')
            and (select sort_order from tables where label = 'S J3-00') < (select sort_order from tables where label = 'S J3-06'),
  'delete area: its tables keep their order in Lainnya');
select s_ok((select min(sort_order) from tables where label like 'S J3-0_' and label <> 's j3-07')
            > (select sort_order from tables where label = 'S C3'), 'delete area: after the tables already in Lainnya');

-- New tables go last in their area, so creation order is the order: J4 and DS
-- by bulk add, then J1-01 on its own, not alphabetical.
select s_as('00000000-0000-0000-0000-00000000000a');
set role authenticated;
select public.create_table_area('S Jurang 2');
reset role;
create temporary table s_so as select (select id from table_areas where name = 'S Jurang 2') area;
grant select on s_so to anon, authenticated;

create or replace function s_area_order(p_area bigint) returns text
language sql as $$
  select string_agg(t.label, ' ' order by t.sort_order, t.label) from tables t where t.area_id = p_area
$$;
-- The order a list returns, for one area's tables.
create or replace function s_list_order(p_list jsonb, p_area bigint) returns text
language sql as $$
  select string_agg(x ->> 'label', ' ' order by o) from jsonb_array_elements(p_list) with ordinality e(x, o)
  where (x ->> 'area_id')::bigint = p_area
$$;
grant execute on function s_area_order(bigint), s_list_order(jsonb, bigint) to anon, authenticated;

select s_as('00000000-0000-0000-0000-00000000000a');
set role authenticated;
select public.bulk_create_tables((select area from s_so), 'S J4-', 1, 3, 2);
select public.bulk_create_tables((select area from s_so), 'S DS-', 1, 2, 2);
select public.create_table('S J1-01', (select area from s_so));
reset role;
select s_ok(s_area_order((select area from s_so)) = 'S J4-01 S J4-02 S J4-03 S DS-01 S DS-02 S J1-01',
  'new tables go last, a bulk add in its own order');

-- Only a superadmin moves a table. Pending, anon, kitchen, owner, admin and
-- cashier are refused, and nobody writes sort_order directly.
create temporary table s_so_t as select id from tables where label = 'S J1-01';
grant select on s_so_t to anon, authenticated;
select s_as('00000000-0000-0000-0000-0000000000e1');
set role authenticated;
select s_raises($$select public.move_table_in_area((select id from s_so_t), -1)$$, 'pending: cannot move a table');
reset role;
select s_as(null);
set role anon;
select s_raises($$select public.move_table_in_area((select id from s_so_t), -1)$$, 'anon: cannot move a table');
reset role;
select s_as('00000000-0000-0000-0000-0000000000e4');
set role authenticated;
select s_raises($$select public.move_table_in_area((select id from s_so_t), -1)$$, 'kitchen: cannot move a table');
reset role;
select s_as('00000000-0000-0000-0000-0000000000e3', 'aal2');
set role authenticated;
select s_raises($$select public.move_table_in_area((select id from s_so_t), -1)$$, 'owner: cannot move a table');
reset role;
select s_as('00000000-0000-0000-0000-00000000000d');
set role authenticated;
select s_raises($$select public.move_table_in_area((select id from s_so_t), -1)$$, 'admin: cannot move a table');
reset role;
select s_as((select id from profiles where role = 'cashier' and name = 'Kasir'));
set role authenticated;
select s_raises($$select public.move_table_in_area((select id from s_so_t), -1)$$, 'cashier: cannot move a table');
select s_raises($$update tables set sort_order = 0 where id = (select id from s_so_t)$$, 'cashier: cannot write sort_order directly');
reset role;
select s_ok(s_area_order((select area from s_so)) = 'S J4-01 S J4-02 S J4-03 S DS-01 S DS-02 S J1-01',
  'refused callers moved nothing');

-- The superadmin puts the area in the café's order: J1-01 up to the top,
-- then DS-01 and DS-02 down below J4-03.
select s_as('00000000-0000-0000-0000-00000000000a');
set role authenticated;
select public.move_table_in_area((select id from s_so_t), -1) from generate_series(1, 5);
select s_ok(s_area_order((select area from s_so)) = 'S J1-01 S J4-01 S J4-02 S J4-03 S DS-01 S DS-02',
  'move up five places: J1-01 first');
select public.move_table_in_area((select id from s_so_t), -1);
select s_ok(s_area_order((select area from s_so)) = 'S J1-01 S J4-01 S J4-02 S J4-03 S DS-01 S DS-02',
  'move up at the top: nothing changes');
select public.move_table_in_area((select id from tables where label = 'S J4-01'), 1);
select s_ok(s_area_order((select area from s_so)) = 'S J1-01 S J4-02 S J4-01 S J4-03 S DS-01 S DS-02',
  'move down one place');
select public.move_table_in_area((select id from tables where label = 'S J4-01'), -1);
select public.move_table_in_area((select id from tables where label = 'S DS-02'), 1);
select s_ok(s_area_order((select area from s_so)) = 'S J1-01 S J4-01 S J4-02 S J4-03 S DS-01 S DS-02',
  'move down at the bottom: nothing changes');
select s_raises($$select public.move_table_in_area((select id from s_so_t), 0)$$, 'move: direction must be -1 or 1');
select s_raises($$select public.move_table_in_area((select id from s_so_t), 2)$$, 'move: one place at a time');
select s_raises($$select public.move_table_in_area(-1, 1)$$, 'move: unknown table refused');

-- A table moved into the area goes last there.
select public.set_table_area((select id from tables where label = 'S Meja 1'), (select area from s_so));
select s_ok(s_area_order((select area from s_so)) = 'S J1-01 S J4-01 S J4-02 S J4-03 S DS-01 S DS-02 S Meja 1',
  'a table moved into an area goes last');

-- Every list follows the order: the superadmin's, and the staff list behind
-- every picker. An inactive table stays in its place in the superadmin's list.
select public.update_table((select id from tables where label = 'S J4-02'), p_is_active => false);
select s_ok(s_list_order(public.list_tables_with_tokens(), (select area from s_so))
            = 'S J1-01 S J4-01 S J4-02 S J4-03 S DS-01 S DS-02 S Meja 1', 'list_tables_with_tokens: in the tables'' order');
select s_ok((select bool_and(x ? 'sort_order') from jsonb_array_elements(public.list_tables_with_tokens()) x),
  'list_tables_with_tokens: carries sort_order');
reset role;
select s_as((select id from profiles where role = 'cashier' and name = 'Kasir'));
set role authenticated;
select s_ok(s_list_order(public.staff_tables(), (select area from s_so))
            = 'S J1-01 S J4-01 S J4-03 S DS-01 S DS-02 S Meja 1', 'staff_tables: in the tables'' order, active only');
select s_ok((select bool_and(x ? 'sort_order') from jsonb_array_elements(public.staff_tables()) x),
  'staff_tables: carries sort_order');
reset role;

-- Ties, which only a race can leave, are renumbered first, so a move still moves.
update tables set sort_order = 1 where area_id = (select area from s_so);
select s_as('00000000-0000-0000-0000-00000000000a');
set role authenticated;
select public.move_table_in_area((select id from tables where label = 'S Meja 1'), -1);
select s_ok((select sort_order from tables where label = 'S Meja 1')
            < (select sort_order from tables where label = 'S J4-03'), 'move after a tie still moves');
select s_ok((select count(distinct sort_order) = count(*) from tables where area_id = (select area from s_so)),
  'move renumbers the area 1, 2, 3 ...');
reset role;

-- ---------------------------------------------------------------------------
-- Customer requests from the QR page (20261223100000)
-- ---------------------------------------------------------------------------

insert into tables (label) values ('S Panggil 1'), ('S Panggil 2');
create temporary table s_call as
select (select id from tables where label = 'S Panggil 1') as t1,
       (select token from tables where label = 'S Panggil 1') as tok1,
       (select token from tables where label = 'S Panggil 2') as tok2,
       null::uuid as bill;
grant select, update on s_call to anon, authenticated;
update qr_settings set enabled = true, opens_at = '00:00', closes_at = '00:00';

-- Off until staff turn it on: older tablets show no calls.
select s_as(null);
set role anon;
select s_ok((public.table_call_status((select tok1 from s_call)) ->> 'available')::boolean = false,
  'calls start switched off');
select s_ok(public.submit_table_call((select tok1 from s_call), 'bill') ->> 'reason' = 'disabled',
  'switched off: a call is refused');
select s_raises($$select * from public.table_calls$$, 'anon cannot read table_calls');
select s_raises($$insert into public.table_calls (table_id, kind) values (1, 'bill')$$, 'anon cannot insert a call');
select s_raises($$select public.set_table_calls_enabled(true)$$, 'anon cannot turn calls on');
select s_raises($$select public.set_table_call_status(1, 'done')$$, 'anon cannot handle a call');
reset role;

select s_as('00000000-0000-0000-0000-0000000000e4');
set role authenticated;
select s_raises($$select public.set_table_calls_enabled(true)$$, 'kitchen cannot turn calls on');
reset role;
select s_as((select id from profiles where role = 'cashier' and name = 'Kasir'));
set role authenticated;
select public.set_table_calls_enabled(true);
reset role;

select s_as(null);
set role anon;
select s_ok((public.table_call_status((select tok1 from s_call)) ->> 'available')::boolean, 'cashier turned calls on');
select s_ok(public.submit_table_call('salah', 'bill') ->> 'reason' = 'invalid_table', 'call: wrong token');
select s_ok(public.submit_table_call((select tok1 from s_call), 'pizza') ->> 'reason' = 'invalid_kind', 'call: unknown kind');
select s_ok(public.submit_table_call((select tok1 from s_call), 'other', '  ') ->> 'reason' = 'note_required',
  'call: Lainnya needs a note');
update s_call set bill = (public.submit_table_call(tok1, 'bill') ->> 'call_id')::uuid;
select s_ok((select bill from s_call) is not null, 'call: bill sent');
select s_ok((public.submit_table_call((select tok1 from s_call), 'bill') ->> 'call_id')::uuid = (select bill from s_call),
  'call: asking twice is the same call');
select s_ok(jsonb_array_length(public.table_call_status((select tok1 from s_call), array[(select bill from s_call)]) -> 'calls') = 1,
  'call status: this phone''s call');
select s_ok(jsonb_array_length(public.table_call_status((select tok2 from s_call), array[(select bill from s_call)]) -> 'calls') = 0,
  'call status: not with another table''s token');
select s_ok(jsonb_array_length(public.table_call_status((select tok1 from s_call)) -> 'calls') = 0,
  'call status: nothing without the id');
select s_ok((public.submit_table_call((select tok1 from s_call), 'other', E'Kursi\x1b@ bayi') ->> 'ok')::boolean, 'call: Lainnya with a note');
select s_ok((public.submit_table_call((select tok1 from s_call), 'cutlery', '2 sendok') ->> 'ok')::boolean, 'call: third waiting');
select s_ok(public.submit_table_call((select tok1 from s_call), 'waiter') ->> 'reason' = 'too_many_pending',
  'call: at most three waiting per table');
reset role;
select s_ok((select note !~ '[[:cntrl:]]' from table_calls where kind = 'other' and table_id = (select t1 from s_call)),
  'call: control characters stripped from the note');
select s_ok((select not table_was_open from table_calls where public_id = (select bill from s_call)),
  'call: flagged as from an unopened table');

-- Who sees and handles it.
select s_as('00000000-0000-0000-0000-0000000000e1');
set role authenticated;
select s_ok((select count(*) from table_calls) = 0, 'pending account reads no calls');
select s_raises($$select public.set_table_call_status(1, 'done')$$, 'pending account cannot handle a call');
reset role;
select s_as('00000000-0000-0000-0000-0000000000e4');
set role authenticated;
select s_raises($$select public.set_table_call_status((select max(id) from table_calls), 'done')$$, 'kitchen cannot handle a call');
reset role;
select s_as((select id from profiles where role = 'cashier' and name = 'Kasir'));
set role authenticated;
select s_ok((select count(*) from table_calls where table_id = (select t1 from s_call)) = 3, 'cashier reads the calls');
select s_raises($$update table_calls set status = 'done'$$, 'cashier cannot write table_calls directly');
select s_raises($$select public.set_table_call_status((select max(id) from table_calls), 'pending')$$, 'cannot go back to pending');
select s_ok((public.set_table_call_status((select id from table_calls where public_id = (select bill from s_call)), 'accepted') ->> 'ok')::boolean,
  'cashier accepts the bill call');
select s_ok(public.set_table_call_status((select id from table_calls where public_id = (select bill from s_call)), 'accepted') ->> 'reason' = 'already_handled',
  'a second tablet accepting is told so');
select s_ok(public.set_table_call_status((select id from table_calls where public_id = (select bill from s_call)), 'rejected') ->> 'reason' = 'already_handled',
  'an accepted call cannot be rejected');
reset role;
select s_ok((select accepted_by = (select id from profiles where role = 'cashier' and name = 'Kasir') and accepted_at is not null
             from table_calls where public_id = (select bill from s_call)), 'call: who accepted is kept');

select s_as(null);
set role anon;
select s_ok(public.table_call_status((select tok1 from s_call), array[(select bill from s_call)]) -> 'calls' -> 0 ->> 'status' = 'accepted',
  'the phone sees it accepted');
select s_ok((public.submit_table_call((select tok1 from s_call), 'bill') ->> 'call_id')::uuid <> (select bill from s_call),
  'asking again after it was accepted is a new call');
reset role;

select s_as((select id from profiles where role = 'cashier' and name = 'Kasir'));
set role authenticated;
select s_ok((public.set_table_call_status((select id from table_calls where public_id = (select bill from s_call)), 'done') ->> 'ok')::boolean,
  'cashier finishes it');
reset role;

-- Left alone, they close themselves.
update table_calls set created_at = now() - interval '31 minutes' where status = 'pending' and kind = 'cutlery';
update table_calls set status = 'accepted', accepted_at = now() - interval '3 hours' where status = 'pending' and kind = 'other';
select public.expire_stale_table_calls();
select s_ok((select status from table_calls where kind = 'cutlery' and table_id = (select t1 from s_call)) = 'expired',
  'unanswered for 30 minutes: expired');
select s_ok((select status from table_calls where kind = 'other' and table_id = (select t1 from s_call)) = 'done',
  'accepted two hours ago: done');

-- Rate limit: ten in 15 minutes, whatever happened to them.
insert into table_calls (table_id, kind, status) select (select t1 from s_call), 'waiter', 'done' from generate_series(1, 10);
select s_as(null);
set role anon;
select s_ok(public.submit_table_call((select tok1 from s_call), 'tissue') ->> 'reason' = 'rate_limited', 'call: ten in 15 minutes');
reset role;

-- Outside the hours only an open table can call. A one-minute window an hour ago.
update qr_settings set
  opens_at = ((now() - interval '1 hour') at time zone 'Asia/Jakarta')::time,
  closes_at = ((now() - interval '59 minutes') at time zone 'Asia/Jakarta')::time;
select s_as(null);
set role anon;
select s_ok(public.submit_table_call((select tok2 from s_call), 'waiter') ->> 'reason' = 'closed', 'after hours: refused');
reset role;
update tables set opened_at = now(), closed_at = null where label = 'S Panggil 2';
select s_as(null);
set role anon;
select s_ok((public.submit_table_call((select tok2 from s_call), 'bill') ->> 'ok')::boolean, 'after hours: an open table can still call');
reset role;
update qr_settings set opens_at = '00:00', closes_at = '00:00';
-- Pausing orders does not stop calls.
update qr_settings set enabled = false;
set role anon;
select s_ok((public.submit_table_call((select tok2 from s_call), 'waiter') ->> 'ok')::boolean, 'orders paused: calls still arrive');
reset role;
update qr_settings set enabled = true, calls_enabled = false;

do $$ begin raise notice 'all security tests passed'; end $$;
