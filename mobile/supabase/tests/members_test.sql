-- Rule tests for the member system (20261209180000, 20261209180100,
-- 20261212100700).
--
-- Run against a throwaway local Postgres holding every migration and the
-- Supabase stubs described in docs/development.md (#testing-migrations-locally), and the
-- staff accounts from fixtures.sql (a superadmin with PIN 123456, a cashier, an owner):
--
--   psql -h 127.0.0.1 -p <port> -U postgres -v ON_ERROR_STOP=1 -f members_test.sql
--
-- It creates its own menus and members and leaves them behind; never run it
-- against a real database. Every check raises on failure, so reaching the
-- final "all member tests passed" notice is the pass condition.

\set ON_ERROR_STOP 1
reset role;

-- ---------------------------------------------------------------------------
-- Fixtures (as postgres)
-- ---------------------------------------------------------------------------

do $$
begin
  if not exists (select 1 from profiles where role = 'superadmin' and pin_hash is not null)
     or not exists (select 1 from profiles where role = 'cashier')
     or not exists (select 1 from profiles where role = 'owner') then
    raise exception 'needs a superadmin with PIN 123456, a cashier and an owner profile';
  end if;
end $$;

insert into menus (name, price, category, available, is_active) values
  ('T Member Baru', 50000,  'Lain Lain', true, true),
  ('T Kopi',        28000,  'Coffee',    true, true),
  ('T Kue Mahal',   55000,  'Dessert',   true, true),
  ('T Steak',       120000, 'Steak',     true, true),
  ('T Pas 100',     100000, 'Steak',     true, true),
  ('T Teh',         15000,  'Drinks',    true, true),
  ('T Nasi',        20000,  'Nasi',      true, true);

update member_settings set membership_menu_id = (select id from menus where name = 'T Member Baru');

create or replace function t_ok(p_cond boolean, p_msg text) returns void
language plpgsql as $$
begin
  if p_cond is distinct from true then raise exception 'FAILED: %', p_msg; end if;
  raise notice 'ok: %', p_msg;
end $$;

create or replace function t_raises(p_sql text, p_msg text) returns void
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

-- An open order with the named menus (one row each, quantity 1).
create or replace function t_order(p_member bigint, p_menus text[], p_disc int default 0, p_tax int default 10)
returns bigint language plpgsql as $$
declare o bigint; n text;
begin
  insert into orders (customer_name, seat, discount, tax, is_dine_in, member_id)
  values ('Test', 'T1', p_disc, p_tax, true, p_member) returning id into o;
  foreach n in array p_menus loop
    insert into order_items (order_id, menu_id, name, price, quantity, is_sent, is_cancelled, print_batch)
    select o, id, name, price, 1, false, false, 1 from menus where name = n;
  end loop;
  return o;
end $$;

create or replace function t_item(p_order bigint, p_menu text) returns bigint
language sql as $$
  select oi.id from order_items oi where oi.order_id = p_order and oi.name = p_menu
  order by oi.id limit 1;
$$;

-- Pays the order the way markPaid does: payment row first, then close.
create or replace function t_pay(p_order bigint) returns bigint
language plpgsql as $$
declare v_total bigint; v_round int; v_due bigint;
begin
  select order_total(coalesce(sum(price * quantity - discount_amount), 0), o.discount, o.tax), o.reopen_seq
    into v_total, v_round
  from orders o left join order_items oi on oi.order_id = o.id
  where o.id = p_order group by o.id;
  v_due := v_total - (select coalesce(sum(amount), 0) from order_payments where order_id = p_order);
  -- A correction that moves no money writes no row (order_payments refuses one).
  if v_round = 0 or v_due <> 0 then
    insert into order_payments (order_id, customer_num, amount, method_of_payment, reopen_seq)
    values (p_order, 1, v_due, 'Cash', v_round);
  end if;
  update orders set status = 'paid' where id = p_order;
  return v_total;
end $$;

create or replace function t_apply(p_order bigint, p_menu text, p_kind text) returns jsonb
language sql as $$ select apply_member_benefit(t_item(p_order, p_menu), p_kind); $$;

create or replace function t_card(p_member bigint) returns jsonb
language sql as $$ select member_card(p_member); $$;

grant execute on function t_ok(boolean, text), t_raises(text, text), t_order(bigint, text[], int, int),
  t_item(bigint, text), t_pay(bigint), t_apply(bigint, text, text), t_card(bigint) to authenticated;

-- Act as the cashier from here on.
select set_config('request.jwt.claim.sub', (select id::text from profiles where role = 'cashier' limit 1), false);
set role authenticated;

-- ---------------------------------------------------------------------------
-- Registration
-- ---------------------------------------------------------------------------

do $$
declare r jsonb; m bigint;
begin
  r := register_member('Tanpa izin', '0812-3456-7890', null, true);
  perform t_ok(r->>'reason' = 'no_data_consent', 'no data consent: refused (old app call)');
  r := register_member('Tanpa izin', '0812-3456-7890', null, true, false);
  perform t_ok(r->>'reason' = 'no_data_consent', 'data consent unticked: refused');
  perform t_ok(not exists (select 1 from members where name = 'Tanpa izin'), 'nothing stored without data consent');
  r := register_member('Ani', '0812-3456-7890', date '1990-01-01', true, true);
  perform t_ok((r->>'ok')::boolean, 'register a member');
  m := (r->>'member_id')::bigint;
  perform t_ok((select phone from members where id = m) = '6281234567890', 'phone normalised to 62...');
  perform t_ok((select data_consent_at is not null and consent_at is not null from members where id = m),
               'data consent and promo consent both recorded');
  r := register_member('Ani lagi', '+62 812 3456 7890', null, false, true);
  perform t_ok(r->>'reason' = 'phone_taken' and (r->>'member_id')::bigint = m, 'same number in another format is refused');
  perform t_ok(register_member('X', '123', null, false, true)->>'reason' = 'invalid_phone', 'short number refused');
  perform t_ok(t_card(m)->>'status' = 'pending', 'unpaid member is pending');
  perform t_raises('insert into members (name, phone) values (''Hack'', ''6281111111111'')', 'direct insert into members refused');
end $$;

-- ---------------------------------------------------------------------------
-- Joining: Member Baru + welcome drink
-- ---------------------------------------------------------------------------

do $$
declare m bigint := (select id from members where name = 'Ani'); o bigint; r jsonb; c jsonb;
begin
  o := t_order(m, array['T Member Baru', 'T Kopi', 'T Teh']);
  perform t_ok(t_apply(o, 'T Teh', 'tumbler')->>'reason' = 'not_active', 'tumbler refused before membership is paid');
  perform t_ok(t_apply(o, 'T Member Baru', 'welcome')->>'reason' = 'not_eligible', 'welcome only on a drink');
  r := t_apply(o, 'T Kopi', 'welcome');
  perform t_ok((r->>'ok')::boolean and (r->>'amount')::int = 28000, 'welcome drink free');
  perform t_ok(t_apply(o, 'T Teh', 'welcome')->>'reason' = 'already_used', 'one welcome drink per membership order');
  perform t_ok(t_pay(o) = 71500, 'joining order total: (50000+28000-28000+15000)*1.1');
  c := t_card(m);
  perform t_ok(c->>'status' = 'active', 'member active after payment');
  perform t_ok((c->>'stamps')::int = 0, 'membership line excluded from stamp total (15000*1.1 < 100k)');
  perform t_ok((c->>'expires_at')::timestamptz between now() + interval '364 days' and now() + interval '366 days', 'expires in a year');
end $$;

-- ---------------------------------------------------------------------------
-- Stamps
-- ---------------------------------------------------------------------------

do $$
declare m bigint := (select id from members where name = 'Ani'); o bigint;
begin
  o := t_order(m, array['T Steak']);                    -- 132000
  perform t_pay(o);
  perform t_ok((t_card(m)->>'stamps')::int = 1, 'stamp for a 132k order');

  o := t_order(m, array['T Pas 100'], 0, 0);            -- exactly 100000
  perform t_pay(o);
  perform t_ok((t_card(m)->>'stamps')::int = 1, 'no stamp at exactly 100k');

  o := t_order(m, array['T Pas 100', 'T Teh'], 13, 0);  -- 115000 * 0.87 = 100050
  perform t_pay(o);
  perform t_ok((t_card(m)->>'stamps')::int = 2, 'stamp just over 100k after the order discount');

  o := t_order(m, array['T Pas 100', 'T Teh'], 13, 0);  -- tumbler: 112000 * 0.87 = 97440
  perform t_ok((t_apply(o, 'T Teh', 'tumbler')->>'amount')::int = 3000, 'tumbler discount 3000');
  perform t_ok(t_apply(o, 'T Pas 100', 'tumbler')->>'reason' in ('already_applied', 'not_eligible', 'already_used'), 'one tumbler per order');
  perform t_ok(t_pay(o) = 97440, 'tumbler comes off before the % and tax');
  perform t_ok((t_card(m)->>'stamps')::int = 2, 'line discount counts against the stamp threshold');
end $$;

-- ---------------------------------------------------------------------------
-- The benefit columns cannot be written directly
-- ---------------------------------------------------------------------------

do $$
declare m bigint := (select id from members where name = 'Ani'); o bigint;
begin
  o := t_order(m, array['T Kopi']);
  perform t_raises(format('update order_items set discount_amount = 1000, discount_kind = %L where order_id = %s', 'reward', o),
                   'direct discount write refused');
  perform t_raises(format('insert into order_items (order_id, menu_id, name, price, quantity, print_batch, discount_amount, discount_kind)
                           select %s, id, name, price, 1, 1, 5000, %L from menus where name = %L', o, 'reward', 'T Kopi'),
                   'insert with a discount refused');
  perform t_ok((t_apply(o, 'T Kopi', 'tumbler')->>'ok')::boolean, 'tumbler applied');
  perform t_raises(format('update order_items set price = 1 where id = %s', t_item(o, 'T Kopi')),
                   'repricing a discounted line refused');
  perform t_ok((remove_member_benefit(t_item(o, 'T Kopi'))->>'ok')::boolean, 'benefit removed');
  perform t_ok((select discount_amount from order_items where id = t_item(o, 'T Kopi')) = 0, 'discount cleared');
  perform t_ok((t_apply(o, 'T Kopi', 'tumbler')->>'ok')::boolean, 'tumbler re-applied');
  perform t_pay(o);
  perform t_ok(remove_member_benefit(t_item(o, 'T Kopi'))->>'reason' = 'order_closed', 'benefit frozen once paid');
  perform t_raises(format('update orders set member_id = null where id = %s', o), 'member frozen once paid');
end $$;

-- Even postgres without the flag cannot change the discount on a paid order.
reset role;
select t_raises(format('update order_items set discount_amount = 0, discount_kind = null where order_id = %s and discount_kind is not null',
                       (select max(id) from orders)), 'paid discount locked for any direct write');
select set_config('request.jwt.claim.sub', (select id::text from profiles where role = 'cashier' limit 1), false);
set role authenticated;

-- ---------------------------------------------------------------------------
-- Rewards: 6 stamps, reserved on apply, returned on cancel
-- ---------------------------------------------------------------------------

do $$
declare m bigint := (select id from members where name = 'Ani'); o bigint; o2 bigint; i int; r jsonb;
begin
  for i in 1..4 loop
    o := t_order(m, array['T Steak']); perform t_pay(o);
  end loop;
  perform t_ok((t_card(m)->>'stamps')::int = 6, 'six stamps');
  perform t_ok((t_card(m)->>'reward_available')::boolean, 'reward available at six');

  o := t_order(m, array['T Kue Mahal', 'T Nasi']);
  perform t_ok(t_apply(o, 'T Nasi', 'reward')->>'reason' = 'not_eligible', 'reward not on food');
  r := t_apply(o, 'T Kue Mahal', 'reward');
  perform t_ok((r->>'amount')::int = 40000, 'reward capped at 40000 on a 55000 dessert');
  perform t_ok((t_card(m)->>'stamps')::int = 0, 'stamps reserved as soon as the reward is applied');

  o2 := t_order(m, array['T Kopi']);
  perform t_ok(t_apply(o2, 'T Kopi', 'reward')->>'reason' = 'not_enough_stamps', 'same reward cannot be spent twice across open orders');
  perform t_raises(format('update orders set member_id = null where id = %s', o), 'member cannot be unlinked under a benefit');

  r := cancel_order_with_pin_v2(o, '123456');
  perform t_ok((r->>'ok')::boolean, 'order cancelled with PIN');
  perform t_ok((t_card(m)->>'stamps')::int = 6, 'cancelling returns the reward');

  perform t_ok((t_apply(o2, 'T Kopi', 'reward')->>'amount')::int = 28000, 'reward on a cheaper drink covers its price');
  perform t_pay(o2);
  perform t_ok((t_card(m)->>'stamps')::int = 0, 'reward spent');
end $$;

-- ---------------------------------------------------------------------------
-- Corrections cannot farm stamps
-- ---------------------------------------------------------------------------

do $$
declare m bigint := (select id from members where name = 'Ani'); o bigint; r jsonb;
begin
  o := t_order(m, array['T Steak']);
  perform t_pay(o);
  perform t_ok((t_card(m)->>'stamps')::int = 1, 'stamp earned');

  r := reopen_order_with_pin(o, '123456');
  perform t_ok((r->>'ok')::boolean, 'order reopened with PIN');
  perform t_ok((t_card(m)->>'stamps')::int = 0, 'stamp withdrawn while reopened');

  perform t_pay(o);
  perform t_ok((t_card(m)->>'stamps')::int = 1, 'repaid unchanged: one stamp, not two');

  r := reopen_order_with_pin(o, '123456');
  delete from order_items where order_id = o;
  insert into order_items (order_id, menu_id, name, price, quantity, print_batch)
  select o, id, name, price, 1, 1 from menus where name = 'T Nasi';
  perform t_pay(o);
  perform t_ok((t_card(m)->>'stamps')::int = 0, 'corrected below 100k: stamp gone');
end $$;

-- ---------------------------------------------------------------------------
-- Birthday
-- ---------------------------------------------------------------------------

do $$
begin
  perform t_ok(days_to_birthday(date '2000-02-29', date '2027-02-28') = 0, '29 Feb falls on 28 Feb');
  perform t_ok(days_to_birthday(date '1990-12-30', date '2027-01-02') = -3, 'birthday window wraps the year');
  perform t_ok(days_to_birthday(date '1990-01-03', date '2026-12-30') = 4, 'and the other way');
end $$;

do $$
declare
  today date := (now() at time zone 'Asia/Jakarta')::date;
  b bigint; late bigint; o bigint; r jsonb;
begin
  b    := (register_member('Budi', '081200000001', make_date(1991, extract(month from today - 7)::int, extract(day from today - 7)::int), false, true)->>'member_id')::bigint;
  late := (register_member('Cici', '081200000002', make_date(1991, extract(month from today + 8)::int, extract(day from today + 8)::int), false, true)->>'member_id')::bigint;

  o := t_order(b, array['T Member Baru']); perform t_pay(o);
  o := t_order(late, array['T Member Baru']); perform t_pay(o);

  perform t_ok((t_card(b)->>'birthday_available')::boolean, 'birthday 7 days ago is in the window');
  perform t_ok(not (t_card(late)->>'birthday_available')::boolean, 'birthday 8 days ahead is not');

  o := t_order(late, array['T Kopi']);
  perform t_ok(t_apply(o, 'T Kopi', 'birthday')->>'reason' = 'not_birthday', 'outside the window refused');

  o := t_order(b, array['T Kue Mahal']);
  perform t_ok((t_apply(o, 'T Kue Mahal', 'birthday')->>'amount')::int = 40000, 'birthday treat capped');
  perform t_pay(o);
  o := t_order(b, array['T Kopi']);
  perform t_ok(t_apply(o, 'T Kopi', 'birthday')->>'reason' = 'already_used', 'one birthday per membership year');

  perform t_ok(update_member(b, p_birthday => date '1991-06-01')->>'reason' = 'birthday_locked', 'cashier cannot move a birthday');
end $$;

-- ---------------------------------------------------------------------------
-- Renewal chains; lapsed members earn nothing
-- ---------------------------------------------------------------------------

do $$
declare m bigint := (select id from members where name = 'Ani'); o bigint; before_end timestamptz;
begin
  before_end := (t_card(m)->>'expires_at')::timestamptz;
  o := t_order(m, array['T Member Baru']); perform t_pay(o);
  perform t_ok((t_card(m)->>'expires_at')::timestamptz = before_end + interval '365 days', 'early renewal adds a year to the current end');
end $$;

reset role;
update member_periods set starts_at = now() - interval '400 days', ends_at = now() - interval '1 day'
where member_id = (select id from members where name = 'Cici');
select set_config('request.jwt.claim.sub', (select id::text from profiles where role = 'cashier' limit 1), false);
set role authenticated;

do $$
declare m bigint := (select id from members where name = 'Cici'); o bigint;
begin
  perform t_ok(t_card(m)->>'status' = 'expired', 'lapsed member shows expired');
  o := t_order(m, array['T Steak']); perform t_pay(o);
  perform t_ok((t_card(m)->>'stamps')::int = 0, 'no stamp while expired');
  o := t_order(m, array['T Kopi']);
  perform t_ok(t_apply(o, 'T Kopi', 'tumbler')->>'reason' = 'not_active', 'no tumbler discount while expired');
  o := t_order(m, array['T Member Baru']); perform t_pay(o);
  perform t_ok(t_card(m)->>'status' = 'active', 'renewal after a lapse reactivates');
  perform t_ok((t_card(m)->>'expires_at')::timestamptz > now() + interval '364 days', 'and starts from now');
end $$;

-- ---------------------------------------------------------------------------
-- Owner: reads aggregates, writes nothing, sees no personal data
-- ---------------------------------------------------------------------------

reset role;
select set_config('request.jwt.claim.sub', (select id::text from profiles where role = 'owner' limit 1), false);
set role authenticated;

do $$
declare r jsonb;
begin
  perform t_raises('select register_member(''O'', ''081299999999'', null, false, true)', 'owner cannot register');
  perform t_raises('select member_card(1)', 'owner cannot read a member card');
  perform t_ok(caller_role() = 'owner', 'acting as the owner');
  perform t_ok((select count(*) from members) = 0, 'owner sees no member rows');
  r := owner_member_report(current_date - 1, current_date + 1);
  perform t_ok((r->'members'->>'total')::int >= 3, 'owner member report counts members');
  perform t_ok((r->'benefits'->'reward'->>'amount')::int = 28000, 'owner report: paid reward rupiah');
  perform t_ok((r->'benefits'->'welcome'->>'count')::int = 1, 'owner report: welcome drinks');
  perform t_raises('update member_settings set reward_cap = 1', 'owner cannot change settings');
end $$;

-- Sales report line discounts add up to the benefit report.
reset role;
select set_config('request.jwt.claim.sub', (select id::text from profiles where role = 'superadmin' limit 1), false);
set role authenticated;
do $$
declare s jsonb; b jsonb;
begin
  s := owner_sales_report(current_date - 1, current_date + 1);
  b := owner_member_report(current_date - 1, current_date + 1);
  perform t_ok((s->'summary'->>'line_discount')::bigint
               = (select sum((v->>'amount')::bigint) from jsonb_each(b->'benefits') e(k, v)),
               'sales report line_discount equals the benefit total');
  perform t_ok((s->'summary'->>'gross')::bigint - (s->'summary'->>'line_discount')::bigint
               - (s->'summary'->>'discount')::bigint = (s->'summary'->>'net')::bigint,
               'gross - line_discount - discount = net');
  update member_settings set reward_cap = 35000;
  perform t_ok((select reward_cap from member_settings) = 35000, 'superadmin can change the cap');
  update member_settings set reward_cap = 40000;
end $$;

-- Erasing a member clears both consents along with the data.
do $$
declare m bigint;
begin
  m := (register_member('Hapus Saya', '081277777777', date '1995-05-05', true, true)->>'member_id')::bigint;
  perform t_ok((erase_member(m)->>'ok')::boolean, 'superadmin erases a member');
  perform t_ok((select phone is null and birthday is null and data_consent_at is null
                       and consent_at is null and not promo_consent from members where id = m),
               'erased: data and both consents cleared');
end $$;

reset role;
do $$ begin raise notice 'all member tests passed'; end $$;
