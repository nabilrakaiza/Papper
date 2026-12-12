-- Table areas: the café's 48 seats in 8 areas.
--
-- Until now every table was one flat list of labels. At the café's real size
-- (Area Bar B-01..B-05, Area Jurang J3-01..J3-05, Cottage C1..C3, ...) that is
-- a long scroll for the cashier, so a table now belongs to an area, and areas
-- have an order that follows the café's layout.
--
--   table_areas      id, name ("Area Jurang"), sort_order
--   tables.area_id   the table's area; NULL is shown as "Lainnya", after
--                    every named area. Existing tables start there.
--
-- Deleting an area moves its tables to Lainnya (ON DELETE SET NULL); nothing
-- about a table but its grouping depends on its area.
--
-- WHO CAN DO WHAT
--
-- Same as tables (20261209160000, 20261211100100): staff read areas through
-- RLS gated on app_role(), and nobody but a superadmin changes them, only
-- through the definer functions below (caller_role() is app_role(), so a
-- pending account or a superadmin without their two-step code is refused).
-- The owner is refused every write by reject_owner_writes, as everywhere.
--
-- The customer's page (anon) learns an area's name only through the token
-- functions that already gave it the table's label: qr_menu, table_bill and
-- table_request_status now say "Area Jurang" next to "J3-02".
--
-- BULK ADD
--
-- bulk_create_tables(area, 'J3-', 1, 5, 2) adds J3-01 .. J3-05 to an area in
-- one call. A label that already exists (any case, any area, active or not) is
-- skipped and reported back, so running it twice is harmless.

-- ---------------------------------------------------------------------------
-- 1. Areas
-- ---------------------------------------------------------------------------

create table if not exists public.table_areas (
  id bigint generated always as identity primary key,
  name text not null check (length(btrim(name)) between 1 and 40),
  sort_order integer not null default 0,
  created_at timestamptz not null default now()
);

create unique index if not exists table_areas_name_ci_key on public.table_areas (lower(btrim(name)));

comment on table public.table_areas is
  'Areas of the café (Area Bar, Deck Atas, ...) that tables are grouped by, in sort_order. A table with no area shows as "Lainnya".';

alter table public.tables
  add column if not exists area_id bigint references public.table_areas(id) on delete set null;

create index if not exists tables_area_id_idx on public.tables (area_id);

comment on column public.tables.area_id is
  'The table''s area (table_areas). NULL: shown as "Lainnya", after every named area.';

alter table public.table_areas enable row level security;

revoke all on public.table_areas from public, anon, authenticated;
grant select on public.table_areas to authenticated;
grant all on public.table_areas to service_role;

-- The token stays out of the column grant (20261209160000); the area joins it.
grant select (area_id) on public.tables to authenticated;

drop policy if exists "Staff read table areas" on public.table_areas;
create policy "Staff read table areas" on public.table_areas
  for select to authenticated using ((select public.app_role()) is not null);

drop trigger if exists reject_owner_writes on public.table_areas;
create trigger reject_owner_writes
  before insert or update or delete on public.table_areas
  for each statement execute function public.reject_owner_writes();

-- ---------------------------------------------------------------------------
-- 2. Superadmin: areas
-- ---------------------------------------------------------------------------

create or replace function public.create_table_area(p_name text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row record;
  v_name text := public.clean_customer_text(p_name, 40);
begin
  if coalesce(public.caller_role(), '') <> 'superadmin' then
    raise exception 'Only a superadmin can add table areas' using errcode = '42501';
  end if;
  if v_name is null then
    raise exception 'Area name is required' using errcode = '22023';
  end if;

  -- A duplicate name raises 23505 from table_areas_name_ci_key. New areas go
  -- last; reorder_table_areas moves them.
  insert into public.table_areas (name, sort_order)
  values (v_name, coalesce((select max(sort_order) + 1 from public.table_areas), 1))
  returning id, name, sort_order into v_row;

  return to_jsonb(v_row);
end;
$$;

create or replace function public.rename_table_area(p_id bigint, p_name text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text := public.clean_customer_text(p_name, 40);
begin
  if coalesce(public.caller_role(), '') <> 'superadmin' then
    raise exception 'Only a superadmin can change table areas' using errcode = '42501';
  end if;
  if v_name is null then
    raise exception 'Area name is required' using errcode = '22023';
  end if;

  update public.table_areas set name = v_name where id = p_id;

  if not found then
    raise exception 'Area % not found', p_id using errcode = 'P0002';
  end if;
end;
$$;

-- The areas in the order given: the first is shown first. Areas left out keep
-- their place after the ones listed.
create or replace function public.reorder_table_areas(p_ids bigint[])
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(public.caller_role(), '') <> 'superadmin' then
    raise exception 'Only a superadmin can change table areas' using errcode = '42501';
  end if;

  with listed as (
    select id, min(ord)::integer as pos
    from unnest(coalesce(p_ids, '{}'::bigint[])) with ordinality as u(id, ord)
    group by id
  ),
  ranked as (
    select a.id,
           row_number() over (order by l.pos nulls last, a.sort_order, a.name)::integer as pos
    from public.table_areas a
    left join listed l on l.id = a.id
  )
  update public.table_areas a
  set sort_order = r.pos
  from ranked r
  where r.id = a.id and a.sort_order is distinct from r.pos;
end;
$$;

-- Its tables move to Lainnya; they keep their labels and QR codes.
create or replace function public.delete_table_area(p_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_moved integer;
begin
  if coalesce(public.caller_role(), '') <> 'superadmin' then
    raise exception 'Only a superadmin can delete table areas' using errcode = '42501';
  end if;

  select count(*) into v_moved from public.tables where area_id = p_id;

  delete from public.table_areas where id = p_id;
  if not found then
    raise exception 'Area % not found', p_id using errcode = 'P0002';
  end if;

  return jsonb_build_object('ok', true, 'moved_to_lainnya', v_moved);
end;
$$;

-- NULL moves the table to Lainnya.
create or replace function public.set_table_area(p_table_id bigint, p_area_id bigint)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(public.caller_role(), '') <> 'superadmin' then
    raise exception 'Only a superadmin can change tables' using errcode = '42501';
  end if;
  if p_area_id is not null and not exists (select 1 from public.table_areas where id = p_area_id) then
    raise exception 'Area % not found', p_area_id using errcode = 'P0002';
  end if;

  update public.tables set area_id = p_area_id where id = p_table_id;

  if not found then
    raise exception 'Table % not found', p_table_id using errcode = 'P0002';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- 3. Superadmin: tables, now with an area
-- ---------------------------------------------------------------------------
--
-- create_table gains the area. Dropped and re-created rather than overloaded,
-- so a call with only p_label (the APK before this change) still resolves to
-- exactly one function.

drop function if exists public.create_table(text);

create or replace function public.create_table(p_label text, p_area_id bigint default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row record;
  v_label text := public.clean_customer_text(p_label, 40);
begin
  if coalesce(public.caller_role(), '') <> 'superadmin' then
    raise exception 'Only a superadmin can add tables' using errcode = '42501';
  end if;
  if v_label is null then
    raise exception 'Table label is required' using errcode = '22023';
  end if;
  if p_area_id is not null and not exists (select 1 from public.table_areas where id = p_area_id) then
    raise exception 'Area % not found', p_area_id using errcode = 'P0002';
  end if;

  -- A duplicate label raises 23505 from tables_label_ci_key.
  insert into public.tables (label, area_id) values (v_label, p_area_id)
  returning id, label, token, is_active, created_at, area_id into v_row;

  return to_jsonb(v_row);
end;
$$;

-- prefix || number, for every number from p_from to p_to, the number padded
-- with zeros to p_pad digits: ('J3-', 1, 5, 2) is J3-01 .. J3-05, ('C', 1, 3, 0)
-- is C1 .. C3. The prefix is kept as typed apart from leading spaces, so
-- 'Meja ' gives "Meja 1". At most 100 labels a call.
--
-- Labels that already exist are skipped, not an error: { created, skipped },
-- each a list of labels in order.
create or replace function public.bulk_create_tables(
  p_area_id bigint,
  p_prefix text,
  p_from integer,
  p_to integer,
  p_pad integer default 0
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_prefix text := ltrim(regexp_replace(coalesce(p_prefix, ''), '[[:cntrl:]]+', '', 'g'));
  v_pad integer := coalesce(p_pad, 0);
  v_created jsonb := '[]'::jsonb;
  v_skipped jsonb := '[]'::jsonb;
  v_label text;
  v_id bigint;
  n integer;
begin
  if coalesce(public.caller_role(), '') <> 'superadmin' then
    raise exception 'Only a superadmin can add tables' using errcode = '42501';
  end if;
  if p_from is null or p_to is null or p_from < 0 or p_to < p_from or p_to - p_from >= 100 then
    raise exception 'Number range must be 0 or more, from <= to, at most 100 tables' using errcode = '22023';
  end if;
  if v_pad < 0 or v_pad > 4 then
    raise exception 'Padding must be 0 to 4 digits' using errcode = '22023';
  end if;
  if length(v_prefix) + greatest(v_pad, length(p_to::text)) > 40 then
    raise exception 'Table label would be longer than 40 characters' using errcode = '22023';
  end if;
  if p_area_id is not null and not exists (select 1 from public.table_areas where id = p_area_id) then
    raise exception 'Area % not found', p_area_id using errcode = 'P0002';
  end if;

  for n in p_from .. p_to loop
    v_label := v_prefix || lpad(n::text, greatest(v_pad, length(n::text)), '0');
    v_id := null;

    insert into public.tables (label, area_id) values (v_label, p_area_id)
    on conflict (lower(btrim(label))) do nothing
    returning id into v_id;

    if v_id is null then
      v_skipped := v_skipped || to_jsonb(v_label);
    else
      v_created := v_created || to_jsonb(v_label);
    end if;
  end loop;

  return jsonb_build_object('ok', true, 'created', v_created, 'skipped', v_skipped);
end;
$$;

-- Latest body (20261209160000) with the area added, in area order.
create or replace function public.list_tables_with_tokens()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if coalesce(public.caller_role(), '') <> 'superadmin' then
    raise exception 'Only a superadmin can read table QR tokens' using errcode = '42501';
  end if;

  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', t.id, 'label', t.label, 'token', t.token, 'is_active', t.is_active,
      'created_at', t.created_at, 'area_id', t.area_id, 'area', a.name
    ) order by a.sort_order nulls last, a.name, t.label)
    from public.tables t
    left join public.table_areas a on a.id = t.area_id
  ), '[]'::jsonb);
end;
$$;

revoke all on function public.create_table_area(text) from public, anon, authenticated;
revoke all on function public.rename_table_area(bigint, text) from public, anon, authenticated;
revoke all on function public.reorder_table_areas(bigint[]) from public, anon, authenticated;
revoke all on function public.delete_table_area(bigint) from public, anon, authenticated;
revoke all on function public.set_table_area(bigint, bigint) from public, anon, authenticated;
revoke all on function public.create_table(text, bigint) from public, anon, authenticated;
revoke all on function public.bulk_create_tables(bigint, text, integer, integer, integer) from public, anon, authenticated;
grant execute on function public.create_table_area(text) to authenticated;
grant execute on function public.rename_table_area(bigint, text) to authenticated;
grant execute on function public.reorder_table_areas(bigint[]) to authenticated;
grant execute on function public.delete_table_area(bigint) to authenticated;
grant execute on function public.set_table_area(bigint, bigint) to authenticated;
grant execute on function public.create_table(text, bigint) to authenticated;
grant execute on function public.bulk_create_tables(bigint, text, integer, integer, integer) to authenticated;

-- ---------------------------------------------------------------------------
-- 4. Staff: the Meja list, grouped
-- ---------------------------------------------------------------------------
--
-- Latest body (20261212100600) with the area's id, name and place, sorted by
-- area. The app sorts labels within an area itself (J3-2 before J3-10).

create or replace function public.staff_tables()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if public.caller_role() is null then
    raise exception 'Not authorised' using errcode = '42501';
  end if;

  return coalesce((
    select jsonb_agg(row_to_json(r) order by r.area_sort nulls last, r.area, r.label)
    from (
      select
        t.id,
        t.label,
        t.area_id,
        a.name as area,
        a.sort_order as area_sort,
        s.reason as open_reason,
        case s.reason
          when 'opened' then t.opened_at + interval '30 minutes'
        end as open_until,
        coalesce((
          select jsonb_agg(o.id order by o.id)
          from public.orders o
          where o.table_id = t.id and o.status = 'unpaid'
        ), '[]'::jsonb) as unpaid_order_ids
      from public.tables t
      left join public.table_areas a on a.id = t.area_id
      cross join lateral (select public.table_open_reason(t.id) as reason) s
      where t.is_active
    ) r
  ), '[]'::jsonb);
end;
$$;

-- ---------------------------------------------------------------------------
-- 5. The customer's page: the area next to the label
-- ---------------------------------------------------------------------------
--
-- `table_area` is the area's name, or null for a table in Lainnya (the page
-- then shows the label alone). Bodies otherwise as their latest versions:
-- qr_menu 20261212100200, table_bill 20261212100500, table_request_status
-- 20261212100900 (which also gains `moved_to_area`). CREATE OR REPLACE keeps
-- their anon grants.

CREATE OR REPLACE FUNCTION public.qr_menu(p_token text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_table record;
  v_settings record;
begin
  if p_token is null or length(p_token) > 64 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_table');
  end if;

  select t.id, t.label, a.name as area into v_table
  from public.tables t
  left join public.table_areas a on a.id = t.area_id
  where t.token = p_token and t.is_active;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'invalid_table');
  end if;

  select * into v_settings from public.qr_settings where id;

  return jsonb_build_object(
    'ok', true,
    'table_label', v_table.label,
    'table_area', v_table.area,
    'enabled', v_settings.enabled,
    'open', public.qr_is_open(),
    'opens_at', to_char(v_settings.opens_at, 'HH24:MI'),
    'closes_at', to_char(v_settings.closes_at, 'HH24:MI'),
    -- Whether staff have opened this table. The page shows it before the
    -- customer fills a cart; submit_table_order enforces it.
    'table_open', public.table_open_reason(v_table.id) is not null,
    'menu', coalesce((
      select jsonb_agg(
        jsonb_build_object('id', m.id, 'name', m.name, 'price', m.price, 'category', m.category)
        order by m.category, m.name
      )
      from public.menus m
      where m.is_active and m.available
        and not public.is_membership_menu(m.id)
    ), '[]'::jsonb)
  );
end;
$function$
;

create or replace function public.table_bill(p_token text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_table record;
begin
  if p_token is null or length(p_token) > 64 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_table');
  end if;

  select t.id, t.label, t.opened_at, t.closed_at, a.name as area into v_table
  from public.tables t
  left join public.table_areas a on a.id = t.area_id
  where t.token = p_token and t.is_active;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'invalid_table');
  end if;

  if public.table_open_reason(v_table.id) is null then
    return jsonb_build_object('ok', true, 'open', false, 'table_label', v_table.label,
                              'table_area', v_table.area);
  end if;

  return jsonb_build_object(
    'ok', true,
    'open', true,
    'table_label', v_table.label,
    'table_area', v_table.area,
    'orders', coalesce((
      select jsonb_agg(o.bill order by o.created_at)
      from (
        select ord.created_at,
          jsonb_build_object(
            'number', ord.daily_number,
            'customer_name', ord.customer_name,
            'status', ord.status,
            'discount', ord.discount,
            'tax', ord.tax,
            'lines', coalesce(lines.list, '[]'::jsonb),
            'subtotal', coalesce(lines.subtotal, 0),
            'total', public.order_total(coalesce(lines.subtotal, 0), ord.discount, ord.tax),
            'paid_amount', coalesce((
              select sum(p.amount) from public.order_payments p
              where p.order_id = ord.id and p.reopen_seq = ord.reopen_seq
            ), 0)
          ) as bill
        from public.orders ord
        left join lateral (
          select
            jsonb_agg(jsonb_build_object(
              'name', i.name,
              'quantity', i.quantity,
              'served_qty', case when i.served_at is not null then i.quantity else least(i.served_qty, i.quantity) end,
              'note', i.notes,
              'round', i.print_batch,
              'amount', i.price * i.quantity - coalesce(i.discount_amount, 0),
              'state', case
                when not i.is_sent then 'waiting'
                when i.served_at is not null then 'served'
                else 'cooking'
              end
            ) order by i.print_batch, i.id) as list,
            sum(i.price * i.quantity - coalesce(i.discount_amount, 0)) as subtotal
          from public.order_items i
          where i.order_id = ord.id
            and not i.is_cancelled
            and i.quantity > 0
        ) lines on true
        where ord.table_id = v_table.id
          and (
            (ord.status = 'unpaid'
              and ord.created_at > coalesce(v_table.closed_at, '-infinity'::timestamptz))
            -- Paid after the table's last close and its last Buka meja (which
            -- clears closed_at), and in any case within a few hours.
            or (ord.status = 'paid'
              and ord.paid_at > greatest(
                coalesce(v_table.closed_at, '-infinity'::timestamptz),
                coalesce(v_table.opened_at, '-infinity'::timestamptz),
                now() - interval '6 hours'))
          )
      ) o
    ), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.table_bill(text) from public, anon, authenticated;
grant execute on function public.table_bill(text) to anon, authenticated;

create or replace function public.table_request_status(p_token text, p_request_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_req record;
  v_order_status text;
  v_order_table bigint;
  v_moved boolean := false;
  v_moved_to text;
  v_moved_to_area text;
begin
  if p_token is null or length(p_token) > 64 or p_request_id is null then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  perform public.expire_stale_table_requests();

  -- Both the token and the request id: a request id alone, seen over someone's
  -- shoulder, is not enough to read what another table ordered.
  select r.id, r.status, r.created_at, r.handled_at, r.reject_reason,
         r.order_id, r.print_batch, r.table_id, t.label, a.name as area
    into v_req
  from public.table_requests r
  join public.tables t on t.id = r.table_id
  left join public.table_areas a on a.id = t.area_id
  where r.public_id = p_request_id
    and t.token = p_token;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  if v_req.status = 'accepted' and v_req.order_id is not null then
    select status, table_id into v_order_status, v_order_table
    from public.orders where id = v_req.order_id;
    -- Moved to another table (or off tables altogether) by the cashier.
    -- Only the new table's label: never its token, which would let this
    -- phone order onto, and read the bill of, a table it isn't at.
    if v_order_status is not null and v_order_table is distinct from v_req.table_id then
      v_moved := true;
      select t.label, a.name into v_moved_to, v_moved_to_area
      from public.tables t
      left join public.table_areas a on a.id = t.area_id
      where t.id = v_order_table;
    end if;
  end if;

  return jsonb_build_object(
    'ok', true,
    'status', v_req.status,
    'table_label', v_req.label,
    'table_area', v_req.area,
    'created_at', v_req.created_at,
    'handled_at', v_req.handled_at,
    'reject_reason', v_req.reject_reason,
    'paid', coalesce(v_order_status = 'paid', false),
    'moved', v_moved,
    'moved_to_label', v_moved_to,
    'moved_to_area', v_moved_to_area,
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
        'name', i.name,
        'price', i.price,
        'quantity', i.quantity,
        'note', i.note,
        'kitchen', case
          when v_req.status <> 'accepted' or v_order_status is null then null
          else (
            select case
              when count(*) filter (where not o.is_cancelled) = 0 then 'changed'
              when bool_or(not o.is_sent and not o.is_cancelled) then 'waiting'
              when bool_or(o.served_at is null and not o.is_cancelled) then 'cooking'
              else 'served'
            end
            from public.order_items o
            where o.order_id = v_req.order_id
              and o.print_batch = v_req.print_batch
              and o.menu_id = i.menu_id
              and o.notes is not distinct from i.note
          )
        end
      ) order by i.id)
      from public.table_request_items i
      where i.request_id = v_req.id
    ), '[]'::jsonb)
  );
end;
$$;


revoke all on function public.table_request_status(text, uuid) from public, anon, authenticated;
grant execute on function public.table_request_status(text, uuid) to anon, authenticated;
