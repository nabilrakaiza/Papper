-- Rule tests for the member system (20261209180000, 20261209180100,
-- 20261212100700, 20261212110000, 20261224120000).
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
  ('T Croissant',   25000,  'Pastry',    true, true),
  ('T Kopi',        28000,  'Coffee',    true, true),
  ('T Kue Mahal',   55000,  'Dessert',   true, true),
  ('T Steak',       120000, 'Steak',     true, true),
  ('T Pas 100',     100000, 'Steak',     true, true),
  ('T Teh',         15000,  'Drinks',    true, true),
  ('T Nasi',        20000,  'Nasi',      true, true),
  ('T Paket',       90000,  'Paketan',   true, true),
  ('T Extra',       6000,   'Additions', true, true);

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
  perform t_ok(t_card(m)->>'status' = 'active' and t_card(m)->>'expires_at' is null,
               'registering is joining: active at once, no expiry');
  perform t_ok((t_card(m)->>'stamps')::int = 0, 'and starts with no stamps');
  perform t_raises('insert into members (name, phone) values (''Hack'', ''6281111111111'')', 'direct insert into members refused');
end $$;

-- ---------------------------------------------------------------------------
-- Settings the free scheme starts with
-- ---------------------------------------------------------------------------

do $$
declare v member_settings := (select x from member_settings x);
begin
  perform t_ok(v.stamp_every = 100000 and v.stamps_per_reward = 10 and v.reward_cap = 40000,
               '1 stamp per 100000, 10 stamps a voucher, worth 40000');
  perform t_ok(not v.reward_categories && array['Pastry', 'Paketan', 'Additions'], 'no voucher on pastries, packages or add-ons');
  perform t_ok(v.reward_categories @> array['Nasi', 'Ayam', 'Sapi', 'Udang', 'Ikan', 'Steak', 'Burger', 'Pasta', 'Snacks',
                                            'Coffee', 'Drinks', 'Milkshake', 'Juice', 'Dessert'], 'but on everything else');
  perform t_ok(v.birthday_min_spend = 200000, 'birthday voucher needs an order of 200000');
  perform t_ok(v.membership_menu_id is null, 'nothing is sold as a membership');
end $$;

-- The mechanics below are tested at other rates than the cafe's, which also
-- shows that the settings are what decides. The cafe's own come last.
reset role;
update member_settings set stamp_every = 50000, stamps_per_reward = 15, birthday_min_spend = 100000;
set role authenticated;

-- ---------------------------------------------------------------------------
-- Stamps: one per full 50000 of the final total
-- ---------------------------------------------------------------------------

do $$
declare m bigint := (select id from members where name = 'Ani'); o bigint; h jsonb;
begin
  o := t_order(m, array['T Steak']);                    -- 132000
  perform t_ok((t_card(m)->>'stamps')::int = 0, 'nothing before the order is paid');
  perform t_pay(o);
  perform t_ok((t_card(m)->>'stamps')::int = 2, '132000 earns 2');
  h := member_history(m)->'stamps'->0;
  perform t_ok((h->>'stamps')::int = 2 and (h->>'order_total')::int = 132000, 'history says how many and for what total');

  o := t_order(m, array['T Pas 100'], 50, 0);           -- exactly 50000
  perform t_pay(o);
  perform t_ok((t_card(m)->>'stamps')::int = 3, 'exactly 50000 earns 1, after the order discount');

  o := t_order(m, array['T Kopi', 'T Nasi'], 0, 0);     -- 48000
  perform t_pay(o);
  perform t_ok((t_card(m)->>'stamps')::int = 3, '48000 earns none');

  o := t_order(m, array['T Kopi', 'T Nasi'], 0, 10);    -- 52800
  perform t_pay(o);
  perform t_ok((t_card(m)->>'stamps')::int = 4, 'tax counts: 48000 + 10% earns 1');

  o := t_order(null, array['T Steak']);
  perform t_pay(o);
  perform t_ok(not exists (select 1 from orders where id = o and member_id is not null)
               and (t_card(m)->>'stamps')::int = 4, 'an order without a member earns nobody anything');
end $$;

-- The paid membership's benefits are gone, politely, for builds that still ask.
do $$
declare m bigint := (select id from members where name = 'Ani'); o bigint;
begin
  o := t_order(m, array['T Kopi']);
  perform t_ok(t_apply(o, 'T Kopi', 'tumbler')->>'reason' = 'not_eligible', 'no tumbler discount');
  perform t_ok(t_apply(o, 'T Kopi', 'welcome')->>'reason' = 'not_eligible', 'no package drink');
  perform t_raises(format('select apply_member_benefit(%s, %L)', t_item(o, 'T Kopi'), 'gratis'), 'unknown benefit refused');
  perform t_raises(format('select apply_member_benefit(%s, null)', t_item(o, 'T Kopi')), 'no benefit named, refused');
end $$;

-- ---------------------------------------------------------------------------
-- The benefit columns cannot be written directly
-- ---------------------------------------------------------------------------

do $$
declare
  today date := (now() at time zone 'Asia/Jakarta')::date;
  m bigint; o bigint;
begin
  -- A member with a treat to give: their birthday is today.
  m := (register_member('Kolom', '081200000010', make_date(1992, extract(month from today)::int, least(extract(day from today)::int, 28)), false, true)->>'member_id')::bigint;
  o := t_order(m, array['T Kopi', 'T Steak']);
  perform t_raises(format('update order_items set discount_amount = 1000, discount_kind = %L where order_id = %s', 'reward', o),
                   'direct discount write refused');
  perform t_raises(format('insert into order_items (order_id, menu_id, name, price, quantity, print_batch, discount_amount, discount_kind)
                           select %s, id, name, price, 1, 1, 5000, %L from menus where name = %L', o, 'reward', 'T Kopi'),
                   'insert with a discount refused');
  perform t_ok((t_apply(o, 'T Kopi', 'birthday')->>'ok')::boolean, 'benefit applied');
  perform t_raises(format('update order_items set price = 1 where id = %s', t_item(o, 'T Kopi')),
                   'repricing a discounted line refused');
  perform t_ok((remove_member_benefit(t_item(o, 'T Kopi'))->>'ok')::boolean, 'benefit removed');
  perform t_ok((select discount_amount from order_items where id = t_item(o, 'T Kopi')) = 0, 'discount cleared');
  perform t_ok((t_apply(o, 'T Kopi', 'birthday')->>'ok')::boolean, 'removing gives the treat back');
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
-- Rewards: 15 stamps, reserved on apply, returned on cancel
-- ---------------------------------------------------------------------------

do $$
declare m bigint := (select id from members where name = 'Ani'); o bigint; o2 bigint; i int; r jsonb;
begin
  for i in 1..5 loop
    o := t_order(m, array['T Steak']); perform t_pay(o);
  end loop;
  perform t_ok((t_card(m)->>'stamps')::int = 14 and not (t_card(m)->>'reward_available')::boolean, '14 stamps: not yet');
  o := t_order(m, array['T Kopi']);
  perform t_ok(t_apply(o, 'T Kopi', 'reward')->>'reason' = 'not_enough_stamps', 'reward refused at 14');

  o := t_order(m, array['T Steak']); perform t_pay(o);
  perform t_ok((t_card(m)->>'stamps')::int = 16 and (t_card(m)->>'reward_available')::boolean, 'reward available at 16');

  o := t_order(m, array['T Kue Mahal', 'T Nasi', 'T Croissant']);
  perform t_ok(t_apply(o, 'T Croissant', 'reward')->>'reason' = 'not_eligible', 'reward not on a pastry');
  r := t_apply(o, 'T Nasi', 'reward');
  perform t_ok((r->>'amount')::int = 20000, 'reward on food');
  r := remove_member_benefit(t_item(o, 'T Nasi'));
  perform t_ok((t_card(m)->>'stamps')::int = 16, 'removing it returns the stamps');
  r := t_apply(o, 'T Kue Mahal', 'reward');
  perform t_ok((r->>'amount')::int = 40000, 'reward capped at 40000 on a 55000 dessert');
  perform t_ok((t_card(m)->>'stamps')::int = 1, '15 stamps reserved as soon as it is applied, the rest kept');

  o2 := t_order(m, array['T Kopi']);
  perform t_ok(t_apply(o2, 'T Kopi', 'reward')->>'reason' = 'not_enough_stamps', 'same reward cannot be spent twice across open orders');
  perform t_raises(format('update orders set member_id = null where id = %s', o), 'member cannot be unlinked under a benefit');

  r := cancel_order_with_pin_v2(o, '123456');
  perform t_ok((r->>'ok')::boolean, 'order cancelled with PIN');
  perform t_ok((t_card(m)->>'stamps')::int = 16, 'cancelling returns the reward');

  perform t_ok((t_apply(o2, 'T Kopi', 'reward')->>'amount')::int = 28000, 'reward on a cheaper drink covers its price');
  perform t_pay(o2);
  perform t_ok((t_card(m)->>'stamps')::int = 1, 'reward spent; a free order earns nothing');
end $$;

-- ---------------------------------------------------------------------------
-- Corrections cannot farm stamps
-- ---------------------------------------------------------------------------

do $$
declare m bigint := (select id from members where name = 'Ani'); o bigint; r jsonb;
begin
  o := t_order(m, array['T Steak']);
  perform t_pay(o);
  perform t_ok((t_card(m)->>'stamps')::int = 3, 'stamps earned');

  r := reopen_order_with_pin(o, '123456');
  perform t_ok((r->>'ok')::boolean, 'order reopened with PIN');
  perform t_ok((t_card(m)->>'stamps')::int = 1, 'stamps withdrawn while reopened');

  perform t_pay(o);
  perform t_ok((t_card(m)->>'stamps')::int = 3, 'repaid unchanged: the same 2, not 4');

  r := reopen_order_with_pin(o, '123456');
  delete from order_items where order_id = o;
  insert into order_items (order_id, menu_id, name, price, quantity, print_batch)
  select o, id, name, price, 3, 1 from menus where name = 'T Nasi';   -- 66000
  perform t_pay(o);
  perform t_ok((t_card(m)->>'stamps')::int = 2, 'corrected to 66000: 1 stamp instead of 2');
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
  b bigint; late bigint; none bigint; o bigint; r jsonb;
begin
  b    := (register_member('Budi', '081200000001', make_date(1991, extract(month from today - 7)::int, extract(day from today - 7)::int), false, true)->>'member_id')::bigint;
  late := (register_member('Cici', '081200000002', make_date(1991, extract(month from today + 8)::int, extract(day from today + 8)::int), false, true)->>'member_id')::bigint;
  none := (register_member('Eka',  '081200000003', null, false, true)->>'member_id')::bigint;

  perform t_ok((t_card(b)->>'birthday_available')::boolean, 'birthday 7 days ago is in the window, on the day they register');
  perform t_ok(not (t_card(late)->>'birthday_available')::boolean, 'birthday 8 days ahead is not');
  perform t_ok(not (t_card(none)->>'birthday_available')::boolean and not (t_card(none)->>'birthday_used')::boolean,
               'no birthday on file, no treat');

  o := t_order(late, array['T Kopi', 'T Steak']);
  perform t_ok(t_apply(o, 'T Kopi', 'birthday')->>'reason' = 'not_birthday', 'outside the window refused');
  o := t_order(none, array['T Kopi', 'T Steak']);
  perform t_ok(t_apply(o, 'T Kopi', 'birthday')->>'reason' = 'not_birthday', 'no birthday on file refused');

  o := t_order(b, array['T Kue Mahal', 'T Kopi']);      -- 83000
  perform t_ok(t_apply(o, 'T Kue Mahal', 'birthday')->>'reason' = 'min_spend', 'under 100000 refused');
  insert into order_items (order_id, menu_id, name, price, quantity, print_batch)
  select o, id, name, 17000, 1, 1 from menus where name = 'T Nasi';   -- exactly 100000 with the treat
  perform t_ok((t_apply(o, 'T Kue Mahal', 'birthday')->>'amount')::int = 40000, 'treat on their first order, capped');
  perform t_ok(t_apply(o, 'T Kopi', 'birthday')->>'reason' = 'already_used', 'one item, not two');
  set constraints member_promo_min_spend immediate;
  perform t_raises(format('delete from order_items where id = %s', t_item(o, 'T Kopi')),
                   'taking the rest off under the treat refused');
  set constraints member_promo_min_spend deferred;
  perform t_pay(o);
  perform t_ok((t_card(b)->>'birthday_used')::boolean, 'card says it is used');
  o := t_order(b, array['T Kopi', 'T Steak']);
  perform t_ok(t_apply(o, 'T Kopi', 'birthday')->>'reason' = 'already_used', 'once per birthday');

  perform t_ok(update_member(b, p_birthday => date '1991-06-01')->>'reason' = 'birthday_locked', 'cashier cannot move a birthday');
end $$;

-- Which birthday a treat belongs to, around New Year, and the year after.
reset role;
do $$
begin
  perform t_ok(member_birthday_year(date '1990-12-30', date '2026-12-28') = 2026
               and member_birthday_year(date '1990-12-30', date '2027-01-02') = 2026,
               'before and after New Year is the same birthday');
  perform t_ok(member_birthday_year(date '1990-01-03', date '2026-12-30') = 2027, 'a January birthday celebrated early is next year''s');
end $$;
update member_redemptions set birthday_year = birthday_year - 1
where kind = 'birthday' and member_id = (select id from members where name = 'Budi');
select set_config('request.jwt.claim.sub', (select id::text from profiles where role = 'cashier' limit 1), false);
set role authenticated;
select t_ok((t_card((select id from members where name = 'Budi'))->>'birthday_available')::boolean,
            'last year''s treat does not block this year''s');

-- ---------------------------------------------------------------------------
-- Promos (20261212110000): planned by a superadmin, priced by the database
-- ---------------------------------------------------------------------------

reset role;

-- A promo for this month (or p_month), covering the named menus and/or categories.
create or replace function t_promo(
  p_title text, p_type text, p_value int, p_menus text[], p_cats text[] default '{}',
  p_month date default null, p_per_member int default null, p_per_order int default null,
  p_min int default null, p_days smallint[] default null, p_from time default null, p_to time default null)
returns bigint language sql as $$
  insert into member_promos (month, title, discount_type, discount_value, menu_ids, categories,
                             per_member_limit, per_order_limit, min_spend, days, time_from, time_to)
  values (coalesce(p_month, jakarta_month()), p_title, p_type, p_value,
          coalesce((select array_agg(id) from menus where name = any (p_menus)), '{}'), p_cats,
          p_per_member, p_per_order, p_min, p_days, p_from, p_to)
  returning id;
$$;

create or replace function t_pid(p_title text) returns bigint
language sql as $$ select id from member_promos where title = p_title; $$;

create or replace function t_promo_apply(p_order bigint, p_menu text, p_title text) returns jsonb
language sql as $$ select apply_member_promo(t_item(p_order, p_menu), t_pid(p_title)); $$;

-- This member's entry for a promo in member_card().promos.
create or replace function t_card_promo(p_member bigint, p_title text) returns jsonb
language sql as $$
  select e from jsonb_array_elements(member_card(p_member)->'promos') e where e->>'title' = p_title;
$$;

create or replace function t_log(p_title text) returns jsonb
language sql as $$ select e from jsonb_array_elements(member_promo_log()) e where e->>'title' = p_title; $$;

grant execute on function t_promo(text, text, int, text[], text[], date, int, int, int, smallint[], time, time),
  t_pid(text), t_promo_apply(bigint, text, text), t_card_promo(bigint, text), t_log(text) to authenticated;

-- History that predates this migration: a free-text note for this month and a
-- structured promo from last month, written the way only a migration could.
set session_replication_role = replica;
insert into member_promos (month, title, description, legacy)
values (jakarta_month(), 'Catatan lama', 'Diskon 10% pastry, manual', true);
insert into member_promos (month, title, discount_type, discount_value, categories)
values ((jakarta_month() - interval '1 month')::date, 'P bulan lalu', 'percent', 10, array['Dessert']);
set session_replication_role = origin;

-- Only a superadmin plans promos.
select set_config('request.jwt.claim.sub', (select id::text from profiles where role = 'cashier' limit 1), false);
set role authenticated;
select t_raises($$select t_promo('X', 'percent', 10, array['T Kopi'])$$, 'cashier cannot create a promo');
reset role;
select set_config('request.jwt.claim.sub', (select id::text from profiles where role = 'admin' limit 1), false);
set role authenticated;
select t_raises($$select t_promo('X', 'percent', 10, array['T Kopi'])$$, 'admin cannot create a promo');
select t_ok((select count(*) from member_promos) >= 2, 'admin can read promos');
reset role;
select set_config('request.jwt.claim.sub', (select id::text from profiles where role = 'superadmin' limit 1), false);
set role authenticated;

do $$
declare
  next_month date := (jakarta_month() + interval '1 month')::date;
  not_today smallint[] := (select array_agg(d)::smallint[] from generate_series(1, 7) d
                           where d <> extract(isodow from now() at time zone 'Asia/Jakarta'));
  p bigint; r jsonb;
begin
  -- The four discount types and the limits.
  perform t_promo('P persen', 'percent', 20, '{}', array['Dessert'], p_per_member => 3);
  perform t_promo('P rupiah', 'amount', 5000, array['T Teh'], p_per_order => 1);
  perform t_promo('P harga',  'price', 20000, array['T Kopi']);
  perform t_promo('P b1g1',   'bogo', 100, array['T Nasi']);
  perform t_promo('P minimal', 'percent', 10, '{}', array['Steak'], p_min => 150000);
  perform t_promo('P bukan hari ini', 'percent', 50, array['T Teh'], p_days => not_today);
  perform t_promo('P jam', 'percent', 50, array['T Teh'], p_days => array[1, 2, 3, 4, 5]::smallint[],
                  p_from => time '14:00', p_to => time '17:00');
  perform t_promo('P akhiri', 'percent', 15, array['T Kopi']);
  perform t_ok(t_pid('P persen') is not null, 'superadmin creates promos for this month, several at once');

  perform t_raises($q$select t_promo('X', 'percent', 0, array['T Kopi'])$q$, 'percent must be 1-100');
  perform t_raises($q$select t_promo('X', 'percent', 101, array['T Kopi'])$q$, 'percent over 100 refused');
  perform t_raises($q$select t_promo('X', 'amount', 1000, '{}')$q$, 'a promo has to cover something');
  perform t_raises($q$select t_promo('X', 'percent', 10, array['T Kopi'], p_from => time '17:00', p_to => time '14:00')$q$,
                   'time window must run forward');
  perform t_raises(format($q$select t_promo('X', 'percent', 10, array['T Kopi'], p_month => %L)$q$,
                          (jakarta_month() - interval '1 month')::date), 'no promo for a month that is over');
  perform t_raises(format($q$insert into member_promos (month, title, discount_type, discount_value, menu_ids)
                             values (%L, 'X', 'percent', 10, array[999999])$q$, next_month),
                   'unknown menu id refused');

  -- Future month: free to edit and delete, nothing to end.
  p := t_promo('P depan', 'percent', 10, array['T Kopi'], p_month => next_month);
  update member_promos set discount_value = 25, per_order_limit = 2, categories = array['Dessert'] where id = p;
  perform t_ok((select discount_value from member_promos where id = p) = 25, 'planned promo can be edited');
  perform t_ok((select updated_by from member_promos where id = p) = auth.uid(), 'edit stamped with who');
  perform t_raises(format('update member_promos set end_reason = %L where id = %s', 'tidak jadi', p),
                   'a planned promo is deleted, not ended');
  perform t_raises(format('update member_promos set month = %L where id = %s',
                          (jakarta_month() - interval '1 month')::date, p), 'cannot move a promo into the past');
  delete from member_promos where id = p;
  perform t_ok(not exists (select 1 from member_promos where id = p), 'planned promo can be deleted');

  -- Started: locked.
  p := t_pid('P akhiri');
  perform t_raises(format('update member_promos set discount_value = 90 where id = %s', p), 'running promo discount locked');
  perform t_raises(format('update member_promos set title = %L where id = %s', 'Baru', p), 'running promo title locked');
  perform t_raises(format('update member_promos set per_member_limit = 9 where id = %s', p), 'running promo limits locked');
  perform t_raises(format('update member_promos set menu_ids = %L where id = %s', '{}', p), 'running promo items locked');
  perform t_raises(format('update member_promos set month = %L where id = %s', next_month, p), 'running promo month locked');
  perform t_raises(format('delete from member_promos where id = %s', p), 'running promo cannot be deleted');
  perform t_raises(format('update member_promos set end_reason = %L, discount_value = 90 where id = %s', 'stok habis', p),
                   'ending cannot sneak in another change');
  perform t_raises(format('select end_member_promo(%s, %L)', p, ' '), 'ending needs a reason');

  -- Past and legacy: read-only.
  perform t_raises(format('update member_promos set end_reason = %L where id = %s', 'x', t_pid('P bulan lalu')),
                   'last month''s promo cannot be ended');
  perform t_raises(format('update member_promos set discount_value = 50 where id = %s', t_pid('P bulan lalu')),
                   'last month''s promo cannot be edited');
  perform t_raises(format('update member_promos set title = %L where id = %s', 'x', t_pid('Catatan lama')),
                   'legacy note cannot be edited');
  perform t_raises($q$insert into member_promos (month, title, legacy) values (jakarta_month(), 'x', true)$q$,
                   'no new legacy notes');
end $$;

-- The window, at fixed moments (14 Dec 2026 is a Monday, 19 Dec a Saturday).
do $$
declare p member_promos := (select x from member_promos x where title = 'P jam');
begin
  perform t_ok(extract(isodow from timestamp '2026-12-14') = 1, '14 Dec 2026 is a Monday');
  perform t_ok(member_promo_in_window(p, timestamptz '2026-12-14 15:00+07'), 'Monday 15:00 is inside 14:00-17:00');
  perform t_ok(member_promo_in_window(p, timestamptz '2026-12-14 14:00+07'), 'the window starts at 14:00');
  perform t_ok(not member_promo_in_window(p, timestamptz '2026-12-14 17:00+07'), 'and ends before 17:00');
  perform t_ok(not member_promo_in_window(p, timestamptz '2026-12-14 13:59+07'), '13:59 is outside');
  perform t_ok(member_promo_in_window(p, timestamptz '2026-12-14 08:30+00'), 'Jakarta time, not UTC (08:30 UTC = 15:30 WIB)');
  perform t_ok(not member_promo_in_window(p, timestamptz '2026-12-19 15:00+07'), 'Saturday is outside weekdays');
end $$;

-- At the till.
reset role;
select set_config('request.jwt.claim.sub', (select id::text from profiles where role = 'cashier' limit 1), false);
set role authenticated;

do $$
declare
  m bigint := (select id from members where name = 'Ani');
  o bigint; o2 bigint; r jsonb; q jsonb;
begin
  perform t_ok(t_card(m)->'promo'->>'title' = 'Catatan lama', 'the legacy note still shows on the card this month');
  perform t_ok(jsonb_array_length(t_card(m)->'promos') = 8, 'card lists the running promos, not last month''s or the note');
  perform t_ok((t_card_promo(m, 'P persen')->>'left')::int = 3, 'per-member allowance shown');

  -- Percent, per unit, and the per-member limit.
  o := t_order(m, array['T Kue Mahal', 'T Nasi']);
  q := member_promo_quote(o);
  perform t_ok(exists (select 1 from jsonb_array_elements(q->'options') e
                       where (e->>'item_id')::bigint = t_item(o, 'T Kue Mahal')
                         and e->>'title' = 'P persen' and (e->>'amount')::int = 11000),
               'quote offers 20% on the dessert');
  perform t_ok(t_promo_apply(o, 'T Nasi', 'P persen')->>'reason' = 'not_eligible', 'promo only on what it covers');
  r := t_promo_apply(o, 'T Kue Mahal', 'P persen');
  perform t_ok((r->>'ok')::boolean and (r->>'amount')::int = 11000 and (r->>'uses')::int = 1, 'percent: 20% of 55000');
  perform t_ok(t_promo_apply(o, 'T Kue Mahal', 'P persen')->>'reason' = 'already_applied', 'one benefit per line');
  perform t_ok(apply_member_benefit(t_item(o, 'T Kue Mahal'), 'birthday')->>'reason' in ('already_applied', 'not_birthday'),
               'no other benefit on a promo line');
  perform t_ok((select discount_kind from order_items where id = t_item(o, 'T Kue Mahal')) = 'promo', 'line marked promo');
  perform t_raises(format('update order_items set quantity = 2 where id = %s', t_item(o, 'T Kue Mahal')),
                   'promo line quantity frozen');
  perform t_ok(t_pay(o) = 70400, 'promo comes off before tax: (55000 - 11000 + 20000) * 1.1');

  o2 := t_order(m, array['T Kue Mahal']);
  update order_items set quantity = 3 where id = t_item(o2, 'T Kue Mahal');
  r := t_promo_apply(o2, 'T Kue Mahal', 'P persen');
  perform t_ok((r->>'uses')::int = 2 and (r->>'amount')::int = 22000, 'a line of 3 gets the 2 uses left');
  perform t_ok((t_card_promo(m, 'P persen')->>'left')::int = 0, 'allowance used up, open orders included');
  o := t_order(m, array['T Kue Mahal']);
  perform t_ok(t_promo_apply(o, 'T Kue Mahal', 'P persen')->>'reason' = 'member_limit', 'per-member limit');

  -- Cancelling gives the uses back.
  r := cancel_order_with_pin_v2(o2, '123456');
  perform t_ok((r->>'ok')::boolean, 'order with a promo cancelled');
  perform t_ok((t_card_promo(m, 'P persen')->>'left')::int = 2, 'cancelling gives the uses back');
  perform t_ok((t_promo_apply(o, 'T Kue Mahal', 'P persen')->>'uses')::int = 1, 'and they can be used again');
  -- Removing does too.
  perform t_ok((remove_member_benefit(t_item(o, 'T Kue Mahal'))->>'ok')::boolean, 'promo removed');
  perform t_ok((select discount_amount from order_items where id = t_item(o, 'T Kue Mahal')) = 0, 'discount cleared');
  perform t_ok((t_card_promo(m, 'P persen')->>'left')::int = 2, 'removing gives the use back');
  perform t_ok((t_promo_apply(o, 'T Kue Mahal', 'P persen')->>'ok')::boolean, 're-applied');
  perform t_pay(o);

  -- Rupiah off, per-order limit.
  o := t_order(m, array['T Teh', 'T Teh']);
  update order_items set quantity = 2 where id = t_item(o, 'T Teh');
  r := t_promo_apply(o, 'T Teh', 'P rupiah');
  perform t_ok((r->>'uses')::int = 1 and (r->>'amount')::int = 5000, 'rupiah off, one unit under a 1-per-order limit');
  perform t_ok(apply_member_promo((select max(id) from order_items where order_id = o), t_pid('P rupiah'))->>'reason'
               = 'order_limit', 'per-order limit across lines');
  perform t_pay(o);

  -- Special price.
  o := t_order(m, array['T Kopi']);
  perform t_ok((t_promo_apply(o, 'T Kopi', 'P harga')->>'amount')::int = 8000, 'special price: 28000 sold at 20000');
  perform t_pay(o);

  -- Buy one get one.
  o := t_order(m, array['T Nasi']);
  perform t_ok(t_promo_apply(o, 'T Nasi', 'P b1g1')->>'reason' = 'needs_two', 'buy 1 get 1 needs two of the item');
  update order_items set quantity = 3 where id = t_item(o, 'T Nasi');
  r := t_promo_apply(o, 'T Nasi', 'P b1g1');
  perform t_ok((r->>'uses')::int = 1 and (r->>'amount')::int = 20000, 'buy 1 get 1: one free out of three');
  perform t_pay(o);

  -- Minimum spend, checked on apply and held until payment.
  o := t_order(m, array['T Steak']);
  perform t_ok(t_promo_apply(o, 'T Steak', 'P minimal')->>'reason' = 'min_spend', 'under the minimum spend refused');
  perform t_ok(not exists (select 1 from jsonb_array_elements(member_promo_quote(o)->'options') e
                           where e->>'title' = 'P minimal'), 'quote leaves out a promo whose minimum is not met');
  insert into order_items (order_id, menu_id, name, price, quantity, print_batch)
  select o, id, name, price, 1, 1 from menus where name = 'T Pas 100';
  perform t_ok((t_promo_apply(o, 'T Steak', 'P minimal')->>'amount')::int = 12000, 'minimum met: 10% of the steak');
  set constraints member_promo_min_spend immediate;
  perform t_raises(format('delete from order_items where id = %s', t_item(o, 'T Pas 100')),
                   'removing a line under the minimum refused');
  set constraints member_promo_min_spend deferred;
  perform t_pay(o);

  -- Window.
  o := t_order(m, array['T Teh']);
  perform t_ok(t_promo_apply(o, 'T Teh', 'P bukan hari ini')->>'reason' = 'outside_window', 'outside its days refused');
  perform t_ok(not (t_card_promo(m, 'P bukan hari ini')->>'in_window')::boolean, 'card says it is outside its window');
  perform t_pay(o);
end $$;

-- Any registered member, from the first order; never an order without one.
do $$
declare d bigint; o bigint;
begin
  d := (register_member('Dedi', '081200000009', null, false, true)->>'member_id')::bigint;
  o := t_order(d, array['T Kopi']);
  perform t_ok((t_promo_apply(o, 'T Kopi', 'P harga')->>'ok')::boolean, 'a member who just registered gets the promo');
  o := t_order(null, array['T Kopi']);
  perform t_ok(t_promo_apply(o, 'T Kopi', 'P harga')->>'reason' = 'no_member', 'no member, no promo');
end $$;

-- Ending early.
reset role;
select set_config('request.jwt.claim.sub', (select id::text from profiles where role = 'superadmin' limit 1), false);
set role authenticated;
do $$
declare p bigint := t_pid('P akhiri'); r jsonb;
begin
  r := end_member_promo(p, '  Stok kopi habis  ');
  perform t_ok((r->>'ok')::boolean, 'superadmin ends a running promo early');
  perform t_ok((select ended_by from member_promos where id = p) = auth.uid()
               and (select ended_at from member_promos where id = p) > now() - interval '1 minute'
               and (select end_reason from member_promos where id = p) = 'Stok kopi habis',
               'who, when and why are logged');
  perform t_raises(format('select end_member_promo(%s, %L)', p, 'lagi'), 'an ended promo cannot be ended again');
  perform t_raises(format('update member_promos set end_reason = null where id = %s', p), 'nor reopened');
  perform t_ok(t_log('P akhiri')->>'state' = 'ended' and t_log('P akhiri')->>'ended_by_name' = 'Super', 'log shows it ended, by whom');
  perform t_ok(t_log('P bulan lalu')->>'state' = 'finished', 'last month''s promo is in the log');
  perform t_ok((t_log('Catatan lama')->>'legacy')::boolean, 'legacy note is in the log');
end $$;
reset role;
select set_config('request.jwt.claim.sub', (select id::text from profiles where role = 'cashier' limit 1), false);
set role authenticated;
do $$
declare m bigint := (select id from members where name = 'Ani'); o bigint;
begin
  o := t_order(m, array['T Kopi']);
  perform t_ok(t_promo_apply(o, 'T Kopi', 'P akhiri')->>'reason' = 'promo_inactive', 'an ended promo cannot be applied');
  perform t_ok(t_card_promo(m, 'P akhiri') is null, 'and is gone from the card');
  perform t_ok(t_promo_apply(o, 'T Kopi', 'P bulan lalu')->>'reason' = 'promo_inactive', 'nor last month''s');
  perform t_ok(t_promo_apply(o, 'T Kopi', 'Catatan lama')->>'reason' = 'not_found', 'a legacy note is never priced');
  perform t_pay(o);
  -- Log figures: P persen was paid twice (1 use on the first order, 1 on the re-applied one).
  perform t_ok((t_log('P persen')->>'uses')::int = 2 and (t_log('P persen')->>'amount')::int = 22000,
               'log: uses and rupiah on paid orders, cancelled ones left out');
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
  perform t_ok((r->'benefits'->'birthday'->>'count')::int = 2, 'owner report: birthday treats');
  perform t_ok((r->'sales'->>'joins')::int = (r->'members'->>'total')::int
               and (r->'members'->>'active')::int = (r->'members'->>'total')::int, 'everyone registered today is a new, active member');
  perform t_ok((r->>'stamps_earned')::int >= 17, 'owner report adds up stamps, not orders');
  perform t_raises('update member_settings set reward_cap = 1', 'owner cannot change settings');
  -- Promos: 11000 + 11000 (percent) + 5000 + 8000 + 20000 + 12000.
  perform t_ok((r->'benefits'->'promo'->>'amount')::int = 67000, 'owner report: promo rupiah with the other benefits');
  perform t_ok((select (e->>'amount')::int from jsonb_array_elements(r->'promos') e where e->>'title' = 'P persen') = 22000,
               'owner report: per promo');
  perform t_ok((select sum((e->>'amount')::int) from jsonb_array_elements(r->'promos') e) = 67000,
               'per-promo figures add up to the promo benefit');
  perform t_ok(jsonb_array_length(member_promo_log()) >= 8, 'owner can read the promo log');
  perform t_raises(format('update member_promos set end_reason = %L where id = %s', 'owner', t_pid('P harga')),
                   'owner cannot end a promo');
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
  update member_settings set stamp_every = 25000;
  perform t_ok((select stamp_every from member_settings) = 25000, 'and the rupiah per stamp');
  perform t_raises('update member_settings set stamp_every = 0', 'which cannot be zero');
  update member_settings set stamp_every = 100000, stamps_per_reward = 10, birthday_min_spend = 200000;
end $$;

-- ---------------------------------------------------------------------------
-- The voucher at the cafe's own rates
-- ---------------------------------------------------------------------------

reset role;
select set_config('request.jwt.claim.sub', (select id::text from profiles where role = 'cashier' limit 1), false);
set role authenticated;
do $$
declare
  today date := (now() at time zone 'Asia/Jakarta')::date;
  m bigint; o bigint; i int; r jsonb;
begin
  m := (register_member('Voucher', '081200000020', make_date(1992, extract(month from today)::int, least(extract(day from today)::int, 28)), false, true)->>'member_id')::bigint;

  o := t_order(m, array['T Pas 100'], 1, 0); perform t_pay(o);       -- 99000
  perform t_ok((t_card(m)->>'stamps')::int = 0, '99000 earns none');
  o := t_order(m, array['T Pas 100'], 0, 0); perform t_pay(o);       -- 100000
  perform t_ok((t_card(m)->>'stamps')::int = 1, 'exactly 100000 earns 1');

  -- Birthday: 200000 of menu prices, the voucher's item included.
  o := t_order(m, array['T Steak', 'T Kue Mahal', 'T Nasi']);        -- 195000
  perform t_ok(t_apply(o, 'T Steak', 'birthday')->>'reason' = 'min_spend', '195000 is under the birthday minimum');
  insert into order_items (order_id, menu_id, name, price, quantity, print_batch)
  select o, id, name, 5000, 1, 1 from menus where name = 'T Extra';  -- 200000
  perform t_ok(t_apply(o, 'T Extra', 'birthday')->>'reason' = 'not_eligible', 'no voucher on an add-on');
  perform t_ok((t_apply(o, 'T Steak', 'birthday')->>'amount')::int = 40000, 'on a 120000 steak: 40000 off, the customer pays 80000');
  perform t_ok(t_pay(o) = 176000, 'and pays tax on what is left');
  perform t_ok((t_card(m)->>'stamps')::int = 2, 'stamps follow what was paid: 176000 earns 1');

  for i in 1..7 loop
    o := t_order(m, array['T Pas 100'], 0, 0); perform t_pay(o);
  end loop;
  perform t_ok((t_card(m)->>'stamps')::int = 9 and not (t_card(m)->>'reward_available')::boolean, '9 stamps: not yet');
  o := t_order(m, array['T Pas 100'], 0, 0); perform t_pay(o);
  perform t_ok((t_card(m)->>'reward_available')::boolean, '10 stamps: a voucher');

  o := t_order(m, array['T Teh', 'T Croissant', 'T Paket']);
  update order_items set quantity = 2 where id = t_item(o, 'T Teh');
  perform t_ok(t_apply(o, 'T Croissant', 'reward')->>'reason' = 'not_eligible', 'no voucher on a pastry');
  perform t_ok(t_apply(o, 'T Paket', 'reward')->>'reason' = 'not_eligible', 'no voucher on a package');
  r := t_apply(o, 'T Teh', 'reward');
  perform t_ok((r->>'amount')::int = 15000, 'two 15000 teas: one is free, not both');
  perform t_ok(t_apply(o, 'T Teh', 'reward')->>'reason' = 'already_applied'
               and (t_card(m)->>'stamps')::int = 0, 'and the whole voucher is spent');
end $$;

reset role;
select set_config('request.jwt.claim.sub', (select id::text from profiles where role = 'superadmin' limit 1), false);
set role authenticated;

-- Erasing a member clears both consents along with the data.
do $$
declare m bigint;
begin
  m := (register_member('Hapus Saya', '081277777777', date '1995-05-05', true, true)->>'member_id')::bigint;
  perform t_ok((erase_member(m)->>'ok')::boolean, 'superadmin erases a member');
  perform t_ok((select phone is null and birthday is null and data_consent_at is null
                       and consent_at is null and not promo_consent from members where id = m),
               'erased: data and both consents cleared');
  perform t_ok(not (member_card(m)->>'reward_available')::boolean and member_card(m)->>'status' = 'expired',
               'an erased member is no longer active');
end $$;

reset role;
do $$ begin raise notice 'all member tests passed'; end $$;
