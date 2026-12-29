-- Rule tests for the per-tablet notification switches (20261229100000).
--
-- Run like the other tests: against a throwaway local Postgres holding every
-- migration, stubs.sql and fixtures.sql. Never run it against a real database.
-- Every check raises on failure, so the final "all notification switch tests
-- passed" notice is the pass condition.

\set ON_ERROR_STOP 1
reset role;

create or replace function n_ok(p_cond boolean, p_msg text) returns void
language plpgsql as $$
begin
  if p_cond is distinct from true then raise exception 'FAILED: %', p_msg; end if;
  raise notice 'ok: %', p_msg;
end $$;

create or replace function n_raises(p_sql text, p_msg text) returns void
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

create or replace function n_as(p_user uuid, p_session uuid default null) returns void
language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', coalesce(p_user::text, ''), false);
  perform set_config('request.jwt.claims',
    case when p_user is null then ''
         else jsonb_build_object('sub', p_user, 'aal', 'aal1', 'session_id', p_session)::text end, false);
end $$;
grant execute on function n_ok(boolean, text), n_raises(text, text) to anon, authenticated;

\set kasir '''00000000-0000-0000-0000-00000000000c'''
\set admin '''00000000-0000-0000-0000-00000000000d'''
\set owner '''00000000-0000-0000-0000-00000000000b'''
\set super '''00000000-0000-0000-0000-00000000000a'''
\set dapur '''00000000-0000-0000-0000-000000000e71'''
\set kasir2 '''00000000-0000-0000-0000-000000000e72'''
\set s1 '''33333333-0000-0000-0000-000000000001'''
\set s2 '''33333333-0000-0000-0000-000000000002'''

-- Leftovers from the other test files must not ring here.
select n_as(null);
set session_replication_role = replica;
update orders set created_at = now() - interval '3 days' where status = 'unpaid';
insert into auth.users (id, email) values (:dapur, 'dapur-n@x'), (:kasir2, 'kasir-n@x');
insert into profiles (id, role, name) values (:dapur, 'kitchen', 'Dapur N'), (:kasir2, 'cashier', 'Kasir N');
set session_replication_role = origin;
update table_requests set status = 'rejected' where status in ('pending', 'expired');
update table_calls set status = 'done' where status in ('pending', 'accepted');
truncate net.http_request_queue, net._http_response;
truncate push_sends, push_devices;
insert into auth.sessions (id, user_id) values (:s1, :kasir), (:s2, :kasir2);

insert into table_areas (name, sort_order) values ('N Dek', 920);
insert into tables (label, area_id) values ('N-01', (select id from table_areas where name = 'N Dek'));
insert into tables (label) values ('N-02'), ('N-03');

create or replace function n_table(p_label text) returns bigint language sql security definer as
$$ select id from public.tables where label = p_label $$;
create or replace function n_today() returns date language sql as
$$ select (now() at time zone 'Asia/Jakarta')::date $$;

-- Who the newest push of this kind would reach; sends one to find out.
create or replace function n_reaches(p_kind text) returns text
language plpgsql security definer set search_path = public as $$
declare v_id bigint;
begin
  v_id := public.push_send(p_kind, '{}', 'x', 'x', 'order-v1', 'x', 60);
  if v_id is null then return 'nobody'; end if;
  return (select string_agg(substring(d.token from '\[(.*)\]'), ',' order by d.token)
          from public.push_sends s join public.push_devices d on d.id = any (s.device_ids)
          where s.id = v_id);
end $$;

-- ---------------------------------------------------------------------------
-- 1. Everything is on until a device says otherwise (an older build never does)
-- ---------------------------------------------------------------------------

select n_as(:kasir, :s1);
set role authenticated;
select public.register_push_device('ExponentPushToken[n1]', 'android');
select public.enable_check_push('ExponentPushToken[n1]');
reset role;
select n_as(:kasir2, :s2);
set role authenticated;
select public.register_push_device('ExponentPushToken[n2]', 'android');
select public.enable_check_push('ExponentPushToken[n2]');
reset role;

select n_ok(n_reaches(k) = 'n1,n2', 'by default ' || k || ' rings both tablets')
from unnest(array['order', 'call', 'missed', 'check', 'test']) k;

-- ---------------------------------------------------------------------------
-- 2. Who may change them
-- ---------------------------------------------------------------------------

select n_as(null);
set role anon;
select n_raises($$select public.set_push_switches('ExponentPushToken[n1]', true, null, null)$$, 'anon cannot change switches');
reset role;
select n_as(:dapur);
set role authenticated;
select n_raises($$select public.set_push_switches('ExponentPushToken[n1]', true, null, null)$$, 'nor the kitchen');
reset role;
select n_as(:admin);
set role authenticated;
select n_raises($$select public.set_push_switches('ExponentPushToken[n1]', true, null, null)$$, 'nor an admin');
reset role;
select n_as(:kasir2, :s2);
set role authenticated;
select n_ok(not (public.set_push_switches('ExponentPushToken[n1]', true, n_today(), n_today()) ->> 'ok')::boolean,
  'another cashier account cannot silence my tablet');
select n_raises($$select check_off from push_devices$$, 'and nobody reads the switches');
reset role;
select n_ok(n_reaches('order') = 'n1,n2', 'nothing changed');

-- ---------------------------------------------------------------------------
-- 3. Each switch silences its own kind, on its own tablet
-- ---------------------------------------------------------------------------

select n_as(:kasir, :s1);
set role authenticated;
select n_ok((public.set_push_switches('ExponentPushToken[n1]', false, n_today(), null) ->> 'ok')::boolean, 'orders off');
reset role;
select n_ok(n_reaches('order') = 'n2', 'orders ring only the other tablet');
select n_ok(n_reaches('missed') = 'n2', 'missed orders follow');
select n_ok(n_reaches('call') = 'n1,n2' and n_reaches('check') = 'n1,n2', 'requests and checks still ring');
select n_ok(n_reaches('test') = 'n1,n2', 'so does the test');

set role authenticated;
select public.set_push_switches('ExponentPushToken[n1]', false, null, n_today());
reset role;
select n_ok(n_reaches('call') = 'n2' and n_reaches('order') = 'n1,n2', 'requests off, orders on again');

set role authenticated;
select public.set_push_switches('ExponentPushToken[n1]', true, null, null);
reset role;
select n_ok(n_reaches('check') = 'n2' and n_reaches('call') = 'n1,n2', 'checks off, requests on again');

-- Survives the registration every start of the app makes.
set role authenticated;
select public.register_push_device('ExponentPushToken[n1]', 'android');
reset role;
select n_ok(n_reaches('check') = 'n2', 'registering again keeps the switches');

-- ---------------------------------------------------------------------------
-- 4. The next day
-- ---------------------------------------------------------------------------

set role authenticated;
select public.set_push_switches('ExponentPushToken[n1]', true, n_today(), n_today());
reset role;
select n_ok(n_reaches('order') = 'n2' and n_reaches('call') = 'n2', 'both off today');
-- As if the day had passed with the tablet locked.
update push_devices set order_off_on = order_off_on - 1, call_off_on = call_off_on - 1;
select n_ok(n_reaches('order') = 'n1,n2' and n_reaches('call') = 'n1,n2' and n_reaches('missed') = 'n1,n2',
  'orders and requests ring again the next day');
select n_ok(n_reaches('check') = 'n2', 'the table check stays off');

set role authenticated;
select public.set_push_switches('ExponentPushToken[n1]', false, n_today() - 1, n_today() - 1);
reset role;
select n_ok(n_reaches('order') = 'n1,n2', 'yesterday''s switch arriving late does not silence today');
set role authenticated;
select public.set_push_switches('ExponentPushToken[n1]', false, n_today() + 30, null);
reset role;
select n_ok((select order_off_on from push_devices where token = 'ExponentPushToken[n1]') = n_today(),
  'a tablet with a wrong clock cannot silence orders for a month');

-- ---------------------------------------------------------------------------
-- 5. Every tablet off, then one on again
-- ---------------------------------------------------------------------------

select public.set_push_switches('ExponentPushToken[n1]', true, n_today(), n_today());
select n_as(:kasir2, :s2);
select public.set_push_switches('ExponentPushToken[n2]', true, n_today(), n_today());
truncate push_sends, net.http_request_queue;

insert into table_requests (table_id) values (n_table('N-01'));
insert into table_calls (table_id, kind) values (n_table('N-02'), 'bill');
select public.push_tick();
select n_ok((select count(*) from push_sends) = 0 and (select count(*) from table_requests where status = 'pending') = 1,
  'all off: the order arrives, nothing is sent');
select public.set_push_switches('ExponentPushToken[n2]', true, null, null);
select public.push_tick();
select n_ok((select array_agg(kind order by kind) from push_sends) = array['call', 'order'],
  'switched on with both still waiting: rings within the minute');
select n_ok((select bool_and(cardinality(device_ids) = 1) from push_sends), 'on that tablet only');

-- ---------------------------------------------------------------------------
-- 6. What the kitchen monitor sees
-- ---------------------------------------------------------------------------

update table_requests set customer_name = 'RAHASIA-NAMA' where status = 'pending';
update table_calls set note = 'RAHASIA-CATATAN' where status = 'pending';
insert into orders (customer_name, seat, status, is_dine_in, table_id, created_at)
values ('RAHASIA-TAMU', 'N-03', 'unpaid', true, n_table('N-03'), now() - interval '100 minutes');

select n_as(null);
set role anon;
select n_raises($$select public.kitchen_notices()$$, 'anon cannot read the notices');
reset role;
select n_as(:owner);
set role authenticated;
select n_raises($$select public.kitchen_notices()$$, 'nor the owner');
reset role;

select n_as(:dapur);
set role authenticated;
select n_ok((select array_agg(n ->> 'kind' order by n ->> 'kind') from jsonb_array_elements(public.kitchen_notices()) n)
  = array['call', 'check', 'order'], 'the kitchen sees an order, a request and a table check');
select n_ok((select n ->> 'label' = 'N-01' and n ->> 'area' = 'N Dek' from jsonb_array_elements(public.kitchen_notices()) n
  where n ->> 'kind' = 'order'), 'with the table and its area');
select n_ok((select n ->> 'call_kind' from jsonb_array_elements(public.kitchen_notices()) n
  where n ->> 'kind' = 'call') = 'bill', 'and the kind of request');
select n_ok(public.kitchen_notices()::text not like '%RAHASIA%', 'and nothing about the customer');
select n_raises($$select public.accept_table_request((select max(id) from table_requests), null, false)$$, 'it cannot accept the order');
select n_raises($$select public.set_table_call_status((select max(id) from table_calls), 'accepted')$$, 'nor answer the request');
select n_raises($$select public.answer_table_check((select array_agg(id) from orders where seat = 'N-03'), true)$$, 'nor the check');
select n_raises($$select public.tables_to_check()$$, 'nor open the cashier''s list');
reset role;

create temp table n_key as
select n ->> 'key' as key from jsonb_array_elements(public.kitchen_notices()) n where n ->> 'kind' = 'check';
select n_ok((select n ->> 'key' from jsonb_array_elements(public.kitchen_notices()) n where n ->> 'kind' = 'check')
  = (select key from n_key), 'a waiting check keeps its key, so it rings once');

-- Answered, or out of time: gone.
select n_as(null);
update table_calls set status = 'accepted', accepted_at = now() where status = 'pending';
update table_requests set created_at = now() - interval '11 minutes' where status = 'pending';
update orders set guests_checked_at = now() where seat = 'N-03';
select n_as(:dapur);
select n_ok(public.kitchen_notices() = '[]'::jsonb, 'what is answered or expired disappears');
select n_as(null);
update orders set created_at = now() - interval '5 hours', guests_checked_at = now() - interval '2 hours' where seat = 'N-03';
select n_as(:dapur);
select n_ok((select n ->> 'key' from jsonb_array_elements(public.kitchen_notices()) n) <> (select key from n_key),
  'the same table due again is a new notice');

do $$ begin raise notice 'all notification switch tests passed'; end $$;
