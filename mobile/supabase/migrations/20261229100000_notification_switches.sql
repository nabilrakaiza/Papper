-- Notification switches per tablet, for the cashier and the kitchen/bar monitor.
--
-- The switches themselves live on the tablet (mobile/lib/alarmSwitches.ts). Two
-- things need the database:
--
--   1. A locked cashier tablet is rung from here, so push_send has to know what
--      that device has switched off.
--   2. The monitor may ring for QR orders, customer requests and tables to
--      check. kitchen_notices() tells it which table and what about, and
--      nothing else.
--
-- WHAT A CASHIER DEVICE CAN SWITCH OFF
--
--   check          until it is switched on again
--   order, call    for one Jakarta day: the row holds the day it was switched
--                  off, which stops counting at midnight by itself, even if the
--                  tablet stays locked. A customer may be waiting on the other
--                  end, so nobody can silence these for good by forgetting.
--   missed         follows order: it is the end of the same story
--   test           always rings
--
-- Late food has no push, so its switch is not stored here.
--
-- Safe to apply before the new app: every device starts with everything on, and
-- older builds never call the new functions. See
-- docs/architecture.md#notification-switches.

-- ---------------------------------------------------------------------------
-- 1. What a device has switched off
-- ---------------------------------------------------------------------------

alter table public.push_devices
  add column if not exists check_off boolean not null default false,
  add column if not exists order_off_on date,
  add column if not exists call_off_on date;
comment on column public.push_devices.check_off is
  'Table checks do not ring this device, until switched on again. set_push_switches().';
comment on column public.push_devices.order_off_on is
  'The Asia/Jakarta day QR orders (and missed ones) do not ring this device. Any other day they do. set_push_switches().';
comment on column public.push_devices.call_off_on is
  'The Asia/Jakarta day customer requests do not ring this device. Any other day they do. set_push_switches().';

-- The app sends the whole state each time: after registering and after every
-- change. It sends the day a switch was turned off rather than "off", so a
-- message that arrives just after midnight cannot silence the new day. A day
-- in the future (a tablet with a wrong clock) counts as today.
create or replace function public.set_push_switches(
  p_token text,
  p_check_off boolean,
  p_order_off_on date,
  p_call_off_on date
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_today date := (now() at time zone 'Asia/Jakarta')::date;
begin
  if coalesce(public.caller_role(), '') <> 'cashier' then
    raise exception 'Only a cashier device receives notifications' using errcode = '42501';
  end if;

  update public.push_devices
  set check_off = coalesce(p_check_off, false),
      -- least() skips a null, which would turn "on" into "off today".
      order_off_on = case when p_order_off_on is not null then least(p_order_off_on, v_today) end,
      call_off_on = case when p_call_off_on is not null then least(p_call_off_on, v_today) end
  where token = p_token and profile_id = auth.uid();

  return jsonb_build_object('ok', found);
end;
$$;

revoke all on function public.set_push_switches(text, boolean, date, date) from public, anon, authenticated;
grant execute on function public.set_push_switches(text, boolean, date, date) to authenticated;

-- Latest body (20261224110000) with the switches. When every device has a kind
-- switched off, nothing is sent or logged, so the next push_tick rings as soon
-- as one is switched on while something still waits.
create or replace function public.push_send(
  p_kind text,
  p_refs bigint[],
  p_title text,
  p_body text,
  p_channel text,
  p_tag text,
  p_ttl integer,
  p_devices bigint[] default null
)
returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare
  v_today date := (now() at time zone 'Asia/Jakarta')::date;
  v_messages jsonb;
  v_devices bigint[];
  v_net_id bigint;
  v_id bigint;
begin
  select jsonb_agg(jsonb_build_object(
           'to', d.token,
           'title', p_title,
           'body', p_body,
           'channelId', p_channel,
           'tag', p_tag,
           'ttl', p_ttl,
           'priority', 'high',
           'sound', 'default',
           'data', jsonb_build_object('kind', p_kind)
         ) order by d.last_seen_at desc, d.id),
         array_agg(d.id order by d.last_seen_at desc, d.id)
    into v_messages, v_devices
  from (
    select pd.id, pd.token, pd.last_seen_at
    from public.push_devices pd
    join public.profiles p on p.id = pd.profile_id and p.role = 'cashier'
    where exists (select 1 from auth.sessions s where s.id = pd.session_id)
      and (p_devices is null or pd.id = any (p_devices))
      and case
            when p_kind in ('order', 'missed') then pd.order_off_on is distinct from v_today
            when p_kind = 'call' then pd.call_off_on is distinct from v_today
            when p_kind = 'check' then not pd.check_off
            else true
          end
    order by pd.last_seen_at desc, pd.id
    limit 100
  ) d;

  if v_messages is null then
    return null;
  end if;

  v_net_id := net.http_post(
    url := 'https://exp.host/--/api/v2/push/send',
    body := v_messages,
    headers := '{"Content-Type": "application/json", "Accept": "application/json"}'::jsonb,
    timeout_milliseconds := 10000
  );

  insert into public.push_sends (kind, ref_ids, device_ids, net_request_id)
  values (p_kind, coalesce(p_refs, '{}'), v_devices, v_net_id)
  returning id into v_id;

  return v_id;
end;
$$;

revoke all on function public.push_send(text, bigint[], text, text, text, text, integer, bigint[])
  from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. What the kitchen/bar monitor may ring for
-- ---------------------------------------------------------------------------

-- Everything a cashier still has to answer, oldest first: the table and what it
-- is about. No customer name, note, items or prices. Only to read: answering
-- stays with the cashier, whose functions refuse a kitchen account.
create or replace function public.kitchen_notices()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if coalesce(public.caller_role(), '') <> 'kitchen' then
    raise exception 'Only the kitchen monitor reads this' using errcode = '42501';
  end if;

  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'key', n.key,
             'kind', n.kind,
             'label', n.label,
             'area', n.area,
             'call_kind', n.call_kind,
             'since', n.since
           ) order by n.since, n.key)
    from (
      -- The same limits as push_remind_orders and push_remind_calls: older ones
      -- have expired, whether or not the minute job has said so yet.
      select 'order-' || r.id as key, 'order' as kind, t.label, a.name as area,
             null::text as call_kind, r.created_at as since
      from public.table_requests r
      join public.tables t on t.id = r.table_id
      left join public.table_areas a on a.id = t.area_id
      where r.status = 'pending' and r.created_at > now() - interval '10 minutes'
      union all
      select 'call-' || c.id, 'call', t.label, a.name, c.kind, c.created_at
      from public.table_calls c
      join public.tables t on t.id = c.table_id
      left join public.table_areas a on a.id = t.area_id
      where c.status = 'pending' and c.created_at > now() - interval '30 minutes'
      union all
      -- With the due time: the same table after "Masih ada" is a new notice.
      select 'check-' || g.group_key || '@' || floor(extract(epoch from g.due_at))::bigint,
             'check', g.label, g.area, null, g.last_order_at
      from public.table_check_groups() g
      where g.due_at <= now()
    ) n
  ), '[]'::jsonb);
end;
$$;

revoke all on function public.kitchen_notices() from public, anon, authenticated;
grant execute on function public.kitchen_notices() to authenticated;
