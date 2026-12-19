-- Sample data for the LOCAL test stack only (`supabase start` / `supabase db reset`).
-- Never run this against the live project.
--
-- Staff accounts are created through the local Auth API (see .env.test.local);
-- this file only gives them their roles, so it is safe to re-run.

-- ---------------------------------------------------------------------------
-- Roles for the test accounts (*@papper.test). baru@ stays 'pending'.
-- ---------------------------------------------------------------------------
update public.profiles p
set role = v.role, name = v.name,
    pin_hash = case when v.role = 'superadmin'
                    then extensions.crypt('123456', extensions.gen_salt('bf')) end
from auth.users u
join (values
  ('superadmin@papper.test', 'superadmin', 'Test Superadmin'),
  ('owner@papper.test',      'owner',      'Test Owner'),
  ('admin@papper.test',      'admin',      'Test Admin'),
  ('kasir@papper.test',      'cashier',    'Test Kasir'),
  ('dapur@papper.test',      'kitchen',    'Dapur & Bar'),
  ('baru@papper.test',       'pending',    'Akun Baru')
) as v(email, role, name) on v.email = u.email
where p.id = u.id;

-- ---------------------------------------------------------------------------
-- Stock (countable) and bahan non-stok
-- ---------------------------------------------------------------------------
insert into public.stock (name, quantity, unit, price_per_unit) values
  ('Biji Kopi',     3000, 'gram', 300),
  ('Susu UHT',      8000, 'ml',    20),
  ('Gula Aren',     2000, 'ml',    40),
  ('Es Batu',      10000, 'gram',   2),
  ('Ayam Fillet',   4000, 'gram',  60),
  ('Beras',        10000, 'gram',  14),
  ('Telur',           60, 'pcs', 2500),
  ('Roti Burger',     30, 'pcs', 3500),
  ('Daging Patty',    25, 'pcs', 9000),
  ('Spaghetti',     3000, 'gram',  40),
  ('Coklat Bubuk',  1000, 'gram', 120),
  ('Tumbler',         20, 'pcs', 22000),
  ('Croissant',       15, 'pcs', 7000);

insert into public.non_stock_items (name, unit, price_per_unit, portions_per_unit) values
  ('Bumbu Marinasi Ayam', 'batch', 60000, 40),
  ('Saus Pasta',          'batch', 45000, 25),
  ('Garam & Lada',        'pack',  15000, 200);

-- ---------------------------------------------------------------------------
-- Menus with recipes
-- ---------------------------------------------------------------------------
insert into public.menus (name, price, category, cogs_mode) values
  ('Kopi Susu Aren',     25000, 'Coffee',    'ingredients'),
  ('Americano',          22000, 'Coffee',    'ingredients'),
  ('Cafe Latte',         28000, 'Coffee',    'ingredients'),
  ('Es Coklat',          26000, 'Drinks',    'ingredients'),
  ('Milkshake Coklat',   32000, 'Milkshake', 'ingredients'),
  ('Jus Jeruk',          20000, 'Juice',     'manual'),
  ('Nasi Ayam Bakar',    38000, 'Ayam',      'ingredients'),
  ('Nasi Goreng',        32000, 'Nasi',      'ingredients'),
  ('Beef Burger',        48000, 'Burger',    'ingredients'),
  ('Spaghetti Bolognese',42000, 'Pasta',     'ingredients'),
  ('French Fries',       22000, 'Snacks',    'manual'),
  ('Croissant Butter',   24000, 'Pastry',    'ingredients'),
  ('Brownies',           25000, 'Dessert',   'manual'),
  ('Extra Shot',          6000, 'Additions', 'ingredients'),
  ('Member Baru',        50000, 'Lain Lain', 'ingredients');

update public.menus set manual_cogs = 6000  where name = 'Jus Jeruk';
update public.menus set manual_cogs = 7000  where name = 'French Fries';
update public.menus set manual_cogs = 9000  where name = 'Brownies';

insert into public.menu_ingredients (menu_id, stock_id, quantity)
select m.id, s.id, r.qty
from (values
  ('Kopi Susu Aren', 'Biji Kopi', 18), ('Kopi Susu Aren', 'Susu UHT', 150), ('Kopi Susu Aren', 'Gula Aren', 25), ('Kopi Susu Aren', 'Es Batu', 120),
  ('Americano', 'Biji Kopi', 18), ('Americano', 'Es Batu', 120),
  ('Cafe Latte', 'Biji Kopi', 18), ('Cafe Latte', 'Susu UHT', 200),
  ('Es Coklat', 'Coklat Bubuk', 30), ('Es Coklat', 'Susu UHT', 200), ('Es Coklat', 'Es Batu', 120),
  ('Milkshake Coklat', 'Coklat Bubuk', 35), ('Milkshake Coklat', 'Susu UHT', 250),
  ('Nasi Ayam Bakar', 'Ayam Fillet', 150), ('Nasi Ayam Bakar', 'Beras', 150),
  ('Nasi Goreng', 'Beras', 200), ('Nasi Goreng', 'Telur', 1),
  ('Beef Burger', 'Roti Burger', 1), ('Beef Burger', 'Daging Patty', 1),
  ('Spaghetti Bolognese', 'Spaghetti', 120),
  ('Croissant Butter', 'Croissant', 1),
  ('Extra Shot', 'Biji Kopi', 18),
  ('Member Baru', 'Tumbler', 1)
) as r(menu, stock, qty)
join public.menus m on m.name = r.menu
join public.stock s on s.name = r.stock;

insert into public.menu_non_stock_items (menu_id, non_stock_item_id, portions)
select m.id, n.id, r.portions
from (values
  ('Nasi Ayam Bakar', 'Bumbu Marinasi Ayam', 1),
  ('Nasi Ayam Bakar', 'Garam & Lada', 1),
  ('Nasi Goreng', 'Garam & Lada', 1),
  ('Spaghetti Bolognese', 'Saus Pasta', 1)
) as r(menu, item, portions)
join public.menus m on m.name = r.menu
join public.non_stock_items n on n.name = r.item;

update public.member_settings
set membership_menu_id = (select id from public.menus where name = 'Member Baru');

-- ---------------------------------------------------------------------------
-- Tables for QR ordering: the café's real seating, 48 seats in 8 areas, in
-- the café's order. Tokens are generated by the column default.
-- ---------------------------------------------------------------------------
insert into public.table_areas (name, sort_order) values
  ('Area Bar', 1),
  ('Deck Atas', 2),
  ('Gazebo Atas', 3),
  ('Gazebo Bawah', 4),
  ('Area Jurang', 5),
  ('Area Lesehan 1', 6),
  ('Area Lesehan 2', 7),
  ('Cottage', 8);

-- sort_order is the café's walking order within each area, the order of the
-- rows below: Area Jurang is J1-01, J2-01, J3-01 .. J3-05, J4-01 .. J4-05,
-- then DS-01 .. DS-03 (not alphabetical).
insert into public.tables (label, area_id, sort_order)
select s.prefix || lpad(g::text, s.pad, '0'), a.id,
       row_number() over (partition by a.id order by s.seq, g)
from (values
  (1,  'Area Bar',       'B-',  1,  5, 2),
  (2,  'Deck Atas',      'D-',  1,  5, 2),
  (3,  'Gazebo Atas',    'GA-', 1,  2, 2),
  (4,  'Gazebo Bawah',   'GB-', 1,  3, 2),
  (5,  'Area Jurang',    'J1-', 1,  1, 2),
  (6,  'Area Jurang',    'J2-', 1,  1, 2),
  (7,  'Area Jurang',    'J3-', 1,  5, 2),
  (8,  'Area Jurang',    'J4-', 1,  5, 2),
  (9,  'Area Jurang',    'DS-', 1,  3, 2),
  (10, 'Area Lesehan 1', 'L1-', 1, 10, 2),
  (11, 'Area Lesehan 2', 'L2-', 1,  5, 2),
  (12, 'Cottage',        'C',   1,  3, 1)  -- C1, C2, C3: no leading zero
) as s(seq, area, prefix, first, last, pad)
join public.table_areas a on a.name = s.area
cross join lateral generate_series(s.first, s.last) g;

-- Open all day so testing is not cut off by the clock.
update public.qr_settings set opens_at = '00:00', closes_at = '23:59';

-- ---------------------------------------------------------------------------
-- Two weeks of paid history, so the owner reports and Penjualan have numbers.
-- Inserted with triggers off: stock is not deducted for these.
-- ---------------------------------------------------------------------------
set session_replication_role = replica;

do $$
declare
  d date;
  n integer;
  v_order bigint;
  v_gross integer;
  v_at timestamptz;
  v_menu record;
  v_method text;
  k integer;
begin
  perform setseed(0.42);
  for d in select generate_series(current_date - 14, current_date - 1, interval '1 day')::date loop
    for n in 1 .. 5 + floor(random() * 6)::int loop
      v_at := (d + time '11:00' + (random() * interval '9 hours')) at time zone 'Asia/Jakarta';
      insert into public.orders (customer_name, seat, status, created_at, is_dine_in, daily_number, tax, paid_at)
      values ('Tamu ' || n, case when random() < 0.7 then 'B-0' || (1 + floor(random() * 5)::int) else 'Take away' end,
              'paid', v_at, random() < 0.7, n, 10, v_at + interval '40 minutes')
      returning id into v_order;

      v_gross := 0;
      for k in 1 .. 1 + floor(random() * 4)::int loop
        select id, name, price, category into v_menu
        from public.menus where name <> 'Member Baru' order by random() limit 1;
        insert into public.order_items (order_id, menu_id, name, price, quantity, is_sent, print_batch,
                                        is_stock_deducted, stock_deducted_qty)
        values (v_order, v_menu.id, v_menu.name, v_menu.price, 1, true, 1, true, 1);
        v_gross := v_gross + v_menu.price;
      end loop;

      v_method := (array['Cash', 'QRIS', 'QRIS', 'Debit', 'Bank Transfer'])[1 + floor(random() * 5)::int];
      insert into public.order_payments (order_id, customer_num, amount, amount_tendered, method_of_payment, created_at)
      values (v_order, 1, floor(v_gross * 1.1 + 0.5)::int, null, v_method, v_at + interval '40 minutes');
    end loop;
  end loop;
end $$;

-- A few purchases for Pembelian.
insert into public.expenses (name, quantity, price_per_unit, expense_date, stock_id)
select s.name, r.qty, s.price_per_unit, now() - (r.days || ' days')::interval, s.id
from (values ('Biji Kopi', 1000, 10), ('Susu UHT', 6000, 7), ('Ayam Fillet', 3000, 4), ('Tumbler', 20, 12)) as r(stock, qty, days)
join public.stock s on s.name = r.stock;

insert into public.expenses (name, quantity, price_per_unit, expense_date, non_stock_item_id)
select n.name, 2, n.price_per_unit, now() - interval '5 days', n.id
from public.non_stock_items n where n.name = 'Bumbu Marinasi Ayam';

-- ---------------------------------------------------------------------------
-- Members: one active with 5 stamps (one sale from a reward), one with a
-- birthday this week, one whose membership has run out.
-- ---------------------------------------------------------------------------
do $$
declare
  v_member bigint;
  v_order bigint;
  r record;
  i integer;
begin
  for r in select * from (values
    ('Rina Member',     '6281200000001', date '1995-03-14', 5,  30),
    ('Budi Ulang Tahun','6281200000002', (current_date + 2 - interval '28 years')::date, 1, 60),
    ('Sari Habis',      '6281200000003', date '1990-07-01', 0, 400)
  ) as t(name, phone, birthday, stamps, joined_days_ago)
  loop
    insert into public.members (name, phone, birthday, promo_consent, consent_at, created_at)
    values (r.name, r.phone, r.birthday, true, now(), now() - (r.joined_days_ago || ' days')::interval)
    returning id into v_member;

    insert into public.orders (customer_name, seat, status, created_at, is_dine_in, tax, paid_at, member_id)
    values (r.name, 'Take away', 'paid', now() - (r.joined_days_ago || ' days')::interval, false, 0,
            now() - (r.joined_days_ago || ' days')::interval, v_member)
    returning id into v_order;
    insert into public.order_items (order_id, menu_id, name, price, quantity, is_sent, is_stock_deducted, stock_deducted_qty)
    select v_order, id, name, price, 1, true, true, 1 from public.menus where name = 'Member Baru';
    insert into public.order_payments (order_id, customer_num, amount, method_of_payment, created_at)
    values (v_order, 1, 50000, 'Cash', now() - (r.joined_days_ago || ' days')::interval);
    insert into public.member_periods (member_id, order_id, starts_at, ends_at)
    values (v_member, v_order,
            now() - (r.joined_days_ago || ' days')::interval,
            now() - (r.joined_days_ago || ' days')::interval + interval '365 days');

    for i in 1 .. r.stamps loop
      insert into public.orders (customer_name, seat, status, created_at, is_dine_in, tax, paid_at, member_id)
      values (r.name, 'D-02', 'paid', now() - ((r.joined_days_ago - i * 3) || ' days')::interval, true, 10,
              now() - ((r.joined_days_ago - i * 3) || ' days')::interval, v_member)
      returning id into v_order;
      insert into public.order_items (order_id, menu_id, name, price, quantity, is_sent, is_stock_deducted, stock_deducted_qty)
      select v_order, id, name, price, 1, true, true, 1 from public.menus where name = 'Beef Burger';
      insert into public.order_items (order_id, menu_id, name, price, quantity, is_sent, is_stock_deducted, stock_deducted_qty)
      select v_order, id, name, price, 2, true, true, 2 from public.menus where name = 'Cafe Latte';
      insert into public.order_payments (order_id, customer_num, amount, method_of_payment, created_at)
      values (v_order, 1, floor((48000 + 56000) * 1.1 + 0.5)::int, 'QRIS', now() - ((r.joined_days_ago - i * 3) || ' days')::interval);
      insert into public.member_stamps (member_id, order_id, order_total, earned_at)
      values (v_member, v_order, floor((48000 + 56000) * 1.1 + 0.5)::int, now() - ((r.joined_days_ago - i * 3) || ' days')::interval);
    end loop;
  end loop;
end $$;

-- Structured member promos: one running this month, one planned for next month.
insert into public.member_promos (month, title, description, discount_type, discount_value, categories)
values (date_trunc('month', current_date)::date, 'Milkshake 20%', 'Diskon 20% semua Milkshake untuk member', 'percent', 20, array['Milkshake']);
insert into public.member_promos (month, title, description, discount_type, discount_value, categories,
                                  days, time_from, time_to, per_member_limit)
values ((date_trunc('month', current_date) + interval '1 month')::date, 'Kopi beli 1 gratis 1',
        'Hari kerja jam 14.00-17.00, sekali per member per bulan', 'bogo', 100, array['Coffee'],
        array[1, 2, 3, 4, 5]::smallint[], '14:00', '17:00', 1);

-- Daily numbers for the member orders above (the trigger was off).
update public.orders o
set daily_number = 50 + x.rn
from (select id, row_number() over (partition by (created_at at time zone 'Asia/Jakarta')::date order by created_at) rn
      from public.orders where daily_number is null) x
where o.id = x.id;

set session_replication_role = origin;
