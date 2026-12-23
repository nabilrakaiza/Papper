-- Rule tests for missed table orders (20261224100000) and push notifications
-- (20261224110000).
--
-- Run last, after security_test.sql, against the same throwaway local Postgres:
-- it needs the pg_net and pg_cron stand-ins from stubs.sql and the accounts from
-- fixtures.sql, and creates its own tables, menu and sessions. Never run it
-- against a real database. Every check raises on failure, so reaching the final
-- "all push tests passed" notice is the pass condition.

\set ON_ERROR_STOP 1
reset role;

create or replace function p_ok(p_cond boolean, p_msg text) returns void
language plpgsql as $$
begin
  if p_cond is distinct from true then raise exception 'FAILED: %', p_msg; end if;
  raise notice 'ok: %', p_msg;
end $$;

create or replace function p_raises(p_sql text, p_msg text) returns void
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

-- Act as a user in one auth session; null, null is the customer (anon).
create or replace function p_as(p_user uuid, p_session uuid) returns void
language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', coalesce(p_user::text, ''), false);
  perform set_config('request.jwt.claims',
    case when p_user is null then ''
         else jsonb_build_object('sub', p_user, 'aal', 'aal1', 'session_id', p_session)::text end, false);
end $$;

-- The newest push request, as Expo would receive it.
create or replace function p_last() returns jsonb
language sql as $$ select body from net.http_request_queue order by id desc limit 1 $$;
create or replace function p_count() returns bigint
language sql as $$ select count(*) from net.http_request_queue $$;
-- As if everything so far had been sent this much earlier.
create or replace function p_age_sends(p_by interval) returns void
language sql as $$ update push_sends set sent_at = sent_at - p_by $$;

grant execute on function p_ok(boolean, text), p_raises(text, text) to anon, authenticated;

\set kasir '''00000000-0000-0000-0000-00000000000c'''
\set admin '''00000000-0000-0000-0000-00000000000d'''
\set owner '''00000000-0000-0000-0000-00000000000b'''
\set s1 '''11111111-0000-0000-0000-000000000001'''
\set s2 '''11111111-0000-0000-0000-000000000002'''
\set s3 '''11111111-0000-0000-0000-000000000003'''

-- Leftovers from the other test files must not ring here.
select p_as(null, null);
update table_requests set status = 'rejected' where status in ('pending', 'expired');
update table_calls set status = 'done' where status in ('pending', 'accepted');
truncate net.http_request_queue, net._http_response;
truncate push_sends, push_devices;

set session_replication_role = replica;
insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000f1', 'kasir2@x');
insert into profiles (id, role, name) values ('00000000-0000-0000-0000-0000000000f1', 'cashier', 'Kasir 2');
set session_replication_role = origin;
\set kasir2 '''00000000-0000-0000-0000-0000000000f1'''
insert into auth.sessions (id, user_id) values (:s1, :kasir), (:s2, :kasir2), (:s3, :admin);

update qr_settings set enabled = true, calls_enabled = true, opens_at = '00:00', closes_at = '00:00';
insert into menus (name, price, category, available, is_active) values ('P Kopi', 20000, 'Coffee', true, true);
insert into table_areas (name, sort_order) values ('P Dek', 900);
insert into tables (label, area_id) values ('P-01', (select id from table_areas where name = 'P Dek'));
insert into tables (label) values ('P-02'), ('P-03');

create or replace function p_order(p_label text) returns jsonb language sql security definer as $$
  select public.submit_table_order((select token from tables where label = p_label),
    jsonb_build_array(jsonb_build_object('menu_id', (select id from menus where name = 'P Kopi'), 'quantity', 1,
                                         'note', 'RAHASIA-CATATAN')), 'RAHASIA-NAMA') $$;
create or replace function p_call(p_label text, p_kind text, p_note text default null) returns jsonb
language sql security definer as $$
  select public.submit_table_call((select token from tables where label = p_label), p_kind, p_note) $$;

select p_ok((select count(*) from cron.job where jobname in ('papper-push-tick', 'papper-push-cleanup')) = 2,
  'both jobs are scheduled');

-- ---------------------------------------------------------------------------
-- 1. With no device, everything works and nothing is sent
-- ---------------------------------------------------------------------------

select p_ok((p_order('P-01') ->> 'ok')::boolean, 'no device: the order still arrives');
select public.push_tick();
select p_ok(p_count() = 0 and (select count(*) from push_sends) = 0, 'no device: nothing is sent or logged');
update table_requests set status = 'rejected' where status = 'pending';

-- ---------------------------------------------------------------------------
-- 2. Registering a device
-- ---------------------------------------------------------------------------

set role anon;
select p_raises($$select public.register_push_device('ExponentPushToken[aaa]', 'android')$$, 'anon cannot register');
select p_raises($$select * from push_devices$$, 'anon cannot read devices');
reset role;

select p_as(:admin, :s3);
set role authenticated;
select p_raises($$select public.register_push_device('ExponentPushToken[adm]', 'android')$$, 'an admin device is not registered');
reset role;
select p_as(:owner, :s3);
set role authenticated;
select p_raises($$select public.register_push_device('ExponentPushToken[own]', 'android')$$, 'an owner cannot register');
reset role;

select p_as(:kasir, null);
set role authenticated;
select p_ok(public.register_push_device('ExponentPushToken[tab1]', 'android') ->> 'reason' = 'no_session', 'no session id: refused');
reset role;

select p_as(:kasir, :s1);
set role authenticated;
select p_raises($$select public.register_push_device('hello', 'android')$$, 'not a push token');
select p_raises($$select public.register_push_device('ExponentPushToken[x', 'android')$$, 'half a push token');
select p_raises($$select public.register_push_device('ExponentPushToken[tab1]', 'toaster')$$, 'unknown platform');
select p_ok((public.register_push_device('ExponentPushToken[tab1]', 'android') ->> 'ok')::boolean, 'a cashier registers');
select p_ok((public.register_push_device('ExponentPushToken[tab1]', 'android') ->> 'ok')::boolean, 'and again on the next start');
select p_raises($$select * from push_devices$$, 'a cashier cannot read tokens');
select p_raises($$insert into push_devices (token, profile_id, session_id, platform) values ('ExponentPushToken[z]', auth.uid(), gen_random_uuid(), 'android')$$,
  'nor write the table directly');
select p_raises($$delete from push_devices$$, 'nor delete from it');
select p_raises($$select * from push_sends$$, 'nor read the log');
select p_raises($$select public.push_send('order', '{}', 'x', 'x', 'order-v1', 'x', 60)$$, 'nor send a push');
select p_raises($$select public.push_tick()$$, 'nor run the minute job');
reset role;
select p_ok((select count(*) from push_devices) = 1, 'one row per device');

select p_as(:kasir2, :s2);
set role authenticated;
select public.unregister_push_device('ExponentPushToken[tab1]');
reset role;
select p_ok((select count(*) from push_devices) = 1, 'someone else cannot remove my device');
select p_as(:kasir2, :s2);
set role authenticated;
select public.register_push_device('ExponentPushToken[tab2]', 'android');
reset role;

-- ---------------------------------------------------------------------------
-- 3. A new order and a new request ring at once
-- ---------------------------------------------------------------------------

select p_as(null, null);
set role anon;
select p_ok((p_order('P-01') ->> 'ok')::boolean, 'an order arrives');
reset role;
select p_ok(p_count() = 1, 'one push request for it');
select p_ok((select url from net.http_request_queue order by id desc limit 1) = 'https://exp.host/--/api/v2/push/send', 'to Expo');
select p_ok(jsonb_array_length(p_last()) = 2, 'to both cashier devices');
select p_ok(p_last() -> 0 ->> 'channelId' = 'order-v1' and p_last() -> 0 ->> 'priority' = 'high', 'on the order channel, high priority');
select p_ok(p_last() -> 0 ->> 'title' = 'Pesanan meja baru' and p_last() -> 0 ->> 'body' = 'P Dek · P-01', 'names the area and table');
select p_ok(p_last()::text not like '%RAHASIA%', 'and nothing the customer typed');

set role anon;
select p_ok((p_call('P-02', 'other', 'RAHASIA-CATATAN') ->> 'ok')::boolean, 'a request arrives');
reset role;
select p_ok(p_count() = 2 and p_last() -> 0 ->> 'channelId' = 'call-v1', 'and rings on its own channel');
select p_ok(p_last() -> 0 ->> 'body' = 'P-02: Lainnya' and p_last()::text not like '%RAHASIA%', 'without the note');

-- A push that breaks must not cost the customer their order.
alter function net.http_post(text, jsonb, jsonb, jsonb, int) rename to http_post_off;
set role anon;
select p_ok((p_order('P-03') ->> 'ok')::boolean, 'push broken: the order still arrives');
select p_ok((p_call('P-03', 'bill') ->> 'ok')::boolean, 'push broken: the request still arrives');
reset role;
select public.push_tick();
select p_ok(p_count() = 2, 'push broken: the minute job survives');
alter function net.http_post_off(text, jsonb, jsonb, jsonb, int) rename to http_post;

-- ---------------------------------------------------------------------------
-- 4. Reminders
-- ---------------------------------------------------------------------------

select public.push_tick();
select p_ok(p_count() = 4, 'the next minute makes up for what did not go out');
select p_ok((select body -> 0 ->> 'title' from net.http_request_queue where body -> 0 ->> 'channelId' = 'order-v1' order by id desc limit 1)
  = '2 pesanan meja menunggu', 'one reminder covers both orders');
select public.push_tick();
select p_ok(p_count() = 4, 'a minute later: quiet');
select p_age_sends(interval '2 minutes');
select public.push_tick();
select p_ok(p_count() = 6, 'two minutes later: rings again, once per kind');
select p_ok((select count(*) from push_sends where kind = 'call') = 3, 'calls are reminded too');

-- Handled: silent.
select p_as(:kasir, :s1);
set role authenticated;
select public.reject_table_request(id, null) from table_requests where status = 'pending' and table_id = (select id from tables where label = 'P-03');
select public.set_table_call_status(id, 'accepted') from table_calls where status = 'pending';
reset role;
select p_as(null, null);
select p_age_sends(interval '2 minutes');
select public.push_tick();
select p_ok(p_count() = 7 and p_last() -> 0 ->> 'title' = '1 pesanan meja menunggu',
  'an accepted request and a rejected order stop ringing, the waiting order does not');

-- The rhythm over an order's whole life, a minute at a time.
create temp table p_before as select p_count() as n;
update table_requests set created_at = now() where status = 'pending';
update push_sends set sent_at = now() where id = (select max(id) from push_sends);
do $$
begin
  for i in 1..9 loop
    update table_requests set created_at = created_at - interval '1 minute' where status = 'pending';
    perform p_age_sends(interval '1 minute');
    perform public.push_tick();
  end loop;
end $$;
select p_ok(p_count() - (select n from p_before) = 4, 'four reminders after the first ring, before the 10 minutes are up');

-- ---------------------------------------------------------------------------
-- 5. Missed orders
-- ---------------------------------------------------------------------------

update table_requests set created_at = now() - interval '11 minutes' where status = 'pending';
select public.push_tick();
select p_ok((select status from table_requests where table_id = (select id from tables where label = 'P-01') order by id desc limit 1) = 'expired',
  'the minute job expires it on time');
select p_ok(p_last() -> 0 ->> 'title' = 'Pesanan meja terlewat' and p_last() -> 0 ->> 'body' = 'P Dek · P-01. Datangi mejanya.',
  'and rings once to say so');
update p_before set n = p_count();
select p_age_sends(interval '3 minutes');
select public.push_tick();
select p_ok(p_count() = (select n from p_before), 'only once');

create temp table p_missed as select max(id) as id from table_requests where status = 'expired';
grant select on p_missed to anon, authenticated;
set role anon;
select p_raises($$select public.mark_missed_request_checked((select id from p_missed))$$, 'anon cannot check a missed order');
reset role;
select p_as(:owner, :s3);
set role authenticated;
select p_raises($$select public.mark_missed_request_checked((select id from p_missed))$$, 'nor can the owner');
reset role;
select p_as(:kasir, :s1);
set role authenticated;
select p_ok((select missed_checked_at from table_requests where id = (select id from p_missed)) is null, 'the cashier sees it unchecked');
select p_ok((public.mark_missed_request_checked((select id from p_missed)) ->> 'ok')::boolean, 'the cashier checks it');
reset role;
select p_as(:kasir2, :s2);
set role authenticated;
select p_ok((public.mark_missed_request_checked((select id from p_missed)) ->> 'ok')::boolean, 'a second tablet tapping it is fine');
select p_ok(public.mark_missed_request_checked(-1) ->> 'reason' = 'not_found', 'an unknown order is told so');
select p_raises($$update table_requests set missed_checked_at = null$$, 'the column cannot be written directly');
reset role;
select p_ok((select missed_checked_by from table_requests where id = (select id from p_missed)) = :kasir::uuid, 'who checked first is kept');

select p_as(null, null);
select p_ok((p_order('P-02') ->> 'ok')::boolean, 'a new order');
select p_as(:kasir, :s1);
set role authenticated;
select p_ok(public.mark_missed_request_checked((select max(id) from table_requests)) ->> 'reason' = 'not_expired',
  'an order still waiting cannot be ticked away');
reset role;
select p_as(null, null);
update table_requests set status = 'rejected' where status = 'pending';

-- An order missed during a long outage is listed, not rung for.
insert into table_requests (table_id, created_at) values ((select id from tables where label = 'P-02'), now() - interval '2 hours');
update p_before set n = p_count();
select public.push_tick();
select p_ok(p_count() = (select n from p_before), 'an order from two hours ago does not ring');

-- ---------------------------------------------------------------------------
-- 6. Who a push goes to
-- ---------------------------------------------------------------------------

create or replace function p_tokens() returns text language sql as $$
  select string_agg(m ->> 'to', ',' order by m ->> 'to') from jsonb_array_elements(p_last()) m $$;
create or replace function p_ring() returns void language sql as $$
  select public.push_send('order', '{}', 'x', 'x', 'order-v1', 'x', 60) $$;

select p_ring();
select p_ok(p_tokens() = 'ExponentPushToken[tab1],ExponentPushToken[tab2]', 'both cashiers');

-- Signed out in a way that never reached unregister.
delete from auth.sessions where id = :s2;
select p_ring();
select p_ok(p_tokens() = 'ExponentPushToken[tab1]', 'a session that ended stops ringing');
insert into auth.sessions (id, user_id) values (:s2, :kasir2);

update profiles set role = 'admin' where id = :kasir2;
select p_ring();
select p_ok(p_tokens() = 'ExponentPushToken[tab1]', 'no longer a cashier: stops ringing');
update profiles set role = 'cashier' where id = :kasir2;

-- The other cashier signs in on tablet 1.
select p_as(:kasir2, :s2);
set role authenticated;
select public.register_push_device('ExponentPushToken[tab1]', 'android');
reset role;
select p_ok((select count(*) from push_devices where token = 'ExponentPushToken[tab1]' and profile_id = :kasir2) = 1,
  'a shared tablet follows whoever signed in last');

select p_as(:kasir2, :s2);
set role authenticated;
select public.unregister_push_device('ExponentPushToken[tab1]');
reset role;
select p_ok((select count(*) from push_devices) = 1, 'signing out removes the device');

select p_as(:kasir2, :s2);
set role authenticated;
select public.register_push_device('ExponentPushToken[many' || n || ']', 'android') from generate_series(1, 15) n;
reset role;
select p_ok((select count(*) from push_devices where profile_id = :kasir2) = 10, 'at most ten devices per account');
delete from push_devices where token like '%many%';

-- ---------------------------------------------------------------------------
-- 7. Expo's answers
-- ---------------------------------------------------------------------------

truncate push_devices, push_sends;
select p_as(:kasir, :s1);
set role authenticated;
select public.register_push_device('ExponentPushToken[alive]', 'android');
select public.register_push_device('ExponentPushToken[gone]', 'android');
reset role;
select p_as(null, null);

select p_ring();
insert into net._http_response (id, status_code, content)
select s.net_request_id, 200, jsonb_build_object('data', (
  select jsonb_agg(case when d.token like '%gone%'
      then '{"status":"error","message":"gone","details":{"error":"DeviceNotRegistered"}}'::jsonb
      else '{"status":"ok","id":"r1"}'::jsonb end order by array_position(s.device_ids, d.id))
  from push_devices d))::text
from push_sends s order by s.id desc limit 1;
select public.push_tick();
select p_ok((select string_agg(token, ',') from push_devices) = 'ExponentPushToken[alive]', 'an uninstalled app is forgotten, the other stays');
select p_ok((select result from push_sends order by id desc limit 1) = 'DeviceNotRegistered', 'and the log says why');

select p_ring();
insert into net._http_response (id, status_code, content) select net_request_id, 200, '{"data":[{"status":"ok","id":"r2"}]}' from push_sends order by id desc limit 1;
select public.push_tick();
select p_ok((select result from push_sends order by id desc limit 1) = 'ok', 'a good answer');

select p_ring();
insert into net._http_response (id, status_code, content) select net_request_id, 502, '<html>' from push_sends order by id desc limit 1;
select public.push_tick();
select p_ok((select result from push_sends order by id desc limit 1) = 'http 502', 'a server error');

select p_ring();
insert into net._http_response (id, status_code, content) select net_request_id, 200, 'nonsense' from push_sends order by id desc limit 1;
select public.push_tick();
select p_ok((select result from push_sends order by id desc limit 1) = 'unreadable answer', 'an unreadable answer');

select p_ring();
insert into net._http_response (id, status_code, error_msg) select net_request_id, null, 'Timeout' from push_sends order by id desc limit 1;
select public.push_tick();
select p_ok((select result from push_sends order by id desc limit 1) = 'Timeout', 'a timeout');
select p_ok((select count(*) from push_devices) = 1, 'none of which removes the device');

-- ---------------------------------------------------------------------------
-- 8. Coba notifikasi
-- ---------------------------------------------------------------------------

select p_as(:kasir2, :s2);
set role authenticated;
select public.register_push_device('ExponentPushToken[other]', 'android');
select p_ok(not (public.request_test_push('ExponentPushToken[alive]') ->> 'ok')::boolean, 'cannot ring someone else''s device');
reset role;
select p_as(:kasir, :s1);
set role authenticated;
select p_ok((public.request_test_push('ExponentPushToken[alive]') ->> 'ok')::boolean, 'a cashier asks for a test');
reset role;
select p_as(null, null);
select public.push_tick();
select p_ok(p_tokens() = 'ExponentPushToken[alive]' and p_last() -> 0 -> 'data' ->> 'kind' = 'test', 'only that device rings');
update p_before set n = p_count();
select public.push_tick();
select p_ok(p_count() = (select n from p_before), 'once');
update push_devices set test_requested_at = now() - interval '1 hour';
select public.push_tick();
select p_ok(p_count() = (select n from p_before) and not exists (select 1 from push_devices where test_requested_at is not null),
  'an old test request is dropped');

-- ---------------------------------------------------------------------------
-- 9. Cleaning up
-- ---------------------------------------------------------------------------

update push_sends set sent_at = now() - interval '8 days';
select p_ring();
insert into cron.job_run_details (jobid, end_time) values (1, now() - interval '4 days'), (1, now());
select public.push_cleanup();
select p_ok((select count(*) from push_sends) = 1, 'the log is kept a week');
select p_ok((select count(*) from cron.job_run_details) = 1, 'and the job log three days');

do $$ begin raise notice 'all push tests passed'; end $$;
