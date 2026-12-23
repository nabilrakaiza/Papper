-- Customer requests from the table QR page: the bill, cutlery, a waiter, ...
--
--   customer page ── submit_table_call ──▶ table_calls (pending)
--                                            │ cashier: Terima
--                                            ▼
--                                          accepted ── Selesai ──▶ done
--                                            (or Tolak ──▶ rejected)
--
-- Separate from table_requests, which are orders: a call has no items, touches
-- no stock and never becomes an order.
--
-- WHO CAN DO WHAT
--
-- The customer (anon) has no privilege on the table. Two definer functions,
-- both taking the table's token: submit_table_call adds one row, and
-- table_call_status reads back the calls this phone sent, by their random
-- public_id. Staff read the table through RLS and change it only through
-- set_table_call_status; the owner is refused by reject_owner_writes.
--
-- STARTS SWITCHED OFF
--
-- qr_settings.calls_enabled is false until staff turn it on from the cashier's
-- queue. A tablet on an older build shows no calls, so the buttons must not
-- appear on the customer's page before the café has the new app. It is also
-- the way to stop calls without pausing orders, and the other way round.
--
-- LIMITS, for a photographed sticker: three waiting per table, ten per table in
-- 15 minutes, 40 waiting across the café. Outside the QR hours only a table
-- that is open (it has an unpaid order, or staff opened it) can call: late
-- diners still ask for the bill, nobody rings an empty café at night.

alter table public.qr_settings
  add column if not exists calls_enabled boolean not null default false;

comment on column public.qr_settings.calls_enabled is
  'Whether the customer page offers requests (bill, cutlery, waiter, ...). Staff, via set_table_calls_enabled(). Off until every cashier tablet has a build that shows them.';

create table if not exists public.table_calls (
  id bigint generated always as identity primary key,
  -- What the customer's page polls with; `id` is sequential and stays inside.
  public_id uuid not null default gen_random_uuid() unique,
  table_id bigint not null references public.tables(id),
  kind text not null check (kind in ('bill', 'cutlery', 'tissue', 'clean', 'waiter', 'other')),
  note text check (note is null or length(note) <= 120),
  status text not null default 'pending'
    check (status in ('pending', 'accepted', 'done', 'rejected', 'expired')),
  -- False: sent from a table with no order that staff had not opened.
  table_was_open boolean not null default true,
  created_at timestamptz not null default now(),
  accepted_at timestamptz,
  accepted_by uuid references public.profiles(id) on delete set null,
  closed_at timestamptz,
  closed_by uuid references public.profiles(id) on delete set null
);

comment on table public.table_calls is
  'Requests customers send from the table QR page (bill, cutlery, waiter, ...). See docs/database.md#customer-requests.';

create index if not exists table_calls_status_created_idx on public.table_calls (status, created_at);
create index if not exists table_calls_table_created_idx on public.table_calls (table_id, created_at);

-- Default privileges hand `authenticated` everything on a new table.
alter table public.table_calls enable row level security;
revoke all on public.table_calls from public, anon, authenticated;
grant select on public.table_calls to authenticated;
grant all on public.table_calls to service_role;

drop policy if exists "Staff read table calls" on public.table_calls;
create policy "Staff read table calls" on public.table_calls
  for select to authenticated using ((select public.app_role()) is not null);

drop trigger if exists reject_owner_writes on public.table_calls;
create trigger reject_owner_writes
  before insert or update or delete on public.table_calls
  for each statement execute function public.reject_owner_writes();

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
       where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'table_calls'
     )
  then
    alter publication supabase_realtime add table public.table_calls;
  end if;
end;
$$;

-- Lazy, like expire_stale_table_requests: a call nobody answered in 30 minutes
-- is no longer worth ringing for, and one accepted two hours ago was dealt with
-- by someone who forgot to tap Selesai.
create or replace function public.expire_stale_table_calls()
returns void
language sql
security definer
set search_path = public
as $$
  update public.table_calls
  set status = case status when 'pending' then 'expired' else 'done' end,
      closed_at = now()
  where (status = 'pending' and created_at < now() - interval '30 minutes')
     or (status = 'accepted' and accepted_at < now() - interval '2 hours');
$$;

revoke all on function public.expire_stale_table_calls() from public, anon, authenticated;

-- Whether this table may call right now; null means yes, otherwise the reason.
create or replace function public.table_calls_blocked(p_table_id bigint)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select case
    when not coalesce((select calls_enabled from public.qr_settings where id), false) then 'disabled'
    when not public.qr_is_open() and public.table_open_reason(p_table_id) is null then 'closed'
  end;
$$;

revoke all on function public.table_calls_blocked(bigint) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- The customer's page
-- ---------------------------------------------------------------------------

create or replace function public.submit_table_call(p_token text, p_kind text, p_note text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_table_id bigint;
  v_blocked text;
  v_note text := public.clean_customer_text(p_note, 120);
  v_call record;
begin
  if p_token is null or length(p_token) > 64 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_table');
  end if;

  -- The row lock serialises calls from one table, so two phones cannot both
  -- pass the checks below.
  select id into v_table_id
  from public.tables
  where token = p_token and is_active
  for update;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'invalid_table');
  end if;

  if p_kind is null or p_kind not in ('bill', 'cutlery', 'tissue', 'clean', 'waiter', 'other') then
    return jsonb_build_object('ok', false, 'reason', 'invalid_kind');
  end if;
  if p_kind = 'other' and v_note is null then
    return jsonb_build_object('ok', false, 'reason', 'note_required');
  end if;

  v_blocked := public.table_calls_blocked(v_table_id);
  if v_blocked is not null then
    return jsonb_build_object('ok', false, 'reason', v_blocked);
  end if;

  perform public.expire_stale_table_calls();

  -- The same thing already waiting (a second tap, or a friend's phone) is the
  -- same call: hand it back rather than ring the cashier twice. A different
  -- note is a different thing to ask.
  select public_id, status into v_call
  from public.table_calls
  where table_id = v_table_id and status = 'pending'
    and kind = p_kind and note is not distinct from v_note
  order by id desc
  limit 1;
  if found then
    return jsonb_build_object('ok', true, 'call_id', v_call.public_id, 'status', v_call.status);
  end if;

  if (select count(*) from public.table_calls
      where table_id = v_table_id and status = 'pending') >= 3 then
    return jsonb_build_object('ok', false, 'reason', 'too_many_pending');
  end if;
  if (select count(*) from public.table_calls
      where table_id = v_table_id and created_at > now() - interval '15 minutes') >= 10 then
    return jsonb_build_object('ok', false, 'reason', 'rate_limited');
  end if;
  if (select count(*) from public.table_calls where status = 'pending') >= 40 then
    return jsonb_build_object('ok', false, 'reason', 'busy');
  end if;

  insert into public.table_calls (table_id, kind, note, table_was_open)
  values (v_table_id, p_kind, v_note, public.table_open_reason(v_table_id) is not null)
  returning public_id, status into v_call;

  return jsonb_build_object('ok', true, 'call_id', v_call.public_id, 'status', v_call.status);
end;
$$;

revoke all on function public.submit_table_call(text, text, text) from public, anon, authenticated;
grant execute on function public.submit_table_call(text, text, text) to anon, authenticated;

-- Whether the page should offer requests at all, and how the ones this phone
-- sent are doing. Needs the token and each call's random id, so a phone never
-- sees what another one asked for.
create or replace function public.table_call_status(p_token text, p_call_ids uuid[] default '{}')
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_table_id bigint;
begin
  if p_token is null or length(p_token) > 64 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_table');
  end if;

  select id into v_table_id from public.tables where token = p_token and is_active;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'invalid_table');
  end if;

  perform public.expire_stale_table_calls();

  return jsonb_build_object(
    'ok', true,
    'available', public.table_calls_blocked(v_table_id) is null,
    'calls', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', c.public_id,
        'kind', c.kind,
        'note', c.note,
        'status', c.status,
        'created_at', c.created_at
      ) order by c.id)
      from public.table_calls c
      where c.table_id = v_table_id
        and c.public_id = any ((coalesce(p_call_ids, '{}'))[1:10])
    ), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.table_call_status(text, uuid[]) from public, anon, authenticated;
grant execute on function public.table_call_status(text, uuid[]) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Staff
-- ---------------------------------------------------------------------------

-- pending → accepted | done | rejected, accepted → done. Two tablets tapping at
-- once: the second is told where the call already is.
create or replace function public.set_table_call_status(p_call_id bigint, p_status text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status text;
begin
  if coalesce(public.caller_role(), '') not in ('cashier', 'admin', 'superadmin') then
    raise exception 'Only staff can handle table calls' using errcode = '42501';
  end if;
  if p_status is null or p_status not in ('accepted', 'done', 'rejected') then
    raise exception 'Unknown status' using errcode = '22023';
  end if;

  perform public.expire_stale_table_calls();

  select status into v_status from public.table_calls where id = p_call_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  if not (v_status = 'pending' or (v_status = 'accepted' and p_status = 'done')) then
    return jsonb_build_object('ok', false, 'reason', 'already_handled', 'status', v_status);
  end if;

  if p_status = 'accepted' then
    update public.table_calls
    set status = 'accepted', accepted_at = now(), accepted_by = auth.uid()
    where id = p_call_id;
  else
    update public.table_calls
    set status = p_status, closed_at = now(), closed_by = auth.uid()
    where id = p_call_id;
  end if;

  return jsonb_build_object('ok', true, 'status', p_status);
end;
$$;

revoke all on function public.set_table_call_status(bigint, text) from public, anon, authenticated;
grant execute on function public.set_table_call_status(bigint, text) to authenticated;

create or replace function public.set_table_calls_enabled(p_enabled boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(public.caller_role(), '') not in ('cashier', 'admin', 'superadmin') then
    raise exception 'Only staff can turn table calls on or off' using errcode = '42501';
  end if;
  if p_enabled is null then
    raise exception 'On or off is required' using errcode = '22023';
  end if;

  update public.qr_settings
  set calls_enabled = p_enabled, updated_at = now(), updated_by = auth.uid()
  where id;
end;
$$;

revoke all on function public.set_table_calls_enabled(boolean) from public, anon, authenticated;
grant execute on function public.set_table_calls_enabled(boolean) to authenticated;
