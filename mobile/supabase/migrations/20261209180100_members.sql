-- Membership: members, their paid years, stamps and benefits.
--
-- The rules, as the owner set them:
--   * Membership is bought as an ordinary menu line ("Member Baru", Rp 50.000,
--     recipe: one tumbler) on an order linked to the member. Each paid order
--     carrying that line adds one membership year (member_settings.
--     membership_days), chained onto the current one if it has not run out.
--   * One stamp per paid order whose final total -- orderTotal() of the lines
--     net of line discounts, the order's own discount and tax, the membership
--     line itself left out -- is over member_settings.stamp_min_total, while
--     the member is active.
--   * stamps_per_reward stamps buy a free drink or dessert, covered up to
--     reward_cap. The member pays anything above the cap.
--   * One birthday treat per membership year, within birthday_window_days of
--     the birthday, also up to reward_cap.
--   * tumbler_discount off one drink per order when the tumbler comes along.
--   * The drink included in the package is a "welcome" benefit on the
--     membership order itself, up to reward_cap.
--
-- Everything here is decided by the database. The app reads member_card() and
-- calls apply_member_benefit(); stamps and membership years are written by a
-- trigger when an order becomes paid and taken back when it stops being paid,
-- so a reopen-and-repay or a cancellation cannot farm them.
--
-- Personal data (UU PDP): a member's name, WhatsApp number and birthday are
-- readable by staff only, never the owner (aggregates only); promotional
-- messages need promo_consent; erase_member() blanks the person and keeps the
-- anonymous ledger so past reports do not move.

-- ---------------------------------------------------------------------------
-- 0. Who is staff
-- ---------------------------------------------------------------------------

create or replace function public.caller_role()
returns text
language sql
stable
security definer
set search_path = public
as $$
  select role from public.profiles where id = auth.uid();
$$;

revoke all on function public.caller_role() from public, anon;
grant execute on function public.caller_role() to authenticated;

-- ---------------------------------------------------------------------------
-- 1. Settings: one row
-- ---------------------------------------------------------------------------

create table if not exists public.member_settings (
  id                   boolean primary key default true check (id),
  reward_cap           integer not null default 40000  check (reward_cap >= 0),
  stamps_per_reward    integer not null default 6      check (stamps_per_reward > 0),
  stamp_min_total      integer not null default 100000 check (stamp_min_total >= 0),
  tumbler_discount     integer not null default 3000   check (tumbler_discount >= 0),
  birthday_window_days integer not null default 7      check (birthday_window_days between 0 and 60),
  membership_days      integer not null default 365    check (membership_days > 0),
  drink_categories     text[]  not null default array['Coffee', 'Drinks', 'Milkshake', 'Juice'],
  reward_categories    text[]  not null default array['Coffee', 'Drinks', 'Milkshake', 'Juice', 'Dessert'],
  membership_menu_id   bigint references public.menus(id),
  updated_at           timestamptz not null default now(),
  updated_by           uuid references public.profiles(id)
);

insert into public.member_settings (id) values (true) on conflict (id) do nothing;

-- ---------------------------------------------------------------------------
-- 2. Members
-- ---------------------------------------------------------------------------

create table if not exists public.members (
  id             bigint generated always as identity primary key,
  name           text not null check (length(trim(name)) between 1 and 100),
  -- Digits only, Indonesian country code first: 0812... and +62 812... are
  -- both stored as 62812.... NULL only once erased.
  phone          text unique check (phone ~ '^62[0-9]{7,13}$'),
  birthday       date,
  promo_consent  boolean not null default false,
  consent_at     timestamptz,
  created_by     uuid references public.profiles(id) default auth.uid(),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz,
  erased_at      timestamptz,
  check (erased_at is not null or phone is not null)
);

create or replace function public.normalize_phone(p_phone text)
returns text
language sql
immutable
set search_path = public
as $$
  select case
           when d = '' then null
           when d like '62%' then d
           when d like '0%'  then '62' || substr(d, 2)
           when d like '8%'  then '62' || d
           else d
         end
  from (select regexp_replace(coalesce(p_phone, ''), '[^0-9]', '', 'g') as d) x;
$$;

revoke all on function public.normalize_phone(text) from public, anon;
grant execute on function public.normalize_phone(text) to authenticated;

-- ---------------------------------------------------------------------------
-- 3. Membership years, stamps, benefits, promos
-- ---------------------------------------------------------------------------

-- One row per paid order carrying the membership line. Keyed by the order so a
-- reopen-and-repay replaces it rather than adding a second year.
create table if not exists public.member_periods (
  id         bigint generated always as identity primary key,
  member_id  bigint not null references public.members(id),
  order_id   bigint not null unique references public.orders(id) on delete cascade,
  starts_at  timestamptz not null,
  ends_at    timestamptz not null,
  created_at timestamptz not null default now(),
  check (ends_at > starts_at)
);
create index if not exists member_periods_member_idx on public.member_periods (member_id, ends_at);

create table if not exists public.member_stamps (
  id          bigint generated always as identity primary key,
  member_id   bigint not null references public.members(id),
  order_id    bigint not null unique references public.orders(id) on delete cascade,
  order_total bigint not null,
  earned_at   timestamptz not null default now()
);
create index if not exists member_stamps_member_idx on public.member_stamps (member_id);

-- One row per discounted line. Deleting the line (an edit that removes it)
-- releases the benefit with it; cancelling the order deletes these rows.
create table if not exists public.member_redemptions (
  id              bigint generated always as identity primary key,
  member_id       bigint not null references public.members(id),
  kind            text   not null check (kind in ('tumbler', 'reward', 'birthday', 'welcome')),
  order_id        bigint not null references public.orders(id) on delete cascade,
  order_item_id   bigint not null unique references public.order_items(id) on delete cascade,
  amount          integer not null check (amount > 0),
  -- Stamps a reward used up, at the rate in force then, so changing
  -- stamps_per_reward later does not rewrite anyone's balance.
  stamps_used     integer not null default 0 check (stamps_used >= 0),
  -- For a birthday: the order that bought the membership year it was used in.
  -- That order keys member_periods, and survives the period row being
  -- rebuilt by a correction.
  period_order_id bigint,
  created_by      uuid references public.profiles(id) default auth.uid(),
  created_at      timestamptz not null default now(),
  check ((kind = 'reward') = (stamps_used > 0)),
  check ((kind = 'birthday') = (period_order_id is not null))
);
create index if not exists member_redemptions_member_idx on public.member_redemptions (member_id, kind);
create unique index if not exists member_redemptions_one_birthday
  on public.member_redemptions (member_id, period_order_id) where kind = 'birthday';
create unique index if not exists member_redemptions_one_welcome
  on public.member_redemptions (order_id) where kind = 'welcome';
create unique index if not exists member_redemptions_one_tumbler
  on public.member_redemptions (order_id) where kind = 'tumbler';

create table if not exists public.member_promos (
  id          bigint generated always as identity primary key,
  month       date not null unique check (extract(day from month) = 1),
  title       text not null check (length(trim(title)) between 1 and 120),
  description text,
  created_by  uuid references public.profiles(id) default auth.uid(),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz
);

alter table public.orders
  add column if not exists member_id bigint references public.members(id);
create index if not exists orders_member_idx on public.orders (member_id) where member_id is not null;

-- ---------------------------------------------------------------------------
-- 4. Access
-- ---------------------------------------------------------------------------
--
-- Members, periods, stamps and redemptions have no write policies: every write
-- goes through the definer functions below. Members are readable by staff;
-- the ledgers only through member_card / member_history.

alter table public.member_settings    enable row level security;
alter table public.members            enable row level security;
alter table public.member_periods     enable row level security;
alter table public.member_stamps      enable row level security;
alter table public.member_redemptions enable row level security;
alter table public.member_promos      enable row level security;

revoke all on public.member_settings, public.members, public.member_periods,
              public.member_stamps, public.member_redemptions, public.member_promos
  from anon, authenticated;

grant select on public.member_settings to authenticated;
grant update (reward_cap, stamps_per_reward, stamp_min_total, tumbler_discount,
              birthday_window_days, membership_days, drink_categories,
              reward_categories, membership_menu_id, updated_at, updated_by)
  on public.member_settings to authenticated;
grant select on public.members to authenticated;
grant select, insert, update, delete on public.member_promos to authenticated;

drop policy if exists member_settings_read on public.member_settings;
create policy member_settings_read on public.member_settings
  for select to authenticated using (true);

drop policy if exists member_settings_superadmin_update on public.member_settings;
create policy member_settings_superadmin_update on public.member_settings
  for update to authenticated
  using (public.caller_role() = 'superadmin')
  with check (public.caller_role() = 'superadmin');

drop policy if exists members_staff_read on public.members;
create policy members_staff_read on public.members
  for select to authenticated
  using (public.caller_role() in ('cashier', 'admin', 'superadmin'));

drop policy if exists member_promos_staff_read on public.member_promos;
create policy member_promos_staff_read on public.member_promos
  for select to authenticated
  using (public.caller_role() in ('cashier', 'admin', 'superadmin', 'owner'));

drop policy if exists member_promos_admin_write on public.member_promos;
create policy member_promos_admin_write on public.member_promos
  for all to authenticated
  using (public.caller_role() in ('admin', 'superadmin'))
  with check (public.caller_role() in ('admin', 'superadmin'));

do $$
declare
  t text;
begin
  foreach t in array array[
    'member_settings', 'members', 'member_periods',
    'member_stamps', 'member_redemptions', 'member_promos'
  ]
  loop
    execute format('drop trigger if exists reject_owner_writes on public.%I', t);
    execute format(
      'create trigger reject_owner_writes
         before insert or update or delete on public.%I
         for each statement execute function public.reject_owner_writes()',
      t
    );
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- 5. Status helpers
-- ---------------------------------------------------------------------------

create or replace function public.member_is_active(p_member_id bigint, p_at timestamptz default now())
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.member_periods
    where member_id = p_member_id and starts_at <= p_at and ends_at > p_at
  );
$$;

create or replace function public.member_stamp_balance(p_member_id bigint)
returns integer
language sql
stable
security definer
set search_path = public
as $$
  select (select count(*) from public.member_stamps where member_id = p_member_id)::int
       - (select coalesce(sum(stamps_used), 0) from public.member_redemptions where member_id = p_member_id)::int;
$$;

-- Days from p_on to the nearest anniversary of p_birthday (negative = past).
-- 29 February falls on 28 February in other years.
create or replace function public.days_to_birthday(p_birthday date, p_on date)
returns integer
language sql
immutable
set search_path = public
as $$
  select (array_agg(d order by abs(d)))[1]
  from (
    select (make_date(y, extract(month from p_birthday)::int,
                      least(extract(day from p_birthday)::int,
                            extract(day from (make_date(y, extract(month from p_birthday)::int, 1)
                                              + interval '1 month - 1 day'))::int))
            - p_on) as d
    from generate_series(extract(year from p_on)::int - 1, extract(year from p_on)::int + 1) y
  ) x;
$$;

revoke all on function public.member_is_active(bigint, timestamptz) from public, anon, authenticated;
revoke all on function public.member_stamp_balance(bigint) from public, anon, authenticated;
revoke all on function public.days_to_birthday(date, date) from public, anon;
grant execute on function public.days_to_birthday(date, date) to authenticated;

-- ---------------------------------------------------------------------------
-- 6. Paid / unpaid: the trigger that grants and takes back
-- ---------------------------------------------------------------------------

create or replace function public.member_settle_order(p_order_id bigint)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order  public.orders%rowtype;
  v_set    public.member_settings%rowtype;
  v_ref    timestamptz;
  v_end    timestamptz;
  v_start  timestamptz;
  v_sub    numeric;
  v_total  bigint;
begin
  select * into v_order from public.orders where id = p_order_id;
  if v_order.member_id is null or v_order.status <> 'paid' then
    return;
  end if;

  select * into v_set from public.member_settings where id;
  v_ref := coalesce(v_order.paid_at, now());

  -- Serialise against other writes for the same member.
  perform 1 from public.members where id = v_order.member_id for update;

  -- A membership year, if this order bought one.
  if v_set.membership_menu_id is not null
     and exists (select 1 from public.order_items
                 where order_id = p_order_id and menu_id = v_set.membership_menu_id)
     and not exists (select 1 from public.member_periods where order_id = p_order_id)
  then
    select max(ends_at) into v_end
    from public.member_periods
    where member_id = v_order.member_id;

    -- Renewing early carries on from the current end; after a lapse the new
    -- year starts when this order was paid.
    v_start := greatest(coalesce(v_end, v_ref), v_ref);

    insert into public.member_periods (member_id, order_id, starts_at, ends_at)
    values (v_order.member_id, p_order_id, v_start,
            v_start + make_interval(days => v_set.membership_days));
  end if;

  -- A stamp, if the member is active and the order is big enough.
  if public.member_is_active(v_order.member_id, v_ref) then
    select coalesce(sum(price * quantity - discount_amount), 0) into v_sub
    from public.order_items
    where order_id = p_order_id
      and menu_id is distinct from v_set.membership_menu_id;

    v_total := public.order_total(v_sub, v_order.discount, v_order.tax);

    if v_total > v_set.stamp_min_total then
      insert into public.member_stamps (member_id, order_id, order_total, earned_at)
      values (v_order.member_id, p_order_id, v_total, v_ref)
      on conflict (order_id) do nothing;
    end if;
  end if;
end;
$$;

revoke all on function public.member_settle_order(bigint) from public, anon, authenticated;

create or replace function public.member_order_status_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' and old.status = 'paid' and new.status <> 'paid' then
    -- Reopened for a correction, or cancelled: whatever this order granted
    -- goes until it is paid again, when it is worked out afresh.
    delete from public.member_stamps  where order_id = new.id;
    delete from public.member_periods where order_id = new.id;
  end if;

  if new.status = 'cancelled' and (tg_op = 'INSERT' or old.status <> 'cancelled') then
    -- A cancelled order's benefits go back to the member.
    delete from public.member_redemptions where order_id = new.id;
  end if;

  if new.status = 'paid' and (tg_op = 'INSERT' or old.status <> 'paid') then
    perform public.member_settle_order(new.id);
  end if;

  return null;
end;
$$;

revoke all on function public.member_order_status_change() from public, anon, authenticated;

drop trigger if exists member_order_status_change on public.orders;
create trigger member_order_status_change
  after insert or update of status on public.orders
  for each row execute function public.member_order_status_change();

-- Which member an order belongs to: free while it is open, frozen once paid or
-- cancelled, and never changed under benefits already given to that member.
create or replace function public.guard_order_member()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.member_id is not distinct from old.member_id then
    return new;
  end if;

  if old.status <> 'unpaid'
     and coalesce(current_setting('app.pin_verified', true), '') <> 'true' then
    raise exception 'Member pesanan yang sudah dibayar tidak bisa diganti'
      using errcode = '42501';
  end if;

  if exists (select 1 from public.member_redemptions where order_id = old.id) then
    raise exception 'Hapus dulu benefit member di pesanan ini sebelum mengganti membernya'
      using errcode = '42501';
  end if;

  if new.member_id is not null
     and exists (select 1 from public.members where id = new.member_id and erased_at is not null) then
    raise exception 'Member ini sudah dihapus' using errcode = '22023';
  end if;

  return new;
end;
$$;

revoke all on function public.guard_order_member() from public, anon, authenticated;

drop trigger if exists guard_order_member on public.orders;
create trigger guard_order_member
  before update of member_id on public.orders
  for each row execute function public.guard_order_member();

-- ---------------------------------------------------------------------------
-- 7. Registering and editing members
-- ---------------------------------------------------------------------------

create or replace function public.register_member(
  p_name     text,
  p_phone    text,
  p_birthday date,
  p_consent  boolean
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_phone text := public.normalize_phone(p_phone);
  v_id    bigint;
begin
  if coalesce(public.caller_role(), '') not in ('cashier', 'admin', 'superadmin') then
    raise exception 'Not authorised' using errcode = '42501';
  end if;

  if v_phone is null or v_phone !~ '^62[0-9]{7,13}$' then
    return jsonb_build_object('ok', false, 'reason', 'invalid_phone');
  end if;
  if length(trim(coalesce(p_name, ''))) = 0 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_name');
  end if;
  if p_birthday is not null and (p_birthday > current_date or p_birthday < date '1900-01-01') then
    return jsonb_build_object('ok', false, 'reason', 'invalid_birthday');
  end if;

  select id into v_id from public.members where phone = v_phone;
  if v_id is not null then
    return jsonb_build_object('ok', false, 'reason', 'phone_taken', 'member_id', v_id);
  end if;

  insert into public.members (name, phone, birthday, promo_consent, consent_at)
  values (trim(p_name), v_phone, p_birthday, coalesce(p_consent, false),
          case when p_consent then now() end)
  returning id into v_id;

  return jsonb_build_object('ok', true, 'member_id', v_id);
end;
$$;

-- Null arguments leave a field as it is. Setting a birthday that is already
-- set is superadmin-only, so it cannot be moved to collect another treat.
create or replace function public.update_member(
  p_member_id bigint,
  p_name      text default null,
  p_phone     text default null,
  p_birthday  date default null,
  p_consent   boolean default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_role  text := public.caller_role();
  v_m     public.members%rowtype;
  v_phone text;
begin
  if coalesce(v_role, '') not in ('cashier', 'admin', 'superadmin') then
    raise exception 'Not authorised' using errcode = '42501';
  end if;

  select * into v_m from public.members where id = p_member_id for update;
  if v_m.id is null or v_m.erased_at is not null then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  if p_phone is not null then
    v_phone := public.normalize_phone(p_phone);
    if v_phone is null or v_phone !~ '^62[0-9]{7,13}$' then
      return jsonb_build_object('ok', false, 'reason', 'invalid_phone');
    end if;
    if exists (select 1 from public.members where phone = v_phone and id <> p_member_id) then
      return jsonb_build_object('ok', false, 'reason', 'phone_taken');
    end if;
  end if;

  if p_birthday is not null and v_m.birthday is not null
     and p_birthday <> v_m.birthday and v_role <> 'superadmin' then
    return jsonb_build_object('ok', false, 'reason', 'birthday_locked');
  end if;
  if p_birthday is not null and (p_birthday > current_date or p_birthday < date '1900-01-01') then
    return jsonb_build_object('ok', false, 'reason', 'invalid_birthday');
  end if;
  if p_name is not null and length(trim(p_name)) = 0 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_name');
  end if;

  update public.members set
    name          = coalesce(trim(p_name), name),
    phone         = coalesce(v_phone, phone),
    birthday      = coalesce(p_birthday, birthday),
    promo_consent = coalesce(p_consent, promo_consent),
    consent_at    = case
                      when p_consent is true and not promo_consent then now()
                      when p_consent is false then null
                      else consent_at
                    end,
    updated_at    = now()
  where id = p_member_id;

  return jsonb_build_object('ok', true);
end;
$$;

-- A deletion request under UU PDP. The ledger rows stay (they are what past
-- reports were built from) but no longer point at a person.
create or replace function public.erase_member(p_member_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(public.caller_role(), '') <> 'superadmin' then
    raise exception 'Not authorised' using errcode = '42501';
  end if;

  update public.members set
    name = 'Member dihapus', phone = null, birthday = null,
    promo_consent = false, consent_at = null,
    erased_at = now(), updated_at = now()
  where id = p_member_id and erased_at is null;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.register_member(text, text, date, boolean) from public, anon;
revoke all on function public.update_member(bigint, text, text, date, boolean) from public, anon;
revoke all on function public.erase_member(bigint) from public, anon;
grant execute on function public.register_member(text, text, date, boolean) to authenticated;
grant execute on function public.update_member(bigint, text, text, date, boolean) to authenticated;
grant execute on function public.erase_member(bigint) to authenticated;

-- ---------------------------------------------------------------------------
-- 8. Benefits at the till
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
  v_period   bigint;
  v_today    date := (now() at time zone 'Asia/Jakarta')::date;
begin
  if coalesce(public.caller_role(), '') not in ('cashier', 'admin', 'superadmin') then
    raise exception 'Not authorised' using errcode = '42501';
  end if;
  if p_kind not in ('tumbler', 'reward', 'birthday', 'welcome') then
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

  if p_kind in ('tumbler', 'welcome') then
    if v_category is null or not (v_category = any (v_set.drink_categories)) then
      return jsonb_build_object('ok', false, 'reason', 'not_eligible');
    end if;
  else
    if v_category is null or not (v_category = any (v_set.reward_categories)) then
      return jsonb_build_object('ok', false, 'reason', 'not_eligible');
    end if;
  end if;

  if p_kind = 'welcome' then
    if v_set.membership_menu_id is null
       or not exists (select 1 from public.order_items
                      where order_id = v_order.id and menu_id = v_set.membership_menu_id) then
      return jsonb_build_object('ok', false, 'reason', 'no_membership_line');
    end if;
    if exists (select 1 from public.member_redemptions where order_id = v_order.id and kind = 'welcome') then
      return jsonb_build_object('ok', false, 'reason', 'already_used');
    end if;
    v_amount := least(v_item.price, v_set.reward_cap);
  else
    if not public.member_is_active(v_member.id) then
      return jsonb_build_object('ok', false, 'reason', 'not_active');
    end if;

    if p_kind = 'tumbler' then
      if exists (select 1 from public.member_redemptions where order_id = v_order.id and kind = 'tumbler') then
        return jsonb_build_object('ok', false, 'reason', 'already_used');
      end if;
      v_amount := least(v_item.price, v_set.tumbler_discount);

    elsif p_kind = 'reward' then
      if public.member_stamp_balance(v_member.id) < v_set.stamps_per_reward then
        return jsonb_build_object('ok', false, 'reason', 'not_enough_stamps');
      end if;
      v_amount := least(v_item.price, v_set.reward_cap);
      v_used := v_set.stamps_per_reward;

    else -- birthday
      if v_member.birthday is null
         or abs(public.days_to_birthday(v_member.birthday, v_today)) > v_set.birthday_window_days then
        return jsonb_build_object('ok', false, 'reason', 'not_birthday');
      end if;
      select order_id into v_period
      from public.member_periods
      where member_id = v_member.id and starts_at <= now() and ends_at > now()
      order by starts_at desc limit 1;
      if exists (select 1 from public.member_redemptions
                 where member_id = v_member.id and kind = 'birthday'
                   and period_order_id = v_period) then
        return jsonb_build_object('ok', false, 'reason', 'already_used');
      end if;
      v_amount := least(v_item.price, v_set.reward_cap);
    end if;
  end if;

  if v_amount <= 0 then
    return jsonb_build_object('ok', false, 'reason', 'not_eligible');
  end if;

  perform set_config('app.member_benefit', 'true', true);
  update public.order_items
     set discount_amount = v_amount, discount_kind = p_kind
   where id = v_item.id;
  perform set_config('app.member_benefit', 'false', true);

  insert into public.member_redemptions
    (member_id, kind, order_id, order_item_id, amount, stamps_used, period_order_id)
  values
    (v_member.id, p_kind, v_order.id, v_item.id, v_amount, v_used,
     case when p_kind = 'birthday' then v_period end);

  return jsonb_build_object('ok', true, 'amount', v_amount);
end;
$$;

create or replace function public.remove_member_benefit(p_item_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_item  public.order_items%rowtype;
  v_order public.orders%rowtype;
begin
  if coalesce(public.caller_role(), '') not in ('cashier', 'admin', 'superadmin') then
    raise exception 'Not authorised' using errcode = '42501';
  end if;

  select * into v_item from public.order_items where id = p_item_id;
  if v_item.id is null then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  select * into v_order from public.orders where id = v_item.order_id for update;
  if v_order.status <> 'unpaid' then
    return jsonb_build_object('ok', false, 'reason', 'order_closed');
  end if;
  if v_item.discount_kind is null then
    return jsonb_build_object('ok', true);
  end if;

  -- The item lock refuses this on a payer who has already paid.
  perform set_config('app.member_benefit', 'true', true);
  update public.order_items set discount_amount = 0, discount_kind = null where id = v_item.id;
  perform set_config('app.member_benefit', 'false', true);

  delete from public.member_redemptions where order_item_id = v_item.id;

  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.apply_member_benefit(bigint, text) from public, anon;
revoke all on function public.remove_member_benefit(bigint) from public, anon;
grant execute on function public.apply_member_benefit(bigint, text) to authenticated;
grant execute on function public.remove_member_benefit(bigint) to authenticated;

-- ---------------------------------------------------------------------------
-- 9. Reading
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
  v_expires  timestamptz;
  v_any      boolean;
  v_balance  integer;
  v_period   bigint;
  v_bday_in  boolean;
  v_bday_used boolean;
  v_days     integer;
  v_promo    jsonb;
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
  select max(ends_at), count(*) > 0 into v_expires, v_any
  from public.member_periods where member_id = v_m.id;
  v_balance := public.member_stamp_balance(v_m.id);

  select order_id into v_period
  from public.member_periods
  where member_id = v_m.id and starts_at <= now() and ends_at > now()
  order by starts_at desc limit 1;

  v_days := case when v_m.birthday is not null then public.days_to_birthday(v_m.birthday, v_today) end;
  v_bday_in := v_days is not null and abs(v_days) <= v_set.birthday_window_days;
  v_bday_used := v_period is not null and exists (
    select 1 from public.member_redemptions
    where member_id = v_m.id and kind = 'birthday' and period_order_id = v_period);

  select jsonb_build_object('title', title, 'description', description) into v_promo
  from public.member_promos
  where month = date_trunc('month', v_today)::date;

  return jsonb_build_object(
    'id',                 v_m.id,
    'name',               v_m.name,
    'phone',              v_m.phone,
    'birthday',           v_m.birthday,
    'promo_consent',      v_m.promo_consent,
    'erased',             v_m.erased_at is not null,
    'status',             case when v_active then 'active' when v_any then 'expired' else 'pending' end,
    'expires_at',         v_expires,
    'stamps',             greatest(v_balance, 0),
    'stamps_per_reward',  v_set.stamps_per_reward,
    'reward_available',   v_active and v_balance >= v_set.stamps_per_reward,
    'days_to_birthday',   v_days,
    'birthday_available', v_active and v_bday_in and not v_bday_used,
    'birthday_used',      v_bday_used,
    'promo',              v_promo
  );
end;
$$;

-- The admin Member tab's list, with status worked out.
create or replace function public.member_directory(
  p_search text default null,
  p_filter text default null  -- null | 'active' | 'expiring' | 'expired' | 'pending' | 'consent'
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
             p.expires_at,
             case when p.active then 'active'
                  when p.expires_at is not null then 'expired'
                  else 'pending' end                           as status,
             greatest(public.member_stamp_balance(m.id), 0)    as stamps
      from public.members m
      left join lateral (
        select max(ends_at) as expires_at,
               bool_or(starts_at <= now() and ends_at > now()) as active
        from public.member_periods where member_id = m.id
      ) p on true
      where m.erased_at is null
        and (nullif(trim(p_search), '') is null
             or m.name ilike '%' || trim(p_search) || '%'
             or m.phone like '%' || regexp_replace(trim(p_search), '^0', '') || '%')
    ) x
    where p_filter is null
       or (p_filter = 'active'   and x.status = 'active')
       or (p_filter = 'expiring' and x.status = 'active' and x.expires_at < now() + interval '30 days')
       or (p_filter = 'expired'  and x.status = 'expired')
       or (p_filter = 'pending'  and x.status = 'pending')
       or (p_filter = 'consent'  and x.promo_consent)
  ), '[]'::jsonb);
end;
$$;

-- Membership years, stamps and benefits for one member, newest first.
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
    'periods', coalesce((
      select jsonb_agg(jsonb_build_object(
               'order_id', p.order_id, 'daily_number', o.daily_number,
               'starts_at', p.starts_at, 'ends_at', p.ends_at) order by p.starts_at desc)
      from public.member_periods p join public.orders o on o.id = p.order_id
      where p.member_id = p_member_id), '[]'::jsonb),
    'stamps', coalesce((
      select jsonb_agg(jsonb_build_object(
               'order_id', s.order_id, 'daily_number', o.daily_number,
               'order_total', s.order_total, 'earned_at', s.earned_at) order by s.earned_at desc)
      from public.member_stamps s join public.orders o on o.id = s.order_id
      where s.member_id = p_member_id), '[]'::jsonb),
    'redemptions', coalesce((
      select jsonb_agg(jsonb_build_object(
               'kind', r.kind, 'order_id', r.order_id, 'daily_number', o.daily_number,
               'order_status', o.status, 'item_name', oi.name, 'amount', r.amount,
               'created_at', r.created_at) order by r.created_at desc)
      from public.member_redemptions r
      join public.orders o on o.id = r.order_id
      join public.order_items oi on oi.id = r.order_item_id
      where r.member_id = p_member_id), '[]'::jsonb)
  );
end;
$$;

-- Consenting members for a promo broadcast. Admin and superadmin only: this
-- is the one call that hands a list of personal numbers to the device.
create or replace function public.member_promo_export()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if coalesce(public.caller_role(), '') not in ('admin', 'superadmin') then
    raise exception 'Not authorised' using errcode = '42501';
  end if;

  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'name', m.name, 'phone', m.phone, 'consent_at', m.consent_at,
             'active', public.member_is_active(m.id)) order by m.name)
    from public.members m
    where m.erased_at is null and m.promo_consent
  ), '[]'::jsonb);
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
    'members', (
      select jsonb_build_object(
        'total',    count(*),
        'active',   count(*) filter (where s.active),
        'expiring', count(*) filter (where s.active and s.expires_at < now() + interval '30 days'),
        'expired',  count(*) filter (where not s.active and s.expires_at is not null),
        'pending',  count(*) filter (where s.expires_at is null),
        'consent',  count(*) filter (where m.promo_consent)
      )
      from public.members m
      left join lateral (
        select max(ends_at) as expires_at,
               coalesce(bool_or(starts_at <= now() and ends_at > now()), false) as active
        from public.member_periods where member_id = m.id
      ) s on true
      where m.erased_at is null
    ),
    -- Membership years bought in the range, by when the order was paid. A
    -- member's first year is a join, any later one a renewal.
    'sales', (
      select jsonb_build_object(
        'joins',    count(*) filter (where not exists (
                      select 1 from public.member_periods e
                      where e.member_id = p.member_id and e.starts_at < p.starts_at)),
        'renewals', count(*) filter (where exists (
                      select 1 from public.member_periods e
                      where e.member_id = p.member_id and e.starts_at < p.starts_at))
      )
      from public.member_periods p
      join public.orders o on o.id = p.order_id
      where o.paid_at >= v_from and o.paid_at < v_to
    ),
    'stamps_earned', (
      select count(*) from public.member_stamps s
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
revoke all on function public.member_promo_export() from public, anon;
revoke all on function public.owner_member_report(date, date) from public, anon;
grant execute on function public.member_card(bigint) to authenticated;
grant execute on function public.member_directory(text, text) to authenticated;
grant execute on function public.member_history(bigint) to authenticated;
grant execute on function public.member_promo_export() to authenticated;
grant execute on function public.owner_member_report(date, date) to authenticated;
