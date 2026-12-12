-- Serving part of a line: "2x Es Teh", one is ready, tick one.
--
-- Until now a kitchen line was served or not, all at once (served_at on each
-- row). order_items.served_qty now counts the units of a row that have gone
-- out. A row is fully served when served_qty = quantity, which is also when
-- served_at is set; in between it is still cooking, with some of it out.
--
--   * served_qty changes only inside mark_items_served and the new
--     set_line_served_units, under the same app.kitchen_serving flag as
--     served_at, so the kitchen account's one permitted write stays narrow.
--   * The paid-order lock freezes a list of columns and served_qty is not on
--     it, so a takeaway paid up front can still be served unit by unit.
--   * Cutting a row's quantity below what was served keeps only what fits;
--     raising it on a served row makes the new units unserved.
--
-- Existing served rows are backfilled as fully served.

alter table public.order_items
  add column if not exists served_qty integer not null default 0 check (served_qty >= 0);

comment on column public.order_items.served_qty is
  'Units of this row that have reached the table. Equals quantity when served_at is set. Set only by mark_items_served() and set_line_served_units().';

-- Before the trigger below starts guarding the column.
update public.order_items
set served_qty = quantity
where served_at is not null and served_qty <> quantity and quantity > 0;

create or replace function public.stamp_kitchen_times()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_src record;
begin
  if tg_op = 'UPDATE' then
    new.sent_at := old.sent_at;

    if coalesce(current_setting('app.kitchen_serving', true), '') <> 'true' then
      new.served_at := old.served_at;
      new.served_by := old.served_by;
      new.served_qty := old.served_qty;
    end if;

    -- A quantity cut below what was already served keeps only what fits; a
    -- quantity raised on a served row leaves the extra units to be served.
    if new.served_qty > greatest(new.quantity, 0) then
      new.served_qty := greatest(new.quantity, 0);
    end if;
    if new.served_at is not null and new.served_qty < new.quantity then
      new.served_at := null;
      new.served_by := null;
    end if;

    -- The transition only. Stamping any sent row whose sent_at is null would
    -- start a clock on every pre-migration line the first time its note or
    -- payer is edited.
    if new.is_sent is true
       and old.is_sent is distinct from true
       and new.sent_at is null
    then
      new.sent_at := now();
    end if;

    return new;
  end if;

  new.sent_at := null;
  new.served_at := null;
  new.served_by := null;
  new.served_qty := 0;

  if new.is_sent is true then
    select o.sent_at, o.served_at, o.served_by
      into v_src
    from public.order_items o
    where o.order_id = new.order_id
      and o.print_batch = new.print_batch
      and o.menu_id is not distinct from new.menu_id
      and o.name = new.name
      and o.notes is not distinct from new.notes
      and o.is_sent
    order by o.sent_at nulls last, o.id
    limit 1;

    if found then
      new.sent_at := v_src.sent_at;
      -- A part carved off a fully served line is served too; one carved off a
      -- partly served line starts at none, and the row it came from keeps
      -- the units already out.
      if v_src.served_at is not null then
        new.served_at := v_src.served_at;
        new.served_by := v_src.served_by;
        new.served_qty := greatest(new.quantity, 0);
      end if;
    end if;
  end if;

  return new;
end;
$$;

revoke all on function public.stamp_kitchen_times() from public, anon, authenticated;

-- Same as 20261209160100, keeping served_qty in step: all of it or none.
create or replace function public.mark_items_served(
  p_order_id bigint,
  p_item_ids bigint[],
  p_served boolean default true
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status text;
  v_count integer;
begin
  if coalesce(public.caller_role(), '') not in ('cashier', 'admin', 'superadmin', 'kitchen') then
    raise exception 'Only staff can mark food as served' using errcode = '42501';
  end if;

  select status into v_status from public.orders where id = p_order_id;
  if not found or v_status = 'cancelled' then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  if not exists (
    select 1 from public.order_items
    where order_id = p_order_id and id = any (coalesce(p_item_ids, '{}'))
  ) then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  perform set_config('app.kitchen_serving', 'true', true);

  update public.order_items r
  set served_at = case when p_served then coalesce(r.served_at, now()) else null end,
      served_by = case when p_served then coalesce(r.served_by, auth.uid()) else null end,
      served_qty = case when p_served then greatest(r.quantity, 0) else 0 end
  where r.order_id = p_order_id
    and r.is_sent
    and not r.is_cancelled
    and exists (
      select 1 from public.order_items s
      where s.order_id = p_order_id
        and s.id = any (p_item_ids)
        and s.print_batch = r.print_batch
        and s.menu_id is not distinct from r.menu_id
        and s.name = r.name
        and s.notes is not distinct from r.notes
    );

  get diagnostics v_count = row_count;

  perform set_config('app.kitchen_serving', '', true);

  if v_count = 0 then
    return jsonb_build_object('ok', false, 'reason', 'not_sent');
  end if;

  return jsonb_build_object('ok', true, 'updated', v_count);
end;
$$;

-- Whether row r belongs to the kitchen line any of p_item_ids belongs to:
-- same round, dish, name and note. The rule mark_items_served applies inline.
create or replace function public.same_kitchen_line(
  r public.order_items,
  p_order_id bigint,
  p_item_ids bigint[]
)
returns boolean
language sql
stable
set search_path = public
as $$
  select exists (
    select 1 from public.order_items s
    where s.order_id = p_order_id
      and s.id = any (coalesce(p_item_ids, '{}'))
      and s.print_batch = r.print_batch
      and s.menu_id is not distinct from r.menu_id
      and s.name = r.name
      and s.notes is not distinct from r.notes
  );
$$;

revoke all on function public.same_kitchen_line(public.order_items, bigint, bigint[]) from public, anon, authenticated;

-- Set how many units of one kitchen line have gone out, from 0 to all of it.
-- Takes any of the line's row ids and widens to the whole line exactly as
-- mark_items_served does, then hands the units to its rows oldest first.
create or replace function public.set_line_served_units(
  p_order_id bigint,
  p_item_ids bigint[],
  p_units integer
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status text;
  v_total integer;
  v_left integer;
  v_row record;
  v_take integer;
begin
  if coalesce(public.caller_role(), '') not in ('cashier', 'admin', 'superadmin', 'kitchen') then
    raise exception 'Only staff can mark food as served' using errcode = '42501';
  end if;

  select status into v_status from public.orders where id = p_order_id;
  if not found or v_status = 'cancelled' then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  select coalesce(sum(greatest(r.quantity, 0)), 0) into v_total
  from public.order_items r
  where r.order_id = p_order_id
    and r.is_sent
    and not r.is_cancelled
    and r.quantity > 0
    and public.same_kitchen_line(r, p_order_id, p_item_ids);

  if v_total = 0 then
    return jsonb_build_object('ok', false, 'reason', 'not_sent');
  end if;
  if p_units is null or p_units < 0 or p_units > v_total then
    return jsonb_build_object('ok', false, 'reason', 'invalid_units', 'total', v_total);
  end if;

  perform set_config('app.kitchen_serving', 'true', true);

  v_left := p_units;
  for v_row in
    select r.id, r.quantity
    from public.order_items r
    where r.order_id = p_order_id
      and r.is_sent
      and not r.is_cancelled
      and r.quantity > 0
      and public.same_kitchen_line(r, p_order_id, p_item_ids)
    order by r.id
    for update
  loop
    v_take := least(v_left, v_row.quantity);
    v_left := v_left - v_take;
    update public.order_items r
    set served_qty = v_take,
        served_at = case when v_take = v_row.quantity then coalesce(r.served_at, now()) else null end,
        served_by = case when v_take = v_row.quantity then coalesce(r.served_by, auth.uid()) else null end
    where r.id = v_row.id;
  end loop;

  perform set_config('app.kitchen_serving', '', true);

  return jsonb_build_object('ok', true, 'served', p_units, 'total', v_total);
end;
$$;

revoke all on function public.set_line_served_units(bigint, bigint[], integer) from public, anon, authenticated;
grant execute on function public.set_line_served_units(bigint, bigint[], integer) to authenticated;
