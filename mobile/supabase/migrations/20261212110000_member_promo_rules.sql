-- Member promos with rules: planned by a superadmin, applied by the cashier
-- with one tap, priced by the database.
--
-- Until now member_promos held one free-text row per month (title,
-- description) and the cashier gave the discount by hand. Now a promo says
-- exactly what it is:
--
--   * what it covers: menu items (menu_ids) and/or whole categories,
--   * the discount, per unit of a covered line:
--       percent  discount_value % off              (1-100)
--       amount   discount_value rupiah off          (> 0, at most the price)
--       price    a special price of discount_value  (>= 0; must be under the price)
--       bogo     buy one get one: every second unit of the same line
--                discount_value % off              (100 = free)
--   * optional limits, each per promo: uses per member (a promo belongs to
--     one month, so this is "per member per month"), uses per order, a
--     minimum spend, and a day-of-week / time-of-day window (Asia/Jakarta).
--
-- One "use" is one discounted unit, or one discounted pair for bogo. A line of
-- 3 under a "1 per order" promo gets one unit off.
--
-- Several promos may run in one month. Only active members get them.
--
-- THE CALENDAR (enforced by guard_member_promo, not only by the app):
--   * a promo for a month that has not started can be created, edited and
--     deleted freely;
--   * once its month has started it is locked: nothing about it can change.
--     A superadmin can only end it early, with a reason; who and when are
--     stamped by the trigger. A started promo cannot be deleted;
--   * a promo whose month is over, or that was ended, is a read-only log.
--   * A promo can be created for the current month: it is locked from the
--     moment it is saved.
--
-- AT THE TILL: apply_member_promo(item, promo) checks everything, writes the
-- line discount (discount_kind 'promo') and a member_redemptions row carrying
-- the promo and its uses. remove_member_benefit() takes it off as it does any
-- benefit; cancelling the order deletes the redemption, which gives the uses
-- back. A promo line's quantity is frozen (remove the promo first), and a
-- minimum-spend promo refuses, at commit, an edit that brings the order
-- under its minimum.
--
-- THE OLD FREE-TEXT ROWS stay in the same table, marked legacy: readable in
-- the log, never editable, never priced. A legacy note for the current month
-- is still shown to the cashier as text until the month ends (as before), and
-- a superadmin may end it early like any other promo. The old app keeps
-- reading title/description and the card's `promo` key; it can no longer
-- write promos (superadmin only now, and month is no longer unique).

-- ---------------------------------------------------------------------------
-- 1. The promo definition
-- ---------------------------------------------------------------------------

alter table public.member_promos drop constraint if exists member_promos_month_key;

alter table public.member_promos
  add column if not exists legacy           boolean not null default false,
  add column if not exists discount_type    text,
  add column if not exists discount_value   integer,
  add column if not exists menu_ids         bigint[]   not null default '{}',
  add column if not exists categories       text[]     not null default '{}',
  add column if not exists per_member_limit integer,
  add column if not exists per_order_limit  integer,
  add column if not exists min_spend        integer,
  add column if not exists days             smallint[],
  add column if not exists time_from        time,
  add column if not exists time_to          time,
  add column if not exists updated_by       uuid references public.profiles(id),
  add column if not exists ended_at         timestamptz,
  add column if not exists ended_by         uuid references public.profiles(id),
  add column if not exists end_reason       text;

-- Everything already there is a free-text note from the old editor.
update public.member_promos set legacy = true where discount_type is null;

alter table public.member_promos
  drop constraint if exists member_promos_rules_check,
  add constraint member_promos_rules_check check (
    legacy = (discount_type is null)
    and (discount_type is null or discount_type in ('percent', 'amount', 'price', 'bogo'))
    and (legacy or discount_value is not null)
    and (discount_type is null
         or (discount_type in ('percent', 'bogo') and discount_value between 1 and 100)
         or (discount_type = 'amount' and discount_value > 0)
         or (discount_type = 'price' and discount_value >= 0))
    and (legacy or cardinality(menu_ids) + cardinality(categories) > 0)
    and (per_member_limit is null or per_member_limit > 0)
    and (per_order_limit is null or per_order_limit > 0)
    and (min_spend is null or min_spend > 0)
    and (days is null or (cardinality(days) between 1 and 7
                          and days <@ array[1, 2, 3, 4, 5, 6, 7]::smallint[]))
    and ((time_from is null) = (time_to is null))
    and (time_from is null or time_from < time_to)
  ),
  drop constraint if exists member_promos_end_check,
  add constraint member_promos_end_check check (
    (ended_at is null) = (end_reason is null)
    and (end_reason is null or length(trim(end_reason)) between 3 and 300)
  );

create index if not exists member_promos_month_idx on public.member_promos (month);

comment on column public.member_promos.legacy is
  'A free-text promo from before 20261212110000: shown as text, never priced, never editable.';
comment on column public.member_promos.days is
  'ISO days of the week the promo runs (1 = Monday ... 7 = Sunday), Asia/Jakarta. NULL = every day.';
comment on column public.member_promos.time_to is
  'Exclusive end of the daily window, Asia/Jakarta. 24:00 runs to midnight.';

-- ---------------------------------------------------------------------------
-- 2. Redemptions and line discounts know about promos
-- ---------------------------------------------------------------------------

alter table public.member_redemptions
  add column if not exists promo_id bigint references public.member_promos(id),
  add column if not exists uses     integer not null default 1;

alter table public.member_redemptions
  drop constraint if exists member_redemptions_kind_check,
  add constraint member_redemptions_kind_check
    check (kind in ('tumbler', 'reward', 'birthday', 'welcome', 'promo')),
  drop constraint if exists member_redemptions_promo_check,
  add constraint member_redemptions_promo_check
    check ((kind = 'promo') = (promo_id is not null) and uses > 0);

create index if not exists member_redemptions_promo_idx
  on public.member_redemptions (promo_id, member_id) where promo_id is not null;

alter table public.order_items
  drop constraint if exists order_items_discount_kind_check,
  add constraint order_items_discount_kind_check
    check (
      (discount_kind is null and discount_amount = 0)
      or (discount_kind in ('tumbler', 'reward', 'birthday', 'welcome', 'promo') and discount_amount > 0)
    );

-- ---------------------------------------------------------------------------
-- 3. Access: everyone on staff reads, only a superadmin writes
-- ---------------------------------------------------------------------------

drop policy if exists member_promos_staff_read on public.member_promos;
create policy member_promos_staff_read on public.member_promos
  for select to authenticated
  using ((select public.app_role()) in ('cashier', 'admin', 'superadmin', 'owner'));

drop policy if exists member_promos_admin_write on public.member_promos;
drop policy if exists member_promos_superadmin_insert on public.member_promos;
drop policy if exists member_promos_superadmin_update on public.member_promos;
drop policy if exists member_promos_superadmin_delete on public.member_promos;
create policy member_promos_superadmin_insert on public.member_promos
  for insert to authenticated
  with check ((select public.app_role()) = 'superadmin');
create policy member_promos_superadmin_update on public.member_promos
  for update to authenticated
  using ((select public.app_role()) = 'superadmin')
  with check ((select public.app_role()) = 'superadmin');
create policy member_promos_superadmin_delete on public.member_promos
  for delete to authenticated
  using ((select public.app_role()) = 'superadmin');

-- ---------------------------------------------------------------------------
-- 4. The calendar lock
-- ---------------------------------------------------------------------------

-- The first day of the month it is now in Jakarta.
create or replace function public.jakarta_month(p_at timestamptz default now())
returns date
language sql
stable
set search_path = public
as $$
  select date_trunc('month', p_at at time zone 'Asia/Jakarta')::date;
$$;

revoke all on function public.jakarta_month(timestamptz) from public, anon;
grant execute on function public.jakarta_month(timestamptz) to authenticated;

create or replace function public.guard_member_promo()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now_month date := public.jakarta_month();
  v_missing   bigint;
begin
  if tg_op = 'DELETE' then
    if old.month <= v_now_month then
      raise exception 'Promo yang sudah berjalan tidak bisa dihapus. Akhiri lebih awal bila perlu.'
        using errcode = '42501';
    end if;
    return old;
  end if;

  if tg_op = 'INSERT' then
    if new.legacy then
      raise exception 'Promo teks lama tidak bisa dibuat lagi' using errcode = '42501';
    end if;
    if new.month < v_now_month then
      raise exception 'Promo tidak bisa dibuat untuk bulan yang sudah lewat' using errcode = '42501';
    end if;
    if new.ended_at is not null or new.end_reason is not null or new.ended_by is not null then
      raise exception 'Promo baru tidak bisa langsung diakhiri' using errcode = '42501';
    end if;
    new.created_by := auth.uid();
    new.created_at := now();
    new.updated_at := null;
    new.updated_by := null;
  elsif old.month > v_now_month then
    -- Planned: free to edit, but there is nothing to end yet.
    if new.id is distinct from old.id
       or new.legacy is distinct from old.legacy
       or new.created_by is distinct from old.created_by
       or new.created_at is distinct from old.created_at then
      raise exception 'Kolom ini tidak bisa diubah' using errcode = '42501';
    end if;
    if new.ended_at is not null or new.end_reason is not null or new.ended_by is not null then
      raise exception 'Promo yang belum berjalan cukup dihapus, tidak perlu diakhiri' using errcode = '42501';
    end if;
    if new.month < v_now_month then
      raise exception 'Promo tidak bisa dipindah ke bulan yang sudah lewat' using errcode = '42501';
    end if;
    new.updated_at := now();
    new.updated_by := auth.uid();
  else
    -- Started (or a legacy note): the only change left is ending it early.
    if old.ended_at is not null then
      raise exception 'Promo ini sudah diakhiri dan hanya bisa dilihat' using errcode = '42501';
    end if;
    if old.month < v_now_month then
      raise exception 'Promo bulan lalu sudah selesai dan hanya bisa dilihat' using errcode = '42501';
    end if;
    if (to_jsonb(new) - array['ended_at', 'ended_by', 'end_reason'])
       is distinct from (to_jsonb(old) - array['ended_at', 'ended_by', 'end_reason']) then
      raise exception 'Promo yang sudah berjalan terkunci. Yang bisa dilakukan hanya mengakhirinya lebih awal dengan alasan.'
        using errcode = '42501';
    end if;
    if length(trim(coalesce(new.end_reason, ''))) < 3 then
      raise exception 'Alasan mengakhiri promo wajib diisi' using errcode = '22023';
    end if;
    new.end_reason := trim(new.end_reason);
    new.ended_at   := now();
    new.ended_by   := auth.uid();
    return new;
  end if;

  -- What a new or planned promo covers has to exist.
  if not new.legacy then
    select m into v_missing
    from unnest(new.menu_ids) m
    where not exists (select 1 from public.menus where id = m)
    limit 1;
    if v_missing is not null then
      raise exception 'Menu #% tidak ada', v_missing using errcode = '22023';
    end if;
    new.title := trim(new.title);
    new.description := nullif(trim(coalesce(new.description, '')), '');
  end if;

  return new;
end;
$$;

revoke all on function public.guard_member_promo() from public, anon, authenticated;

drop trigger if exists guard_member_promo on public.member_promos;
create trigger guard_member_promo
  before insert or update or delete on public.member_promos
  for each row execute function public.guard_member_promo();

-- Ending early is a plain UPDATE of end_reason (the trigger stamps who and
-- when); this wrapper gives the app a clear answer.
create or replace function public.end_member_promo(p_promo_id bigint, p_reason text)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
begin
  if coalesce(public.app_role(), '') <> 'superadmin' then
    raise exception 'Not authorised' using errcode = '42501';
  end if;
  update public.member_promos set end_reason = p_reason where id = p_promo_id;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.end_member_promo(bigint, text) from public, anon;
grant execute on function public.end_member_promo(bigint, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 5. When a promo applies
-- ---------------------------------------------------------------------------

-- Running: priced (not legacy), not ended, and its month is the month of p_at.
create or replace function public.member_promo_running(p_promo public.member_promos, p_at timestamptz default now())
returns boolean
language sql
stable
set search_path = public
as $$
  select not p_promo.legacy
     and (p_promo.ended_at is null or p_promo.ended_at > p_at)
     and p_promo.month = public.jakarta_month(p_at);
$$;

-- Inside its day and time window, in Jakarta time.
create or replace function public.member_promo_in_window(p_promo public.member_promos, p_at timestamptz default now())
returns boolean
language sql
stable
set search_path = public
as $$
  select (p_promo.days is null
          or extract(isodow from p_at at time zone 'Asia/Jakarta')::smallint = any (p_promo.days))
     and (p_promo.time_from is null
          or ((p_at at time zone 'Asia/Jakarta')::time >= p_promo.time_from
              and (p_at at time zone 'Asia/Jakarta')::time < p_promo.time_to));
$$;

-- What counts toward a minimum spend: the order's lines at their menu price,
-- before any member discount, the membership line left out.
create or replace function public.member_promo_order_spend(p_order_id bigint)
returns bigint
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(sum(oi.price * oi.quantity), 0)::bigint
  from public.order_items oi
  where oi.order_id = p_order_id
    and oi.menu_id is distinct from (select membership_menu_id from public.member_settings where id);
$$;

revoke all on function public.member_promo_running(public.member_promos, timestamptz) from public, anon;
revoke all on function public.member_promo_in_window(public.member_promos, timestamptz) from public, anon;
revoke all on function public.member_promo_order_spend(bigint) from public, anon, authenticated;
grant execute on function public.member_promo_running(public.member_promos, timestamptz) to authenticated;
grant execute on function public.member_promo_in_window(public.member_promos, timestamptz) to authenticated;

-- Whether a promo can go on a line right now, and for how much. Reads only;
-- apply_member_promo takes the locks before calling it.
create or replace function public.member_promo_compute(p_item_id bigint, p_promo_id bigint)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_item   public.order_items%rowtype;
  v_order  public.orders%rowtype;
  v_promo  public.member_promos%rowtype;
  v_cat    text;
  v_units  integer;
  v_used   integer;
  v_per    bigint;
  v_amount bigint;
begin
  select * into v_item from public.order_items where id = p_item_id;
  if v_item.id is null then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  select * into v_order from public.orders where id = v_item.order_id;
  if v_order.member_id is null then
    return jsonb_build_object('ok', false, 'reason', 'no_member');
  end if;

  select * into v_promo from public.member_promos where id = p_promo_id;
  if v_promo.id is null or v_promo.legacy then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  if not public.member_promo_running(v_promo) then
    return jsonb_build_object('ok', false, 'reason', 'promo_inactive');
  end if;
  if not public.member_is_active(v_order.member_id) then
    return jsonb_build_object('ok', false, 'reason', 'not_active');
  end if;
  if not public.member_promo_in_window(v_promo) then
    return jsonb_build_object('ok', false, 'reason', 'outside_window');
  end if;
  if v_item.discount_kind is not null then
    return jsonb_build_object('ok', false, 'reason', 'already_applied');
  end if;

  select category into v_cat from public.menus where id = v_item.menu_id;
  if v_item.menu_id is null
     or not (v_item.menu_id = any (v_promo.menu_ids) or v_cat = any (v_promo.categories)) then
    return jsonb_build_object('ok', false, 'reason', 'not_eligible');
  end if;

  if v_promo.min_spend is not null
     and public.member_promo_order_spend(v_order.id) < v_promo.min_spend then
    return jsonb_build_object('ok', false, 'reason', 'min_spend', 'min_spend', v_promo.min_spend);
  end if;

  if v_promo.discount_type = 'bogo' then
    v_units := v_item.quantity / 2;
    if v_units < 1 then
      return jsonb_build_object('ok', false, 'reason', 'needs_two');
    end if;
  else
    v_units := v_item.quantity;
  end if;

  if v_promo.per_order_limit is not null then
    select coalesce(sum(uses), 0) into v_used
    from public.member_redemptions where order_id = v_order.id and promo_id = v_promo.id;
    v_units := least(v_units, v_promo.per_order_limit - v_used);
    if v_units <= 0 then
      return jsonb_build_object('ok', false, 'reason', 'order_limit');
    end if;
  end if;

  if v_promo.per_member_limit is not null then
    select coalesce(sum(uses), 0) into v_used
    from public.member_redemptions where member_id = v_order.member_id and promo_id = v_promo.id;
    v_units := least(v_units, v_promo.per_member_limit - v_used);
    if v_units <= 0 then
      return jsonb_build_object('ok', false, 'reason', 'member_limit');
    end if;
  end if;

  -- Per unit (per pair for bogo), rounded half up to the rupiah.
  v_per := case v_promo.discount_type
             when 'percent' then (v_item.price::bigint * v_promo.discount_value + 50) / 100
             when 'amount'  then least(v_promo.discount_value, v_item.price)
             when 'price'   then greatest(v_item.price - v_promo.discount_value, 0)
             when 'bogo'    then (v_item.price::bigint * v_promo.discount_value + 50) / 100
           end;
  v_amount := v_per * v_units;

  if v_amount <= 0 then
    return jsonb_build_object('ok', false, 'reason', 'not_eligible');
  end if;

  return jsonb_build_object('ok', true, 'amount', v_amount, 'uses', v_units);
end;
$$;

revoke all on function public.member_promo_compute(bigint, bigint) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 6. At the till
-- ---------------------------------------------------------------------------

create or replace function public.apply_member_promo(p_item_id bigint, p_promo_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_item   public.order_items%rowtype;
  v_order  public.orders%rowtype;
  v_member public.members%rowtype;
  v_r      jsonb;
begin
  if coalesce(public.app_role(), '') not in ('cashier', 'admin', 'superadmin') then
    raise exception 'Not authorised' using errcode = '42501';
  end if;

  select * into v_item from public.order_items where id = p_item_id;
  if v_item.id is null then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  -- The same locks as apply_member_benefit: the order (per-order limit) and
  -- then the member (per-member limit), so two tills cannot both take the
  -- last use.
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

  -- Re-read the line under the order lock.
  select * into v_item from public.order_items where id = p_item_id;

  v_r := public.member_promo_compute(p_item_id, p_promo_id);
  if not (v_r->>'ok')::boolean then
    return v_r;
  end if;

  perform set_config('app.member_benefit', 'true', true);
  update public.order_items
     set discount_amount = (v_r->>'amount')::integer, discount_kind = 'promo'
   where id = v_item.id;
  perform set_config('app.member_benefit', 'false', true);

  insert into public.member_redemptions
    (member_id, kind, order_id, order_item_id, amount, promo_id, uses)
  values
    (v_member.id, 'promo', v_order.id, v_item.id, (v_r->>'amount')::integer,
     p_promo_id, (v_r->>'uses')::integer);

  return v_r;
end;
$$;

revoke all on function public.apply_member_promo(bigint, bigint) from public, anon;
grant execute on function public.apply_member_promo(bigint, bigint) to authenticated;

-- Which promo buttons to show on an open order: every line x running promo the
-- database would accept now, with the amount, and the promos already on it.
create or replace function public.member_promo_quote(p_order_id bigint)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if coalesce(public.app_role(), '') not in ('cashier', 'admin', 'superadmin') then
    raise exception 'Not authorised' using errcode = '42501';
  end if;

  return jsonb_build_object(
    'options', coalesce((
      select jsonb_agg(jsonb_build_object(
               'item_id', oi.id, 'promo_id', p.id, 'title', p.title,
               'amount', (c.r->>'amount')::integer, 'uses', (c.r->>'uses')::integer)
             order by oi.id, p.id)
      from public.order_items oi
      join public.orders o on o.id = oi.order_id and o.status = 'unpaid' and o.member_id is not null
      cross join public.member_promos p
      cross join lateral (select public.member_promo_compute(oi.id, p.id) as r) c
      where oi.order_id = p_order_id
        and oi.discount_kind is null
        and public.member_promo_running(p)
        and (c.r->>'ok')::boolean
    ), '[]'::jsonb),
    'applied', coalesce((
      select jsonb_agg(jsonb_build_object(
               'item_id', r.order_item_id, 'promo_id', r.promo_id,
               'title', p.title, 'uses', r.uses))
      from public.member_redemptions r
      join public.member_promos p on p.id = r.promo_id
      where r.order_id = p_order_id
    ), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.member_promo_quote(bigint) from public, anon;
grant execute on function public.member_promo_quote(bigint) to authenticated;

-- ---------------------------------------------------------------------------
-- 7. Keeping an applied promo honest
-- ---------------------------------------------------------------------------

-- guard_line_discount (20261209180000) with one addition: a promo line's
-- quantity is frozen. Its discount was worked out per unit and against the
-- limits; cutting the quantity could leave a free second unit with no first,
-- raising it would give units the limits never counted.
create or replace function public.guard_line_discount()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if coalesce(current_setting('app.member_benefit', true), '') = 'true' then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if new.discount_amount <> 0 or new.discount_kind is not null then
      raise exception 'Diskon member hanya bisa dipasang lewat panel member'
        using errcode = '42501';
    end if;
    return new;
  end if;

  if new.discount_amount is distinct from old.discount_amount
     or new.discount_kind is distinct from old.discount_kind then
    raise exception 'Diskon member hanya bisa diubah lewat panel member'
      using errcode = '42501';
  end if;

  if old.discount_kind is not null
     and (new.menu_id is distinct from old.menu_id
          or new.price is distinct from old.price) then
    raise exception 'Hapus dulu diskon member pada item ini sebelum menggantinya'
      using errcode = '42501';
  end if;

  if old.discount_kind = 'promo' and new.quantity is distinct from old.quantity then
    raise exception 'Hapus dulu promo pada item ini sebelum mengubah jumlahnya'
      using errcode = '42501';
  end if;

  return new;
end;
$$;

-- A minimum spend has to hold for as long as the promo is on the order. The
-- check is deferred to commit, because save_order_items deletes lines before
-- inserting their replacements.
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
  return null;
end;
$$;

revoke all on function public.check_member_promo_min_spend() from public, anon, authenticated;

drop trigger if exists member_promo_min_spend on public.order_items;
create constraint trigger member_promo_min_spend
  after update of quantity, price, menu_id or delete on public.order_items
  deferrable initially deferred
  for each row execute function public.check_member_promo_min_spend();

-- ---------------------------------------------------------------------------
-- 8. Reading
-- ---------------------------------------------------------------------------

-- member_card (20261209180100) with `promos`: this month's running promos and
-- how much of each this member has left. `promo` now carries only a legacy
-- free-text note for this month (the old app still reads it).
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
    'status',             case when v_active then 'active' when v_any then 'expired' else 'pending' end,
    'expires_at',         v_expires,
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

-- member_history (20261209180100) with the promo's title on promo rows.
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

-- Every promo, newest month first, with what it gave: uses and rupiah on paid
-- orders, and uses held by orders still open. Counts only, no member data, so
-- the owner may read it too.
create or replace function public.member_promo_log()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if coalesce(public.app_role(), '') not in ('cashier', 'admin', 'superadmin', 'owner') then
    raise exception 'Not authorised' using errcode = '42501';
  end if;

  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', p.id, 'month', p.month, 'title', p.title, 'description', p.description,
             'legacy', p.legacy,
             'discount_type', p.discount_type, 'discount_value', p.discount_value,
             'menu_ids', to_jsonb(p.menu_ids), 'categories', to_jsonb(p.categories),
             'menu_names', (select coalesce(jsonb_agg(m.name order by m.name), '[]'::jsonb)
                            from public.menus m where m.id = any (p.menu_ids)),
             'per_member_limit', p.per_member_limit, 'per_order_limit', p.per_order_limit,
             'min_spend', p.min_spend, 'days', to_jsonb(p.days),
             'time_from', to_char(p.time_from, 'HH24:MI'), 'time_to', to_char(p.time_to, 'HH24:MI'),
             'created_at', p.created_at, 'created_by_name', cb.name,
             'updated_at', p.updated_at,
             'ended_at', p.ended_at, 'ended_by_name', eb.name, 'end_reason', p.end_reason,
             'state', case
                        when p.ended_at is not null then 'ended'
                        when p.month > public.jakarta_month() then 'planned'
                        when p.month = public.jakarta_month() then 'running'
                        else 'finished'
                      end,
             'uses', s.uses, 'lines', s.lines, 'amount', s.amount, 'open_uses', s.open_uses
           ) order by p.month desc, p.id desc)
    from public.member_promos p
    left join public.profiles cb on cb.id = p.created_by
    left join public.profiles eb on eb.id = p.ended_by
    cross join lateral (
      select coalesce(sum(r.uses)   filter (where o.status = 'paid'), 0)::int    as uses,
             count(*)               filter (where o.status = 'paid')::int        as lines,
             coalesce(sum(r.amount) filter (where o.status = 'paid'), 0)::bigint as amount,
             coalesce(sum(r.uses)   filter (where o.status = 'unpaid'), 0)::int  as open_uses
      from public.member_redemptions r
      join public.orders o on o.id = r.order_id
      where r.promo_id = p.id
    ) s
  ), '[]'::jsonb);
end;
$$;

revoke all on function public.member_promo_log() from public, anon;
grant execute on function public.member_promo_log() to authenticated;

-- owner_member_report (20261209180100) with `promos`: per promo, the uses and
-- rupiah on orders paid in the range. `benefits` already gains a 'promo' key
-- by itself (it groups order_items.discount_kind).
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
