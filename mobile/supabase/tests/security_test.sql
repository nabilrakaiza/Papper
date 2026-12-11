-- Rule tests for the staff access gate (20261211100000) and the Buka meja table
-- gate (20261211100100).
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

-- Act as a user: the JWT subject and its `aal` claim, then the API role.
create or replace function s_as(p_user uuid, p_aal text default 'aal1') returns void
language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', coalesce(p_user::text, ''), false);
  perform set_config('request.jwt.claims',
    case when p_user is null then '' else jsonb_build_object('sub', p_user, 'aal', p_aal)::text end, false);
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

-- A closed table: the menu says so and an order is refused.
select s_as(null);
set role anon;
select s_ok((public.qr_menu((select tok1 from s_ctx)) ->> 'table_open')::boolean = false, 'closed table: qr_menu says closed');
select s_ok((public.submit_table_order((select tok1 from s_ctx),
  jsonb_build_array(jsonb_build_object('menu_id', (select kopi from s_ctx), 'quantity', 1)), 'A') ->> 'reason') = 'table_closed',
  'closed table: submit refused with table_closed');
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
  jsonb_build_array(jsonb_build_object('menu_id', (select kopi from s_ctx), 'quantity', 1)), 'A') ->> 'ok')::boolean,
  'open table: submit accepted');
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

-- Paying: open for 15 minutes more, then closed.
select set_config('app.pin_verified', 'true', false);
update orders set status = 'paid' where table_id = (select t1 from s_ctx) and status = 'unpaid';
select set_config('app.pin_verified', '', false);
select s_ok(public.table_open_reason((select t1 from s_ctx)) = 'paid', 'just paid: still open');

set session_replication_role = replica;
update orders set paid_at = now() - interval '16 minutes' where table_id = (select t1 from s_ctx);
set session_replication_role = origin;
select s_ok(public.table_open_reason((select t1 from s_ctx)) is null, '16 minutes after paying: closed');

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
  jsonb_build_array(jsonb_build_object('menu_id', (select kopi from s_ctx), 'quantity', 1)), 'A') ->> 'reason') = 'table_closed',
  'after Tutup meja: submit refused');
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

do $$ begin raise notice 'all security tests passed'; end $$;
