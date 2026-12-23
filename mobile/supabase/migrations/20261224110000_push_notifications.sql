-- Push notifications: ring the cashier tablets while they are locked, in
-- another app, or Papper is closed.
--
--   table_requests / table_calls INSERT ── trigger ──┐
--   every minute ── pg_cron ── push_tick() ──────────┤
--                                                    ▼
--                      push_send() ── pg_net ──▶ Expo push API ──▶ Google ──▶ tablet
--
-- The database sends the pushes itself. There is no Edge Function to deploy and
-- no shared secret between the two: Expo's push API takes the device's token as
-- the only credential, and pg_net posts after the transaction commits, so an
-- order that rolled back never rings and a slow push never delays a customer.
--
-- WHAT RINGS
--
--   order   a new QR order at once, then every 2 minutes until someone accepts
--           or rejects it (it expires at 10)
--   call    a new customer request at once, then every 2 minutes until it is
--           accepted (it expires at 30)
--   missed  once, when an order expired with nobody accepting it
--   test    "Coba notifikasi" on the cashier's Profil
--
-- The text carries the table's name and the kind of request, nothing the
-- customer typed: it passes through Expo and Google, and shows on a locked
-- screen.
--
-- WHO GETS IT
--
-- Devices signed in as a cashier. A device row belongs to one auth session, and
-- a push goes out only while that session still exists, so a tablet that was
-- signed out (even by "sign out everywhere" in the dashboard) goes quiet
-- whether or not it managed to remove its own row.
--
-- WHO CAN DO WHAT
--
-- No API role has any privilege on either table: whoever holds a push token can
-- send that tablet notifications, so nobody can read them. A cashier's app adds
-- and removes its own device through the definer functions in section 3.
--
-- Safe to apply before the new app: with no devices registered, nothing is sent.
-- See docs/architecture.md#push-notifications.

-- ---------------------------------------------------------------------------
-- 1. Extensions
-- ---------------------------------------------------------------------------
--
-- Both ship with Supabase, off by default. Guarded so the file still replays on
-- a plain Postgres, where supabase/tests/stubs.sql stands in for them.

do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_net') then
    create extension if not exists pg_net with schema extensions;
  end if;
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron with schema pg_catalog;
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- 2. Tables
-- ---------------------------------------------------------------------------

create table if not exists public.push_devices (
  id bigint generated always as identity primary key,
  -- Expo push token: one per installed app, so signing in as someone else on
  -- the same tablet moves the row rather than adding one.
  token text not null unique check (token ~ '^Expo(nent)?PushToken\[[^][[:space:]]{1,200}\]$'),
  profile_id uuid not null references public.profiles(id) on delete cascade,
  -- auth.sessions.id. Not a foreign key: that table belongs to Supabase Auth.
  session_id uuid not null,
  platform text not null check (platform in ('android', 'ios')),
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  -- Set by request_test_push, cleared when the next push_tick sends it.
  test_requested_at timestamptz
);

create index if not exists push_devices_profile_idx on public.push_devices (profile_id);

comment on table public.push_devices is
  'Cashier devices that receive push notifications. No API role can read it; written through register_push_device / unregister_push_device. See docs/security.md#push-notifications.';

-- One row per push request: what makes the reminders keep their rhythm, and the
-- answer to "did it ring?". Kept for a week.
create table if not exists public.push_sends (
  id bigint generated always as identity primary key,
  kind text not null check (kind in ('order', 'call', 'missed', 'test')),
  -- table_requests ids for order and missed, table_calls ids for call.
  ref_ids bigint[] not null default '{}',
  -- In the order the messages were sent, which is the order Expo answers in.
  device_ids bigint[] not null,
  sent_at timestamptz not null default now(),
  net_request_id bigint,
  -- Null until Expo's answer has been read: 'ok', or what went wrong.
  result text
);

create index if not exists push_sends_sent_idx on public.push_sends (sent_at);

comment on table public.push_sends is
  'Log of push notifications sent to cashier devices, kept 7 days. result: Expo''s answer.';

alter table public.push_devices enable row level security;
alter table public.push_sends enable row level security;
revoke all on public.push_devices, public.push_sends from public, anon, authenticated;
grant all on public.push_devices, public.push_sends to service_role;

-- ---------------------------------------------------------------------------
-- 3. What the app calls
-- ---------------------------------------------------------------------------

-- Called on every start of the cashier screens, and again when the app comes back
-- after a while. Returns a reason rather than raising for what the app should show.
create or replace function public.register_push_device(p_token text, p_platform text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_session uuid;
begin
  if coalesce(public.caller_role(), '') <> 'cashier' then
    raise exception 'Only a cashier device receives notifications' using errcode = '42501';
  end if;
  if p_token is null or p_token !~ '^Expo(nent)?PushToken\[[^][[:space:]]{1,200}\]$' then
    raise exception 'Not a push token' using errcode = '22023';
  end if;
  if p_platform is null or p_platform not in ('android', 'ios') then
    raise exception 'Unknown platform' using errcode = '22023';
  end if;

  begin
    v_session := (auth.jwt() ->> 'session_id')::uuid;
  exception when invalid_text_representation then
    v_session := null;
  end;
  if v_session is null then
    return jsonb_build_object('ok', false, 'reason', 'no_session');
  end if;

  insert into public.push_devices (token, profile_id, session_id, platform)
  values (p_token, auth.uid(), v_session, p_platform)
  on conflict (token) do update
    set profile_id = excluded.profile_id,
        session_id = excluded.session_id,
        platform = excluded.platform,
        last_seen_at = now();

  -- A café has a handful of tablets. The cap keeps one account from filling
  -- the 100 messages a push request can carry.
  delete from public.push_devices
  where profile_id = auth.uid()
    and id not in (
      select id from public.push_devices
      where profile_id = auth.uid()
      order by last_seen_at desc, id desc
      limit 10
    );

  return jsonb_build_object('ok', true);
end;
$$;

-- On sign-out. The caller's own row only. No role check: an account that has
-- just lost its access must still be able to silence its device.
create or replace function public.unregister_push_device(p_token text)
returns void
language sql
security definer
set search_path = public
as $$
  delete from public.push_devices where token = p_token and profile_id = auth.uid();
$$;

-- "Coba notifikasi": sent by the next push_tick rather than now, which gives
-- the cashier up to a minute to lock the screen, and proves the minute job runs.
create or replace function public.request_test_push(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(public.caller_role(), '') <> 'cashier' then
    raise exception 'Only a cashier device receives notifications' using errcode = '42501';
  end if;

  update public.push_devices set test_requested_at = now()
  where token = p_token and profile_id = auth.uid();

  return jsonb_build_object('ok', found);
end;
$$;

revoke all on function public.register_push_device(text, text) from public, anon, authenticated;
revoke all on function public.unregister_push_device(text) from public, anon, authenticated;
revoke all on function public.request_test_push(text) from public, anon, authenticated;
grant execute on function public.register_push_device(text, text) to authenticated;
grant execute on function public.unregister_push_device(text) to authenticated;
grant execute on function public.request_test_push(text) to authenticated;

-- ---------------------------------------------------------------------------
-- 4. Sending
-- ---------------------------------------------------------------------------

-- "Deck Atas · D-04", as the cashier's queue writes it.
create or replace function public.push_table_name(p_table_id bigint)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(a.name || ' · ', '') || t.label
  from public.tables t
  left join public.table_areas a on a.id = t.area_id
  where t.id = p_table_id;
$$;

-- Same names as TABLE_CALL_NAMES in types/tables.ts.
create or replace function public.push_call_name(p_kind text)
returns text
language sql
immutable
set search_path = public
as $$
  select case p_kind
    when 'bill' then 'Minta bill'
    when 'cutlery' then 'Alat makan'
    when 'tissue' then 'Tisu'
    when 'clean' then 'Bersihkan meja'
    when 'waiter' then 'Panggil pelayan'
    else 'Lainnya'
  end;
$$;

-- "A, B, C, D, E dan 2 lainnya"
create or replace function public.push_list(p_names text[])
returns text
language sql
immutable
set search_path = public
as $$
  select array_to_string(p_names[1:5], ', ')
    || case when cardinality(p_names) > 5 then ' dan ' || (cardinality(p_names) - 5) || ' lainnya' else '' end;
$$;

-- Post one notification to every cashier device (or only p_devices of them) and
-- log it. Null when there is no device to send to.
--
-- p_channel is a notification channel the app created (lib/push.ts); Android
-- takes the sound and the importance from it, and drops a message naming one
-- that does not exist. p_tag: a later message with the same tag replaces the
-- earlier one in the tray and rings again.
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

-- ---------------------------------------------------------------------------
-- 5. New orders and requests ring at once
-- ---------------------------------------------------------------------------
--
-- A push that cannot be sent must never cost the customer their order, so
-- anything that goes wrong in here is a warning. The next push_tick tries again.

create or replace function public.push_new_table_request()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.push_send('order', array[new.id], 'Pesanan meja baru',
    public.push_table_name(new.table_id), 'order-v1', 'order-' || new.id, 120);
  return null;
exception when others then
  raise warning 'push for table request % failed: %', new.id, sqlerrm;
  return null;
end;
$$;

create or replace function public.push_new_table_call()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.push_send('call', array[new.id], 'Permintaan pelanggan',
    public.push_table_name(new.table_id) || ': ' || public.push_call_name(new.kind),
    'call-v1', 'call-' || new.id, 120);
  return null;
exception when others then
  raise warning 'push for table call % failed: %', new.id, sqlerrm;
  return null;
end;
$$;

drop trigger if exists push_new_table_request on public.table_requests;
create trigger push_new_table_request
  after insert on public.table_requests
  for each row when (new.status = 'pending')
  execute function public.push_new_table_request();

drop trigger if exists push_new_table_call on public.table_calls;
create trigger push_new_table_call
  after insert on public.table_calls
  for each row when (new.status = 'pending')
  execute function public.push_new_table_call();

-- ---------------------------------------------------------------------------
-- 6. Every minute
-- ---------------------------------------------------------------------------

-- Read Expo's answers: note the result and forget devices it says are gone (the
-- app was uninstalled). pg_net keeps answers for about six hours.
create or replace function public.push_read_results()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row record;
  v_data jsonb;
  v_result text;
begin
  for v_row in
    select s.id, s.device_ids, r.status_code, r.content, r.error_msg
    from public.push_sends s
    join net._http_response r on r.id = s.net_request_id
    where s.result is null
  loop
    begin
      if v_row.status_code is distinct from 200 then
        v_result := coalesce('http ' || v_row.status_code, v_row.error_msg, 'no answer');
      else
        v_data := v_row.content::jsonb -> 'data';

        select coalesce(string_agg(distinct coalesce(t.ticket #>> '{details,error}', t.ticket ->> 'message', 'error'), ', ')
                          filter (where t.ticket ->> 'status' is distinct from 'ok'), 'ok')
          into v_result
        from jsonb_array_elements(v_data) as t(ticket);

        delete from public.push_devices
        where id in (
          select v_row.device_ids[t.n]
          from jsonb_array_elements(v_data) with ordinality as t(ticket, n)
          where t.ticket #>> '{details,error}' = 'DeviceNotRegistered'
        );
      end if;
    exception when others then
      v_result := 'unreadable answer';
    end;

    update public.push_sends set result = left(v_result, 300) where id = v_row.id;
  end loop;

  update public.push_sends set result = 'no answer'
  where result is null and sent_at < now() - interval '1 hour';
end;
$$;

-- One reminder covers everything waiting, so five orders ring once and not five
-- times over each other. Due when any of them has not rung for about 2 minutes;
-- 110 seconds, because the job does not start on the exact second.
create or replace function public.push_remind_orders()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ids bigint[];
  v_names text[];
  v_due boolean;
begin
  select array_agg(r.id order by r.created_at),
         array_agg(public.push_table_name(r.table_id) || ' ('
           || floor(extract(epoch from now() - r.created_at) / 60)::int || ' mnt)' order by r.created_at),
         bool_or(not exists (
           select 1 from public.push_sends s
           where s.kind = 'order' and r.id = any (s.ref_ids)
             and s.sent_at > now() - interval '110 seconds'))
    into v_ids, v_names, v_due
  from public.table_requests r
  where r.status = 'pending' and r.created_at > now() - interval '10 minutes';

  if v_due then
    perform public.push_send('order', v_ids,
      cardinality(v_ids) || ' pesanan meja menunggu', public.push_list(v_names),
      'order-v1', 'order-waiting', 120);
  end if;
end;
$$;

create or replace function public.push_remind_calls()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ids bigint[];
  v_names text[];
  v_due boolean;
begin
  select array_agg(c.id order by c.created_at),
         array_agg(public.push_table_name(c.table_id) || ': ' || public.push_call_name(c.kind) order by c.created_at),
         bool_or(not exists (
           select 1 from public.push_sends s
           where s.kind = 'call' and c.id = any (s.ref_ids)
             and s.sent_at > now() - interval '110 seconds'))
    into v_ids, v_names, v_due
  from public.table_calls c
  where c.status = 'pending' and c.created_at > now() - interval '30 minutes';

  if v_due then
    perform public.push_send('call', v_ids,
      cardinality(v_ids) || ' permintaan menunggu', public.push_list(v_names),
      'call-v1', 'call-waiting', 120);
  end if;
end;
$$;

-- Once per order that ran out. Only recent ones: after an outage, an order from
-- an hour ago is for the Terlewat list, not for ringing.
create or replace function public.push_missed_orders()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ids bigint[];
  v_names text[];
begin
  select array_agg(r.id order by r.created_at),
         array_agg(public.push_table_name(r.table_id) order by r.created_at)
    into v_ids, v_names
  from public.table_requests r
  where r.status = 'expired'
    and r.missed_checked_at is null
    and r.created_at > now() - interval '30 minutes'
    and not exists (
      select 1 from public.push_sends s where s.kind = 'missed' and r.id = any (s.ref_ids));

  if v_ids is not null then
    perform public.push_send('missed', v_ids,
      case when cardinality(v_ids) = 1 then 'Pesanan meja terlewat'
           else cardinality(v_ids) || ' pesanan meja terlewat' end,
      public.push_list(v_names) || '. Datangi mejanya.',
      'order-v1', 'missed-' || v_ids[1], 1800);
  end if;
end;
$$;

create or replace function public.push_send_tests()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_devices bigint[];
begin
  with asked as (
    update public.push_devices d
    set test_requested_at = null
    from (select id, test_requested_at from public.push_devices
          where test_requested_at is not null for update) old
    where d.id = old.id
    returning d.id, old.test_requested_at
  )
  select array_agg(id) into v_devices
  from asked where test_requested_at > now() - interval '5 minutes';

  if v_devices is not null then
    perform public.push_send('test', '{}', 'Coba notifikasi',
      'Papper bisa berbunyi di tablet ini.', 'order-v1', 'test', 300, v_devices);
  end if;
end;
$$;

-- Each step on its own, so a failure in one never stops the others.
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

  begin perform public.push_send_tests();
  exception when others then raise warning 'push_send_tests: %', sqlerrm; end;
end;
$$;

-- Nightly: a job every minute writes 1,440 rows a day to pg_cron's own log.
create or replace function public.push_cleanup()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  delete from public.push_sends where sent_at < now() - interval '7 days';
  begin
    delete from cron.job_run_details where end_time < now() - interval '3 days';
  exception when others then raise warning 'push_cleanup, cron log: %', sqlerrm; end;
end;
$$;

-- Internal: only the triggers and pg_cron run these, as the owner.
revoke all on function
  public.push_table_name(bigint), public.push_call_name(text), public.push_list(text[]),
  public.push_send(text, bigint[], text, text, text, text, integer, bigint[]),
  public.push_new_table_request(), public.push_new_table_call(),
  public.push_read_results(), public.push_remind_orders(), public.push_remind_calls(),
  public.push_missed_orders(), public.push_send_tests(), public.push_tick(), public.push_cleanup()
  from public, anon, authenticated;

-- Scheduling by name replaces an earlier job of that name, so this can be re-run.
-- 20:17 UTC is 03:17 in Jakarta.
do $$
begin
  if to_regprocedure('cron.schedule(text,text,text)') is not null then
    perform cron.schedule('papper-push-tick', '* * * * *', 'select public.push_tick()');
    perform cron.schedule('papper-push-cleanup', '17 20 * * *', 'select public.push_cleanup()');
  else
    raise warning 'pg_cron is not available: pushes go out once, with no reminders';
  end if;
end;
$$;
