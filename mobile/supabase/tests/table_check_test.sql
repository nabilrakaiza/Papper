-- Rule tests for the table check alarm (20261226110000).
--
-- Run like the other tests: against a throwaway local Postgres holding every
-- migration, stubs.sql and fixtures.sql. Never run it against a real database.
-- Every check raises on failure, so the final "all table check tests passed"
-- notice is the pass condition.

\set ON_ERROR_STOP 1
reset role;

create or replace function c_ok(p_cond boolean, p_msg text) returns void
language plpgsql as $$
begin
  if p_cond is distinct from true then raise exception 'FAILED: %', p_msg; end if;
  raise notice 'ok: %', p_msg;
end $$;

create or replace function c_raises(p_sql text, p_msg text) returns void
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

create or replace function c_as(p_user uuid, p_session uuid default null) returns void
language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', coalesce(p_user::text, ''), false);
  perform set_config('request.jwt.claims',
    case when p_user is null then ''
         else jsonb_build_object('sub', p_user, 'aal', 'aal1', 'session_id', p_session)::text end, false);
end $$;
grant execute on function c_ok(boolean, text), c_raises(text, text) to anon, authenticated;

\set super '''00000000-0000-0000-0000-00000000000a'''
\set owner '''00000000-0000-0000-0000-00000000000b'''
\set kasir '''00000000-0000-0000-0000-00000000000c'''
\set c1 '''22222222-0000-0000-0000-000000000001'''

-- Leftovers from the other test files must not ring here. Triggers off: some of
-- them are paid or half paid, which the guards would refuse to touch.
select c_as(null);
set session_replication_role = replica;
update orders set created_at = now() - interval '3 days' where status = 'unpaid';
set session_replication_role = origin;
update table_requests set status = 'rejected' where status in ('pending', 'expired');
update table_calls set status = 'done' where status in ('pending', 'accepted');
truncate net.http_request_queue, net._http_response;
truncate push_sends, push_devices;

insert into table_areas (name, sort_order) values ('C Dek', 910);
insert into tables (label, area_id) values ('K-01', (select id from table_areas where name = 'C Dek'));
insert into tables (label) values ('K-02'), ('K-03');

create or replace function c_table(p_label text) returns bigint language sql security definer as
$$ select id from public.tables where label = p_label $$;

-- An order made p_age ago; p_table null is "Tulis sendiri".
create or replace function c_order(p_table text, p_age interval, p_dine boolean default true) returns bigint
language plpgsql security definer as $$
declare v_id bigint;
begin
  insert into public.orders (customer_name, seat, status, is_dine_in, table_id, created_at)
  values ('Tamu', coalesce(p_table, 'Teras'), 'unpaid', p_dine, public.c_table(p_table), now() - p_age)
  returning id into v_id;
  insert into public.order_items (order_id, menu_id, name, price, quantity)
  values (v_id, null, 'Kopi', 20000, 1);
  return v_id;
end $$;

-- The labels ringing now, as the cashier's app would read them.
create or replace function c_ringing() returns text language sql as $$
  select coalesce(string_agg(x ->> 'label', ',' order by x ->> 'label'), '')
  from jsonb_array_elements(public.tables_to_check()) x $$;
create or replace function c_pushes() returns bigint language sql as
$$ select count(*) from net.http_request_queue $$;
create or replace function c_last() returns jsonb language sql as
$$ select body from net.http_request_queue order by id desc limit 1 $$;

-- ---------------------------------------------------------------------------
-- 1. When it rings
-- ---------------------------------------------------------------------------

create temp table c_o (name text primary key, id bigint);
grant select on c_o to authenticated;
insert into c_o values ('a', c_order('K-01', interval '89 minutes'));

select c_as(:kasir);
select c_ok(c_ringing() = '', '89 minutes: quiet');
update orders set created_at = now() - interval '91 minutes' where id = (select id from c_o where name = 'a');
select c_ok(c_ringing() = 'K-01', '91 minutes: rings');
select c_ok(tables_to_check() -> 0 ->> 'area' = 'C Dek' and tables_to_check() -> 0 ->> 'key' = 'table-' || c_table('K-01'),
  'with its area and key');

-- Printing a round is what counts as ordering again.
update order_items set is_sent = true where order_id = (select id from c_o where name = 'a');
select c_ok(c_ringing() = '', 'a new round restarts the clock');
set session_replication_role = replica;
update order_items set sent_at = now() - interval '91 minutes' where order_id = (select id from c_o where name = 'a');
set session_replication_role = origin;
select c_ok(c_ringing() = 'K-01', '91 minutes after that round: rings again');

-- A second bill on the table: the newest order of either counts.
insert into c_o values ('a2', c_order('K-01', interval '10 minutes'));
select c_ok(c_ringing() = '', 'a newer order on the same table: quiet');
update orders set created_at = now() - interval '95 minutes' where id = (select id from c_o where name = 'a2');
select c_ok(c_ringing() = 'K-01' and jsonb_array_length(tables_to_check()) = 1
  and jsonb_array_length(tables_to_check() -> 0 -> 'order_ids') = 2, 'two old bills: one entry for the table');

insert into c_o values ('take', c_order(null, interval '2 hours', false));
select c_ok(c_ringing() = 'K-01', 'takeaway never rings');
insert into c_o values ('old', c_order('K-02', interval '13 hours'));
select c_ok(c_ringing() = 'K-01', 'a bill from over 12 hours ago does not ring');
insert into c_o values ('fix', c_order('K-02', interval '2 hours'));
set session_replication_role = replica;
update orders set reopen_seq = 1 where id = (select id from c_o where name = 'fix');
set session_replication_role = origin;
select c_ok(c_ringing() = 'K-01', 'an order being corrected does not ring');
insert into c_o values ('man', c_order(null, interval '2 hours'));
select c_ok(c_ringing() = 'K-01,Teras', 'an order without a table rings on its own');

-- ---------------------------------------------------------------------------
-- 2. Answering
-- ---------------------------------------------------------------------------

set role authenticated;
select c_ok((answer_table_check(array(select id from c_o where name in ('a', 'a2')), true) ->> 'ok')::boolean, 'Masih ada');
reset role;
select c_ok(c_ringing() = 'Teras', 'stops that table only');
update orders set guests_checked_at = now() - interval '89 minutes' where id in (select id from c_o where name in ('a', 'a2'));
select c_ok(c_ringing() = 'Teras', '89 minutes after the check: quiet');
update orders set guests_checked_at = now() - interval '91 minutes' where id in (select id from c_o where name in ('a', 'a2'));
select c_ok(c_ringing() = 'K-01,Teras', '91 minutes after the check: rings again');

set role authenticated;
select c_ok((answer_table_check(array(select id from c_o where name in ('a', 'a2')), false) ->> 'ok')::boolean, 'Sudah pergi');
reset role;
select c_ok(c_ringing() = 'Teras', 'stops the table');
select c_ok((select closed_at from tables where label = 'K-01') is not null and table_open_reason(c_table('K-01')) is null, 'and closes it');
select c_ok((select count(*) from orders where id in (select id from c_o where name in ('a', 'a2')) and status = 'unpaid') = 2,
  'the bills stay unpaid');
select open_table(c_table('K-01'));
select c_ok(c_ringing() = 'Teras', 'opening the table for the next guests does not bring the old bill back');
insert into c_o values ('next', c_order('K-01', interval '0'));
update orders set created_at = now() - interval '91 minutes' where id = (select id from c_o where name = 'next');
select c_ok(c_ringing() = 'K-01,Teras' and (select x -> 'order_ids' from jsonb_array_elements(tables_to_check()) x
  where x ->> 'label' = 'K-01') = to_jsonb(array(select id from c_o where name = 'next')), 'the next guests ring for their own bill only');

select c_ok((answer_table_check(array(select id from c_o where name = 'man'), false) ->> 'ok')::boolean, 'Sudah pergi works without a table');
select c_ok(c_ringing() = 'K-01', 'and stops it');
select c_ok(answer_table_check(array[-1]::bigint[], true) ->> 'reason' = 'order_not_open', 'an unknown order is told so');

-- An answer about the old bill, while the next guests already have theirs.
insert into c_o values ('b1', c_order('K-03', interval '2 hours')), ('b2', c_order('K-03', interval '1 minute'));
select answer_table_check(array(select id from c_o where name = 'b1'), false);
select c_ok(table_open_reason(c_table('K-03')) = 'order', 'a table with a newer order is not closed under the next guests');

-- Tutup meja also silences.
select close_table(c_table('K-01'));
select c_ok(c_ringing() = '', 'Tutup meja stops it');
select open_table(c_table('K-01'));

-- ---------------------------------------------------------------------------
-- 3. Switching it off
-- ---------------------------------------------------------------------------

select c_ok(c_ringing() = 'K-01', 'ringing again to switch off');
set role authenticated;
select set_tables_check_alarm(array[c_table('K-01'), c_table('K-02')], false);
reset role;
select c_ok(c_ringing() = '', 'off for the table: quiet');
select c_ok((select count(*) from jsonb_array_elements(staff_tables()) t
  where t ->> 'label' like 'K-0%' and not (t ->> 'check_alarm')::boolean) = 2, 'staff_tables says which are off');
select set_tables_check_alarm(array[c_table('K-01')], true);
select c_ok(c_ringing() = 'K-01', 'back on: rings');

set role authenticated;
select c_raises($$select update_table_check_settings(false, null)$$, 'a cashier cannot turn the whole alarm off');
select c_raises($$select * from table_check_groups()$$, 'nor call the internal rule');
select c_raises($$select push_table_checks()$$, 'nor send its push');
select c_raises($$update tables set check_alarm = false$$, 'nor write the table directly');
reset role;
select c_as(:super);
select update_table_check_settings(false, null);
select c_ok(c_ringing() = '', 'off altogether: quiet');
select update_table_check_settings(true, 120);
select c_ok(c_ringing() = '', '120 minutes: quiet at 91');
select c_raises($$select update_table_check_settings(true, 5)$$, '5 minutes is refused');
select update_table_check_settings(null, 90);
select c_ok(c_ringing() = 'K-01', 'back to 90: rings');

select c_as(:owner);
set role authenticated;
select c_raises($$select tables_to_check()$$, 'the owner does not see it');
select c_raises($$select answer_table_check(array[1]::bigint[], true)$$, 'nor answer it');
select c_raises($$select set_tables_check_alarm(array[1]::bigint[], false)$$, 'nor switch tables');
reset role;
select c_as(null);
set role anon;
select c_raises($$select tables_to_check()$$, 'nor does a customer');
select c_raises($$select answer_table_check(array[1]::bigint[], true)$$, 'nor answer it (anon)');
reset role;

-- ---------------------------------------------------------------------------
-- 4. Push
-- ---------------------------------------------------------------------------

insert into auth.sessions (id, user_id) values (:c1, :kasir);
select c_as(:kasir, :c1);
set role authenticated;
select register_push_device('ExponentPushToken[old-app]', 'android');
select register_push_device('ExponentPushToken[new-app]', 'android');
reset role;
select push_tick();
select c_ok(c_pushes() = 0, 'devices without the alarm in their app get nothing');
set role authenticated;
select enable_check_push('ExponentPushToken[new-app]');
reset role;
select push_tick();
select c_ok(c_pushes() = 1 and jsonb_array_length(c_last()) = 1 and c_last() -> 0 ->> 'to' = 'ExponentPushToken[new-app]',
  'only the new app rings');
select c_ok(c_last() -> 0 ->> 'channelId' = 'check-v1' and c_last() -> 0 ->> 'title' = 'Cek meja'
  and c_last() -> 0 ->> 'body' = 'C Dek · K-01 (91 mnt). Belum ada pesanan baru.', 'and says which table');
select push_tick();
select c_ok(c_pushes() = 1, 'a minute later: quiet');
update push_sends set sent_at = sent_at - interval '10 minutes';
select push_tick();
select c_ok(c_pushes() = 2, 'ten minutes later: again');

-- Another table crossing the line rings at once, both in one message.
insert into c_o values ('m2', c_order(null, interval '100 minutes'));
select push_tick();
select c_ok(c_pushes() = 3 and c_last() -> 0 ->> 'title' = 'Cek 2 meja', 'a second table rings at once');
select push_tick();
select c_ok(c_pushes() = 3, 'then quiet');

update push_sends set sent_at = sent_at - interval '10 minutes';
select answer_table_check(array(select id from c_o where name = 'm2'), true);
update orders set created_at = now() - interval '151 minutes' where id = (select id from c_o where name = 'next');
select push_tick();
select c_ok(c_pushes() = 3, 'an hour unanswered: locked tablets go quiet');
select c_ok(c_ringing() = 'K-01', 'but the app still lists it');

do $$ begin raise notice 'all table check tests passed'; end $$;
