-- "Cek meja": ring the cashier when a table with an unpaid bill has ordered
-- nothing for 90 minutes, so someone walks over to see whether the guests are
-- still there or have left without paying.
--
-- THE RULE (table_check_groups, the only place it is written: the app asks
-- tables_to_check(), the locked-tablet push asks the same function)
--
--   Which orders   unpaid, dine-in, never corrected (a reopened order may be
--                  from last week), made in the last 12 hours.
--   Per table      all of a table's orders count as one group; an order with no
--                  table ("Tulis sendiri") is a group of its own.
--   The clock      runs from the newest of: the order was made, one of its
--                  rounds was printed (order_items.sent_at), someone tapped
--                  "Masih ada".
--   Not at all     when the alarm is off for the table (tables.check_alarm) or
--                  off altogether, and after "Sudah pergi" or Tutup meja until
--                  something new is ordered.
--
-- A paid table never rings: paying the last bill closes it.
--
-- WHO CAN DO WHAT
--
--   see, answer, switch tables on or off   cashier, admin, superadmin
--   the minutes and the main switch        superadmin
--
-- PUSH
--
-- Rings locked tablets from push_tick, at once and then every 10 minutes, for an
-- hour. After that only the bar in the app is left: a bill forgotten at closing
-- time must not ring a cashier's phone all night. Only devices whose app has
-- the answer buttons get it (push_devices.takes_checks, set by the app): an
-- older build would ring with no way to stop it.
--
-- Safe to apply before the new app: nothing calls these functions yet, and no
-- device takes the push. See docs/architecture.md#table-check.

-- ---------------------------------------------------------------------------
-- 1. Columns
-- ---------------------------------------------------------------------------

alter table public.tables
  add column if not exists check_alarm boolean not null default true;
comment on column public.tables.check_alarm is
  'False: the table check alarm never rings for this table. Stays until someone turns it back on; set_tables_check_alarm().';

alter table public.orders
  add column if not exists guests_checked_at timestamptz,
  add column if not exists guests_left_at timestamptz;
comment on column public.orders.guests_checked_at is
  'Last "Masih ada" on the table check alarm: restarts its clock. answer_table_check().';
comment on column public.orders.guests_left_at is
  'Last "Sudah pergi" on the table check alarm: the guests left with this bill unpaid. answer_table_check().';

alter table public.kitchen_settings
  add column if not exists table_check_enabled boolean not null default true,
  add column if not exists table_check_minutes integer not null default 90
    check (table_check_minutes between 15 and 480);
comment on column public.kitchen_settings.table_check_minutes is
  'Minutes without a new order before a table rings. Not part of the kitchen system: kitchen_enabled does not affect it.';

alter table public.push_devices
  add column if not exists takes_checks boolean not null default false;
comment on column public.push_devices.takes_checks is
  'The app on this device has the table check alarm and its channel. Set by enable_check_push().';

alter table public.push_sends drop constraint if exists push_sends_kind_check;
alter table public.push_sends add constraint push_sends_kind_check
  check (kind in ('order', 'call', 'missed', 'test', 'check'));

-- ---------------------------------------------------------------------------
-- 2. The rule
-- ---------------------------------------------------------------------------

create or replace function public.table_check_groups()
returns table (
  group_key text,
  table_id bigint,
  label text,
  area text,
  order_ids bigint[],
  last_order_at timestamptz,
  due_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  with open_orders as (
    select o.id, o.table_id, o.seat, o.guests_checked_at, o.guests_left_at,
           -- greatest() skips the null of an order with nothing printed yet.
           greatest(o.created_at, (
             select max(i.sent_at) from public.order_items i where i.order_id = o.id
           )) as last_at
    from public.orders o
    where o.status = 'unpaid'
      and o.is_dine_in
      and o.reopen_seq = 0
      and o.created_at > now() - interval '12 hours'
  )
  select
    case when o.table_id is null then 'order-' || o.id else 'table-' || o.table_id end,
    o.table_id,
    coalesce(max(t.label), max(o.seat)),
    max(a.name),
    array_agg(o.id order by o.id),
    max(o.last_at),
    greatest(max(o.last_at), max(o.guests_checked_at)) + make_interval(mins => max(s.table_check_minutes))
  from open_orders o
  join public.kitchen_settings s on s.id and s.table_check_enabled
  left join public.tables t on t.id = o.table_id
  left join public.table_areas a on a.id = t.area_id
  where (o.guests_left_at is null or o.last_at > o.guests_left_at)
    and (t.id is null or (t.check_alarm and (t.closed_at is null or o.last_at > t.closed_at)))
  group by 1, o.table_id;
$$;

revoke all on function public.table_check_groups() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 3. What the app calls
-- ---------------------------------------------------------------------------

-- The tables to check right now, longest without an order first.
create or replace function public.tables_to_check()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if coalesce(public.caller_role(), '') not in ('cashier', 'admin', 'superadmin') then
    raise exception 'Only staff can see tables to check' using errcode = '42501';
  end if;

  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'key', g.group_key,
             'table_id', g.table_id,
             'label', g.label,
             'area', g.area,
             'order_ids', to_jsonb(g.order_ids),
             'last_order_at', g.last_order_at,
             'due_at', g.due_at
           ) order by g.last_order_at, g.group_key)
    from public.table_check_groups() g
    where g.due_at <= now()
  ), '[]'::jsonb);
end;
$$;

-- "Masih ada" (p_present) restarts the clock. "Sudah pergi" stops it and closes
-- the table; the bill stays unpaid, for the cashier to settle or cancel. Takes
-- the group's orders rather than its table, so an order made meanwhile by the
-- next guests is left alone.
create or replace function public.answer_table_check(p_order_ids bigint[], p_present boolean)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tables bigint[];
begin
  if coalesce(public.caller_role(), '') not in ('cashier', 'admin', 'superadmin') then
    raise exception 'Only staff can check tables' using errcode = '42501';
  end if;
  if p_present is null then
    raise exception 'Present or left is required' using errcode = '22023';
  end if;

  with answered as (
    update public.orders o
    set guests_checked_at = case when p_present then now() else o.guests_checked_at end,
        guests_left_at = case when p_present then null else now() end
    where o.id = any (p_order_ids) and o.status = 'unpaid'
    returning o.table_id
  )
  select array_agg(table_id) into v_tables from answered;

  -- Null only when no row was updated; a table-less order gives '{null}'.
  if v_tables is null then
    return jsonb_build_object('ok', false, 'reason', 'order_not_open');
  end if;

  if not p_present then
    update public.tables t
    set opened_at = null, closed_at = now()
    where t.id = any (v_tables)
      and not exists (
        select 1 from public.orders o
        where o.table_id = t.id
          and o.status = 'unpaid'
          and not (o.id = any (p_order_ids))
          and (t.closed_at is null or o.created_at > t.closed_at)
      );
  end if;

  return jsonb_build_object('ok', true);
end;
$$;

-- Turn the alarm on or off for several tables at once.
create or replace function public.set_tables_check_alarm(p_table_ids bigint[], p_enabled boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(public.caller_role(), '') not in ('cashier', 'admin', 'superadmin') then
    raise exception 'Only staff can change the table check alarm' using errcode = '42501';
  end if;
  if p_enabled is null then
    raise exception 'On or off is required' using errcode = '22023';
  end if;

  update public.tables set check_alarm = p_enabled
  where id = any (p_table_ids) and check_alarm is distinct from p_enabled;
end;
$$;

create or replace function public.update_table_check_settings(
  p_enabled boolean default null,
  p_minutes integer default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(public.caller_role(), '') <> 'superadmin' then
    raise exception 'Only a superadmin can change the table check alarm' using errcode = '42501';
  end if;

  update public.kitchen_settings
  set table_check_enabled = coalesce(p_enabled, table_check_enabled),
      table_check_minutes = coalesce(p_minutes, table_check_minutes),
      updated_at = now(),
      updated_by = auth.uid()
  where id;
end;
$$;

-- Called right after register_push_device by a build that has the alarm. A
-- function of its own, so older builds keep calling the one they know.
create or replace function public.enable_check_push(p_token text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(public.caller_role(), '') <> 'cashier' then
    raise exception 'Only a cashier device receives notifications' using errcode = '42501';
  end if;
  update public.push_devices set takes_checks = true
  where token = p_token and profile_id = auth.uid();
end;
$$;

revoke all on function public.tables_to_check() from public, anon, authenticated;
revoke all on function public.answer_table_check(bigint[], boolean) from public, anon, authenticated;
revoke all on function public.set_tables_check_alarm(bigint[], boolean) from public, anon, authenticated;
revoke all on function public.update_table_check_settings(boolean, integer) from public, anon, authenticated;
revoke all on function public.enable_check_push(text) from public, anon, authenticated;
grant execute on function public.tables_to_check() to authenticated;
grant execute on function public.answer_table_check(bigint[], boolean) to authenticated;
grant execute on function public.set_tables_check_alarm(bigint[], boolean) to authenticated;
grant execute on function public.update_table_check_settings(boolean, integer) to authenticated;
grant execute on function public.enable_check_push(text) to authenticated;

-- Latest body (20261219110000) with check_alarm.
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
    select jsonb_agg(row_to_json(r) order by r.area_sort nulls last, r.area, r.sort_order,
                                             public.table_label_sort_key(r.label) collate "C")
    from (
      select
        t.id,
        t.label,
        t.area_id,
        a.name as area,
        a.sort_order as area_sort,
        t.sort_order,
        t.check_alarm,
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
-- 4. Push
-- ---------------------------------------------------------------------------

-- One message covers every table waiting. Due when any of them has not rung for
-- about 10 minutes; 590 seconds, because the job does not start on the second.
create or replace function public.push_table_checks()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ids bigint[];
  v_names text[];
  v_due boolean;
  v_devices bigint[];
begin
  select array_agg(id) into v_devices from public.push_devices where takes_checks;
  if v_devices is null then
    return;
  end if;

  with waiting as (
    select g.order_ids, g.last_order_at,
           coalesce(g.area || ' · ', '') || g.label || ' ('
             || floor(extract(epoch from now() - g.last_order_at) / 60)::int || ' mnt)' as name
    from public.table_check_groups() g
    where g.due_at <= now() and g.due_at > now() - interval '1 hour'
  )
  select (select array_agg(x) from waiting w2, unnest(w2.order_ids) x),
         array_agg(w.name order by w.last_order_at),
         bool_or(not exists (
           select 1 from public.push_sends s
           where s.kind = 'check' and s.ref_ids && w.order_ids
             and s.sent_at > now() - interval '590 seconds'))
    into v_ids, v_names, v_due
  from waiting w;

  if v_due then
    perform public.push_send('check', v_ids,
      case when cardinality(v_names) = 1 then 'Cek meja'
           else 'Cek ' || cardinality(v_names) || ' meja' end,
      public.push_list(v_names) || '. Belum ada pesanan baru.',
      'check-v1', 'check-waiting', 600, v_devices);
  end if;
end;
$$;

revoke all on function public.push_table_checks() from public, anon, authenticated;

-- Latest body (20261224110000) with push_table_checks.
create or replace function public.push_tick()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  -- First, so a device Expo says is gone is not sent to again.
  begin perform public.push_read_results();
  exception when others then raise warning 'push_read_results: %', sqlerrm; end;

  -- On time from now on, not only when someone next touches the queue: the
  -- change reaches every open tablet over realtime.
  begin
    perform public.expire_stale_table_requests();
    perform public.expire_stale_table_calls();
  exception when others then raise warning 'push_tick expiry: %', sqlerrm; end;

  begin perform public.push_remind_orders();
  exception when others then raise warning 'push_remind_orders: %', sqlerrm; end;

  begin perform public.push_remind_calls();
  exception when others then raise warning 'push_remind_calls: %', sqlerrm; end;

  begin perform public.push_missed_orders();
  exception when others then raise warning 'push_missed_orders: %', sqlerrm; end;

  begin perform public.push_table_checks();
  exception when others then raise warning 'push_table_checks: %', sqlerrm; end;

  begin perform public.push_send_tests();
  exception when others then raise warning 'push_send_tests: %', sqlerrm; end;
end;
$$;
