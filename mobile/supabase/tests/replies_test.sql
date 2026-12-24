-- Rule tests for the cashier's replies to customers (20261224140000).
--
-- Run like the other tests: against a throwaway local Postgres holding every
-- migration, stubs.sql and fixtures.sql. It creates its own tables, menu and
-- orders; never run it against a real database. Every check raises on failure,
-- so the final "all reply tests passed" notice is the pass condition.

\set ON_ERROR_STOP 1
reset role;

create or replace function b_ok(p_cond boolean, p_msg text) returns void
language plpgsql as $$
begin
  if p_cond is distinct from true then raise exception 'FAILED: %', p_msg; end if;
  raise notice 'ok: %', p_msg;
end $$;

create or replace function b_raises(p_sql text, p_msg text) returns void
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

-- Act as a user; null is the customer.
create or replace function b_as(p_user uuid) returns void
language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', coalesce(p_user::text, ''), false);
  perform set_config('request.jwt.claims',
    case when p_user is null then '' else jsonb_build_object('sub', p_user, 'aal', 'aal1')::text end, false);
end $$;
grant execute on function b_ok(boolean, text), b_raises(text, text) to anon, authenticated;

set session_replication_role = replica;
insert into auth.users(id, email) values
  ('00000000-0000-0000-0000-0000000000b4', 'dapur-b@x'), ('00000000-0000-0000-0000-0000000000b5', 'baru-b@x');
insert into profiles(id, role, name) values
  ('00000000-0000-0000-0000-0000000000b4', 'kitchen', 'Dapur B'), ('00000000-0000-0000-0000-0000000000b5', 'pending', 'Baru B')
on conflict (id) do update set role = excluded.role;
set session_replication_role = origin;

insert into menus (name, price, category, cogs_mode, manual_cogs) values ('B Jus Alpukat', 25000, 'Juice', 'manual', 5000);
insert into tables (label) values ('B Meja 1'), ('B Meja 2');
update qr_settings set enabled = true, calls_enabled = true, opens_at = '00:00', closes_at = '00:00';

create temporary table b as
select (select token from tables where label = 'B Meja 1') as tok1,
       (select token from tables where label = 'B Meja 2') as tok2,
       (select jsonb_build_array(jsonb_build_object('menu_id', id, 'quantity', 2)) from menus where name = 'B Jus Alpukat') as items,
       null::uuid as req, null::uuid as req2, null::uuid as call, null::bigint as ord;
grant select, update on b to anon, authenticated;
create or replace function b_req() returns bigint language sql security definer as
  $$ select id from public.table_requests where public_id = (select req from b) $$;
create or replace function b_call() returns bigint language sql security definer as
  $$ select id from public.table_calls where public_id = (select call from b) $$;

-- Two customers at table 1, and a request.
select b_as(null);
set role anon;
update b set req = (public.submit_table_order(tok1, items, 'Budi') ->> 'request_id')::uuid;
update b set req2 = (public.submit_table_order(tok1, items, 'Sari') ->> 'request_id')::uuid;
update b set call = (public.submit_table_call(tok1, 'bill') ->> 'call_id')::uuid;
select b_ok((select req is not null and req2 is not null and call is not null from b), 'two orders and a request sent');
select b_ok(public.table_replies((select tok1 from b), array[(select req from b)]) = '{"ok": true, "more": true, "replies": []}',
  'waiting, not answered: no reply yet, keep asking');

-- The customer cannot write a reply, whatever they try.
select b_raises($$select public.reply_table_request(1, 'x')$$, 'anon cannot reply to an order');
select b_raises($$select public.reply_table_order(1, 'x')$$, 'anon cannot reply to an accepted order');
select b_raises($$select public.reply_table_call(1, 'x')$$, 'anon cannot reply to a request');
select b_raises($$select reply from public.table_requests$$, 'anon cannot read the replies directly');
select b_raises($$select reply from public.table_calls$$, 'anon cannot read the call replies directly');
reset role;

-- Neither can kitchen, owner or an account without a role.
select b_as('00000000-0000-0000-0000-0000000000b4'); set role authenticated;
select b_raises($$select public.reply_table_request(b_req(), 'x')$$, 'kitchen cannot reply');
reset role; select b_as('00000000-0000-0000-0000-00000000000b'); set role authenticated;
select b_raises($$select public.reply_table_request(b_req(), 'x')$$, 'owner cannot reply');
select b_raises($$select public.reply_table_call(b_call(), 'x')$$, 'owner cannot reply to a request');
reset role; select b_as('00000000-0000-0000-0000-0000000000b5'); set role authenticated;
select b_raises($$select public.reply_table_order(1, 'x')$$, 'pending account cannot reply');
reset role;

-- The cashier, to a waiting order.
select b_as('00000000-0000-0000-0000-00000000000c');
set role authenticated;
select b_raises($$update public.table_requests set reply = 'x'$$, 'cashier cannot write a reply directly');
select b_ok(public.reply_table_request(b_req(), '   ') ->> 'reason' = 'empty', 'an empty reply is refused');
select b_ok(public.reply_table_request(-1, 'x') ->> 'reason' = 'not_found', 'an unknown order is refused');
select b_ok((public.reply_table_request(b_req(), E'Alpukat habis,\x1b mau ganti apa?') ->> 'ok')::boolean, 'cashier replies to a waiting order');
select b_ok((select reply = 'Alpukat habis,  mau ganti apa?' from table_requests where id = b_req()),
  'control characters are cleaned');
select b_ok((select status = 'pending' and replied_by = '00000000-0000-0000-0000-00000000000c' and replied_at is not null
             from table_requests where id = b_req()), 'it still waits, and who replied is kept');
select b_ok((public.reply_table_request(b_req(), repeat('a', 500)) ->> 'ok')::boolean, 'a long reply is accepted');
select b_ok((select length(reply) = 120 from table_requests where id = b_req()), 'and cut at 120');
select b_ok((public.reply_table_request(b_req(), 'Mau ganti mangga?') ->> 'ok')::boolean, 'a second reply replaces the first');
reset role;

-- Who can read it: the token and that order's own id, both.
select b_as(null);
set role anon;
select b_ok(public.table_replies((select tok1 from b), array[(select req from b)]) -> 'replies' -> 0 ->> 'text' = 'Mau ganti mangga?',
  'the phone that ordered sees the reply');
select b_ok(jsonb_array_length(public.table_replies((select tok1 from b), array[(select req2 from b)]) -> 'replies') = 0,
  'another phone at the same table does not');
select b_ok(public.table_replies((select tok2 from b), array[(select req from b)]) = '{"ok": true, "more": false, "replies": []}',
  'not with another table''s token');
select b_ok(jsonb_array_length(public.table_replies((select tok1 from b)) -> 'replies') = 0, 'nothing without an id');
select b_ok(jsonb_array_length(public.table_replies((select tok1 from b), '{}', array[(select req from b)]) -> 'replies') = 0,
  'an order''s id is not a request''s id');
select b_ok(public.table_replies('salah', array[(select req from b)]) ->> 'reason' = 'invalid_table', 'wrong token');
select b_ok(public.table_replies(null, null, null) ->> 'reason' = 'invalid_table', 'no token');
select b_ok((public.table_replies((select tok1 from b), null, null) ->> 'more')::boolean = false, 'null ids are fine');
select b_ok((public.table_request_status((select tok1 from b), (select req from b)) ->> 'status') = 'pending',
  'the older status function is unchanged');
reset role;

-- After accepting: both phones on the order hear it.
select b_as('00000000-0000-0000-0000-00000000000c');
set role authenticated;
update b set ord = (public.accept_table_request(b_req(), null, true) ->> 'order_id')::bigint;
select b_ok(public.reply_table_request(b_req(), 'x') ->> 'reason' = 'not_pending', 'an accepted order is answered through the order');
select public.accept_table_request((select id from table_requests where public_id = (select req2 from b)), (select ord from b), true);
select b_ok(public.reply_table_order((select ord from b), 'Sekitar 20 menit lagi') = '{"ok": true, "phones": 2}', 'cashier replies to the accepted order');
select b_ok(public.reply_table_order((select ord from b), ' ') ->> 'reason' = 'empty', 'an empty order reply is refused');
select b_ok(public.reply_table_order(-1, 'x') ->> 'reason' = 'not_found', 'an unknown order is refused');
reset role;
insert into orders (customer_name, seat, discount, is_dine_in) values ('B Kasir', 'B', 0, true);
select b_as('00000000-0000-0000-0000-00000000000c');
set role authenticated;
select b_ok(public.reply_table_order((select max(id) from orders), 'x') ->> 'reason' = 'no_phone', 'an order made at the till has no phone to answer');
reset role;
select b_as(null);
set role anon;
select b_ok((select bool_and(public.table_replies(b.tok1, array[i]) -> 'replies' -> 0 ->> 'text' = 'Sekitar 20 menit lagi')
             from b, unnest(array[b.req, b.req2]) i), 'both phones on the order see it');
reset role;

-- Over when the order is paid, or after three hours.
update table_requests set replied_at = now() - interval '181 minutes' where id = b_req();
select b_ok(jsonb_array_length(public.table_replies((select tok1 from b), array[(select req from b)]) -> 'replies') = 0, 'gone after three hours');
update table_requests set replied_at = now() where id = b_req();
select set_config('app.pin_verified', 'true', false);
update orders set status = 'paid', paid_at = now() where id = (select ord from b);
select b_ok(public.table_replies((select tok1 from b), array[(select req from b)]) = '{"ok": true, "more": false, "replies": []}', 'gone once paid, and nothing more to ask');
select b_as('00000000-0000-0000-0000-00000000000c');
set role authenticated;
select b_ok(public.reply_table_order((select ord from b), 'x') ->> 'reason' = 'order_not_open', 'a paid order cannot be answered');

-- A request (the bill, cutlery, ...).
select b_ok((public.reply_table_call(b_call(), 'Sekitar 5 menit lagi') ->> 'ok')::boolean, 'cashier replies to a request');
select b_ok((select status = 'pending' from table_calls where id = b_call()), 'which does not accept it');
select public.set_table_call_status(b_call(), 'rejected');
select b_ok(public.reply_table_call(b_call(), 'x') ->> 'reason' = 'already_handled', 'a closed request cannot be answered');
reset role;
select b_as(null);
set role anon;
select b_ok((select r -> 'replies' -> 0 ->> 'text' = 'Sekitar 5 menit lagi' and r -> 'replies' -> 0 ->> 'call_kind' = 'bill' and not (r ->> 'more')::boolean
             from (select public.table_replies((select tok1 from b), '{}', array[(select call from b)]) r) x),
  'still seen just after it was rejected');
select b_ok(jsonb_array_length(public.table_replies((select tok2 from b), '{}', array[(select call from b)]) -> 'replies') = 0,
  'a request''s reply: not with another table''s token');
reset role;
update table_calls set closed_at = now() - interval '31 minutes' where id = b_call();
select b_ok(jsonb_array_length(public.table_replies((select tok1 from b), '{}', array[(select call from b)]) -> 'replies') = 0, 'gone half an hour after');

do $$ begin raise notice 'all reply tests passed'; end $$;
