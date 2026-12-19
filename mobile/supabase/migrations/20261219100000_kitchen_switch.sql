-- The superadmin's switch for the whole kitchen system, "in case of anything".
--
--   kitchen_settings.kitchen_enabled
--     true   (default) as before: the kitchen/bar monitor marks lines served,
--            the slow-line alarm rings, the cashier sees "Dimasak x/y" and
--            "Diantar…", and the customer's page follows each line from
--            "Belum diproses" to "Sedang dibuat" to "Sudah diantar".
--     false  the café works as it did before kitchen status existed. The
--            monitor shows "Sistem dapur dimatikan", no alarm rings on any
--            tablet, the cashier's cards only say whether a round is printed
--            (printing a kitchen ticket still marks its lines sent), and the
--            customer's page shows "Diterima" for every line instead of a
--            "Sedang dibuat" that nobody will ever move on.
--
-- Separate from alarm_enabled (20261212100100), which only silences the timer
-- while the monitor keeps working.
--
-- WHO CAN DO WHAT
--
-- Staff read the row as before (RLS on app_role()). Only a superadmin changes
-- it, through set_kitchen_enabled(), gated on caller_role() like
-- update_kitchen_settings. The owner is refused by reject_owner_writes.
--
-- The customer's page (anon) does not read the setting. table_bill and
-- table_request_status read it inside their own definer bodies and simply
-- answer 'received' for each line: no new field, nothing more exposed. An
-- older copy of the page that does not know 'received' shows no badge, which
-- is also harmless.
--
-- mark_items_served and set_line_served_units are left alone: with the switch
-- off the app hides their buttons, and a call that still arrives (an old APK)
-- only records a time nobody reads until the switch is back on.

alter table public.kitchen_settings
  add column if not exists kitchen_enabled boolean not null default true;

comment on column public.kitchen_settings.kitchen_enabled is
  'False turns the kitchen system off: no monitor, no alarms, no served tracking on the cashier or the customer page. Superadmin only, via set_kitchen_enabled().';

-- For the definer functions below. Not callable by clients: staff read the
-- table, and anon never needs the raw value.
create or replace function public.kitchen_enabled()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((select kitchen_enabled from public.kitchen_settings where id), true);
$$;

revoke all on function public.kitchen_enabled() from public, anon, authenticated;

create or replace function public.set_kitchen_enabled(p_enabled boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(public.caller_role(), '') <> 'superadmin' then
    raise exception 'Only a superadmin can turn the kitchen system on or off' using errcode = '42501';
  end if;
  if p_enabled is null then
    raise exception 'On or off is required' using errcode = '22023';
  end if;

  update public.kitchen_settings
  set kitchen_enabled = p_enabled,
      updated_at = now(),
      updated_by = auth.uid()
  where id;
end;
$$;

revoke all on function public.set_kitchen_enabled(boolean) from public, anon, authenticated;
grant execute on function public.set_kitchen_enabled(boolean) to authenticated;

-- ---------------------------------------------------------------------------
-- The customer's page
-- ---------------------------------------------------------------------------
--
-- Latest bodies (20261212120000) with one change each: while the kitchen
-- system is off, a line's state is 'received' and its served_qty 0.

create or replace function public.table_bill(p_token text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_table record;
  v_kitchen boolean := public.kitchen_enabled();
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
              'served_qty', case
                when not v_kitchen then 0
                when i.served_at is not null then i.quantity
                else least(i.served_qty, i.quantity)
              end,
              'note', i.notes,
              'round', i.print_batch,
              'amount', i.price * i.quantity - coalesce(i.discount_amount, 0),
              'state', case
                when not v_kitchen then 'received'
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
  v_kitchen boolean := public.kitchen_enabled();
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
              -- Kitchen system off: nothing on this page would ever move on.
              when not v_kitchen then 'received'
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
