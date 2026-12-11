-- "Buka meja": a table's QR code takes orders only while staff have the table
-- open.
--
-- WHY
--
-- The sticker token is the customer's whole credential, and a sticker can be
-- photographed. Until now a photo taken last week let someone at home fill
-- the cashier's queue whenever the cafe was open. Every request still needed a
-- cashier's Terima, but a cashier who cannot see the table cannot tell a prank
-- from a real order. Now an empty table refuses outright.
--
-- WHEN A TABLE IS OPEN (table_open_reason)
--
--   'order'   it has an unpaid order (orders.table_id), made after it was last
--             closed. Covers the whole meal, however long.
--   'opened'  a staff member tapped Buka meja in the last 30 minutes. Long
--             enough to read the menu and order; after the first accepted
--             order, 'order' takes over.
--   'paid'    an order on it was paid in the last 15 minutes. A group that pays
--             and then wants dessert can still order without calling anyone.
--
-- Otherwise it is closed. Nothing has to run for a table to close: the rule
-- is evaluated on every request, so it closes itself 15 minutes after the last
-- payment (or 30 minutes after Buka meja with no order).
--
-- Tutup meja closes it at once, overriding all three: an unpaid order from
-- before the close no longer counts, nor does a payment. Buka meja clears that.
--
-- Orders the cashier types in have no table_id, so they do not open a table on
-- their own. set_order_table links one (or moves it to another table), which
-- also lets the cashier fix a QR order placed at the wrong table.

alter table public.tables
  add column if not exists opened_at timestamptz,
  add column if not exists opened_by uuid references public.profiles(id) on delete set null,
  add column if not exists closed_at timestamptz;

comment on column public.tables.opened_at is
  'Last Buka meja. The table takes QR orders for 30 minutes after it, and for as long as it has an unpaid order. See table_open_reason().';
comment on column public.tables.closed_at is
  'Last Tutup meja. Orders and payments from before it no longer keep the table open.';

create index if not exists orders_table_id_idx on public.orders (table_id) where table_id is not null;

-- ---------------------------------------------------------------------------
-- 1. The rule
-- ---------------------------------------------------------------------------

create or replace function public.table_open_reason(p_table_id bigint)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select case
    when not t.is_active then null
    when exists (
      select 1 from public.orders o
      where o.table_id = t.id
        and o.status = 'unpaid'
        and (t.closed_at is null or o.created_at > t.closed_at)
    ) then 'order'
    when t.opened_at is not null and t.opened_at > now() - interval '30 minutes' then 'opened'
    when exists (
      select 1 from public.orders o
      where o.table_id = t.id
        and o.status = 'paid'
        and o.paid_at > now() - interval '15 minutes'
        and (t.closed_at is null or o.paid_at > t.closed_at)
    ) then 'paid'
  end
  from public.tables t
  where t.id = p_table_id;
$$;

revoke all on function public.table_open_reason(bigint) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. The customer's functions
-- ---------------------------------------------------------------------------
--
-- Latest bodies (20261209160000), with `table_open` added to qr_menu's answer
-- and a `table_closed` refusal in submit_table_order, after the paused/closed
-- checks and before the rate limits. CREATE OR REPLACE keeps the anon grants.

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

  select id, label into v_table
  from public.tables
  where token = p_token and is_active;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'invalid_table');
  end if;

  select * into v_settings from public.qr_settings where id;

  return jsonb_build_object(
    'ok', true,
    'table_label', v_table.label,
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
    ), '[]'::jsonb)
  );
end;
$function$
;

CREATE OR REPLACE FUNCTION public.submit_table_order(p_token text, p_items jsonb, p_customer_name text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_table record;
  v_settings record;
  v_elem jsonb;
  v_menu record;
  v_menu_id bigint;
  v_qty integer;
  v_total integer := 0;
  v_request record;
  v_lines jsonb := '[]'::jsonb;
begin
  if p_token is null or length(p_token) > 64 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_table');
  end if;

  -- Locking the table row serialises submissions from the same table, so two
  -- phones submitting at once cannot both pass the pending-count check.
  select id, label into v_table
  from public.tables
  where token = p_token and is_active
  for update;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'invalid_table');
  end if;

  perform public.expire_stale_table_requests();

  select * into v_settings from public.qr_settings where id;
  if not v_settings.enabled then
    return jsonb_build_object('ok', false, 'reason', 'paused');
  end if;
  if not public.qr_is_open() then
    return jsonb_build_object('ok', false, 'reason', 'closed',
      'opens_at', to_char(v_settings.opens_at, 'HH24:MI'),
      'closes_at', to_char(v_settings.closes_at, 'HH24:MI'));
  end if;

  -- Only a table staff have opened takes orders: someone holding a photo of
  -- the sticker gets nothing while the table is empty. See table_open_reason.
  if public.table_open_reason(v_table.id) is null then
    return jsonb_build_object('ok', false, 'reason', 'table_closed');
  end if;

  -- Limits. Each bounds what one photographed sticker can do to the till: the
  -- queue for a table holds at most two at once, a table can send at most six
  -- in 15 minutes, and the whole cafe at most 30 waiting, whatever happens.
  if (select count(*) from public.table_requests
      where table_id = v_table.id and status = 'pending') >= 2 then
    return jsonb_build_object('ok', false, 'reason', 'too_many_pending');
  end if;

  if (select count(*) from public.table_requests
      where table_id = v_table.id and created_at > now() - interval '15 minutes') >= 6 then
    return jsonb_build_object('ok', false, 'reason', 'rate_limited');
  end if;

  if (select count(*) from public.table_requests where status = 'pending') >= 30 then
    return jsonb_build_object('ok', false, 'reason', 'busy');
  end if;

  -- The cart: 1–20 lines, 1–20 of each, at most 50 items in all.
  if p_items is null or jsonb_typeof(p_items) <> 'array'
     or jsonb_array_length(p_items) not between 1 and 20 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_items');
  end if;

  for v_elem in select value from jsonb_array_elements(p_items)
  loop
    if jsonb_typeof(v_elem) <> 'object'
       or jsonb_typeof(v_elem -> 'menu_id') <> 'number'
       or jsonb_typeof(v_elem -> 'quantity') <> 'number'
       or (v_elem ? 'note' and jsonb_typeof(v_elem -> 'note') not in ('string', 'null'))
    then
      return jsonb_build_object('ok', false, 'reason', 'invalid_items');
    end if;

    -- Whole numbers only; a quantity of 1.5 is not "1".
    if (v_elem ->> 'menu_id') !~ '^[0-9]{1,18}$' or (v_elem ->> 'quantity') !~ '^[0-9]{1,2}$' then
      return jsonb_build_object('ok', false, 'reason', 'invalid_items');
    end if;

    v_menu_id := (v_elem ->> 'menu_id')::bigint;
    v_qty := (v_elem ->> 'quantity')::integer;

    if v_qty not between 1 and 20 then
      return jsonb_build_object('ok', false, 'reason', 'invalid_items');
    end if;

    v_total := v_total + v_qty;
    if v_total > 50 then
      return jsonb_build_object('ok', false, 'reason', 'too_many_items');
    end if;

    -- Name and price from the menu, as it stands now. Anything else the client
    -- put in the element is never read.
    select id, name, price into v_menu
    from public.menus
    where id = v_menu_id and is_active and available;

    if not found then
      return jsonb_build_object('ok', false, 'reason', 'unavailable', 'menu_id', v_menu_id);
    end if;

    v_lines := v_lines || jsonb_build_object(
      'menu_id', v_menu.id,
      'name', v_menu.name,
      'price', v_menu.price,
      'quantity', v_qty,
      'note', public.clean_customer_text(v_elem ->> 'note', 120)
    );
  end loop;

  insert into public.table_requests (table_id, customer_name)
  values (v_table.id, public.clean_customer_text(p_customer_name, 40))
  returning id, public_id into v_request;

  insert into public.table_request_items (request_id, menu_id, name, price, quantity, note)
  select v_request.id,
         (l ->> 'menu_id')::bigint,
         l ->> 'name',
         (l ->> 'price')::integer,
         (l ->> 'quantity')::integer,
         l ->> 'note'
  from jsonb_array_elements(v_lines) l;

  return jsonb_build_object('ok', true, 'request_id', v_request.public_id, 'status', 'pending');
end;
$function$
;


-- ---------------------------------------------------------------------------
-- 3. Staff: open, close, see, move
-- ---------------------------------------------------------------------------

create or replace function public.open_table(p_table_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(public.caller_role(), '') not in ('cashier', 'admin', 'superadmin') then
    raise exception 'Only staff can open tables' using errcode = '42501';
  end if;

  update public.tables
  set opened_at = now(), opened_by = auth.uid(), closed_at = null
  where id = p_table_id and is_active;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.close_table(p_table_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(public.caller_role(), '') not in ('cashier', 'admin', 'superadmin') then
    raise exception 'Only staff can close tables' using errcode = '42501';
  end if;

  -- Pending requests are left for the cashier: one may be real, sent just
  -- before the table was closed.
  update public.tables
  set opened_at = null, closed_at = now()
  where id = p_table_id;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  return jsonb_build_object('ok', true);
end;
$$;

-- Every active table with whether it takes QR orders and why, for the
-- cashier's Meja sheet. `open_until` is when an 'opened' or 'paid' table will
-- close itself; null for 'order' (open until paid) and for a closed table.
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
    select jsonb_agg(row_to_json(r) order by r.label)
    from (
      select
        t.id,
        t.label,
        s.reason as open_reason,
        case s.reason
          when 'opened' then t.opened_at + interval '30 minutes'
          when 'paid' then (
            select max(o.paid_at) from public.orders o
            where o.table_id = t.id and o.status = 'paid'
          ) + interval '15 minutes'
        end as open_until,
        coalesce((
          select jsonb_agg(o.id order by o.id)
          from public.orders o
          where o.table_id = t.id and o.status = 'unpaid'
        ), '[]'::jsonb) as unpaid_order_ids
      from public.tables t
      cross join lateral (select public.table_open_reason(t.id) as reason) s
      where t.is_active
    ) r
  ), '[]'::jsonb);
end;
$$;

-- Link an unpaid order to a table, move it to another, or (p_table_id null)
-- unlink it. Moving also renames the order's seat to the table's label, since
-- that is what the cashier reads. A table that gets an order this way opens
-- (an earlier Tutup meja no longer applies).
create or replace function public.set_order_table(p_order_id bigint, p_table_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order record;
  v_label text;
begin
  if coalesce(public.caller_role(), '') not in ('cashier', 'admin', 'superadmin') then
    raise exception 'Only staff can move orders' using errcode = '42501';
  end if;

  select * into v_order from public.orders where id = p_order_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  if v_order.status <> 'unpaid' then
    return jsonb_build_object('ok', false, 'reason', 'order_not_open');
  end if;

  if p_table_id is null then
    update public.orders set table_id = null where id = p_order_id;
    return jsonb_build_object('ok', true);
  end if;

  select label into v_label from public.tables where id = p_table_id and is_active;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'table_not_found');
  end if;

  update public.orders set table_id = p_table_id, seat = v_label where id = p_order_id;
  update public.tables set closed_at = null where id = p_table_id;

  -- Requests still waiting from the old table stay where they are: the
  -- customer's page polls them by their own id, not by the order.
  return jsonb_build_object('ok', true, 'seat', v_label);
end;
$$;

revoke all on function public.open_table(bigint) from public, anon, authenticated;
revoke all on function public.close_table(bigint) from public, anon, authenticated;
revoke all on function public.staff_tables() from public, anon, authenticated;
revoke all on function public.set_order_table(bigint, bigint) from public, anon, authenticated;
grant execute on function public.open_table(bigint) to authenticated;
grant execute on function public.close_table(bigint) to authenticated;
grant execute on function public.staff_tables() to authenticated;
grant execute on function public.set_order_table(bigint, bigint) to authenticated;
