-- An order that moves to another table takes the table's open state with it.
--
-- set_order_table (the pin icon: Meja 4 -> Meja 3) and merge_orders (Gabung
-- meja) already opened the new table, but left the old one as it was. If the
-- cashier had pressed Buka meja there, it stayed open for up to 30 minutes:
-- empty, yet taking QR orders without the "cek dulu" mark. Now the old table
-- closes as soon as no unpaid order of this visit is left on it, the same test
-- and the same effect as close_table_when_paid (20261212100600). It stays open
-- while another unpaid order is there, and nothing happens when the order
-- stays on the same table.
--
-- The customer's phone still on the old table's page keeps polling its own
-- request. table_request_status now says when that request's order sits on a
-- different table (`moved`, `moved_to_label`), so the page can say where it
-- went. It gives the label only, never the new table's token. Nobody else
-- scanning the old table sees anything of it.
--
-- Moving onto a closed table now also starts a new visit there (opened_at),
-- as Buka meja does. Before, it only cleared closed_at, and the table's bill
-- then showed the previous group's paid orders from the last 6 hours.

-- Closes a table that has no unpaid order of the current visit. Internal:
-- called by the definer functions below, not by clients.
create or replace function public.close_table_if_empty(p_table_id bigint)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_table_id is null then
    return;
  end if;

  update public.tables t
  set opened_at = null, closed_at = now()
  where t.id = p_table_id
    and not exists (
      select 1 from public.orders o
      where o.table_id = t.id
        and o.status = 'unpaid'
        and (t.closed_at is null or o.created_at > t.closed_at)
    );
end;
$$;

revoke all on function public.close_table_if_empty(bigint) from public, anon, authenticated;

create or replace function public.set_order_table(p_order_id bigint, p_table_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order record;
  v_label text;
  v_was_open boolean;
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
    perform public.close_table_if_empty(v_order.table_id);
    return jsonb_build_object('ok', true);
  end if;

  select label into v_label from public.tables where id = p_table_id and is_active;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'table_not_found');
  end if;

  -- Whether the new table was open, read before this order lands on it.
  v_was_open := public.table_open_reason(p_table_id) is not null;

  update public.orders set table_id = p_table_id, seat = v_label where id = p_order_id;
  -- A closed table starts a new visit, the way Buka meja does, so its bill
  -- (table_bill) doesn't bring back the previous group's paid orders. A table
  -- that is already open keeps its visit. (Before 20261212100900 this only
  -- cleared closed_at, which also cleared that boundary.)
  update public.tables
  set opened_at = case when v_was_open then opened_at else now() end,
      closed_at = null
  where id = p_table_id;

  -- The table it left, if nothing unpaid is still there (20261212100900).
  if v_order.table_id is distinct from p_table_id then
    perform public.close_table_if_empty(v_order.table_id);
  end if;

  -- Requests from the old table stay where they are: the customer's page
  -- polls them by their own id, and table_request_status tells that phone
  -- the order has moved.
  return jsonb_build_object('ok', true, 'seat', v_label);
end;
$$;


revoke all on function public.set_order_table(bigint, bigint) from public, anon, authenticated;
grant execute on function public.set_order_table(bigint, bigint) to authenticated;

create or replace function public.merge_orders(p_source bigint, p_target bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_src record;
  v_dst record;
  v_offset integer;
  v_moved integer;
  v_seat text;
begin
  if coalesce(public.caller_role(), '') not in ('cashier', 'admin', 'superadmin') then
    raise exception 'Only staff can combine orders' using errcode = '42501';
  end if;

  if p_source is null or p_target is null or p_source = p_target then
    return jsonb_build_object('ok', false, 'reason', 'same_order');
  end if;

  -- Lock in id order so two tablets merging the same pair opposite ways wait
  -- for each other instead of deadlocking.
  perform 1 from public.orders
  where id in (p_source, p_target)
  order by id
  for update;

  select * into v_src from public.orders where id = p_source;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  select * into v_dst from public.orders where id = p_target;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  if v_src.status <> 'unpaid' or v_dst.status <> 'unpaid' then
    return jsonb_build_object('ok', false, 'reason', 'not_open');
  end if;
  if coalesce(v_src.reopen_seq, 0) > 0 or coalesce(v_dst.reopen_seq, 0) > 0 then
    return jsonb_build_object('ok', false, 'reason', 'in_correction');
  end if;
  if exists (
    select 1 from public.order_payments where order_id in (p_source, p_target)
  ) then
    return jsonb_build_object('ok', false, 'reason', 'payment_started');
  end if;
  if coalesce(v_src.discount, 0) is distinct from coalesce(v_dst.discount, 0)
     or coalesce(v_src.tax, 10) is distinct from coalesce(v_dst.tax, 10)
  then
    return jsonb_build_object('ok', false, 'reason', 'terms_differ');
  end if;
  if exists (select 1 from public.order_override_log where order_id = p_source) then
    return jsonb_build_object('ok', false, 'reason', 'has_log');
  end if;

  -- Members (20261209180100). A benefit's record is keyed to its order, so
  -- deleting the source would cascade it away while the moved line kept its
  -- discount: a reward or birthday treat that could be claimed again.
  if exists (select 1 from public.member_redemptions where order_id = p_source) then
    return jsonb_build_object('ok', false, 'reason', 'member_benefit');
  end if;
  if v_src.member_id is not null and v_dst.member_id is not null
     and v_src.member_id <> v_dst.member_id
  then
    return jsonb_build_object('ok', false, 'reason', 'members_differ');
  end if;
  -- The target takes the source's member if it has none. guard_order_member
  -- refuses that change while the target carries a benefit (a welcome drink
  -- can sit on an order with no member yet), so say so instead of erroring.
  if v_src.member_id is not null and v_dst.member_id is null
     and exists (select 1 from public.member_redemptions where order_id = p_target)
  then
    return jsonb_build_object('ok', false, 'reason', 'member_benefit');
  end if;

  select coalesce(max(print_batch), 0) into v_offset
  from public.order_items where order_id = p_target;

  update public.order_items
  set order_id = p_target,
      print_batch = coalesce(print_batch, 1) + v_offset
  where order_id = p_source;

  get diagnostics v_moved = row_count;

  -- The customer's QR page finds its lines by order and round.
  update public.table_requests
  set order_id = p_target,
      print_batch = case when print_batch is null then null else print_batch + v_offset end
  where order_id = p_source;

  v_seat := case
    when nullif(btrim(coalesce(v_src.seat, '')), '') is null then v_dst.seat
    when nullif(btrim(coalesce(v_dst.seat, '')), '') is null then v_src.seat
    when v_dst.seat = v_src.seat then v_dst.seat
    else v_dst.seat || ' + ' || v_src.seat
  end;

  update public.orders
  set seat = v_seat,
      table_id = coalesce(v_dst.table_id, v_src.table_id),
      member_id = coalesce(v_dst.member_id, v_src.member_id)
  where id = p_target;

  delete from public.orders where id = p_source;

  -- The source's table, when the combined order lives elsewhere and nothing
  -- unpaid is left there (20261212100900).
  if v_src.table_id is distinct from coalesce(v_dst.table_id, v_src.table_id) then
    perform public.close_table_if_empty(v_src.table_id);
  end if;

  return jsonb_build_object('ok', true, 'order_id', p_target, 'moved', v_moved, 'offset', v_offset);
end;
$$;


revoke all on function public.merge_orders(bigint, bigint) from public, anon, authenticated;
grant execute on function public.merge_orders(bigint, bigint) to authenticated;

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
begin
  if p_token is null or length(p_token) > 64 or p_request_id is null then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  perform public.expire_stale_table_requests();

  -- Both the token and the request id: a request id alone, seen over someone's
  -- shoulder, is not enough to read what another table ordered.
  select r.id, r.status, r.created_at, r.handled_at, r.reject_reason,
         r.order_id, r.print_batch, r.table_id, t.label
    into v_req
  from public.table_requests r
  join public.tables t on t.id = r.table_id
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
      select label into v_moved_to from public.tables where id = v_order_table;
    end if;
  end if;

  return jsonb_build_object(
    'ok', true,
    'status', v_req.status,
    'table_label', v_req.label,
    'created_at', v_req.created_at,
    'handled_at', v_req.handled_at,
    'reject_reason', v_req.reject_reason,
    'paid', coalesce(v_order_status = 'paid', false),
    'moved', v_moved,
    'moved_to_label', v_moved_to,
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
