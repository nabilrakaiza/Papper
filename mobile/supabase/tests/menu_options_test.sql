-- Rule tests for sauces, syrups and toppings that run out (20261226100000).
--
-- Run like the other tests: against a throwaway local Postgres holding every
-- migration, stubs.sql and fixtures.sql. Never run it against a real database.
-- Every check raises on failure, so the final "all menu option tests passed"
-- notice is the pass condition.

\set ON_ERROR_STOP 1
reset role;

create or replace function o_ok(p_cond boolean, p_msg text) returns void
language plpgsql as $$
begin
  if p_cond is distinct from true then raise exception 'FAILED: %', p_msg; end if;
  raise notice 'ok: %', p_msg;
end $$;

create or replace function o_raises(p_sql text, p_msg text) returns void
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

create or replace function o_as(p_user uuid) returns void
language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', coalesce(p_user::text, ''), false);
  perform set_config('request.jwt.claims',
    case when p_user is null then '' else jsonb_build_object('sub', p_user, 'aal', 'aal1')::text end, false);
end $$;
grant execute on function o_ok(boolean, text), o_raises(text, text) to anon, authenticated;

-- Open around the clock, so the result does not depend on when this runs.
update qr_settings set enabled = true, opens_at = '00:00', closes_at = '23:59:59';
insert into menus (name, price, category, cogs_mode, manual_cogs) values ('O Steak', 55000, 'Steak', 'manual', 20000);
insert into tables (label) values ('O Meja 1'), ('O Meja 2'), ('O Meja 3');
create temporary table o as
select (select id from menus where name = 'O Steak') as steak,
       (select token from tables where label = 'O Meja 1') as t1,
       (select token from tables where label = 'O Meja 2') as t2,
       (select token from tables where label = 'O Meja 3') as t3;
grant select on o to anon, authenticated;
-- One line of the steak, with whatever the page adds to it.
create or replace function o_send(p_token text, p_extra jsonb) returns jsonb language sql as
  $$ select public.submit_table_order(p_token, jsonb_build_array(
       jsonb_build_object('menu_id', (select steak from o), 'quantity', 1, 'note', 'Mushroom') || p_extra), 'Tes') $$;
grant execute on function o_send(text, jsonb) to anon;

select o_ok((select count(*) = 12 and bool_and(available) from menu_options), 'twelve options, all available');

select o_as(null);
set role anon;
select o_ok(public.qr_menu((select t1 from o)) -> 'options_out' = '[]'::jsonb, 'nothing is out');
select o_raises($$select * from public.menu_options$$, 'anon cannot read the table');
select o_raises($$select public.set_menu_option_available('saus-mushroom', false)$$, 'anon cannot switch');
select o_ok((o_send((select t1 from o), '{"options": ["saus-mushroom"]}') ->> 'ok')::boolean, 'an available sauce is accepted');
reset role;

-- Who may switch.
select o_as('00000000-0000-0000-0000-00000000000b');
set role authenticated;
select o_ok((select count(*) = 12 from menu_options), 'owner may read');
select o_raises($$select public.set_menu_option_available('saus-mushroom', false)$$, 'owner cannot switch');
reset role;
select o_as('00000000-0000-0000-0000-00000000000c');
set role authenticated;
select o_raises($$update public.menu_options set available = false$$, 'cashier cannot write the table');
select o_ok((public.set_menu_option_available('saus-mushroom', false) ->> 'ok')::boolean, 'cashier marks Mushroom out');
select o_ok((public.set_menu_option_available('saus-mushroom', false) ->> 'ok')::boolean, 'twice keeps it out');
select o_ok(public.set_menu_option_available('tidak-ada', false) ->> 'reason' = 'not_found', 'an unknown option is reported');
select o_ok(public.set_menu_option_available('saus-mushroom', null) ->> 'reason' = 'invalid', 'null is not a state');
reset role;
select o_ok((select not available and updated_by = '00000000-0000-0000-0000-00000000000c' from menu_options where id = 'saus-mushroom')
  and (select count(*) = 11 from menu_options where available), 'only Mushroom is out, and who did it is kept');

-- The customer.
select o_as(null);
set role anon;
select o_ok(public.qr_menu((select t1 from o)) -> 'options_out' = '["saus-mushroom"]'::jsonb, 'the page is told');
select o_ok((select r ->> 'reason' = 'option_unavailable' and r ->> 'option' = 'saus-mushroom' and r ->> 'option_name' = 'Mushroom'
                and (r ->> 'menu_id')::bigint = (select steak from o)
             from o_send((select t2 from o), '{"options": ["saus-mushroom"]}') r), 'a sauce that ran out is refused, by name');
reset role;
select o_ok(not exists (select 1 from table_requests r join tables t on t.id = r.table_id where t.label = 'O Meja 2'),
  'a refused order leaves nothing behind');
set role anon;
select o_ok((o_send((select t2 from o), '{"options": ["saus-barbeque"]}') ->> 'ok')::boolean, 'another sauce still works');
select o_ok((o_send((select t2 from o), '{}') ->> 'ok')::boolean, 'an older page without options still works');
select o_ok((o_send((select t3 from o), '{"options": ["belum-ada", 5]}') ->> 'ok')::boolean, 'an unknown option is ignored');
select o_ok(o_send((select t3 from o), '{"options": "saus-mushroom"}') ->> 'reason' = 'invalid_items', 'options must be a list');
select o_ok(o_send((select t3 from o), '{"options": null}') ->> 'reason' = 'invalid_items', 'null is not a list');
reset role;

-- Back in stock.
select o_as('00000000-0000-0000-0000-00000000000d');
set role authenticated;
select o_ok((public.set_menu_option_available('saus-mushroom', true) ->> 'ok')::boolean, 'admin marks it available');
reset role;
select o_as(null);
set role anon;
select o_ok(public.qr_menu((select t1 from o)) -> 'options_out' = '[]'::jsonb, 'the page offers it again');
select o_ok((o_send((select t3 from o), '{"options": ["saus-mushroom"]}') ->> 'ok')::boolean, 'and it can be ordered');
reset role;

do $$ begin raise notice 'all menu option tests passed'; end $$;
