-- Free membership: no fee, no expiry. Stamps and a birthday treat.
--
-- The owner simplified the member scheme before it was ever switched on (the
-- live project had no members). What changes:
--
--   * Joining is free. Registering (name + WhatsApp number) is all it takes,
--     and it never runs out. The Rp 50.000 "Member Baru" package, its tumbler,
--     its welcome drink, the tumbler discount and the membership year are gone.
--   * Stamps follow the money spent: one for every full member_settings.
--     stamp_every rupiah of a paid order's final total (after line discounts,
--     the order's discount and tax), instead of one per order over a minimum.
--     A Rp 170.000 bill at Rp 50.000 a stamp earns 3.
--   * 15 stamps buy the reward (was 6), and pastries count as one.
--   * The birthday treat is once per birthday rather than once per membership
--     year, and a customer who registers during their birthday week can use it
--     on that same order. It needs an order of at least birthday_min_spend
--     (Rp 100.000 of menu prices, the free item included), because joining is
--     free and a lone free drink would otherwise be there for the asking.
--
-- Everything is still decided here; the app only displays it.
--
-- Works with the app builds that came before it, so tablets need not all be
-- updated at the same moment. Those builds read columns and keys this scheme
-- no longer uses, so they stay for now: stamp_min_total, tumbler_discount,
-- membership_days, drink_categories and membership_menu_id on
-- member_settings, the member_periods table, and status / expires_at /
-- periods in the RPC results. They can be dropped once no old build is left.
-- The new build does need this migration (it reads stamp_every): apply it
-- first.

-- ---------------------------------------------------------------------------
-- 1. Settings
-- ---------------------------------------------------------------------------

-- The new rates are written only the first time, so replaying this file never
-- undoes what a superadmin has set since.
do $$
begin
  if not exists (select 1 from information_schema.columns
                 where table_schema = 'public' and table_name = 'member_settings'
                   and column_name = 'stamp_every') then
    alter table public.member_settings
      add column stamp_every integer not null default 50000 check (stamp_every > 0);

    update public.member_settings set
      stamps_per_reward  = 15,
      reward_categories  = case when 'Pastry' = any (reward_categories) then reward_categories
                                else array_append(reward_categories, 'Pastry') end,
      -- Nothing is sold as a membership any more, and with no drink category
      -- an older build shows neither its tumbler nor its package button.
      membership_menu_id = null,
      drink_categories   = '{}',
      -- Only read by older builds, for the sentence under the stamps.
      stamp_min_total    = 50000;
  end if;
end $$;

-- Rp 100.000: with the treat worth up to Rp 40.000, what is left of the order
-- still covers its ingredients. Superadmin can change it in the settings.
alter table public.member_settings
  add column if not exists birthday_min_spend integer not null default 100000 check (birthday_min_spend >= 0);

alter table public.member_settings
  alter column stamps_per_reward set default 15,
  alter column stamp_min_total   set default 50000,
  alter column drink_categories  set default '{}',
  alter column reward_categories set default array['Coffee', 'Drinks', 'Milkshake', 'Juice', 'Dessert', 'Pastry'];

grant update (stamp_every, birthday_min_spend) on public.member_settings to authenticated;

comment on column public.member_settings.stamp_every is
  'Rupiah of a paid order''s final total per stamp; only full multiples count.';
comment on column public.member_settings.birthday_min_spend is
  'Menu prices of the whole order, before discounts and tax, a birthday treat needs. 0 = none.';
comment on column public.member_settings.stamp_min_total    is 'Unused since 20261224120000; older app builds read it.';
comment on column public.member_settings.tumbler_discount   is 'Unused since 20261224120000; older app builds read it.';
comment on column public.member_settings.membership_days    is 'Unused since 20261224120000; older app builds read it.';
comment on column public.member_settings.drink_categories   is 'Unused since 20261224120000; older app builds read it.';
comment on column public.member_settings.membership_menu_id is 'Unused since 20261224120000; older app builds read it.';
comment on table  public.member_periods is 'Unused since 20261224120000: membership is free and does not expire.';

-- ---------------------------------------------------------------------------
-- 2. The ledgers: several stamps per order, one birthday per birthday
-- ---------------------------------------------------------------------------

alter table public.member_stamps
  add column if not exists stamps integer not null default 1 check (stamps > 0);

alter table public.member_redemptions
  add column if not exists birthday_year integer;

comment on column public.member_redemptions.birthday_year is
  'For a birthday treat: the year the birthday it was given for fell in.';

-- Treats given under the old rule were keyed by the membership year.
update public.member_redemptions r
set birthday_year = coalesce(
      (select extract(year from d.day + public.days_to_birthday(m.birthday, d.day))::int
       from public.members m
       cross join lateral (select (r.created_at at time zone 'Asia/Jakarta')::date as day) d
       where m.id = r.member_id and m.birthday is not null),
      extract(year from r.created_at at time zone 'Asia/Jakarta')::int)
where r.kind = 'birthday' and r.birthday_year is null;

do $$
declare
  c record;
begin
  for c in
    select conname from pg_constraint
    where conrelid = 'public.member_redemptions'::regclass and contype = 'c'
      and pg_get_constraintdef(oid) like '%period_order_id%'
  loop
    execute format('alter table public.member_redemptions drop constraint %I', c.conname);
  end loop;
end $$;

alter table public.member_redemptions
  drop constraint if exists member_redemptions_birthday_year_check;
alter table public.member_redemptions
  add constraint member_redemptions_birthday_year_check
  check ((kind = 'birthday') = (birthday_year is not null));

drop index if exists public.member_redemptions_one_birthday;
create unique index member_redemptions_one_birthday
  on public.member_redemptions (member_id, birthday_year) where kind = 'birthday';

-- ---------------------------------------------------------------------------
-- 3. Status and balance
-- ---------------------------------------------------------------------------

-- Registered is active. Kept as a function, with its old signature, because
-- the promo rules ask it.
create or replace function public.member_is_active(p_member_id bigint, p_at timestamptz default now())
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.members where id = p_member_id and erased_at is null);
$$;

create or replace function public.member_stamp_balance(p_member_id bigint)
returns integer
language sql
stable
security definer
set search_path = public
as $$
  select (select coalesce(sum(stamps), 0) from public.member_stamps where member_id = p_member_id)::int
       - (select coalesce(sum(stamps_used), 0) from public.member_redemptions where member_id = p_member_id)::int;
$$;

-- The year of the birthday nearest to p_on. A treat used on 2 January for a
-- 30 December birthday belongs to the year that just ended.
create or replace function public.member_birthday_year(p_birthday date, p_on date)
returns integer
language sql
immutable
set search_path = public
as $$
  select extract(year from p_on + public.days_to_birthday(p_birthday, p_on))::int;
$$;

revoke all on function public.member_is_active(bigint, timestamptz) from public, anon, authenticated;
revoke all on function public.member_stamp_balance(bigint) from public, anon, authenticated;
revoke all on function public.member_birthday_year(date, date) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 4. What a paid order grants
-- ---------------------------------------------------------------------------

-- Called by member_order_status_change() when an order becomes paid. That
-- trigger deletes the order's stamps when it stops being paid, so a corrected
-- order is counted afresh and reopening cannot farm stamps.
create or replace function public.member_settle_order(p_order_id bigint)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order  public.orders%rowtype;
  v_set    public.member_settings%rowtype;
  v_sub    numeric;
  v_total  bigint;
  v_stamps integer;
begin
  select * into v_order from public.orders where id = p_order_id;
  if v_order.member_id is null or v_order.status <> 'paid' then
    return;
  end if;

  -- Serialise against other writes for the same member.
  perform 1 from public.members where id = v_order.member_id for update;
  if not public.member_is_active(v_order.member_id) then
    return;
  end if;

  select * into v_set from public.member_settings where id;

  select coalesce(sum(price * quantity - discount_amount), 0) into v_sub
  from public.order_items where order_id = p_order_id;

  v_total  := public.order_total(v_sub, v_order.discount, v_order.tax);
  v_stamps := floor(v_total::numeric / v_set.stamp_every)::int;

  if v_stamps > 0 then
    insert into public.member_stamps (member_id, order_id, order_total, stamps, earned_at)
    values (v_order.member_id, p_order_id, v_total, v_stamps, coalesce(v_order.paid_at, now()))
    on conflict (order_id) do nothing;
  end if;
end;
$$;

revoke all on function public.member_settle_order(bigint) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 5. Benefits at the till: the reward and the birthday treat
-- ---------------------------------------------------------------------------

create or replace function public.apply_member_benefit(p_item_id bigint, p_kind text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_item     public.order_items%rowtype;
  v_order    public.orders%rowtype;
  v_member   public.members%rowtype;
  v_set      public.member_settings%rowtype;
  v_category text;
  v_amount   integer;
  v_used     integer := 0;
  v_year     integer;
  v_today    date := (now() at time zone 'Asia/Jakarta')::date;
begin
  if coalesce(public.caller_role(), '') not in ('cashier', 'admin', 'superadmin') then
    raise exception 'Not authorised' using errcode = '42501';
  end if;
  if p_kind in ('tumbler', 'welcome') then
    -- Benefits of the paid membership; an older build may still ask.
    return jsonb_build_object('ok', false, 'reason', 'not_eligible');
  end if;
  if p_kind is null or p_kind not in ('reward', 'birthday') then
    raise exception 'Unknown benefit %', p_kind using errcode = '22023';
  end if;

  select * into v_item from public.order_items where id = p_item_id;
  if v_item.id is null then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  select * into v_order from public.orders where id = v_item.order_id for update;
  if v_order.status <> 'unpaid' then
    return jsonb_build_object('ok', false, 'reason', 'order_closed');
  end if;
  if exists (select 1 from public.order_payments p
             where p.order_id = v_order.id and p.reopen_seq = v_order.reopen_seq
               and p.customer_num = v_item.customer_num) then
    return jsonb_build_object('ok', false, 'reason', 'payer_paid');
  end if;
  if v_order.member_id is null then
    return jsonb_build_object('ok', false, 'reason', 'no_member');
  end if;

  select * into v_member from public.members where id = v_order.member_id for update;
  if v_member.erased_at is not null then
    return jsonb_build_object('ok', false, 'reason', 'no_member');
  end if;

  if v_item.discount_kind is not null then
    return jsonb_build_object('ok', false, 'reason', 'already_applied');
  end if;

  select * into v_set from public.member_settings where id;
  select category into v_category from public.menus where id = v_item.menu_id;
  if v_category is null or not (v_category = any (v_set.reward_categories)) then
    return jsonb_build_object('ok', false, 'reason', 'not_eligible');
  end if;

  if p_kind = 'reward' then
    if public.member_stamp_balance(v_member.id) < v_set.stamps_per_reward then
      return jsonb_build_object('ok', false, 'reason', 'not_enough_stamps');
    end if;
    v_used := v_set.stamps_per_reward;
  else
    if v_member.birthday is null
       or abs(public.days_to_birthday(v_member.birthday, v_today)) > v_set.birthday_window_days then
      return jsonb_build_object('ok', false, 'reason', 'not_birthday');
    end if;
    v_year := public.member_birthday_year(v_member.birthday, v_today);
    if exists (select 1 from public.member_redemptions
               where member_id = v_member.id and kind = 'birthday' and birthday_year = v_year) then
      return jsonb_build_object('ok', false, 'reason', 'already_used');
    end if;
    if public.member_promo_order_spend(v_order.id) < v_set.birthday_min_spend then
      return jsonb_build_object('ok', false, 'reason', 'min_spend');
    end if;
  end if;

  v_amount := least(v_item.price, v_set.reward_cap);
  if v_amount <= 0 then
    return jsonb_build_object('ok', false, 'reason', 'not_eligible');
  end if;

  perform set_config('app.member_benefit', 'true', true);
  update public.order_items
     set discount_amount = v_amount, discount_kind = p_kind
   where id = v_item.id;
  perform set_config('app.member_benefit', 'false', true);

  insert into public.member_redemptions
    (member_id, kind, order_id, order_item_id, amount, stamps_used, birthday_year)
  values
    (v_member.id, p_kind, v_order.id, v_item.id, v_amount, v_used, v_year);

  return jsonb_build_object('ok', true, 'amount', v_amount);
end;
$$;

revoke all on function public.apply_member_benefit(bigint, text) from public, anon;
grant execute on function public.apply_member_benefit(bigint, text) to authenticated;

-- The minimum has to hold for as long as the treat is on the order, or the
-- rest could be taken off again afterwards. Same deferred trigger as the
-- promos' minimum (member_promo_min_spend, 20261212110000), with the birthday
-- check added.
create or replace function public.check_member_promo_min_spend()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order bigint := old.order_id;
  v_title text;
  v_min   integer;
begin
  if not exists (select 1 from public.orders where id = v_order and status = 'unpaid') then
    return null;
  end if;

  select p.title, p.min_spend into v_title, v_min
  from public.member_redemptions r
  join public.member_promos p on p.id = r.promo_id
  where r.order_id = v_order
    and p.min_spend is not null
    and p.min_spend > public.member_promo_order_spend(v_order)
  limit 1;

  if v_title is not null then
    raise exception 'Belanja pesanan ini kurang dari syarat promo "%" (minimal Rp %). Hapus promonya dulu.',
      v_title, replace(to_char(v_min, 'FM999,999,999'), ',', '.')
      using errcode = '23514';
  end if;

  if exists (select 1 from public.member_redemptions where order_id = v_order and kind = 'birthday') then
    select birthday_min_spend into v_min from public.member_settings where id;
    if v_min > public.member_promo_order_spend(v_order) then
      raise exception 'Belanja pesanan ini kurang dari syarat hadiah ulang tahun (minimal Rp %). Hapus hadiahnya dulu.',
        replace(to_char(v_min, 'FM999,999,999'), ',', '.')
        using errcode = '23514';
    end if;
  end if;
  return null;
end;
$$;

revoke all on function public.check_member_promo_min_spend() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 6. Reading
-- ---------------------------------------------------------------------------

-- What the till shows for one member.
create or replace function public.member_card(p_member_id bigint)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_m        public.members%rowtype;
  v_set      public.member_settings%rowtype;
  v_today    date := (now() at time zone 'Asia/Jakarta')::date;
  v_active   boolean;
  v_balance  integer;
  v_bday_in  boolean;
  v_bday_used boolean;
  v_days     integer;
  v_promo    jsonb;
  v_promos   jsonb;
begin
  if coalesce(public.caller_role(), '') not in ('cashier', 'admin', 'superadmin') then
    raise exception 'Not authorised' using errcode = '42501';
  end if;

  select * into v_m from public.members where id = p_member_id;
  if v_m.id is null then
    return null;
  end if;
  select * into v_set from public.member_settings where id;

  v_active  := public.member_is_active(v_m.id);
  v_balance := public.member_stamp_balance(v_m.id);

  v_days := case when v_m.birthday is not null then public.days_to_birthday(v_m.birthday, v_today) end;
  v_bday_in := v_days is not null and abs(v_days) <= v_set.birthday_window_days;
  v_bday_used := v_days is not null and exists (
    select 1 from public.member_redemptions
    where member_id = v_m.id and kind = 'birthday'
      and birthday_year = public.member_birthday_year(v_m.birthday, v_today));

  select jsonb_build_object('title', title, 'description', description) into v_promo
  from public.member_promos
  where month = public.jakarta_month() and legacy and ended_at is null
  order by id desc limit 1;

  select coalesce(jsonb_agg(jsonb_build_object(
           'id', p.id, 'title', p.title, 'description', p.description,
           'discount_type', p.discount_type, 'discount_value', p.discount_value,
           'menu_ids', to_jsonb(p.menu_ids), 'categories', to_jsonb(p.categories),
           'per_member_limit', p.per_member_limit, 'per_order_limit', p.per_order_limit,
           'min_spend', p.min_spend, 'days', to_jsonb(p.days),
           'time_from', to_char(p.time_from, 'HH24:MI'), 'time_to', to_char(p.time_to, 'HH24:MI'),
           'in_window', public.member_promo_in_window(p),
           'used', u.used,
           'left', case when p.per_member_limit is not null then greatest(p.per_member_limit - u.used, 0) end
         ) order by p.id), '[]'::jsonb)
    into v_promos
  from public.member_promos p
  cross join lateral (
    select coalesce(sum(r.uses), 0)::int as used
    from public.member_redemptions r
    where r.member_id = v_m.id and r.promo_id = p.id
  ) u
  where public.member_promo_running(p);

  return jsonb_build_object(
    'id',                 v_m.id,
    'name',               v_m.name,
    'phone',              v_m.phone,
    'birthday',           v_m.birthday,
    'promo_consent',      v_m.promo_consent,
    'erased',             v_m.erased_at is not null,
    -- For older builds: a registered member is active and never expires.
    'status',             case when v_active then 'active' else 'expired' end,
    'expires_at',         null,
    'stamps',             greatest(v_balance, 0),
    'stamps_per_reward',  v_set.stamps_per_reward,
    'reward_available',   v_active and v_balance >= v_set.stamps_per_reward,
    'days_to_birthday',   v_days,
    'birthday_available', v_active and v_bday_in and not v_bday_used,
    'birthday_used',      v_bday_used,
    'promo',              v_promo,
    'promos',             v_promos
  );
end;
$$;

-- The admin Member tab's list.
create or replace function public.member_directory(
  p_search text default null,
  p_filter text default null  -- null | 'consent'; older builds also send 'active', 'expiring', 'expired', 'pending'
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if coalesce(public.caller_role(), '') not in ('cashier', 'admin', 'superadmin') then
    raise exception 'Not authorised' using errcode = '42501';
  end if;

  return coalesce((
    select jsonb_agg(row_to_json(x)::jsonb order by x.name)
    from (
      select m.id, m.name, m.phone, m.birthday, m.promo_consent, m.created_at,
             -- For older builds: registered is active, with no end.
             null::timestamptz                                 as expires_at,
             'active'                                          as status,
             greatest(public.member_stamp_balance(m.id), 0)    as stamps
      from public.members m
      where m.erased_at is null
        and (nullif(trim(p_search), '') is null
             or m.name ilike '%' || trim(p_search) || '%'
             or m.phone like '%' || regexp_replace(trim(p_search), '^0', '') || '%')
    ) x
    where p_filter is null
       or p_filter = 'active'
       or (p_filter = 'consent' and x.promo_consent)
  ), '[]'::jsonb);
end;
$$;

-- Stamps and benefits for one member, newest first.
create or replace function public.member_history(p_member_id bigint)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if coalesce(public.caller_role(), '') not in ('cashier', 'admin', 'superadmin') then
    raise exception 'Not authorised' using errcode = '42501';
  end if;

  return jsonb_build_object(
    -- For older builds, which list the paid membership years here.
    'periods', '[]'::jsonb,
    'stamps', coalesce((
      select jsonb_agg(jsonb_build_object(
               'order_id', s.order_id, 'daily_number', o.daily_number,
               'order_total', s.order_total, 'stamps', s.stamps, 'earned_at', s.earned_at) order by s.earned_at desc)
      from public.member_stamps s join public.orders o on o.id = s.order_id
      where s.member_id = p_member_id), '[]'::jsonb),
    'redemptions', coalesce((
      select jsonb_agg(jsonb_build_object(
               'kind', r.kind, 'order_id', r.order_id, 'daily_number', o.daily_number,
               'order_status', o.status, 'item_name', oi.name, 'amount', r.amount,
               'promo_title', mp.title,
               'created_at', r.created_at) order by r.created_at desc)
      from public.member_redemptions r
      join public.orders o on o.id = r.order_id
      join public.order_items oi on oi.id = r.order_item_id
      left join public.member_promos mp on mp.id = r.promo_id
      where r.member_id = p_member_id), '[]'::jsonb)
  );
end;
$$;

-- The owner's Member page: counts and money, no personal data.
create or replace function public.owner_member_report(p_from date, p_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_from timestamptz;
  v_to   timestamptz;
begin
  if coalesce(public.caller_role(), '') not in ('owner', 'superadmin') then
    raise exception 'Not authorised' using errcode = '42501';
  end if;
  if p_from is null or p_to is null or p_to < p_from then
    raise exception 'Invalid date range' using errcode = '22023';
  end if;

  v_from := p_from::timestamp at time zone 'Asia/Jakarta';
  v_to   := (p_to + 1)::timestamp at time zone 'Asia/Jakarta';

  return jsonb_build_object(
    -- Every registered member is active and nobody expires; the last three
    -- counts are there for older builds.
    'members', (
      select jsonb_build_object(
        'total',    count(*),
        'active',   count(*),
        'consent',  count(*) filter (where promo_consent),
        'expiring', 0,
        'expired',  0,
        'pending',  0
      )
      from public.members
      where erased_at is null
    ),
    -- Members registered in the range. There is nothing left to renew.
    'sales', (
      select jsonb_build_object('joins', count(*), 'renewals', 0)
      from public.members
      where created_at >= v_from and created_at < v_to
    ),
    'stamps_earned', (
      select coalesce(sum(s.stamps), 0) from public.member_stamps s
      join public.orders o on o.id = s.order_id
      where o.paid_at >= v_from and o.paid_at < v_to
    ),
    -- Benefits on orders paid in the range, so the rupiah figures add up to
    -- the sales report's line_discount for the same range.
    'benefits', coalesce((
      select jsonb_object_agg(kind, jsonb_build_object('count', n, 'amount', amount))
      from (
        select oi.discount_kind as kind, count(*) as n, sum(oi.discount_amount) as amount
        from public.order_items oi
        join public.orders o on o.id = oi.order_id
        where o.status = 'paid' and o.paid_at >= v_from and o.paid_at < v_to
          and oi.discount_kind is not null
        group by oi.discount_kind
      ) b
    ), '{}'::jsonb),
    -- The same promo rupiah, by promo.
    'promos', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', p.id, 'title', p.title, 'month', p.month,
               'discount_type', p.discount_type, 'discount_value', p.discount_value,
               'uses', x.uses, 'lines', x.lines, 'amount', x.amount)
             order by x.amount desc, p.id)
      from (
        select r.promo_id, sum(r.uses)::int as uses, count(*)::int as lines,
               sum(r.amount)::bigint as amount
        from public.member_redemptions r
        join public.orders o on o.id = r.order_id
        where r.promo_id is not null
          and o.status = 'paid' and o.paid_at >= v_from and o.paid_at < v_to
        group by r.promo_id
      ) x
      join public.member_promos p on p.id = x.promo_id
    ), '[]'::jsonb),
    -- Orders linked to a member, and what they spent: is the scheme bringing
    -- people back?
    'member_orders', (
      select jsonb_build_object(
        'orders',    count(*),
        'members',   count(distinct o.member_id),
        'collected', coalesce(sum(public.order_total(t.sub, o.discount, o.tax)), 0)
      )
      from public.orders o
      cross join lateral (
        select coalesce(sum(price * quantity - discount_amount), 0) as sub
        from public.order_items where order_id = o.id
      ) t
      where o.status = 'paid' and o.member_id is not null
        and o.paid_at >= v_from and o.paid_at < v_to
    )
  );
end;
$$;

revoke all on function public.member_card(bigint) from public, anon;
revoke all on function public.member_directory(text, text) from public, anon;
revoke all on function public.member_history(bigint) from public, anon;
revoke all on function public.owner_member_report(date, date) from public, anon;
grant execute on function public.member_card(bigint) to authenticated;
grant execute on function public.member_directory(text, text) to authenticated;
grant execute on function public.member_history(bigint) to authenticated;
grant execute on function public.owner_member_report(date, date) to authenticated;
