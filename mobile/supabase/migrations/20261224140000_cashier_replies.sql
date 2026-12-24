-- The cashier can answer a customer on the table QR page.
--
--   cashier ── reply_table_request / reply_table_order / reply_table_call
--                                  │ reply, replied_at, replied_by
--                                  ▼
--              table_requests / table_calls ── table_replies ──▶ customer page
--
-- One short message per order or request, such as "Alpukat habis, mau ganti
-- apa?" or "Sekitar 20 menit lagi". Sending again replaces it. It is not a
-- chat: the customer answers with a new order or a new request.
--
-- Rejecting with a typed reason needs nothing here: reject_table_request has
-- always stored free text, and the page shows it.
--
-- WHO CAN READ IT
--
-- table_replies takes the table's token and the random public ids the phone
-- was given when it sent something, the same proof table_request_status and
-- table_call_status ask for. Another phone, or another table's token, gets
-- nothing. Staff read the columns through the queue's own RLS policies.
--
-- SAFE WITH OLDER CLIENTS: columns are only added, and no existing function
-- changes. An older tablet or page simply does not show replies.

alter table public.table_requests
  add column if not exists reply text check (reply is null or length(reply) <= 120),
  add column if not exists replied_at timestamptz,
  add column if not exists replied_by uuid references public.profiles(id) on delete set null;

alter table public.table_calls
  add column if not exists reply text check (reply is null or length(reply) <= 120),
  add column if not exists replied_at timestamptz,
  add column if not exists replied_by uuid references public.profiles(id) on delete set null;

comment on column public.table_requests.reply is
  'The cashier''s last message to the customer who sent this. Written by reply_table_request / reply_table_order, read by the page through table_replies.';
comment on column public.table_calls.reply is
  'The cashier''s last message to the customer who sent this. Written by reply_table_call, read by the page through table_replies.';

-- An accepted order's requests are looked up by the order they went into.
create index if not exists table_requests_order_idx
  on public.table_requests (order_id) where order_id is not null;

-- ---------------------------------------------------------------------------
-- Staff
-- ---------------------------------------------------------------------------

-- To an order still waiting in the queue. It stays waiting, and still expires
-- 10 minutes after the customer sent it.
create or replace function public.reply_table_request(p_request_id bigint, p_reply text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_reply text := public.clean_customer_text(p_reply, 120);
  v_status text;
begin
  if coalesce(public.caller_role(), '') not in ('cashier', 'admin', 'superadmin') then
    raise exception 'Only staff can reply to customers' using errcode = '42501';
  end if;
  if v_reply is null then
    return jsonb_build_object('ok', false, 'reason', 'empty');
  end if;

  perform public.expire_stale_table_requests();

  select status into v_status from public.table_requests where id = p_request_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  if v_status <> 'pending' then
    return jsonb_build_object('ok', false, 'reason', 'not_pending', 'status', v_status);
  end if;

  update public.table_requests
  set reply = v_reply, replied_at = now(), replied_by = auth.uid()
  where id = p_request_id;

  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.reply_table_request(bigint, text) from public, anon, authenticated;
grant execute on function public.reply_table_request(bigint, text) to authenticated;

-- To an order already accepted: every phone whose QR order went into it, since
-- they share the bill. Only while a phone can still be watching (three hours,
-- MAX_WATCH_MS in public/pesan/app.js) and the order is unpaid.
create or replace function public.reply_table_order(p_order_id bigint, p_reply text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_reply text := public.clean_customer_text(p_reply, 120);
  v_status text;
  v_count integer;
begin
  if coalesce(public.caller_role(), '') not in ('cashier', 'admin', 'superadmin') then
    raise exception 'Only staff can reply to customers' using errcode = '42501';
  end if;
  if v_reply is null then
    return jsonb_build_object('ok', false, 'reason', 'empty');
  end if;

  select status into v_status from public.orders where id = p_order_id;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  if v_status <> 'unpaid' then
    return jsonb_build_object('ok', false, 'reason', 'order_not_open');
  end if;

  update public.table_requests
  set reply = v_reply, replied_at = now(), replied_by = auth.uid()
  where order_id = p_order_id
    and status = 'accepted'
    and created_at > now() - interval '3 hours';
  get diagnostics v_count = row_count;

  if v_count = 0 then
    return jsonb_build_object('ok', false, 'reason', 'no_phone');
  end if;
  return jsonb_build_object('ok', true, 'phones', v_count);
end;
$$;

revoke all on function public.reply_table_order(bigint, text) from public, anon, authenticated;
grant execute on function public.reply_table_order(bigint, text) to authenticated;

-- To a request (the bill, cutlery, ...) that is still going. It does not
-- accept or finish it.
create or replace function public.reply_table_call(p_call_id bigint, p_reply text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_reply text := public.clean_customer_text(p_reply, 120);
  v_status text;
begin
  if coalesce(public.caller_role(), '') not in ('cashier', 'admin', 'superadmin') then
    raise exception 'Only staff can reply to customers' using errcode = '42501';
  end if;
  if v_reply is null then
    return jsonb_build_object('ok', false, 'reason', 'empty');
  end if;

  perform public.expire_stale_table_calls();

  select status into v_status from public.table_calls where id = p_call_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  if v_status not in ('pending', 'accepted') then
    return jsonb_build_object('ok', false, 'reason', 'already_handled', 'status', v_status);
  end if;

  update public.table_calls
  set reply = v_reply, replied_at = now(), replied_by = auth.uid()
  where id = p_call_id;

  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.reply_table_call(bigint, text) from public, anon, authenticated;
grant execute on function public.reply_table_call(bigint, text) to authenticated;

-- ---------------------------------------------------------------------------
-- The customer's page
-- ---------------------------------------------------------------------------

-- The replies to what this phone sent, newest first. `more` says whether any
-- of it can still be answered, so the page knows when to stop asking.
--
-- A reply is over once its order is paid or three hours old. One to a request
-- stays half an hour after the request is closed, so "Maaf, sedang habis"
-- followed at once by Tolak or Selesai is still seen.
create or replace function public.table_replies(
  p_token text,
  p_request_ids uuid[] default '{}',
  p_call_ids uuid[] default '{}'
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_table_id bigint;
  v_requests uuid[] := (coalesce(p_request_ids, '{}'))[1:10];
  v_calls uuid[] := (coalesce(p_call_ids, '{}'))[1:10];
begin
  if p_token is null or length(p_token) > 64 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_table');
  end if;

  select id into v_table_id from public.tables where token = p_token and is_active;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'invalid_table');
  end if;

  return (
    with mine as (
      select 'order' as kind, r.public_id, null::text as call_kind, r.reply, r.replied_at,
             coalesce(o.status, 'unpaid') = 'unpaid' as visible,
             (r.status = 'pending' and r.created_at > now() - interval '10 minutes')
               or (r.status = 'accepted' and coalesce(o.status = 'unpaid', false)
                   and r.created_at > now() - interval '3 hours') as more
      from public.table_requests r
      left join public.orders o on o.id = r.order_id
      where r.table_id = v_table_id and r.public_id = any (v_requests)
      union all
      select 'call', c.public_id, c.kind, c.reply, c.replied_at,
             c.closed_at is null or c.closed_at > now() - interval '30 minutes',
             (c.status = 'pending' and c.created_at > now() - interval '30 minutes')
               or (c.status = 'accepted' and c.accepted_at > now() - interval '2 hours')
      from public.table_calls c
      where c.table_id = v_table_id and c.public_id = any (v_calls)
    )
    select jsonb_build_object(
      'ok', true,
      'more', coalesce(bool_or(m.more), false),
      'replies', coalesce(jsonb_agg(jsonb_build_object(
        'kind', m.kind,
        'id', m.public_id,
        'call_kind', m.call_kind,
        'text', m.reply,
        'at', m.replied_at
      ) order by m.replied_at desc) filter (
        where m.reply is not null and m.visible and m.replied_at > now() - interval '3 hours'
      ), '[]'::jsonb)
    )
    from mine m
  );
end;
$$;

revoke all on function public.table_replies(text, uuid[], uuid[]) from public, anon, authenticated;
grant execute on function public.table_replies(text, uuid[], uuid[]) to anon, authenticated;
